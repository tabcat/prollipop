import { sha256 } from "@noble/hashes/sha2.js";
import type { Blockstore } from "interface-blockstore";
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import { identity } from "multiformats/hashes/identity";
import { DefaultEntry } from "../../src/impls.js";
import { createEmptyTree, mutate } from "../../src/index.js";
import type {
  Entry,
  Hasher,
  ProllyTree,
  TreeHashers,
} from "../../src/interface.js";
import type { Update } from "../../src/mutate.js";

export const sha256Hasher: Hasher = {
  name: "sha2-256",
  code: 0x12,
  encode: (bytes) => sha256(bytes),
  digest: (bytes) => createDigest(0x12, sha256(bytes)),
};
export const hashers: TreeHashers = {
  bucket: sha256Hasher,
  boundary: sha256Hasher,
};
export const hasherList: Hasher[] = [sha256Hasher];

const RAW = 0x55;

/**
 * A seeded PRNG (mulberry32) returning floats in [0, 1).
 */
export const rng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * Key number `i`: big-endian in the last 8 bytes, zero padded to `size`
 * (at least 8), so byte order is number order.
 */
export const keyOf = (i: number, size = 8): Uint8Array => {
  if (size < 8) throw new RangeError("key size must be at least 8 bytes.");
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setBigUint64(size - 8, BigInt(i));
  return bytes;
};

/**
 * An inline value for number `i`: an identity CID (raw codec) of `size`
 * bytes that start with `i`.
 */
export const valueOf = (i: number, size = 32): CID => {
  const bytes = new Uint8Array(size);
  if (size >= 4) new DataView(bytes.buffer).setUint32(0, i >>> 0);
  else bytes.fill(i & 0xff);
  return CID.createV1(RAW, identity.digest(bytes));
};

/**
 * A value linked to its own block for number `i`: a raw CID of the sha2-256
 * of `size` bytes (the block itself is not stored).
 */
export const linkedValueOf = (i: number, size = 32): CID => {
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setUint32(0, i >>> 0);
  return CID.createV1(RAW, createDigest(0x12, sha256(bytes)));
};

export interface EntryOptions {
  keySize?: number;
  valueSize?: number;
  /**
   * Values linked to their own blocks instead of inline.
   */
  linked?: boolean;
}

const valueFor = (i: number, options: EntryOptions): CID =>
  options.linked
    ? linkedValueOf(i, options.valueSize)
    : valueOf(i, options.valueSize);

/**
 * Entries for key numbers, sorted by key.
 */
export const entriesOf = (
  keyNumbers: number[],
  options: EntryOptions = {},
): Entry[] =>
  [...keyNumbers]
    .sort((a, b) => a - b)
    .map(
      (k) => new DefaultEntry(keyOf(k, options.keySize), valueFor(k, options)),
    );

type Store = Pick<Blockstore, "get" | "put">;

/**
 * Runs one mutate and stores the buckets it adds. Returns the number of
 * buckets stored.
 */
export const applyAll = async (
  blockstore: Store,
  tree: ProllyTree,
  updates: Update[] | Update[][],
): Promise<number> => {
  const batches = (
    updates.length > 0 && Array.isArray(updates[0]) ? updates : [updates]
  ) as Update[][];
  let stored = 0;
  for await (const { buckets } of mutate(blockstore, tree, batches)) {
    const puts: Promise<unknown>[] = [];
    for (const [, added] of buckets) {
      if (added == null) continue;
      const { cid, bytes } = added.getAddressed();
      puts.push(Promise.resolve(blockstore.put(cid, bytes)));
      stored++;
    }
    await Promise.all(puts);
  }
  return stored;
};

export interface BuildOptions extends EntryOptions {
  average?: number;
  /**
   * Entries per mutate batch; defaults to all of them in one batch.
   */
  batch?: number;
}

/**
 * Builds a tree of `n` entries with even key numbers 0, 2, ... 2(n - 1), so
 * odd key numbers are free for inserts.
 */
export const buildTree = async (
  blockstore: Store,
  n: number,
  options: BuildOptions = {},
): Promise<ProllyTree> => {
  const tree = createEmptyTree({ hashers, average: options.average });
  const { cid, bytes } = tree.root.getAddressed();
  await blockstore.put(cid, bytes);
  const batch = options.batch ?? n;
  for (let start = 0; start < n; start += batch) {
    const ids = Array.from(
      { length: Math.min(batch, n - start) },
      (_, i) => 2 * (start + i),
    );
    await applyAll(blockstore, tree, entriesOf(ids, options));
  }
  return tree;
};

export type EditPattern = "mixed" | "append" | "clustered";

const sample = (
  lo: number,
  hi: number,
  k: number,
  random: () => number,
  taken: Set<number>,
): number[] => {
  if (hi - lo - taken.size < k) {
    throw new RangeError("not enough ids to sample from.");
  }
  const out: number[] = [];
  while (out.length < k) {
    const id = lo + Math.floor(random() * (hi - lo));
    if (taken.has(id)) continue;
    taken.add(id);
    out.push(id);
  }
  return out;
};

/**
 * `count` updates against a tree from {@link buildTree} of `n` entries,
 * sorted by key.
 *
 * - mixed: a third inserts (new odd keys), a third overwrites and a third
 *   deletes of existing keys, spread over the whole key range;
 * - clustered: the same mix inside one window of max(n / 100, count) ids;
 * - append: new keys past every existing key.
 */
export const edits = (
  n: number,
  count: number,
  seed: number,
  pattern: EditPattern,
  options: EntryOptions = {},
): Update[] => {
  const entry = (k: number, v: number): Entry =>
    new DefaultEntry(keyOf(k, options.keySize), valueFor(v, options));

  if (pattern === "append") {
    return Array.from({ length: count }, (_, i) => entry(2 * n + i, 2 * n + i));
  }

  const random = rng(seed);
  let lo = 0;
  let hi = n;
  if (pattern === "clustered") {
    const width = Math.min(n, Math.max(Math.ceil(n / 100), count));
    lo = Math.floor(random() * (n - width + 1));
    hi = lo + width;
  }
  const deletes = Math.floor(count / 3);
  const overwrites = Math.floor(count / 3);
  const inserts = count - deletes - overwrites;

  const existing = sample(lo, hi, deletes + overwrites, random, new Set());
  const fresh = sample(lo, hi, inserts, random, new Set());

  const updates: [number, Update][] = [
    ...existing
      .slice(0, deletes)
      .map((id): [number, Update] => [2 * id, keyOf(2 * id, options.keySize)]),
    ...existing
      .slice(deletes)
      .map((id): [number, Update] => [2 * id, entry(2 * id, 2 * id + 1)]),
    ...fresh.map((id): [number, Update] => [
      2 * id + 1,
      entry(2 * id + 1, 2 * id + 1),
    ]),
  ];
  return updates.sort((a, b) => a[0] - b[0]).map(([, u]) => u);
};
