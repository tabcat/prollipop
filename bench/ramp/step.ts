/**
 * One ramp step, run by the driver in its own process:
 *
 *   node --expose-gc dist/bench/ramp/step.js <ramp> --list
 *   node --expose-gc dist/bench/ramp/step.js <ramp> '<step json>'
 */

import { measure } from "./measure.js";
import { ramps } from "./ramps.js";

const [name, arg] = process.argv.slice(2);
const ramp = name == null ? undefined : ramps[name];
if (ramp == null) {
  throw new Error(
    `unknown ramp ${name}; one of ${Object.keys(ramps).join(", ")}`,
  );
}

if (arg === "--list") {
  const { steps, grid, killAfterMs } = ramp;
  console.log(JSON.stringify({ steps, grid, killAfterMs }));
} else {
  const result = await measure(ramp, JSON.parse(arg ?? "{}"));
  console.log("RESULT " + JSON.stringify(result));
}
// exit now so open handles do not hold the step open, and temp stores are
// removed by their exit hook
process.exit(0);
