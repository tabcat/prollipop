/**
 * Random insert/delete histories checked against the reference builder:
 * history independence, canonical bytes, and exact entry
 * and bucket diffs.
 */

import { decode } from "@ipld/dag-cbor";
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { compareBytes } from "../src/compare.js";
import { diff } from "../src/diff.js";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, mutate } from "../src/index.js";
import type { Entry, ProllyTree } from "../src/interface.js";
import { Update } from "../src/mutate.js";
import { bucketDigestToCid } from "../src/utils.js";
import { referenceBuild, referenceEntryDiff } from "./helpers/reference.js";
import { numberToBytes } from "./helpers/utils.js";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), numberToBytes(v));

/** Digests of every bucket reachable from the root, read from raw blocks. */
async function reachable(
  blockstore: MemoryBlockstore,
  tree: ProllyTree,
): Promise<Set<string>> {
  const seen = new Set<string>();
  const stack: Uint8Array[] = [tree.root.getAddressed().digest];
  seen.add(hex(tree.root.getAddressed().digest));
  const rootLevel = tree.root.level;
  if (rootLevel === 0) return seen;

  const visit = async (digest: Uint8Array, level: number) => {
    if (level === 0) return;
    const bytes = await blockstore.get(bucketDigestToCid(digest));
    const { entries } = decode(bytes) as {
      entries: [Uint8Array, Uint8Array][];
    };
    for (const [, child] of entries) {
      seen.add(hex(child));
      await visit(child, level - 1);
    }
  };
  await visit(stack[0]!, rootLevel);
  return seen;
}

interface Applied {
  entryDiffs: [Entry | null, Entry | null][];
  removed: string[];
  added: string[];
}

async function apply(
  blockstore: MemoryBlockstore,
  tree: ProllyTree,
  updates: Update[][],
): Promise<Applied> {
  const out: Applied = { entryDiffs: [], removed: [], added: [] };
  for await (const d of mutate(blockstore, tree, updates)) {
    out.entryDiffs.push(...d.entries);
    for (const [r, a] of d.buckets) {
      if (r != null) out.removed.push(hex(r.getAddressed().digest));
      if (a != null) {
        out.added.push(hex(a.getAddressed().digest));
        const { digest, bytes } = a.getAddressed();
        await blockstore.put(bucketDigestToCid(digest), bytes);
      }
    }
  }
  return out;
}

const digestsOf = (levels: ReturnType<typeof referenceBuild>) =>
  new Set(levels.flat().map((b) => hex(b.getAddressed().digest)));

const sortedModel = (model: Map<number, number>) =>
  [...model.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([k, v]) => entryOf(k, v));

