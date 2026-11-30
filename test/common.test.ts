import { describe, expect, it } from "vitest";
import { ensureSortedKeysIterable, findUpperBound } from "../src/common.js";
import { key } from "./helpers/constants.js";
import { createEntry } from "./helpers/utils.js";

describe("common", () => {
  describe("findUpperBound", () => {
    const compareNums = (a: number, b: number) => a - b;
    const array = [1, 2, 3];

    it("returns 0 if boundary is lower than first element", () => {
      expect(findUpperBound(array, 0, compareNums)).to.equal(0);
    });

    it("returns array length if boundary is higher than first element", () => {
      expect(findUpperBound(array, 4, compareNums)).to.equal(array.length);
    });

    it("returns upper bound of target", () => {
      expect(findUpperBound(array, 2, compareNums)).to.equal(2);
    });
  });

  describe("ensureSortedKeysIterable", () => {
    it("yields keys and entries", async () => {
      const it = ensureSortedKeysIterable([[key], [createEntry(1)]]);

      expect(await it.next()).to.deep.equal({ value: [key], done: false });
      expect(await it.next()).to.deep.equal({
        value: [createEntry(1)],
        done: false,
      });
    });

    it("throws if keys are not sorted or duplicate", async () => {
      const it1 = ensureSortedKeysIterable([[key, key]]);

      await expect(it1.next()).to.rejects.toThrow();

      const it2 = ensureSortedKeysIterable([[key], [key]]);

      await it2.next();

      await expect(it2.next()).to.rejects.toThrow();
    });
  });
});
