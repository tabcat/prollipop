/**
 * sync with a target blockstore whose has() and put() fail: every write it
 * starts is observed, so none rejects unhandled.
 */
import { MemoryBlockstore } from "blockstore-core/memory";
import { describe, expect, it } from "vitest";
import { DefaultEntry } from "../src/impls.js";
import { createEmptyTree, mutate, sync } from "../src/index.js";
import type { ProllyTree } from "../src/interface.js";
import { testHashers } from "./helpers/hashers.js";
import { storeOf } from "./helpers/store.js";
import { numberToBytes, valueOf } from "./helpers/utils.js";

const entryOf = (k: number, v = 0) =>
  new DefaultEntry(numberToBytes(k), valueOf(v));
async function build(bs: MemoryBlockstore, n: number, average = 4) {
  const tree = createEmptyTree({ hashers: testHashers, average });
  for await (const d of mutate(storeOf(bs), tree, [
    Array.from({ length: n }, (_, i) => entryOf(i * 2)),
  ]))
    for (const [, a] of d.buckets)
      if (a) await bs.put(a.getAddressed().cid, a.getAddressed().bytes);
  return tree;
}

describe("sync writes", () => {
  it("observes every write it starts", async () => {
    const source = new MemoryBlockstore();
    const sourceTree = await build(source, 400);
    let hasCalls = 0;
    class Failing extends MemoryBlockstore {
      override has(...args: Parameters<MemoryBlockstore["has"]>) {
        if (++hasCalls === 3) return Promise.reject(new Error("has failed"));
        return super.has(...args);
      }
      override put(..._args: Parameters<MemoryBlockstore["put"]>) {
        return new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("put failed")), 5),
        ) as unknown as ReturnType<MemoryBlockstore["put"]>;
      }
    }
    const target = new Failing();
    const targetTree: ProllyTree = createEmptyTree({
      hashers: testHashers,
      average: 4,
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        (async () => {
          for await (const _ of sync(
            storeOf(target),
            targetTree,
            sourceTree,
            storeOf(source),
          ));
        })(),
      ).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});
