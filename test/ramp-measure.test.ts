/**
 * Ramp memory readings: heap readings include ArrayBuffer memory, and an
 * operation's peak is sampled while it runs, not read after it.
 */

import { describe, expect, it } from "vitest";
import { heapNow, operation } from "../bench/ramp/measure.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("ramp memory readings", () => {
  it("heapNow counts ArrayBuffer memory", () => {
    const before = heapNow();
    const held = new Uint8Array(64 * 2 ** 20).fill(1);
    expect(heapNow() - before).toBeGreaterThanOrEqual(60);
    expect(held[0]).toBe(1);
  });

  it("operation reports the peak memory the operation added", async () => {
    const { ms, value, opHeapMB, opRssMB } = await operation(async () => {
      let transient: Uint8Array | null = new Uint8Array(64 * 2 ** 20).fill(1);
      await sleep(40);
      const first = transient[0];
      transient = null;
      return first;
    });
    expect(value).toBe(1);
    expect(ms).toBeGreaterThanOrEqual(39);
    expect(opHeapMB).toBeGreaterThanOrEqual(60);
    expect(opRssMB).toBeGreaterThan(0);
  });
});
