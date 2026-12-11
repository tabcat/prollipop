import { LevelBlockstore } from "blockstore-level";
import { rmSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempLevel {
  store: LevelBlockstore;
  path: string;
  /**
   * Closes the store and removes its directory.
   */
  close(): Promise<void>;
  /**
   * Closes the store and moves its directory to `dest`, which is kept.
   */
  keepAs(dest: string): Promise<void>;
}

/**
 * When set, temp stores are made under this directory instead of the OS temp
 * dir (the bench run's global setup sets it and removes it at the end).
 */
export const TEMP_ROOT_ENV = "PROLLIPOP_BENCH_TMP";

// Benchmark runners do not always run teardown hooks, so any directory still
// open when the process exits is removed then.
const open = new Set<string>();
let hooked = false;
const removeOpen = (): void => {
  for (const path of open) rmSync(path, { recursive: true, force: true });
  open.clear();
};

/**
 * An open LevelDB blockstore in a new temp directory, removed on close or
 * when the process exits.
 */
export const tempLevel = async (): Promise<TempLevel> => {
  const root = process.env[TEMP_ROOT_ENV] ?? tmpdir();
  const path = await mkdtemp(join(root, "prollipop-bench-"));
  open.add(path);
  if (!hooked) {
    hooked = true;
    process.once("exit", removeOpen);
  }
  const store = new LevelBlockstore(path);
  await store.open();
  return {
    store,
    path,
    close: async () => {
      try {
        await store.close();
      } finally {
        await rm(path, { recursive: true, force: true });
        open.delete(path);
      }
    },
    keepAs: async (dest) => {
      await store.close();
      await rename(path, dest);
      open.delete(path);
    },
  };
};
