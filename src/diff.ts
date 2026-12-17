/**
 * Diff of two prolly-trees, level by level from the top.
 *
 * For trees without digest collisions it reports exactly the entry
 * differences, and every bucket in one tree and not the other.
 *
 * Both trees are first descended to the lower root's level; every bucket
 * passed on the way is a bucket diff. Then, at each level, a bucket whose
 * CID also appears on the other side is skipped with its whole subtree;
 * the other buckets are bucket diffs, and their children are compared on the
 * level below. At level 0 the remaining entries are diffed directly.
 *
 * Child CIDs are read from the parent entries, so a skipped bucket is loaded
 * only when it sits in a different place in the right tree than on the left,
 * to check the right tree (skipping itself only compares CIDs).
 *
 * Each level is read in key order with a bounded number of loads in flight,
 * and its diffs are yielded as they are found. This changes when diffs are
 * computed, not what they are: concatenated, they are the same diffs.
 */

import { logger } from "@libp2p/logger";
import { Diff, ExclusiveDiff } from "@tabcat/sorted-sets/difference";
import type { CID } from "multiformats/cid";
import { compareBytes, compareKeys, sortBucketDiffs } from "./compare.js";
import {
  AbortOptions,
  Bucket,
  BucketContext,
  BucketStore,
  Entry,
  ProllyTree,
  TreeCodes,
} from "./interface.js";
import { entryDiff } from "./mutate.js";
import {
  PlacedBucket,
  loadBucket,
  pushAll,
  toHex,
  treeCodesOf,
} from "./utils.js";

const log = logger("prollipop:diff");

export type EntryDiff = Diff<Entry>;
export type BucketDiff = ExclusiveDiff<Bucket>;

export interface ProllyTreeDiff {
  entries: EntryDiff[];
  buckets: BucketDiff[];
}

/**
 * Create an empty prolly-tree diff
 *
 * @returns
 */
export const createProllyTreeDiff = (): ProllyTreeDiff => ({
  entries: [],
  buckets: [],
});

/**
 * A bucket known by the entry pointing at it: its digest and its place in
 * the tree. Comparing digests needs no load, so only buckets that differ, and
 * shared buckets that moved, are loaded.
 */
interface Ref {
  cid: CID;
  hex: string;
  place: PlacedBucket["rangeMin"];
  maxKey: Entry["key"] | "MAX_KEY";
  context: BucketContext;
  average: number;
  level: number;
  bucket?: Bucket;
}

const rootRef = (root: Bucket): Ref => ({
  cid: root.getBlock().cid,
  hex: toHex(root.getBlock().cid.bytes),
  place: "MIN_KEY",
  maxKey: "MAX_KEY",
  context: { isTail: true, isHead: true },
  average: root.average,
  level: root.level,
  bucket: root,
});

/**
 * The buckets a loaded bucket points at, with the bucket at `rangeMin` and in
 * `context` (by default the context it was loaded with).
 */
const childRefs = (
  bucket: Bucket,
  rangeMin: Ref["place"],
  { isTail, isHead }: BucketContext = bucket.getContext(),
): Ref[] => {
  const entries = bucket.entries;

  return entries.map((entry, i) => {
    const cid = entry.val;
    return {
      cid,
      hex: toHex(cid.bytes),
      place: i === 0 ? rangeMin : entries[i - 1]!.key,
      maxKey: entry.key,
      context: {
        isTail: isTail && i === 0,
        isHead: isHead && i === entries.length - 1,
      },
      average: bucket.average,
      level: bucket.level - 1,
    };
  });
};

/**
 * Loads the bucket a ref points at, validating it against its place.
 */
const load = async (
  store: Pick<BucketStore, "get">,
  ref: Ref,
  hashers: TreeCodes,
  options?: AbortOptions,
): Promise<Bucket> =>
  ref.bucket ??
  loadBucket(
    store,
    ref.cid,
    ref.context,
    hashers,
    {
      prefix: { average: ref.average, level: ref.level },
      range: [ref.place, ref.maxKey],
    },
    options,
  );

/**
 * Whether two trees share average and hashers, so they can be compared.
 */
export const sameSettings = (a: ProllyTree, b: ProllyTree): boolean =>
  a.root.average === b.root.average &&
  a.root.getBlock().cid.multihash.code ===
    b.root.getBlock().cid.multihash.code &&
  a.root.mh === b.root.mh;

const samePlace = (a: Ref, b: Ref): boolean =>
  compareKeys(a.place, b.place) === 0 &&
  compareKeys(a.maxKey, b.maxKey) === 0 &&
  a.context.isTail === b.context.isTail &&
  a.context.isHead === b.context.isHead;

/**
 * Loads `items` in order, with at most `concurrency` loads in flight.
 */
