import { code as cborCode } from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import type { Bucket, Hasher, TreeHashers } from "./interface.js";

/**
 * Finds the hasher for a multihash code, or throws.
 */
export type HasherResolver = (code: number) => Hasher;

const noHasher = (code: number): Error =>
  new Error(`no hasher for multihash code 0x${code.toString(16)}`);

/**
 * The hasher in `hashers` for a multihash code, checked with
 * {@link validateHasher}.
 */
export const resolveHasher = (
  code: number,
  hashers: readonly Hasher[],
): Hasher => {
  const hasher = hashers.find((h) => h.code === code);
  if (hasher == null) {
    throw noHasher(code);
  }
  validateHasher(hasher);
  return hasher;
};

/**
 * Throws unless a hasher hashes synchronously and its code is a multihash
 * code a bucket can carry: an integer from 0 to 2^32 - 1.
 */
export const validateHasher = (hasher: Hasher): void => {
  if (
    typeof hasher?.encode !== "function" ||
    !(hasher.encode(new Uint8Array()) instanceof Uint8Array)
  ) {
    throw new TypeError(
      "hasher must hash synchronously: encode must return a Uint8Array.",
    );
  }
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
  if (hasher.encode(new Uint8Array()).length < 4) {
    throw new RangeError("boundary hasher must yield at least 4 bytes.");
  }
};

/**
 * The CID of a bucket's bytes: CIDv1, dag-cbor, hashed with `hasher`.
 */
export const bucketCid = (bytes: Uint8Array, hasher: Hasher): CID =>
  CID.createV1(
    cborCode,
    createMultihashDigest(hasher.code, hasher.encode(bytes)),
  );

/**
 * A resolver for a tree's own hashers.
 */
export const treeResolver =
  (hashers: TreeHashers): HasherResolver =>
  (code: number): Hasher => {
    if (code === hashers.bucket.code) return hashers.bucket;
    if (code === hashers.boundary.code) return hashers.boundary;
    throw noHasher(code);
  };

const checkedBoundaryHashers = new WeakSet<Hasher>();

/**
 * {@link validateBoundaryHasher}, run once per hasher.
 */
export const checkBoundaryHasher = (hasher: Hasher): void => {
  if (checkedBoundaryHashers.has(hasher)) return;
  validateBoundaryHasher(hasher);
  checkedBoundaryHashers.add(hasher);
};

/**
 * A resolver over a list of hashers, each checked once with
 * {@link validateHasher}. A code the list lacks throws "no hasher".
 */
export const listResolver = (hashers: readonly Hasher[]): HasherResolver => {
  if (!Array.isArray(hashers)) {
    throw new TypeError("hashers must be an array of hashers.");
  }
  const byCode = new Map<number, Hasher>();
  for (const hasher of hashers) {
    validateHasher(hasher);
    if (!byCode.has(hasher.code)) byCode.set(hasher.code, hasher);
  }
  return (code: number): Hasher => {
    const hasher = byCode.get(code);
    if (hasher == null) throw noHasher(code);
    return hasher;
  };
};

/**
 * The hashers of the tree `root` belongs to, taken from a store's hashers by
 * the root CID's multihash code and the root's `mh`. Throws when the store
 * lacks either.
 */
export const treeHashersOf = (
  store: { readonly hashers: readonly Hasher[] },
  root: Bucket,
): TreeHashers => {
  const bucket = resolveHasher(
    root.getAddressed().cid.multihash.code,
    store.hashers,
  );
  const boundary = resolveHasher(root.mh, store.hashers);
  checkBoundaryHasher(boundary);
  return { bucket, boundary };
};
