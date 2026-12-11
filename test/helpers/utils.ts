import type { Blockstore } from "interface-blockstore";
import { CID } from "multiformats/cid";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import { concat } from "uint8arrays";
import { createIsBoundary } from "../../src/boundary.js";
import { EncodedEntry } from "../../src/codec.js";
import { sha256 as sha256Hasher } from "../../src/hashers.js";
import { DefaultEntry } from "../../src/impls.js";
import { Entry } from "../../src/interface.js";

export const numberToBytes = (n: number): Uint8Array => {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, n, false);
  return new Uint8Array(buf);
};

export const bytesToNumber = (bytes: Uint8Array): number => {
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
};

export const createKey = (id: number) => numberToBytes(id);

export const createEntry = (id: number, val: number = 0) =>
  new DefaultEntry(createKey(id), valueOf(val));

export const createEncodedEntry = (
  id: number,
  val: number = 0,
): EncodedEntry => [numberToBytes(id), valueOf(val)];

/**
 * Creates a boundary entry on a requested level.
 *
 * @param average
 * @param level - The level you want the entry to be a boundary on. -1 for non-boundary on level 0.
 * @param id
 * @param val
 * @returns
 */
export const createBoundaryEntry = (
  average: number,
  level: number,
  id: number,
  val: number = 0,
): [Entry, number] => {
  let l = 0;

  let i = 0;
  while (i < 10000) {
    const isBoundary = createIsBoundary(sha256Hasher, average, l);
    const entry = createEntry(id, val);

    if (isBoundary(entry)) {
      if (l > level + 1) {
        // >= does not cover level === -1 case
        l = 0;
        id++;
      } else {
        l++;
      }
    } else {
      if (l === level + 1) {
        return [entry, id];
      } else {
        l = 0;
        id++;
      }
    }
  }

  throw new Error("could not find boundary. check average parameter");
};

const verifyStructure = (structure: number[]) => {
  let max = 0;
  let maxCount = 0;

  for (const n of structure) {
    if (n > max) {
      max = n;
    }

    if (n === max) {
      maxCount++;
    }
  }

  if ((max > 0 && maxCount < 2) || structure[structure.length - 1] !== max) {
    throw new Error("invalid structure");
  }
};

/**
 * Builds a tree with a desired structure.
 *
 * @param structure - any array encodes the level each entry should exist on. [0, 0, 1, 0, 0, 1] would be a bucket
 * @returns
 */
export const treeMaker = (structure: number[]) => {
  verifyStructure(structure);
};

/**
 * Reads a block's bytes from an interface-blockstore v7 blockstore, whose get
 * yields them as a stream of chunks.
 */
export const getBytes = async (
  blockstore: Pick<Blockstore, "get">,
  cid: CID,
): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of blockstore.get(cid)) chunks.push(chunk);
  return concat(chunks);
};

/**
 * The CID of a dag-cbor block with a sha2-256 digest, as prollipop addresses
 * buckets by default.
 */
export const sha256Cid = (digest: Uint8Array): CID =>
  CID.createV1(0x71, createMultihashDigest(0x12, digest));

/**
 * A value CID holding `n`'s 4 bytes inline: an identity CID with the raw codec.
 */
export const valueOf = (n: number): CID =>
  CID.createV1(0x55, createMultihashDigest(0x00, numberToBytes(n)));

/**
 * The number a {@link valueOf} CID holds.
 */
export const valueNum = (val: CID): number =>
  bytesToNumber(val.multihash.digest);

/**
 * An encoded non-leaf entry: a key and a valid child link (dag-cbor, sha2-256).
 */
export const createEncodedChild = (id: number): EncodedEntry => [
  numberToBytes(id),
  sha256Cid(new Uint8Array(32).fill(id & 0xff)),
];
