import { MemoryBlockstore } from "blockstore-core";
import { describe, expect, it } from "vitest";
import { Prollipop } from "../src/database.js";
import { createEmptyTree } from "../src/index.js";
import { bucketDigestToCid } from "../src/utils.js";

describe("database", () => {
  it("puts and gets strings", async () => {
    const blockstore = new MemoryBlockstore();
    const emptyTree = createEmptyTree();
    const { digest, bytes } = emptyTree.root.getAddressed();
    const cid = bucketDigestToCid(digest);
    blockstore.put(cid, bytes);

    const db = new Prollipop(blockstore, cid);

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
    const { digest, bytes } = createEmptyTree().root.getAddressed();
    const cid = bucketDigestToCid(digest);
    await blockstore.put(cid, bytes);

    const db = new Prollipop(blockstore, cid);
    blockstore.fail = true;
    await expect(db.put("key", "value")).rejects.toThrow("put failed");
    expect(db.root).toBe(cid);
  });

  it("get returns undefined if the key does not exist", async () => {
    const blockstore = new MemoryBlockstore();
    const emptyTree = createEmptyTree();
    const { digest, bytes } = emptyTree.root.getAddressed();
    const cid = bucketDigestToCid(digest);
    blockstore.put(cid, bytes);

    const db = new Prollipop(blockstore, cid);

    const result = await db.get("key");
    expect(result).toBeUndefined();
  });
});
