/**
 * Found by the fuzz campaign: skipToKey to a key at or below the last entry
 * of the root bucket marked the cursor done, so on a single-bucket tree range
 * returned nothing and search reported later keys as missing.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { createCursor, skipToKey } from "../src/cursor/index.js";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, mutate, range } from "../src/index.js";
import type { ProllyTree } from "../src/interface.js";
import { testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const entryOf = (k: number) => new DefaultEntry(numberToBytes(k), valueOf(k));

async function build(ids: number[]): Promise<[MemoryBlockstore, ProllyTree]> {
  const bs = new MemoryBlockstore();
  const tree = createEmptyTree({ hashers: testHashers, average: 32 });
  for await (const d of mutate(storeOf(bs), tree, [ids.map(entryOf)])) {
    for (const [, a] of d.buckets) {
      if (a) await bs.put(a.getAddressed().cid, a.getAddressed().bytes);
    }
  }
  return [bs, tree];
}

describe("cursor at the root's last entry", () => {
  it("range finds the only entry of a one-entry tree", async () => {
    const [bs, tree] = await build([226]);
    const got: number[] = [];
    for await (const es of range(storeOf(bs), tree, [
      numberToBytes(173),
      numberToBytes(407),
    ])) {
      got.push(
        ...es.map((e) =>
          new DataView(e.key.buffer, e.key.byteOffset, 4).getUint32(0),
        ),
      );
    }
    expect(got).toEqual([226]);
  });

  it("skipToKey to the only entry of a one-entry tree is not done", async () => {
    const [bs, tree] = await build([226]);
    const cursor = createCursor(storeOf(bs), tree);
    await skipToKey(cursor, numberToBytes(173), 0);
    expect(cursor.isDone).toBe(false);
    await skipToKey(cursor, numberToBytes(500), 0);
    expect(cursor.isDone).toBe(true);
  });

  it("skipToKey to a key within the root bucket is not done", async () => {
    const [bs, tree] = await build([5, 9]);
    const cursor = createCursor(storeOf(bs), tree);
    await skipToKey(cursor, numberToBytes(9), 0);
    expect(cursor.isDone).toBe(false);
    await skipToKey(cursor, numberToBytes(10), 0);
    expect(cursor.isDone).toBe(true);
  });
});
