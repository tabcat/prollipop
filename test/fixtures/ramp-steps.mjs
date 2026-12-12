// A stand-in step script for the ramp driver tests.
const [ramp, arg] = process.argv.slice(2);
const steps = {
  time: [{ n: 1 }, { n: 2 }, { sleep: 5000 }, { n: 4 }],
  heap: [{ n: 1 }, { alloc: true }, { n: 3 }],
  rss: [{ n: 1 }, { rss: 9000 }, { n: 3 }],
  // a step whose setup peaked high but whose operation stayed low
  "op-rss": [{ n: 1 }, { rss: 9000, opRss: 100 }, { n: 3 }],
  slow: [{ n: 1 }, { ms: 70_000 }, { n: 3 }],
  fail: [{ n: 1 }, { fail: true }, { n: 3 }],
  // the kernel's out-of-memory killer ends a process with SIGKILL and no message
  "oom-kill": [{ n: 1 }, { sigkill: true }, { n: 3 }],
  tmp: [{ record: process.env.RAMP_TEST_RECORD, sleep: 5000 }],
  grid: { grid: true, steps: [{ n: 1 }, { ms: 70_000 }, { n: 3 }] },
};
if (arg === "--list") {
  console.log(JSON.stringify(steps[ramp]));
  process.exit(0);
}
const step = JSON.parse(arg);
if (step.record) {
  if (process.env.PROLLIPOP_BENCH_TMP == null) {
    throw new Error("PROLLIPOP_BENCH_TMP is not set");
  }
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const root = process.env.PROLLIPOP_BENCH_TMP;
  mkdirSync(`${root}/store`, { recursive: true });
  writeFileSync(step.record, root);
}
if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep));
if (step.alloc) {
  const a = [];
  for (;;) a.push(new Array(1e6).fill(1));
}
if (step.sigkill) process.kill(process.pid, "SIGKILL");
if (step.fail) throw new Error("step failed on purpose");
console.log("noise before the result");
console.log(
  "RESULT " +
    JSON.stringify({
      ms: step.ms ?? step.n ?? 0,
      rssMB: step.rss ?? 50,
      ...(step.opRss != null ? { opRssMB: step.opRss } : {}),
    }),
);
