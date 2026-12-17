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
 * - Entries are valid, sorted and non-duplicative; values are CIDs, and a
 *   non-leaf bucket's values are links to buckets of the same tree.
 * - Only the last entry closes the bucket (closing rule), and it must unless the bucket is a head.
 */

import { code as cborCode, decode, encode } from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { closes, createIsBoundary, IsBoundary } from "./boundary.js";
import { compareBytes, compareKeys } from "./compare.js";
import { BUCKET_VERSION, MAX_LEVEL, MAX_UINT32 } from "./constants.js";
import {
  bucketCid,
  checkBoundaryHasher,
  HasherResolver,
  treeResolver,
} from "./hashers.js";
import { DefaultBucket, DefaultDecodedBucket, DefaultEntry } from "./impls.js";
import type {
  Bucket,
  BucketBlock,
  BucketContext,
  DecodedBucket,
  Entry,
  Hasher,
  KeyRange,
  Prefix,
  TreeCodes,
  TreeHashers,
} from "./interface.js";

export type EncodedEntry = [Entry["key"], Entry["val"]];

export interface EncodedBucket extends Prefix {
  v: number;
  mh: number;
  entries: EncodedEntry[];
}

export const isEntry = (e: any): e is Entry =>
  typeof e === "object" &&
  e !== null &&
  Object.keys(e).length === 2 &&
  e.key instanceof Uint8Array &&
  CID.asCID(e.val) != null;

export const isEncodedEntry = (e: any): e is EncodedEntry =>
  Array.isArray(e) &&
  e.length === 2 &&
  e[0] instanceof Uint8Array &&
  CID.asCID(e[1]) != null;

const digestLengths = new WeakMap<Hasher, number>();

/**
 * The length of the digests a hasher yields, computed once per hasher.
 */
const digestLength = (hasher: Hasher): number => {
  let length = digestLengths.get(hasher);
  if (length == null) {
    length = hasher.encode(new Uint8Array()).length;
    digestLengths.set(hasher, length);
  }
  return length;
};

/**
 * Throws unless every value of a non-leaf bucket is a link to a bucket of
 * the same tree: CIDv1, dag-cbor, the tree's address hash and its digest
 * length. Leaf values may be any CID.
 */
export const validateLinks = (
  entries: Entry[],
  level: number,
  bucket: Hasher,
): void => {
  if (level === 0) return;
  const length = digestLength(bucket);
  for (const { val } of entries) {
    if (
      val.version !== 1 ||
      val.code !== cborCode ||
      val.multihash.code !== bucket.code ||
      val.multihash.digest.length !== length
    ) {
      throw new TypeError(
        `child link ${val} is not a dag-cbor CIDv1 with the tree's address hash.`,
      );
    }
  }
};

export const isBucket = (b: any): b is EncodedBucket =>
  typeof b === "object" &&
  b !== null &&
  Object.keys(b).length === 5 &&
  b.v === BUCKET_VERSION &&
  Number.isInteger(b.mh) &&
  b.mh >= 0 &&
  b.mh <= MAX_UINT32 &&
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
 * @returns whether the last entry closes the bucket (false when empty)
 */
