/**
 * End to end with on-disk LevelDB blockstores (blockstore-level 4), whose get
 * is an async generator: build a tree, sync it to a second store, reload it,
 * edit it and sync again.
 */

import { LevelBlockstore } from "blockstore-level";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import {
  cloneTree,
  createEmptyTree,
  loadTree,
  mutate,
  range,
  sync,
} from "../src/index.js";
import { Entry, ProllyTree } from "../src/interface.js";
import { Update } from "../src/mutate.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const entryOf = (k: number): Entry =>
  new DefaultEntry(numberToBytes(k), valueOf(k));

const rootCid = (tree: ProllyTree) => tree.root.getAddressed().cid;

const apply = async (
  blockstore: LevelBlockstore,
  tree: ProllyTree,
  updates: Update[],
): Promise<void> => {
  for await (const { buckets } of mutate(storeOf(blockstore), tree, [
    updates,
  ])) {
    for (const [, added] of buckets) {
      if (added != null) {
        const { cid, bytes } = added.getAddressed();
        await blockstore.put(cid, bytes);
      }
    }
  }
};

const readAll = async (
  blockstore: LevelBlockstore,
  tree: ProllyTree,
): Promise<Entry[]> => {
  const entries: Entry[] = [];
  for await (const batch of range(storeOf(blockstore), tree, [
    "MIN_KEY",
    "MAX_KEY",
  ])) {
    entries.push(...batch);
  }
  return entries;
};

describe("LevelDB blockstores", () => {
  let dir: string;
  let a: LevelBlockstore;
  let b: LevelBlockstore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "prollipop-level-"));
    a = new LevelBlockstore(join(dir, "a"));
    b = new LevelBlockstore(join(dir, "b"));
    await a.open();
    await b.open();
  });

  afterEach(async () => {
    await a.close();
    await b.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("mutates, syncs and reloads with LevelDB stores", async () => {
    const ids = Array.from({ length: 5_000 }, (_, i) => i);
    const source = createEmptyTree({ hashers: testHashers, average: 32 });
    await apply(a, source, ids.map(entryOf));

    const target = createEmptyTree({ hashers: testHashers, average: 32 });
    for await (const _ of sync(storeOf(b), target, source, storeOf(a))) {
      // drain
    }
    const reloaded = await loadTree(storeOf(b), rootCid(source), {
      hashers: testHasherList,
    });
    expect((await readAll(b, reloaded)).map((e) => e.key)).toEqual(
      ids.map(numberToBytes),
    );

    const removed = ids.filter((i) => i % 50 === 0);
    await apply(
      a,
      source,
      removed.map((i) => numberToBytes(i)),
    );
    const synced = cloneTree(reloaded);
    for await (const _ of sync(storeOf(b), synced, source, storeOf(a))) {
      // drain
    }
    expect(rootCid(synced)).toEqual(rootCid(source));
    const again = await loadTree(storeOf(b), rootCid(synced), {
      hashers: testHasherList,
    });
    expect((await readAll(b, again)).length).toBe(ids.length - removed.length);
  });
});
