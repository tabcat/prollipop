/**
 * The ramp driver runs each step in its own process and stops at the first
 * step over a limit: a step killed at the time limit, a step that runs out
 * of heap or is killed by the kernel's out-of-memory killer, or a result over
 * the time or RSS limit.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runRamp } from "../bench/ramp/driver.js";

const script = fileURLToPath(
  new URL("./fixtures/ramp-steps.mjs", import.meta.url),
);

describe("runRamp", () => {
  it("kills a step at the time limit and stops", async () => {
    const lines = await runRamp("time", { script, killAfterMs: 1000 });
    expect(lines.map((l) => l.result?.ms ?? l.over)).toEqual([1, 2, "time"]);
    expect(lines[2]!.step).toEqual({ sleep: 5000 });
  }, 20_000);

  it("records a step that runs out of heap and stops", async () => {
    const lines = await runRamp("heap", { script, maxOldSpaceMB: 64 });
    expect(lines.map((l) => l.result?.ms ?? l.over)).toEqual([1, "memory"]);
  }, 20_000);

  it("records a step killed by a SIGKILL it did not send as over memory", async () => {
    const lines = await runRamp("oom-kill", { script });
    expect(lines.map((l) => l.result?.ms ?? l.over ?? l.error)).toEqual([
      1,
      "memory",
    ]);
  }, 20_000);

  it("stops after a result over the RSS limit", async () => {
    const lines = await runRamp("rss", { script });
    expect(lines.map((l) => l.over ?? "ok")).toEqual(["ok", "memory"]);
    expect(lines[1]!.result?.rssMB).toBe(9000);
  }, 20_000);

  it("judges memory on the operation's peak when a step reports it", async () => {
    const lines = await runRamp("op-rss", { script });
    expect(lines.map((l) => l.over ?? "ok")).toEqual(["ok", "ok", "ok"]);
  }, 20_000);

  it("stops after a result over the time limit", async () => {
    const lines = await runRamp("slow", { script });
    expect(lines.map((l) => l.over ?? "ok")).toEqual(["ok", "time"]);
  }, 20_000);

  it("a grid ramp runs every step", async () => {
    const lines = await runRamp("grid", { script });
    expect(lines.map((l) => l.over ?? "ok")).toEqual(["ok", "time", "ok"]);
  }, 20_000);

  it("records a failing step and stops", async () => {
    const lines = await runRamp("fail", { script });
    expect(lines.length).toBe(2);
    expect(lines[1]!.error).toContain("step failed on purpose");
  }, 20_000);

  it("skips the first skipSteps steps", async () => {
    const lines = await runRamp("time", { script, skipSteps: 1, maxSteps: 1 });
    expect(lines.map((l) => l.step)).toEqual([{ n: 2 }]);
  }, 20_000);

  it("removes a killed step's temp dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramp-driver-"));
    const record = join(dir, "root.txt");
    process.env["RAMP_TEST_RECORD"] = record;
    try {
      const lines = await runRamp("tmp", { script, killAfterMs: 1000 });
      expect(lines.map((l) => l.over)).toEqual(["time"]);
      const root = await readFile(record, "utf8");
      expect(root).toContain("prollipop-bench-step-");
      expect(existsSync(root)).toBe(false);
    } finally {
      delete process.env["RAMP_TEST_RECORD"];
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("runs at most maxSteps steps and writes JSON lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ramp-driver-"));
    try {
      const out = join(dir, "time.jsonl");
      const lines = await runRamp("time", { script, maxSteps: 2, out });
      expect(lines.length).toBe(2);
      const written = (await readFile(out, "utf8")).trim().split("\n");
      expect(written.map((l) => JSON.parse(l))).toEqual(lines);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
