import { defineConfig } from "vitest/config";
import { generateChangelogIndex } from "./scripts/gen-changelog-index.mjs";

/**
 * The changelog's entry list is GENERATED and gitignored. `pnpm type-check` and every
 * `pnpm changelog` command generate it, but a test run alone does not, so it is generated here
 * too, on load. Lenient:
 * a misnamed entry file is skipped with a warning instead of taking down every test;
 * `tests/unit/changelog-index.test.ts` still fails on it.
 */
generateChangelogIndex({ lenient: true });

export default defineConfig({
  test: {
    passWithNoTests: false,
    // The kit gives each check of a check run its worker budget; with none, vitest picks.
    maxWorkers: Number(process.env.KIT_TEST_WORKERS) || undefined,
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