async function runHistory(
  average: number,
  seed: number,
  steps: number,
  keySpace: number,
) {
  const rnd = mulberry32(seed);
  const blockstore = new MemoryBlockstore();
  const tree = createEmptyTree({ average });
  {
    const { digest, bytes } = tree.root.getAddressed();
    await blockstore.put(bucketDigestToCid(digest), bytes);
  }
  const model = new Map<number, number>();

  for (let step = 0; step < steps; step++) {
    const before = sortedModel(model);
    const beforeRef = referenceBuild(average, before);

    const keys = new Set<number>();
    const n = 1 + Math.floor(rnd() * keySpace * 0.3);
    for (let i = 0; i < n; i++) keys.add(Math.floor(rnd() * keySpace));
    const updates: Update[] = [...keys]
      .sort((a, b) => a - b)
      .map((k) => {
        const r = rnd();
        if (r < 0.35) {
          model.delete(k);
          return numberToBytes(k);
        }
        if (r < 0.45) {
          // strict remove: only removes when the value matches
          const v = Math.floor(rnd() * 3);
          if (model.get(k) === v) model.delete(k);
          return { ...entryOf(k, v), strict: true as const };
        }
        const v = Math.floor(rnd() * 3);
        model.set(k, v);
        return entryOf(k, v);
      });

    // split into a few batches to exercise streamed input
    const batches: Update[][] = [];
    for (let i = 0; i < updates.length; i += 7)
      batches.push(updates.slice(i, i + 7));

    const applied = await apply(blockstore, tree, batches);

    const after = sortedModel(model);
    const afterRef = referenceBuild(average, after);
    const refRoot = afterRef[afterRef.length - 1]![0]!;

    const label = `average ${average} seed ${seed} step ${step}`;
    expect(hex(tree.root.getAddressed().digest), label).toBe(
      hex(refRoot.getAddressed().digest),
    );
    expect(hex(tree.root.getAddressed().bytes), label).toBe(
      hex(refRoot.getAddressed().bytes),
    );
    expect(tree.root.level, label).toBe(refRoot.level);

    // every bucket of the new tree is stored and is a reference bucket
    expect(await reachable(blockstore, tree), label).toEqual(
      digestsOf(afterRef),
    );

    // entry diffs are exactly the changes
    expect(
      applied.entryDiffs.map(([o, n]) => [
        o && hex(o.key),
        o && hex(o.val),
        n && hex(n.key),
        n && hex(n.val),
      ]),
      label,
    ).toEqual(
      referenceEntryDiff(before, after).map(([o, n]) => [
        o && hex(o.key),
        o && hex(o.val),
        n && hex(n.key),
        n && hex(n.val),
      ]),
    );

    // bucket diffs are exactly the buckets leaving and joining the tree
    const oldSet = digestsOf(beforeRef);
    const newSet = digestsOf(afterRef);
    expect(new Set(applied.removed), label).toEqual(
      new Set([...oldSet].filter((d) => !newSet.has(d))),
    );
    expect(new Set(applied.added), label).toEqual(
      new Set([...newSet].filter((d) => !oldSet.has(d))),
    );
  }
}

describe("random histories match the reference build", () => {
  for (const average of [2, 3, 4, 8, 32]) {
    it(`average ${average}`, async () => {
      for (let seed = 1; seed <= 12; seed++) {
        await runHistory(
          average,
          seed * 7919 + average,
          12,
          average >= 32 ? 3000 : 200,
        );
      }
    }, 120_000);
  }
});

