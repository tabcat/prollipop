/**
 * Exhaustive gap shapes for countUntouched, which counts the untouched
 * buckets between windows to find the root. For a tree, pick a level
 * L, and for each bucket on L choose: untouched, deleted (all keys under it),
 * or edited (one value changed). At most one edit, so rebuilt <= 1 and the
 * exact root test runs. Every combination is checked against the reference.
 */
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, mutate } from "../src/index.js";
import type { ProllyTree } from "../src/interface.js";
import { Update } from "../src/mutate.js";
import { testHashers } from "./helpers/hashers.js";
import { referenceBuild } from "./helpers/reference.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const id = (x: Uint8Array) =>
  new DataView(x.buffer, x.byteOffset, 4).getUint32(0);
const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));
const digests = (levels: ReturnType<typeof referenceBuild>) =>
  new Set(levels.flat().map((b) => hex(b.getAddressed().cid.multihash.digest)));

async function apply(bs: MemoryBlockstore, tree: ProllyTree, u: Update[]) {
  const removed = new Set<string>();
  const added = new Set<string>();
  for await (const d of mutate(storeOf(bs), tree, [u])) {
    for (const [r, a] of d.buckets) {
      if (r) removed.add(hex(r.getAddressed().cid.multihash.digest));
      if (a) {
        added.add(hex(a.getAddressed().cid.multihash.digest));
        await bs.put(a.getAddressed().cid, a.getAddressed().bytes);
      }
    }
  }
  return { removed, added };
}

describe("gap shapes around windows (exact root detection)", () => {
  for (const average of [2, 3, 4]) {
    it(`average ${average}`, async () => {
      let checked = 0;
      for (let n = 4; n < 120; n += 3) {
        const ids = Array.from({ length: n }, (_, i) => i);
        const before = ids.map((i) => entryOf(i, 0));
        const ref = referenceBuild(average, before);
        for (let L = 0; L < ref.length - 1; L++) {
          const level = ref[L]!;
          const k = level.length;
          if (k < 2 || k > 6) continue;
          // the leaf ids under each bucket of level L
          const ranges: number[][] = [];
          let lo = -1;
          for (const b of level) {
            const hi = id(b.entries.at(-1)!.key);
            ranges.push(ids.filter((i) => i > lo && i <= hi));
            lo = hi;
          }
          // action per bucket: 0 untouched, 1 deleted; plus at most one edited
          for (let mask = 1; mask < 1 << k; mask++) {
            for (let edit = -1; edit < k; edit++) {
              if (edit >= 0 && mask & (1 << edit)) continue;
              const del = new Set<number>();
              ranges.forEach((r, j) => {
                if (mask & (1 << j)) r.forEach((i) => del.add(i));
              });
              const editId = edit >= 0 ? ranges[edit]![0]! : -1;
              const updates: Update[] = ids
                .filter((i) => del.has(i) || i === editId)
                .map((i) => (del.has(i) ? numberToBytes(i) : entryOf(i, 9)));
              const after = ids
                .filter((i) => !del.has(i))
                .map((i) => entryOf(i, i === editId ? 9 : 0));

              const bs = new MemoryBlockstore();
              const tree = createEmptyTree({ hashers: testHashers, average });
              await apply(bs, tree, before);
              const got = await apply(bs, tree, updates);
              const afterRef = referenceBuild(average, after);
              const label = `avg ${average} n ${n} L ${L} mask ${mask.toString(2)} edit ${edit}`;
              expect(hex(tree.root.getAddressed().bytes), label).toBe(
                hex(afterRef.at(-1)![0]!.getAddressed().bytes),
              );
              const o = digests(ref);
              const nn = digests(afterRef);
              expect(got.removed, label).toEqual(
                new Set([...o].filter((d) => !nn.has(d))),
              );
              expect(got.added, label).toEqual(
                new Set([...nn].filter((d) => !o.has(d))),
              );
              checked++;
            }
          }
        }
      }
      expect(checked).toBeGreaterThan(100);
    }, 300_000);
  }
});
