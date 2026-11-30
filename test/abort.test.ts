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
import { bucketDigestToCid } from "../src/utils.js";
import { numberToBytes } from "./helpers/utils.js";

const entryOf = (k: number, v: number) =>
  new DefaultEntry(numberToBytes(k), numberToBytes(v));
const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");

/** A blockstore that records the options of each get and can abort after N. */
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
}

async function build(ids: number[], average = 4) {
  const blockstore = new Watched();
  const tree = createEmptyTree({ average });
  for await (const d of mutate(blockstore, tree, [
    ids.map((i) => entryOf(i, 0)),
  ])) {
    for (const [, a] of d.buckets) {
      if (a != null) {
        const { digest, bytes } = a.getAddressed();
        await blockstore.put(bucketDigestToCid(digest), bytes);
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
    const root = bucketDigestToCid(tree.root.getAddressed().digest);
    const opts = { signal };

    await expect(
      drain(mutate(blockstore, tree, [[entryOf(1, 9)]], opts)),
    ).rejects.toThrow();
    await expect(
      drain(diff(blockstore, tree, other, undefined, opts)),
    ).rejects.toThrow();
    await expect(
      drain(search(blockstore, tree, [[numberToBytes(5)]], opts)),
    ).rejects.toThrow();
    await expect(
      drain(range(blockstore, tree, ["MIN_KEY", "MAX_KEY"], opts)),
    ).rejects.toThrow();
    await expect(loadTree(blockstore, root, opts)).rejects.toThrow();
    await expect(
      drain(merge(blockstore, tree, other, undefined, undefined, opts)),
    ).rejects.toThrow();
    await expect(
      drain(sync(blockstore, tree, other, undefined, opts)),
    ).rejects.toThrow();
  });

  it("passes the signal to every blockstore read", async () => {
    const { blockstore, tree } = await build(ids);
    const controller = new AbortController();
    const other = cloneTree(tree);
    for await (const d of mutate(blockstore, other, [[entryOf(1000, 9)]], {
      signal: controller.signal,
    })) {
      for (const [, a] of d.buckets) {
        if (a != null) {
          await blockstore.put(
            bucketDigestToCid(a.getAddressed().digest),
            a.getAddressed().bytes,
          );
        }
      }
    }
    blockstore.signals = [];
    await drain(
      diff(blockstore, tree, other, undefined, { signal: controller.signal }),
    );
    await drain(
      search(blockstore, tree, [[numberToBytes(1500)]], {
        signal: controller.signal,
      }),
    );
    expect(blockstore.signals.length).toBeGreaterThan(0);
    expect(blockstore.signals.every((s) => s === controller.signal)).toBe(true);
  });

  it("aborting mid-mutate yields nothing, keeps the root and closes the input", async () => {
    const { blockstore, tree } = await build(ids);
    const root = hex(tree.root.getAddressed().digest);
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
        for await (const _ of mutate(blockstore, tree, updates(), {
          signal: controller.signal,
        })) {
          yielded++;
        }
      })(),
    ).rejects.toThrow("stop");
    expect(yielded).toBe(0);
    expect(closed).toBe(true);
    expect(hex(tree.root.getAddressed().digest)).toBe(root);
  });

  it("aborting mid-sync never moves the target root", async () => {
    const { blockstore, tree } = await build(ids);
    const source: ProllyTree = cloneTree(tree);
    const remote = new Watched();
    for await (const d of mutate(blockstore, source, [
      ids.slice(0, 500).map((i) => entryOf(i, 3)),
    ])) {
      for (const [, a] of d.buckets) {
        if (a != null)
          await blockstore.put(
            bucketDigestToCid(a.getAddressed().digest),
            a.getAddressed().bytes,
          );
      }
    }
    for await (const { cid, block } of blockstore.getAll())
      await remote.put(cid, block);
    const local = new Watched();
    for await (const { cid, block } of blockstore.getAll())
      await local.put(cid, block);
    const target = cloneTree(tree);
    const before = hex(target.root.getAddressed().digest);
    const controller = new AbortController();
    remote.gets = 0;
    remote.onGet = (n) => {
      if (n === 5) controller.abort(new Error("stop"));
    };
    await expect(
      drain(sync(local, target, source, remote, { signal: controller.signal })),
    ).rejects.toThrow("stop");
    expect(hex(target.root.getAddressed().digest)).toBe(before);
  });
});
