/**
 * Bucket stores over blockstores.
 */

import type { Blockstore } from "interface-blockstore";
import { decodeBucketBytes } from "./codec.js";
import type {
  Blockfetcher,
  BucketFetcher,
  BucketStore,
  DecodedBucket,
} from "./interface.js";
import { fetchBucket, storeOptions } from "./utils.js";

/**
 * A bucket fetcher that reads bucket bytes from a blockstore and decodes
 * them, checking everything the bytes alone decide (see
 * {@link BucketFetcher}). It keeps nothing: wrap it to cache decoded
 * buckets by CID.
 *
 * Blockstores are trusted: every block in a blockstore is expected to have
 * been verified against its CID before it was written (Helia verifies blocks
 * from the network, and prollipop hashes the buckets it builds), so bucket
 * bytes are not hashed again.
 *
 * @param blockstore
 */
export function createBucketFetcher(blockstore: Blockfetcher): BucketFetcher {
  return {
    async get(cid, hashers, options) {
      const bytes = await fetchBucket(blockstore, cid, options);
      return decodeBucketBytes({ bytes, cid }, hashers);
    },
  };
}

/**
 * A bucket store over a blockstore: {@link createBucketFetcher} for reads,
 * and the blockstore's `has` and `put` for writes. It keeps nothing: wrap it
 * to cache decoded buckets by CID.
 *
 * @param blockstore
 */
export function createBucketStore(
  blockstore: Pick<Blockstore, "get" | "has" | "put">,
): BucketStore {
  const { get } = createBucketFetcher(blockstore);
  return {
    get,
    async has(cid, options) {
      return blockstore.has(cid, storeOptions(options));
    },
    async put(bucket: DecodedBucket, options) {
      const { cid, bytes } = bucket.getAddressed();
      await blockstore.put(cid, bytes, storeOptions(options));
    },
  };
}
