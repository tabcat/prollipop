import { LevelBlockstore } from "blockstore-level";
import { CID } from "multiformats/cid";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBucketStore, loadTree } from "../../src/index.js";
import type { ProllyTree } from "../../src/interface.js";
import { tempLevel, type TempLevel } from "../helpers/level.js";
import {
  buildTree,
  hasherList,
  type BuildOptions,
} from "../helpers/workload.js";

/**
 * Where built trees are kept between the steps of a ramp run, so a 1M-entry
 * tree is built once. `main` removes it when the run ends.
 */
export const fixtureRoot = (): string =>
  process.env["PROLLIPOP_BENCH_FIXTURES"] ??
  join(tmpdir(), "prollipop-bench-fixtures");

type FixtureOptions = Omit<BuildOptions, "batch">;

const fixturePath = (n: number, o: FixtureOptions): string =>
  join(
    fixtureRoot(),
    `tree-${n}-a${o.average ?? 32}-k${o.keySize ?? 8}-v${o.valueSize ?? 32}`,
  );

/**
 * Keeps a tree built by {@link buildTree} in `tmp` as the fixture for `n`
 * entries, unless one exists already (then `tmp` is removed).
 */
export const saveFixture = async (
  tmp: TempLevel,
  tree: ProllyTree,
  n: number,
  options: FixtureOptions = {},
): Promise<void> => {
  const path = fixturePath(n, options);
  if (existsSync(`${path}.json`)) {
    await tmp.close();
    return;
  }
  await mkdir(fixtureRoot(), { recursive: true });
  await tmp.keepAs(path);
  // written last: its presence means the fixture is complete
  await writeFile(
    `${path}.json`,
    JSON.stringify({ root: tree.root.getAddressed().cid.toString() }),
  );
};

export interface Fixture {
  store: LevelBlockstore;
  tree: ProllyTree;
  close(): Promise<void>;
}

/**
 * Opens the fixture tree of `n` entries, building it first if needed. Never
 * write to its store; put an overlay over it.
 */
export const openFixture = async (
  n: number,
  options: FixtureOptions = {},
): Promise<Fixture> => {
  const path = fixturePath(n, options);
  if (!existsSync(`${path}.json`)) {
    const tmp = await tempLevel();
    const tree = await buildTree(tmp.store, n, { ...options, batch: 100_000 });
    await saveFixture(tmp, tree, n, options);
  }
  const { root } = JSON.parse(await readFile(`${path}.json`, "utf8"));
  const store = new LevelBlockstore(path);
  await store.open();
  const tree = await loadTree(
    createBucketStore(store, { hashers: hasherList }),
    CID.parse(root),
  );
  return { store, tree, close: () => store.close() };
};
