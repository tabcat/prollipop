/**
 * Mutate: a per-level window rebuild.
 *
 * Mutating the tree of a set of entries gives the same tree as building one
 * from the updated entries, whatever the history.
 *
 * Each level is rebuilt from its old buckets and the sorted updates for it.
 * A bucket with updates opens a window: its entries with the updates applied.
 * The window grows by whole old buckets until it ends exactly on a close, and
 * is then rechunked. Old buckets after a close are kept as they are, because a
 * close resets the closing rule just like the start of a level.
 * The next level's updates are the differences between the windows' old and
 * new bucket entries.
 *
 * Notes, all checked against the reference builder
 * in `test/history.test.ts`:
 * - Buckets without updates are never loaded (they pass through unchanged;
 *   they contribute nothing to diffs or next-level updates).
 * - Without loading every bucket of a level, a level that shrinks to one
 *   untouched bucket is not recognized as the root right away. The next level
 *   up then has a single bucket with a single entry, which is collapsed down
 *   to the bucket it points to.
 */

import { decode, encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/sha2.js";
import { IsBoundary, closes, createIsBoundary } from "./boundary.js";
import { ensureSortedKeysIterable } from "./common.js";
import { compareBuckets, compareBytes, compareKeys } from "./compare.js";
import {
  createCursor,
  getBucketKeyRange,
  getCurrentBucket,
  nextBucket,
  resetToKey,
} from "./cursor/index.js";
import { BucketDiff, EntryDiff, ProllyTreeDiff } from "./diff.js";
import { DefaultBucket, DefaultEntry } from "./impls.js";
import {
  AwaitIterable,
  Blockfetcher,
  Bucket,
  ComparableKey,
  Context,
  Entry,
  Key,
  ProllyTree,
} from "./interface.js";
import {
  bucketDigestToCid,
  createBucket,
  createEmptyBucket,
  getBucketEntry,
  toKey,
} from "./utils.js";

/**
 * An update is made of a Key, an Entry, or an Entry with a `strict: true` property.
 * Keys will result in a remove.
 * Entries will result in an add.
 * Entries with a `strict: true` property will conditionally result in a remove:
 * if the update.val and the entry.val fields match.
 */
export type Update = Uint8Array | Entry | (Entry & { strict: true });

/**
 * Takes an entry and update of equal keys and returns whether a change must be made.
 *
 * @param entry
 * @param update
 * @returns
 */
export const applyUpdate = (
  entry: Entry | null,
  update: Update | null,
): [Entry | null, EntryDiff | null] => {
  if (update == null) {
    return [entry, null];
  }

  if ("val" in update && !("strict" in update)) {
    // add updates
    const updateEntry = new DefaultEntry(update.key, update.val);

    if (entry != null) {
      if (compareBytes(entry.val, update.val) !== 0) {
        return [updateEntry, [entry, updateEntry]];
      } else {
        return [entry, null];
      }
    } else {
      return [updateEntry, [null, updateEntry]];
    }
  } else {
    // rm updates
    if (entry != null) {
      if ("strict" in update && compareBytes(entry.val, update.val) !== 0) {
        return [entry, null];
      }

      return [null, [entry, null]];
    } else {
      return [null, null];
    }
  }
};

/**
 * Applies updates sorted by key to entries sorted by key.
 *
 * @param updates
 * @param entries
 * @returns
 */
export function applyUpdates(updates: Update[], entries: Entry[]): Entry[] {
  const result: Entry[] = [];
  let i = 0;
  let j = 0;

  while (i < entries.length || j < updates.length) {
    const e = entries[i];
    const u = updates[j];
    const c = e == null ? 1 : u == null ? -1 : compareBytes(e.key, toKey(u));

    if (c < 0) {
      result.push(e!);
      i++;
    } else if (c > 0) {
      const [entry] = applyUpdate(null, u!);
      entry != null && result.push(entry);
      j++;
    } else {
      const [entry] = applyUpdate(e!, u!);
      entry != null && result.push(entry);
      i++;
      j++;
    }
  }

  return result;
}

/**
 * Splits one level's entries into buckets with the closing rule.
 *
 * @param isBoundary
 * @param entries
 * @returns
 */
export function chunkEntries(
  isBoundary: IsBoundary,
  entries: Entry[],
): Entry[][] {
  const chunks: Entry[][] = [];
  let current: Entry[] = [];
  let previousIsBoundary = true;

  for (const entry of entries) {
    const entryIsBoundary = isBoundary(entry);
    current.push(entry);

    if (closes(entryIsBoundary, previousIsBoundary)) {
      chunks.push(current);
      current = [];
    }

    previousIsBoundary = entryIsBoundary;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

/**
 * Whether entries end exactly on a close, so that
 * whatever follows them starts as a fresh level would.
 *
 * @param isBoundary
 * @param entries
 * @returns
 */
export function closedAtEnd(isBoundary: IsBoundary, entries: Entry[]): boolean {
  if (entries.length === 0) {
    return true;
  }

  let previousIsBoundary = true;
  let lastCloses = false;

  for (const entry of entries) {
    const entryIsBoundary = isBoundary(entry);
    lastCloses = closes(entryIsBoundary, previousIsBoundary);
    previousIsBoundary = entryIsBoundary;
  }

  return lastCloses;
}

/**
 * The per-key differences between two sorted entry lists.
 *
 * @param older
 * @param newer
 * @returns
 */
export function entryDiff(older: Entry[], newer: Entry[]): EntryDiff[] {
  const diffs: EntryDiff[] = [];
  let i = 0;
  let j = 0;

  while (i < older.length || j < newer.length) {
    const o = older[i];
    const n = newer[j];
    const c = o == null ? 1 : n == null ? -1 : compareBytes(o.key, n.key);

    if (c < 0) {
      diffs.push([o!, null]);
      i++;
    } else if (c > 0) {
      diffs.push([null, n!]);
      j++;
    } else {
      if (compareBytes(o!.val, n!.val) !== 0) {
        diffs.push([o!, n!]);
      }
      i++;
      j++;
    }
  }

  return diffs;
}

/**
 * Updates that turn `older` into `newer`.
 */
const diffUpdates = (older: Entry[], newer: Entry[]): Update[] =>
  entryDiff(older, newer).map(([o, n]) => (n != null ? n : o!.key));

/**
 * The entries one level up for some buckets.
 */
const upOf = (buckets: Bucket[]): Entry[] =>
  buckets.map((b) => getBucketEntry(b)!);

const hex = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
};

/**
 * Creates a bucket without validating it. Used for buckets that are not part
 * of either tree: the virtual buckets above the old root, and a single-entry
 * bucket that is about to be collapsed.
 */
const rawBucket = (
  average: number,
  level: number,
  entries: Entry[],
  context: Context,
): Bucket => {
  const bytes = encode({
    average,
    level,
    entries: entries.map((e) => [e.key, e.val]),
  });

  return new DefaultBucket(
    average,
    level,
    entries,
    { bytes, digest: sha256(bytes) },
    context,
  );
};

/**
 * An old bucket of the level being rebuilt, with its place in the level.
 */
interface OldBucket {
  bucket: Bucket;
  isTail: boolean;
  isHead: boolean;
  /**
   * The last key of the bucket before it ("MIN_KEY" for the tail).
   */
  rangeMin: ComparableKey;
}

/**
 * The old buckets of one level, loaded on demand.
 */
interface LevelSource {
  /**
   * The level has no buckets (the empty tree).
   */
  isEmpty: boolean;
  /**
   * The level is above the old root: its buckets were never stored.
   */
  virtual: boolean;
  /**
   * The bucket whose key range holds `key` (the head if `key` is above all keys).
   */
  locate(key: Key): Promise<OldBucket>;
  /**
   * The bucket after the last one returned.
   */
  next(): Promise<OldBucket>;
}

const cursorSource = (
  blockstore: Blockfetcher,
  tree: ProllyTree,
  level: number,
): LevelSource => {
  const cursor = createCursor(blockstore, tree);

  const current = (): OldBucket => {
    const bucket = getCurrentBucket(cursor);
    const { isTail, isHead } = bucket.getContext();
    return { bucket, isTail, isHead, rangeMin: getBucketKeyRange(cursor)[0] };
  };

  return {
    isEmpty: tree.root.entries.length === 0,
    virtual: false,
    async locate(key) {
      await resetToKey(cursor, key, level);
      return current();
    },
    async next() {
      await nextBucket(cursor, level);
      return current();
    },
  };
};

const virtualSource = (buckets: Bucket[]): LevelSource => {
  let index = 0;

  const at = (i: number): OldBucket => ({
    bucket: buckets[i]!,
    isTail: i === 0,
    isHead: i === buckets.length - 1,
    rangeMin: i === 0 ? "MIN_KEY" : toKey(buckets[i - 1]!.entries.at(-1)!),
  });

  return {
    isEmpty: buckets.length === 0,
    virtual: true,
    async locate(key) {
      index = buckets.findIndex(
        (b) => compareBytes(key, b.entries.at(-1)!.key) <= 0,
      );
      if (index === -1) index = buckets.length - 1;
      return at(index);
    },
    async next() {
      index++;
      return at(index);
    },
  };
};

/**
 * A window: consecutive old buckets and the entries replacing them.
 */
interface Window {
  start: OldBucket;
  end: OldBucket;
  olds: Bucket[];
  entries: Entry[];
}

interface LevelResult {
  removed: Bucket[];
  added: Bucket[];
  next: Update[];
  entryDiffs: EntryDiff[];
  /**
   * Number of new buckets made by the windows.
   */
  rebuilt: number;
  /**
   * Whether the windows cover the whole level (so `rebuilt` is the level's size).
   */
  covered: boolean;
  /**
   * The only new bucket, when the level is covered and has one bucket.
   */
  single: Bucket | null;
}

/**
 * Rebuilds one level.
 *
 * @param source - the old buckets of the level
 * @param average
 * @param level
 * @param updates - sorted by key, unique per key
 * @returns
 */
async function rebuildLevel(
  source: LevelSource,
  average: number,
  level: number,
  updates: Update[],
): Promise<LevelResult> {
  const isBoundary = createIsBoundary(average, level);
  const windows: Window[] = [];

  if (source.isEmpty) {
    const start: OldBucket = {
      bucket: createEmptyBucket(average),
      isTail: true,
      isHead: true,
      rangeMin: "MIN_KEY",
    };
    windows.push({
      start,
      end: start,
      olds: [],
      entries: applyUpdates(updates, []),
    });
  } else {
    let i = 0;

    while (i < updates.length) {
      let ob = await source.locate(toKey(updates[i]!));
      const start = ob;
      const olds: Bucket[] = [];
      let entries: Entry[] = [];

      while (true) {
        const last = ob.bucket.entries.at(-1)!;
        let j = i;
        while (
          j < updates.length &&
          (ob.isHead || compareBytes(toKey(updates[j]!), last.key) <= 0)
        ) {
          j++;
        }

        entries = entries.concat(
          applyUpdates(updates.slice(i, j), ob.bucket.entries),
        );
        i = j;
        olds.push(ob.bucket);

        if (ob.isHead || closedAtEnd(isBoundary, entries)) {
          break;
        }

        ob = await source.next();
      }

      windows.push({ start, end: ob, olds, entries });
    }
  }

  const result: LevelResult = {
    removed: [],
    added: [],
    next: [],
    entryDiffs: [],
    rebuilt: 0,
    covered: false,
    single: null,
  };

  for (const w of windows) {
    const chunks = chunkEntries(isBoundary, w.entries);
    const news = chunks.map((chunk, i) => {
      const context = {
        isTail: w.start.isTail && i === 0,
        isHead: w.end.isHead && i === chunks.length - 1,
      };

      return context.isTail && context.isHead && level > 0 && chunk.length < 2
        ? rawBucket(average, level, chunk, context)
        : createBucket(average, level, chunk, context);
    });

    const oldDigests = new Set(w.olds.map((b) => hex(b.getAddressed().digest)));
    const newDigests = new Set(news.map((b) => hex(b.getAddressed().digest)));

    result.removed.push(
      ...w.olds.filter((b) => !newDigests.has(hex(b.getAddressed().digest))),
    );
    result.added.push(
      ...news.filter((b) => !oldDigests.has(hex(b.getAddressed().digest))),
    );
    result.next.push(...diffUpdates(upOf(w.olds), upOf(news)));
    if (level === 0) {
      result.entryDiffs.push(
        ...entryDiff(
          w.olds.flatMap((b) => b.entries),
          w.entries,
        ),
      );
    }
    result.rebuilt += news.length;
    if (news.length === 1) {
      result.single = news[0]!;
    }
  }

  const first = windows[0];
  const last = windows[windows.length - 1];
  result.covered =
    first != null &&
    last != null &&
    first.start.isTail &&
    last.end.isHead &&
    windows.every(
      (w, i) =>
        i === 0 ||
        compareKeys(
          w.start.rangeMin,
          toKey(windows[i - 1]!.end.bucket.entries.at(-1)!),
        ) === 0,
    );

  if (!(result.covered && result.rebuilt === 1)) {
    result.single = null;
  }

  return result;
}

/**
 * Loads a bucket without validating it against its place in the tree.
 */
async function loadRaw(
  blockstore: Blockfetcher,
  digest: Uint8Array,
  context: Context,
): Promise<Bucket> {
  const bytes = await blockstore.get(bucketDigestToCid(digest));

  if (compareBytes(sha256(bytes), digest) !== 0) {
    throw new Error("bucket digest does not match its bytes.");
  }

  const { average, level, entries } = decode(bytes) as {
    average: number;
    level: number;
    entries: [Uint8Array, Uint8Array][];
  };

  return new DefaultBucket(
    average,
    level,
    entries.map(([k, v]) => new DefaultEntry(k, v)),
    { bytes, digest },
    context,
  );
}

/**
 * Applies updates to a tree and yields the entry and bucket diffs.
 * The tree's root is set to the new root.
 *
 * Updates must be sorted by key with at most one update per key, across all
 * the provided arrays.
 *
 * @param blockstore - holds the tree's buckets
 * @param tree
 * @param updates
 */
export async function* mutate(
  blockstore: Blockfetcher,
  tree: ProllyTree,
  updates: AwaitIterable<Update[]>,
): AsyncIterable<ProllyTreeDiff> {
  let us: Update[] = [];
  for await (const batch of ensureSortedKeysIterable(updates)) {
    us = us.concat(batch);
  }

  const oldRoot = tree.root;
  const average = oldRoot.average;
  const rootLevel = oldRoot.level;

  const removed = new Map<string, Bucket>();
  const added = new Map<string, Bucket>();
  let entryDiffs: EntryDiff[] = [];
  let newRoot: Bucket;

  let level = 0;
  // the old buckets of the current level when it is above the old root
  let virtualBuckets: Bucket[] = [];

  while (true) {
    const source =
      level <= rootLevel
        ? cursorSource(blockstore, tree, level)
        : virtualSource(virtualBuckets);

    const result = await rebuildLevel(source, average, level, us);

    if (level === 0) {
      entryDiffs = result.entryDiffs;
    }
    if (!source.virtual) {
      for (const b of result.removed)
        removed.set(hex(b.getAddressed().digest), b);
    }
    for (const b of result.added) added.set(hex(b.getAddressed().digest), b);

    if (result.covered && result.rebuilt <= 1) {
      newRoot = result.single ?? createEmptyBucket(average);
      break;
    }

    if (result.next.length === 0 && level < rootLevel) {
      // nothing changes above this level
      newRoot = oldRoot;
      break;
    }

    // the old buckets of the next level, if it is above the old root
    if (level >= rootLevel) {
      const oldEntries =
        level === rootLevel
          ? oldRoot.entries.length > 0
            ? [getBucketEntry(oldRoot)!]
            : []
          : upOf(virtualBuckets);
      virtualBuckets = chunkEntries(
        createIsBoundary(average, level + 1),
        oldEntries,
      ).map((chunk, i, chunks) =>
        rawBucket(average, level + 1, chunk, {
          isTail: i === 0,
          isHead: i === chunks.length - 1,
        }),
      );
    }

    us = result.next;
    level++;
  }

  // a single bucket with a single entry is not a root: collapse to its child
  while (newRoot.level > 0 && newRoot.entries.length === 1) {
    const childDigest = newRoot.entries[0]!.val;
    added.delete(hex(newRoot.getAddressed().digest));
    newRoot =
      added.get(hex(childDigest)) ??
      (await loadRaw(blockstore, childDigest, { isTail: true, isHead: true }));
  }

  const context = { isTail: true, isHead: true };
  newRoot = createBucket(average, newRoot.level, newRoot.entries, context);

  // old levels above the new root are gone
  if (newRoot.level < rootLevel) {
    let frontier: Bucket[] = [oldRoot];
    while (frontier.length > 0 && frontier[0]!.level > newRoot.level) {
      const below: Bucket[] = [];
      for (const b of frontier) {
        removed.set(hex(b.getAddressed().digest), b);
        if (b.level - 1 > newRoot.level) {
          for (const e of b.entries) {
            below.push(await loadRaw(blockstore, e.val, context));
          }
        }
      }
      frontier = below;
    }
  }

  for (const [d, b] of added) {
    if (b.level > newRoot.level) added.delete(d);
  }

  // the empty root bucket is not made by any window
  if (newRoot.entries.length === 0 && oldRoot.entries.length > 0) {
    added.set(hex(newRoot.getAddressed().digest), newRoot);
  }
  if (oldRoot.entries.length === 0 && newRoot.entries.length > 0) {
    removed.set(hex(oldRoot.getAddressed().digest), oldRoot);
  }

  const buckets: BucketDiff[] = [
    ...[...removed.values()].map((b): BucketDiff => [b, null]),
    ...[...added.values()].map((b): BucketDiff => [null, b]),
  ].sort((a, b) => compareBuckets(a[0] ?? a[1]!, b[0] ?? b[1]!));

  if (entryDiffs.length > 0 || buckets.length > 0) {
    yield { entries: entryDiffs, buckets };
  }

  // set after yielding, so consumers still see the old root while handling diffs
  tree.root = newRoot;
}
