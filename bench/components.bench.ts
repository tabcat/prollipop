/**
 * Components in memory: boundary check, bucket codec, cursor moves, mutate
 * and diff. Trees are built once at load; each bench times one operation.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import { bench, describe } from "vitest";
import { createIsBoundary } from "../src/boundary.js";
import { decodeBucket, encodeBucket } from "../src/codec.js";
import {
  createCursor,
  getCurrentBucket,
  nextBucket,
  skipToKey,
} from "../src/cursor/index.js";
import { DefaultEntry } from "../src/impls.js";
import { cloneTree, createBucketStore, diff } from "../src/index.js";
import type { ProllyTree } from "../src/interface.js";
import {
  applyAll,
  buildTree,
  edits,
  hasherList,
  hashers,
  keyOf,
  rng,
  sha256Hasher,
  valueOf,
} from "./helpers/workload.js";

const SIZES = [10_000, 100_000];
const EDITS = [1, 100, 10_000];

const store = new MemoryBlockstore();
const trees = new Map<number, ProllyTree>();
const edited = new Map<string, ProllyTree>();
for (const n of SIZES) {
  const tree = await buildTree(store, n);
  trees.set(n, tree);
  for (const k of EDITS) {
    const other = cloneTree(tree);
    await applyAll(store, other, edits(n, k, k, "mixed"));
    edited.set(`${n}/${k}`, other);
  }
}

const drain = async (it: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of it) {
    // drain
  }
};

describe("boundary", () => {
  const isBoundary = createIsBoundary(sha256Hasher, 32, 0);
  const entry = new DefaultEntry(keyOf(12345), valueOf(12345));
  bench("createIsBoundary check (one key)", () => {
    isBoundary(entry);
  });
});

describe("bucket codec", async () => {
  for (const average of [4, 32, 256]) {
    const s = new MemoryBlockstore();
    const tree = await buildTree(s, average * 64, { average });
    const cursor = createCursor(
      createBucketStore(s, { hashers: hasherList }),
      tree,
    );
    await skipToKey(cursor, keyOf(average * 64), 0);
    const bucket = getCurrentBucket(cursor);
    const n = bucket.entries.length;
    bench(`encodeBucket (average ${average}, ${n} entries)`, () => {
      encodeBucket(
        bucket.average,
        bucket.level,
        bucket.entries,
        bucket.getContext(),
        hashers,
      );
    });
    bench(`decodeBucket (average ${average}, ${n} entries)`, () => {
      decodeBucket(bucket.getAddressed(), bucket.getContext(), hashers);
    });
  }
});

for (const n of SIZES) {
  const tree = trees.get(n)!;

  describe(`cursor (${n} entries)`, () => {
    const random = rng(7);
    bench("skipToKey a random key", async () => {
      const cursor = createCursor(
        createBucketStore(store, { hashers: hasherList }),
        tree,
      );
      await skipToKey(cursor, keyOf(2 * Math.floor(random() * n)), 0);
    });
    bench("nextBucket across 100 leaves", async () => {
      const cursor = createCursor(
        createBucketStore(store, { hashers: hasherList }),
        tree,
      );
      await skipToKey(cursor, keyOf(0), 0);
      for (let i = 0; i < 100; i++) await nextBucket(cursor, 0);
    });
  });

  describe(`mutate (${n} entries)`, () => {
    for (const k of EDITS) {
      const updates = edits(n, k, 1000 + k, "mixed");
      bench(`${k} mixed updates`, async () => {
        await applyAll(store, cloneTree(tree), updates);
      });
    }
  });

  describe(`diff (${n} entries)`, () => {
    for (const k of EDITS) {
      const other = edited.get(`${n}/${k}`)!;
      bench(`${k} edits apart`, async () => {
        await drain(
          diff(createBucketStore(store, { hashers: hasherList }), tree, other),
        );
      });
    }
  });
}
