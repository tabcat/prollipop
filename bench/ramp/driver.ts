import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TEMP_ROOT_ENV } from "../helpers/level.js";
import type { Line, Step, StepResult } from "./types.js";

export const STEP_TIME_LIMIT_MS = 60_000;
export const RSS_LIMIT_MB = 8192;
export const KILL_AFTER_MS = 15 * 60_000;

export interface RunRampOptions {
  /**
   * A step whose timed operation took longer than this is over the limit.
   */
  timeoutMs?: number;
  /**
   * Kill a step's process after this long (a guard against hangs; setup such
   * as building a fixture counts here but not in `timeoutMs`). A killed step
   * is over the time limit.
   */
  killAfterMs?: number;
  /**
   * The child's `--max-old-space-size`.
   */
  maxOldSpaceMB?: number;
  /**
   * Stop after a step whose peak RSS during its operation (or, if it reports
   * none, in the whole step) is over this.
   */
  maxRssMB?: number;
  /**
   * Run at most this many steps.
   */
  maxSteps?: number;
  /**
   * Skip this many steps first.
   */
  skipSteps?: number;
  /**
   * Append each line as JSON to this file.
   */
  out?: string;
  /**
   * The step script: `<script> <ramp> --list` prints the steps as JSON
   * (an array, or `{ steps, grid?, killAfterMs? }`), `<script> <ramp> <step
   * json>` runs one and prints `RESULT <json>`. A grid ramp runs every step
   * instead of stopping at the first one over a limit.
   */
  script?: string;
  /**
   * Extra node flags for each step (for example `--cpu-prof`).
   */
  nodeFlags?: string[];
  /**
   * Called with each line as it is recorded.
   */
  onLine?: (line: Line) => void;
}

const defaultScript = (): string =>
  fileURLToPath(new URL("./step.js", import.meta.url));

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const run = (
  args: string[],
  timeoutMs: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Exit> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer =
      timeoutMs == null
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });

// V8 prints a heap error and aborts; the kernel's out-of-memory killer sends
// a SIGKILL with no message. A SIGKILL from the driver's own timer is handled
// before this check.
const outOfMemory = (exit: Exit): boolean =>
  /heap out of memory|Reached heap limit|ERR_MEMORY|Allocation failed/.test(
    exit.stderr,
  ) ||
  exit.signal === "SIGABRT" ||
  exit.signal === "SIGKILL";

const lastError = (stderr: string): string => {
  const lines = stderr.trim().split("\n");
  const error = lines.find((l) => /Error/.test(l));
  return (error ?? lines.slice(-5).join("\n")).trim();
};

/**
 * Runs a ramp's steps in order, each in its own Node process with
 * `--expose-gc`, and stops after the first step over a limit or failing.
 */
export async function runRamp(
  ramp: string,
  options: RunRampOptions = {},
): Promise<Line[]> {
  const script = options.script ?? defaultScript();
  const timeoutMs = options.timeoutMs ?? STEP_TIME_LIMIT_MS;
  const maxRssMB = options.maxRssMB ?? RSS_LIMIT_MB;
  const maxOldSpaceMB = options.maxOldSpaceMB ?? RSS_LIMIT_MB;

  const listed = await run([script, ramp, "--list"], undefined);
  if (listed.code !== 0) {
    throw new Error(
      `cannot list steps of ${ramp}: ${lastError(listed.stderr)}`,
    );
  }
  const listing = JSON.parse(listed.stdout.trim()) as
    | Step[]
    | { steps: Step[]; grid?: boolean; killAfterMs?: number };
  const { steps, grid, killAfterMs } = Array.isArray(listing)
    ? { steps: listing, grid: false, killAfterMs: undefined }
    : listing;
  const killAfter = options.killAfterMs ?? killAfterMs ?? KILL_AFTER_MS;
  if (options.out != null)
    await mkdir(dirname(options.out), { recursive: true });

  const lines: Line[] = [];
  const record = async (line: Line): Promise<void> => {
    lines.push(line);
    options.onLine?.(line);
    if (options.out != null) {
      await appendFile(options.out, JSON.stringify(line) + "\n");
    }
  };

  const first = options.skipSteps ?? 0;
  const last = first + (options.maxSteps ?? steps.length);
  for (const step of steps.slice(first, last)) {
    // each step's temp stores go under its own dir, removed here even when
    // the step was killed and could not clean up
    const stepTmp = await mkdtemp(join(tmpdir(), "prollipop-bench-step-"));
    let exit: Exit;
    try {
      exit = await run(
        [
          "--expose-gc",
          `--max-old-space-size=${maxOldSpaceMB}`,
          ...(options.nodeFlags ?? []),
          script,
          ramp,
          JSON.stringify(step),
        ],
        killAfter,
        { ...process.env, [TEMP_ROOT_ENV]: stepTmp },
      );
    } finally {
      await rm(stepTmp, { recursive: true, force: true });
    }

    if (exit.timedOut) {
      await record({ ramp, step, over: "time" });
      if (grid) continue;
      break;
    }
    if (exit.code !== 0) {
      if (outOfMemory(exit)) {
        await record({ ramp, step, over: "memory" });
        if (grid) continue;
      } else {
        await record({ ramp, step, error: lastError(exit.stderr) });
      }
      break;
    }

    const resultLine = exit.stdout
      .split("\n")
      .reverse()
      .find((l) => l.startsWith("RESULT "));
    if (resultLine == null) {
      await record({ ramp, step, error: "step printed no RESULT line" });
      break;
    }
    const result = JSON.parse(resultLine.slice("RESULT ".length)) as StepResult;
    // the operation's own peak when the step reports it, so setup that
    // peaked higher does not count against the operation
    const rssMB = result.opRssMB ?? result.rssMB;
    const over =
      result.ms > timeoutMs ? "time" : rssMB > maxRssMB ? "memory" : undefined;
    await record(
      over == null ? { ramp, step, result } : { ramp, step, result, over },
    );
    if (over != null && !grid) break;
  }

  return lines;
}
