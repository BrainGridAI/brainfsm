/**
 * FSM-39 R6: the package rules hold on the built tree. The core stays inside its gzip ceiling,
 * the package has no runtime dependency, and each test file this plan creates is on the guarded
 * list of the general-purpose words test. The lost writes of AC8 are checked for effects and
 * committed lines in tests/integration/runner-lost-write-reload.test.ts.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const K2 = 4352;

/** The .mjs files dist/index.mjs reaches through its relative imports. */
const closureOf = (entry: string, seen = new Set<string>()): string[] => {
  const abs = resolve(entry);
  if (seen.has(abs)) return [];
  seen.add(abs);
  const src = readFileSync(abs, "utf8");
  const files: string[] = [];
  const re = /(?:from|import)\s*(?:\(\s*)?['"](\.[^'"]+)['"]/g;
  for (let m = re.exec(src); m !== null; m = re.exec(src)) {
    files.push(...closureOf(resolve(dirname(abs), m[1] ?? ""), seen));
  }
  files.push(abs);
  return files;
};

/** The test files FSM-39 creates. */
const CREATED = [
  "tests/support/order-runner.ts",
  "tests/unit/runner-log-context.test.ts",
  "tests/integration/runner-log-context.test.ts",
  "tests/integration/runner-lost-write-reload.test.ts",
  "tests/unit/flow-expire-many.test.ts",
  "tests/unit/testing-settled.test.ts",
  "tests/unit/testing-settled-types.test.ts",
  "tests/unit/write-once-machine.test.ts",
  "tests/unit/package-rules-fsm-39.test.ts",
];

describe("FSM-39 R6: the package rules hold", () => {
  it("FSM-39 AC9: the core is at most 4,352 B gzipped, dependencies is empty, and each new test file is guarded", () => {
    const files = closureOf(join(ROOT, "dist", "index.mjs"));
    const text = files.map((f) => readFileSync(f, "utf8")).join("\n");
    expect(gzipSync(Buffer.from(text, "utf8"), { level: 9 }).byteLength).toBeLessThanOrEqual(K2);

    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);

    const guard = readFileSync(join(ROOT, "tests/unit/general-purpose-words.test.ts"), "utf8");
    for (const file of CREATED) expect(guard, file).toContain(`"${file}"`);
  });
});
