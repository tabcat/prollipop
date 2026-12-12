/**
 * Random campaign against the reference builder. The default suite runs a
 * short fixed one (seeds 1-200, bounded time, so a hang fails instead of
 * blocking). A long one is opt-in:
 * Run with: FUZZ_ITERATIONS=2000 npx vitest run test/fuzz.test.ts
 * Each failure prints its seed so it can be replayed with FUZZ_SEED.
 */

import { decode } from "@ipld/dag-cbor";
import { MemoryBlockstore } from "blockstore-core/memory";
import { CID } from "multiformats/cid";
import { describe, expect, it } from "vitest";
import { compareBytes } from "../src/compare.js";
import { diff } from "../src/diff.js";
import { DefaultEntry } from "../src/impls.js";
import {
  cloneTree,
  createEmptyTree,
  loadTree,
  merge,
  mutate,
  range,
  search,
  sync,
} from "../src/index.js";
import type { Entry, KeyLike, ProllyTree } from "../src/interface.js";
import { Update } from "../src/mutate.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";
import { referenceBuild, referenceEntryDiff } from "./helpers/reference.js";
import { storeOf } from "./helpers/store.js";
import {
  getBytes,
  numberToBytes,
  sha256Cid,
  valueNum,
  valueOf,
} from "./helpers/utils.js";

const ITERATIONS = Number(process.env["FUZZ_ITERATIONS"] ?? 0);
const FIXED_SEED = process.env["FUZZ_SEED"];

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const num = (u: Uint8Array) =>
  new DataView(u.buffer, u.byteOffset, 4).getUint32(0);
const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));
const sorted = (m: Map<number, number>) =>
  [...m.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => entryOf(k, v));
const digestsOf = (levels: ReturnType<typeof referenceBuild>) =>
  new Set(levels.flat().map((b) => hex(b.getAddressed().cid.multihash.digest)));
const show = (ds: [Entry | null, Entry | null][]) =>
  ds.map(
    ([o, n]) =>
      `${o ? num(o.key) + ":" + valueNum(o.val) : "-"}>${n ? num(n.key) + ":" + valueNum(n.val) : "-"}`,
  );

async function store(
  bs: MemoryBlockstore,
  tree: ProllyTree,
  updates: AsyncIterable<Update[]> | Update[][],
) {
  const removed = new Set<string>();
  const added = new Set<string>();
  const entries: [Entry | null, Entry | null][] = [];
  for await (const d of mutate(storeOf(bs), tree, updates)) {
    entries.push(...d.entries);
    for (const [r, a] of d.buckets) {
      if (r) removed.add(hex(r.getAddressed().cid.multihash.digest));
      if (a) {
        added.add(hex(a.getAddressed().cid.multihash.digest));
        await bs.put(a.getAddressed().cid, a.getAddressed().bytes);
      }
    }
  }
  return { removed, added, entries };
}

async function reachable(bs: MemoryBlockstore, tree: ProllyTree) {
  const seen = new Set([hex(tree.root.getAddressed().cid.multihash.digest)]);
  const visit = async (digest: Uint8Array, level: number) => {
    if (level === 0) return;
    const { entries } = decode(await getBytes(bs, sha256Cid(digest))) as {
      entries: [Uint8Array, CID][];
    };
    for (const [, child] of entries) {
      seen.add(hex(child.multihash.digest));
      await visit(child.multihash.digest, level - 1);
    }
  };
  await visit(tree.root.getAddressed().cid.multihash.digest, tree.root.level);
  return seen;
}

