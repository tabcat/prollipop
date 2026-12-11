/**
 * The 5.0.0 bucket format: { v: 1, mh, level, average, entries }, with the
 * boundary hash read from `mh` and the address hash from the CID.
 */

import { decode, encode } from "@ipld/dag-cbor";
import {
  sha256 as nobleSha256,
  sha512 as nobleSha512,
} from "@noble/hashes/sha2.js";
import { MemoryBlockstore } from "blockstore-core/memory";
import { LevelBlockstore } from "blockstore-level";
import type { Blockstore } from "interface-blockstore";
import { CID } from "multiformats/cid";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import {
  createEmptyTree,
  diff,
  loadTree,
  mutate,
  range,
  sync,
} from "../src/index.js";
import { Entry, Hasher, ProllyTree } from "../src/interface.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";
import {
  getBytes,
  numberToBytes,
  sha256Cid,
  valueOf,
} from "./helpers/utils.js";

const sha512: Hasher = { code: 0x13, digest: (bytes) => nobleSha512(bytes) };

const entries = (n: number): Entry[] =>
  Array.from(
    { length: n },
    (_, i) => new DefaultEntry(numberToBytes(i), valueOf(i)),
  );

const build = async (
  blockstore: Blockstore,
  tree: ProllyTree,
  n: number,
): Promise<void> => {
  for await (const { buckets } of mutate(blockstore, tree, [entries(n)])) {
    for (const [, a] of buckets) {
      if (a != null) {
        await blockstore.put(a.getAddressed().cid, a.getAddressed().bytes);
      }
    }
  }
};

const readAll = async (
  blockstore: Blockstore,
  tree: ProllyTree,
): Promise<Entry[]> => {
  const out: Entry[] = [];
  for await (const batch of range(blockstore, tree, ["MIN_KEY", "MAX_KEY"])) {
    out.push(...batch);
  }
  return out;
};

const drain = async (it: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of it) {
    // drain
  }
};

/** Stores a re-encoded bucket under its sha2-256 CID. */
const storeAs = async (
  blockstore: Blockstore,
  bucket: Record<string, unknown>,
): Promise<CID> => {
  const bytes = encode(bucket);
  const cid = sha256Cid(nobleSha256(bytes));
  await blockstore.put(cid, bytes);
  return cid;
};

describe("bucket format", () => {
  it("writes v 1 and the boundary hash code", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ ...testHashers, average: 4 });
    await build(blockstore, tree, 200);
    const root = decode(tree.root.getAddressed().bytes) as Record<
      string,
      unknown
    >;
    expect(root["v"]).toBe(1);
    expect(root["mh"]).toBe(0x12);
    expect(Object.keys(root)).toEqual([
      "v",
      "mh",
      "level",
      "average",
      "entries",
    ]);
    expect(tree.root.v).toBe(1);
    expect(tree.root.mh).toBe(0x12);
  });

  it("rejects an unsupported bucket version", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ ...testHashers, average: 4 });
    await build(blockstore, tree, 200);
    const root = decode(tree.root.getAddressed().bytes) as Record<
      string,
      unknown
    >;
    const cid = await storeAs(blockstore, { ...root, v: 2 });
    await expect(
      loadTree(blockstore, cid, { hashers: testHasherList }),
    ).rejects.toThrow("unsupported bucket version 2");
  });

  it("reports an unsupported version before resolving the root's mh", async () => {
    const blockstore = new MemoryBlockstore();
    const cid = await storeAs(blockstore, {
      v: 2,
      mh: 0x77,
      level: 0,
      average: 32,
      entries: [],
    });
    await expect(
      loadTree(blockstore, cid, { hashers: testHasherList }),
    ).rejects.toThrow("unsupported bucket version 2");
  });

  it("names the root when its boundary hasher is missing", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({
      ...testHashers,
      average: 4,
      boundaryHasher: sha512,
    });
    await build(blockstore, tree, 50);
    const cid = tree.root.getAddressed().cid;
    const error = await loadTree(blockstore, cid, {
      hashers: testHasherList,
    }).catch((e: Error) => e);
    expect((error as Error).message).toContain(
      "no hasher for multihash code 0x13",
    );
    expect((error as Error).message).toContain(cid.toString());
  });

  it("rejects a bucket whose mh differs from the tree's", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ ...testHashers, average: 4 });
    await build(blockstore, tree, 200);
    expect(tree.root.level).toBeGreaterThan(0);

    const root = decode(tree.root.getAddressed().bytes) as {
      entries: [Uint8Array, CID][];
    } & Record<string, unknown>;
    const first = root.entries[0]![1];
    const child = decode(await getBytes(blockstore, first)) as Record<
      string,
      unknown
    >;
    const badChild = await storeAs(blockstore, { ...child, mh: 0x13 });
    root.entries[0]![1] = badChild;
    const badRoot = await storeAs(blockstore, root);

    const loaded = await loadTree(blockstore, badRoot, {
      hashers: testHasherList,
    });
    const error = await readAll(blockstore, loaded).catch((e: Error) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain(badChild.toString());
    expect((error as Error).message).toContain("boundary hash mismatch");
  });

  it("loads a tree with non-default hashes from its CID and mh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prollipop-format-"));
    const a = new LevelBlockstore(join(dir, "a"));
    const b = new LevelBlockstore(join(dir, "b"));
    await a.open();
    await b.open();
    try {
      const options = {
        average: 8,
        addressHasher: sha512,
        boundaryHasher: sha512,
      };
      const source = createEmptyTree(options);
      await build(a, source, 3_000);
      expect(source.root.mh).toBe(0x13);
      await drain(sync(b, createEmptyTree(options), source, a));

      const cid = source.root.getAddressed().cid;
      expect(cid.multihash.code).toBe(0x13);
      const reloaded = await loadTree(b, cid, { hashers: [sha512] });
      expect(reloaded.boundaryHasher).toBe(sha512);
      expect((await readAll(b, reloaded)).map((e) => e.key)).toEqual(
        entries(3_000).map((e) => e.key),
      );
      await expect(
        loadTree(b, cid, { hashers: testHasherList }),
      ).rejects.toThrow("no hasher for multihash code 0x13");
    } finally {
      await a.close();
      await b.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects diffing trees with different boundary hashers", async () => {
    const blockstore = new MemoryBlockstore();
    const left = createEmptyTree({ ...testHashers, average: 8 });
    const right = createEmptyTree({
      ...testHashers,
      average: 8,
      boundaryHasher: sha512,
    });
    await build(blockstore, left, 100);
    await build(blockstore, right, 100);
    await expect(drain(diff(blockstore, left, right))).rejects.toThrow(
      "Provided trees are not compatible.",
    );
  });

  it("does not load a 4.0.0 bucket", async () => {
    const blockstore = new MemoryBlockstore();
    const cid = await storeAs(blockstore, {
      level: 0,
      average: 32,
      entries: [[numberToBytes(1), numberToBytes(1)]],
    });
    await expect(
      loadTree(blockstore, cid, { hashers: testHasherList }),
    ).rejects.toThrow(cid.toString());
  });
});
