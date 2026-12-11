import { code as cborCode } from "@ipld/dag-cbor";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { CID } from "multiformats/cid";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import type { Hasher, TreeHashers } from "./interface.js";

/**
 * sha2-256 (multihash code 0x12), the default for both of a tree's hashers.
 */
export const sha256: Hasher = {
  code: 0x12,
  digest: (bytes) => nobleSha256(bytes),
};

export const defaultHashers: TreeHashers = {
  addressHasher: sha256,
  boundaryHasher: sha256,
};

/**
 * The hasher for a multihash code: sha2-256, or one of `hashers`.
 */
export const resolveHasher = (
  code: number,
  hashers: Hasher[] | undefined,
): Hasher => {
  if (code === sha256.code) return sha256;
  const hasher = hashers?.find((h) => h.code === code);
  if (hasher == null) {
    throw new Error(`no hasher for multihash code 0x${code.toString(16)}`);
  }
  return hasher;
};

/**
 * Throws unless a hasher's code is a multihash code a bucket can carry: an
 * integer from 0 to 2^32 - 1.
 */
export const validateHasher = (hasher: Hasher): void => {
  if (
    !Number.isInteger(hasher.code) ||
    hasher.code < 0 ||
    hasher.code > 2 ** 32 - 1
  ) {
    throw new RangeError(
      `hasher code must be an integer from 0 to 2^32 - 1, got ${hasher.code}.`,
    );
  }
};

/**
 * Throws unless a boundary hasher has a valid code and yields at least the 4
 * bytes the boundary check reads.
 */
export const validateBoundaryHasher = (hasher: Hasher): void => {
  validateHasher(hasher);
  if (hasher.digest(new Uint8Array()).length < 4) {
    throw new RangeError("boundary hasher must yield at least 4 bytes.");
  }
};

/**
 * The CID of a bucket's bytes: CIDv1, dag-cbor, hashed with `hasher`.
 */
export const bucketCid = (bytes: Uint8Array, hasher: Hasher): CID =>
  CID.createV1(
    cborCode,
    createMultihashDigest(hasher.code, hasher.digest(bytes)),
  );
