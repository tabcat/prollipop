import type { Ramp, Step, StepResult } from "./types.js";

const MB = 2 ** 20;
const round = (n: number): number => Math.round(n * 10) / 10;

const inUse = (): number => {
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
};

/**
 * JS heap plus ArrayBuffer memory in use after a full GC (needs
 * `--expose-gc`), in MB. Ramps call it while what they measure is alive.
 */
export const heapNow = (): number => {
  globalThis.gc?.();
  return round(inUse() / MB);
};

export interface Operation<T> {
  value: T;
  ms: number;
  /**
   * Peak JS heap plus ArrayBuffer memory the operation added over what was
   * in use when it started, sampled while it ran.
   */
  opHeapMB: number;
  /**
   * Peak resident set size sampled while the operation ran.
   */
  opRssMB: number;
}

const SAMPLE_MS = 5;

/**
 * Times `fn` and samples memory while it runs, so setup before it is not
 * counted. Sampling runs between the operation's awaits; a long synchronous
 * stretch is seen at its end.
 */
export const operation = async <T>(
  fn: () => Promise<T>,
): Promise<Operation<T>> => {
  globalThis.gc?.();
  const base = inUse();
  let peak = base;
  let peakRss = process.memoryUsage().rss;
  const sample = (): void => {
    peak = Math.max(peak, inUse());
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  };
  const timer = setInterval(sample, SAMPLE_MS);
  const start = performance.now();
  try {
    const value = await fn();
    const ms = performance.now() - start;
    sample();
    return {
      value,
      ms,
      opHeapMB: round((peak - base) / MB),
      opRssMB: round(peakRss / MB),
    };
  } finally {
    clearInterval(timer);
  }
};

/**
 * Runs one step and adds `rssMB`, the process's peak resident set size
 * (setup included).
 */
export const measure = async (ramp: Ramp, step: Step): Promise<StepResult> => {
  const result = await ramp.run(step);
  const rssMB = round(process.resourceUsage().maxRSS / 1024);
  return { ...result, ms: round(result.ms), rssMB };
};
