/**
 * The cursor contract mutate relies on: on every level, resetToKey and
 * skipToKey land on the bucket whose key range holds the key (the head if the
 * key is past every key), nextBucket moves to the next bucket, getBucketKeyRange gives the last
 * key of the bucket before, and loaded buckets know if they are the level's
 * tail or head. Checked against the reference builder on random trees.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { compareBytes } from "../src/compare.js";
import {
  createCursor,
  getBucketKeyRange,
  getCurrentBucket,
  nextBucket,
  resetToKey,
  skipToKey,
} from "../src/cursor/index.js";
import { DefaultEntry, DefaultProllyTree } from "../src/impls.js";
import type { Bucket } from "../src/interface.js";
import { sha256 as sha256Hasher } from "./helpers/hashers.js";
import { referenceBuild } from "./helpers/reference.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const lastKey = (b: Bucket) => b.entries[b.entries.length - 1]!.key;

/** Whether `key` is past every key on the level: only then is skipToKey done. */
const pastAll = (level: Bucket[], key: Uint8Array) =>
  compareBytes(key, lastKey(level[level.length - 1]!)) > 0;

/** Index of the bucket whose range holds `key`, or the head. */
const expectedIndex = (level: Bucket[], key: Uint8Array) => {
  const i = level.findIndex((b) => compareBytes(key, lastKey(b)) <= 0);
  return i === -1 ? level.length - 1 : i;
};

describe("cursor contract", () => {
  for (const average of [2, 3, 4, 8]) {
    it(`average ${average}`, async () => {
      const rnd = mulberry32(average * 977);
      let checks = 0;
      for (let trial = 0; trial < 20; trial++) {
        const n = 5 + Math.floor(rnd() * 400);
        const ids = Array.from({ length: n }, (_, i) => i * 3);
        const levels = referenceBuild(
          average,
          ids.map((i) => new DefaultEntry(numberToBytes(i), valueOf(0))),
        );
        const blockstore = new MemoryBlockstore();
        for (const b of levels.flat()) {
          await blockstore.put(b.getAddressed().cid, b.getAddressed().bytes);
        }
        const tree = new DefaultProllyTree(levels[levels.length - 1]![0]!, {
          bucket: sha256Hasher,
          boundary: sha256Hasher,
        });

        for (let L = 0; L < levels.length; L++) {
          const level = levels[L]!;
          const check = (
            cursor: ReturnType<typeof createCursor>,
            j: number,
            label: string,
          ) => {
            const b = getCurrentBucket(cursor);
            expect(b.level, label).toBe(L);
            expect(hex(b.getAddressed().cid.multihash.digest), label).toBe(
              hex(level[j]!.getAddressed().cid.multihash.digest),
            );
            const { isTail, isHead } = b.getContext();
            expect(isTail, label).toBe(j === 0);
            expect(isHead, label).toBe(j === level.length - 1);
            const min = getBucketKeyRange(cursor)[0];
            if (j === 0) expect(min, label).toBe("MIN_KEY");
            else
              expect(hex(min as Uint8Array), label).toBe(
                hex(lastKey(level[j - 1]!)),
              );
            checks++;
          };

          // resetToKey for random keys, including below, between and past all keys
          for (let q = 0; q < 6; q++) {
            const k = numberToBytes(Math.floor(rnd() * (n * 3 + 10)));
            const cursor = createCursor(storeOf(blockstore), tree);
            await resetToKey(cursor, k, L);
            check(
              cursor,
              expectedIndex(level, k),
              `reset avg ${average} L ${L} key ${hex(k)}`,
            );
          }

          // walk the level with nextBucket from the tail
          {
            const cursor = createCursor(storeOf(blockstore), tree);
            await resetToKey(cursor, "MIN_KEY", L);
            for (let j = 0; j < level.length; j++) {
              check(cursor, j, `next avg ${average} L ${L} j ${j}`);
              if (j < level.length - 1) await nextBucket(cursor, L);
            }
          }

          // mixed moves as mutate makes them: grow a window with nextBucket,
          // then locate the next update's bucket with skipToKey
          {
            const cursor = createCursor(storeOf(blockstore), tree);
            let x = Math.floor(rnd() * (n * 3));
            await resetToKey(cursor, numberToBytes(x), L);
            let j = expectedIndex(level, numberToBytes(x));
            check(cursor, j, `mixed start avg ${average} L ${L}`);
            for (let step = 0; step < 8 && j < level.length - 1; step++) {
              if (rnd() < 0.5) {
                await nextBucket(cursor, L);
                j++;
                check(cursor, j, `mixed next avg ${average} L ${L} j ${j}`);
              } else {
                // a key past the current bucket, as the next window's update is
                const from = new DataView(
                  lastKey(level[j]!).buffer,
                  lastKey(level[j]!).byteOffset,
                  4,
                ).getUint32(0);
                x = from + 1 + Math.floor(rnd() * 40);
                await skipToKey(cursor, numberToBytes(x), L);
                j = expectedIndex(level, numberToBytes(x));
                check(cursor, j, `mixed skip avg ${average} L ${L} key ${x}`);
                expect(
                  cursor.isDone,
                  `mixed done avg ${average} L ${L} key ${x}`,
                ).toBe(pastAll(level, numberToBytes(x)));
                if (cursor.isDone) break;
              }
            }
          }

          // skipToKey forward with increasing keys, as mutate's locate does
          {
            const keys = Array.from({ length: 6 }, () =>
              Math.floor(rnd() * (n * 3 + 10)),
            ).sort((a, b) => a - b);
            const cursor = createCursor(storeOf(blockstore), tree);
            await resetToKey(cursor, numberToBytes(keys[0]!), L);
            for (const x of keys.slice(1)) {
              if (cursor.isDone) break;
              const k = numberToBytes(x);
              await skipToKey(cursor, k, L);
              check(
                cursor,
                expectedIndex(level, k),
                `skip avg ${average} L ${L} key ${x}`,
              );
              expect(
                cursor.isDone,
                `skip done avg ${average} L ${L} key ${x}`,
              ).toBe(pastAll(level, k));
            }
          }
        }
      }
      expect(checks).toBeGreaterThan(100);
    }, 120_000);
  }
});
