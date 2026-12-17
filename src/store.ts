/**
 * Bucket stores over blockstores.
 */

import { logger } from "@libp2p/logger";
import type { Blockstore } from "interface-blockstore";
import { decodeBucketBytes } from "./codec.js";
import { listResolver } from "./hashers.js";
import type { BucketStore, DecodedBucket, Hasher } from "./interface.js";
import { fetchBucket, storeOptions } from "./utils.js";

const log = logger("prollipop:store");

/**
 * Options for {@link createBucketStore}.
 */
export interface BucketStoreOptions {
  /**
   * The hashers buckets are decoded with: every address hash and boundary hash
   * of the trees read through the store.
   */
  hashers: readonly Hasher[];
}

/**
 * A bucket store over a blockstore. `get` reads bucket bytes and decodes
 * them with `options.hashers`, checking everything the bytes alone decide
 * (see {@link BucketStore}); `has` and `put` go to the blockstore. It keeps nothing: wrap it to cache
 * decoded buckets by CID.
 *
 * Blockstores are trusted: every block in a blockstore is expected to have
 * been verified against its CID before it was written (Helia verifies blocks
 * from the network, and prollipop hashes the buckets it builds), so bucket
 * bytes are not hashed again.
 *
 * @param blockstore
 * @param options - the hashers the store decodes with
 */
export function createBucketStore(
  blockstore: Pick<Blockstore, "get" | "has" | "put">,
  options: BucketStoreOptions,
): BucketStore {
  const hashers = options?.hashers;
  const resolve = listResolver(hashers);
  return {
    hashers,
    async get(cid, options) {
      log.trace("get %c", cid);
      const bytes = await fetchBucket(blockstore, cid, options);
      return decodeBucketBytes({ bytes, cid }, resolve);
    },
    async has(cid, options) {
      const has = await blockstore.has(cid, storeOptions(options));
      log.trace("has %c: %s", cid, has);
      return has;
    },
    async put(bucket: DecodedBucket, options) {
      const { cid, bytes } = bucket.getBlock();
      log.trace("put %c", cid);
      await blockstore.put(cid, bytes, storeOptions(options));
    },
  };
}
