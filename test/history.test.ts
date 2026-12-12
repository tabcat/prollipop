/**
 * Random insert/delete histories checked against the reference builder:
 * history independence, canonical bytes, and exact entry
 * and bucket diffs.
 */

import { decode, encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/sha2.js";
import { MemoryBlockstore } from "blockstore-core/memory";
import { CID } from "multiformats/cid";
import { describe, expect, it } from "vitest";
import { createIsBoundary } from "../src/boundary.js";
import { compareBytes } from "../src/compare.js";
import { diff } from "../src/diff.js";
import { DefaultEntry, DefaultProllyTree } from "../src/impls.js";
import {
  cloneTree,
  createEmptyTree,
  loadTree,
  merge,
  mutate,
  sync,
} from "../src/index.js";
import type { Bucket, Entry, ProllyTree } from "../src/interface.js";
import { Update } from "../src/mutate.js";
import { createBucket, loadBucket } from "../src/utils.js";
import {
  sha256 as sha256Hasher,
  testHasherList,
  testHashers,
} from "./helpers/hashers.js";
import { referenceBuild, referenceEntryDiff } from "./helpers/reference.js";
import { storeOf } from "./helpers/store.js";
import {
  getBytes,
  numberToBytes,
  sha256Cid,
  valueNum,
  valueOf,
} from "./helpers/utils.js";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

// root digests for ids 0..999 with values valueOf(i % 7), at averages 4 and
// 32, from the reference builder
const KNOWN_ROOTS: string[] = [
  "0eedf2458c3c37ad1bf536b15e4c05117d22b33fbe7fdf39412b7a49042b56bb",
  "201a6970874f1e0dfd399ce97112e68b4949b6a5cb46e0dc807b93cc00c5dabe",
];

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));

