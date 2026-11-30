/**
 * Safe bucket encoding and decoding.
 *
 * Checks properties of the bucket and its entries using context: { isTail, isHead }.
 * Ensures only valid buckets are encoded or decoded.
 *
 * Properties that must be satisfied:
 * - Bucket shape is valid.
 * - Bucket bytes are the canonical DAG-CBOR encoding and match the digest.
 * - Bucket entries have minimum length 0/1/2 for root (level 0)/non-root/root (level > 0), respectively.
 * - Entries are valid, sorted and non-duplicative.
 * - Only the last entry closes the bucket (closing rule), and it must unless the bucket is a head.
 */

import { decode, encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/sha2.js";
import { IsBoundary, closes, createIsBoundary } from "./boundary.js";
import { compareBytes, compareKeys } from "./compare.js";
import { MAX_LEVEL, MAX_UINT32 } from "./constants.js";
import { DefaultBucket, DefaultEntry } from "./impls.js";
import type {
  Addressed,
  Bucket,
  Context,
  Entry,
  KeyRange,
  Prefix,
} from "./interface.js";

export type EncodedEntry = [Entry["key"], Entry["val"]];

export interface EncodedBucket extends Prefix {
  entries: EncodedEntry[];
}

export const isEntry = (e: any): e is Entry =>
  typeof e === "object" &&
  e !== null &&
  Object.keys(e).length === 2 &&
  e.key instanceof Uint8Array &&
  e.val instanceof Uint8Array;

export const isEncodedEntry = (e: any): e is EncodedEntry =>
  Array.isArray(e) &&
  e.length === 2 &&
  e[0] instanceof Uint8Array &&
  e[1] instanceof Uint8Array;

export const isBucket = (b: any): b is EncodedBucket =>
  typeof b === "object" &&
  b !== null &&
  Object.keys(b).length === 3 &&
  Number.isInteger(b.average) &&
  b.average >= 2 &&
  b.average < MAX_UINT32 &&
  Number.isInteger(b.level) &&
  b.level >= 0 &&
  b.level <= MAX_LEVEL &&
  Array.isArray(b.entries); // check that entries are valid later

/**
 * Throws unless the entries form a valid bucket.
 *
 * Checks that entries are sorted and non-duplicative, that no entry but the
 * last closes the bucket (closing rule), and that the last entry closes it
 * unless the bucket is a head. The entry before the bucket is always a
 * boundary (the previous bucket ends on a close, or this is a level's first
 * bucket), so the first entry never closes and the check is local to the
 * bucket. Optionally ensures that entries are within the range.
 *
 * @param entries
 * @param isHead
 * @param isBoundary
 * @param range
 */
export const validateEntries = (
  entries: Entry[],
  isHead: boolean,
  isBoundary: IsBoundary,
  range?: KeyRange,
): void => {
  let previousIsBoundary = true;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const entryIsBoundary = isBoundary(entry);
    const entryCloses = closes(entryIsBoundary, previousIsBoundary);
    const next = entries[i + 1];

    if (next == null) {
      // entry is last entry of bucket

      if (!isHead && !entryCloses) {
        throw new TypeError(
          "Last entry must close the bucket unless inside a head bucket.",
        );
      }

      if (range != null && compareKeys(entry.key, range[1]) !== 0) {
        throw new TypeError("Last entry must equal max key range.");
      }
    } else {
      if (compareBytes(entry.key, next.key) >= 0) {
        throw new TypeError("Entries must be sorted and non-duplicative.");
      }

      if (entryCloses) {
        throw new TypeError("Only the last entry of a bucket can close it.");
      }
    }

    if (range != null && compareKeys(entry.key, range[0]) <= 0) {
      throw new TypeError("Entry must be greater than min key range.");
    }

    previousIsBoundary = entryIsBoundary;
  }
};

/**
 * Throws if the prefix of the bucket does not match the expected prefix.
 *
 * @param prefix
 * @param expected
 */
export const validatePrefixExpected = (
  prefix: Prefix,
  expected: Prefix,
): void => {
  if (prefix.average !== expected.average || prefix.level !== expected.level) {
    throw new TypeError("prefix mismatch.");
  }
};

/**
 * Throws if the length of the entries does not meet the minimum length.
 *
 * @param length
 * @param level
 * @param isRoot
 */
