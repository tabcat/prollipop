/**
 * The ramps. Each step runs in its own process; `ms` is the timed operation
 * only, setup (building or opening trees, preparing edits) is `setupMs`.
 * LevelDB stores unless noted; trees use average 32, 8-byte keys and 32-byte
 * inline values unless the ramp varies them.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Prollipop } from "../../src/database.js";
import {
  cloneTree,
  createEmptyTree,
  diff,
  range,
  search,
  sync,
} from "../../src/index.js";
import type { ProllyTree } from "../../src/interface.js";
import { tempLevel } from "../helpers/level.js";
import { MeteredBlockstore } from "../helpers/metered-blockstore.js";
import { OverlayBlockstore } from "../helpers/overlay.js";
import {
  applyAll,
  buildTree,
  edits,
  hasherList,
  hashers,
  keyOf,
  rng,
  type EditPattern,
  type EntryOptions,
} from "../helpers/workload.js";
import { openFixture, saveFixture } from "./fixtures.js";
import { heapNow } from "./measure.js";
import type { Ramp, Step } from "./types.js";

const MB = 2 ** 20;
const FIXTURE_N = 1_000_000;

const timed = async <T>(fn: () => Promise<T>): Promise<[number, T]> => {
  const start = performance.now();
  const value = await fn();
  return [performance.now() - start, value];
};

const drain = async (it: AsyncIterable<unknown>): Promise<number> => {
  let count = 0;
  for await (const batch of it) {
    count += Array.isArray(batch) ? batch.length : 1;
  }
  return count;
};

const dirMB = async (path: string): Promise<number> => {
  let bytes = 0;
  for (const name of await readdir(path)) {
    bytes += (await stat(join(path, name))).size;
  }
  return bytes / MB;
};

const randomKeys = (n: number, count: number, seed: number, keySize = 8) => {
  const random = rng(seed);
  const ids = new Set<number>();
  while (ids.size < Math.min(count, n)) ids.add(Math.floor(random() * n));
  return [...ids].sort((a, b) => a - b).map((i) => keyOf(2 * i, keySize));
};

/**
 * Reads against a built tree: search of `searchKeys` random keys, a range of
 * 1000 entries, and a mutate of 100 mixed edits written to an overlay.
 */
const probe = async (
  store: MeteredBlockstore,
  tree: ProllyTree,
  n: number,
  options: EntryOptions = {},
  searchKeys = 100,
) => {
  store.reset();
  const keys = randomKeys(n, searchKeys, 11, options.keySize);
  const [searchMs] = await timed(() => drain(search(store, tree, [keys])));
  const searchGets = store.gets;
  const start = Math.floor(rng(12)() * Math.max(1, n - 1000));
  const [rangeMs] = await timed(() =>
    drain(
      range(store, tree, [
        keyOf(2 * start, options.keySize),
        keyOf(2 * (start + 1000), options.keySize),
      ]),
    ),
  );
  const top = new OverlayBlockstore(store, new MemoryBlockstore());
  const updates = edits(n, Math.min(100, n), 13, "mixed", options);
  const [mutateMs] = await timed(() => applyAll(top, cloneTree(tree), updates));
  return { searchMs, searchGets, rangeMs, mutate100Ms: mutateMs };
};

/**
 * Builds `n` entries into a fresh LevelDB store, probes the tree, runs
 * `extra` while the store is open, then closes the store and reads its size
 * on disk. The caller keeps or removes `tmp`.
 */
const buildStep = async (
  n: number,
  options: EntryOptions & { average?: number },
  extra?: (
    store: MeteredBlockstore,
    tree: ProllyTree,
  ) => Promise<Record<string, unknown>>,
) => {
  const tmp = await tempLevel();
  const store = new MeteredBlockstore(tmp.store);
  const [ms, tree] = await timed(() =>
    buildTree(store, n, { ...options, batch: 100_000 }),
  );
  const written = {
    blocksWritten: store.puts,
    writtenMB: store.putBytes / MB,
    meanBlockBytes: Math.round(store.putBytes / store.puts),
    levels: tree.root.level + 1,
    heapMB: heapNow(),
  };
  const probed = await probe(store, tree, n, options);
  const extras = extra == null ? {} : await extra(store, tree);
  await tmp.store.close();
  const diskMB = await dirMB(tmp.path);
  return {
    tmp,
    tree,
    result: { ms, ...written, diskMB, ...probed, ...extras },
  };
};

