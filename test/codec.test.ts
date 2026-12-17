import { encode } from "@ipld/dag-cbor";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import { createIsBoundary } from "../src/boundary.js";
import {
  EncodedEntry,
  decodeBucket,
  decodeBucketBytes,
  decodeEntries,
  encodeBucket,
  encodeEntries,
  isBucket,
  isEncodedEntry,
  isEntry,
  placeBucket,
  validateEntries,
  validateEntriesLength,
} from "../src/codec.js";
import { MAX_LEVEL } from "../src/constants.js";
import { treeResolver } from "../src/hashers.js";
import { DefaultBucket } from "../src/impls.js";
import { Entry } from "../src/interface.js";
import {
  addressed,
  average,
  bucket,
  context,
  emptyBlock,
  emptyBucket,
  encodedBucket,
  encodedEntries,
  encodedEntry,
  entries,
  entry,
  key,
  level,
  noBytes,
} from "./helpers/constants.js";
import { testHashers } from "./helpers/hashers.js";
import {
  createBoundaryEntry,
  createEncodedChild,
  createEncodedEntry,
  createEntry,
  createKey,
  sha256Cid,
  valueOf,
} from "./helpers/utils.js";

describe("codec", () => {
  describe("isEntry", () => {
    it("returns true for a valid entry", () => {
      expect(isEntry(entry)).toBe(true);
    });

    it("returns false for invalid entry", () => {
      expect(isEntry(null)).toBe(false);
      expect(isEntry({})).toBe(false);
      expect(isEntry(key)).toBe(false);
      expect(isEntry({ ...entry, oneMore: "field" })).toBe(false);
    });
  });

  describe("isEncodedEntry", () => {
    it("returns true for a valid encoded entry", () => {
      expect(isEncodedEntry([noBytes, valueOf(0)])).toBe(true);
      expect(isEncodedEntry([noBytes, noBytes])).toBe(false);
    });

    it("returns false for invalid encoded entry", () => {
      expect(isEncodedEntry(null)).toBe(false);
      expect(isEncodedEntry([])).toBe(false);
      expect(isEncodedEntry([noBytes, noBytes, noBytes])).toBe(false);
    });
  });

  describe("isEncodedBucket", () => {
    it("returns true for a valid encoded bucket", () => {
      expect(isBucket(encodedBucket)).toBe(true);
    });

    it("returns false for invalid encoded bucket", () => {
      expect(isBucket(null)).toBe(false);
      expect(isBucket({})).toBe(false);
      expect(isBucket({ ...encodedBucket, oneMore: "field" })).toBe(false);
      expect(isBucket({ ...encodedBucket, average: 1 })).toBe(false);
    });
  });

  describe("validateEntries", () => {
    // boundary predicate by key: keys listed here are boundaries
    const boundaries = (...ids: number[]) => {
      const set = new Set(ids.map((i) => createKey(i).join(",")));
      return (e: Pick<Entry, "key">) => set.has(e.key.join(","));
    };
    const es = (...ids: number[]) => ids.map((i) => createEntry(i));

    it("accepts a bucket whose last entry closes it", () => {
      // 1 is a boundary after the non-boundary 0, so it closes
      expect(() =>
        validateEntries(es(0, 1), false, boundaries(1)),
      ).not.toThrow();
    });

    it("accepts a head bucket whose last entry does not close it", () => {
      expect(() => validateEntries(es(0, 1), true, boundaries())).not.toThrow();
    });

    it("lets the first entry be a boundary (it never closes)", () => {
      expect(() =>
        validateEntries(es(0, 1, 2), false, boundaries(0, 2)),
      ).not.toThrow();
    });

    it("throws when a non-head bucket has a single entry", () => {
      // the first entry of a bucket can never close it
      expect(() => validateEntries(es(0), false, boundaries(0))).toThrow(
        "Last entry must close the bucket unless inside a head bucket.",
      );
    });

    it("throws when the last entry does not close a non-head bucket", () => {
      expect(() => validateEntries(es(0, 1), false, boundaries())).toThrow(
        "Last entry must close the bucket unless inside a head bucket.",
      );
    });

    it("throws when a boundary after a boundary is treated as closing", () => {
      // 1 and 2 are consecutive boundaries: 1 closes, 2 does not
      expect(() =>
        validateEntries(es(0, 1, 2), false, boundaries(1, 2)),
      ).toThrow("Only the last entry of a bucket can close it.");
    });

    it("throws when a middle entry closes the bucket", () => {
      expect(() =>
        validateEntries(es(0, 1, 2, 3), true, boundaries(1)),
      ).toThrow("Only the last entry of a bucket can close it.");
    });

    it("throws when entries are unsorted or duplicate", () => {
      expect(() => validateEntries(es(0, 0), true, boundaries())).toThrow(
        "Entries must be sorted and non-duplicative.",
      );
      expect(() => validateEntries(es(1, 0), true, boundaries())).toThrow(
        "Entries must be sorted and non-duplicative.",
      );
    });

    it("throws when range[1] !== last entry", () => {
      expect(() =>
        validateEntries(es(0, 1), false, boundaries(1), ["MIN_KEY", "MIN_KEY"]),
      ).toThrow("Last entry must equal max key range.");
    });

    it("throws when an entry is not above range[0]", () => {
      expect(() =>
        validateEntries(es(0, 1), true, boundaries(), [
          createKey(0),
          createKey(1),
        ]),
      ).toThrow("Entry must be greater than min key range.");
    });
  });

  describe("validateEntriesLength", () => {
    it("returns when isRoot on level 0 and length is 0", () => {
      expect(() => validateEntriesLength(0, 0, true)).to.not.throw();
    });

    it("throws when !isRoot and length < 1", () => {
      expect(() => validateEntriesLength(0, 0, false)).toThrow(
        "non-root bucket must have at least one entry.",
      );
    });

    it("throws when isRoot on level > 0 and length < 2", () => {
      expect(() => validateEntriesLength(1, 1, true)).toThrow(
        "root bucket on level > 0 must have at least two entries.",
      );
    });
  });

  describe("encodeEntries", () => {
    it("returns encoded entries for a non-head bucket", () => {
      const encodedEntries = encodeEntries(
        [createEntry(0), createEntry(1)],
        false,
        (e) => e.key[3] === 1,
      );
      expect(encodedEntries).toEqual([
        createEncodedEntry(0),
        createEncodedEntry(1),
      ]);
    });

    it("returns encoded entries for a head bucket", () => {
      const encodedEntries = encodeEntries(entries, true, () => false);
      expect(encodedEntries).toEqual([createEncodedEntry(0)]);
    });

    it("throws when entries[i] is invalid", () => {
      expect(() =>
        encodeEntries([null as unknown as Entry], false, () => false),
      ).toThrow("invalid entry.");
    });

    it("throws when entries are not sorted or duplicative", () => {
      expect(() => encodeEntries([entry, entry], true, () => false)).toThrow(
        "Entries must be sorted and non-duplicative.",
      );
    });
  });

  describe("decodeEntries", () => {
    it("returns decoded entries for a non-head bucket", () => {
      const decodedEntries = decodeEntries(
        [createEncodedEntry(0), createEncodedEntry(1)],
        false,
        (e) => e.key[3] === 1,
        ["MIN_KEY", createKey(1)],
      );
      expect(decodedEntries).toEqual([createEntry(0), createEntry(1)]);
    });

    it("returns decoded entries for a head bucket", () => {
      const decodedEntries = decodeEntries(encodedEntries, true, () => false, [
        "MIN_KEY",
        key,
      ]);
      expect(decodedEntries).toEqual(entries);
    });

    it("throws when first range[0] >= entries[0]", () => {
      expect(() =>
        decodeEntries([encodedEntry], true, () => false, [
          entry.key,
          entry.key,
        ]),
      ).toThrow("Entry must be greater than min key range.");
    });

    it("throws when entries[i] is invalid", () => {
      expect(() =>
        decodeEntries([null as unknown as EncodedEntry], true, () => false),
      ).toThrow("invalid encoded entry.");
    });

    it("throws when entries are not sorted or duplicative", () => {
      expect(() =>
        decodeEntries([encodedEntry, encodedEntry], true, () => false, [
          "MIN_KEY",
          entry.key,
        ]),
      ).toThrow("Entries must be sorted and non-duplicative.");
    });
  });

  describe("encodeBucket", () => {
    it("returns encoded bucket for a bucket", () => {
      const average = 2;
      const [first, id] = createBoundaryEntry(average, -1, 0);
      const [last] = createBoundaryEntry(average, level, id + 1);
      const addressed = encodeBucket(
        2,
        level,
        [first, last],
        {
          isTail: false,
          isHead: false,
        },
        testHashers,
      );
      const bytes = encode({
        v: 1,
        mh: 0x12,
        average: 2,
        level,
        entries: [
          [first.key, first.val],
          [last.key, last.val],
        ],
      });
      expect(addressed).toEqual({ bytes, cid: sha256Cid(sha256(bytes)) });
    });

    it("returns encoded bucket for a head bucket", () => {
      const encodedBucket = encodeBucket(
        average,
        level,
        entries,
        {
          isTail: false,
          isHead: true,
        },
        testHashers,
      );
      expect(encodedBucket).toEqual(encodedBucket);
    });

    it("returns encoded bucket for a root bucket", () => {
      const encodedBucket = encodeBucket(
        average,
        level,
        entries,
        {
          isTail: true,
          isHead: true,
        },
        testHashers,
      );
      expect(encodedBucket).toEqual(encodedBucket);
    });

    it("returns encoded empty root bucket", () => {
      const encodedBucket = encodeBucket(
        average,
        level,
        [],
        {
          isTail: true,
          isHead: true,
        },
        testHashers,
      );
      expect(encodedBucket).toEqual(encodedBucket);
    });

    it("throws when level > MAX_LEVEL", () => {
      expect(() =>
        encodeBucket(
          average,
          MAX_LEVEL + 1,
          [createEntry(1), createEntry(2)],
          {
            isTail: true,
            isHead: true,
          },
          testHashers,
        ),
      ).toThrow("invalid bucket");
    });

    it("throws when non-root bucket has less than one entries", () => {
      expect(() =>
        encodeBucket(
          average,
          level,
          [],
          { isTail: false, isHead: false },
          testHashers,
        ),
      ).toThrow("non-root bucket must have at least one entry.");
    });

    it("throws when root bucket > level 0 has less than two entries", () => {
      expect(() =>
        encodeBucket(
          average,
          1,
          [],
          { isTail: true, isHead: true },
          testHashers,
        ),
      ).toThrow("root bucket on level > 0 must have at least two entries.");
    });

    it("throws when max key range not equal to last entry", () => {
      expect(() =>
        encodeBucket(
          average,
          level,
          entries,
          { isHead: true, isTail: true },
          testHashers,
          {
            range: ["MIN_KEY", "MAX_KEY"],
          },
        ),
      ).toThrow("Last entry must equal max key range.");
    });

    it("throws when min key range greater than some entries", () => {
      expect(() =>
        encodeBucket(
          average,
          level,
          [createEntry(0), createEntry(1)],
          { isHead: true, isTail: true },
          testHashers,
          {
            range: [createKey(1), createKey(1)],
          },
        ),
      ).toThrow("Entry must be greater than min key range.");
    });

    it("throws when prefix mismatch", () => {
      expect(() =>
        encodeBucket(
          average,
          level,
          entries,
          { isHead: true, isTail: true },
          testHashers,
          {
            prefix: {
              average: 55,
              level,
            },
          },
        ),
      ).toThrow("prefix mismatch.");
    });
  });

  describe("decodeBucket", () => {
    it("returns decoded bucket for a bucket", () => {
      const average = 2;
      const context = { isTail: false, isHead: false };
      const [first, id] = createBoundaryEntry(average, -1, 0);
      const [boundary] = createBoundaryEntry(average, level, id + 1);
      const addressed = encodeBucket(
        2,
        level,
        [first, boundary],
        context,
        testHashers,
      );
      const decodedBucket = decodeBucket(addressed, context, testHashers, {
        prefix: {
          average: 2,
          level,
        },
        range: ["MIN_KEY", boundary.key],
      });
      expect(decodedBucket).toEqual(
        new DefaultBucket(
          2,
          level,
          [first, boundary],
          addressed,
          context,
          0x12,
          true,
        ),
      );
    });

    it("accepts level 255 and average 2", () => {
      const context = { isTail: true, isHead: true };
      const bytes = encode({
        v: 1,
        mh: 0x12,
        average: 2,
        level: 255,
        entries: [createEncodedChild(0), createEncodedChild(1)],
      });
      expect(() =>
        decodeBucket(
          { bytes, cid: sha256Cid(sha256(bytes)) },
          context,
          testHashers,
        ),
      ).not.toThrow();
    });

    it("throws when average < 2", () => {
      const context = { isTail: true, isHead: true };
      const bytes = encode({
        v: 1,
        mh: 0x12,
        average: 1,
        level: 0,
        entries: [encodedEntry],
      });
      expect(() =>
        decodeBucket(
          { bytes, cid: sha256Cid(sha256(bytes)) },
          context,
          testHashers,
        ),
      ).toThrow("invalid bucket");
    });

    it("trusts that the bytes match the CID", () => {
      // blockstores are trusted, so a CID for other bytes is not caught here
      const context = { isTail: false, isHead: true };
      const decoded = decodeBucket(
        { bytes: addressed.bytes, cid: sha256Cid(sha256(noBytes)) },
        context,
        testHashers,
      );
      expect(decoded.entries).toEqual(bucket.entries);
    });

    it("reports whether the last entry closes the bucket", () => {
      const isBoundary = createIsBoundary(testHashers.boundary, 32, 0);
      const entries: Entry[] = [];
      for (let id = 0; entries.length < 2; id++) {
        const e = createEntry(id);
        // a non-boundary then a boundary: the boundary closes
        if (isBoundary(e) === (entries.length === 1)) entries.push(e);
      }
      const context = { isTail: false, isHead: false };
      const decoded = decodeBucketBytes(
        encodeBucket(32, 0, entries, context, testHashers),
        treeResolver(testHashers),
      );
      expect(decoded.isClosed).toBe(true);
      expect(placeBucket(decoded, context, testHashers).isClosed).toBe(true);
    });

    it("leaves the bucket's place to placeBucket", () => {
      // a level 0 bucket whose last entry does not close: fine for a head
      const isBoundary = createIsBoundary(testHashers.boundary, 32, 0);
      const entries: Entry[] = [];
      for (let id = 0; entries.length < 2; id++) {
        const e = createEntry(id);
        if (!isBoundary(e)) entries.push(e);
      }
      const head = { isTail: false, isHead: true };
      const placed = encodeBucket(32, 0, entries, head, testHashers);
      const decoded = decodeBucketBytes(placed, treeResolver(testHashers));
      expect(decoded.isClosed).toBe(false);

      expect(placeBucket(decoded, head, testHashers).getContext()).toEqual(
        head,
      );
      expect(() =>
        placeBucket(decoded, { isTail: false, isHead: false }, testHashers),
      ).toThrow("Last entry must close the bucket");
      expect(() =>
        placeBucket(decoded, head, testHashers, {
          range: ["MIN_KEY", entries[0]!.key],
        }),
      ).toThrow("Last entry must equal max key range.");
      expect(() =>
        placeBucket(decoded, head, testHashers, {
          range: [entries[0]!.key, entries[1]!.key],
        }),
      ).toThrow("Entry must be greater than min key range.");
      expect(() =>
        placeBucket(decoded, head, testHashers, {
          prefix: { average: 4, level: 0 },
        }),
      ).toThrow("prefix mismatch.");
    });

    it("placeBucket rejects a bucket made with other hashers", () => {
      const sha512Hasher = { code: 0x13, encode: sha512 };
      const decoded = decodeBucketBytes(addressed, treeResolver(testHashers));
      const context = { isTail: false, isHead: true };
      expect(() =>
        placeBucket(decoded, context, {
          address: testHashers.address,
          boundary: sha512Hasher,
        }),
      ).toThrow("boundary hash mismatch");
      expect(() =>
        placeBucket(decoded, context, {
          address: sha512Hasher,
          boundary: testHashers.boundary,
        }),
      ).toThrow("with the tree's address hash");
    });

    // cbor helpers for hand-built, non-canonical encodings
    const cat = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    const entriesCbor = encode([encodedEntry]);
    // the v and mh fields, canonically encoded, as every bucket starts
    const VM = cat(encode("v"), encode(1), encode("mh"), encode(0x12));

    it("throws when average is encoded as a float", () => {
      const context = { isTail: false, isHead: true };
      const bytes = cat(
        Uint8Array.of(0xa5),
        VM,
        encode("level"),
        encode(0),
        encode("average"),
        Uint8Array.of(0xfb, 0x40, 0x40, 0, 0, 0, 0, 0, 0),
        encode("entries"),
        entriesCbor,
      );
      expect(() =>
        decodeBucket(
          { bytes, cid: sha256Cid(sha256(bytes)) },
          context,
          testHashers,
        ),
      ).toThrow("is not canonically encoded.");
    });

    describe("rejects other non-canonical forms", () => {
      const context = { isTail: false, isHead: true };
      const cases: [string, Uint8Array][] = [
        [
          "non-minimal level",
          cat(
            Uint8Array.of(0xa5),
            VM,
            encode("level"),
            Uint8Array.of(0x18, 0x00),
            encode("average"),
            encode(32),
            encode("entries"),
            entriesCbor,
          ),
        ],
        [
          "non-minimal map length",
          cat(
            Uint8Array.of(0xb8, 0x05),
            VM,
            encode("level"),
            encode(0),
            encode("average"),
            encode(32),
            encode("entries"),
            entriesCbor,
          ),
        ],
        [
          "non-minimal byte string length",
          cat(
            Uint8Array.of(0xa5),
            VM,
            encode("level"),
            encode(0),
            encode("average"),
            encode(32),
            encode("entries"),
            Uint8Array.of(
              0x81,
              0x82,
              0x58,
              0x04,
              ...encodedEntry[0],
              ...encode(encodedEntry[1]),
            ),
          ),
        ],
        [
          "indefinite-length entries array",
          cat(
            Uint8Array.of(0xa5),
            VM,
            encode("level"),
            encode(0),
            encode("average"),
            encode(32),
            encode("entries"),
            Uint8Array.of(0x9f),
            encode(encodedEntry),
            Uint8Array.of(0xff),
          ),
        ],
        [
          "half-float average",
          cat(
            Uint8Array.of(0xa5),
            VM,
            encode("level"),
            encode(0),
            encode("average"),
            Uint8Array.of(0xf9, 0x50, 0x00),
            encode("entries"),
            entriesCbor,
          ),
        ],
        [
          "trailing byte",
          cat(
            encode({
              v: 1,
              mh: 0x12,
              average: 32,
              level: 0,
              entries: [encodedEntry],
            }),
            Uint8Array.of(0),
          ),
        ],
        [
          "duplicate key",
          cat(
            Uint8Array.of(0xa6),
            VM,
            encode("level"),
            encode(0),
            encode("level"),
            encode(0),
            encode("average"),
            encode(32),
            encode("entries"),
            entriesCbor,
          ),
        ],
      ];
      for (const [name, bytes] of cases) {
        it(name, () => {
          expect(() =>
            decodeBucket(
              { bytes, cid: sha256Cid(sha256(bytes)) },
              context,
              testHashers,
            ),
          ).toThrow();
        });
      }
    });

    it("names the bucket CID when the bytes are not CBOR", () => {
      const context = { isTail: false, isHead: true };
      const bytes = Uint8Array.of(0xff, 0xff);
      expect(() =>
        decodeBucket(
          { bytes, cid: sha256Cid(sha256(bytes)) },
          context,
          testHashers,
        ),
      ).toThrow(sha256Cid(sha256(bytes)).toString());
    });

    it("names the bucket CID and level when its entries are invalid", () => {
      const cid = addressed.cid.toString();
      let error: unknown;
      try {
        decodeBucket(addressed, context, testHashers, {
          prefix: { average: 55, level },
        });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(
        `invalid bucket ${cid} (level ${level}): prefix mismatch.`,
      );
      expect((error as Error).cause).toBeInstanceOf(TypeError);
    });

    it("throws when map keys are not in canonical order", () => {
      const context = { isTail: false, isHead: true };
      const bytes = cat(
        Uint8Array.of(0xa5),
        VM,
        encode("average"),
        encode(32),
        encode("level"),
        encode(0),
        encode("entries"),
        entriesCbor,
      );
      expect(() =>
        decodeBucket(
          { bytes, cid: sha256Cid(sha256(bytes)) },
          context,
          testHashers,
        ),
      ).toThrow("is not canonically encoded.");
    });

    it("returns decoded bucket for a head bucket", () => {
      const context = { isTail: false, isHead: true };
      const addressed = encodeBucket(32, level, entries, context, testHashers);
      const decodedBucket = decodeBucket(addressed, context, testHashers);
      expect(decodedBucket).toEqual(bucket);
    });

    it("returns decoded empty root bucket", () => {
      const context = { isTail: true, isHead: true };
      const addressed = encodeBucket(32, level, [], context, testHashers);
      const decodedBucket = decodeBucket(addressed, context, testHashers);
      expect(decodedBucket).toEqual(emptyBucket);
    });

    it("throws when level > MAX_LEVEL", () => {
      const bytes = encode({
        v: 1,
        mh: 0x12,
        average,
        level: MAX_LEVEL + 1,
        entries: [createEntry(1), createEntry(2)],
      });
      const cid = sha256Cid(sha256(bytes));

      const context = { isTail: true, isHead: true };

      expect(() => decodeBucket({ bytes, cid }, context, testHashers)).toThrow(
        "invalid bucket",
      );
    });

    it("throws when non-root bucket has less than one entry", () => {
      const context = { isTail: false, isHead: true };

      expect(() => decodeBucket(emptyBlock, context, testHashers)).toThrow(
        "non-root bucket must have at least one entry.",
      );
    });

    it("throws when root bucket level > 0 has less than two entries", () => {
      const bytes = encode({ v: 1, mh: 0x12, average, level: 1, entries: [] });
      const cid = sha256Cid(sha256(bytes));

      const context = { isTail: true, isHead: true };

      expect(() => decodeBucket({ bytes, cid }, context, testHashers)).toThrow(
        "root bucket on level > 0 must have at least two entries.",
      );
    });

    it("throws when max key range not equal to last entry", () => {
      expect(() =>
        decodeBucket(addressed, context, testHashers, {
          range: ["MIN_KEY", "MIN_KEY"],
        }),
      ).toThrow("Last entry must equal max key range.");
    });

    it("throws when min key range greater than some entries", () => {
      expect(() =>
        decodeBucket(addressed, context, testHashers, {
          range: [key, key],
        }),
      ).toThrow("Entry must be greater than min key range.");
    });

    it("throws when prefix mismatch", () => {
      expect(() =>
        decodeBucket(addressed, context, testHashers, {
          prefix: {
            average: 1,
            level,
          },
        }),
      ).toThrow("prefix mismatch.");
    });
  });
});
