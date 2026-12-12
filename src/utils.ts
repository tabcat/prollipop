import { decode } from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { concat } from "uint8arrays";
import { decodeBucket, encodeBucket, Expected } from "./codec.js";
import { compareKeys } from "./compare.js";
import { BUCKET_VERSION } from "./constants.js";
import { validateBoundaryHasher } from "./hashers.js";
import { DefaultBucket, DefaultEntry } from "./impls.js";
import {
  AbortOptions,
  Blockfetcher,
  Bucket,
  ComparableKey,
  Context,
  Entry,
  Hasher,
  KeyLike,
  KeyRange,
  Prefix,
  TreeHashers,
} from "./interface.js";

export type { Expected } from "./codec.js";

export const getBucketBoundary = (bucket: Bucket): Entry | null =>
  bucket.entries.length > 0 ? bucket.entries[bucket.entries.length - 1]! : null;

export const getBucketEntry = (bucket: Bucket): Entry | null => {
  const boundary = getBucketBoundary(bucket);

  if (boundary == null) {
    return null;
  }

  return new DefaultEntry(boundary.key, bucket.getAddressed().cid);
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
  hashers: TreeHashers,
  expected?: Expected,
): Bucket => {
  const addressed = encodeBucket(
    average,
    level,
    entries,
    context,
    hashers,
    expected,
  );
  return new DefaultBucket(
    average,
    level,
    entries,
    addressed,
    context,
    hashers.boundary.code,
  );
};

export const createEmptyBucket = (
  average: number,
  hashers: TreeHashers,
): Bucket => {
  const entries: Entry[] = [];
  const context: Context = { isTail: true, isHead: true };
  return createBucket(average, 0, entries, context, hashers);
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
 * CID, context and, when given, its expected prefix and key range.
 *
 * @param blockstore
 * @param cid
 * @param context
 * @param hashers - the tree's hashers
 * @param expected
 * @param options - an abort signal, passed to the blockstore read
 */
export async function loadBucket(
  blockstore: Blockfetcher,
  cid: CID,
  context: Context,
  hashers: TreeHashers,
  expected?: Expected,
  options?: AbortOptions,
): Promise<Bucket> {
  // decodeBucket checks that the bytes match the CID
  const bytes = await fetchBucket(blockstore, cid, options);
  return decodeBucket({ bytes, cid }, context, hashers, expected);
}

/**
 * Fetches and checks a tree's root bucket, taking the boundary hasher from
 * the bucket's `mh` field (resolved with `resolve`).
 *
 * @param blockstore
 * @param cid - the root bucket's CID
 * @param bucketHasher - the hasher of the CID's multihash
 * @param resolve - the hasher for a multihash code
 * @param options - an abort signal, passed to the blockstore read
 */
export async function loadRootBucket(
  blockstore: Blockfetcher,
  cid: CID,
  bucketHasher: Hasher,
  resolve: (code: number) => Hasher,
  options?: AbortOptions,
): Promise<[Bucket, TreeHashers]> {
  const bytes = await fetchBucket(blockstore, cid, options);
  let fields: { v?: unknown; mh?: unknown } | null = null;
  try {
    fields = decode(bytes) as { v?: unknown; mh?: unknown } | null;
  } catch {
    // decodeBucket names the bucket when its bytes are not DAG-CBOR
  }
  let boundaryHasher = bucketHasher;
  const { v, mh } = fields ?? {};
  // otherwise decodeBucket rejects the bucket with its own error (an
  // unsupported version, or an invalid bucket)
  if (v === BUCKET_VERSION && typeof mh === "number" && Number.isInteger(mh)) {
    try {
      boundaryHasher = resolve(mh);
    } catch (e) {
      throw new Error(
        `${(e as Error).message} (the boundary hash of root bucket ${cid}).`,
        { cause: e },
      );
    }
    validateBoundaryHasher(boundaryHasher);
  }
  const hashers: TreeHashers = {
    bucket: bucketHasher,
    boundary: boundaryHasher,
  };
  const bucket = decodeBucket(
    { bytes, cid },
    { isTail: true, isHead: true },
    hashers,
  );
  return [bucket, hashers];
}

/**
 * Reads a bucket's bytes, naming the bucket when the read fails.
 */
async function fetchBucket(
  blockstore: Blockfetcher,
  cid: CID,
  options?: AbortOptions,
): Promise<Uint8Array> {
  options?.signal?.throwIfAborted();

  try {
    return await readBlock(blockstore, cid, options);
  } catch (e) {
    if (options?.signal?.aborted === true) {
      throw options.signal.reason;
    }
    if (
      e instanceof Error &&
      (e.name === "NotFoundError" || e.message === "Not Found")
    ) {
      throw new Error(`Bucket not found in blockstore: ${cid}.`, { cause: e });
    } else {
      throw new Error(`Unable to fetch bucket from blockstore: ${cid}.`, {
        cause: e,
      });
    }
  }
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
 * @param hashers - the tree's hashers
 * @param options - an abort signal, passed to every read
 * @returns
 */
export async function loadChildren(
  blockstore: Blockfetcher,
  { bucket, rangeMin }: PlacedBucket,
  hashers: TreeHashers,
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
        hashers,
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
 * Lower-case hex of bytes, for keying buckets by CID.
 */
export const toHex = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += HEX[bytes[i]!]!;
  return s;
};
