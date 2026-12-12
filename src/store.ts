/**
 * Bucket stores over blockstores.
 */

import type { Blockstore } from "interface-blockstore";
import { decodeBucketBytes } from "./codec.js";
import type { BucketStore, DecodedBucket } from "./interface.js";
import { fetchBucket, storeOptions } from "./utils.js";

/**
 * A bucket store over a blockstore. `get` reads bucket bytes and decodes
 * them, checking everything the bytes alone decide (see {@link BucketStore});
 * `has` and `put` go to the blockstore. It keeps nothing: wrap it to cache
 * decoded buckets by CID.
 *
 * Blockstores are trusted: every block in a blockstore is expected to have
 * been verified against its CID before it was written (Helia verifies blocks
 * from the network, and prollipop hashes the buckets it builds), so bucket
 * bytes are not hashed again.
 *
 * @param blockstore
 */
export function createBucketStore(
  blockstore: Pick<Blockstore, "get" | "has" | "put">,
): BucketStore {
  return {
    async get(cid, hashers, options) {
      const bytes = await fetchBucket(blockstore, cid, options);
      return decodeBucketBytes({ bytes, cid }, hashers);
    },
    async has(cid, options) {
      return blockstore.has(cid, storeOptions(options));
    },
    async put(bucket: DecodedBucket, options) {
      const { cid, bytes } = bucket.getAddressed();
      await blockstore.put(cid, bytes, storeOptions(options));
    },
  };
}
