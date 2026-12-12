import { describe, expect, it, vi } from "vitest";
import { cloneTree } from "../src/index.js";
import { Entry } from "../src/interface.js";
import {
  applyUpdate,
  applyUpdates,
  chunkEntries,
  closedAtEnd,
  entryDiff,
  mutate,
  Update,
} from "../src/mutate.js";
import { toKey } from "../src/utils.js";
import {
  blockstore,
  emptyBucket,
  emptyTree,
  key,
} from "./helpers/constants.js";
import { oddTree, oddTreeEntries, oddTreeState } from "./helpers/odd-tree.js";
import { storeOf } from "./helpers/store.js";
import { createEntry, numberToBytes, valueOf } from "./helpers/utils.js";

vi.mock("../src/boundary.js");

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const ids = (es: Entry[]) =>
  es.map((e) => new DataView(e.key.buffer, e.key.byteOffset, 4).getUint32(0));
// the mocked boundary: odd keys are boundaries on level 0
const isOdd = (e: Pick<Entry, "key">) =>
  new DataView(e.key.buffer, e.key.byteOffset, 4).getUint32(0) % 2 === 1;

describe("mutate", () => {
  describe("applyUpdate", () => {
    const entry = createEntry(0);

    it("returns [null, null] if there was no entry or update", () => {
      expect(applyUpdate(null, null)).to.deep.equal([null, null]);
    });

    it("returns [entry, null] if the entry exists but update does not", () => {
      expect(applyUpdate(entry, null)).to.deep.equal([entry, null]);
    });

    describe("add", () => {
      const update = createEntry(0);

      it("returns [updateEntry, [null, updateEntry]] if entry does not exist", () => {
        expect(applyUpdate(null, update)).to.deep.equal([
          update,
          [null, update],
        ]);
      });

      it("returns [entry, null] if entry exists", () => {
        expect(applyUpdate(entry, entry)).to.deep.equal([entry, null]);
      });

      it("returns [updateEntry, [entry, updateEntry]] if val differs", () => {
        const update = { ...entry, val: valueOf(1) };
        expect(applyUpdate(entry, update)).to.deep.equal([
          update,
          [entry, update],
        ]);
      });
    });

    describe("strict removal", () => {
      const update = { ...entry, strict: true };

      it("returns [null, null] if entry does not exist", () => {
        expect(applyUpdate(null, update)).to.deep.equal([null, null]);
      });

      it("returns [null, [entry, null]] if entry exists", () => {
        expect(applyUpdate(entry, update)).to.deep.equal([null, [entry, null]]);
      });

      it("returns [entry, null] if val differs", () => {
        const update = { ...entry, val: valueOf(1), strict: true };
        expect(applyUpdate(entry, update)).to.deep.equal([entry, null]);
      });
    });

    describe("strict: false", () => {
      it("is a put, not a strict remove", () => {
        const val = valueOf(1);
        const update = { ...entry, val, strict: false } as unknown as Update;
        const [next, diff] = applyUpdate(entry, update);
        expect(next?.val).to.deep.equal(val);
        expect(diff?.[0]).to.equal(entry);
        expect(diff?.[1]?.val).to.deep.equal(val);
      });
    });

    describe("removal", () => {
      const update = key;

      it("returns [null, null] if entry does not exist", () => {
        expect(applyUpdate(null, update)).to.deep.equal([null, null]);
      });

      it("returns [null, [entry, null]] if entry exists", () => {
        expect(applyUpdate(entry, update)).to.deep.equal([null, [entry, null]]);
      });
    });
  });

  describe("applyUpdates", () => {
    it("merges sorted updates into sorted entries", () => {
      const entries = [createEntry(1), createEntry(3), createEntry(5)];
      const result = applyUpdates(
        [createEntry(0), numberToBytes(3), createEntry(5, 9), createEntry(6)],
        entries,
      );
      expect(result).toEqual([
        createEntry(0),
        createEntry(1),
        createEntry(5, 9),
        createEntry(6),
      ]);
    });

    it("applies strict removes only when the value matches", () => {
      const entries = [createEntry(1, 1), createEntry(2, 2)];
      const result = applyUpdates(
        [
          { ...createEntry(1, 0), strict: true },
          { ...createEntry(2, 2), strict: true },
        ],
        entries,
      );
      expect(result).toEqual([createEntry(1, 1)]);
    });
  });

  describe("chunkEntries", () => {
    it("closes on a boundary after a non-boundary", () => {
      const chunks = chunkEntries(
        isOdd,
        [0, 1, 2, 3, 4].map((i) => createEntry(i)),
      );
      expect(chunks.map(ids)).toEqual([[0, 1], [2, 3], [4]]);
    });

    it("never closes on a level's first entry", () => {
      const chunks = chunkEntries(
        isOdd,
        [1, 2, 3].map((i) => createEntry(i)),
      );
      expect(chunks.map(ids)).toEqual([[1, 2, 3]]);
    });

    it("only the first of consecutive boundaries closes", () => {
      const chunks = chunkEntries(
        isOdd,
        [0, 1, 3, 5, 6, 7].map((i) => createEntry(i)),
      );
      expect(chunks.map(ids)).toEqual([
        [0, 1],
        [3, 5, 6, 7],
      ]);
    });

    it("returns no chunks for no entries", () => {
      expect(chunkEntries(isOdd, [])).toEqual([]);
    });
  });

  describe("closedAtEnd", () => {
    it("is true for no entries", () => {
      expect(closedAtEnd(isOdd, [])).toBe(true);
    });

    it("is true when the last entry closes", () => {
      expect(closedAtEnd(isOdd, [createEntry(0), createEntry(1)])).toBe(true);
    });

    it("is false when the last entry does not close", () => {
      expect(closedAtEnd(isOdd, [createEntry(1)])).toBe(false);
      expect(closedAtEnd(isOdd, [createEntry(0), createEntry(2)])).toBe(false);
    });
  });

  describe("entryDiff", () => {
    it("reports removed, added and changed entries in key order", () => {
      expect(
        entryDiff(
          [createEntry(0), createEntry(1), createEntry(2)],
          [createEntry(1, 5), createEntry(2), createEntry(3)],
        ),
      ).toEqual([
        [createEntry(0), null],
        [createEntry(1), createEntry(1, 5)],
        [null, createEntry(3)],
      ]);
    });
  });

  describe("mutate", () => {
    const run = async (
      tree: typeof oddTree,
      updates: Parameters<typeof mutate>[2],
    ) => {
      const entries: unknown[] = [];
      const removed: string[] = [];
      const added: string[] = [];
      for await (const d of mutate(storeOf(blockstore), tree, updates)) {
        entries.push(...d.entries);
        for (const [r, a] of d.buckets) {
          r != null && removed.push(hex(r.getAddressed().cid.multihash.digest));
          a != null && added.push(hex(a.getAddressed().cid.multihash.digest));
        }
      }
      return { entries, removed: removed.sort(), added: added.sort() };
    };
    const digests = (levels: typeof oddTreeState) =>
      levels
        .flat()
        .map((b) => hex(b.getAddressed().cid.multihash.digest))
        .sort();

    it("returns the same tree", async () => {
      const oddTreeCopy = cloneTree(oddTree);

      for await (const _ of mutate(storeOf(blockstore), oddTreeCopy, [])) {
        expect.fail();
      }

      expect(oddTreeCopy.root).to.deep.equal(oddTree.root);
    });

    it("adds entries to empty tree", async () => {
      const emptyTreeCopy = cloneTree(emptyTree);
      const result = await run(emptyTreeCopy, [oddTreeEntries]);

      expect(result.entries).toEqual(oddTreeEntries.map((e) => [null, e]));
      expect(result.removed).toEqual([
        hex(emptyBucket.getAddressed().cid.multihash.digest),
      ]);
      expect(result.added).toEqual(digests(oddTreeState));
      expect(hex(emptyTreeCopy.root.getAddressed().cid.multihash.digest)).toBe(
        hex(oddTree.root.getAddressed().cid.multihash.digest),
      );
    });

    it("removes all entries from a tree", async () => {
      const oddTreeCopy = cloneTree(oddTree);
      const result = await run(oddTreeCopy, [oddTreeEntries.map(toKey)]);

      expect(result.entries).toEqual(oddTreeEntries.map((e) => [e, null]));
      expect(result.removed).toEqual(digests(oddTreeState));
      expect(result.added).toEqual([
        hex(emptyBucket.getAddressed().cid.multihash.digest),
      ]);
      expect(oddTreeCopy.root).to.deep.equal(emptyTree.root);
    });
  });
});
