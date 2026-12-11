import { LevelBlockstore } from "blockstore-level";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempLevel {
  store: LevelBlockstore;
  path: string;
  /**
   * Closes the store and removes its directory.
   */
  close(): Promise<void>;
}

/**
 * An open LevelDB blockstore in a new temp directory.
 */
export const tempLevel = async (): Promise<TempLevel> => {
  const path = await mkdtemp(join(tmpdir(), "prollipop-bench-"));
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
      }
    },
  };
};
