/**
 * Diff of two prolly-trees, level by level from the top.
 *
 * For trees without digest collisions it reports exactly the entry
 * differences, and every bucket in one tree and not the other.
 *
 * Both trees are first descended to the lower root's level; every bucket
 * passed on the way is a bucket diff. Then, at each level, a bucket whose
 * digest also appears on the other side is skipped with its whole subtree;
 * the other buckets are bucket diffs, and their children are compared on the
 * level below. At level 0 the remaining entries are diffed directly.
 *
 * Digests are read from the parent entries, so a skipped bucket is loaded
 * only when it sits in a different place in the right tree than on the left,
 * to check the right tree (skipping itself only looks at digests).
 */

import { Diff, ExclusiveDiff } from "@tabcat/sorted-sets/difference";
import { compareKeys, sortBucketDiffs } from "./compare.js";
import {
  AbortOptions,
  Blockfetcher,
  Bucket,
  Context,
  Entry,
  ProllyTree,
} from "./interface.js";
import { entryDiff } from "./mutate.js";
import { PlacedBucket, loadBucket, pushAll, toHex } from "./utils.js";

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
  digest: Uint8Array;
  hex: string;
  place: PlacedBucket["rangeMin"];
  maxKey: Entry["key"] | "MAX_KEY";
  context: Context;
  average: number;
  level: number;
  bucket?: Bucket;
}

const rootRef = (root: Bucket): Ref => ({
  digest: root.getAddressed().digest,
  hex: toHex(root.getAddressed().digest),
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
  { isTail, isHead }: Context = bucket.getContext(),
): Ref[] => {
  const entries = bucket.entries;

  return entries.map((entry, i) => ({
    digest: entry.val,
    hex: toHex(entry.val),
    place: i === 0 ? rangeMin : entries[i - 1]!.key,
    maxKey: entry.key,
    context: {
      isTail: isTail && i === 0,
      isHead: isHead && i === entries.length - 1,
    },
    average: bucket.average,
    level: bucket.level - 1,
  }));
};

/**
 * Loads the bucket a ref points at, validating it against its place.
 */
const load = async (
  blockstore: Blockfetcher,
  ref: Ref,
  options?: AbortOptions,
): Promise<Bucket> =>
  ref.bucket ??
  loadBucket(
    blockstore,
    ref.digest,
    ref.context,
    {
      prefix: { average: ref.average, level: ref.level },
      range: [ref.place, ref.maxKey],
    },
    options,
  );

const samePlace = (a: Ref, b: Ref): boolean =>
  compareKeys(a.place, b.place) === 0 &&
  compareKeys(a.maxKey, b.maxKey) === 0 &&
  a.context.isTail === b.context.isTail &&
  a.context.isHead === b.context.isHead;

/**
 * Descends from the root to `level`, returning the refs on that level and
 * the buckets passed above it (all loaded, since they are all diffs).
 */
async function descend(
  blockstore: Blockfetcher,
  root: Bucket,
  level: number,
  options?: AbortOptions,
): Promise<[Ref[], Bucket[]]> {
  let frontier: Ref[] = [rootRef(root)];
  const passed: Bucket[] = [];

  while (frontier[0]!.level > level) {
    const next: Ref[] = [];
    for (const ref of frontier) {
      const bucket = await load(blockstore, ref, options);
      passed.push(bucket);
      pushAll(next, childRefs(bucket, ref.place));
    }
    frontier = next;
  }

  return [frontier, passed];
}

/**
 * Yields the differences between two trees: entry diffs (in key order) and
 * bucket diffs (buckets only in `left` as `[bucket, null]`, buckets only in
 * `right` as `[null, bucket]`).
 *
 * @param blockstore - holds the left tree's buckets
 * @param left
 * @param right
 * @param rightBlockstore - holds the right tree's buckets (defaults to `blockstore`)
 * @param options - an abort signal, also passed to every blockstore read
 */
export async function* diff(
  blockstore: Blockfetcher,
  left: ProllyTree,
  right: ProllyTree,
  rightBlockstore?: Blockfetcher,
  options?: AbortOptions,
): AsyncIterable<ProllyTreeDiff> {
  options?.signal?.throwIfAborted();
  rightBlockstore = rightBlockstore ?? blockstore;

  const level = Math.min(left.root.level, right.root.level);

  let [lefts, leftPassed] = await descend(
    blockstore,
    left.root,
    level,
    options,
  );
  let [rights, rightPassed] = await descend(
    rightBlockstore,
    right.root,
    level,
    options,
  );

  // concat, not a spread, so huge levels cannot overflow the stack
  let buckets: BucketDiff[] = leftPassed
    .map((b): BucketDiff => [b, null])
    .concat(rightPassed.map((b): BucketDiff => [null, b]));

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
    // the left blockstore holds the twin's bytes, and loading checks them
    // against the digest, so a moved bucket is read from there
    const movedLoaded = await Promise.all(
      moved.map(async ([r, twin]) => ({
        r,
        twin,
        bucket: await load(blockstore, r, options),
      })),
    );

    // only the buckets whose digest is not on the other side are loaded
    const [leftOnly, rightOnly] = await Promise.all([
      Promise.all(
        lefts
          .filter((r) => !rightDigests.has(r.hex))
          .map(async (r) => ({
            ref: r,
            bucket: await load(blockstore, r, options),
          })),
      ),
      Promise.all(
        rights
          .filter((r) => !leftDigests.has(r.hex))
          .map(async (r) => ({
            ref: r,
            bucket: await load(rightBlockstore, r, options),
          })),
      ),
    ]);

    pushAll(
      buckets,
      leftOnly.map(({ bucket }): BucketDiff => [bucket, null]),
    );
    pushAll(
      buckets,
      rightOnly.map(({ bucket }): BucketDiff => [null, bucket]),
    );

    if (l === 0) {
      const entries = entryDiff(
        leftOnly.flatMap(({ bucket }) => bucket.entries),
        rightOnly.flatMap(({ bucket }) => bucket.entries),
      );

      if (entries.length > 0 || buckets.length > 0) {
        yield { entries, buckets: sortBucketDiffs(buckets) };
      }
      return;
    }

    if (buckets.length > 0) {
      yield { entries: [], buckets: sortBucketDiffs(buckets) };
      buckets = [];
    }

    moved = movedLoaded.flatMap(({ r, twin, bucket }) => {
      const lefts = childRefs(bucket, twin.place, twin.context);
      return childRefs(bucket, r.place, r.context)
        .map((c, i): [Ref, Ref] => [c, lefts[i]!])
        .filter(([c, t]) => !samePlace(c, t));
    });
    lefts = leftOnly.flatMap(({ ref, bucket }) => childRefs(bucket, ref.place));
    rights = rightOnly.flatMap(({ ref, bucket }) =>
      childRefs(bucket, ref.place),
    );
  }
}
