/**
 * Bucket stores: the default one over a blockstore, and a user's wrapper
 * around it that caches decoded buckets by CID.
 */
import { MemoryBlockstore } from "blockstore-core/memory";
import type { CID } from "multiformats/cid";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import {
  createBucketStore,
  createEmptyTree,
  loadTree,
  mutate,
  range,
  sync,
} from "../src/index.js";
import type {
  BucketStore,
  DecodedBucket,
  Entry,
  ProllyTree,
} from "../src/interface.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));

/** A blockstore counting its reads. */
class Counting extends MemoryBlockstore {
  gets = 0;
  override get(...args: Parameters<MemoryBlockstore["get"]>) {
    this.gets++;
    return super.get(...args);
  }
}

/** The kind of wrapper a user writes: decoded buckets cached by CID. */
const caching = (inner: BucketStore) => {
  const cache = new Map<string, DecodedBucket>();
  const store: BucketStore & { cache: typeof cache } = {
    cache,
    hashers: inner.hashers,
    async get(cid, options) {
      const hit = cache.get(cid.toString());
      if (hit != null) return hit;
      const bucket = await inner.get(cid, options);
      cache.set(cid.toString(), bucket);
      return bucket;
    },
    has: (cid, options) => inner.has(cid, options),
    async put(bucket, options) {
      await inner.put(bucket, options);
      cache.set(bucket.getAddressed().cid.toString(), bucket);
    },
  };
  return store;
};

const readAll = async (store: BucketStore, tree: ProllyTree) => {
  const entries: Entry[] = [];
  for await (const batch of range(store, tree, ["MIN_KEY", "MAX_KEY"])) {
    entries.push(...batch);
  }
  return entries;
};

const build = async (store: BucketStore, n: number) => {
  const tree = createEmptyTree({ hashers: testHashers, average: 4 });
  const ids = Array.from({ length: n }, (_, i) => i);
  for await (const d of mutate(store, tree, [ids.map((i) => entryOf(i, 0))])) {
    for (const [, added] of d.buckets)
      if (added != null) await store.put(added);
  }
  return tree;
};

describe("bucket stores", () => {
  it("a caching wrapper serves repeat reads without the blockstore", async () => {
    const blockstore = new Counting();
    const tree = await build(
      createBucketStore(blockstore, { hashers: testHasherList }),
      500,
    );
    const store = caching(
      createBucketStore(blockstore, { hashers: testHasherList }),
    );

    const loaded = await loadTree(store, tree.root.getAddressed().cid);
    const first = await readAll(store, loaded);
    expect(first).toHaveLength(500);

    blockstore.gets = 0;
    expect(await readAll(store, loaded)).toEqual(first);
    expect(blockstore.gets).toBe(0);
  });

  it("buckets put by mutate's consumer are cached as built", async () => {
    const blockstore = new Counting();
    const store = caching(
      createBucketStore(blockstore, { hashers: testHasherList }),
    );
    const tree = await build(store, 500);

    blockstore.gets = 0;
    expect(await readAll(store, tree)).toHaveLength(500);
    expect(blockstore.gets).toBe(0);
  });

  it("cached buckets are still checked against their place", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = await build(
      createBucketStore(blockstore, { hashers: testHasherList }),
      500,
    );
    expect(tree.root.level).toBeGreaterThan(0);
    const inner = createBucketStore(blockstore, { hashers: testHasherList });

    // a store that answers for the root's first child with its second
    const [a, b] = tree.root.entries.map((e) => e.val) as [CID, CID];
    const swapped: BucketStore = {
      ...inner,
      get: (cid, options) => inner.get(cid.equals(a) ? b : cid, options),
    };
    await expect(readAll(swapped, tree)).rejects.toThrow(`invalid bucket ${b}`);
  });

  it("sync writes the source's new buckets through the store", async () => {
    const remote = createBucketStore(new MemoryBlockstore(), {
      hashers: testHasherList,
    });
    const source = await build(remote, 300);
    const local = caching(
      createBucketStore(new MemoryBlockstore(), { hashers: testHasherList }),
    );
    const target = createEmptyTree({ hashers: testHashers, average: 4 });

    const written: CID[] = [];
    for await (const cids of sync(local, target, source, remote)) {
      written.push(...cids);
    }
    expect(written.length).toBeGreaterThan(0);
    for (const cid of written) {
      expect(await local.has(cid)).toBe(true);
      expect(local.cache.has(cid.toString())).toBe(true);
    }
    expect(target.root.getAddressed().cid).toEqual(
      source.root.getAddressed().cid,
    );
    expect(await readAll(local, target)).toHaveLength(300);
  });
});
