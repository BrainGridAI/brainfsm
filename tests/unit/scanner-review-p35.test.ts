import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runtimeReadingsOf } from "../../src/testing/scanner-ts-erase.js";

const REPO = process.cwd();
const SCRATCH_BASE = join(REPO, ".context", "scanner-review-p35");

// The scanner loads `typescript` through the CommonJS cache. A counting proxy in that cache entry,
// set before any scan, counts every transpile the scanner makes.
let transpileCalls = 0;
{
  const req = createRequire(join(REPO, "p35-counter.cjs"));
  const tsPath = req.resolve("typescript");
  const real = req("typescript") as Record<string, unknown>;
  const entry = req.cache[tsPath];
  if (entry) {
    entry.exports = new Proxy(real, {
      get(target, key) {
        const value = target[key as string];
        if (key === "transpileModule" && typeof value === "function") {
          return (...args: unknown[]) => {
            transpileCalls++;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return value;
      },
    });
  }
}

describe("review pass 35 regressions", () => {
  afterAll(() => {
    process.chdir(REPO);
    rmSync(SCRATCH_BASE, { recursive: true, force: true });
  });

  it("keeps an earlier module's readings cached after more than 256 other modules", () => {
    const first = runtimeReadingsOf("p35-lru/first.ts", "export const first: number = 1\n");
    for (let i = 0; i < 300; i++) {
      runtimeReadingsOf(`p35-lru/m${i}.ts`, `export const v${i}: number = ${i}\n`);
    }
    expect(runtimeReadingsOf("p35-lru/first.ts", "export const first: number = 1\n")).toBe(first);
  });

  it("transpiles a .jsx file without JSX at most twice", () => {
    transpileCalls = 0;
    const res = runtimeReadingsOf("p35-no-jsx.jsx", "export const n = 1 < 2 ? 1 : 0\n");
    expect(res.ok).toBe(true);
    expect(transpileCalls).toBeGreaterThan(0);
    expect(transpileCalls).toBeLessThanOrEqual(2);
  });
});
