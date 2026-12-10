import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    passWithNoTests: false,
    execArgv: ["--expose-gc"],
    benchmark: {
      include: ["tests/bench/**/*.bench.ts"],
      exclude: ["**/node_modules/**", "**/dist/**"],
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["src/**/*.test.ts", "tests/unit/**/*.test.ts"],
          exclude: ["tests/integration/**", "tests/bench/**", "**/node_modules/**", "**/dist/**"],
          environment: "node",
          fileParallelism: false,
          execArgv: ["--expose-gc"],
          testTimeout: 15_000,
          hookTimeout: 15_000,
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