async function* loadInOrder<T>(
  items: T[],
  loadItem: (item: T) => Promise<Bucket>,
  concurrency: number,
): AsyncGenerator<[T, Bucket]> {
  const inFlight: Promise<Bucket>[] = [];
  let started = 0;
  const start = (): void => {
    const loading = loadItem(items[started++]!);
    // awaited below; this only keeps a load that fails after the consumer
    // has stopped from being an unhandled rejection
    loading.catch(() => {});
    inFlight.push(loading);
  };

  while (started < items.length && inFlight.length < concurrency) start();
  for (const item of items) {
    const bucket = await inFlight.shift()!;
    if (started < items.length) start();
    yield [item, bucket];
  }
}

/**
 * Descends from the root to `level`, returning the refs on that level and
 * the buckets passed above it (all loaded, since they are all diffs).
 */
async function descend(
  store: Pick<BucketStore, "get">,
  root: Bucket,
  level: number,
  concurrency: number,
  hashers: TreeCodes,
  options?: AbortOptions,
): Promise<[Ref[], Bucket[]]> {
  let frontier: Ref[] = [rootRef(root)];
  const passed: Bucket[] = [];

  while (frontier[0]!.level > level) {
    options?.signal?.throwIfAborted();
    const next: Ref[] = [];
    for await (const [ref, bucket] of loadInOrder(
      frontier,
      (ref) => load(store, ref, hashers, options),
      concurrency,
    )) {
      passed.push(bucket);
      pushAll(next, childRefs(bucket, ref.place));
    }
    frontier = next;
  }

  return [frontier, passed];
}

/**
 * Options for {@link diff}, and for `merge` and `sync`, which diff.
 */
export interface DiffOptions extends AbortOptions {
  /**
   * The most bucket loads in flight at once, and the most buckets per
   * yielded diff. A positive integer; defaults to {@link DEFAULT_CONCURRENCY}.
   */
  concurrency?: number | undefined;
}

export const DEFAULT_CONCURRENCY = 32;

/** A left-only or right-only bucket on a level, by the entry pointing at it. */
interface SideRef {
  ref: Ref;
  left: boolean;
}

/**
 * Yields the differences between two trees: entry diffs (in key order) and
 * bucket diffs (buckets only in `left` as `[bucket, null]`, buckets only in
 * `right` as `[null, bucket]`).
 *
 * Diffs are streamed: each yield has at most `concurrency` bucket diffs,
 * levels top down, and level 0's entry diffs are yielded once no unread
 * bucket can change them. Concatenated, the entry diffs are in key order;
 * bucket diffs are sorted within each yield.
 *
 * Bucket stores are trusted to return checked buckets (see
 * `BucketStore`); the default ones, from `createBucketStore`,
 * trust their blockstore's blocks to have been verified before they were
 * written. Every loaded bucket is checked against its place in the tree.
 *
 * @param store - holds the left tree's buckets
 * @param left
 * @param right
 * @param rightStore - holds the right tree's buckets (defaults to `store`)
 * @param options - an abort signal, also passed to every bucket read, and
 * the most loads in flight
 */
