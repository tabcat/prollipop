/**
 * Ramp memory readings: heap readings include ArrayBuffer memory, and an
 * operation's peak is sampled while it runs, not read after it. Each case
 * runs in `node --expose-gc`, as ramp steps do, so GC timing in the test
 * runner cannot blur the readings.
 */

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const measure = new URL("../bench/ramp/measure.ts", import.meta.url).href;

const inChild = (body: string): unknown => {
  const script = `
    const { heapNow, operation } = await import(${JSON.stringify(measure)});
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    console.log(JSON.stringify(await (async () => { ${body} })()));
  `;
  const out = execFileSync(
    process.execPath,
    ["--expose-gc", "--input-type=module", "-e", script],
    { encoding: "utf8" },
  );
  return JSON.parse(out.trim().split("\n").pop()!);
};

describe("ramp memory readings", () => {
  it("heapNow counts ArrayBuffer memory", () => {
    const grew = inChild(`
      const before = heapNow();
      const held = new Uint8Array(64 * 2 ** 20).fill(1);
      return heapNow() - before + held[0] - 1;
    `);
    expect(grew).toBeGreaterThanOrEqual(60);
  });

  it("operation reports the peak memory the operation added", () => {
    const result = inChild(`
      return operation(async () => {
        let transient = new Uint8Array(64 * 2 ** 20).fill(1);
        await sleep(40);
        const first = transient[0];
        transient = null;
        return first;
      });
    `) as { value: number; ms: number; opHeapMB: number; opRssMB: number };
    expect(result.value).toBe(1);
    expect(result.ms).toBeGreaterThanOrEqual(39);
    expect(result.opHeapMB).toBeGreaterThanOrEqual(60);
    expect(result.opRssMB).toBeGreaterThan(0);
  });
});
