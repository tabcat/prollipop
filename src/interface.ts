import { Blockstore } from "interface-blockstore";
import type { CID } from "multiformats/cid";

export type Await<T> = Promise<T> | T;

/**
 * Options for operations that can be cancelled.
 */
export interface AbortOptions {
  /**
   * When aborted, the operation rejects with the signal's reason at its next
   * check (before each blockstore call and between steps); an await on the
   * caller's input or on a blockstore that ignores the signal finishes
   * first. It is also passed to every blockstore call.
   */
  signal?: AbortSignal | undefined;
}

export type AwaitIterable<T> = Iterable<T> | AsyncIterable<T>;

export type Key = Uint8Array;
/**
 * A value: a CID link. Inline data goes in an identity CID. Non-leaf entries
 * hold the CID of the child bucket.
 */
export type Val = CID;

export interface Entry {
  readonly key: Key;
  readonly val: Val;
}

export type KeyLike = Entry | Key;

export type ComparableKey = "MIN_KEY" | Key | "MAX_KEY";

export interface KeyRange {
  0: ComparableKey;
  1: ComparableKey;
}

export interface Prefix {
  /**
   * Must be the same for all buckets of the same tree.
   */
  readonly average: number;

  /**
   * Changes based on the level of the bucket in the tree.
   * Leaves are always level 0.
   */
  readonly level: number;
}

/**
 * A bucket as read from a {@link BucketStore}: decoded and checked as far as
 * its bytes alone allow, without its place in a tree. The same bucket can sit
 * in different places in different trees, so it can be cached by CID.
 */
export interface DecodedBucket extends Prefix {
  /**
   * The bucket format version. Always 1.
   */
  readonly v: number;

  /**
   * The multihash code of the tree's boundary hasher.
   */
  readonly mh: number;

  /**
   * Array of Entry that is sorted and non-duplicate by key.
   */
  readonly entries: Entry[];

  /**
   * Whether the last entry closes the bucket under the closing rule. Every
   * bucket but the last on its level must be closed. An empty bucket is not
   * closed.
   */
  readonly isClosed: boolean;

  getBlock(): BucketBlock;
}

/**
 * A bucket in its place in a tree.
 */
export interface Bucket extends DecodedBucket {
  getContext(): BucketContext;
}

/**
 * A bucket as a block: its CID and its bytes.
 */
export interface BucketBlock {
  /**
   * The serialized bucket.
   */
  readonly bytes: Uint8Array;
  /**
   * The CID of the bucket: CIDv1, dag-cbor, hashed with the tree's address
   * hasher.
   */
  readonly cid: CID;
}

export interface BucketContext {
  /**
   * Whether the bucket is the first bucket on its level.
   */
  readonly isTail: boolean;
  /**
   * Whether the bucket is the last bucket on its level.
   */
  readonly isHead: boolean;
}

/**
 * A synchronous hash function, named by its multihash code. It is the part
 * of multiformats' `SyncMultihashHasher` the tree uses, so a synchronous
 * multiformats hasher can be passed as it is.
 */
export interface Hasher {
  /**
   * The multihash code of the hash function.
   */
  readonly code: number;
  /**
   * Hashes `input` into its raw digest.
   */
  encode(input: Uint8Array): Uint8Array;
}

/**
 * The hash functions a tree is created with. Every bucket of a tree uses the
 * same ones.
 */
export interface TreeHasherOptions {
  /**
   * Hashes bucket bytes into the multihash of the bucket's CID: the hasher
   * of the tree's addresses.
   */
  readonly address: Hasher;
  /**
   * Hashes `[level, ...key]` for the closing rule's boundary check. Must
   * yield at least 4 bytes. Defaults to `address`.
   */
  readonly boundary?: Hasher | undefined;
}

/**
 * The multihash codes of a tree's hashers: what checking a bucket's place
 * needs. A tree's {@link TreeHashers} are its codes too.
 */
export interface TreeCodes {
  readonly address: Pick<Hasher, "code">;
  readonly boundary: Pick<Hasher, "code">;
}

/**
 * A tree's hashers, with the boundary hasher resolved.
 */
export interface TreeHashers extends TreeHasherOptions {
  readonly boundary: Hasher;
}

export interface ProllyTree {
  root: Bucket;
}

/**
 * The part of a blockstore that reads blocks.
 */
export type Blockfetcher = Pick<Blockstore, "get">;

/**
 * Reads and writes buckets. `createBucketStore` makes one from a
 * blockstore; wrap it to add a cache of decoded buckets. Functions that only
 * read take `Pick<BucketStore, "get">`; `mutate` and `merge`, which build
 * buckets, also need `hashers`.
 *
 * A bucket store is trusted, as blockstores are: `get` must return the
 * bucket `cid` addresses, decoded and checked as the default store does
 * (dag-cbor CIDv1, canonical bytes, bucket shape, sorted keys, child links,
 * no key but the last closing the bucket, and a correct `isClosed`).
 * prollipop checks the bucket's place in the tree on every load. Buckets given to `put` were built by
 * prollipop, so a cache can keep them as they are.
 */
export interface BucketStore {
  /**
   * The hashers the store decodes with, matched by multihash code. A tree can
   * be read through the store only if both of its hashers (its address hash
   * and its boundary hash) are here. `mutate` builds buckets with them.
   */
  readonly hashers: readonly Hasher[];

  /**
   * Reads and decodes the bucket `cid` addresses.
   *
   * @param cid
   * @param options - an abort signal
   */
  get(cid: CID, options?: AbortOptions): Promise<DecodedBucket>;

  /**
   * Whether the store holds the bucket `cid` addresses.
   */
  has(cid: CID, options?: AbortOptions): Promise<boolean>;

  /**
   * Stores a bucket.
   */
  put(bucket: DecodedBucket, options?: AbortOptions): Promise<void>;
}
