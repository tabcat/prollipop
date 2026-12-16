import { MemoryBlockstore } from "blockstore-core";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { identity } from "multiformats/hashes/identity";
import { describe, expect, it } from "vitest";
import { diff } from "../src/diff.js";
import { DefaultEntry } from "../src/impls.js";
import {
  cloneTree,
  createBucketStore,
  createEmptyTree,
  mutate,
  search,
} from "../src/index.js";
import { Bucket, Entry, ProllyTree } from "../src/interface.js";
import { toKey } from "../src/utils.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";

/**
 * !!!
 * If you are not familiar with content addressed structures, parts of this may be confusing.
 * If parts of this are confusing to you, I recommend visiting the Learning Resources section of the readme.
 * !!!
 */

/**
 * This test can be run from the cli with `pnpm usage` after installing the package with `pnpm install`.
 * It can also be run with the Vitest extension for Vscode.
 */

describe("usage", () => {
  it("explains usage", async () => {
    /**
     * Create a new, empty tree. Trees have one property `root`, which is the root bucket of the tree.
     */
    const tree = createEmptyTree({ hashers: testHashers });

    /**
     * Clone a tree. The clone will not be affected if the first tree is mutated.
     * It just makes a shallow copy of the tree, creating a separate reference to the root bucket.
     */
    const clone = cloneTree(tree);

    expect(tree).to.deep.equal(clone);

    /**
     * Blockstores store blocks of data, keyed by the hash of the data called a CID.
     *
     * Find other blockstores that store the data on disk or in the network here: https://github.com/ipfs/js-stores
     * Helia's (https:/github.com/ipfs/helia) blockstore is able to pull from peers on the IPFS network!
     *
     * Fetching blocks of data may be important when diffing trees of remote peers.
     */
    const blockstore = new MemoryBlockstore();

    /**
     * prollipop reads and writes buckets through a bucket store. The default
     * one wraps a blockstore; wrap it in turn to add a cache of decoded buckets.
     */
    const store = createBucketStore(blockstore, { hashers: testHasherList });

    /**
     * Keys are bytes.
     */
    const key = new TextEncoder().encode("hello");

    /**
     * Values are CIDs: links to other blocks, or small data inline as an
     * identity CID (raw codec).
     */
    const val = CID.createV1(
      raw.code,
      identity.digest(new TextEncoder().encode("world")),
    );

    /**
     * Entries are made up of a key and val.
     * Entries are stored by lexicographic sort of the keys in the tree.
     */
    const entry: Entry = new DefaultEntry(key, val);

    /**
     * To add a entry to a tree the mutate function is used. It takes an AwaitIterable of Entries or Keys.
     * If a entry is supplied it will be added to the tree. If a key is supplied, the matching entry (if existing in the tree) will be removed.
     *
     * THE ORDER THE NODES AND KEYS ARE SUPPLIED IS CRITICAL.
     * THERE CAN BE NO DUPLICATE NODES OR KEYS PER KEY SUPPLIED TO THE SAME MUTATE CALL.
     * VIOLATING EITHER OF THESE WILL RESULT IN AN ERROR.
     *
     * The AwaitIterable supplying Entries and Keys MUST be an ordered set where each element is unique per Key.
     * Utility functions for maintaining order can be found in `prollipop/compare`.
     */
    for await (const diff of mutate(store, tree, [[entry]])) {
      for (const [removed, added] of diff.entries) {
        /**
         * With entry diffs, removed and added could be defined, or only one could be defined.
         * If only one is defined then a entry was either added or removed.
         * If both are defined the entry's val has been changed.
         */

        if (removed != null) {
          console.log(`removed ${removed} from tree.`);
        }

        if (added != null) {
          console.log(`added ${added} to tree.`);
        }
      }

      for (const [removed, added] of diff.buckets) {
        /**
         * With bucket diffs, removed and added cannot both be defined.
         * Either removed is defined and added is null or the opposite.
         */
        if (added != null) {
          console.log(`added ${added} to tree.`);
          console.log(`added ${added} to store.`);
          /**
           * It's important to add any new buckets of the tree to the store.
           * This is so they can be fetched later by cursors used by the mutate and diff functions.
           */
          await store.put(added);
        } else {
          console.log(`removed ${removed} from tree.`);
          /**
           * Removed buckets may still be used by other trees, and mutate reads
           * the old tree until it is done. Rather than deleting them, pin the
           * roots you keep and let garbage collection remove the rest.
           */
        }
      }
    }

    /**
     * The mutate function yields entry and buckets diffs but also changes the `root` property of the tree.
     */
    expect(tree).to.not.deep.equal(clone);

    const found: Entry[] = [];
    /**
     * The search function can be used to read keys from the tree.
     * Again, it is important to provide the keys you want to search sorted.
     */
    for await (const entries of search(store, tree, [[key]])) {
      for (const entry of entries) {
        if ("val" in entry) {
          /**
           * If an entry is yielded then the key exists in the tree.
           */
          found.push(entry);
          console.log(new TextDecoder().decode(entry.key));
          console.log(new TextDecoder().decode(entry.val.multihash.digest));
        } else {
          console.log(entry);
          /**
           * If a key is yielded then the key does not exist in the tree
           */
        }
      }
    }
    expect(found).to.deep.equal([entry]);

    let clone2: ProllyTree;

    /**
     * The diff function can be used to diff two trees.
     * Like mutate, diff yields the different entries and buckets of the trees in a deterministic order.
     */
    for await (const { entries, buckets } of diff(store, clone, tree)) {
      /**
       * By looking at the tree structure while diffing, sections of the tree which are identical can be skipped.
       * This can make diffing a tree stored locally with a remote one efficient as only sections which are different need to be traversed.
       */

      for (const [_local, _remote] of entries) {
        /**
         * To merge a remote tree simply add any remote entries to the local tree like so:
         *
         * if (remote != null) {
         *   for await (const _ of mutate(store, clone, [remote])) {}
         * }
         *
         * or better yet, map the diff to yield remote entries and give directly to mutate:
         *
         * const remoteEntriesAsyncIter = diffsToRemoteEntries(diff(store, clone, tree))
         * for await (const _ of mutate(store, clone, remoteEntriesAsyncIter)) {}
         */
      }

      let lastRemote: Bucket;
      for (const [_local, remote] of buckets) {
        if (remote != null) {
          /**
           * To sync a remote tree simply add remote buckets to the store.
           * In our case the buckets already exist in the store.
           * In a real world case, a second store, which is supplied as the 4th parameter, is network connected.
           */
          await store.put(remote);
          lastRemote = remote;
        }
      }

      /**
       * The last bucket of local and remote will be the root of the tree, respectively.
       */
      clone2 = cloneTree({ root: lastRemote! });
    }

    expect(tree).to.deep.equal(clone2!);

    /**
     * To remove entries from a tree the mutate function is used. But instead of giving it full entries, we give it the key.
     */
    for await (const _ of mutate(store, tree, [[toKey(entry)]])) {
      /**
       * Like before any buckets that were added should be added to the store,
       * and removed buckets are left to garbage collection.
       */
    }

    expect(tree).to.deep.equal(clone);
  });
});
