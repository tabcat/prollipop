import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // the build compiles tests into dist; run only the sources
    include: ["test/**/*.test.ts"],
    isolate: true,
    testTimeout: 5000,
  },
});
