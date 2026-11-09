import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A Postgres test creates and drops its own database.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
