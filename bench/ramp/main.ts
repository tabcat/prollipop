/**
 * Runs ramps: node dist/bench/ramp/main.js [ramp ...] [--out dir]
 *   [--max-steps n] [--skip-steps n] [--cpu-prof dir] [--keep-fixtures]
 *
 * With no ramp names it runs them all. Each ramp writes <out>/<ramp>.jsonl.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { runRamp } from "./driver.js";
import { fixtureRoot } from "./fixtures.js";
import { ramps } from "./ramps.js";
import type { Line } from "./types.js";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};
const keepFixtures = args.includes("--keep-fixtures");
if (keepFixtures) args.splice(args.indexOf("--keep-fixtures"), 1);
const out = flag("--out") ?? "bench-results";
const maxSteps = flag("--max-steps");
const skipSteps = flag("--skip-steps");
const cpuProf = flag("--cpu-prof");
const names = args.length > 0 ? args : Object.keys(ramps);

const show = (line: Line): string => {
  const { step, result, over, error } = line;
  const fields = result
    ? Object.entries(result)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")
    : "";
  const status = error ? `error: ${error}` : over ? `OVER ${over}` : "ok";
  return `  ${JSON.stringify(step)} ${status} ${fields}`;
};

try {
  for (const name of names) {
    console.log(name);
    await runRamp(name, {
      out: join(out, `${name}.jsonl`),
      ...(maxSteps != null ? { maxSteps: Number(maxSteps) } : {}),
      ...(skipSteps != null ? { skipSteps: Number(skipSteps) } : {}),
      ...(cpuProf != null
        ? { nodeFlags: ["--cpu-prof", `--cpu-prof-dir=${cpuProf}`] }
        : {}),
      onLine: (line) => console.log(show(line)),
    });
  }
} finally {
  if (!keepFixtures) await rm(fixtureRoot(), { recursive: true, force: true });
}
