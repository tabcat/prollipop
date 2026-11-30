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
 */

import { Diff, ExclusiveDiff } from "@tabcat/sorted-sets/difference";
import { compareBuckets } from "./compare.js";
import {
  Blockfetcher,
  Bucket,
  ComparableKey,
  Entry,
  ProllyTree,
} from "./interface.js";
import { entryDiff } from "./mutate.js";
import { loadBucket } from "./utils.js";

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
 * A bucket with the last key of the bucket before it, which is what loading
 * its children with validation needs.
 */
interface Node {
  bucket: Bucket;
  rangeMin: ComparableKey;
}

const hex = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
};

/**
 * Loads the children of a node, validating each against its place.
 */
async function childrenOf(
  blockstore: Blockfetcher,
  { bucket, rangeMin }: Node,
): Promise<Node[]> {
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
      );
      return { bucket: child, rangeMin: min };
    }),
  );
}

/**
 * Descends from the root to `level`, returning the nodes on that level and
 * the buckets passed above it.
 */
async function descend(
  blockstore: Blockfetcher,
  root: Bucket,
  level: number,
): Promise<[Node[], Bucket[]]> {
  let frontier: Node[] = [{ bucket: root, rangeMin: "MIN_KEY" }];
  const passed: Bucket[] = [];

  while (frontier[0]!.bucket.level > level) {
    passed.push(...frontier.map((n) => n.bucket));
    const next: Node[] = [];
    for (const node of frontier) {
      next.push(...(await childrenOf(blockstore, node)));
    }
    frontier = next;
  }

  return [frontier, passed];
}

const sortBucketDiffs = (diffs: BucketDiff[]): BucketDiff[] =>
  diffs.sort((a, b) => compareBuckets(a[0] ?? a[1]!, b[0] ?? b[1]!));

/**
 * Yields the differences between two trees: entry diffs (in key order) and
 * bucket diffs (buckets only in `left` as `[bucket, null]`, buckets only in
 * `right` as `[null, bucket]`).
 *
 * @param blockstore - holds the left tree's buckets
 * @param left
 * @param right
 * @param rightBlockstore - holds the right tree's buckets (defaults to `blockstore`)
 */
export async function* diff(
  blockstore: Blockfetcher,
  left: ProllyTree,
  right: ProllyTree,
  rightBlockstore?: Blockfetcher,
): AsyncIterable<ProllyTreeDiff> {
  rightBlockstore = rightBlockstore ?? blockstore;

  const level = Math.min(left.root.level, right.root.level);

  let [lefts, leftPassed] = await descend(blockstore, left.root, level);
  let [rights, rightPassed] = await descend(rightBlockstore, right.root, level);

  let buckets: BucketDiff[] = [
    ...leftPassed.map((b): BucketDiff => [b, null]),
    ...rightPassed.map((b): BucketDiff => [null, b]),
  ];

  for (let l = level; ; l--) {
    const leftDigests = new Set(
      lefts.map((n) => hex(n.bucket.getAddressed().digest)),
    );
    const rightDigests = new Set(
      rights.map((n) => hex(n.bucket.getAddressed().digest)),
    );

    const leftOnly = lefts.filter(
      (n) => !rightDigests.has(hex(n.bucket.getAddressed().digest)),
    );
    const rightOnly = rights.filter(
      (n) => !leftDigests.has(hex(n.bucket.getAddressed().digest)),
    );

    buckets.push(
      ...leftOnly.map((n): BucketDiff => [n.bucket, null]),
      ...rightOnly.map((n): BucketDiff => [null, n.bucket]),
    );

    if (l === 0) {
      const entries = entryDiff(
        leftOnly.flatMap((n) => n.bucket.entries),
        rightOnly.flatMap((n) => n.bucket.entries),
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

    const [nextLefts, nextRights] = await Promise.all([
      Promise.all(leftOnly.map((n) => childrenOf(blockstore, n))),
      Promise.all(rightOnly.map((n) => childrenOf(rightBlockstore, n))),
    ]);
    lefts = nextLefts.flat();
    rights = nextRights.flat();
  }
}
