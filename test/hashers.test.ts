/**
 * Per-tree hashers: a tree addressed with another hash builds, syncs and
 * reloads; loading needs its hasher; trees with different hashers are not
 * compared.
 */

import { sha512 as nobleSha512 } from "@noble/hashes/sha2.js";
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import {
  createEmptyTree,
  diff,
  loadTree,
  merge,
  mutate,
  range,
  sync,
} from "../src/index.js";
import { Entry, Hasher, ProllyTree } from "../src/interface.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const sha512: Hasher = { code: 0x13, digest: (bytes) => nobleSha512(bytes) };

const ids = Array.from({ length: 2_000 }, (_, i) => i);
const entryOf = (k: number): Entry =>
  new DefaultEntry(numberToBytes(k), valueOf(k));

const build = async (
  blockstore: MemoryBlockstore,
  tree: ProllyTree,
): Promise<number[]> => {
  const codes: number[] = [];
  for await (const { buckets } of mutate(blockstore, tree, [
    ids.map(entryOf),
  ])) {
    for (const [, added] of buckets) {
      if (added != null) {
        const { cid, bytes } = added.getAddressed();
        codes.push(cid.multihash.code);
        await blockstore.put(cid, bytes);
      }
    }
  }
  return codes;
};

const drain = async (it: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of it) {
    // drain
  }
};

describe("per-tree hashers", () => {
  it("builds, syncs and reloads a tree addressed with sha2-512", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ average: 8, addressHasher: sha512 });
    const codes = await build(a, tree);
    expect(codes.length).toBeGreaterThan(1);
    expect(codes.every((c) => c === 0x13)).toBe(true);

    const b = new MemoryBlockstore();
    const target = createEmptyTree({ average: 8, addressHasher: sha512 });
    await drain(sync(b, target, tree, a));

    const root = tree.root.getAddressed().cid;
    const reloaded = await loadTree(b, root, { hashers: [sha512] });
    const keys: Uint8Array[] = [];
    for await (const batch of range(b, reloaded, ["MIN_KEY", "MAX_KEY"])) {
      keys.push(...batch.map((e) => e.key));
    }
    expect(keys).toEqual(ids.map(numberToBytes));
  });

  it("names a missing hasher", async () => {
    const a = new MemoryBlockstore();
    const tree = createEmptyTree({ average: 8, addressHasher: sha512 });
    await build(a, tree);
    await expect(loadTree(a, tree.root.getAddressed().cid)).rejects.toThrow(
      "no hasher for multihash code 0x13",
    );
  });

  it("rejects diffing trees with different address hashers", async () => {
    const a = new MemoryBlockstore();
    const left = createEmptyTree({ average: 8 });
    const right = createEmptyTree({ average: 8, addressHasher: sha512 });
    await build(a, left);
    await build(a, right);

    await expect(drain(diff(a, left, right))).rejects.toThrow(
      "Provided trees are not compatible.",
    );
    await expect(drain(merge(a, left, right))).rejects.toThrow(
      "Provided trees are not compatible.",
    );
    await expect(drain(sync(a, left, right))).rejects.toThrow(
      "Provided trees are not compatible.",
    );
  });

  it("loadTree rejects a boundary hasher shorter than 4 bytes", async () => {
    const a = new MemoryBlockstore();
    const full: Hasher = { code: 0x99, digest: (b) => nobleSha512(b) };
    const tree = createEmptyTree({ average: 8, boundaryHasher: full });
    await build(a, tree);
    const short: Hasher = {
      code: 0x99,
      digest: (b) => nobleSha512(b).subarray(0, 2),
    };
    await expect(
      loadTree(a, tree.root.getAddressed().cid, { hashers: [short] }),
    ).rejects.toThrow(RangeError);
  });

  it("rejects a hasher code that is not a uint32", () => {
    for (const code of [-1, 1.5, 2 ** 40]) {
      expect(() =>
        createEmptyTree({ addressHasher: { code, digest: nobleSha512 } }),
      ).toThrow(RangeError);
      expect(() =>
        createEmptyTree({ boundaryHasher: { code, digest: nobleSha512 } }),
      ).toThrow(RangeError);
    }
  });

  it("rejects a boundary hasher shorter than 4 bytes", () => {
    expect(() =>
      createEmptyTree({
        boundaryHasher: { code: 0x99, digest: () => new Uint8Array(3) },
      }),
    ).toThrow(RangeError);
  });
});