export async function* diff(
  store: Pick<BucketStore, "get">,
  left: ProllyTree,
  right: ProllyTree,
  rightStore?: Pick<BucketStore, "get">,
  options?: DiffOptions,
): AsyncIterable<ProllyTreeDiff> {
  options?.signal?.throwIfAborted();
  const concurrency = options?.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer.");
  }
  if (!sameSettings(left, right)) {
    throw new Error("Provided trees are not compatible.");
  }
  const rightSource = rightStore ?? store;
  const hashers: TreeCodes = treeCodesOf(left.root);
  log(
    "diffing %c and %c (concurrency %d)",
    left.root.getBlock().cid,
    right.root.getBlock().cid,
    concurrency,
  );

  const level = Math.min(left.root.level, right.root.level);

  let [lefts, leftPassed] = await descend(
    store,
    left.root,
    level,
    concurrency,
    hashers,
    options,
  );
  let [rights, rightPassed] = await descend(
    rightSource,
    right.root,
    level,
    concurrency,
    hashers,
    options,
  );

  // concat, not a spread, so huge levels cannot overflow the stack
  const passed: BucketDiff[] = leftPassed
    .map((b): BucketDiff => [b, null])
    .concat(rightPassed.map((b): BucketDiff => [null, b]));
  sortBucketDiffs(passed);
  for (let i = 0; i < passed.length; i += concurrency) {
    yield { entries: [], buckets: passed.slice(i, i + concurrency) };
  }

  // Shared buckets that sit in a different place in the right tree, each
  // paired with its left twin. A bucket is valid only for its place, so each
  // is loaded and checked against its right place, and so are its children
  // whose place differs from the twin's (the first child's lower bound and
  // the last child's head context come from the parent's place). Children
  // in the same place as on the left are as valid as they are there.
  let moved: [right: Ref, left: Ref][] = [];

  for (let l = level; ; l--) {
    options?.signal?.throwIfAborted();
    const leftDigests = new Set(lefts.map((r) => r.hex));
    const rightDigests = new Set(rights.map((r) => r.hex));

    // a right bucket whose digest is on the left is shared, but it may sit
    // in a different place in the right tree, so a malformed right tree
    // could otherwise pass by reusing left buckets
    const leftByDigest = new Map(lefts.map((r) => [r.hex, r]));
    for (const r of rights) {
      const twin = leftByDigest.get(r.hex);
      if (twin != null && !samePlace(twin, r)) moved.push([r, twin]);
    }
    // the left store holds the twin's bytes, and loading checks them
    // against the digest, so a moved bucket is read from there
    const nextMoved: [Ref, Ref][] = [];
    for await (const [[r, twin], bucket] of loadInOrder(
      moved,
      ([r]) => load(store, r, hashers, options),
      concurrency,
    )) {
      const twins = childRefs(bucket, twin.place, twin.context);
      childRefs(bucket, r.place, r.context).forEach((c, i) => {
        if (!samePlace(c, twins[i]!)) nextMoved.push([c, twins[i]!]);
      });
    }
    moved = nextMoved;

    // Only the buckets whose digest is not on the other side are loaded, in
    // order of their lower bounds. Each side's buckets have disjoint,
    // increasing ranges, so this reads each side in key order, and a bucket
    // whose range spans many of the other side's (an empty root) is read
    // first instead of holding back every entry diff below its last key.
    const leftOnly = lefts.filter((r) => !rightDigests.has(r.hex));
    const rightOnly = rights.filter((r) => !leftDigests.has(r.hex));
    log.trace(
      "level %d: %d left-only and %d right-only buckets, %d moved",
      l,
      leftOnly.length,
      rightOnly.length,
      nextMoved.length,
    );
    const sides: SideRef[] = leftOnly
      .map((ref) => ({ ref, left: true }))
      .concat(rightOnly.map((ref) => ({ ref, left: false })))
      .sort(
        (a, b) =>
          compareKeys(a.ref.place, b.ref.place) ||
          compareBytes(a.ref.cid.bytes, b.ref.cid.bytes),
      );

    const nextLefts: Ref[] = [];
    const nextRights: Ref[] = [];
    // level 0: entries read but not yet diffed, and how many buckets of
    // each side have been read
    const pendingLeft: Entry[] = [];
    const pendingRight: Entry[] = [];
    let leftRead = 0;
    let rightRead = 0;
    let buckets: BucketDiff[] = [];

    /**
     * Takes the diffs ready to yield. An unread bucket's entries are all
     * above its place, so pending entries up to the lower of the two sides'
     * next places can no longer be matched by a later entry.
     */
    const take = (): ProllyTreeDiff | null => {
      let entries: EntryDiff[] = [];
      if (l === 0) {
        const nextLeft = leftOnly[leftRead]?.place ?? "MAX_KEY";
        const nextRight = rightOnly[rightRead]?.place ?? "MAX_KEY";
        const upTo =
          compareKeys(nextLeft, nextRight) <= 0 ? nextLeft : nextRight;
        const ready = (pending: Entry[]): Entry[] => {
          let n = 0;
          while (
            n < pending.length &&
            compareKeys(pending[n]!.key, upTo) <= 0
          ) {
            n++;
          }
          return pending.splice(0, n);
        };
        entries = entryDiff(ready(pendingLeft), ready(pendingRight));
      }

      if (entries.length === 0 && buckets.length === 0) return null;
      const out = { entries, buckets: sortBucketDiffs(buckets) };
      buckets = [];
      return out;
    };

    let read = 0;
    for await (const [{ ref, left }, bucket] of loadInOrder(
      sides,
      ({ ref, left }) =>
        load(left ? store : rightSource, ref, hashers, options),
      concurrency,
    )) {
      buckets.push(left ? [bucket, null] : [null, bucket]);
      if (left) leftRead++;
      else rightRead++;

      if (l === 0) {
        pushAll(left ? pendingLeft : pendingRight, bucket.entries);
      } else {
        pushAll(left ? nextLefts : nextRights, childRefs(bucket, ref.place));
      }

      if (++read % concurrency === 0) {
        options?.signal?.throwIfAborted();
        const out = take();
        if (out != null) yield out;
      }
    }

    const out = take();
    if (out != null) yield out;

    if (l === 0) {
      log(
        "diffed %c and %c",
        left.root.getBlock().cid,
        right.root.getBlock().cid,
      );
      return;
    }

    lefts = nextLefts;
    rights = nextRights;
  }
}