export const validateEntries = (
  entries: Entry[],
  isHead: boolean,
  isBoundary: IsBoundary,
  range?: KeyRange,
): boolean => {
  let previousIsBoundary = true;
  let closed = false;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const entryIsBoundary = isBoundary(entry);
    const entryCloses = closes(entryIsBoundary, previousIsBoundary);
    const next = entries[i + 1];

    if (next == null) {
      // entry is last entry of bucket
      closed = entryCloses;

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

  return closed;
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
  const entries = toEntries(encodedEntries);
  validateEntries(entries, isHead, isBoundary, range);
  return entries;
}

const toEntries = (encodedEntries: EncodedEntry[]): Entry[] =>
  encodedEntries.map((encodedEntry) => {
    if (!isEncodedEntry(encodedEntry)) {
      throw new TypeError("invalid encoded entry.");
    }

    return new DefaultEntry(...encodedEntry);
  });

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
  context: BucketContext,
  hashers: TreeHashers,
  expected?: Expected,
): BucketBlock {
  validateEntriesLength(
    entries.length,
    level,
    context.isTail && context.isHead,
  );

  if (expected?.prefix != null) {
    validatePrefixExpected({ average, level }, expected.prefix);
  }

  const mh = hashers.boundary.code;
  if (!isBucket({ v: BUCKET_VERSION, mh, average, level, entries: [] })) {
    throw new TypeError("invalid bucket.");
  }

  const encodedEntries = encodeEntries(
    entries,
    context.isHead,
    createIsBoundary(hashers.boundary, average, level),
    expected?.range,
  );
  validateLinks(entries, level, hashers.address);

  const encodedBucket: EncodedBucket = {
    v: BUCKET_VERSION,
    mh,
    average,
    level,
    entries: encodedEntries,
  };

  if (!isBucket(encodedBucket)) {
    throw new TypeError("invalid bucket.");
  }

  const bytes = encode(encodedBucket);

  return { bytes, cid: bucketCid(bytes, hashers.address) };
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

const V_KEY = textHead("v");
const MH_KEY = textHead("mh");
const LEVEL_KEY = textHead("level");
const AVERAGE_KEY = textHead("average");
const ENTRIES_KEY = textHead("entries");

/**
 * Whether bytes start with the canonical DAG-CBOR header of a bucket:
 * a 5-entry map with keys in length-first order and minimal integers.
 */
const isCanonicalHeader = (
  bytes: Uint8Array,
  mh: number,
  level: number,
  average: number,
): boolean => {
  const header = [
    0xa5,
    ...V_KEY,
    ...cborUint(BUCKET_VERSION),
    ...MH_KEY,
    ...cborUint(mh),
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
 * Decodes a bucket and checks everything its bytes alone decide: a dag-cbor
 * CIDv1, the bucket version and shape, canonical bytes, entry shapes, sorted
 * keys, child links, and that no key but the last closes the bucket. The
 * bytes are trusted to match the CID (blocks are verified before they are
 * written to a blockstore) and are not hashed. What depends on the bucket's
 * place in a tree is left to {@link placeBucket}.
 *
 * @param addressed
 * @param resolve - the hashers for the CID's multihash code and the bucket's `mh`
 * @returns
 */
export function decodeBucketBytes(
  addressed: BucketBlock,
  resolve: HasherResolver,
): DecodedBucket {
  const { cid } = addressed;
  // the bucket's CID, as blockstores show it
  const name = (): string => cid.toString();

  if (cid.version !== 1 || cid.code !== cborCode) {
    throw new TypeError(`bucket ${name()} is not a dag-cbor CIDv1.`);
  }

  let bucketHasher: Hasher;
  try {
    bucketHasher = resolve(cid.multihash.code);
  } catch (e) {
    throw new TypeError(
      `${(e as Error).message} (the address hash of bucket ${name()}).`,
      { cause: e },
    );
  }

  let decoded: unknown;
  try {
    decoded = decode(addressed.bytes);
  } catch (e) {
    throw new TypeError(`bucket ${name()} is not valid DAG-CBOR.`, {
      cause: e,
    });
  }

  const version = (decoded as { v?: unknown } | null)?.v;
  if (version !== BUCKET_VERSION) {
    throw new TypeError(
      `bucket ${name()} has unsupported bucket version ${String(version)}.`,
    );
  }

  if (!isBucket(decoded)) {
    throw new TypeError(`invalid bucket ${name()}.`);
  }

  let boundaryHasher: Hasher;
  try {
    boundaryHasher = resolve(decoded.mh);
  } catch (e) {
    throw new TypeError(
      `${(e as Error).message} (the boundary hash of bucket ${name()}).`,
      { cause: e },
    );
  }
  checkBoundaryHasher(boundaryHasher);

  // DAG-CBOR decoders accept some non-canonical forms (floats for integers,
  // map keys out of order), which would give one bucket two digests.
  // The strict decoder already rejects non-minimal integers and lengths,
  // indefinite lengths and duplicate keys, and entries are later required to
  // be a byte string and a CID each (a CID's varints have one byte form), so
  // only the map header can differ from the canonical encoding.
  if (
    !isCanonicalHeader(
      addressed.bytes,
      decoded.mh,
      decoded.level,
      decoded.average,
    )
  ) {
    throw new TypeError(`bucket ${name()} is not canonically encoded.`);
  }

  let entries: Entry[];
  let isClosed: boolean;
  try {
    // checked as a head: whether the last entry must close depends on the
    // bucket's place, which placeBucket checks against isClosed
    entries = toEntries(decoded.entries);
    isClosed = validateEntries(
      entries,
      true,
      createIsBoundary(boundaryHasher, decoded.average, decoded.level),
    );
    validateLinks(entries, decoded.level, bucketHasher);
  } catch (e) {
    // name the bucket: these checks only see its entries
    throw new TypeError(
      `invalid bucket ${name()} (level ${decoded.level}): ${(e as Error).message}`,
      { cause: e },
    );
  }

  return new DefaultDecodedBucket(
    decoded.average,
    decoded.level,
    entries,
    addressed,
    decoded.mh,
    isClosed,
  );
}

/**
 * Checks a decoded bucket against its place in a tree and returns it placed:
 * the tree's hashers, the expected prefix, the entry count for a root, that
 * the last entry closes the bucket unless it is a head, and the expected key
 * range.
 *
 * @param decoded - from {@link decodeBucketBytes}
 * @param context
 * @param hashers - the tree's hashers, or just their codes
 * @param expected
 * @returns
 */
export function placeBucket(
  decoded: DecodedBucket,
  context: BucketContext,
  hashers: TreeCodes,
  expected?: Expected,
): Bucket {
  const addressed = decoded.getBlock();
  const name = (): string => addressed.cid.toString();

  if (addressed.cid.multihash.code !== hashers.address.code) {
    throw new TypeError(
      `bucket ${name()} is not a dag-cbor CIDv1 with the tree's address hash.`,
    );
  }

  if (decoded.mh !== hashers.boundary.code) {
    throw new TypeError(
      `bucket ${name()} boundary hash mismatch: 0x${decoded.mh.toString(16)}, the tree uses 0x${hashers.boundary.code.toString(16)}.`,
    );
  }

  const { entries, level } = decoded;
  try {
    if (expected?.prefix != null) {
      validatePrefixExpected(decoded, expected.prefix);
    }

    validateEntriesLength(
      entries.length,
      level,
      context.isTail && context.isHead,
    );

    const last = entries[entries.length - 1];
    if (last != null && !context.isHead && !decoded.isClosed) {
      throw new TypeError(
        "Last entry must close the bucket unless inside a head bucket.",
      );
    }

    const range = expected?.range;
    if (range != null && last != null) {
      if (compareKeys(last.key, range[1]) !== 0) {
        throw new TypeError("Last entry must equal max key range.");
      }
      // keys are sorted, so the first is the least
      if (compareKeys(entries[0]!.key, range[0]) <= 0) {
        throw new TypeError("Entry must be greater than min key range.");
      }
    }
  } catch (e) {
    throw new TypeError(
      `invalid bucket ${name()} (level ${level}): ${(e as Error).message}`,
      { cause: e },
    );
  }

  return new DefaultBucket(
    decoded.average,
    level,
    entries,
    addressed,
    context,
    decoded.mh,
    decoded.isClosed,
  );
}

/**
 * Decodes a bucket and checks it, bytes and place: {@link decodeBucketBytes}
 * then {@link placeBucket}.
 *
 * @param addressed
 * @param context
 * @param hashers - the tree's hashers
 * @param expected
 * @returns
 */
export function decodeBucket(
  addressed: BucketBlock,
  context: BucketContext,
  hashers: TreeHashers,
  expected?: Expected,
): Bucket {
  return placeBucket(
    decodeBucketBytes(addressed, treeResolver(hashers)),
    context,
    hashers,
    expected,
  );
}
