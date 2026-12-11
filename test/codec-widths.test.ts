/**
 * Canonical header checks for every CBOR integer width, and header forms the
 * DAG-CBOR decoder accepts but the canonical check must reject.
 */
import { encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import { decodeBucket, encodeBucket } from "../src/codec.js";
import { MAX_UINT32 } from "../src/constants.js";
import { defaultHashers } from "../src/hashers.js";
import {
  createEncodedChild,
  createEncodedEntry,
  createEntry,
  sha256Cid,
} from "./helpers/utils.js";

const cat = (...p: (Uint8Array | number[])[]) =>
  Uint8Array.from(p.flatMap((x) => [...x]));
const E = encode([createEncodedEntry(1)]);
// the v and mh fields, canonically encoded, as every bucket starts
const VM = cat(encode("v"), encode(1), encode("mh"), encode(0x12));
const ctx = { isTail: false, isHead: true };
const root = { isTail: true, isHead: true };

describe("canonical header, every CBOR integer width", () => {
  for (const average of [2, 23, 24, 255, 256, 65535, 65536, MAX_UINT32 - 1]) {
    it(`round-trips average ${average}`, () => {
      const b = encodeBucket(average, 0, [createEntry(1)], ctx, defaultHashers);
      expect(() => decodeBucket(b, ctx, defaultHashers)).not.toThrow();
    });
  }
  for (const level of [0, 23, 24, 255]) {
    it(`round-trips level ${level}`, () => {
      const bytes = encode({
        v: 1,
        mh: 0x12,
        average: 32,
        level,
        entries:
          level === 0
            ? [createEncodedEntry(1), createEncodedEntry(2)]
            : [createEncodedChild(1), createEncodedChild(2)],
      });
      expect(() =>
        decodeBucket(
          { bytes, cid: sha256Cid(sha256(bytes)) },
          root,
          defaultHashers,
        ),
      ).not.toThrow();
    });
  }
});

describe("decoder-accepted non-canonical headers", () => {
  const cases: [string, Uint8Array][] = [
    [
      "half-float level",
      cat(
        [0xa5],
        VM,
        encode("level"),
        [0xf9, 0, 0],
        encode("average"),
        encode(32),
        encode("entries"),
        E,
      ),
    ],
    [
      "negative-zero level",
      cat(
        [0xa5],
        VM,
        encode("level"),
        [0xf9, 0x80, 0],
        encode("average"),
        encode(32),
        encode("entries"),
        E,
      ),
    ],
    [
      "entries key first",
      cat(
        [0xa5],
        VM,
        encode("entries"),
        E,
        encode("level"),
        encode(0),
        encode("average"),
        encode(32),
      ),
    ],
    [
      "mh key before v",
      cat(
        [0xa5],
        encode("mh"),
        encode(0x12),
        encode("v"),
        encode(1),
        encode("level"),
        encode(0),
        encode("average"),
        encode(32),
        encode("entries"),
        E,
      ),
    ],
  ];
  for (const [name, bytes] of cases) {
    it(name, () => {
      expect(() =>
        decodeBucket(
          { bytes, cid: sha256Cid(sha256(bytes)) },
          ctx,
          defaultHashers,
        ),
      ).toThrow("is not canonically encoded.");
    });
  }
});
