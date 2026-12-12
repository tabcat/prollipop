/**
 * Abort signals: every async operation stops when its signal aborts, passes
 * the signal to the blockstore, and leaves trees untouched.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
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
import type { ProllyTree } from "../src/interface.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

/** A blockstore that records the options of each call and can abort after N gets. */
class Watched extends MemoryBlockstore {
  gets = 0;
  signals: (AbortSignal | undefined)[] = [];
  onGet?: (n: number) => void;
  override get(...args: Parameters<MemoryBlockstore["get"]>) {
    this.gets++;
    this.signals.push(args[1]?.signal);
    this.onGet?.(this.gets);
    args[1]?.signal?.throwIfAborted();
    return super.get(...args);
  }
  override has(...args: Parameters<MemoryBlockstore["has"]>) {
    this.signals.push(args[1]?.signal);
    return super.has(...args);
  }
  override put(...args: Parameters<MemoryBlockstore["put"]>) {
    this.signals.push(args[2]?.signal);
    return super.put(...args);
  }
}

/** A blockstore that ignores signals: only prollipop's own checks can stop. */
class Deaf extends MemoryBlockstore {}

async function build(ids: number[], average = 4) {
  const blockstore = new Watched();
  const tree = createEmptyTree({ hashers: testHashers, average });
  for await (const d of mutate(storeOf(blockstore), tree, [
    ids.map((i) => entryOf(i, 0)),
  ])) {
    for (const [, a] of d.buckets) {
      if (a != null) {
        const { cid, bytes } = a.getAddressed();
        await blockstore.put(cid, bytes);
      }
    }
  }
  return { blockstore, tree };
}

