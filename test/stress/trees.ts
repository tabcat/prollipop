import { compareBuckets } from "../../src/compare.js";
import { DefaultProllyTree } from "../../src/impls.js";
import { Bucket, Entry, ProllyTree } from "../../src/interface.js";
import {
  buildProllyTree,
  createProllyTreeEntries,
} from "../helpers/build-tree.js";
import { blockstore } from "../helpers/constants.js";
import { sha256 as sha256Hasher } from "../helpers/hashers.js";

// average is low so that there are more unique tree shapes with fewer entries
const average = 3;
// randomized trees remove 1 of 3 entries
const random_threshold = 1 / 3;

export const treeEntriesMax = 1500;
export const treeEntriesHalf = Math.floor(treeEntriesMax / 2);
export const treeEntriesThird = Math.floor(treeEntriesMax / 3);

export const emptyTreeIds: number[] = [];
export const superTreeIds = Array(treeEntriesMax)
  .fill(0)
  .map((_, i) => i);
export const subTreeIds = Array(treeEntriesThird)
  .fill(0)
  .map((_, i) => i + treeEntriesThird);
export const lowerTreeIds = Array(treeEntriesHalf)
  .fill(0)
  .map((_, i) => i);
export const midTreeIds = Array(treeEntriesHalf)
  .fill(0)
  .map((_, i) => i + Math.floor(treeEntriesHalf / 2));
export const upperTreeIds = Array(treeEntriesHalf)
  .fill(0)
  .map((_, i) => i + treeEntriesHalf);

const namedTreeIds: Record<string, number[]> = {
  empty: emptyTreeIds,
  super: superTreeIds,
  sub: subTreeIds,
  lower: lowerTreeIds,
  mid: midTreeIds,
  upper: upperTreeIds,
};

for (const [name, ids] of Array.from(Object.entries(namedTreeIds))) {
  if (name === "empty") {
    continue;
  }

  namedTreeIds["randomized-" + name] = ids.filter(
    () => Math.random() > random_threshold,
  );
}

interface TreeState {
  tree: ProllyTree;
  state: Bucket[][];
  buckets: Bucket[];
  entries: Entry[];
  ids: number[];
}

export const trees: Map<string, TreeState> = new Map();

for (const [name, ids] of Array.from(Object.entries(namedTreeIds))) {
  const entries = createProllyTreeEntries(ids);
  const state = buildProllyTree(blockstore, average, entries);
  const buckets = state.flat().sort(compareBuckets);
  const tree = new DefaultProllyTree(state[0]![0]!, {
    bucket: sha256Hasher,
    boundary: sha256Hasher,
  });

  trees.set(name, { tree, state, buckets, entries, ids });
}
