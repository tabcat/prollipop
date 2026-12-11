import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import { createIsBoundary } from "../src/boundary.js";
import { MAX_UINT32 } from "../src/constants.js";
import { sha256 as sha256Hasher } from "./helpers/hashers.js";
import { createEntry, numberToBytes } from "./helpers/utils.js";

const average = 2;
const level = 0;
const limit = MAX_UINT32 / average;

describe("boundary", () => {
  describe("createIsBoundary", () => {
    it("returns a function", () => {
      expect(createIsBoundary(sha256Hasher, average, level)).toBeInstanceOf(
        Function,
      );
    });

    it("throws for an average outside 2 to 2^32 - 2", () => {
      for (const bad of [0, 1, 2.5, NaN, MAX_UINT32]) {
        expect(() => createIsBoundary(sha256Hasher, bad, level)).toThrow(
          "average must be an integer from 2 to",
        );
      }
      expect(() =>
        createIsBoundary(sha256Hasher, MAX_UINT32 - 1, level),
      ).not.toThrow();
    });

    it("throws for a level outside 0 to 255", () => {
      for (const bad of [-1, 256, 1.5]) {
        expect(() => createIsBoundary(sha256Hasher, average, bad)).toThrow(
          "level must be an integer from 0 to 255",
        );
      }
      expect(() => createIsBoundary(sha256Hasher, average, 255)).not.toThrow();
    });

    it("hashes the level, so boundaries differ by level", () => {
      const at = (l: number) =>
        Array.from({ length: 64 }, (_, i) =>
          createIsBoundary(sha256Hasher, 4, l)(createEntry(i)),
        ).join();
      expect(at(0)).not.toBe(at(1));
      expect(at(1)).not.toBe(at(255));
    });

    describe("isBoundary", () => {
      const isBoundary = createIsBoundary(sha256Hasher, average, 0);

      it("returns false when the entry is not a boundary", () => {
        const digest = sha256(new Uint8Array([level, ...numberToBytes(0)]));
        const passed =
          new DataView(digest.buffer, digest.byteOffset).getUint32(0) < limit;

        expect(isBoundary(createEntry(0))).to.equal(passed);
        expect(passed).to.equal(false);
      });

      it("returns true when the entry is a boundary", () => {
        const digest = sha256(new Uint8Array([level, ...numberToBytes(1)]));
        const passed =
          new DataView(digest.buffer, digest.byteOffset).getUint32(0) < limit;

        expect(isBoundary(createEntry(1))).to.equal(passed);
        expect(passed).to.equal(true);
      });
    });
  });
});
