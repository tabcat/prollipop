/**
 * Boundary resolution similar to okra-js but considers (key, level) instead of (key, value).
 *
 * @see {@link https://github.com/canvasxyz/okra-js/blob/d3490b2c988564af2aca07996fad7b0b859a2ddd/packages/okra/src/Builder.ts#L114|okra-js implementation}
 */

import { MAX_LEVEL, MAX_UINT32 } from "./constants.js";
import type { Entry, Hasher } from "./interface.js";

export interface CreateIsBoundary {
  (hasher: Hasher, average: number, level: number): IsBoundary;
}
export interface IsBoundary {
  (entry: Pick<Entry, "key">): boolean;
}

/**
 * Returns a function that determines if an entry is a boundary.
 *
 * Expects average to be an integer between 2 and 2^32 - 2;
 * more realistically around 30 as it represents the desired number of keys per bucket.
 * The average is used to calculate the limit as MAX_UINT32 / average.
 * The boundary is determined by hashing the level and key with the tree's boundary hasher and then checking if the first four bytes fall below the limit.
 *
 * Whether a boundary closes its bucket is decided by the closing rule (see `closes`).
 *
 * @param hasher - the tree's boundary hasher
 * @param average
 * @param level
 * @returns
 */
export const createIsBoundary: CreateIsBoundary = (
  hasher: Hasher,
  average: number,
  level: number,
): IsBoundary => {
  if (!Number.isInteger(average) || average < 2 || average >= MAX_UINT32) {
    throw new RangeError(
      `average must be an integer from 2 to ${MAX_UINT32 - 1}.`,
    );
  }

  if (!Number.isInteger(level) || level < 0 || level > MAX_LEVEL) {
    throw new RangeError(`level must be an integer from 0 to ${MAX_LEVEL}.`);
  }

  const limit = Number(MAX_UINT32 / average);

  return ({ key }: Pick<Entry, "key">) => {
    // 1 byte for level, key.length bytes for key
    const bytes = new Uint8Array(1 + key.length);

    bytes[0] = level;

    bytes.set(key, 1);

    const digest = hasher.encode(bytes);

    // the first four bytes as a big-endian uint32, read directly: a DataView
    // per key costs about half as much again as hashing a short key
    const first =
      ((digest[0]! << 24) |
        (digest[1]! << 16) |
        (digest[2]! << 8) |
        digest[3]!) >>>
      0;

    return first < limit;
  };
};

/**
 * The closing rule: an entry closes its bucket iff it is a boundary and the
 * previous entry on its level is not. The slot before a level's first entry
 * counts as a boundary, so a level's first entry never closes.
 *
 * Whether an entry closes depends only on its own key and its predecessor's,
 * so an insert or delete changes at most two close decisions on a level, and
 * every bucket but a level's last has at least two entries (so building a
 * tree always terminates).
 *
 * @param entryIsBoundary - isBoundary(entry)
 * @param previousIsBoundary - isBoundary(previous entry), or true at the start of a level
 */
export const closes = (
  entryIsBoundary: boolean,
  previousIsBoundary: boolean,
): boolean => entryIsBoundary && !previousIsBoundary;

/**
 * Whether a bucket's entries end on a close: its last entry closes, given
 * the entry before the bucket is a boundary. False for no entries.
 *
 * @param isBoundary
 * @param entries
 */
export const lastCloses = (
  isBoundary: IsBoundary,
  entries: Entry[],
): boolean => {
  const last = entries[entries.length - 1];
  if (last == null) return false;
  const previous = entries[entries.length - 2];
  return closes(isBoundary(last), previous == null || isBoundary(previous));
};