const treeSize: Ramp = {
  steps: [10_000, 100_000, 1_000_000, 3_000_000, 10_000_000].map((n) => ({
    n,
  })),
  async run(step) {
    const n = step["n"] as number;
    const { tmp, tree, result } = await buildStep(n, {});
    await saveFixture(tmp, tree, n);
    return result;
  },
};

const average: Ramp = {
  steps: [4, 32, 128, 1024].map((average) => ({ average, n: FIXTURE_N })),
  async run(step) {
    const { tmp, result } = await buildStep(step["n"] as number, {
      average: step["average"] as number,
    });
    await tmp.close();
    return result;
  },
};

const keySize: Ramp = {
  steps: [8, 32, 256, 1024].map((keySize) => ({ keySize, n: 100_000 })),
  async run(step) {
    const { tmp, result } = await buildStep(step["n"] as number, {
      keySize: step["keySize"] as number,
    });
    await tmp.close();
    return result;
  },
};

const values: Ramp = {
  steps: [
    { value: "inline", size: 8 },
    { value: "inline", size: 32 },
    { value: "inline", size: 128 },
    { value: "linked", size: 32 },
  ].map((s) => ({ ...s, n: 100_000 })),
  async run(step) {
    const n = step["n"] as number;
    const options = {
      valueSize: step["size"] as number,
      linked: step["value"] === "linked",
    };
    // decode every bucket and hold every entry: decode cost and memory per
    // decoded entry
    const { tmp, result } = await buildStep(n, options, async (store, tree) => {
      const before = heapNow();
      const entries: unknown[] = [];
      const [rangeAllMs] = await timed(async () => {
        for await (const batch of range(store, tree, ["MIN_KEY", "MAX_KEY"])) {
          entries.push(...batch);
        }
      });
      const heldBytesPerEntry = Math.round(((heapNow() - before) * MB) / n);
      entries.length = 0;
      return { rangeAllMs, heldBytesPerEntry };
    });
    await tmp.close();
    return result;
  },
};

const batchRamp = (pattern: EditPattern): Ramp => ({
  steps: [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000].map((count) => ({
    pattern,
    count,
    n: FIXTURE_N,
  })),
  async run(step) {
    const n = step["n"] as number;
    const count = step["count"] as number;
    const [setupMs, { fixture, top, updates }] = await timed(async () => {
      const fixture = await openFixture(n);
      const top = await tempLevel();
      const updates = edits(n, count, 7, pattern);
      return { fixture, top, updates };
    });
    const store = new MeteredBlockstore(
      new OverlayBlockstore(fixture.store, top.store),
    );
    const tree = cloneTree(fixture.tree);
    const [ms] = await timed(() => applyAll(store, tree, updates));
    const result = {
      ms,
      setupMs,
      perUpdateUs: (ms * 1000) / count,
      gets: store.gets,
      puts: store.puts,
      heapMB: heapNow(),
    };
    await top.close();
    await fixture.close();
    return result;
  },
});

const diffDistance: Ramp = {
  steps: [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000].map((count) => ({
    count,
    n: FIXTURE_N,
  })),
  async run(step) {
    const n = step["n"] as number;
    const count = step["count"] as number;
    const [setupMs, { fixture, top, other }] = await timed(async () => {
      const fixture = await openFixture(n);
      const top = await tempLevel();
      const other = cloneTree(fixture.tree);
      await applyAll(
        new OverlayBlockstore(fixture.store, top.store),
        other,
        edits(n, count, 9, "mixed"),
      );
      return { fixture, top, other };
    });
    const store = new MeteredBlockstore(
      new OverlayBlockstore(fixture.store, top.store),
    );
    let diffs = 0;
    const [ms] = await timed(async () => {
      for await (const d of diff(store, fixture.tree, other)) {
        diffs += d.entries.length;
      }
    });
    const result = {
      ms,
      setupMs,
      entryDiffs: diffs,
      gets: store.gets,
      heapMB: heapNow(),
    };
    await top.close();
    await fixture.close();
    return result;
  },
};

