/**
 * prollipop/database: Prollipop.put and get on a 10k-entry database, in
 * memory and on LevelDB. Each call reloads the tree from its root.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import type { Blockstore } from "interface-blockstore";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { afterAll, bench, describe } from "vitest";
import { Prollipop } from "../src/database.js";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree } from "../src/index.js";
import { tempLevel } from "./helpers/level.js";
import { applyAll, hasherList, hashers, rng } from "./helpers/workload.js";

const N = 10_000;
const VALUE = "v".repeat(32);
const utf8 = new TextEncoder();
const keyName = (i: number): string => `key-${String(i).padStart(8, "0")}`;

const open = async (store: Blockstore): Promise<Prollipop> => {
  const tree = createEmptyTree({ hashers });
  const { cid, bytes } = tree.root.getAddressed();
  await store.put(cid, bytes);
  const value = CID.createV1(0x55, identity.digest(utf8.encode(VALUE)));
  const entries = Array.from(
    { length: N },
    (_, i) => new DefaultEntry(utf8.encode(keyName(i)), value),
  );
  await applyAll(store, tree, entries);
  return new Prollipop(store, tree.root.getAddressed().cid, hasherList);
};

const level = await tempLevel();
afterAll(() => level.close());

const dbs = {
  memory: await open(new MemoryBlockstore()),
  LevelDB: await open(level.store),
};

for (const [name, db] of Object.entries(dbs)) {
  describe(`Prollipop (${name}, ${N} entries)`, () => {
    let next = N;
    const random = rng(5);
    bench("put a new key", async () => {
      await db.put(keyName(next++), VALUE);
    });
    bench("get an existing key", async () => {
      await db.get(keyName(Math.floor(random() * N)));
    });
  });
}
