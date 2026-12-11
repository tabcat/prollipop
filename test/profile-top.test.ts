/**
 * The profile summarizer adds up self time per function and per file from a
 * V8 .cpuprofile.
 */

import { describe, expect, it } from "vitest";
import { selfByFile, topSelf } from "../bench/profile-top.js";

const frame = (functionName: string, url: string, lineNumber: number) => ({
  functionName,
  url,
  lineNumber,
  columnNumber: 0,
  scriptId: "1",
});

// root -> a (3 hits) -> b (1 hit); root -> a again (2 hits) on the same line
const profile = {
  nodes: [
    {
      id: 1,
      callFrame: frame("(root)", "", -1),
      hitCount: 0,
      children: [2, 4],
    },
    {
      id: 2,
      callFrame: frame("a", "file:///x/a.js", 9),
      hitCount: 3,
      children: [3],
    },
    { id: 3, callFrame: frame("b", "file:///x/b.js", 4), hitCount: 1 },
    { id: 4, callFrame: frame("a", "file:///x/a.js", 9), hitCount: 2 },
  ],
  startTime: 0,
  endTime: 6000,
  samples: [2, 2, 2, 3, 4, 4],
  timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000],
};

describe("profile summary", () => {
  it("adds self time per function across nodes", () => {
    const top = topSelf(profile, 10);
    expect(top.map((t) => [t.name, t.ms, t.share])).toEqual([
      ["a a.js:10", 5, 5 / 6],
      ["b b.js:5", 1, 1 / 6],
    ]);
  });

  it("limits to the top n", () => {
    expect(topSelf(profile, 1).length).toBe(1);
  });

  it("adds self time per file", () => {
    expect(selfByFile(profile)).toEqual([
      { file: "file:///x/a.js", ms: 5, share: 5 / 6 },
      { file: "file:///x/b.js", ms: 1, share: 1 / 6 },
    ]);
  });
});
