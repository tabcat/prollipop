import { Blockstore } from "interface-blockstore";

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
export type Val = Uint8Array;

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
   * The digest of the bucket.
   */
  readonly digest: Uint8Array;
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

export interface ProllyTree {
  root: Bucket;
}

/**
 * A subset of the Blockstore interface for the cursor to fetch blocks.
 */
export type Blockfetcher = Pick<Blockstore, "get">;
