/**
 * Per-tree hashers: a tree addressed with another hash builds, syncs and
 * reloads; loading needs its hasher; trees with different hashers are not
 * compared.
 */

import {
  sha256 as nobleSha256,
  sha512 as nobleSha512,
} from "@noble/hashes/sha2.js";
import { MemoryBlockstore } from "blockstore-core/memory";
import { from } from "multiformats/hashes/hasher";
import { identity } from "multiformats/hashes/identity";
import type { SyncMultihashHasher } from "multiformats/hashes/interface";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import {
  cloneTree,
  createBucketStore,
  createEmptyTree,
  diff,
  loadTree,
  merge,
  mutate,
  range,
  sync,
} from "../src/index.js";
import { Entry, Hasher, ProllyTree } from "../src/interface.js";
import { sha256, testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const sha512: Hasher = { code: 0x13, encode: nobleSha512 };
const sha512Bucket = { address: sha512, boundary: sha256 };
/** Every hasher the trees here use; stores decode with these. */
const all: Hasher[] = [sha256, sha512];

const ids = Array.from({ length: 2_000 }, (_, i) => i);
const entryOf = (k: number): Entry =>
  new DefaultEntry(numberToBytes(k), valueOf(k));

const build = async (
  blockstore: MemoryBlockstore,
  tree: ProllyTree,
  hashers: Hasher[] = all,
): Promise<number[]> => {
  const codes: number[] = [];
  for await (const { buckets } of mutate(storeOf(blockstore, hashers), tree, [
    ids.map(entryOf),
  ])) {
    for (const [, added] of buckets) {
      if (added != null) {
        const { cid, bytes } = added.getBlock();
        codes.push(cid.multihash.code);
        await blockstore.put(cid, bytes);
      }
    }
  }
  return codes;
};

const drain = async (it: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of it) {
    // drain
  }
};

