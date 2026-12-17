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
 * Buckets outside every window are never rebuilt: they pass through
 * unchanged, so they contribute nothing to diffs or next-level updates. Apart
 * from the path down to each window and the gap-edge probes below, they are
 * not loaded. When the root level drops, the old buckets above the new root
 * are loaded to report them as removed. To find the root, the new size of a
 * level is needed only up to 2; untouched buckets are counted by probing the
 * edges of the gaps between windows.
 *
 * Input is read as it arrives: a window is rebuilt as soon as the updates
 * for its buckets have arrived, and its diffs are yielded as soon as it is
 * rebuilt. Each window's diffs are final: the removed and added buckets of
 * the whole mutation are exactly the windows' removed and added buckets, so
 * nothing a window yields is undone by a later one.
 */

import { encode } from "@ipld/dag-cbor";
import { logger } from "@libp2p/logger";
import { CID } from "multiformats/cid";
import {
  IsBoundary,
  closes,
  createIsBoundary,
  lastCloses,
} from "./boundary.js";
import { ensureSortedKeysIterable } from "./common.js";
import { compareBytes, compareKeys, sortBucketDiffs } from "./compare.js";
import { BUCKET_VERSION } from "./constants.js";
import {
  createCursor,
  getBucketKeyRange,
  getCurrentBucket,
  nextBucket,
  resetToKey,
  skipToKey,
} from "./cursor/index.js";
import { BucketDiff, EntryDiff, ProllyTreeDiff } from "./diff.js";
import { bucketCid, treeHashersOf } from "./hashers.js";
import { DefaultBucket, DefaultEntry } from "./impls.js";
import {
  AbortOptions,
  AwaitIterable,
  Bucket,
  BucketContext,
  BucketStore,
  ComparableKey,
  Entry,
  Key,
  ProllyTree,
  TreeHashers,
} from "./interface.js";
import {
  PlacedBucket,
  createBucket,
  createEmptyBucket,
  getBucketEntry,
  loadChildren,
  pushAll,
  toHex,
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
 * Whether an update is a strict remove. Only `strict: true` counts: a
 * `strict: false` (or any other value) from untyped callers is a put.
 */
const isStrict = (update: Update): update is Entry & { strict: true } =>
  (update as { strict?: unknown }).strict === true;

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

  if ("val" in update && !isStrict(update)) {
    // add updates
    const updateEntry = new DefaultEntry(update.key, update.val);

    if (entry != null) {
      if (compareBytes(entry.val.bytes, update.val.bytes) !== 0) {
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
      if (
        isStrict(update) &&
        compareBytes(entry.val.bytes, update.val.bytes) !== 0
      ) {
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
  // whether an entry closes depends only on it and its predecessor, and the
  // entry before `entries` is a boundary (they follow a close)
  return entries.length === 0 || lastCloses(isBoundary, entries);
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
      if (compareBytes(o!.val.bytes, n!.val.bytes) !== 0) {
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
  buckets.map((b) => {
    const entry = getBucketEntry(b);
    if (entry == null) {
      throw new Error(
        `empty bucket on level ${b.level} has no entry above it.`,
      );
    }
    return entry;
  });

/**
 * Remembers each entry's boundary decision, so its key is hashed once per level.
 */
const memoBoundary = (isBoundary: IsBoundary): IsBoundary => {
  const seen = new WeakMap<object, boolean>();
  return (entry) => {
    let result = seen.get(entry);
    if (result === undefined) {
      result = isBoundary(entry);
      seen.set(entry, result);
    }
    return result;
  };
};

/**
 * Encodes a bucket made by `chunkEntries` from sorted entries. It is valid by
 * construction, so it is not re-checked.
 */
const madeBucket = (
  average: number,
  level: number,
  entries: Entry[],
  context: BucketContext,
  hashers: TreeHashers,
  isClosed: boolean,
): Bucket => {
  const mh = hashers.boundary.code;
  const bytes = encode({
    v: BUCKET_VERSION,
    mh,
    average,
    level,
    entries: entries.map((e) => [e.key, e.val]),
  });

  return new DefaultBucket(
    average,
    level,
    entries,
    { bytes, cid: bucketCid(bytes, hashers.address) },
    context,
    mh,
    isClosed,
  );
};

/**
 * Sorted updates read one at a time, as their batches arrive.
 */
class UpdateReader {
  #iterator: AsyncIterator<Update[]> | Iterator<Update[]>;
  #batch: Update[] = [];
  #index = 0;
  #done = false;

  constructor(updates: AwaitIterable<Update[]>) {
    this.#iterator =
      Symbol.asyncIterator in updates
        ? updates[Symbol.asyncIterator]()
        : updates[Symbol.iterator]();
  }

  async peek(): Promise<Update | undefined> {
    while (this.#index >= this.#batch.length && !this.#done) {
      const result = await this.#iterator.next();
      if (result.done === true) {
        this.#done = true;
      } else {
        this.#batch = result.value;
        this.#index = 0;
      }
    }

    return this.#batch[this.#index];
  }

  async take(): Promise<Update> {
    const update = await this.peek();
    if (update == null) {
      throw new Error("no update to take.");
    }
    this.#index++;
    return update;
  }

  /**
   * Closes the input, so a source holding resources is released even when
   * mutate fails part way (invalid input, a failed read or an abort).
   */
  async close(): Promise<void> {
    await this.#iterator.return?.();
  }
}

/**
 * Checks an update's shape: a key (bytes), or an entry (key bytes and a CID
 * value). Buckets made from updates are not re-validated, so this is where a
 * malformed update is caught.
 */
const checkUpdate = (update: Update): Update => {
  const key = update instanceof Uint8Array ? update : update?.key;
  const ok =
    key instanceof Uint8Array &&
    (update instanceof Uint8Array || CID.asCID(update.val) != null);
  if (!ok) {
    throw new TypeError(
      "invalid update: key must be bytes and value must be a CID.",
    );
  }
  return update;
};

/**
 * Creates a bucket without validating it, for the bucket above the old root,
 * which is never stored or reported.
 */
const virtualBucket = (
  average: number,
  level: number,
  entries: Entry[],
  hashers: TreeHashers,
): Bucket => {
  const mh = hashers.boundary.code;
  const bytes = encode({
    v: BUCKET_VERSION,
    mh,
    average,
    level,
    entries: entries.map((e) => [e.key, e.val]),
  });

  return new DefaultBucket(
    average,
    level,
    entries,
    { bytes, cid: bucketCid(bytes, hashers.address) },
    { isTail: true, isHead: true },
    mh,
    lastCloses(createIsBoundary(hashers.boundary, average, level), entries),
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

const lastKey = (ob: OldBucket): Key => {
  const last = ob.bucket.entries.at(-1);
  if (last == null) {
    throw new Error(`empty old bucket on level ${ob.bucket.level}.`);
  }
  return last.key;
};

/**
 * The old buckets of one level, loaded on demand.
 */
interface LevelSource {
  /**
   * The level has no buckets (the empty tree).
   */
  isEmpty: boolean;
  /**
   * The level is above the old root: its one bucket was never stored.
   */
  virtual: boolean;
  /**
   * The bucket whose key range holds `key` (the head if `key` is above all keys).
   */
  locate(key: ComparableKey): Promise<OldBucket>;
  /**
   * The bucket after the last one returned.
   */
  next(): Promise<OldBucket>;
  /**
   * A fresh source over the same level, for probing.
   */
  fork(): LevelSource;
}

const cursorSource = (
  store: Pick<BucketStore, "get">,
  tree: ProllyTree,
  level: number,
  options?: AbortOptions,
): LevelSource => {
  const cursor = createCursor(store, tree, options);
  let located = false;

  const current = (): OldBucket => {
    const bucket = getCurrentBucket(cursor);
    const { isTail, isHead } = bucket.getContext();
    return { bucket, isTail, isHead, rangeMin: getBucketKeyRange(cursor)[0] };
  };

  return {
    isEmpty: tree.root.entries.length === 0,
    virtual: false,
    async locate(key) {
      // windows are located left to right, so after the first one the
      // cursor only moves right instead of starting from the root again
      if (located && !cursor.isDone) {
        await skipToKey(cursor, key, level);
      } else {
        await resetToKey(cursor, key, level);
      }
      located = true;
      return current();
    },
    async next() {
      await nextBucket(cursor, level);
      return current();
    },
    fork: () => cursorSource(store, tree, level, options),
  };
};

/**
 * A level above the old root: the single bucket holding the entry of the
 * bucket below it.
 */
const virtualSource = (bucket: Bucket | null): LevelSource => {
  const only = (): OldBucket => {
    if (bucket == null) {
      throw new Error("empty virtual level has no buckets.");
    }
    return { bucket, isTail: true, isHead: true, rangeMin: "MIN_KEY" };
  };

  return {
    isEmpty: bucket == null,
    virtual: true,
    locate: async () => only(),
    next: async () => {
      throw new Error("a virtual level has a single bucket.");
    },
    fork: () => virtualSource(bucket),
  };
};

/**
 * What rebuilding one window gives.
 */
interface WindowResult {
  removed: Bucket[];
  added: Bucket[];
  entryDiffs: EntryDiff[];
}

/**
 * Where a window sits in the old level.
 */
interface Span {
  start: OldBucket;
  end: OldBucket;
}

/**
 * What rebuilding a whole level gives besides the per-window results.
 */
interface LevelSummary {
  next: Update[];
  /**
   * Number of new buckets made by the windows.
   */
  rebuilt: number;
  /**
   * The new bucket, when the windows made exactly one.
   */
  single: Bucket | null;
  spans: Span[];
}

/**
 * Rebuilds one level, yielding each window's results
 * as soon as it is done and returning the level summary.
 *
 * @param source - the old buckets of the level
 * @param average
 * @param level
 * @param reader - updates for the level, sorted by key, unique per key
 * @param hashers - the tree's hashers
 */
async function* rebuildLevel(
  source: LevelSource,
  average: number,
  level: number,
  reader: UpdateReader,
  hashers: TreeHashers,
  signal?: AbortSignal,
): AsyncGenerator<WindowResult, LevelSummary> {
  const isBoundary = memoBoundary(
    createIsBoundary(hashers.boundary, average, level),
  );
  const summary: LevelSummary = {
    next: [],
    rebuilt: 0,
    single: null,
    spans: [],
  };

  const finish = (
    span: Span,
    olds: Bucket[],
    entries: Entry[],
  ): WindowResult => {
    const chunks = chunkEntries(isBoundary, entries);
    const news = chunks.map((chunk, i) =>
      madeBucket(
        average,
        level,
        chunk,
        {
          isTail: span.start.isTail && i === 0,
          isHead: span.end.isHead && i === chunks.length - 1,
        },
        hashers,
        lastCloses(isBoundary, chunk),
      ),
    );

    const oldDigests = new Set(olds.map((b) => toHex(b.getBlock().cid.bytes)));
    const newDigests = new Set(news.map((b) => toHex(b.getBlock().cid.bytes)));

    pushAll(summary.next, diffUpdates(upOf(olds), upOf(news)));
    summary.rebuilt += news.length;
    summary.single = summary.rebuilt === 1 ? (news[0] ?? summary.single) : null;
    summary.spans.push(span);

    return {
      removed: olds.filter(
        (b) => !newDigests.has(toHex(b.getBlock().cid.bytes)),
      ),
      // above the old root the old bucket was never stored: every new
      // bucket joins the tree
      added: source.virtual
        ? news
        : news.filter((b) => !oldDigests.has(toHex(b.getBlock().cid.bytes))),
      entryDiffs:
        level === 0
          ? entryDiff(
              olds.flatMap((b) => b.entries),
              entries,
            )
          : [],
    };
  };

  if (source.isEmpty) {
    const updates: Update[] = [];
    while ((await reader.peek()) != null) {
      updates.push(checkUpdate(await reader.take()));
    }
    const empty: OldBucket = {
      bucket: createEmptyBucket(average, hashers),
      isTail: true,
      isHead: true,
      rangeMin: "MIN_KEY",
    };
    yield finish({ start: empty, end: empty }, [], applyUpdates(updates, []));
    return summary;
  }

  let first: Update | undefined;
  while ((first = await reader.peek()) != null) {
    signal?.throwIfAborted();
    let ob = await source.locate(toKey(first));
    const start = ob;
    const olds: Bucket[] = [];
    const entries: Entry[] = [];

    while (true) {
      const last = lastKey(ob);
      const mine: Update[] = [];
      let u: Update | undefined;
      while (
        (u = await reader.peek()) != null &&
        (ob.isHead || compareBytes(toKey(u), last) <= 0)
      ) {
        mine.push(checkUpdate(await reader.take()));
      }

      pushAll(entries, applyUpdates(mine, ob.bucket.entries));
      olds.push(ob.bucket);

      if (ob.isHead || closedAtEnd(isBoundary, entries)) {
        break;
      }

      ob = await source.next();
    }

    yield finish({ start, end: ob }, olds, entries);
  }

  return summary;
}

/**
 * Counts the untouched buckets of a level, up to 2, by probing the edges of
 * the gaps between windows. A gap's size is
 * told apart as 0, 1 or more by comparing last keys, which strictly increase
 * along a level. Returns the bucket when
 * there is exactly one.
 */
async function countUntouched(
  source: LevelSource,
  spans: Span[],
): Promise<{ count: number; only: OldBucket | null }> {
  let count = 0;
  let only: OldBucket | null = null;
  const found = (gap: OldBucket | null) => {
    if (gap == null) {
      count += 2;
    } else {
      count += 1;
      only = gap;
    }
  };

  const first = spans[0];
  const last = spans[spans.length - 1];
  if (first == null || last == null) {
    // no window: on the old root's level that is the root itself; below it
    // there are more buckets (and no next updates, handled by the caller)
    const root = await source.fork().locate("MIN_KEY");
    return root.isTail && root.isHead
      ? { count: 1, only: root }
      : { count: 2, only: null };
  }

  // before the first window: one bucket iff the tail sits right before it
  if (!first.start.isTail) {
    const tail = await source.fork().locate("MIN_KEY");
    found(compareKeys(first.start.rangeMin, lastKey(tail)) === 0 ? tail : null);
  }

  // between windows: one bucket iff the bucket after a window ends right before the next
  for (let i = 1; i < spans.length && count < 2; i++) {
    const before = spans[i - 1]!.end;
    const after = spans[i]!.start;
    if (compareKeys(after.rangeMin, lastKey(before)) !== 0) {
      const probe = source.fork();
      await probe.locate(lastKey(before));
      const gap = await probe.next();
      found(compareKeys(after.rangeMin, lastKey(gap)) === 0 ? gap : null);
    }
  }

  // after the last window: one bucket iff the bucket after it is the head
  if (!last.end.isHead && count < 2) {
    const probe = source.fork();
    await probe.locate(lastKey(last.end));
    const gap = await probe.next();
    found(gap.isHead ? gap : null);
  }

  return { count: Math.min(count, 2), only: count === 1 ? only : null };
}

/**
 * Applies updates to a tree and yields the entry and bucket diffs as soon as
 * they are ready: each window's diffs once the window is rebuilt, and the
 * root's changes at the end. Concatenated, the entry diffs are in key order.
 * Every bucket diff is final: a removed bucket is not in the new tree and an
 * added bucket is new to it. How diffs are grouped into yields, and the order
 * of bucket diffs across yields, are not part of the API.
 *
 * The tree's root is set to the new root after the last diff is yielded:
 * read every diff, since stopping early leaves `tree.root` at the old root.
 * Store added buckets as they arrive. Do not delete removed buckets while
 * `mutate` runs, since later windows still read the old tree; better, never
 * delete buckets directly, but pin the roots you keep and let garbage
 * collection remove the rest. If `mutate` throws (bad input or an abort),
 * `tree.root` stays at the old root, and buckets already yielded as added
 * are not part of any tree: cleaning them up is the caller's job, best left
 * to the same garbage collection.
 *
 * Updates must be sorted by key with at most one update per key, across all
 * the provided arrays. They are read as they arrive.
 *
 * @param store - holds the tree's buckets
 * @param tree
 * @param updates
 * @param options - an abort signal, checked between windows and bucket
 * reads; an abort rejects and leaves the tree unchanged.
 */
export async function* mutate(
  store: Pick<BucketStore, "get" | "hashers">,
  tree: ProllyTree,
  updates: AwaitIterable<Update[]>,
  options?: AbortOptions,
): AsyncIterable<ProllyTreeDiff> {
  options?.signal?.throwIfAborted();

  const oldCid = tree.root.getBlock().cid;
  log("mutating tree %c (level %d)", oldCid, tree.root.level);
  const steps = mutateSteps(
    store,
    { root: tree.root, hashers: treeHashersOf(store, tree.root) },
    updates,
    options,
  );
  let step: IteratorResult<ProllyTreeDiff, Bucket> | undefined;
  let failed = false;
  try {
    step = await steps.next();
    while (step.done !== true) {
      yield step.value;
      step = await steps.next();
    }
  } catch (err) {
    failed = true;
    log.error("mutate of %c failed, the tree keeps its root: %e", oldCid, err);
    throw err;
  } finally {
    if (!failed && step?.done !== true) {
      log.trace("mutate of %c ended early, the tree keeps its root", oldCid);
    }
    // a consumer that stops early ends the steps too, closing the input
    await steps.return(undefined as never);
  }

  // set after yielding, so consumers still see the old root while handling diffs
  tree.root = step.value;
  log(
    "mutated %c to %c (level %d)",
    oldCid,
    tree.root.getBlock().cid,
    tree.root.level,
  );
}

/**
 * A tree with its hashers resolved from the store.
 */
interface HashedTree extends ProllyTree {
  readonly hashers: TreeHashers;
}

const log = logger("prollipop:mutate");

async function* mutateSteps(
  store: Pick<BucketStore, "get" | "hashers">,
  tree: HashedTree,
  updates: AwaitIterable<Update[]>,
  options?: AbortOptions,
): AsyncGenerator<ProllyTreeDiff, Bucket> {
  const input = new UpdateReader(ensureSortedKeysIterable(updates));
  try {
    return yield* mutateLevels(store, tree, input, options);
  } finally {
    await input.close();
  }
}

async function* mutateLevels(
  store: Pick<BucketStore, "get" | "hashers">,
  tree: HashedTree,
  input: UpdateReader,
  options?: AbortOptions,
): AsyncGenerator<ProllyTreeDiff, Bucket> {
  const oldRoot = tree.root;
  const average = oldRoot.average;
  const rootLevel = oldRoot.level;
  const oldIsEmpty = oldRoot.entries.length === 0;

  let reader = input;
  let newRoot: Bucket | null = null;
  let level = 0;
  // the old bucket of the current level when it is above the old root
  let virtual: Bucket | null = null;

  const toDiffs = (removed: Bucket[], added: Bucket[]): BucketDiff[] => [
    ...removed.map((b): BucketDiff => [b, null]),
    ...added.map((b): BucketDiff => [null, b]),
  ];

  while (newRoot == null) {
    const source =
      level <= rootLevel
        ? cursorSource(store, tree, level, options)
        : virtualSource(virtual);

    // rebuild the level, yielding window by window
    options?.signal?.throwIfAborted();
    log.trace("rebuilding level %d", level);
    const run = rebuildLevel(
      source,
      average,
      level,
      reader,
      tree.hashers,
      options?.signal,
    );
    let step = await run.next();
    while (step.done !== true) {
      const { removed, added, entryDiffs } = step.value;
      const buckets = toDiffs(source.virtual ? [] : removed, added);
      if (level === 0 && oldIsEmpty && added.length > 0) {
        // the old empty root bucket leaves the tree
        buckets.push([oldRoot, null]);
      }
      if (entryDiffs.length > 0 || buckets.length > 0) {
        log.trace(
          "level %d window: %d entry diffs, %d buckets removed, %d added",
          level,
          entryDiffs.length,
          removed.length,
          added.length,
        );
        yield { entries: entryDiffs, buckets: sortBucketDiffs(buckets) };
      }
      step = await run.next();
    }
    const summary = step.value;
    log.trace(
      "level %d rebuilt %d buckets, %d updates for the level above",
      level,
      summary.rebuilt,
      summary.next.length,
    );

    if (summary.rebuilt < 2) {
      const untouched = source.isEmpty
        ? { count: 0, only: null }
        : await countUntouched(source, summary.spans);

      if (summary.rebuilt + untouched.count <= 1) {
        newRoot =
          summary.rebuilt === 1
            ? summary.single
            : (untouched.only?.bucket ??
              createEmptyBucket(average, tree.hashers));
        break;
      }
    }

    // a level with at most one bucket is the root, so that is tested first
    if (summary.next.length === 0 && level < rootLevel) {
      // the next level's entries are unchanged, so is everything above it
      newRoot = oldRoot;
      break;
    }

    // the old bucket of the next level, if it is above the old root
    if (level >= rootLevel) {
      const below: Bucket | null = level === rootLevel ? oldRoot : virtual;
      virtual =
        below != null && below.entries.length > 0
          ? virtualBucket(average, level + 1, upOf([below]), tree.hashers)
          : null;
    }

    reader = new UpdateReader([summary.next]);
    level++;
  }

  if (newRoot == null) {
    throw new Error("mutate ended without a root.");
  }

  const root = createBucket(
    average,
    newRoot.level,
    newRoot.entries,
    { isTail: true, isHead: true },
    tree.hashers,
  );

  // the tree became empty: the empty root bucket joins it
  const removed: Bucket[] = [];
  const added: Bucket[] = [];
  if (root.entries.length === 0 && !oldIsEmpty) {
    added.push(root);
  }

  // old levels above the new root are gone
  if (root.level < rootLevel) {
    const seen = new Set<string>();
    let frontier: PlacedBucket[] = [{ bucket: oldRoot, rangeMin: "MIN_KEY" }];
    while (frontier.length > 0) {
      const below: PlacedBucket[] = [];
      for (const node of frontier) {
        const d = toHex(node.bucket.getBlock().cid.bytes);
        if (seen.has(d)) continue;
        seen.add(d);
        removed.push(node.bucket);
        if (node.bucket.level - 1 > root.level) {
          pushAll(
            below,
            await loadChildren(store, node, tree.hashers, options),
          );
        }
      }
      frontier = below;
    }
  }

  if (removed.length > 0 || added.length > 0) {
    yield { entries: [], buckets: sortBucketDiffs(toDiffs(removed, added)) };
  }

  return root;
}
