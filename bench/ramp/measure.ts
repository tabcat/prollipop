import type { Ramp, Step, StepResult } from "./types.js";

const MB = 2 ** 20;
const round = (n: number): number => Math.round(n * 10) / 10;

/**
 * The heap in use after a full GC (needs `--expose-gc`), in MB. Ramps call
 * it while the structures they measure are still alive.
 */
export const heapNow = (): number => {
  globalThis.gc?.();
  return round(process.memoryUsage().heapUsed / MB);
};

/**
 * Runs one step and adds memory readings: `heapMB` (from the ramp, or after
 * the step) and `rssMB`, the process's peak resident set size.
 */
export const measure = async (ramp: Ramp, step: Step): Promise<StepResult> => {
  const result = await ramp.run(step);
  const heapMB =
    typeof result["heapMB"] === "number" ? result["heapMB"] : heapNow();
  const rssMB = round(process.resourceUsage().maxRSS / 1024);
  return { ...result, ms: round(result.ms), heapMB, rssMB };
};
