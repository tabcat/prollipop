/**
 * mutate yields each window's diffs as soon as the window is rebuilt. The API
 * promises entry diffs in key order and final bucket diffs; the yield order
 * checked here (level 0 windows in key order, then each level above in key
 * order, then the root changes) is not part of the API, and is pinned only so
 * a change to it is noticed.
 */
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { compareBytes } from "../src/compare.js";
import type { ProllyTreeDiff } from "../src/diff.js";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, mutate } from "../src/index.js";
import type { Bucket, ProllyTree } from "../src/interface.js";
import type { Update } from "../src/mutate.js";
import { testHashers } from "./helpers/hashers.js";
import { referenceBuild } from "./helpers/reference.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const cidOf = (b: Bucket) => b.getAddressed().cid.toString();

async function collect(
  blockstore: MemoryBlockstore,
  tree: ProllyTree,
  updates: Update[][] | AsyncIterable<Update[]>,
): Promise<ProllyTreeDiff[]> {
  const yields: ProllyTreeDiff[] = [];
  for await (const d of mutate(storeOf(blockstore), tree, updates)) {
    yields.push(d);
    for (const [, a] of d.buckets) {
      if (a != null) {
        const { cid, bytes } = a.getAddressed();
        await blockstore.put(cid, bytes);
      }
    }
  }
  return yields;
}

/** The single level of a window's yield, or null for a mixed yield. */
const levelOf = (d: ProllyTreeDiff): number | null => {
  const levels = new Set(d.buckets.map(([r, a]) => (r ?? a)!.level));
  return levels.size === 1 ? [...levels][0]! : null;
};

const keysOf = (d: ProllyTreeDiff) =>
  d.buckets.flatMap(([r, a]) => (r ?? a)!.entries.map((e) => e.key));

function expectOrder(yields: ProllyTreeDiff[], newRoot: Bucket) {
  // the last yield may be the root changes: old levels above the new root and
  // the empty root bucket, so it may mix levels
  const last = yields.at(-1);
  const rootChanges =
    last != null &&
    last.entries.length === 0 &&
    last.buckets.every(([r, a]) =>
      r != null
        ? r.level > newRoot.level || r.entries.length === 0
        : a!.entries.length === 0,
    );
  const windows = rootChanges ? yields.slice(0, -1) : yields;

  let prevLevel = -1;
  let prevKeys: Uint8Array[] = [];
  for (const d of windows) {
    const level = levelOf(d);
    expect(level).not.toBeNull();
    expect(level!).toBeGreaterThanOrEqual(prevLevel);
    if (level! > 0) expect(d.entries).toEqual([]);

    // windows of a level come in key order and do not overlap
    const keys = keysOf(d);
    if (level === prevLevel && keys.length > 0 && prevKeys.length > 0) {
      const maxPrev = prevKeys.reduce((a, b) =>
        compareBytes(a, b) >= 0 ? a : b,
      );
      const minNow = keys.reduce((a, b) => (compareBytes(a, b) <= 0 ? a : b));
      expect(compareBytes(maxPrev, minNow)).toBeLessThan(0);
    }
    if (keys.length > 0) prevKeys = keys;
    prevLevel = level!;
  }

  // entry diffs come in key order across all yields
  const entryKeys = yields.flatMap((d) =>
    d.entries.map(([o, n]) => (o ?? n)!.key),
  );
  for (let i = 1; i < entryKeys.length; i++) {
    expect(compareBytes(entryKeys[i - 1]!, entryKeys[i]!)).toBeLessThan(0);
  }

  // every bucket diff is final: nothing removed is added again, or the reverse
  const removed = new Set<string>();
  const added = new Set<string>();
  for (const d of yields) {
    for (const [r, a] of d.buckets) {
      if (r != null) removed.add(cidOf(r));
      if (a != null) added.add(cidOf(a));
    }
  }
  for (const c of removed) expect(added.has(c)).toBe(false);
}

describe("streaming mutate", () => {
  for (const average of [2, 4, 32]) {
    it(`yields windows in order and every diff is final (average ${average})`, async () => {
      const rand = mulberry32(average * 7919);
      for (let round = 0; round < 12; round++) {
        const blockstore = new MemoryBlockstore();
        const tree = createEmptyTree({ hashers: testHashers, average });
        const n = 300 + Math.floor(rand() * 1500);
        const ids = Array.from({ length: n }, (_, i) => i * 2);
        await collect(blockstore, tree, [ids.map((i) => entryOf(i, 0))]);

        // scattered inserts, overwrites and deletes; some rounds delete most
        // entries so the root drops
        const dropMost = round % 4 === 3;
        const model = new Map(ids.map((i) => [i, 0]));
        const updates: Update[] = [];
        for (let k = 0; k < n * 2 + 2; k++) {
          const r = rand();
          if (dropMost ? r < 0.95 : r < 0.03) {
            if (model.has(k)) {
              updates.push(numberToBytes(k));
              model.delete(k);
            }
          } else if (!dropMost && r < 0.06) {
            updates.push(entryOf(k, 5));
            model.set(k, 5);
          }
        }

        const yields = await collect(blockstore, tree, [updates]);
        expectOrder(yields, tree.root);

        const ref = referenceBuild(
          average,
          [...model.keys()]
            .sort((a, b) => a - b)
            .map((k) => entryOf(k, model.get(k)!)),
        );
        expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(
          hex(ref.at(-1)![0]!.getAddressed().cid.multihash.digest),
        );
      }
    });
  }

  it("yields a window before the rest of the input arrives", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers, average: 4 });
    await collect(blockstore, tree, [
      Array.from({ length: 2000 }, (_, i) => entryOf(i, 0)),
    ]);

    let sent = 0;
    async function* updates() {
      for (let b = 0; b < 20; b++) {
        sent++;
        yield [entryOf(b * 100, 9)];
      }
    }
    const sentAtYield: number[] = [];
    for await (const d of mutate(storeOf(blockstore), tree, updates())) {
      sentAtYield.push(sent);
      for (const [, a] of d.buckets) {
        if (a != null) {
          const { cid, bytes } = a.getAddressed();
          await blockstore.put(cid, bytes);
        }
      }
    }
    expect(sentAtYield[0]).toBeLessThan(20);
  });
});
