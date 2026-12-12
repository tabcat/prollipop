/**
 * Cursor moves that fail or repeat: a failed move releases the lock and
 * leaves the cursor where it was, resetToKey reuses the buckets it already
 * holds, and a descent never moves the cursor backwards.
 */
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import {
  createCursor,
  getCurrentEntry,
  resetToKey,
  skipToKey,
} from "../src/cursor/index.js";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, mutate } from "../src/index.js";
import { testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const entryOf = (k: number, v = 0) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));
const num = (u: Uint8Array) =>
  new DataView(u.buffer, u.byteOffset, 4).getUint32(0);

class Flaky extends MemoryBlockstore {
  gets = 0;
  failGets = 0;
  override get(...args: Parameters<MemoryBlockstore["get"]>) {
    this.gets++;
    if (this.failGets > 0) {
      this.failGets--;
      throw new Error("transient");
    }
    return super.get(...args);
  }
}

async function build(bs: MemoryBlockstore, n: number, average = 4) {
  const tree = createEmptyTree({ hashers: testHashers, average });
  for await (const d of mutate(storeOf(bs), tree, [
    Array.from({ length: n }, (_, i) => entryOf(i * 2)),
  ]))
    for (const [, a] of d.buckets)
      if (a) await bs.put(a.getAddressed().cid, a.getAddressed().bytes);
  return tree;
}

describe("cursor moves", () => {
  it("a failed move releases the cursor lock", async () => {
    const bs = new Flaky();
    const tree = await build(bs, 400);
    const cursor = createCursor(storeOf(bs), tree);
    bs.failGets = 1;
    await expect(skipToKey(cursor, numberToBytes(300), 0)).rejects.toThrow();
    expect(cursor.isLocked).toBe(false);
    // the retry works and lands where it should
    await skipToKey(cursor, numberToBytes(300), 0);
    expect(num(getCurrentEntry(cursor).key)).toBe(300);
  });

  it("resetToKey reuses the buckets it already holds", async () => {
    const bs = new Flaky();
    const tree = await build(bs, 2000);
    expect(tree.root.level).toBeGreaterThan(2);
    const cursor = createCursor(storeOf(bs), tree);
    await resetToKey(cursor, numberToBytes(1500), 0);
    bs.gets = 0;
    await resetToKey(cursor, numberToBytes(1502), 0);
    expect(bs.gets).toBe(0);
  });

  it("a descent never moves the cursor backwards", async () => {
    const bs = new MemoryBlockstore();
    const tree = await build(bs, 2000);
    const root = tree.root;
    expect(root.entries.length).toBeGreaterThan(1);
    const after = num(root.entries[0]!.key); // keys of entry 1's subtree are above this
    const cursor = createCursor(storeOf(bs), tree);
    await skipToKey(cursor, root.entries[1]!.key, root.level);
    await skipToKey(cursor, numberToBytes(0), 0);
    expect(num(getCurrentEntry(cursor).key)).toBeGreaterThan(after);
  });
});
