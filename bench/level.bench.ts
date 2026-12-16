/**
 * LevelDB to LevelDB: search, range, mutate with puts, and sync of a tree
 * 1, 100 and 10k edits ahead. Stores live in temp dirs, removed at the end.
 */

import { afterAll, bench, describe } from "vitest";
import {
  cloneTree,
  createBucketStore,
  range,
  search,
  sync,
} from "../src/index.js";
import type { ProllyTree } from "../src/interface.js";
import { tempLevel, type TempLevel } from "./helpers/level.js";
import { OverlayBlockstore, pooled } from "./helpers/overlay.js";
import {
  applyAll,
  buildTree,
  edits,
  hasherList,
  keyOf,
  rng,
} from "./helpers/workload.js";

const SIZES = [10_000, 100_000];
const EDITS = [1, 100, 10_000];

const levels: TempLevel[] = [];
const level = async (): Promise<TempLevel> => {
  const l = await tempLevel();
  levels.push(l);
  return l;
};
afterAll(async () => {
  for (const l of levels.splice(0)) await l.close();
});

const drain = async (it: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of it) {
    // drain
  }
};

for (const n of SIZES) {
  const source = await level();
  const target = await level();
  const tree = await buildTree(source.store, n, { batch: 10_000 });
  const targetTree = await buildTree(target.store, n, { batch: 10_000 });
  const ahead = new Map<number, ProllyTree>();
  for (const k of EDITS) {
    const t = cloneTree(tree);
    await applyAll(source.store, t, edits(n, k, k, "mixed"));
    ahead.set(k, t);
  }

  describe(`LevelDB reads (${n} entries)`, () => {
    const random = rng(3);
    // distinct keys: search takes sorted keys without duplicates
    const randomKeys = (count: number) => {
      const ids = new Set<number>();
      while (ids.size < count) ids.add(2 * Math.floor(random() * n));
      return [...ids].sort((a, b) => a - b).map((k) => keyOf(k));
    };
    bench("search 1 key", async () => {
      await drain(
        search(createBucketStore(source.store, { hashers: hasherList }), tree, [
          randomKeys(1),
        ]),
      );
    });
    bench("search 100 keys", async () => {
      await drain(
        search(createBucketStore(source.store, { hashers: hasherList }), tree, [
          randomKeys(100),
        ]),
      );
    });
    bench("range of 1000 entries", async () => {
      const start = 2 * Math.floor(random() * (n - 1000));
      await drain(
        range(createBucketStore(source.store, { hashers: hasherList }), tree, [
          keyOf(start),
          keyOf(start + 2000),
        ]),
      );
    });
  });

  describe(`LevelDB mutate with puts (${n} entries)`, () => {
    for (const k of EDITS) {
      const updates = edits(n, k, 2000 + k, "mixed");
      bench(`${k} mixed updates`, async () => {
        await applyAll(source.store, cloneTree(tree), updates);
      });
    }
  });

  describe(`LevelDB to LevelDB sync (${n} entries)`, () => {
    for (const k of EDITS) {
      const fresh = pooled(
        async () => {
          const top = await tempLevel();
          return { top, store: new OverlayBlockstore(target.store, top.store) };
        },
        { iterations: 10, dispose: ({ top }) => top.close() },
      );
      bench(
        `sync ${k} edits ahead`,
        async () => {
          const { store } = fresh.take();
          await drain(
            sync(
              createBucketStore(store, { hashers: hasherList }),
              cloneTree(targetTree),
              ahead.get(k)!,
              createBucketStore(source.store, { hashers: hasherList }),
            ),
          );
        },
        fresh.benchOptions,
      );
    }
  });
}