/** Random update batch over a model, in one of several shapes. */
function updatesFor(
  rnd: () => number,
  model: Map<number, number>,
  space: number,
): Update[] {
  const base = new Map(model);
  const keys = [...model.keys()].sort((a, b) => a - b);
  const out = new Map<number, Update>();
  const shape = Math.floor(rnd() * 6);
  const set = (k: number) => {
    const v = Math.floor(rnd() * 4);
    model.set(k, v);
    out.set(k, entryOf(k, v));
  };
  const del = (k: number) => {
    model.delete(k);
    out.set(k, numberToBytes(k));
  };
  if (shape === 0) {
    // a few point edits anywhere
    for (let i = 0; i < 1 + rnd() * 3; i++) {
      const k = Math.floor(rnd() * space);
      rnd() < 0.5 ? del(k) : set(k);
    }
  } else if (shape === 1 && keys.length > 0) {
    // delete a run, often a suffix or prefix
    const a = Math.floor(rnd() * keys.length);
    const len = 1 + Math.floor(rnd() * (keys.length - a));
    const run =
      rnd() < 0.3
        ? keys.slice(0, len)
        : rnd() < 0.5
          ? keys.slice(keys.length - len)
          : keys.slice(a, a + len);
    run.forEach(del);
  } else if (shape === 2) {
    // append past the end
    const max = keys.length ? keys[keys.length - 1]! : 0;
    for (let k = max + 1; k < max + 1 + rnd() * 50; k++) set(k);
  } else if (shape === 3) {
    // dense random mix
    for (let i = 0; i < rnd() * space * 0.3; i++) {
      const k = Math.floor(rnd() * space);
      const r = rnd();
      if (r < 0.4) del(k);
      else if (r < 0.5 && model.has(k)) {
        // strict remove, matching or not
        const v = rnd() < 0.5 ? model.get(k)! : 99;
        if (model.get(k) === v) model.delete(k);
        out.set(k, { ...entryOf(k, v), strict: true as const });
      } else set(k);
    }
  } else if (shape === 4 && keys.length > 6) {
    // keep only a few
    const keep = 1 + Math.floor(rnd() * 5);
    const a = Math.floor(rnd() * (keys.length - keep));
    keys.filter((_, i) => i < a || i >= a + keep).forEach(del);
  } else {
    // no-op updates
    for (const k of keys.slice(0, 3)) out.set(k, entryOf(k, model.get(k)!));
    out.set(space * 10, numberToBytes(space * 10));
  }
  const updates = [...out.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, u]) => u);
  // only the last update per key is sent: derive the expected entries from
  // exactly what is sent, not from the generator's running model
  model.clear();
  for (const [k, v] of base) model.set(k, v);
  for (const u of updates) {
    if (u instanceof Uint8Array) model.delete(num(u));
    else if ("strict" in u) {
      if (model.get(num(u.key)) === valueNum(u.val)) model.delete(num(u.key));
    } else model.set(num(u.key), valueNum(u.val));
  }
  return updates;
}

