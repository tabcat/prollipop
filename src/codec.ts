/**
 * Safe bucket encoding and decoding.
 *
 * Checks properties of the bucket and its entries using context: { isTail, isHead }.
 * Ensures only valid buckets are encoded or decoded.
 *
 * Properties that must be satisfied:
 * - Bucket shape is valid.
 * - Bucket bytes are the canonical DAG-CBOR encoding and match their CID.
 * - Bucket entries have minimum length 0/1/2 for root (level 0)/non-root/root (level > 0), respectively.
 * - Entries are valid, sorted and non-duplicative.
 * - Only the last entry closes the bucket (closing rule), and it must unless the bucket is a head.
 */

import { code as cborCode, decode, encode } from "@ipld/dag-cbor";
import { IsBoundary, closes, createIsBoundary } from "./boundary.js";
import { compareBytes, compareKeys } from "./compare.js";
import { MAX_LEVEL, MAX_UINT32 } from "./constants.js";
import { bucketCid } from "./hashers.js";
import { DefaultBucket, DefaultEntry } from "./impls.js";
import type {
  Addressed,
  Bucket,
  Context,
  Entry,
  KeyRange,
  Prefix,
  TreeHashers,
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
 * @param hashers - the tree's hashers
 * @param expected
 * @returns
 */
export function encodeBucket(
  average: number,
  level: number,
  entries: Entry[],
  context: Context,
  hashers: TreeHashers,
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
    createIsBoundary(hashers.boundaryHasher, average, level),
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

  return { bytes, cid: bucketCid(bytes, hashers.addressHasher) };
}

/**
 * The canonical CBOR head of an unsigned integer (major type 0).
 */
const cborUint = (n: number): number[] => {
  if (n < 24) return [n];
  if (n < 2 ** 8) return [24, n];
  if (n < 2 ** 16) return [25, n >>> 8, n & 0xff];
  return [26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
};

const textHead = (s: string): number[] => [
  0x60 + s.length,
  ...Array.from(s, (c) => c.charCodeAt(0)),
];

const LEVEL_KEY = textHead("level");
const AVERAGE_KEY = textHead("average");
const ENTRIES_KEY = textHead("entries");

/**
 * Whether bytes start with the canonical DAG-CBOR header of a bucket:
 * a 3-entry map with keys in length-first order and minimal integers.
 */
const isCanonicalHeader = (
  bytes: Uint8Array,
  level: number,
  average: number,
): boolean => {
  const header = [
    0xa3,
    ...LEVEL_KEY,
    ...cborUint(level),
    ...AVERAGE_KEY,
    ...cborUint(average),
    ...ENTRIES_KEY,
  ];
  if (bytes.length < header.length) return false;
  for (let i = 0; i < header.length; i++) {
    if (bytes[i] !== header[i]) return false;
  }
  return true;
};

/**
 * Decodes a bucket and validates bucket shape and entries length based on context.
 * Optionally compares prefix to an expected prefix and entries to an expected range.
 *
 * @param addressed
 * @param context
 * @param hashers - the tree's hashers
 * @param expected
 * @returns
 */
export function decodeBucket(
  addressed: Addressed,
  context: Context,
  hashers: TreeHashers,
  expected?: Expected,
): Bucket {
  const { cid } = addressed;
  // the bucket's CID, as blockstores show it
  const name = (): string => cid.toString();

  if (
    cid.version !== 1 ||
    cid.code !== cborCode ||
    cid.multihash.code !== hashers.addressHasher.code
  ) {
    throw new TypeError(
      `bucket ${name()} is not a dag-cbor CIDv1 with the tree's address hash.`,
    );
  }

  if (
    compareBytes(
      hashers.addressHasher.digest(addressed.bytes),
      cid.multihash.digest,
    ) !== 0
  ) {
    throw new TypeError(`bucket bytes do not match digest ${name()}.`);
  }

  let decoded: unknown;
  try {
    decoded = decode(addressed.bytes);
  } catch (e) {
    throw new TypeError(`bucket ${name()} is not valid DAG-CBOR.`, {
      cause: e,
    });
  }

  if (!isBucket(decoded)) {
    throw new TypeError(`invalid bucket ${name()}.`);
  }

  // DAG-CBOR decoders accept some non-canonical forms (floats for integers,
  // map keys out of order), which would give one bucket two digests.
  // The strict decoder already rejects non-minimal integers and lengths,
  // indefinite lengths and duplicate keys, and entries are later required to
  // be two byte strings each, so only the map header can differ from the
  // canonical encoding.
  if (!isCanonicalHeader(addressed.bytes, decoded.level, decoded.average)) {
    throw new TypeError(`bucket ${name()} is not canonically encoded.`);
  }

  let entries: Entry[];
  try {
    if (expected?.prefix != null) {
      validatePrefixExpected(decoded, expected.prefix);
    }

    validateEntriesLength(
      decoded.entries.length,
      decoded.level,
      context.isTail && context.isHead,
    );

    entries = decodeEntries(
      decoded.entries,
      context.isHead,
      createIsBoundary(hashers.boundaryHasher, decoded.average, decoded.level),
      expected?.range,
    );
  } catch (e) {
    // name the bucket: these checks only see its entries
    throw new TypeError(
      `invalid bucket ${name()} (level ${decoded.level}): ${(e as Error).message}`,
      { cause: e },
    );
  }

  return new DefaultBucket(
    decoded.average,
    decoded.level,
    entries,
    addressed,
    context,
  );
}
