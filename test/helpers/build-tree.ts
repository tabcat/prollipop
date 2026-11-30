import { encode } from "@ipld/dag-cbor";
import { Blockstore } from "interface-blockstore";
import { DefaultEntry } from "../../src/impls.js";
import type { Bucket, Entry } from "../../src/interface.js";
import { bucketDigestToCid } from "../../src/utils.js";
import { referenceBuild } from "./reference.js";
import { numberToBytes } from "./utils.js";

/**
 * Builds a prolly-tree with the reference builder, stores its buckets and
 * returns its levels, root level first.
 */
export const buildProllyTree = (
  blockstore: Blockstore,
  average: number,
  entries: Entry[],
): Bucket[][] => {
  const levels = referenceBuild(average, entries);

  for (const b of levels.flat()) {
    const { digest, bytes } = b.getAddressed();
    blockstore.put(bucketDigestToCid(digest), bytes);
  }

  return levels.reverse();
};

export const createProllyTreeEntry = (
  id: number,
  _: number,
  ids: number[],
): Entry => {
  const key = numberToBytes(id);
  // make val unique to tree
  const val = encode(id + -ids[0]! + ids[ids.length - 1]!);
  return new DefaultEntry(key, val);
};

export const createProllyTreeEntries = (ids: number[]): Entry[] =>
  ids.map(createProllyTreeEntry);