describe("per-tree hashers", () => {
  it("builds, syncs and reloads a tree addressed with sha2-512", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: sha512Bucket, average: 8 });
    const codes = await build(a, tree);
    expect(codes.length).toBeGreaterThan(1);
    expect(codes.every((c) => c === 0x13)).toBe(true);

    const b = new MemoryBlockstore();
    const target = createEmptyTree({ hashers: sha512Bucket, average: 8 });
    await drain(sync(storeOf(b, all), target, tree, storeOf(a, all)));

    const root = tree.root.getBlock().cid;
    const reloaded = await loadTree(storeOf(b, [sha512, sha256]), root);
    const keys: Uint8Array[] = [];
    for await (const batch of range(storeOf(b, all), reloaded, [
      "MIN_KEY",
      "MAX_KEY",
    ])) {
      keys.push(...batch.map((e) => e.key));
    }
    expect(keys).toEqual(ids.map(numberToBytes));
  });

  it("names a missing hasher", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: sha512Bucket, average: 8 });
    await build(a, tree);
    await expect(
      loadTree(storeOf(a, [sha256]), tree.root.getBlock().cid),
    ).rejects.toThrow("no hasher for multihash code 0x13");
  });

  it("mutate checks the store has the tree's hashers before reading", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: sha512Bucket, average: 8 });
    await build(a, tree);
    let gets = 0;
    const counted = storeOf(
      { get: (cid, options) => (gets++, a.get(cid, options)) },
      [sha256],
    );
    await expect(drain(mutate(counted, tree, [[entryOf(-1)]]))).rejects.toThrow(
      "no hasher for multihash code 0x13",
    );
    expect(gets).toBe(0);
  });

  it("reads through a store without the tree's hashers fail at the first get", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: sha512Bucket, average: 8 });
    await build(a, tree);
    const other = cloneTree(tree);
    for await (const { buckets } of mutate(storeOf(a, all), other, [
      [entryOf(-1)],
    ])) {
      for (const [, added] of buckets) {
        if (added != null) {
          await a.put(added.getBlock().cid, added.getBlock().bytes);
        }
      }
    }
    const lacking = storeOf(a, [sha256]);
    const missing = "no hasher for multihash code 0x13";
    await expect(
      drain(range(lacking, tree, ["MIN_KEY", "MAX_KEY"])),
    ).rejects.toThrow(missing);
    await expect(loadTree(lacking, tree.root.getBlock().cid)).rejects.toThrow(
      missing,
    );
    // the right tree's buckets are read through the right store
    await expect(
      drain(diff(storeOf(a, all), tree, other, lacking)),
    ).rejects.toThrow(missing);
  });

  it("rejects diffing trees with different address hashers", async () => {
    const a = new MemoryBlockstore();
    const left = createEmptyTree({ hashers: testHashers, average: 8 });
    const right = createEmptyTree({ hashers: sha512Bucket, average: 8 });
    await build(a, left);
    await build(a, right);

    await expect(drain(diff(storeOf(a), left, right))).rejects.toThrow(
      "Provided trees are not compatible.",
    );
    await expect(drain(merge(storeOf(a), left, right))).rejects.toThrow(
      "Provided trees are not compatible.",
    );
    await expect(drain(sync(storeOf(a), left, right))).rejects.toThrow(
      "Provided trees are not compatible.",
    );
  });

  it("loadTree rejects a boundary hasher shorter than 4 bytes", async () => {
    const a = new MemoryBlockstore();
    const full = { code: 0x99, encode: nobleSha512 };
    const tree = createEmptyTree({
      hashers: { address: sha256, boundary: full },
      average: 8,
    });
    await build(a, tree, [sha256, full]);
    const short: Hasher = {
      code: 0x99,
      encode: (b) => nobleSha512(b).subarray(0, 2),
    };
    await expect(
      loadTree(storeOf(a, [sha256, short]), tree.root.getBlock().cid),
    ).rejects.toThrow(RangeError);
  });

  it("a bucket store rejects a hasher code that is not a uint32", () => {
    for (const code of [-1, 1.5, 2 ** 40]) {
      const bad = { code: code, encode: nobleSha512 };
      expect(() => storeOf(new MemoryBlockstore(), [sha256, bad])).toThrow(
        RangeError,
      );
    }
  });

  it("the boundary hasher defaults to the address hasher", () => {
    const tree = createEmptyTree({ hashers: { address: sha256 } });
    expect(tree.root.mh).toBe(sha256.code);
    expect(tree).toEqual(createEmptyTree({ hashers: testHashers }));
  });

  it("takes multiformats' sync hashers as they are", () => {
    // a type check: SyncMultihashHasher has the code and encode a Hasher needs
    const hasher: Hasher = identity;
    expect(hasher.code).toBe(0);
  });

  it("takes a hasher made by multiformats' from()", async () => {
    // from() is typed as possibly async; it hashes synchronously when encode does
    const hasher = from({
      name: "sha2-256",
      code: 0x12,
      encode: (b) => nobleSha256(b),
    }) as SyncMultihashHasher<0x12>;
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: { address: hasher }, average: 8 });
    await build(a, tree);
    const reference = createEmptyTree({
      hashers: { address: sha256 },
      average: 8,
    });
    await build(new MemoryBlockstore(), reference);
    expect(tree.root.getBlock().cid.equals(reference.root.getBlock().cid)).toBe(
      true,
    );
    const reloaded = await loadTree(
      storeOf(a, [hasher]),
      tree.root.getBlock().cid,
    );
    expect(reloaded.root.getBlock().cid.equals(tree.root.getBlock().cid)).toBe(
      true,
    );
  });

  it("rejects a hasher that does not hash synchronously", async () => {
    const async = {
      ...sha256,
      encode: async (b: Uint8Array) => sha256.encode(b),
    } as unknown as Hasher;
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers });
    const { cid, bytes } = tree.root.getBlock();
    await a.put(cid, bytes);
    expect(() => storeOf(a, [async])).toThrow(
      "encode must return a Uint8Array",
    );
  });

  it("reads trust the blockstore: bucket bytes are not hashed, keys are", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({
      hashers: { address: sha256, boundary: sha512 },
      average: 8,
    });
    await build(a, tree);

    const calls = { bucket: 0, boundary: 0 };
    const counting = (h: Hasher, name: keyof typeof calls): Hasher => ({
      code: h.code,
      encode: (b) => {
        // validateHasher hashes an empty input once per hasher
        if (b.length > 0) calls[name]++;
        return h.encode(b);
      },
    });
    const store = storeOf(a, [
      counting(sha256, "bucket"),
      counting(sha512, "boundary"),
    ]);
    const loaded = await loadTree(store, tree.root.getBlock().cid);
    let n = 0;
    for await (const batch of range(store, loaded, ["MIN_KEY", "MAX_KEY"])) {
      n += batch.length;
    }
    expect(n).toBe(ids.length);
    expect(calls.bucket).toBe(0);
    expect(calls.boundary).toBeGreaterThanOrEqual(ids.length);
  });

  it("a bucket store has no built-in hasher", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers });
    const { cid, bytes } = tree.root.getBlock();
    await a.put(cid, bytes);
    const create = createBucketStore as (...args: unknown[]) => unknown;
    expect(() => create(a)).toThrow(TypeError);
    expect(() => create(a, {})).toThrow(TypeError);
    await expect(loadTree(storeOf(a, []), cid)).rejects.toThrow(
      "no hasher for multihash code 0x12",
    );
  });

  it("src imports no hash implementation", async () => {
    const files = await readdir("src", { recursive: true });
    for (const file of files.filter((f) => f.endsWith(".ts"))) {
      const text = await readFile(join("src", file), "utf8");
      expect(text, file).not.toMatch(
        /^import[^;]*from "(@noble\/hashes|multiformats\/hashes\/sha2)/m,
      );
    }
    const pkg = JSON.parse(await readFile("package.json", "utf8"));
    expect(pkg.dependencies).not.toHaveProperty("@noble/hashes");
  });

  it("mutate rejects a boundary hasher shorter than 4 bytes", async () => {
    const short = { code: 0x99, encode: () => new Uint8Array(3) };
    const tree = createEmptyTree({
      hashers: { address: sha256, boundary: short },
    });
    await expect(
      drain(
        mutate(storeOf(new MemoryBlockstore(), [sha256, short]), tree, [
          [entryOf(1)],
        ]),
      ),
    ).rejects.toThrow(RangeError);
  });
});
