import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import type { Hasher, TreeHashers } from "../../src/interface.js";

/**
 * sha2-256 (multihash code 0x12). prollipop ships no hasher; the tests bring
 * their own.
 */
export const sha256: Hasher = {
  code: 0x12,
  digest: (bytes) => nobleSha256(bytes),
};

export const testHashers: TreeHashers = {
  addressHasher: sha256,
  boundaryHasher: sha256,
};

/**
 * The hashers {@link loadTree} needs for trees built with {@link testHashers}.
 */
export const testHasherList: Hasher[] = [sha256];
