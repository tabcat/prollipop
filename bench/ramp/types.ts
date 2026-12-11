/**
 * What one ramp step measured. `ms` is the timed operation only; setup is
 * reported separately as `setupMs` when a step has any. `rssMB` is the
 * process's peak (setup included); `opRssMB` and `opHeapMB`, when a step
 * reports them, are sampled during the timed operation only.
 */
export interface StepResult {
  ms: number;
  rssMB: number;
  opRssMB?: number;
  opHeapMB?: number;
  [key: string]: unknown;
}

export type Step = Record<string, unknown>;

/**
 * A ramp grows one dimension: `steps` in order, each run in its own process.
 */
export interface Ramp {
  steps: Step[];
  /**
   * Run every step instead of stopping at the first one over a limit.
   */
  grid?: boolean;
  /**
   * Kill a step's process after this long (defaults to the driver's).
   */
  killAfterMs?: number;
  run(step: Step): Promise<{ ms: number; [key: string]: unknown }>;
}

/**
 * One JSON line of a ramp's output.
 */
export interface Line {
  ramp: string;
  step: Step;
  result?: StepResult;
  over?: "time" | "memory";
  error?: string;
}
