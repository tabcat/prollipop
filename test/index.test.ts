import { MemoryBlockstore } from "blockstore-core";
import { describe, expect, it, vi } from "vitest";
import { DefaultEntry, DefaultProllyTree } from "../src/impls.js";
import {
  cloneTree,
  createEmptyTree,
  loadTree,
  merge,
  range,
  search,
  sync,
} from "../src/index.js";
import { createBucket, toKey } from "../src/utils.js";
import { createProllyTreeEntries } from "./helpers/build-tree.js";
import {
  average,
  blockstore,
  entry,
  key,
  level,
  tree,
} from "./helpers/constants.js";
import {
  sha256 as sha256Hasher,
  testHasherList,
  testHashers,
} from "./helpers/hashers.js";
import { oddTree, oddTreeEntries, oddTreeState } from "./helpers/odd-tree.js";
import { storeOf } from "./helpers/store.js";
import { createKey, getBytes, valueOf } from "./helpers/utils.js";

vi.mock("../src/boundary.js");

describe("index", () => {
  describe("createEmptyTree", () => {
    it("returns an empty tree", () => {
      expect(createEmptyTree({ hashers: testHashers })).to.deep.equal(
        new DefaultProllyTree(
          createBucket(
            average,
            level,
            [],
            { isTail: true, isHead: true },
            testHashers,
          ),
          { bucket: sha256Hasher, boundary: sha256Hasher },
        ),
      );
    });
  });

  describe("loadTree", () => {
    it("loads a tree from the blockstore", async () => {
      const blockstore = new MemoryBlockstore();
      const { cid, bytes } = tree.root.getAddressed();
      blockstore.put(cid, bytes);
      const loadedTree = await loadTree(storeOf(blockstore), cid, {
        hashers: testHasherList,
      });
      expect(loadedTree).to.deep.equal(tree);
    });
  });

  describe("cloneTree", () => {
    it("returns a copy of the tree", () => {
      const clone = cloneTree(tree);
      expect(clone).to.deep.equal(tree);
      expect(clone).to.not.equal(tree);
    });
  });

  describe("search", async () => {
    it("yields entries found in a tree", async () => {
      const expected = oddTreeState[1]!.map((b) => b.entries);
      let count = 0;
      for await (const entry of search(storeOf(blockstore), oddTree, [
        oddTreeEntries,
      ])) {
        expect(entry).to.deep.equal(expected[count]);
        count++;
      }
    });

    it("yields key records for entries not found in a tree", async () => {
      const key = createKey(10);
      for await (const [entry] of search(storeOf(blockstore), oddTree, [
        [key],
      ])) {
        expect(entry).to.deep.equal(key);
      }
    });

    it("rejects if keys is unordered or contains duplicates", async () => {
      const unorderedkeys = createProllyTreeEntries([1, 0]);
      const unorderedSearch = search(storeOf(blockstore), tree, [
        unorderedkeys,
      ]) as AsyncGenerator;

      await expect(unorderedSearch.next()).rejects.toThrow(
        "keys are unsorted or duplicate.",
      );

      const repeatingkeys = createProllyTreeEntries([1, 1]);
      const repeatingSearch = search(storeOf(blockstore), tree, [
        repeatingkeys,
      ]) as AsyncGenerator;

      await expect(repeatingSearch.next()).rejects.toThrow(
        "keys are unsorted or duplicate.",
      );
    });
  });

  describe("range", async () => {
    it("yields entries from start of key range to right before end of key range", async () => {
      let count = 0;
      const results = [
        [oddTreeEntries[1]],
        [oddTreeEntries[2], oddTreeEntries[3]],
        [oddTreeEntries[4]],
      ];
      for await (const entries of range(storeOf(blockstore), oddTree, [
        toKey(oddTreeEntries[1]!),
        toKey(oddTreeEntries[5]!),
      ])) {
        expect(entries).to.deep.equal(results[count]);
        count++;
      }
    });

    it("yields no entries if start === end of key range", async () => {
      for await (const _ of range(storeOf(blockstore), oddTree, [
        toKey(oddTreeEntries[1]!),
        toKey(oddTreeEntries[1]!),
      ])) {
        expect.fail();
      }
    });

    it('yields all entries if start === "MIN_KEY" and end === "MAX_KEY"', async () => {
      let count = 0;
      const results = [
        [oddTreeEntries[0], oddTreeEntries[1]],
        [oddTreeEntries[2], oddTreeEntries[3]],
        [oddTreeEntries[4], oddTreeEntries[5]],
      ];
      for await (const entries of range(storeOf(blockstore), oddTree, [
        "MIN_KEY",
        "MAX_KEY",
      ])) {
        expect(entries).to.deep.equal(results[count]);
        count++;
      }
    });
  });

  describe("merge", () => {
    it("merges two trees", async () => {
      const emptryTree = createEmptyTree({ hashers: testHashers });

      expect(emptryTree).to.not.deep.equal(tree);

      for await (const diff of merge(storeOf(blockstore), emptryTree, tree)) {
        expect(diff.entries[0]).to.deep.equal([null, entry]);
        expect(diff.buckets[0]).to.deep.equal([emptryTree.root, null]);
        expect(diff.buckets[1]).to.deep.equal([null, tree.root]);
      }

      expect(emptryTree).to.deep.equal(tree);
    });

    it("accepts a choose function for handling key conflicts", async () => {
      const entry2 = new DefaultEntry(key, valueOf(32));
      const tree2 = new DefaultProllyTree(
        createBucket(
          average,
          level,
          [entry2],
          { isTail: true, isHead: true },
          testHashers,
        ),
        { bucket: sha256Hasher, boundary: sha256Hasher },
      );

      expect(tree).to.not.deep.equal(tree2);

      for await (const diff of merge(
        storeOf(blockstore),
        tree,
        tree2,
        undefined,
        (_e1, e2) => e2,
      )) {
        expect(diff.entries[0]).to.deep.equal([entry, entry2]);
        expect(diff.buckets[0]).to.deep.equal([tree.root, null]);
        expect(diff.buckets[1]).to.deep.equal([null, tree2.root]);
      }

      expect(tree).to.deep.equal(tree2);
    });
  });

  describe("sync", () => {
    it("fetches missing blocks and adds them to the local blockstore", async () => {
      const localBlockstore = new MemoryBlockstore();
      const target = createEmptyTree({ hashers: testHashers, average });

      expect(target).to.not.deep.equal(tree);

      const { cid, bytes } = tree.root.getAddressed();

      for await (const cids of sync(
        storeOf(localBlockstore),
        target,
        tree,
        storeOf(blockstore),
      )) {
        expect(cids).to.deep.equal([cid]);
      }

      expect(await getBytes(localBlockstore, cid)).to.deep.equal(bytes);

      expect(target).to.deep.equal(tree);
    });

    it("stores missing blocks in a blockstore whose has() is async", async () => {
      const memory = new MemoryBlockstore();
      // like a networked or on-disk blockstore: has() returns a promise
      const localBlockstore = Object.assign(Object.create(memory), {
        has: async (key: Parameters<MemoryBlockstore["has"]>[0]) =>
          memory.has(key),
      }) as MemoryBlockstore;
      const target = createEmptyTree({ hashers: testHashers, average });

      const { cid, bytes } = tree.root.getAddressed();

      for await (const _ of sync(
        storeOf(localBlockstore),
        target,
        tree,
        storeOf(blockstore),
      )) {
        // drain
      }

      expect(await getBytes(memory, cid)).to.deep.equal(bytes);
    });
  });
});