/** Digests of every bucket reachable from the root, read from raw blocks. */
async function reachable(
  blockstore: MemoryBlockstore,
  tree: ProllyTree,
): Promise<Set<string>> {
  const seen = new Set<string>();
  const stack: Uint8Array[] = [tree.root.getAddressed().cid.multihash.digest];
  seen.add(hex(tree.root.getAddressed().cid.multihash.digest));
  const rootLevel = tree.root.level;
  if (rootLevel === 0) return seen;

  const visit = async (digest: Uint8Array, level: number) => {
    if (level === 0) return;
    const bytes = await getBytes(blockstore, sha256Cid(digest));
    const { entries } = decode(bytes) as {
      entries: [Uint8Array, CID][];
    };
    for (const [, child] of entries) {
      seen.add(hex(child.multihash.digest));
      await visit(child.multihash.digest, level - 1);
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
  for await (const d of mutate(storeOf(blockstore), tree, updates)) {
    out.entryDiffs.push(...d.entries);
    for (const [r, a] of d.buckets) {
      if (r != null)
        out.removed.push(hex(r.getAddressed().cid.multihash.digest));
      if (a != null) {
        out.added.push(hex(a.getAddressed().cid.multihash.digest));
        const { cid, bytes } = a.getAddressed();
        await blockstore.put(cid, bytes);
      }
    }
  }
  return out;
}

const digestsOf = (levels: ReturnType<typeof referenceBuild>) =>
  new Set(levels.flat().map((b) => hex(b.getAddressed().cid.multihash.digest)));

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
  const tree = createEmptyTree({ hashers: testHashers, average });
  {
    const { cid, bytes } = tree.root.getAddressed();
    await blockstore.put(cid, bytes);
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
    expect(hex(tree.root.getAddressed().cid.multihash.digest), label).toBe(
      hex(refRoot.getAddressed().cid.multihash.digest),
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
        o && hex(o.val.bytes),
        n && hex(n.key),
        n && hex(n.val.bytes),
      ]),
      label,
    ).toEqual(
      referenceEntryDiff(before, after).map(([o, n]) => [
        o && hex(o.key),
        o && hex(o.val.bytes),
        n && hex(n.key),
        n && hex(n.val.bytes),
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
    const tree = createEmptyTree({ hashers: testHashers, average });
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
    expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(
      hex(ref[ref.length - 1]![0]!.getAddressed().cid.multihash.digest),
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
    const root = hex(tree.root.getAddressed().cid.multihash.digest);
    const applied = await apply(blockstore, tree, [
      [entryOf(5, 0), { ...entryOf(7, 9), strict: true }, numberToBytes(1000)],
    ]);
    expect(applied).toEqual({ entryDiffs: [], removed: [], added: [] });
    expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(root);
  });

  it("empty updates keep a single-bucket tree", async () => {
    const { blockstore, tree } = await build(32, [1, 2]);
    const root = hex(tree.root.getAddressed().cid.multihash.digest);
    expect(await apply(blockstore, tree, [[]])).toEqual({
      entryDiffs: [],
      removed: [],
      added: [],
    });
    expect(await apply(blockstore, tree, [])).toEqual({
      entryDiffs: [],
      removed: [],
      added: [],
    });
    expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(root);
  });

  it("merging identical single-bucket trees changes nothing", async () => {
    const { blockstore, tree } = await build(32, [1, 2]);
    const root = hex(tree.root.getAddressed().cid.multihash.digest);
    for await (const _ of merge(storeOf(blockstore), tree, cloneTree(tree))) {
      expect.fail("no diffs expected");
    }
    expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(root);
  });

  it("rejects an invalid stored bucket that a shrink would make the root", async () => {
    // a valid level-1 root [a -> X, b -> Y] whose untouched child X is bad
    const blockstore = new MemoryBlockstore();
    const average = 4;
    const store = async (bytes: Uint8Array) => {
      const cid = sha256Cid(sha256(bytes));
      await blockstore.put(cid, bytes);
      return cid;
    };
    const a = numberToBytes(1);
    const b = numberToBytes(2);
    // X claims a key outside its range (MIN_KEY, a]
    const x = await store(
      encode({
        v: 1,
        mh: 0x12,
        average,
        level: 0,
        entries: [[numberToBytes(9), valueOf(0)]],
      }),
    );
    const y = await store(
      encode({
        v: 1,
        mh: 0x12,
        average,
        level: 0,
        entries: [[b, numberToBytes(0)]],
      }),
    );
    const rootBytes = encode({
      v: 1,
      mh: 0x12,
      average,
      level: 1,
      entries: [
        [a, x],
        [b, y],
      ],
    });
    await store(rootBytes);
    const tree = await loadTree(
      storeOf(blockstore),
      sha256Cid(sha256(rootBytes)),
      {
        hashers: testHasherList,
      },
    );

    await expect(apply(blockstore, tree, [[b]])).rejects.toThrow(TypeError);
  });

  it("lets consumers delete removed buckets once mutate is done", async () => {
    // added buckets are stored as they arrive, removed ones deleted at the end
    for (const key of [3, 500, 1000, 1999]) {
      const ids = Array.from({ length: 2000 }, (_, i) => i);
      const { blockstore, tree } = await build(4, ids);
      const removed: Bucket[] = [];
      for await (const d of mutate(storeOf(blockstore), tree, [
        [entryOf(key, 9)],
      ])) {
        for (const [r, a] of d.buckets) {
          if (r != null) removed.push(r);
          if (a != null) {
            const { cid, bytes } = a.getAddressed();
            await blockstore.put(cid, bytes);
          }
        }
      }
      for (const r of removed) await blockstore.delete(r.getAddressed().cid);
      expect(await reachable(blockstore, tree)).toEqual(
        digestsOf(
          referenceBuild(
            4,
            ids.map((i) => entryOf(i, i === key ? 9 : 0)),
          ),
        ),
      );
    }
  });

  it("keeps the tree when the input fails part way", async () => {
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    const root = hex(tree.root.getAddressed().cid.multihash.digest);
    let yielded = 0;
    const run = async (updates: AsyncIterable<Update[]> | Update[][]) => {
      for await (const _ of mutate(storeOf(blockstore), tree, updates))
        yielded++;
    };
    await expect(
      run([[numberToBytes(10)], [numberToBytes(1500)], [numberToBytes(5)]]),
    ).rejects.toThrow("keys are unsorted or duplicate.");
    async function* dies() {
      yield [numberToBytes(10)];
      yield [numberToBytes(1500)];
      throw new Error("source died");
    }
    await expect(run(dies())).rejects.toThrow("source died");
    // windows before the failure were already yielded
    expect(yielded).toBeGreaterThan(0);
    expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(root);
  });

  it("closes the input when the consumer stops early", async () => {
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    let closed = false;
    async function* updates() {
      try {
        for (let b = 0; b < 20; b++) yield [entryOf(b * 50, 7)];
      } finally {
        closed = true;
      }
    }
    for await (const _ of mutate(storeOf(blockstore), tree, updates())) break;
    expect(closed).toBe(true);
  });

  it("rejects updates that are not bytes before writing anything", async () => {
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    let yielded = 0;
    const bad = { key: numberToBytes(5000), val: "oops" } as unknown as Update;
    await expect(
      (async () => {
        for await (const _ of mutate(storeOf(blockstore), tree, [[bad]]))
          yielded++;
      })(),
    ).rejects.toThrow("invalid update");
    expect(yielded).toBe(0);
  });

  it("rejects a bad update into an empty tree before yielding anything", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers, average: 4 });
    const empty = tree.root;
    const bad = { key: numberToBytes(5000), val: "oops" } as unknown as Update;
    let yielded = 0;
    await expect(
      (async () => {
        for await (const _ of mutate(storeOf(blockstore), tree, [
          Array.from({ length: 200 }, (_, i) => entryOf(i, 0)),
          [bad],
        ]))
          yielded++;
      })(),
    ).rejects.toThrow("invalid update");
    expect(yielded).toBe(0);
    expect(tree.root).toBe(empty);
  });

  it("keeps the old root while yielding", async () => {
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    expect(tree.root.level).toBeGreaterThanOrEqual(2);
    const old = tree.root;
    let yielded = 0;
    for await (const d of mutate(storeOf(blockstore), tree, [
      [entryOf(1000, 9)],
    ])) {
      expect(tree.root).toBe(old);
      yielded++;
      for (const [, a] of d.buckets) {
        if (a != null) {
          const { cid, bytes } = a.getAddressed();
          await blockstore.put(cid, bytes);
        }
      }
    }
    expect(yielded).toBeGreaterThan(1);
    const ref = referenceBuild(
      4,
      ids.map((i) => entryOf(i, i === 1000 ? 9 : 0)),
    );
    expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(
      hex(ref.at(-1)![0]!.getAddressed().cid.multihash.digest),
    );
  });

  it("an abort while yielding rejects and keeps the old root", async () => {
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    const old = tree.root;
    const controller = new AbortController();
    let yielded = 0;
    await expect(
      (async () => {
        for await (const _ of mutate(
          storeOf(blockstore),
          tree,
          [[entryOf(1000, 9)]],
          {
            signal: controller.signal,
          },
        )) {
          yielded++;
          controller.abort(new Error("stop"));
        }
      })(),
    ).rejects.toThrow("stop");
    expect(yielded).toBe(1);
    expect(tree.root).toBe(old);
  });

  it("leaves the old root when the consumer stops after the first diff", async () => {
    const ids = Array.from({ length: 2000 }, (_, i) => i);
    const { blockstore, tree } = await build(4, ids);
    const old = tree.root;
    for await (const _ of mutate(storeOf(blockstore), tree, [
      [entryOf(1000, 9)],
    ])) {
      break;
    }
    expect(tree.root).toBe(old);
  });

  it("reports a new bucket above the old root even if it matches the old root's entry", async () => {
    // average 3: a one-bucket tree grown below its keys, so the new root
    // has an entry equal to the old root's
    const old = [1055, 1113, 1182, 1187];
    const ins = [
      50, 115, 203, 273, 468, 508, 526, 530, 539, 562, 580, 656, 666, 733, 751,
      802, 825, 854,
    ];
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers, average: 3 });
    await apply(blockstore, tree, [old.map((i) => entryOf(i, 0))]);
    const before = referenceBuild(
      3,
      old.map((i) => entryOf(i, 0)),
    );
    const applied = await apply(blockstore, tree, [
      ins.map((i) => entryOf(i, 0)),
    ]);
    const after = referenceBuild(
      3,
      [...ins, ...old].map((i) => entryOf(i, 0)),
    );
    const oldSet = digestsOf(before);
    const newSet = digestsOf(after);
    expect(new Set(applied.added)).toEqual(
      new Set([...newSet].filter((d) => !oldSet.has(d))),
    );
    expect(await reachable(blockstore, tree)).toEqual(newSet);
  });

  it("buffers many small update batches in linear time", async () => {
    // removes of missing keys: no tree work, only update buffering. At 4x the
    // batches, buffering that copies on every batch took about 20x as long
    // and linear buffering about 6x. Comparing the two sizes keeps the check
    // independent of how fast the machine is; the fastest of three runs
    // keeps a GC pause from counting.
    const time = async (n: number): Promise<number> => {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const tree = createEmptyTree({ hashers: testHashers, average: 32 });
        const batches = Array.from({ length: n }, (_, i) => [numberToBytes(i)]);
        const start = performance.now();
        await apply(new MemoryBlockstore(), tree, batches);
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    const small = await time(25_000);
    const large = await time(100_000);
    expect(large / small).toBeLessThan(10);
  }, 60_000);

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

describe("diff with separate and untrusted blockstores", () => {
  it("reads each tree from its own blockstore", async () => {
    const left = new MemoryBlockstore();
    const right = new MemoryBlockstore();
    const l = createEmptyTree({ hashers: testHashers, average: 4 });
    const r = createEmptyTree({ hashers: testHashers, average: 4 });
    const le = Array.from({ length: 300 }, (_, i) => entryOf(i, 0));
    const re = Array.from({ length: 300 }, (_, i) => entryOf(i + 50, i % 2));
    await apply(left, l, [le]);
    await apply(right, r, [re]);
    const entries: [Entry | null, Entry | null][] = [];
    for await (const d of diff(storeOf(left), l, r, storeOf(right)))
      entries.push(...d.entries);
    expect(entries.length).toBe(referenceEntryDiff(le, re).length);
  });

  it("rejects a right tree whose child is outside its key range", async () => {
    const blockstore = new MemoryBlockstore();
    const average = 4;
    const store = async (bytes: Uint8Array) => {
      const cid = sha256Cid(sha256(bytes));
      await blockstore.put(cid, bytes);
      return cid;
    };
    const a = numberToBytes(1);
    const b = numberToBytes(2);
    const x = await store(
      encode({
        v: 1,
        mh: 0x12,
        average,
        level: 0,
        entries: [[numberToBytes(9), valueOf(0)]],
      }),
    );
    const y = await store(
      encode({
        v: 1,
        mh: 0x12,
        average,
        level: 0,
        entries: [[b, numberToBytes(0)]],
      }),
    );
    const rootBytes = encode({
      v: 1,
      mh: 0x12,
      average,
      level: 1,
      entries: [
        [a, x],
        [b, y],
      ],
    });
    await store(rootBytes);
    const bad = await loadTree(
      storeOf(blockstore),
      sha256Cid(sha256(rootBytes)),
      {
        hashers: testHasherList,
      },
    );
    const empty = createEmptyTree({ hashers: testHashers, average });

    const drain = async () => {
      for await (const _ of diff(storeOf(blockstore), empty, bad)) {
        // drain
      }
    };
    // X is rejected (it is a one-entry non-head bucket, and out of range)
    await expect(drain()).rejects.toThrow(TypeError);
  });

  it("rejects a right tree whose shared buckets are in the wrong places", async () => {
    // the right root swaps two child digests; both children also exist on the left
    const blockstore = new MemoryBlockstore();
    const left = createEmptyTree({ hashers: testHashers, average: 4 });
    await apply(blockstore, left, [
      Array.from({ length: 200 }, (_, i) => entryOf(i, 0)),
    ]);
    const r = left.root;
    const entries = r.entries.map((e) => new DefaultEntry(e.key, e.val));
    const first = entries[0]!.val;
    entries[0] = new DefaultEntry(entries[0]!.key, entries[1]!.val);
    entries[1] = new DefaultEntry(entries[1]!.key, first);
    const badRoot = createBucket(
      r.average,
      r.level,
      entries,
      {
        isTail: true,
        isHead: true,
      },
      testHashers,
    );
    await blockstore.put(
      badRoot.getAddressed().cid,
      badRoot.getAddressed().bytes,
    );
    const drain = async () => {
      for await (const _ of diff(
        storeOf(blockstore),
        left,
        new DefaultProllyTree(badRoot, {
          bucket: sha256Hasher,
          boundary: sha256Hasher,
        }),
      )) {
        // drain
      }
    };
    await expect(drain()).rejects.toThrow(TypeError);
  });
});

describe("sync with an untrusted source", () => {
  // The source root puts a new level-1 bucket E before the left tree's last
  // level-1 bucket L. L is shared, but in the source its lower bound is the
  // last key of E, which is L's own first key: the level-0 key c0 is in both
  // E's subtree and L's. L's first child is only invalid at its new place, so
  // diff has to check it there even though its digest is on the left.
  const AVG = 2;
  const key = (n: number) => {
    const k = new Uint8Array(4);
    new DataView(k.buffer).setUint32(0, n);
    return k;
  };
  const val = valueOf(1);
  const b0 = createIsBoundary(sha256Hasher, AVG, 0);
  const b1 = createIsBoundary(sha256Hasher, AVG, 1);
  const put = async (bs: MemoryBlockstore, b: Bucket) => {
    const { cid, bytes } = b.getAddressed();
    await bs.put(cid, bytes);
    return b;
  };

  it("rejects a shared bucket whose subtree overlaps a new sibling", async () => {
    let tried = 0;
    for (let seed = 0; seed < 200; seed++) {
      const local = new MemoryBlockstore();
      const left = createEmptyTree({ hashers: testHashers, average: AVG });
      await apply(local, left, [
        Array.from(
          { length: 12 },
          (_, i) => new DefaultEntry(key(1000 + seed * 100 + i * 5), val),
        ),
      ]);
      if (left.root.level !== 2 || left.root.entries.length < 2) continue;
      const lEntry = left.root.entries.at(-1)!;
      const L = await loadBucket(
        storeOf(local),
        lEntry.val,
        { isTail: false, isHead: true },
        testHashers,
      );
      const C = await loadBucket(
        storeOf(local),
        L.entries[0]!.val,
        { isTail: false, isHead: L.entries.length === 1 },
        testHashers,
      );
      const c0 = C.entries[0]!.key;
      if (!(b0({ key: c0 }) && b1({ key: c0 }))) continue;
      // the crafted root needs c0 below L's key
      if (compareBytes(c0, lEntry.key) >= 0) continue;

      // keys a < x < b < c0 that make E and its children valid buckets
      const n0 = new DataView(c0.buffer, c0.byteOffset).getUint32(0);
      let a: Uint8Array | undefined;
      let x: Uint8Array | undefined;
      let b: Uint8Array | undefined;
      for (let n = 1; n < n0 && b == null; n++) {
        const k = { key: key(n) };
        if (a == null) {
          if (!b0(k)) a = k.key;
        } else if (x == null) {
          if (b0(k) && !b1(k)) x = k.key;
        } else if (!b0(k)) b = k.key;
      }
      if (a == null || x == null || b == null) continue;

      const remote = new MemoryBlockstore();
      await put(remote, L);
      const Dx = await put(
        remote,
        createBucket(
          AVG,
          0,
          [new DefaultEntry(a, val), new DefaultEntry(x, val)],
          { isTail: true, isHead: false },
          testHashers,
        ),
      );
      const D = await put(
        remote,
        createBucket(
          AVG,
          0,
          [new DefaultEntry(b, val), new DefaultEntry(c0, val)],
          { isTail: false, isHead: false },
          testHashers,
        ),
      );
      const E = await put(
        remote,
        createBucket(
          AVG,
          1,
          [
            new DefaultEntry(x, Dx.getAddressed().cid),
            new DefaultEntry(c0, D.getAddressed().cid),
          ],
          { isTail: true, isHead: false },
          testHashers,
        ),
      );
      const root = await put(
        remote,
        createBucket(
          AVG,
          2,
          [
            new DefaultEntry(c0, E.getAddressed().cid),
            new DefaultEntry(lEntry.key, L.getAddressed().cid),
          ],
          { isTail: true, isHead: true },
          testHashers,
        ),
      );

      tried++;
      const before = left.root;
      const drain = async () => {
        for await (const _ of sync(
          storeOf(local),
          left,
          new DefaultProllyTree(root, {
            bucket: sha256Hasher,
            boundary: sha256Hasher,
          }),
          storeOf(remote),
        )) {
          // drain
        }
      };
      await expect(drain()).rejects.toThrow(TypeError);
      expect(left.root).toBe(before);
    }
    expect(tried).toBeGreaterThan(0);
  });
});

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
    const tree = createEmptyTree({ hashers: testHashers, average });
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
              valueNum(e.val),
            ]),
          );
          for (let i = 0; i < 5; i++) {
            const k = Math.floor(rnd() * keySpace);
            rnd() < 0.5 ? model.delete(k) : model.set(k, 7);
          }
          right.entries = sortedModel(model);
          right.tree = createEmptyTree({ hashers: testHashers, average });
          await apply(blockstore, right.tree, [right.entries]);
        }

        const entryDiffs: [Entry | null, Entry | null][] = [];
        const removed: string[] = [];
        const added: string[] = [];
        for await (const d of diff(
          storeOf(blockstore),
          left.tree,
          right.tree,
        )) {
          entryDiffs.push(...d.entries);
          for (const [r, a] of d.buckets) {
            if (r != null)
              removed.push(hex(r.getAddressed().cid.multihash.digest));
            if (a != null)
              added.push(hex(a.getAddressed().cid.multihash.digest));
          }
        }

        const label = `average ${average} trial ${trial}`;
        const show = (ds: [Entry | null, Entry | null][]) =>
          ds.map(([o, n]) => [
            o && hex(o.key),
            o && hex(o.val.bytes),
            n && hex(n.key),
            n && hex(n.val.bytes),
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

/*
 * Small edits on large trees reach the rare paths of mutate: windows next to
 * untouched buckets, the collapse step, and shrinking by several levels.
 */
type Gen = (
  rnd: () => number,
  model: Map<number, number>,
  keySpace: number,
) => Update[];
async function runGen(
  average: number,
  seed: number,
  steps: number,
  keySpace: number,
  init: number,
  gen: Gen,
) {
  const rnd = mulberry32(seed);
  const blockstore = new MemoryBlockstore();
  const tree = createEmptyTree({ hashers: testHashers, average });
  {
    const { cid, bytes } = tree.root.getAddressed();
    await blockstore.put(cid, bytes);
  }
  const model = new Map<number, number>();
  for (let k = 0; k < keySpace; k++) if (rnd() < init) model.set(k, 0);
  await apply(blockstore, tree, [sortedModel(model)]);
  for (let step = 0; step < steps; step++) {
    const before = sortedModel(model);
    const beforeRef = referenceBuild(average, before);
    const updates = gen(rnd, model, keySpace);
    if (updates.length === 0) continue;
    let applied: Applied;
    try {
      applied = await apply(blockstore, tree, [updates]);
    } catch (err) {
      console.log(
        "FAIL",
        JSON.stringify({
          average,
          seed,
          step,
          beforeKeys: before.map((e) =>
            new DataView(e.key.buffer, e.key.byteOffset, 4).getUint32(0),
          ),
          kept: keysOf(model),
          rootLevel: beforeRef.length - 1,
        }),
      );
      throw err;
    }
    const after = sortedModel(model);
    const afterRef = referenceBuild(average, after);
    const refRoot = afterRef[afterRef.length - 1]![0]!;
    const label = `avg ${average} seed ${seed} step ${step}`;
    expect(hex(tree.root.getAddressed().bytes), label).toBe(
      hex(refRoot.getAddressed().bytes),
    );
    expect(await reachable(blockstore, tree), label).toEqual(
      digestsOf(afterRef),
    );
    const oldSet = digestsOf(beforeRef);
    const newSet = digestsOf(afterRef);
    expect(new Set(applied.removed), label).toEqual(
      new Set([...oldSet].filter((d) => !newSet.has(d))),
    );
    expect(new Set(applied.added), label).toEqual(
      new Set([...newSet].filter((d) => !oldSet.has(d))),
    );
    expect(applied.entryDiffs.length, label).toBe(
      referenceEntryDiff(before, after).length,
    );
    if (model.size === 0)
      for (let k = 0; k < keySpace; k++)
        if (rnd() < init)
          (model.set(k, 0), await apply(blockstore, tree, [[entryOf(k, 0)]]));
  }
}
const keysOf = (m: Map<number, number>) => [...m.keys()].sort((a, b) => a - b);
// delete a random contiguous run of present keys (often a suffix)
const delRun: Gen = (rnd, m) => {
  const ks = keysOf(m);
  if (ks.length === 0) return [];
  const a = Math.floor(rnd() * ks.length);
  const len =
    1 + Math.floor(rnd() * Math.min(ks.length - a, 1 + ks.length * rnd()));
  const sel = rnd() < 0.5 ? ks.slice(a, a + len) : ks.slice(ks.length - len);
  sel.forEach((k) => m.delete(k));
  return sel.map((k) => numberToBytes(k));
};
// one or two point edits
const point: Gen = (rnd, m, ks) => {
  const out = new Map<number, Update>();
  const n = 1 + Math.floor(rnd() * 2);
  for (let i = 0; i < n; i++) {
    const k = Math.floor(rnd() * ks);
    if (m.has(k) && rnd() < 0.7) {
      m.delete(k);
      out.set(k, numberToBytes(k));
    } else {
      m.set(k, 1);
      out.set(k, entryOf(k, 1));
    }
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([, u]) => u);
};
// keep only a random small window of keys (shrink height a lot)
const keepFew: Gen = (rnd, m) => {
  const ks = keysOf(m);
  if (ks.length < 3) {
    const k = 1000 + Math.floor(rnd() * 100);
    m.set(k, 0);
    return [entryOf(k, 0)];
  }
  const keep = 1 + Math.floor(rnd() * 6);
  const a = Math.floor(rnd() * (ks.length - keep));
  const del = ks.filter((_, i) => i < a || i >= a + keep);
  del.forEach((k) => m.delete(k));
  return del.map((k) => numberToBytes(k));
};
// append a run of new keys past the max (growth at the head)
const appendRun: Gen = (rnd, m, ks) => {
  const max = Math.max(-1, ...m.keys());
  const n = 1 + Math.floor(rnd() * 40);
  const out: Update[] = [];
  for (let k = max + 1; k <= max + n && k < ks * 4; k++) {
    m.set(k, 0);
    out.push(entryOf(k, 0));
  }
  return out;
};
const gens: [string, Gen][] = [
  ["delRun", delRun],
  ["point", point],
  ["keepFew", keepFew],
  ["appendRun", appendRun],
];
describe("small-edit histories match the reference build", () => {
  for (const [name, g] of gens) {
    for (const average of [2, 3, 4, 8]) {
      it(`${name} average ${average}`, async () => {
        for (let seed = 1; seed <= 8; seed++) {
          await runGen(average, seed * 101 + average, 12, 300, 0.6, g);
        }
      }, 300_000);
    }
  }
});

describe("windows around an untouched bucket", () => {
  it("deleting the tail bucket and editing the head bucket keeps the middle bucket", async () => {
    const id = (x: Uint8Array) =>
      new DataView(x.buffer, x.byteOffset, 4).getUint32(0);
    let checked = 0;
    for (const average of [2, 3, 4]) {
      for (let n = 3; n < 40; n++) {
        const ids = Array.from({ length: n }, (_, i) => i);
        const ref = referenceBuild(
          average,
          ids.map((i) => entryOf(i, 0)),
        );
        if (ref.length !== 2 || ref[0]!.length !== 3) continue;
        const [A, , C] = ref[0]!;
        const del = A!.entries.map((x) => id(x.key));
        const edit = id(C!.entries[0]!.key);
        const blockstore = new MemoryBlockstore();
        const tree = createEmptyTree({ hashers: testHashers, average });
        await apply(blockstore, tree, [ids.map((i) => entryOf(i, 0))]);
        const applied = await apply(blockstore, tree, [
          [...del.map((k) => numberToBytes(k)), entryOf(edit, 9)],
        ]);
        const after = ids
          .filter((i) => !del.includes(i))
          .map((i) => entryOf(i, i === edit ? 9 : 0));
        const afterRef = referenceBuild(average, after);
        const label = `average ${average} n ${n}`;
        expect(hex(tree.root.getAddressed().cid.multihash.digest), label).toBe(
          hex(afterRef.at(-1)![0]!.getAddressed().cid.multihash.digest),
        );
        expect(await reachable(blockstore, tree), label).toEqual(
          digestsOf(afterRef),
        );
        const oldSet = digestsOf(ref);
        const newSet = digestsOf(afterRef);
        expect(new Set(applied.added), label).toEqual(
          new Set([...newSet].filter((d) => !oldSet.has(d))),
        );
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});

describe("known answers", () => {
  // pins the format (closing rule, boundary hash, bucket bytes) for 5.0.0
  it("root digests of fixed trees", () => {
    const ids = Array.from({ length: 1000 }, (_, i) => i);
    const roots = [4, 32].map((average) =>
      hex(
        referenceBuild(
          average,
          ids.map((i) => entryOf(i, i % 7)),
        )
          .at(-1)![0]!
          .getAddressed().cid.multihash.digest,
      ),
    );
    expect(roots).toEqual(KNOWN_ROOTS);
  });
});
