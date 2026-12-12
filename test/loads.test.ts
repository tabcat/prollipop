/**
 * How many buckets mutate and diff load, and diff's range checks on
 * untrusted trees.
 */
import { encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/sha2.js";
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { createIsBoundary } from "../src/boundary.js";
import { diff } from "../src/diff.js";
import { DefaultEntry } from "../src/impls.js";
import { cloneTree, createEmptyTree, loadTree, mutate } from "../src/index.js";
import type { ProllyTree } from "../src/interface.js";
import { Update } from "../src/mutate.js";
import {
  sha256 as sha256Hasher,
  testHasherList,
  testHashers,
} from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, sha256Cid, valueOf } from "./helpers/utils.js";

const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));

class Counting extends MemoryBlockstore {
  gets = 0;
  override get(...args: Parameters<MemoryBlockstore["get"]>) {
    this.gets++;
    return super.get(...args);
  }
}

async function apply(bs: MemoryBlockstore, tree: ProllyTree, u: Update[][]) {
  for await (const d of mutate(storeOf(bs), tree, u))
    for (const [, a] of d.buckets)
      if (a) await bs.put(a.getAddressed().cid, a.getAddressed().bytes);
}

describe("loads only what it needs", () => {
  it("mutate: point updates load O(height) buckets per window", async () => {
    const bs = new Counting();
    const tree = createEmptyTree({ hashers: testHashers, average: 32 });
    const N = 50_000;
    await apply(bs, tree, [Array.from({ length: N }, (_, i) => entryOf(i, 0))]);
    const height = tree.root.level;
    const results: Record<string, number> = {};
    for (const [name, keys] of [
      ["one", [N / 2]],
      ["five-far", [1000, 11000, 21000, 31000, 41000]],
    ] as [string, number[]][]) {
      bs.gets = 0;
      await apply(bs, tree, [keys.map((k) => entryOf(k, 1))]);
      results[name] = bs.gets;
    }
    bs.gets = 0;
    await apply(bs, tree, [[entryOf(N / 2, 1), numberToBytes(N + 5)]]); // no-ops
    results["noop"] = bs.gets;
    expect(results["noop"]).toBeLessThanOrEqual(4);
    expect(results["one"]).toBeLessThanOrEqual(2 * (height + 1));
    expect(results["five-far"]).toBeLessThanOrEqual(5 * 2 * (height + 1));
  }, 60_000);

  it("diff: loads only differing buckets", async () => {
    const bs = new Counting();
    const left = createEmptyTree({ hashers: testHashers, average: 32 });
    await apply(bs, left, [
      Array.from({ length: 50_000 }, (_, i) => entryOf(i, 0)),
    ]);
    const right = cloneTree(left);
    await apply(bs, right, [[entryOf(25_000, 1)]]);
    bs.gets = 0;
    for await (const _ of diff(storeOf(bs), left, right)) {
      // drain
    }
    expect(bs.gets).toBeLessThanOrEqual(2 * left.root.level + 4);
  }, 60_000);
});

describe("diff rejects a child below its lower range bound", () => {
  it("rejects", async () => {
    const average = 4;
    const isB = createIsBoundary(sha256Hasher, average, 0);
    const e = (k: number) => entryOf(k, 0);
    // x0 not a boundary, a a boundary (so X = [x0, a] closes at a)
    let x0 = -1,
      a = -1;
    for (let k = 0; a < 0; k++) {
      if (x0 < 0 && !isB(e(k))) x0 = k;
      else if (x0 >= 0 && k > x0 && isB(e(k))) a = k;
    }
    const c = a + 1;
    const bs = new MemoryBlockstore();
    const store = async (bytes: Uint8Array) => {
      const cid = sha256Cid(sha256(bytes));
      await bs.put(cid, bytes);
      return cid;
    };
    const X = await store(
      encode({
        v: 1,
        mh: 0x12,
        average,
        level: 0,
        entries: [
          [numberToBytes(x0), valueOf(0)],
          [numberToBytes(a), valueOf(0)],
        ],
      }),
    );
    // Y repeats x0 (<= a): outside its range (a, c]
    const Y = await store(
      encode({
        v: 1,
        mh: 0x12,
        average,
        level: 0,
        entries: [
          [numberToBytes(x0), valueOf(0)],
          [numberToBytes(c), valueOf(0)],
        ],
      }),
    );
    const rootBytes = encode({
      v: 1,
      mh: 0x12,
      average,
      level: 1,
      entries: [
        [numberToBytes(a), X],
        [numberToBytes(c), Y],
      ],
    });
    await store(rootBytes);
    const bad = await loadTree(storeOf(bs), sha256Cid(sha256(rootBytes)), {
      hashers: testHasherList,
    });
    const drain = async () => {
      for await (const _ of diff(
        storeOf(bs),
        createEmptyTree({ hashers: testHashers, average }),
        bad,
      )) {
        // drain
      }
    };
    await expect(drain()).rejects.toThrow(
      "Entry must be greater than min key range.",
    );
  });
});

describe("search and range descend once", () => {
  it("load exactly the key's path from a fresh cursor", async () => {
    const { search, range } = await import("../src/index.js");
    const bs = new Counting();
    const tree = createEmptyTree({ hashers: testHashers, average: 4 });
    const N = 3000;
    await apply(bs, tree, [Array.from({ length: N }, (_, i) => entryOf(i, 0))]);
    const height = tree.root.level;
    expect(height).toBeGreaterThan(2);
    for (const k of [N / 2, N - 3, 7]) {
      bs.gets = 0;
      for await (const _ of search(storeOf(bs), tree, [[numberToBytes(k)]]));
      // the root is in memory: one load per level below it
      expect(bs.gets, `search ${k}`).toBe(height);
      bs.gets = 0;
      const out: number[] = [];
      for await (const es of range(storeOf(bs), tree, [
        numberToBytes(k),
        numberToBytes(k + 1),
      ]))
        for (const e of es)
          out.push(new DataView(e.key.buffer, e.key.byteOffset).getUint32(0));
      expect(out).toEqual([k]);
      // the key's path, then at most the path to the next bucket
      expect(bs.gets, `range ${k}`).toBeLessThanOrEqual(2 * height);
    }
  });
});