async function oneRun(seed: number) {
  const rnd = mulberry32(seed);
  const average = [2, 3, 4, 8, 32][Math.floor(rnd() * 5)]!;
  const space = average >= 32 ? 3000 : 300;
  const bs = new MemoryBlockstore();
  const tree = createEmptyTree({ hashers: testHashers, average });
  await bs.put(tree.root.getAddressed().cid, tree.root.getAddressed().bytes);
  const model = new Map<number, number>();
  // small caps split levels into many yields; from the seed, so the random
  // sequence (and so every other choice) is unchanged
  const concurrency = [1, 2, 3, 32][seed % 4]!;
  const label = (what: string) =>
    `seed ${seed} average ${average} concurrency ${concurrency}: ${what}`;

  for (let step = 0; step < 10; step++) {
    const before = sorted(model);
    const beforeRef = referenceBuild(average, before);
    const updates = updatesFor(rnd, model, space);
    // split into batches of random sizes, sometimes async
    const batches: Update[][] = [];
    for (let i = 0; i < updates.length; ) {
      const n = 1 + Math.floor(rnd() * 8);
      batches.push(updates.slice(i, i + n));
      i += n;
    }
    if (process.env["FUZZ_DEBUG"] != null) {
      console.log(
        "STEP",
        step,
        "before",
        JSON.stringify(before.map((e) => [num(e.key), valueNum(e.val)])),
        "updates",
        JSON.stringify(
          updates.map((u) =>
            u instanceof Uint8Array
              ? ["rm", num(u)]
              : "strict" in u
                ? ["strict", num(u.key), valueNum(u.val)]
                : ["set", num(u.key), valueNum(u.val)],
          ),
        ),
        "batches",
        JSON.stringify(batches.map((b) => b.length)),
      );
    }
    const got = await store(bs, tree, batches);
    const after = sorted(model);
    const afterRef = referenceBuild(average, after);
    const l = label(`mutate step ${step}`);
    expect(hex(tree.root.getAddressed().bytes), l).toBe(
      hex(afterRef.at(-1)![0]!.getAddressed().bytes),
    );
    expect(await reachable(bs, tree), l).toEqual(digestsOf(afterRef));
    expect(show(got.entries), l).toEqual(
      show(referenceEntryDiff(before, after)),
    );
    const o = digestsOf(beforeRef);
    const n = digestsOf(afterRef);
    expect(got.removed, l).toEqual(new Set([...o].filter((d) => !n.has(d))));
    expect(got.added, l).toEqual(new Set([...n].filter((d) => !o.has(d))));
  }

  // a second tree for diff, merge and sync
  const other = createEmptyTree({ hashers: testHashers, average });
  const otherModel = new Map<number, number>();
  for (let k = 0; k < space; k++)
    if (rnd() < 0.3) otherModel.set(k, Math.floor(rnd() * 4));
  if (rnd() < 0.5)
    for (const [k, v] of model) if (rnd() < 0.8) otherModel.set(k, v);
  await store(bs, other, [sorted(otherModel)]);

  // diff
  {
    const entries: [Entry | null, Entry | null][] = [];
    const removed = new Set<string>();
    const added = new Set<string>();
    for await (const d of diff(storeOf(bs), tree, other, undefined, {
      concurrency,
    })) {
      entries.push(...d.entries);
      for (const [r, a] of d.buckets) {
        if (r) removed.add(hex(r.getAddressed().cid.multihash.digest));
        if (a) added.add(hex(a.getAddressed().cid.multihash.digest));
      }
    }
    const l = label("diff");
    expect(show(entries), l).toEqual(
      show(referenceEntryDiff(sorted(model), sorted(otherModel))),
    );
    const a = digestsOf(referenceBuild(average, sorted(model)));
    const b = digestsOf(referenceBuild(average, sorted(otherModel)));
    expect(removed, l).toEqual(new Set([...a].filter((d) => !b.has(d))));
    expect(added, l).toEqual(new Set([...b].filter((d) => !a.has(d))));
  }

  // search and range
  {
    const keys = [
      ...new Set(
        Array.from({ length: 20 }, () => Math.floor(rnd() * space * 1.2)),
      ),
    ].sort((a, b) => a - b);
    const found: KeyLike[] = [];
    for await (const r of search(storeOf(bs), tree, [
      keys.map((k) => numberToBytes(k)),
    ]))
      found.push(...r);
    const l = label("search");
    expect(found.length, l).toBe(keys.length);
    found.forEach((r, i) => {
      const k = keys[i]!;
      if (model.has(k))
        expect("val" in r && valueNum(r.val), l).toBe(model.get(k));
      else expect(r instanceof Uint8Array, l).toBe(true);
    });
    const lo = Math.floor(rnd() * space);
    const hi = lo + Math.floor(rnd() * space);
    const got: number[] = [];
    for await (const es of range(storeOf(bs), tree, [
      numberToBytes(lo),
      numberToBytes(hi),
    ]))
      got.push(...es.map((e) => num(e.key)));
    if (process.env["FUZZ_DEBUG"] != null) {
      console.log(
        "DEBUG model",
        [...model.keys()].sort((a, b) => a - b).join(","),
        "root level",
        tree.root.level,
        "root entries",
        tree.root.entries.map((e) => num(e.key)).join(","),
      );
    }
    expect(got, label(`range ${lo}..${hi}`)).toEqual(
      [...model.keys()].filter((k) => k >= lo && k < hi).sort((a, b) => a - b),
    );
  }

  // merge other into a copy of tree, choosing the source on conflicts half the time
  {
    const target = cloneTree(tree);
    const pickSource = rnd() < 0.5;
    for await (const d of merge(
      storeOf(bs),
      target,
      other,
      undefined,
      (a, b) => (pickSource ? b : a),
      { concurrency },
    )) {
      for (const [, a] of d.buckets)
        if (a) await bs.put(a.getAddressed().cid, a.getAddressed().bytes);
    }
    const expected = new Map(model);
    for (const [k, v] of otherModel)
      if (!expected.has(k) || pickSource) expected.set(k, v);
    const ref = referenceBuild(average, sorted(expected));
    expect(
      hex(target.root.getAddressed().cid.multihash.digest),
      label("merge"),
    ).toBe(hex(ref.at(-1)![0]!.getAddressed().cid.multihash.digest));
  }

  // sync other into a fresh local store holding only tree
  {
    const local = new MemoryBlockstore();
    for (const d of await reachable(bs, tree)) {
      const cid = sha256Cid(Uint8Array.from(Buffer.from(d, "hex")));
      await local.put(cid, await getBytes(bs, cid));
    }
    const target = cloneTree(tree);
    for await (const _ of sync(storeOf(local), target, other, storeOf(bs), {
      concurrency,
    })) {
      // drain
    }
    // every bucket of the source tree is now stored locally
    for (const d of digestsOf(referenceBuild(average, sorted(otherModel)))) {
      const cid = sha256Cid(Uint8Array.from(Buffer.from(d, "hex")));
      expect(await local.has(cid), label("sync stores " + d)).toBe(true);
    }
    const reloaded = await loadTree(
      storeOf(local),
      target.root.getAddressed().cid,
      {
        hashers: testHasherList,
      },
    );
    for await (const d of diff(storeOf(local), reloaded, other, storeOf(bs))) {
      expect(d.entries.length + d.buckets.length, label("sync")).toBe(0);
    }
  }

  void compareBytes;
}

describe("fuzz", () => {
  it.skipIf(ITERATIONS !== 0 || FIXED_SEED != null)(
    "fixed short campaign",
    async () => {
      for (let seed = 1; seed <= 200; seed++) {
        await oneRun(seed);
      }
    },
    60_000,
  );

  it.skipIf(ITERATIONS === 0 && FIXED_SEED == null)(
    "random campaign",
    async () => {
      if (FIXED_SEED != null) {
        await oneRun(Number(FIXED_SEED));
        return;
      }
      const start = Number(process.env["FUZZ_START"] ?? 1);
      for (let seed = start; seed < start + ITERATIONS; seed++) {
        await oneRun(seed);
      }
    },
    24 * 60 * 60 * 1000,
  );
});