const LATENCIES = [0, 5, 50, 200];
const CONCURRENCY = [1, 8, 32, 128];
const networkSteps = (n: number): Step[] => [
  ...LATENCIES.flatMap((delay) =>
    CONCURRENCY.map((concurrency) => ({ delay, concurrency, n })),
  ),
  { delay: 50, concurrency: 128, maxInFlight: 32, n },
];

/**
 * sync from a simulated peer into a fresh LevelDB store: from scratch, or
 * with the target 1000 mixed edits behind.
 */
const networkRamp = (from: "scratch" | "behind"): Ramp => ({
  grid: true,
  killAfterMs: 120_000,
  steps: networkSteps(FIXTURE_N),
  async run(step) {
    const n = step["n"] as number;
    const delay = step["delay"] as number;
    const concurrency = step["concurrency"] as number;
    const maxInFlight = step["maxInFlight"] as number | undefined;
    const [setupMs, prepared] = await timed(async () => {
      const fixture = await openFixture(n);
      const sourceTop = await tempLevel();
      const targetTop = await tempLevel();
      let source = fixture.tree;
      let sourceStore = fixture.store as OverlayBlockstore["base"];
      let target: ProllyTree;
      let targetStore: OverlayBlockstore["base"];
      if (from === "scratch") {
        target = createEmptyTree(hashers);
        targetStore = targetTop.store;
        const { cid, bytes } = target.root.getAddressed();
        await targetStore.put(cid, bytes);
      } else {
        // the source is 1000 edits ahead of the fixture the target holds
        sourceStore = new OverlayBlockstore(fixture.store, sourceTop.store);
        source = cloneTree(fixture.tree);
        await applyAll(sourceStore, source, edits(n, 1000, 21, "mixed"));
        target = cloneTree(fixture.tree);
        targetStore = new OverlayBlockstore(fixture.store, targetTop.store);
      }
      return {
        fixture,
        sourceTop,
        targetTop,
        source,
        sourceStore,
        target,
        targetStore,
      };
    });
    const peer = new MeteredBlockstore(prepared.sourceStore, {
      delay,
      ...(maxInFlight != null ? { maxInFlight } : {}),
    });
    const target = new MeteredBlockstore(prepared.targetStore);
    const [ms] = await timed(() =>
      drain(
        sync(target, prepared.target, prepared.source, peer, { concurrency }),
      ),
    );
    const result = {
      ms,
      setupMs,
      peerGets: peer.gets,
      peerMB: peer.getBytes / MB,
      peakInFlight: peer.peakInFlight,
      written: target.puts,
      heapMB: heapNow(),
    };
    await prepared.sourceTop.close();
    await prepared.targetTop.close();
    await prepared.fixture.close();
    return result;
  },
});

const database: Ramp = {
  steps: [100, 1_000, 10_000, 100_000].map((puts) => ({ puts })),
  async run(step) {
    const puts = step["puts"] as number;
    const tmp = await tempLevel();
    const tree = createEmptyTree(hashers);
    const { cid, bytes } = tree.root.getAddressed();
    await tmp.store.put(cid, bytes);
    const db = new Prollipop(tmp.store, cid, hasherList);
    const value = "v".repeat(32);
    const name = (i: number) => `key-${String(i).padStart(8, "0")}`;
    // keys in a seeded random order, as an application writes them
    const random = rng(17);
    const order = Array.from({ length: puts }, (_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const [ms] = await timed(async () => {
      for (const i of order) await db.put(name(i), value);
    });
    const [get100Ms] = await timed(async () => {
      for (let i = 0; i < 100; i++) await db.get(name(order[i]!));
    });
    const result = {
      ms,
      perPutUs: (ms * 1000) / puts,
      get100Ms,
      heapMB: heapNow(),
    };
    await tmp.close();
    return result;
  },
};

export const ramps: Record<string, Ramp> = {
  "tree-size": treeSize,
  average,
  "key-size": keySize,
  values,
  "batch-append": batchRamp("append"),
  "batch-mixed": batchRamp("mixed"),
  "batch-clustered": batchRamp("clustered"),
  "diff-distance": diffDistance,
  database,
  "network-behind": networkRamp("behind"),
  "network-scratch": networkRamp("scratch"),
};
