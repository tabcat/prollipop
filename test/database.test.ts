import { MemoryBlockstore } from "blockstore-core";
import { CID } from "multiformats/cid";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import { describe, expect, it } from "vitest";
import { Prollipop } from "../src/database.js";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, loadTree, mutate, search } from "../src/index.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";

describe("database", () => {
  it("puts and gets strings", async () => {
    const blockstore = new MemoryBlockstore();
    const emptyTree = createEmptyTree({ hashers: testHashers });
    const { cid, bytes } = emptyTree.root.getAddressed();
    blockstore.put(cid, bytes);

    const db = new Prollipop(blockstore, cid, testHasherList);

    await db.put("key", "value");
    const result = await db.get("key");
    expect(result).toBe("value");
  });

  it("rejects a failed put and keeps the old root", async () => {
    class Failing extends MemoryBlockstore {
      fail = false;
      override put(...args: Parameters<MemoryBlockstore["put"]>) {
        if (this.fail) {
          return Promise.reject(
            new Error("put failed"),
          ) as unknown as ReturnType<MemoryBlockstore["put"]>;
        }
        return super.put(...args);
      }
    }
    const blockstore = new Failing();
    const { cid, bytes } = createEmptyTree({
      hashers: testHashers,
    }).root.getAddressed();
    await blockstore.put(cid, bytes);

    const db = new Prollipop(blockstore, cid, testHasherList);
    blockstore.fail = true;
    await expect(db.put("key", "value")).rejects.toThrow("put failed");
    expect(db.root).toBe(cid);
  });

  it("get returns undefined if the key does not exist", async () => {
    const blockstore = new MemoryBlockstore();
    const emptyTree = createEmptyTree({ hashers: testHashers });
    const { cid, bytes } = emptyTree.root.getAddressed();
    blockstore.put(cid, bytes);

    const db = new Prollipop(blockstore, cid, testHasherList);

    const result = await db.get("key");
    expect(result).toBeUndefined();
  });

  const newDb = async (blockstore: MemoryBlockstore): Promise<Prollipop> => {
    const { cid, bytes } = createEmptyTree({
      hashers: testHashers,
    }).root.getAddressed();
    await blockstore.put(cid, bytes);
    return new Prollipop(blockstore, cid, testHasherList);
  };

  const valueCid = async (db: Prollipop, key: string): Promise<CID> => {
    const tree = await loadTree(db.blockstore, db.root, {
      hashers: testHasherList,
    });
    for await (const [entry] of search(db.blockstore, tree, [
      [new TextEncoder().encode(key)],
    ])) {
      if (entry != null && !(entry instanceof Uint8Array)) return entry.val;
    }
    throw new Error("not found");
  };

  it("stores a short value inline and a long one as its own block", async () => {
    const blockstore = new MemoryBlockstore();
    const db = await newDb(blockstore);
    const short = "s".repeat(100);
    const long = "l".repeat(300);
    await db.put("short", short);
    await db.put("long", long);

    const s = await valueCid(db, "short");
    expect(s.code).toBe(0x55);
    expect(s.multihash.code).toBe(0x00);
    const l = await valueCid(db, "long");
    expect(l.code).toBe(0x55);
    expect(l.multihash.code).toBe(0x12);
    expect(await blockstore.has(l)).toBe(true);

    expect(await db.get("short")).toBe(short);
    expect(await db.get("long")).toBe(long);
  });

  it("get of a value block missing from the store names its CID", async () => {
    const blockstore = new MemoryBlockstore();
    const db = await newDb(blockstore);
    await db.put("long", "l".repeat(300));
    const l = await valueCid(db, "long");
    await blockstore.delete(l);
    await expect(db.get("long")).rejects.toThrow(l.toString());
  });

  it("get throws on a value CID with another codec", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers });
    const other = CID.createV1(
      0x71,
      createMultihashDigest(0x00, new Uint8Array([1])),
    );
    for await (const { buckets } of mutate(blockstore, tree, [
      [new DefaultEntry(new TextEncoder().encode("key"), other)],
    ])) {
      for (const [, a] of buckets) {
        if (a != null)
          await blockstore.put(a.getAddressed().cid, a.getAddressed().bytes);
      }
    }
    const db = new Prollipop(
      blockstore,
      tree.root.getAddressed().cid,
      testHasherList,
    );
    await expect(db.get("key")).rejects.toThrow(other.toString());
  });
});
