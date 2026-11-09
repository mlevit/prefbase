import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each suite boots a real server and waits for /health.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