const drain = async <T>(it: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

const ids = Array.from({ length: 2000 }, (_, i) => i);

describe("abort signals", () => {
  it("every operation rejects when the signal is already aborted", async () => {
    const { blockstore, tree } = await build(ids);
    const other = cloneTree(tree);
    const signal = AbortSignal.abort();
    const root = tree.root.getAddressed().cid;
    const opts = { signal };

    await expect(
      drain(mutate(storeOf(blockstore), tree, [[entryOf(1, 9)]], opts)),
    ).rejects.toThrow();
    await expect(
      drain(diff(storeOf(blockstore), tree, other, undefined, opts)),
    ).rejects.toThrow();
    await expect(
      drain(search(storeOf(blockstore), tree, [[numberToBytes(5)]], opts)),
    ).rejects.toThrow();
    await expect(
      drain(range(storeOf(blockstore), tree, ["MIN_KEY", "MAX_KEY"], opts)),
    ).rejects.toThrow();
    await expect(
      loadTree(storeOf(blockstore), root, { ...opts, hashers: testHasherList }),
    ).rejects.toThrow();
    await expect(
      drain(
        merge(storeOf(blockstore), tree, other, undefined, undefined, opts),
      ),
    ).rejects.toThrow();
    await expect(
      drain(sync(storeOf(blockstore), tree, other, undefined, opts)),
    ).rejects.toThrow();
  });

  it("passes the signal to every blockstore read", async () => {
    const { blockstore, tree } = await build(ids);
    const controller = new AbortController();
    const other = cloneTree(tree);
    for await (const d of mutate(
      storeOf(blockstore),
      other,
      [[entryOf(1000, 9)]],
      {
        signal: controller.signal,
      },
    )) {
      for (const [, a] of d.buckets) {
        if (a != null) {
          await blockstore.put(a.getAddressed().cid, a.getAddressed().bytes);
        }
      }
    }
    blockstore.signals = [];
    await drain(
      diff(storeOf(blockstore), tree, other, undefined, {
        signal: controller.signal,
      }),
    );
    await drain(
      search(storeOf(blockstore), tree, [[numberToBytes(1500)]], {
        signal: controller.signal,
      }),
    );
    expect(blockstore.signals.length).toBeGreaterThan(0);
    expect(blockstore.signals.every((s) => s === controller.signal)).toBe(true);
  });

  it("passes the signal to every read and write of every operation", async () => {
    const { blockstore, tree } = await build(ids);
    const controller = new AbortController();
    const signal = controller.signal;
    const other = cloneTree(tree);
    blockstore.signals = [];
    const checkAll = (what: string) => {
      expect(blockstore.signals.length, what).toBeGreaterThan(0);
      expect(
        blockstore.signals.every((s) => s === signal),
        what,
      ).toBe(true);
      blockstore.signals = [];
    };
    // mutate (its reads; the test stores the diffs itself, without a signal)
    const diffs = await drain(
      mutate(
        storeOf(blockstore),
        other,
        [[entryOf(1000, 9), entryOf(1500, 9)]],
        {
          signal,
        },
      ),
    );
    checkAll("mutate");
    for (const d of diffs)
      for (const [, a] of d.buckets)
        if (a != null)
          await MemoryBlockstore.prototype.put.call(
            blockstore,
            a.getAddressed().cid,
            a.getAddressed().bytes,
          );
    blockstore.signals = [];
    await drain(
      range(storeOf(blockstore), tree, ["MIN_KEY", "MAX_KEY"], { signal }),
    );
    checkAll("range");
    await drain(diff(storeOf(blockstore), tree, other, undefined, { signal }));
    checkAll("diff");
    await drain(
      merge(storeOf(blockstore), cloneTree(tree), other, undefined, undefined, {
        signal,
      }),
    );
    checkAll("merge");
    const local = new Watched();
    await drain(
      sync(
        storeOf(local),
        createEmptyTree({ hashers: testHashers, average: 4 }),
        other,
        storeOf(blockstore),
        {
          signal,
        },
      ),
    );
    expect(local.signals.length).toBeGreaterThan(0);
    expect(local.signals.every((s) => s === signal)).toBe(true);
    checkAll("sync");
    await loadTree(storeOf(blockstore), other.root.getAddressed().cid, {
      signal,
      hashers: testHasherList,
    });
    checkAll("loadTree");
  });

  it("stops between yields even when the blockstore ignores the signal", async () => {
    const source = await build(ids);
    const blockstore = new Deaf();
    for await (const { cid, bytes } of source.blockstore.getAll())
      await blockstore.put(cid, bytes);
    const tree = source.tree;
    const other = cloneTree(tree);
    for await (const d of mutate(storeOf(blockstore), other, [
      Array.from({ length: 40 }, (_, i) => entryOf(i * 50, 5)),
    ]))
      for (const [, a] of d.buckets)
        if (a != null)
          await blockstore.put(a.getAddressed().cid, a.getAddressed().bytes);
    const stopAfterFirst = async <T>(
      make: (s: AbortSignal) => AsyncIterable<T>,
    ) => {
      const controller = new AbortController();
      let n = 0;
      await expect(
        (async () => {
          for await (const _ of make(controller.signal)) {
            n++;
            controller.abort(new Error("stop"));
          }
        })(),
      ).rejects.toThrow("stop");
      expect(n).toBe(1);
    };
    await stopAfterFirst((signal) =>
      search(
        storeOf(blockstore),
        tree,
        [[numberToBytes(5)], [numberToBytes(900)], [numberToBytes(1900)]],
        { signal },
      ),
    );
    await stopAfterFirst((signal) =>
      range(storeOf(blockstore), tree, ["MIN_KEY", "MAX_KEY"], { signal }),
    );
    await stopAfterFirst((signal) =>
      diff(storeOf(blockstore), tree, other, undefined, { signal }),
    );
  });

  it("aborting while mutate reads its input rejects and keeps the root", async () => {
    const { tree, blockstore: source } = await build(ids);
    const blockstore = new Deaf();
    for await (const { cid, bytes } of source.getAll())
      await blockstore.put(cid, bytes);
    const root = hex(tree.root.getAddressed().cid.multihash.digest);
    for (const abortAt of [0, 1, 5]) {
      const controller = new AbortController();
      async function* updates() {
        for (let b = 0; b < 10; b++) {
          if (b === abortAt) controller.abort(new Error("stop"));
          yield [entryOf(b * 150, 7)];
        }
      }
      await expect(
        drain(
          mutate(storeOf(blockstore), tree, updates(), {
            signal: controller.signal,
          }),
        ),
      ).rejects.toThrow("stop");
      expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(root);
    }
  });

  it("aborting mid-mutate yields nothing, keeps the root and closes the input", async () => {
    const { blockstore, tree } = await build(ids);
    const root = hex(tree.root.getAddressed().cid.multihash.digest);
    const controller = new AbortController();
    blockstore.gets = 0;
    blockstore.onGet = (n) => {
      if (n === 3) controller.abort(new Error("stop"));
    };
    let closed = false;
    async function* updates() {
      try {
        for (let b = 0; b < 20; b++) yield [entryOf(b * 90, 7)];
      } finally {
        closed = true;
      }
    }
    let yielded = 0;
    await expect(
      (async () => {
        for await (const _ of mutate(storeOf(blockstore), tree, updates(), {
          signal: controller.signal,
        })) {
          yielded++;
        }
      })(),
    ).rejects.toThrow("stop");
    expect(yielded).toBe(0);
    expect(closed).toBe(true);
    expect(hex(tree.root.getAddressed().cid.multihash.digest)).toBe(root);
  });

  it("aborting mid-sync never moves the target root", async () => {
    const { blockstore, tree } = await build(ids);
    const source: ProllyTree = cloneTree(tree);
    const remote = new Watched();
    for await (const d of mutate(storeOf(blockstore), source, [
      ids.slice(0, 500).map((i) => entryOf(i, 3)),
    ])) {
      for (const [, a] of d.buckets) {
        if (a != null)
          await blockstore.put(a.getAddressed().cid, a.getAddressed().bytes);
      }
    }
    for await (const { cid, bytes } of blockstore.getAll())
      await remote.put(cid, bytes);
    const local = new Watched();
    for await (const { cid, bytes } of blockstore.getAll())
      await local.put(cid, bytes);
    const target = cloneTree(tree);
    const before = hex(target.root.getAddressed().cid.multihash.digest);
    const controller = new AbortController();
    remote.gets = 0;
    remote.onGet = (n) => {
      if (n === 5) controller.abort(new Error("stop"));
    };
    await expect(
      drain(
        sync(storeOf(local), target, source, storeOf(remote), {
          signal: controller.signal,
        }),
      ),
    ).rejects.toThrow("stop");
    expect(hex(target.root.getAddressed().cid.multihash.digest)).toBe(before);
  });
  it("passes the signal when mutate drops levels from the old tree", async () => {
    const { blockstore, tree } = await build(ids);
    const other = cloneTree(tree);
    const controller = new AbortController();
    blockstore.signals = [];
    await drain(
      mutate(
        storeOf(blockstore),
        other,
        [ids.slice(1).map((i) => numberToBytes(i))],
        {
          signal: controller.signal,
        },
      ),
    );
    // the old levels above the new root are read to report them removed
    expect(tree.root.level - other.root.level).toBeGreaterThanOrEqual(2);
    expect(blockstore.signals.length).toBeGreaterThan(0);
    expect(blockstore.signals.every((s) => s === controller.signal)).toBe(true);
  });

  it("passes the signal when diff checks a shared bucket in a new place", async () => {
    const { blockstore, tree } = await build(ids);
    // empty the third leaf: the fourth keeps its digest but moves (its range
    // now starts at the second leaf's last key), so diff loads it to check it
    const leaves = await drain(
      range(storeOf(blockstore), tree, ["MIN_KEY", "MAX_KEY"]),
    );
    const other = cloneTree(tree);
    for (const d of await drain(
      mutate(storeOf(blockstore), other, [leaves[2]!.map((e) => e.key)]),
    ))
      for (const [, a] of d.buckets)
        if (a != null)
          await MemoryBlockstore.prototype.put.call(
            blockstore,
            a.getAddressed().cid,
            a.getAddressed().bytes,
          );
    const controller = new AbortController();
    blockstore.signals = [];
    await drain(
      diff(storeOf(blockstore), tree, other, undefined, {
        signal: controller.signal,
      }),
    );
    expect(blockstore.signals.length).toBeGreaterThan(0);
    expect(blockstore.signals.every((s) => s === controller.signal)).toBe(true);
  });
});
