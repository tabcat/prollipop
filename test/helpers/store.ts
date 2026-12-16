import type { Blockstore } from "interface-blockstore";
import { createBucketStore } from "../../src/index.js";
import type { Blockfetcher, BucketStore, Hasher } from "../../src/interface.js";
import { testHasherList } from "./hashers.js";

/**
 * A bucket store over a test blockstore, decoding with `hashers` (by default
 * the test hasher). Reads go through the blockstore's `get`; `has` and `put`
 * throw when the blockstore lacks them.
 */
export const storeOf = (
  blockstore: Blockfetcher & Partial<Pick<Blockstore, "has" | "put">>,
  hashers: readonly Hasher[] = testHasherList,
): BucketStore =>
  createBucketStore(
    {
      get: (cid, options) => blockstore.get(cid, options),
      has: async (cid, options) => {
        if (blockstore.has == null) throw new Error("no has");
        return blockstore.has(cid, options);
      },
      put: async (cid, bytes, options) => {
        if (blockstore.put == null) throw new Error("no put");
        return blockstore.put(cid, bytes, options);
      },
    },
    { hashers },
  );
