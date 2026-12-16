/**
 * Network-simulated: sync and diff with the source behind a latency
 * blockstore (a peer with a fixed delay per get, no cap on gets in flight).
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import { bench, describe } from "vitest";
import { cloneTree, createBucketStore, diff, sync } from "../src/index.js";
import { MeteredBlockstore } from "./helpers/metered-blockstore.js";
import { OverlayBlockstore, pooled } from "./helpers/overlay.js";
import { applyAll, buildTree, edits, hasherList } from "./helpers/workload.js";

const N = 100_000;
const EDITS = [1, 100];
const LATENCIES = [5, 50, 200];

const sourceStore = new MemoryBlockstore();
const targetStore = new MemoryBlockstore();
const base = await buildTree(sourceStore, N);
const targetTree = await buildTree(targetStore, N);
const ahead = new Map(
  await Promise.all(
    EDITS.map(async (k) => {
      const t = cloneTree(base);
      await applyAll(sourceStore, t, edits(N, k, k, "mixed"));
      return [k, t] as const;
    }),
  ),
);

const drain = async (it: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ of it) {
    // drain
  }
};

for (const delay of LATENCIES) {
  const peer = new MeteredBlockstore(sourceStore, { delay });
  const iterations = delay >= 200 ? 3 : 5;

  describe(`peer at ${delay} ms per get (${N} entries)`, () => {
    for (const k of EDITS) {
      const source = ahead.get(k)!;
      bench(
        `diff ${k} edits apart`,
        async () => {
          await drain(
            diff(
              createBucketStore(targetStore, { hashers: hasherList }),
              targetTree,
              source,
              createBucketStore(peer, { hashers: hasherList }),
            ),
          );
        },
        { time: 0, iterations, warmupTime: 0, warmupIterations: 1 },
      );

      const fresh = pooled(
        () => new OverlayBlockstore(targetStore, new MemoryBlockstore()),
        { iterations },
      );
      bench(
        `sync ${k} edits ahead`,
        async () => {
          await drain(
            sync(
              createBucketStore(fresh.take(), { hashers: hasherList }),
              cloneTree(targetTree),
              source,
              createBucketStore(peer, { hashers: hasherList }),
            ),
          );
        },
        fresh.benchOptions,
      );
    }
  });
}
