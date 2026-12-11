import { MemoryBlockstore } from "blockstore-core";
import { describe, expect, it, vi } from "vitest";
import "../src/boundary.js";
import { defaultHashers } from "../src/hashers.js";
import { DefaultEntry } from "../src/impls.js";
import {
  bucketToPrefix,
  createBucket,
  createEmptyBucket,
  doRangesIntersect,
  getBucketBoundary,
  getBucketEntry,
  getEntryRange,
  loadBucket,
  toKey,
} from "../src/utils.js";
import {
  average,
  blockstore,
  bucket,
  cid,
  emptyBucket,
  entry,
  key,
  level,
  prefix,
} from "./helpers/constants.js";
import { oddTree, oddTreeState } from "./helpers/odd-tree.js";
import { createEntry, createKey, sha256Cid } from "./helpers/utils.js";

vi.mock("../src/boundary.js");

describe("utils", () => {
  describe("bucket CIDs", () => {
    it("addresses a bucket by its dag-cbor sha2-256 CID", () => {
      expect(bucket.getAddressed().cid).to.deep.equal(cid);
    });
  });

  describe("getBucketBoundary", () => {
    it("returns the boundary for a given bucket", () => {
      expect(getBucketBoundary(bucket)).to.deep.equal(entry);
    });

    it("returns null if the bucket has no entries", () => {
      expect(getBucketBoundary(emptyBucket)).to.be.null;
    });
  });

  describe("getBucketEntry", () => {
    it("returns the entry for a given bucket", () => {
      expect(getBucketEntry(bucket)).to.deep.equal(
        new DefaultEntry(entry.key, bucket.getAddressed().cid.multihash.digest),
      );
    });

    it("returns null if the bucket has no entries", () => {
      expect(getBucketEntry(emptyBucket)).to.be.null;
    });
  });

  describe("getEntryRange", () => {
    it("returns a range for a given entry", () => {
      expect(getEntryRange([entry])).to.deep.equal([key, key]);
    });

    it("returns a range for given entries", () => {
      expect(getEntryRange([createEntry(1), createEntry(3)])).to.deep.equal([
        createKey(1),
        createKey(3),
      ]);
    });

    it("returns min and max key if entries are empty", () => {
      expect(getEntryRange([])).to.deep.equal(["MIN_KEY", "MAX_KEY"]);
    });
  });

  describe("hasIntersect", () => {
    it("returns true if the ranges intersect", () => {
      expect(
        doRangesIntersect([key, createKey(3)], [createKey(1), createKey(2)]),
      ).to.equal(true);
      expect(
        doRangesIntersect([key, createKey(1)], [createKey(1), createKey(2)]),
      ).to.equal(true);
      expect(doRangesIntersect([key, key], [key, key])).to.equal(true);
    });

    it("returns false if ranges do not intersect", () => {
      expect(
        doRangesIntersect([key, createKey(3)], [createKey(4), createKey(5)]),
      ).to.equal(false);
    });
  });

  describe("toKey", () => {
    it("returns a key from an entry", () => {
      expect(toKey(entry)).to.deep.equal(key);
    });

    it("returns a key from a key", () => {
      expect(toKey(key)).to.deep.equal(key);
    });
  });

  describe("bucketToPrefix", () => {
    it("returns a new prefix from a bucket", () => {
      expect(bucketToPrefix(bucket)).to.deep.equal(prefix);
    });
  });

  describe("createBucket", () => {
    it("returns a bucket", () => {
      expect(
        createBucket(
          average,
          level,
          [entry],
          {
            isTail: true,
            isHead: true,
          },
          defaultHashers,
        ),
      ).to.deep.equal(bucket);
    });
  });

  describe("createEmptyBucket", () => {
    it("returns an empty bucket", () => {
      expect(createEmptyBucket(average, defaultHashers)).to.deep.equal(
        emptyBucket,
      );
    });
  });

  describe("loadBucket", () => {
    it("returns a root bucket from a blockstore for the given hash", async () => {
      const { cid } = oddTree.root.getAddressed();
      expect(
        await loadBucket(
          blockstore,
          cid,
          { isTail: true, isHead: true },
          defaultHashers,
        ),
      ).to.deep.equal(oddTree.root);
    });

    it("returns a head bucket from a blockstore", async () => {
      expect(
        await loadBucket(
          blockstore,
          sha256Cid(oddTree.root.entries[2]!.val),
          { isTail: false, isHead: true },
          defaultHashers,
        ),
      ).to.deep.equal(oddTreeState[1]![2]);
    });

    it("throws if bucket is not found in blockstore", async () => {
      const blockstore = new MemoryBlockstore();
      await expect(() =>
        loadBucket(
          blockstore,
          bucket.getAddressed().cid,
          { isTail: true, isHead: true },
          defaultHashers,
        ),
      ).rejects.toThrow("Bucket not found in blockstore");
    });
  });
});
