import { defineConfig } from "vitest/config";

// Integration tests talk to a real PostgreSQL. Files run one at a time.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
