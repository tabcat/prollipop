/**
 * A reference prolly-tree builder, written straight from the definition of
 * the tree: chunk each level with the closing rule, then build the level
 * above from the buckets' last entries.
 *
 * It does not use `src/codec.ts` or `src/mutate.ts`, so it can serve as an
 * oracle for them: the bytes are plain DAG-CBOR of `{ average, level, entries }`
 * and the digest is sha2-256 of those bytes.
 */

import { encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/sha2.js";
import { CID } from "multiformats/cid";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import { createIsBoundary, lastCloses } from "../../src/boundary.js";
import { compareBytes } from "../../src/compare.js";
import { DefaultBucket, DefaultEntry } from "../../src/impls.js";
import type { Bucket, Entry } from "../../src/interface.js";
import { sha256 as sha256Hasher } from "./hashers.js";

/**
 * Split one level's entries into buckets: an entry closes its bucket iff it
 * is a boundary and the previous entry on the level is not. The slot before
 * the first entry counts as a boundary.
 */
export function referenceChunk(
  isBoundary: (e: Entry) => boolean,
  entries: Entry[],
): Entry[][] {
  const chunks: Entry[][] = [];
  let current: Entry[] = [];
  let previousIsBoundary = true;

  for (const entry of entries) {
    const boundary = isBoundary(entry);
    current.push(entry);

    if (boundary && !previousIsBoundary) {
      chunks.push(current);
      current = [];
    }

    previousIsBoundary = boundary;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

const referenceBucket = (
  average: number,
  level: number,
  entries: Entry[],
  isTail: boolean,
  isHead: boolean,
): Bucket => {
  const bytes = encode({
    v: 1,
    mh: 0x12,
    average,
    level,
    entries: entries.map((e) => [e.key, e.val]),
  });

  return new DefaultBucket(
    average,
    level,
    entries,
    {
      bytes,
      cid: CID.createV1(0x71, createMultihashDigest(0x12, sha256(bytes))),
    },
    { isTail, isHead },
    0x12,
    lastCloses(createIsBoundary(sha256Hasher, average, level), entries),
  );
};

/**
 * The levels of the tree holding `entries` (sorted by key), leaves first.
 * The last level has exactly one bucket, the root.
 */
export function referenceBuild(average: number, entries: Entry[]): Bucket[][] {
  if (entries.length === 0) {
    return [[referenceBucket(average, 0, [], true, true)]];
  }

  const levels: Bucket[][] = [];
  let level = 0;

  while (true) {
    const chunks = referenceChunk(
      createIsBoundary(sha256Hasher, average, level),
      entries,
    );
    const buckets = chunks.map((chunk, i) =>
      referenceBucket(average, level, chunk, i === 0, i === chunks.length - 1),
    );
    levels.push(buckets);

    if (buckets.length === 1) {
      return levels;
    }

    entries = buckets.map(
      (b) =>
        new DefaultEntry(
          b.entries[b.entries.length - 1]!.key,
          b.getBlock().cid,
        ),
    );
    level++;
  }
}

/**
 * The per-key differences between two sorted entry lists.
 */
export function referenceEntryDiff(
  older: Entry[],
  newer: Entry[],
): [Entry | null, Entry | null][] {
  const diffs: [Entry | null, Entry | null][] = [];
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
