/**
 * Values and child references are dag-cbor CID links, so tools that only
 * follow IPLD links see the whole tree; values of any CID form come back
 * unchanged; child links of any other form are rejected.
 */

import { decode, encode } from "@ipld/dag-cbor";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { MemoryBlockstore } from "blockstore-core/memory";
import { CID } from "multiformats/cid";
import { create as createMultihashDigest } from "multiformats/hashes/digest";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import {
  createEmptyTree,
  loadTree,
  mutate,
  range,
  sync,
} from "../src/index.js";
import { Entry, ProllyTree } from "../src/interface.js";
import { Update } from "../src/mutate.js";
import { testHasherList, testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import {
  getBytes,
  numberToBytes,
  sha256Cid,
  valueOf,
} from "./helpers/utils.js";

const apply = async (
  blockstore: MemoryBlockstore,
  tree: ProllyTree,
  updates: Update[],
): Promise<CID[]> => {
  const added: CID[] = [];
  for await (const { buckets } of mutate(storeOf(blockstore), tree, [
    updates,
  ])) {
    for (const [, a] of buckets) {
      if (a != null) {
        const { cid, bytes } = a.getAddressed();
        added.push(cid);
        await blockstore.put(cid, bytes);
      }
    }
  }
  return added;
};

const readAll = async (
  blockstore: MemoryBlockstore,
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

/** Every CID anywhere in a decoded dag-cbor value. */
const linksIn = (value: unknown, out: CID[] = []): CID[] => {
  const cid = CID.asCID(value);
  if (cid != null) out.push(cid);
  else if (Array.isArray(value)) value.forEach((v) => linksIn(v, out));
  else if (
    value != null &&
    typeof value === "object" &&
    !(value instanceof Uint8Array)
  )
    Object.values(value).forEach((v) => linksIn(v, out));
  return out;
};

const drain = async (it: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of it) {
    // drain
  }
};

describe("CID links", () => {
  it("a dag-cbor link walk reaches every bucket and value", async () => {
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers, average: 4 });
    const ids = Array.from({ length: 3_000 }, (_, i) => i);
    await apply(
      blockstore,
      tree,
      ids.map((i) => new DefaultEntry(numberToBytes(i), valueOf(i))),
    );
    expect(tree.root.level).toBeGreaterThanOrEqual(2);

    // a generic walk: fetch and decode dag-cbor blocks, record other links
    const buckets = new Set<string>();
    const values = new Set<string>();
    const queue = [tree.root.getAddressed().cid];
    while (queue.length > 0) {
      const cid = queue.pop()!;
      if (cid.code !== 0x71) {
        values.add(cid.toString());
        continue;
      }
      buckets.add(cid.toString());
      queue.push(...linksIn(decode(await getBytes(blockstore, cid))));
    }

    const stored = new Set<string>();
    // getAll reports stored CIDs with the raw codec: compare by multihash
    for await (const { cid } of blockstore.getAll())
      stored.add(CID.createV1(0x71, cid.multihash).toString());
    expect(buckets).toEqual(stored);
    expect(values).toEqual(new Set(ids.map((i) => valueOf(i).toString())));
  });

  it("keeps value CIDs of any form byte-identical", async () => {
    const mh = createMultihashDigest(0x12, nobleSha256(new Uint8Array([7])));
    const forms = [
      CID.createV0(mh as never),
      valueOf(42),
      CID.createV1(0x55, mh),
      CID.createV1(
        0x71,
        createMultihashDigest(0x13, new Uint8Array(64).fill(9)),
      ),
    ];
    const a = new MemoryBlockstore();
    const source = createEmptyTree({ hashers: testHashers, average: 4 });
    await apply(
      a,
      source,
      forms.map((val, i) => new DefaultEntry(numberToBytes(i), val)),
    );

    const b = new MemoryBlockstore();
    await drain(
      sync(
        storeOf(b),
        createEmptyTree({ hashers: testHashers, average: 4 }),
        source,
        storeOf(a),
      ),
    );
    const reloaded = await loadTree(
      storeOf(b),
      source.root.getAddressed().cid,
      {
        hashers: testHasherList,
      },
    );
    const vals = (await readAll(b, reloaded)).map((e) => e.val);
    expect(vals.map((v) => v.bytes)).toEqual(forms.map((f) => f.bytes));
  });

  it("a strict remove compares exact CID bytes", async () => {
    const mh = createMultihashDigest(0x12, nobleSha256(new Uint8Array([1])));
    const v0 = CID.createV0(mh as never);
    const v1 = v0.toV1();
    const key = numberToBytes(1);
    const blockstore = new MemoryBlockstore();
    const tree = createEmptyTree({ hashers: testHashers, average: 4 });
    await apply(blockstore, tree, [new DefaultEntry(key, v1)]);

    await apply(blockstore, tree, [{ key, val: v0, strict: true }]);
    expect((await readAll(blockstore, tree)).length).toBe(1);

    await apply(blockstore, tree, [{ key, val: v1, strict: true }]);
    expect((await readAll(blockstore, tree)).length).toBe(0);
  });

  describe("rejects child links of the wrong form", () => {
    const bad: [string, CID][] = [
      [
        "a CIDv0",
        CID.createV0(createMultihashDigest(0x12, new Uint8Array(32)) as never),
      ],
      [
        "a raw-codec CIDv1",
        CID.createV1(0x55, createMultihashDigest(0x12, new Uint8Array(32))),
      ],
      [
        "another hash",
        CID.createV1(0x71, createMultihashDigest(0x13, new Uint8Array(64))),
      ],
      [
        "a short digest",
        CID.createV1(0x71, createMultihashDigest(0x12, new Uint8Array(31))),
      ],
    ];
    for (const [name, link] of bad) {
      it(name, async () => {
        const blockstore = new MemoryBlockstore();
        const tree = createEmptyTree({ hashers: testHashers, average: 4 });
        await apply(
          blockstore,
          tree,
          Array.from(
            { length: 200 },
            (_, i) => new DefaultEntry(numberToBytes(i), valueOf(i)),
          ),
        );
        expect(tree.root.level).toBeGreaterThan(0);

        const root = decode(tree.root.getAddressed().bytes) as {
          entries: [Uint8Array, CID][];
        };
        root.entries[0]![1] = link;
        const bytes = encode(root);
        const cid = sha256Cid(nobleSha256(bytes));
        await blockstore.put(cid, bytes);

        await expect(
          loadTree(storeOf(blockstore), cid, { hashers: testHasherList }),
        ).rejects.toThrow(cid.toString());
      });
    }
  });
});
