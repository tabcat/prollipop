/**
 * diff's bounded loads and streamed yields: at most `concurrency` loads in
 * flight, at most `concurrency` buckets per yield, and concatenated diffs
 * that match the reference whatever the cap.
 */
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { diff } from "../src/diff.js";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, mutate, sync } from "../src/index.js";
import type { Entry, ProllyTree } from "../src/interface.js";
import { testHashers } from "./helpers/hashers.js";
import { referenceBuild, referenceEntryDiff } from "./helpers/reference.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const entryOf = (k: number, v = 0) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));
const show = (ds: [Entry | null, Entry | null][]) =>
  ds.map(([o, n]) => [
    o && hex(o.key),
    o && hex(o.val.bytes),
    n && hex(n.key),
    n && hex(n.val.bytes),
  ]);

/** Counts gets in flight; each get waits a tick so loads overlap. */
class Tracking extends MemoryBlockstore {
  inFlight = 0;
  maxInFlight = 0;
  override async *get(...args: Parameters<MemoryBlockstore["get"]>) {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise((r) => setTimeout(r, 0));
      yield* super.get(...args);
    } finally {
      this.inFlight--;
    }
  }
}

async function build(
  bs: MemoryBlockstore,
  entries: Entry[],
  average = 4,
): Promise<ProllyTree> {
  const tree = createEmptyTree({ hashers: testHashers, average });
  for await (const d of mutate(storeOf(bs), tree, [entries]))
    for (const [, a] of d.buckets)
      if (a != null) {
        const { cid, bytes } = a.getAddressed();
        await bs.put(cid, bytes);
      }
  return tree;
}

const leftEntries = Array.from({ length: 2000 }, (_, i) => entryOf(i * 2));
// every third key changed, some removed, some added
const rightEntries = Array.from(
  { length: 2100 },
  (_, i) => i * 2 + (i % 5 === 0 ? 1 : 0),
)
  .filter((k) => k % 7 !== 0)
  .map((k) => entryOf(k, k % 3 === 0 ? 1 : 0));

describe("diff streaming", () => {
  for (const concurrency of [1, 3, 32]) {
    it(`concurrency ${concurrency}: bounded loads, small yields, same diffs`, async () => {
      const bs = new Tracking();
      const left = await build(bs, leftEntries);
      const right = await build(bs, rightEntries);
      bs.maxInFlight = 0;

      const entries: [Entry | null, Entry | null][] = [];
      const removed = new Set<string>();
      const added = new Set<string>();
      let yields = 0;
      for await (const d of diff(storeOf(bs), left, right, undefined, {
        concurrency,
      })) {
        yields++;
        expect(d.buckets.length).toBeLessThanOrEqual(concurrency);
        entries.push(...d.entries);
        for (const [r, a] of d.buckets) {
          if (r != null)
            removed.add(hex(r.getAddressed().cid.multihash.digest));
          if (a != null) added.add(hex(a.getAddressed().cid.multihash.digest));
        }
      }

      expect(bs.maxInFlight).toBeLessThanOrEqual(concurrency);
      if (concurrency > 1) expect(bs.maxInFlight).toBeGreaterThan(1);
      expect(yields).toBeGreaterThan(2);

      expect(show(entries)).toEqual(
        show(referenceEntryDiff(leftEntries, rightEntries)),
      );
      const digests = (es: Entry[]) =>
        new Set(
          referenceBuild(4, es)
            .flat()
            .map((b) => hex(b.getAddressed().cid.multihash.digest)),
        );
      const l = digests(leftEntries);
      const r = digests(rightEntries);
      expect(removed).toEqual(new Set([...l].filter((d) => !r.has(d))));
      expect(added).toEqual(new Set([...r].filter((d) => !l.has(d))));
    });
  }

  it("yields level-0 entry diffs before reading the whole level", async () => {
    const bs = new Tracking();
    const left = createEmptyTree({ hashers: testHashers, average: 4 });
    const right = await build(bs, leftEntries);
    let entryYields = 0;
    for await (const d of diff(storeOf(bs), left, right, undefined, {
      concurrency: 4,
    })) {
      if (d.entries.length > 0) entryYields++;
    }
    expect(entryYields).toBeGreaterThan(10);
  });

  it("rejects a concurrency that is not a positive integer", async () => {
    const bs = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers, average: 4 });
    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      await expect(
        (async () => {
          for await (const _ of diff(storeOf(bs), tree, tree, undefined, {
            concurrency,
          }));
        })(),
      ).rejects.toThrow(RangeError);
    }
  });

  it("sync keeps remote loads under the cap and stores the whole tree", async () => {
    const remote = new Tracking();
    const source = await build(remote, leftEntries);
    remote.maxInFlight = 0;
    const local = new MemoryBlockstore();
    const target = createEmptyTree({ hashers: testHashers, average: 4 });
    await local.put(
      target.root.getAddressed().cid,
      target.root.getAddressed().bytes,
    );
    for await (const cids of sync(
      storeOf(local),
      target,
      source,
      storeOf(remote),
      {
        concurrency: 2,
      },
    )) {
      expect(cids.length).toBeLessThanOrEqual(2);
    }
    expect(remote.maxInFlight).toBeLessThanOrEqual(2);
    expect(target.root).toBe(source.root);
    for (const b of referenceBuild(4, leftEntries).flat()) {
      expect(await local.has(b.getAddressed().cid)).toBe(true);
    }
  });
});