export const validateEntriesLength = (
  length: number,
  level: number,
  isRoot: boolean,
): void => {
  // only root buckets on level 0 can have 0 entries

  if (!isRoot && length < 1) {
    throw new TypeError("non-root bucket must have at least one entry.");
  }

  if (isRoot && level > 0 && length < 2) {
    throw new TypeError(
      "root bucket on level > 0 must have at least two entries.",
    );
  }
};

/**
 * Encodes entries and validates entry shape and relation.
 *
 * @param entries
 * @param isHead
 * @param isBoundary
 * @returns
 */
export function encodeEntries(
  entries: Entry[],
  isHead: boolean,
  isBoundary: IsBoundary,
  range?: KeyRange,
): EncodedEntry[] {
  for (const entry of entries) {
    if (!isEntry(entry)) {
      throw new TypeError("invalid entry.");
    }
  }

  validateEntries(entries, isHead, isBoundary, range);

  return entries.map((entry) => [entry.key, entry.val]);
}

/**
 * Decodes entries and validates entry shape, relation, and optionally range.
 *
 * @param encodedEntries
 * @param isHead
 * @param isBoundary
 * @param range
 * @returns
 */
export function decodeEntries(
  encodedEntries: EncodedEntry[],
  isHead: boolean,
  isBoundary: IsBoundary,
  range?: KeyRange,
): Entry[] {
  const entries = encodedEntries.map((encodedEntry) => {
    if (!isEncodedEntry(encodedEntry)) {
      throw new TypeError("invalid encoded entry.");
    }

    return new DefaultEntry(...encodedEntry);
  });

  validateEntries(entries, isHead, isBoundary, range);

  return entries;
}

export interface Expected {
  prefix?: Prefix;
  range?: KeyRange;
}

/**
 * Encodes bucket and validates entries length based on context.
 *
 * @param average
 * @param level
 * @param entries
 * @param context
 * @returns
 */
export function encodeBucket(
  average: number,
  level: number,
  entries: Entry[],
  context: Context,
  expected?: Expected,
): Addressed {
  validateEntriesLength(
    entries.length,
    level,
    context.isTail && context.isHead,
  );

  if (expected?.prefix != null) {
    validatePrefixExpected({ average, level }, expected.prefix);
  }

  if (!isBucket({ average, level, entries: [] })) {
    throw new TypeError("invalid bucket.");
  }

  const encodedEntries = encodeEntries(
    entries,
    context.isHead,
    createIsBoundary(average, level),
    expected?.range,
  );

  const encodedBucket: EncodedBucket = {
    average,
    level,
    entries: encodedEntries,
  };

  if (!isBucket(encodedBucket)) {
    throw new TypeError("invalid bucket.");
  }

  const bytes = encode(encodedBucket);

  return {
    bytes,
    digest: sha256(bytes),
  };
}

/**
 * Decodes a bucket and validates bucket shape and entries length based on context.
 * Optionally compares prefix to an expected prefix and entries to an expected range.
 *
 * @param addressed
 * @param context
 * @param expected
 * @returns
 */
export function decodeBucket(
  addressed: Addressed,
  context: Context,
  expected?: Expected,
): Bucket {
  if (compareBytes(sha256(addressed.bytes), addressed.digest) !== 0) {
    throw new TypeError("bucket digest does not match its bytes.");
  }

  const decoded = decode(addressed.bytes);

  if (!isBucket(decoded)) {
    throw new TypeError("invalid bucket.");
  }

  // DAG-CBOR decoders accept some non-canonical forms (floats for integers,
  // map keys out of order), which would give one bucket two digests.
  // Only the canonical encoding is accepted.
  if (compareBytes(encode(decoded), addressed.bytes) !== 0) {
    throw new TypeError("bucket is not canonically encoded.");
  }

  if (expected?.prefix != null) {
    validatePrefixExpected(decoded, expected.prefix);
  }

  validateEntriesLength(
    decoded.entries.length,
    decoded.level,
    context.isTail && context.isHead,
  );

  let entries: Entry[];
  entries = decodeEntries(
    decoded.entries,
    context.isHead,
    createIsBoundary(decoded.average, decoded.level),
    expected?.range,
  );

  return new DefaultBucket(
    decoded.average,
    decoded.level,
    entries,
    addressed,
    context,
  );
}
