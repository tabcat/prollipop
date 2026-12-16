import { pairwiseTraversal } from "@tabcat/sorted-sets/util";
import { CID } from "multiformats/cid";
import { ensureSortedKeysIterable, findUpperBound } from "./common.js";
import { compareBytes, compareKeys } from "./compare.js";
import { DEFAULT_AVERAGE } from "./constants.js";
import {
  createCursor,
  getCurrentBucket,
  getCurrentEntry,
  nextBucket,
  skipToKey,
} from "./cursor/index.js";
import { DiffOptions, ProllyTreeDiff, diff, sameSettings } from "./diff.js";
import {
  resolveHasher,
  validateBoundaryHasher,
  validateHasher,
} from "./hashers.js";
import { DefaultProllyTree } from "./impls.js";
import {
  AbortOptions,
  AwaitIterable,
  Bucket,
  BucketStore,
  Entry,
  Hasher,
  HasherOptions,
  KeyLike,
  KeyRange,
  ProllyTree,
  TreeHashers,
} from "./interface.js";
import { mutate } from "./mutate.js";
import { createBucketStore } from "./store.js";
import {
  createEmptyBucket,
  getBucketBoundary,
  loadRootBucket,
  storeOptions,
  toKey,
} from "./utils.js";

export { DEFAULT_CONCURRENCY } from "./diff.js";
export type {
  BucketDiff,
  DiffOptions,
  EntryDiff,
  ProllyTreeDiff,
} from "./diff.js";
export type {
  BucketStore,
  DecodedBucket,
  Hasher,
  HasherOptions,
  HasherResolver,
  TreeHashers,
} from "./interface.js";
export type { Update } from "./mutate.js";
export { createBucketStore, diff, mutate };

/**
 * Options for {@link createEmptyTree}.
 */
export interface CreateTreeOptions {
  /**
   * The target average number of entries per bucket.
   */
  average?: number | undefined;
  /**
   * The tree's hashers: `bucket` hashes bucket bytes into their CIDs, and
   * `boundary` (by default the same hasher) hashes keys for the closing rule.
   */
  hashers: HasherOptions;
}

/**
 * Creates an empty prolly-tree. prollipop ships no hash implementation, so
 * the tree's hashers are always given, for example sha2-256 from
 * `@noble/hashes`:
 *
 * ```
 * import { sha256 } from "@noble/hashes/sha2.js";
 *
 * const hasher = { code: 0x12, encode: sha256 };
 * const tree = createEmptyTree({ hashers: { bucket: hasher } });
 * ```
 *
 * @param options - the tree's hashers and average
 * @returns
 */
export function createEmptyTree(options: CreateTreeOptions): ProllyTree {
  const given = options?.hashers as Partial<HasherOptions> | undefined;
  const bucket = given?.bucket;
  if (bucket == null) {
    throw new TypeError("hashers.bucket is required.");
  }
  const boundary = given?.boundary ?? bucket;
  validateHasher(bucket);
  validateBoundaryHasher(boundary);
  const hashers: TreeHashers = { bucket, boundary };
  return new DefaultProllyTree(
    createEmptyBucket(options.average ?? DEFAULT_AVERAGE, hashers),
    hashers,
  );
}

/**
 * Options for {@link loadTree}.
 */
export interface LoadTreeOptions extends AbortOptions {
  /**
   * Hashers for the multihash codes the tree uses: its bucket hash (the
   * root CID's) and its boundary hash (the root bucket's `mh`).
   */
  hashers: Hasher[];
}

/**
 * Loads a prolly-tree from a bucket store.
 *
 * Bucket stores are trusted to return checked buckets (see
 * {@link BucketStore}); the default ones, from {@link createBucketStore},
 * trust their blockstore's blocks to have been verified before they were
 * written. Every loaded bucket is checked against its place in the tree.
 *
 * @param store
 * @param root - the cid of the root bucket of the prolly-tree
 * @param options - the hashers the tree needs, and an abort signal
 * @returns
 */
export async function loadTree(
  store: Pick<BucketStore, "get">,
  root: CID,
  options: LoadTreeOptions,
): Promise<ProllyTree> {
  const hashers = options?.hashers;
  if (!Array.isArray(hashers)) {
    throw new TypeError("options.hashers is required.");
  }
  const resolve = (code: number) => resolveHasher(code, hashers);
  const [bucket, treeHashers] = await loadRootBucket(
    store,
    root,
    resolve(root.multihash.code),
    resolve,
    options,
  );
  return new DefaultProllyTree(bucket, treeHashers);
}

/**
 * Clones a prolly-tree.
 * The `mutate` function will mutate the given prolly-tree, assuming no errors are thrown.
 * This function can be used to keep old versions of a tree after it has been mutated.
 *
 * @param tree
 * @returns
 */
export function cloneTree(tree: ProllyTree): ProllyTree {
  // only care about tree.root property mutations, Buckets and Entries of a tree should never be mutated
  return new DefaultProllyTree(tree.root, tree.hashers);
}

/**
 * Search the tree for entries.
 *
 * @param store - holds the tree's buckets
 * @param tree - ProllyTree to search
 * @param keys - Keys used to search for associated value
 *
 * @returns Associated Entry if found, otherwise returns a key.
 */
