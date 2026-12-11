/**
 * Summarizes V8 CPU profiles (from `node --cpu-prof`): self time per
 * function and per file.
 *
 *   node dist/bench/profile-top.js <file.cpuprofile> [--top n]
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

interface CallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
}

interface ProfileNode {
  id: number;
  callFrame: CallFrame;
}

export interface CpuProfile {
  nodes: ProfileNode[];
  samples: number[];
  timeDeltas: number[];
}

const selfMicros = (profile: CpuProfile): Map<number, number> => {
  const self = new Map<number, number>();
  profile.samples.forEach((id, i) => {
    self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0));
  });
  return self;
};

const nameOf = ({ functionName, url, lineNumber }: CallFrame): string => {
  const fn = functionName === "" ? "(anonymous)" : functionName;
  return url === "" ? fn : `${fn} ${basename(url)}:${lineNumber + 1}`;
};

const sum = (
  profile: CpuProfile,
  keyOf: (frame: CallFrame) => string,
): { key: string; ms: number; share: number }[] => {
  const self = selfMicros(profile);
  const total = [...self.values()].reduce((a, b) => a + b, 0);
  const byKey = new Map<string, number>();
  for (const node of profile.nodes) {
    const micros = self.get(node.id) ?? 0;
    if (micros === 0) continue;
    const key = keyOf(node.callFrame);
    byKey.set(key, (byKey.get(key) ?? 0) + micros);
  }
  return [...byKey.entries()]
    .map(([key, micros]) => ({ key, ms: micros / 1000, share: micros / total }))
    .sort((a, b) => b.ms - a.ms);
};

/**
 * The `n` functions with the most self time.
 */
export const topSelf = (
  profile: CpuProfile,
  n: number,
): { name: string; ms: number; share: number }[] =>
  sum(profile, nameOf)
    .slice(0, n)
    .map(({ key, ms, share }) => ({ name: key, ms, share }));

/**
 * Self time per script file.
 */
export const selfByFile = (
  profile: CpuProfile,
): { file: string; ms: number; share: number }[] =>
  sum(profile, (f) => f.url || "(native)").map(({ key, ms, share }) => ({
    file: key,
    ms,
    share,
  }));

const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const t = args.indexOf("--top");
  const top = t >= 0 ? Number(args.splice(t, 2)[1]) : 25;
  for (const file of args) {
    const profile = JSON.parse(await readFile(file, "utf8")) as CpuProfile;
    console.log(`### ${basename(file)}\n`);
    console.log("| self ms | share | function |\n| ---: | ---: | --- |");
    for (const { name, ms, share } of topSelf(profile, top)) {
      console.log(`| ${ms.toFixed(0)} | ${percent(share)} | ${name} |`);
    }
    console.log("\n| self ms | share | file |\n| ---: | ---: | --- |");
    for (const { file: f, ms, share } of selfByFile(profile).slice(0, 15)) {
      console.log(`| ${ms.toFixed(0)} | ${percent(share)} | ${f} |`);
    }
    console.log();
  }
};

if (
  process.argv[1] != null &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
