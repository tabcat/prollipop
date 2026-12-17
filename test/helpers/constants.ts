import { code as cborCode, encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/sha2.js";
import { MemoryBlockstore } from "blockstore-core/memory";
import { CID } from "multiformats";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import * as sha2 from "multiformats/hashes/sha2";
import { createIsBoundary, lastCloses } from "../../src/boundary.js";
import { EncodedEntry } from "../../src/codec.js";
import { DefaultBucket, DefaultProllyTree } from "../../src/impls.js";
import { sha256 as testSha256 } from "./hashers.js";
import { createEncodedEntry, createEntry, createKey } from "./utils.js";

export const blockstore = new MemoryBlockstore();

export const noBytes = new Uint8Array();

export const key = createKey(0);
export const val = noBytes;
export const entry = createEntry(0);
export const encodedEntry = createEncodedEntry(0);

export const keyRecord = key;

export const average = 32;
export const level = 0;
export const prefix = { average, level };

export const entries = [entry];
export const encodedEntries: EncodedEntry[] = [encodedEntry];

export const encodedBucket = {
  v: 1,
  mh: 0x12,
  average,
  level,
  entries: encodedEntries,
};
export const bucketBytes = encode(encodedBucket);
export const bucketDigest = sha256(bucketBytes);
export const cid = CID.createV1(
  cborCode,
  createMultihashDigest(sha2.sha256.code, bucketDigest),
);
export const addressed = {
  bytes: bucketBytes,
  cid,
};
export const bucket = new DefaultBucket(
  average,
  level,
  entries,
  addressed,
  { isTail: true, isHead: true },
  0x12,
  lastCloses(createIsBoundary(testSha256, average, level), entries),
);
export const context = {
  isTail: true,
  isHead: true,
};

export const encodedEmptyBucket = {
  v: 1,
  mh: 0x12,
  average,
  level,
  entries: [],
};
export const emptyBucketBytes = encode(encodedEmptyBucket);
export const emptyBucketDigest = sha256(emptyBucketBytes);
export const emptyBlock = {
  bytes: emptyBucketBytes,
  cid: CID.createV1(
    cborCode,
    createMultihashDigest(sha2.sha256.code, emptyBucketDigest),
  ),
};
export const emptyBucket = new DefaultBucket(
  average,
  level,
  [],
  emptyBlock,
  { isTail: true, isHead: true },
  0x12,
  false,
);
export const emptyContext = context;

export const emptyTree = new DefaultProllyTree(emptyBucket);
export const tree = new DefaultProllyTree(bucket);