export async function* search(
  store: Pick<BucketStore, "get">,
  tree: ProllyTree,
  keys: AwaitIterable<KeyLike[]>,
  options?: AbortOptions,
): AsyncIterable<KeyLike[]> {
  const cursor = createCursor(store, tree, options);
  let results: KeyLike[] = [];

  for await (let k of ensureSortedKeysIterable(keys)) {
    options?.signal?.throwIfAborted();
    if (cursor.isDone) {
      yield k.map(toKey);
      continue;
    }

    // do this without copying in the future
    k = k.slice();

    while (k.length > 0) {
      await skipToKey(cursor, toKey(k[0]!), 0);

      const currentBucket = getCurrentBucket(cursor);
      const keySplice = k.splice(
        0,
        currentBucket.getContext().isHead
          ? k.length
          : findUpperBound(k, getBucketBoundary(currentBucket)!, (a, b) =>
              compareBytes(toKey(a), b.key),
            ),
      );

      for (const [keyRecord, entry] of pairwiseTraversal(
        keySplice,
        currentBucket.entries,
        (a, b) => compareBytes(toKey(a), b.key),
      )) {
        if (keyRecord == null) {
          continue;
        } else {
          if (entry == null) {
            results.push(toKey(keyRecord));
          } else {
            results.push(entry);
          }
        }
      }

      if (results.length > 0) {
        yield results;
        results = [];
      }
    }
  }
}

/**
 * Read a range of entries from the tree.
 *
 * @param store
 * @param tree
 * @param range - start (inclusive) and end (exclusive) of key range to read.
 */
export async function* range(
  store: Pick<BucketStore, "get">,
  tree: ProllyTree,
  range: KeyRange,
  options?: AbortOptions,
): AsyncIterable<Entry[]> {
  options?.signal?.throwIfAborted();
  const cursor = createCursor(store, tree, options);
  await skipToKey(cursor, range[0], 0);

  let bucket: Bucket;
  while (
    !cursor.isDone &&
    (bucket = getCurrentBucket(cursor)) &&
    compareKeys(toKey(bucket.entries[0]!), range[1]) < 0
  ) {
    const entries: Entry[] = [];

    let entry: Entry;
    while (
      bucket.entries.length > cursor.currentIndex &&
      (entry = getCurrentEntry(cursor)) &&
      compareKeys(toKey(entry), range[1]) < 0
    ) {
      entries.push(entry);
      cursor.currentIndex++;
    }

    if (entries.length) yield entries;
    await nextBucket(cursor);
  }
}

/**
 * Merge a source prolly-tree into target.
 * If a key does not exist in target then it is added from source into target.
 * If both trees have an entry at the same key and a `choose` function was provided,
 * then the entry from the source tree may also be added to target.
 * The target's diffs are yielded as {@link mutate} yields them; see it for
 * when buckets may be deleted.
 *
 * Both stores are trusted, as for {@link loadTree}.
 *
 * @param store - holds the target's buckets
 * @param target - Prolly-tree to merge source into
 * @param source - Prolly-tree to merge into target
 * @param remoteStore - holds the source's buckets (defaults to `store`)
 * @param choose - Chooses between two entries. Must return one of the provided entry instances.
 * @param options - an abort signal, and the most loads in flight while diffing
 */
export async function* merge(
  store: Pick<BucketStore, "get">,
  target: ProllyTree,
  source: ProllyTree,
  remoteStore?: Pick<BucketStore, "get">,
  choose?: (a: Entry, b: Entry) => Entry,
  options?: DiffOptions,
): AsyncIterable<ProllyTreeDiff> {
  if (!sameSettings(target, source)) {
    throw new Error("Provided trees are not compatible.");
  }

  remoteStore = remoteStore ?? store;

  async function* getDifferentEntries() {
    for await (const { entries } of diff(
      store,
      target,
      source,
      remoteStore,
      options,
    )) {
      const add: Entry[] = [];
      for (const [t, s] of entries) {
        if (t == null) {
          add.push(s);
        }

        if (t != null && s != null) {
          typeof choose === "function" && choose(t, s) === s && add.push(s);
        }
      }

      if (add.length > 0) {
        yield add;
      }
    }
  }

  yield* mutate(store, target, getDifferentEntries(), options);
}

/**
 * Syncs the target with the source.
 * Any changes in target but not in source will be removed.
 * Any changes in source but not in target will be added.
 * Under the hood it uses the `diff` function to fetch all the remote buckets.
 *
 * Both stores are trusted, as for {@link loadTree}.
 *
 * @param store - holds the target's buckets; the source's new buckets are
 * written to it
 * @param target
 * @param source
 * @param remoteStore - holds the source's buckets (defaults to `store`)
 * @param options - an abort signal, and the most loads in flight while
 * diffing (each yield also writes at most that many buckets)
 * @returns
 */
export async function* sync(
  store: BucketStore,
  target: ProllyTree,
  source: ProllyTree,
  remoteStore?: Pick<BucketStore, "get">,
  options?: DiffOptions,
): AsyncIterable<CID[]> {
  remoteStore = remoteStore ?? store;

  for await (const { buckets } of diff(
    store,
    target,
    source,
    remoteStore,
    options,
  )) {
    const added = buckets.flatMap(([_, s]) => (s != null ? [s] : []));
    // check what is missing before writing anything, so a failed check
    // leaves no write running unobserved
    const missing: Bucket[] = [];
    for (const s of added) {
      if (!(await store.has(s.getAddressed().cid, storeOptions(options)))) {
        missing.push(s);
      }
    }

    if (missing.length > 0) {
      await Promise.all(
        missing.map((s) => store.put(s, storeOptions(options))),
      );
      yield missing.map((s) => s.getAddressed().cid);
    }
  }

  target.root = source.root;
}
