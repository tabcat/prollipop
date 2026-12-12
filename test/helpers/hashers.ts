import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { create } from "multiformats/hashes/digest";
import type { Hasher, TreeHashers } from "../../src/interface.js";

/**
 * A `SyncMultihashHasher` from a raw hash function.
 */
export const syncHasher = (
  name: string,
  code: number,
  hash: (bytes: Uint8Array) => Uint8Array,
): Hasher => ({
  name,
  code,
  encode: (bytes) => hash(bytes) as Uint8Array<ArrayBuffer>,
  digest: (bytes) => create(code, hash(bytes) as Uint8Array<ArrayBuffer>),
});

/**
 * sha2-256 (multihash code 0x12). prollipop ships no hasher; the tests bring
 * their own.
 */
export const sha256: Hasher = syncHasher("sha2-256", 0x12, nobleSha256);

export const testHashers: TreeHashers = { bucket: sha256, boundary: sha256 };

/**
 * The hashers {@link loadTree} needs for trees built with {@link testHashers}.
 */
export const testHasherList: Hasher[] = [sha256];