describe("edge cases", () => {
  const build = async (average: number, ids: number[]) => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ average });
    await apply(blockstore, tree, [ids.map((i) => entryOf(i, 0))]);
    return { blockstore, tree };
  };

  const expectReference = (
    tree: ProllyTree,
    average: number,
    ids: number[],
    v = 0,
  ) => {
    const ref = referenceBuild(
      average,
      ids.map((i) => entryOf(i, v)),
    );
    expect(hex(tree.root.getAddressed().digest)).toBe(
      hex(ref[ref.length - 1]![0]!.getAddressed().digest),
    );
  };

  it("deletes every entry of the head bucket", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    const last = ref4LastBucketIds(ids);
    await apply(blockstore, tree, [last.map((i) => numberToBytes(i))]);
    expectReference(
      tree,
      4,
      ids.filter((i) => !last.includes(i)),
    );
  });

  it("shrinks the height", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    await apply(blockstore, tree, [ids.slice(2).map((i) => numberToBytes(i))]);
    expectReference(tree, 4, [0, 1]);
  });

  it("deletes everything", async () => {
    const ids = Array.from({ length: 300 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    await apply(blockstore, tree, [ids.map((i) => numberToBytes(i))]);
    expectReference(tree, 4, []);
  });

  it("no-op updates give no diffs and keep the root", async () => {
    const ids = Array.from({ length: 300 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    const root = hex(tree.root.getAddressed().digest);
    const applied = await apply(blockstore, tree, [
      [entryOf(5, 0), { ...entryOf(7, 9), strict: true }, numberToBytes(1000)],
    ]);
    expect(applied).toEqual({ entryDiffs: [], removed: [], added: [] });
    expect(hex(tree.root.getAddressed().digest)).toBe(root);
  });

  it("builds large trees at average 2 (no level cap)", async () => {
    const ids = Array.from({ length: 5000 }, (_, i) => i);
    const { tree } = await build(2, ids);
    expectReference(tree, 2, ids);
  }, 60_000);
});

/** Ids in the head (last) bucket of the reference tree's level 0 at average 4. */
function ref4LastBucketIds(ids: number[]): number[] {
  const ref = referenceBuild(
    4,
    ids.map((i) => entryOf(i, 0)),
  );
  const head = ref[0]![ref[0]!.length - 1]!;
  return head.entries.map((e) =>
    new DataView(e.key.buffer, e.key.byteOffset, 4).getUint32(0),
  );
}

describe("diff matches the reference", () => {
  /** Builds a random tree by mutation and returns it with its entries. */
  const randomTree = async (
    blockstore: MemoryBlockstore,
    average: number,
    rnd: () => number,
    keySpace: number,
  ) => {
    const model = new Map<number, number>();
    for (let k = 0; k < keySpace; k++) {
      if (rnd() < 0.5) model.set(k, Math.floor(rnd() * 2));
    }
    const entries = sortedModel(model);
    const tree = createEmptyTree({ average });
    await apply(blockstore, tree, [entries]);
    return { tree, entries };
  };

  for (const average of [2, 4, 32]) {
    it(`average ${average}`, async () => {
      const rnd = mulberry32(average * 31);
      for (let trial = 0; trial < 25; trial++) {
        const blockstore = new MemoryBlockstore();
        const keySpace = average >= 32 ? 2000 : 150;
        const left = await randomTree(blockstore, average, rnd, keySpace);
        // the right tree: a few changes, or an unrelated tree, or a much smaller one
        const kind = trial % 3;
        const right =
          kind === 2
            ? await randomTree(
                blockstore,
                average,
                rnd,
                Math.floor(keySpace / 20),
              )
            : await randomTree(blockstore, average, rnd, keySpace);
        if (kind === 0) {
          // derive right from left with a few edits instead
          const model = new Map(
            left.entries.map((e) => [
              new DataView(e.key.buffer, e.key.byteOffset, 4).getUint32(0),
              new DataView(e.val.buffer, e.val.byteOffset, 4).getUint32(0),
            ]),
          );
          for (let i = 0; i < 5; i++) {
            const k = Math.floor(rnd() * keySpace);
            rnd() < 0.5 ? model.delete(k) : model.set(k, 7);
          }
          right.entries = sortedModel(model);
          right.tree = createEmptyTree({ average });
          await apply(blockstore, right.tree, [right.entries]);
        }

        const entryDiffs: [Entry | null, Entry | null][] = [];
        const removed: string[] = [];
        const added: string[] = [];
        for await (const d of diff(blockstore, left.tree, right.tree)) {
          entryDiffs.push(...d.entries);
          for (const [r, a] of d.buckets) {
            if (r != null) removed.push(hex(r.getAddressed().digest));
            if (a != null) added.push(hex(a.getAddressed().digest));
          }
        }

        const label = `average ${average} trial ${trial}`;
        const show = (ds: [Entry | null, Entry | null][]) =>
          ds.map(([o, n]) => [
            o && hex(o.key),
            o && hex(o.val),
            n && hex(n.key),
            n && hex(n.val),
          ]);
        expect(show(entryDiffs), label).toEqual(
          show(referenceEntryDiff(left.entries, right.entries)),
        );
        // entry diffs come out in key order
        for (let i = 1; i < entryDiffs.length; i++) {
          const k = (d: [Entry | null, Entry | null]) => (d[0] ?? d[1])!.key;
          expect(
            compareBytes(k(entryDiffs[i - 1]!), k(entryDiffs[i]!)),
            label,
          ).toBeLessThan(0);
        }

        const l = digestsOf(referenceBuild(average, left.entries));
        const r = digestsOf(referenceBuild(average, right.entries));
        expect(new Set(removed), label).toEqual(
          new Set([...l].filter((d) => !r.has(d))),
        );
        expect(new Set(added), label).toEqual(
          new Set([...r].filter((d) => !l.has(d))),
        );
        expect(removed.length, label).toBe(new Set(removed).size);
        expect(added.length, label).toBe(new Set(added).size);
      }
    }, 120_000);
  }
});
