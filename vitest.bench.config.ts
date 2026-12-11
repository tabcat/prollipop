import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    benchmark: {
      include: ["bench/**/*.bench.ts"],
    },
    // one temp dir per run for LevelDB stores, removed when the run ends
    // (bench workers can exit without running teardown hooks)
    globalSetup: ["bench/helpers/global-setup.ts"],
  },
});
