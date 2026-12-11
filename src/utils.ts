import { code as cborCode } from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import * as sha2 from "multiformats/hashes/sha2";
import { concat } from "uint8arrays";
import { decodeBucket, encodeBucket, Expected } from "./codec.js";
import { compareKeys } from "./compare.js";
import { DefaultBucket, DefaultEntry } from "./impls.js";
import {
  AbortOptions,
  Blockfetcher,
  Bucket,
  ComparableKey,
  Context,
  Entry,
  KeyLike,
  KeyRange,
  Prefix,
} from "./interface.js";

export type { Expected } from "./codec.js";

/**
 * Returns the CID for a given bucket digest.
 *
 * @param digest
 * @returns
 */
export const bucketDigestToCid = (digest: Uint8Array): CID =>
  CID.createV1(cborCode, createMultihashDigest(sha2.sha256.code, digest));

/**
 * Returns the digest for a given bucket CID.
 *
 * @param cid
 * @returns
 */
export const bucketCidToDigest = (cid: CID): Uint8Array => cid.multihash.digest;

export const getBucketBoundary = (bucket: Bucket): Entry | null =>
  bucket.entries.length > 0 ? bucket.entries[bucket.entries.length - 1]! : null;

export const getBucketEntry = (bucket: Bucket): Entry | null => {
  const boundary = getBucketBoundary(bucket);

  if (boundary == null) {
    return null;
  }

  return new DefaultEntry(boundary.key, bucket.getAddressed().digest);
};

export function getEntryRange(entries: Entry[]): KeyRange {
  return entries.length === 0
    ? ["MIN_KEY", "MAX_KEY"]
    : [entries[0]!.key, entries[entries.length - 1]!.key];
}

export function doRangesIntersect(range1: KeyRange, range2: KeyRange): boolean {
  return (
    compareKeys(range1[0], range2[1]) <= 0 &&
    compareKeys(range2[0], range1[1]) <= 0
  );
}

export const toKey = (entry: KeyLike): Uint8Array =>
  entry instanceof Uint8Array ? entry : entry.key;

/**
 * Returns a new prefix for the provided bucket or prefix.
 *
 * @param prefix
 * @returns
 */
export const bucketToPrefix = ({ average, level }: Prefix): Prefix => ({
  average,
  level,
});

export const createBucket = (
  average: number,
  level: number,
  entries: Entry[],
  context: Context,
  expected?: Expected,
): Bucket => {
  const addressed = encodeBucket(average, level, entries, context, expected);
  return new DefaultBucket(average, level, entries, addressed, context);
};

export const createEmptyBucket = (average: number): Bucket => {
  const entries: Entry[] = [];
  const context: Context = { isTail: true, isHead: true };
  return createBucket(average, 0, entries, context);
};

/**
 * Options for a blockstore call, carrying the signal if there is one.
 */
export const storeOptions = (
  options?: AbortOptions,
): { signal?: AbortSignal } =>
  options?.signal != null ? { signal: options.signal } : {};

/**
 * Reads a block's bytes. Blockstores yield them as a stream of chunks; the
 * only chunk is returned as is, so the common case makes no copy.
 */
async function readBlock(
  blockstore: Blockfetcher,
  cid: CID,
  options?: AbortOptions,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of blockstore.get(cid, storeOptions(options))) {
    chunks.push(chunk);
  }
  return chunks.length === 1 ? chunks[0]! : concat(chunks);
}

/**
 * Fetches a bucket from the provided blockstore and checks it against its
 * digest, context and, when given, its expected prefix and key range.
 *
 * @param blockstore
 * @param digest
 * @param context
 * @param expected
 * @param options - an abort signal, passed to the blockstore read
 */

export async function loadBucket(
  blockstore: Blockfetcher,
  digest: Uint8Array,
  context: Context,
  expected?: Expected,
  options?: AbortOptions,
): Promise<Bucket> {
  options?.signal?.throwIfAborted();

  let bytes: Uint8Array;
  try {
    // decodeBucket checks that the bytes match the digest
    bytes = await readBlock(blockstore, bucketDigestToCid(digest), options);
  } catch (e) {
    if (options?.signal?.aborted === true) {
      throw options.signal.reason;
    }
    if (
      e instanceof Error &&
      (e.name === "NotFoundError" || e.message === "Not Found")
    ) {
      throw new Error(
        `Bucket not found in blockstore: ${bucketDigestToCid(digest)}.`,
        { cause: e },
      );
    } else {
      throw new Error(
        `Unable to fetch bucket from blockstore: ${bucketDigestToCid(digest)}.`,
        { cause: e },
      );
    }
  }

  const bucket = decodeBucket({ bytes, digest }, context, expected);

  return bucket;
}

/**
 * A bucket with the last key of the bucket before it on its level
 * ("MIN_KEY" for a level's first bucket), which validating its children needs.
 */
export interface PlacedBucket {
  bucket: Bucket;
  rangeMin: ComparableKey;
}

/**
 * Loads the children of a bucket, validating each against its place in the
 * tree (average, level, key range and context).
 *
 * @param blockstore
 * @param placed - the parent bucket and its rangeMin
 * @param options - an abort signal, passed to every read
 * @returns
 */
export async function loadChildren(
  blockstore: Blockfetcher,
  { bucket, rangeMin }: PlacedBucket,
  options?: AbortOptions,
): Promise<PlacedBucket[]> {
  const { isTail, isHead } = bucket.getContext();
  const entries = bucket.entries;

  return Promise.all(
    entries.map(async (entry, i) => {
      const min = i === 0 ? rangeMin : entries[i - 1]!.key;
      const child = await loadBucket(
        blockstore,
        entry.val,
        {
          isTail: isTail && i === 0,
          isHead: isHead && i === entries.length - 1,
        },
        {
          prefix: { average: bucket.average, level: bucket.level - 1 },
          range: [min, entry.key],
        },
        options,
      );
      return { bucket: child, rangeMin: min };
    }),
  );
}

/**
 * Appends every item to `target`. Unlike `target.push(...items)`, this does
 * not pass each item as an argument, so it cannot overflow the call stack.
 */
export const pushAll = <T>(target: T[], items: Iterable<T>): void => {
  for (const item of items) target.push(item);
};

const HEX = Array.from({ length: 256 }, (_, b) =>
  b.toString(16).padStart(2, "0"),
);

/**
 * Lower-case hex of bytes, for keying buckets by digest.
 */
export const toHex = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += HEX[bytes[i]!]!;
  return s;
};
