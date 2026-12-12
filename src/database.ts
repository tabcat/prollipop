/**
 * A database abstraction for easier use.
 *
 * This might be removed in the future when I make a crdt database in a separate package.
 */

import { Blockstore } from "interface-blockstore";
import { CID } from "multiformats/cid";
import { code as rawCode } from "multiformats/codecs/raw";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import { identity } from "multiformats/hashes/identity";
import { concat } from "uint8arrays";
import { loadTree, mutate, search } from "./index.js";
import { Entry, Hasher } from "./interface.js";
import { storeOptions } from "./utils.js";

/**
 * The longest value stored inline, as an identity CID. Helia and Kubo reject
 * identity digests over 128 bytes by default.
 */
export const MAX_INLINE_VALUE = 128;

/**
 * A string key/value store on a prolly-tree. Values of up to
 * {@link MAX_INLINE_VALUE} bytes are stored inline as identity CIDs with the
 * raw codec; longer values are written as their own raw blocks.
 *
 * ```
 * import { sha256 } from "@noble/hashes/sha2.js";
 * import { create } from "multiformats/hashes/digest";
 * import { Prollipop } from "prollipop/database";
 * import { createEmptyTree } from "prollipop";
 * import { MemoryBlockstore } from "blockstore-core";
 *
 * const hasher = {
 *   name: "sha2-256",
 *   code: 0x12,
 *   encode: (bytes) => sha256(bytes),
 *   digest: (bytes) => create(0x12, sha256(bytes)),
 * };
 * const blockstore = new MemoryBlockstore();
 * const tree = createEmptyTree({ hashers: hasher });
 * const { cid, bytes } = tree.root.getAddressed();
 * await blockstore.put(cid, bytes);
 *
 * const db = new Prollipop(blockstore, cid, [hasher]);
 * await db.put("key", "value");
 * console.log("new root", db.root);
 * console.log("key", await db.get("key"));
 * ```
 */
export class Prollipop {
  /**
   * @param blockstore
   * @param root - the CID of the tree's root bucket
   * @param hashers - the hashers the tree uses, as for {@link loadTree}
   */
  constructor(
    public readonly blockstore: Blockstore,
    public root: CID,
    public readonly hashers: Hasher[],
  ) {}

  async put(key: string, value: string): Promise<void> {
    if (typeof value !== "string") {
      throw new Error("Value must be a string");
    }

    const tree = await loadTree(this.blockstore, this.root, {
      hashers: this.hashers,
    });
    const bytes = new TextEncoder().encode(value);
    let val: CID;
    if (bytes.length <= MAX_INLINE_VALUE) {
      val = CID.createV1(rawCode, identity.digest(bytes));
    } else {
      val = CID.createV1(
        rawCode,
        createMultihashDigest(
          tree.hashers.bucket.code,
          tree.hashers.bucket.encode(bytes),
        ),
      );
      await this.blockstore.put(val, bytes);
    }

    const entry: Entry = { key: new TextEncoder().encode(key), val };

    for await (const { buckets } of mutate(this.blockstore, tree, [[entry]])) {
      // awaited, so a failed put rejects here instead of leaving root
      // pointing at a missing bucket
      await Promise.all(
        buckets.flatMap(([_, added]) => {
          if (added == null) return [];
          const { cid, bytes } = added.getAddressed();
          return [this.blockstore.put(cid, bytes)];
        }),
      );
    }

    this.root = tree.root.getAddressed().cid;
  }

  async get(key: string): Promise<string | undefined> {
    const tree = await loadTree(this.blockstore, this.root, {
      hashers: this.hashers,
    });

    for await (const [entry] of search(this.blockstore, tree, [
      [new TextEncoder().encode(key)],
    ])) {
      if (entry != null && !(entry instanceof Uint8Array)) {
        return new TextDecoder().decode(await this.#read(entry.val));
      }
    }

    return undefined;
  }

  async #read(val: CID): Promise<Uint8Array> {
    if (val.code !== rawCode) {
      throw new Error(`value ${val} is not a raw-codec CID.`);
    }
    if (val.multihash.code === identity.code) {
      return val.multihash.digest;
    }
    const chunks: Uint8Array[] = [];
    try {
      for await (const chunk of this.blockstore.get(val, storeOptions())) {
        chunks.push(chunk);
      }
    } catch (e) {
      throw new Error(`Unable to read value ${val}.`, { cause: e });
    }
    return concat(chunks);
  }
}
