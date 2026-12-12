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

export interface Bucket extends Prefix {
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

  getAddressed(): Addressed;
  getContext(): Context;
}

export interface Addressed {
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

export interface Context {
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
export interface Hashers {
  /**
   * Hashes bucket bytes into the multihash of the bucket's CID.
   */
  readonly bucket: Hasher;
  /**
   * Hashes `[level, ...key]` for the closing rule's boundary check. Must
   * yield at least 4 bytes. Defaults to `bucket`.
   */
  readonly boundary?: Hasher | undefined;
}

/**
 * A tree's hashers, with the boundary hasher resolved.
 */
export interface TreeHashers extends Hashers {
  readonly boundary: Hasher;
}

export interface ProllyTree {
  root: Bucket;
  readonly hashers: TreeHashers;
}

/**
 * A subset of the Blockstore interface for the cursor to fetch blocks.
 */
export type Blockfetcher = Pick<Blockstore, "get">;
