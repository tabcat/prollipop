/**
 * Reading buckets from interface-blockstore v7 blockstores, whose get yields
 * a block's bytes as a (sync or async) stream of chunks and throws lazily.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import type { Blockstore } from "interface-blockstore";
import { CID } from "multiformats/cid";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, loadTree, mutate, range } from "../src/index.js";
import { Entry, ProllyTree } from "../src/interface.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { getBytes, numberToBytes, valueOf } from "./helpers/utils.js";

const entryOf = (k: number): Entry =>
  new DefaultEntry(numberToBytes(k), valueOf(k));

const buildTree = async (
  blockstore: MemoryBlockstore,
  ids: number[],
): Promise<{ tree: ProllyTree; root: CID }> => {
  const tree = createEmptyTree({ hashers: testHashers, average: 4 });
  for await (const { buckets } of mutate(storeOf(blockstore), tree, [
    ids.map(entryOf),
  ])) {
    for (const [, added] of buckets) {
      if (added != null) {
        const { cid, bytes } = added.getAddressed();
        await blockstore.put(cid, bytes);
      }
    }
  }
  return { tree, root: tree.root.getAddressed().cid };
};

const readAll = async (
  blockstore: Pick<Blockstore, "get">,
  tree: ProllyTree,
): Promise<Entry[]> => {
  const entries: Entry[] = [];
  for await (const batch of range(storeOf(blockstore), tree, [
    "MIN_KEY",
    "MAX_KEY",
  ])) {
    entries.push(...batch);
  }
  return entries;
};

describe("interface-blockstore v7", () => {
  it("loads a bucket whose bytes arrive in several chunks", async () => {
    const store = new MemoryBlockstore();
    const ids = Array.from({ length: 200 }, (_, i) => i);
    const { root } = await buildTree(store, ids);

    const chunked: Pick<Blockstore, "get"> = {
      async *get(cid, options) {
        const bytes = await getBytes(store, cid);
        options?.signal?.throwIfAborted();
        const third = Math.ceil(bytes.length / 3);
        yield bytes.subarray(0, third);
        yield bytes.subarray(third, 2 * third);
        yield bytes.subarray(2 * third);
      },
    };

    const tree = await loadTree(storeOf(chunked), root, {
      hashers: testHasherList,
    });
    const entries = await readAll(chunked, tree);
    expect(entries.map((e) => e.key)).toEqual(ids.map(numberToBytes));
  });

  it("names a missing bucket", async () => {
    const { root } = await buildTree(new MemoryBlockstore(), [1, 2, 3]);
    await expect(
      loadTree(storeOf(new MemoryBlockstore()), root, {
        hashers: testHasherList,
      }),
    ).rejects.toThrow(`Bucket not found in blockstore: ${root}.`);
  });

  it("names a missing bucket when an async get throws on first read", async () => {
    const { root } = await buildTree(new MemoryBlockstore(), [1, 2, 3]);
    const missing: Pick<Blockstore, "get"> = {
      async *get() {
        await Promise.resolve();
        // interface-store's NotFoundError, recognized by name
        throw Object.assign(new Error("block missing"), {
          name: "NotFoundError",
        });
      },
    };
    await expect(
      loadTree(storeOf(missing), root, { hashers: testHasherList }),
    ).rejects.toThrow(`Bucket not found in blockstore: ${root}.`);
  });

  it("rejects a get that yields nothing", async () => {
    const { root } = await buildTree(new MemoryBlockstore(), [1, 2, 3]);
    const empty: Pick<Blockstore, "get"> = {
      async *get() {},
    };
    await expect(
      loadTree(storeOf(empty), root, { hashers: testHasherList }),
    ).rejects.toThrow(`bucket ${root} is not valid DAG-CBOR.`);
  });

  it("rejects with the signal's reason when aborted during a pending get", async () => {
    const { root } = await buildTree(new MemoryBlockstore(), [1, 2, 3]);
    const pending: Pick<Blockstore, "get"> = {
      async *get(_cid, options) {
        // like blockstore-level: an abort surfaces as the store's own error
        await new Promise((_, reject) =>
          options?.signal?.addEventListener("abort", () =>
            reject(new Error("get failed")),
          ),
        );
      },
    };
    const controller = new AbortController();
    const reason = new Error("stop");
    const loading = loadTree(storeOf(pending), root, {
      signal: controller.signal,
      hashers: testHasherList,
    });
    controller.abort(reason);
    await expect(loading).rejects.toBe(reason);
  });
});
