import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A check run of the kit gives each check its vitest worker budget in KIT_TEST_WORKERS. The root
 * `test` block of vitest.config.ts takes it as `maxWorkers`, an upper limit. Both projects keep
 * `fileParallelism: false`, so each runs its files on 1 worker, which is at or below every budget.
 */
async function loadConfig(budget: string | undefined) {
  vi.resetModules();
  // `undefined` removes the variable, so the no-budget case runs with it unset, not empty.
  vi.stubEnv("KIT_TEST_WORKERS", budget);
  const loaded = await import("../../vitest.config.js");
  const test = (loaded.default as { test?: Record<string, unknown> }).test;
  if (!test) throw new Error("vitest.config.ts has no test block");
  return test;
}

describe("vitest worker budget of the kit", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("takes KIT_TEST_WORKERS as the upper limit of workers", async () => {
    const test = await loadConfig("3");
    expect(test.maxWorkers).toBe(3);
  });

  it("leaves the choice to vitest when the kit gives no budget", async () => {
    const test = await loadConfig(undefined);
    expect("KIT_TEST_WORKERS" in process.env).toBe(false);
    expect(test.maxWorkers).toBeUndefined();
  });

  it("keeps every project serial, so no project starts more than 1 worker", async () => {
    const test = await loadConfig("4");
    const projects = test.projects as Array<{ test: { name: string; fileParallelism?: boolean } }>;
    expect(projects.map((p) => p.test.name)).toEqual(["unit", "integration"]);
    for (const project of projects) expect(project.test.fileParallelism).toBe(false);
  });
});
