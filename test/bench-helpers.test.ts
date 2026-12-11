/**
 * The bench helpers: the metered blockstore counts and delays gets, the
 * workloads are deterministic, and temp LevelDB stores clean up.
 */

import { MemoryBlockstore } from "blockstore-core/memory";
import { CID } from "multiformats/cid";
import { identity } from "multiformats/hashes/identity";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { tempLevel } from "../bench/helpers/level.js";
import { MeteredBlockstore } from "../bench/helpers/metered-blockstore.js";
import { pooled } from "../bench/helpers/overlay.js";
import { buildTree, edits, keyOf, valueOf } from "../bench/helpers/workload.js";
import { compareBytes } from "../src/compare.js";
import { Entry } from "../src/interface.js";

const cidOf = (n: number): CID =>
  CID.createV1(0x55, identity.digest(new Uint8Array([n])));

const drain = async (it: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const c of it) chunks.push(c);
  return chunks;
};

describe("MeteredBlockstore", () => {
  it("counts gets, puts and bytes", async () => {
    const store = new MeteredBlockstore(new MemoryBlockstore());
    await store.put(cidOf(1), new Uint8Array(10));
    await store.put(cidOf(2), new Uint8Array(5));
    await drain(store.get(cidOf(1)));
    expect(store.puts).toBe(2);
    expect(store.putBytes).toBe(15);
    expect(store.gets).toBe(1);
    expect(store.getBytes).toBe(10);
    store.reset();
    expect([store.gets, store.puts, store.getBytes, store.putBytes]).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it("delays gets and caps gets in flight", async () => {
    const store = new MeteredBlockstore(new MemoryBlockstore(), {
      delay: 20,
      maxInFlight: 2,
    });
    await store.put(cidOf(1), new Uint8Array(1));
    const start = performance.now();
    await Promise.all(
      Array.from({ length: 5 }, () => drain(store.get(cidOf(1)))),
    );
    // 5 gets, 2 at a time, 20 ms each: three rounds
    expect(performance.now() - start).toBeGreaterThanOrEqual(58);
    expect(store.peakInFlight).toBe(2);
    expect(store.gets).toBe(5);
  });

  it("rejects a get of a missing block", async () => {
    const store = new MeteredBlockstore(new MemoryBlockstore());
    await expect(drain(store.get(cidOf(9)))).rejects.toThrow();
  });
});

describe("workload", () => {
  it("keys are fixed width and ordered by index", () => {
    expect(keyOf(1).length).toBe(8);
    expect(keyOf(1, 32).length).toBe(32);
    expect(compareBytes(keyOf(2, 32), keyOf(10, 32))).toBeLessThan(0);
    expect(valueOf(3).multihash.digest.length).toBe(32);
  });

  it("mixed edits are sorted, split in thirds and seeded", () => {
    const a = edits(1000, 300, 1, "mixed");
    expect(a).toEqual(edits(1000, 300, 1, "mixed"));
    expect(a).not.toEqual(edits(1000, 300, 2, "mixed"));
    const keys = a.map((u) => (u instanceof Uint8Array ? u : u.key));
    const sorted = [...keys].sort(compareBytes);
    expect(keys).toEqual(sorted);
    expect(new Set(keys.map(String)).size).toBe(300);

    const kind = (u: (typeof a)[number]) => {
      if (u instanceof Uint8Array) return "delete";
      const id = new DataView(u.key.buffer, u.key.byteOffset).getUint32(4);
      return id % 2 === 1 ? "insert" : "overwrite";
    };
    const counts = { insert: 0, overwrite: 0, delete: 0 };
    for (const u of a) counts[kind(u)]++;
    expect(counts).toEqual({ insert: 100, overwrite: 100, delete: 100 });
  });

  it("append edits come after every existing key", () => {
    const a = edits(1000, 50, 1, "append") as Entry[];
    expect(a.length).toBe(50);
    for (const e of a) {
      expect(compareBytes(e.key, keyOf(2 * 999))).toBeGreaterThan(0);
    }
  });

  it("buildTree is the same tree whatever the batch size", async () => {
    const a = await buildTree(new MemoryBlockstore(), 1000);
    const b = await buildTree(new MemoryBlockstore(), 1000, { batch: 300 });
    expect(b.root.getAddressed().cid.equals(a.root.getAddressed().cid)).toBe(
      true,
    );
  });
});

describe("tempLevel", () => {
  it("removes its directory on close", async () => {
    const { store, path, close } = await tempLevel();
    await store.put(cidOf(1), new Uint8Array(1));
    expect(existsSync(path)).toBe(true);
    await close();
    expect(existsSync(path)).toBe(false);
  });

  it("keepAs moves the store to a directory that is kept", async () => {
    const { store, path, keepAs } = await tempLevel();
    await store.put(cidOf(1), new Uint8Array(1));
    const dest = path + "-kept";
    try {
      await keepAs(dest);
      expect(existsSync(path)).toBe(false);
      expect(existsSync(dest)).toBe(true);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("removes its directory when the process exits without close", () => {
    const script = `
      const { tempLevel } = await import(${JSON.stringify(
        new URL("../bench/helpers/level.ts", import.meta.url).href,
      )});
      const { path } = await tempLevel();
      console.log(path);
      process.exit(0);
    `;
    const path = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8" },
    ).trim();
    expect(path).toContain("prollipop-bench-");
    expect(existsSync(path)).toBe(false);
  });
});

describe("pooled", () => {
  it("warmup makes one item more than its iterations", async () => {
    let made = 0;
    const pool = pooled(() => ++made, { iterations: 3, warmupIterations: 1 });
    await pool.benchOptions.setup(undefined, "warmup");
    expect([pool.take(), pool.take()]).toHaveLength(2);
    expect(() => pool.take()).toThrow("bench pool is empty");
  });

  it("setup waits for the previous pool's disposal", async () => {
    let disposed = 0;
    const slow = pooled(() => 1, {
      iterations: 2,
      dispose: async () => {
        await new Promise((r) => setTimeout(r, 30));
        disposed++;
      },
    });
    await slow.benchOptions.setup(undefined, "run");
    // tinybench calls teardown without awaiting it
    void slow.benchOptions.teardown();
    const next = pooled(() => 2, { iterations: 1 });
    await next.benchOptions.setup(undefined, "run");
    expect(disposed).toBe(3);
  });
});
