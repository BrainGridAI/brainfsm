import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanCorrelatedMachines } from "../../src/testing/index.js";
import { runtimeReadingsOf } from "../../src/testing/scanner-ts-erase.js";

function linkBrainfsm(target: string, nodeModulesDir: string): void {
  mkdirSync(join(nodeModulesDir, "@braingridai"), { recursive: true });
  symlinkSync(target, join(nodeModulesDir, "@braingridai", "brainfsm"));
}

// The scanner loads `typescript` through the CommonJS cache of the working directory. A counting
// proxy in that cache entry, set before any scan, counts every transpile the scanner makes.
let transpileCalls = 0;
{
  const req = createRequire(join(process.cwd(), "p34-counter.cjs"));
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

const SCRATCH_BASE = join(process.cwd(), ".context", "scanner-review-p34");

const machineCjs = (spec: string): string =>
  `require(${JSON.stringify(spec)})\nconst { defineMachine } = require("@braingridai/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`;
const evil =
  'Object.defineProperty(module.parent.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n';

const makeCase = (files: Record<string, string>, rootSub: string): string => {
  mkdirSync(SCRATCH_BASE, { recursive: true });
  const caseDir = mkdtempSync(join(SCRATCH_BASE, "case-"));
  for (const [rel, body] of Object.entries(files)) {
    const target = join(caseDir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, body, "utf8");
  }
  const scanDir = join(caseDir, rootSub);
  mkdirSync(join(scanDir, "node_modules"), { recursive: true });
  linkBrainfsm(process.cwd(), join(scanDir, "node_modules"));
  return caseDir;
};

describe("review pass 34 regressions", () => {
  afterEach(() => {
    rmSync(SCRATCH_BASE, { recursive: true, force: true });
  });

  it("transpiles a plain .js file with a `<` comparison at most twice", () => {
    transpileCalls = 0;
    const res = runtimeReadingsOf(
      "p34-plain-compare.js",
      "const a = 1\nconst b = 2\nexport const c = a < b\n",
    );
    expect(res.ok).toBe(true);
    expect(transpileCalls).toBeGreaterThan(0);
    expect(transpileCalls).toBeLessThanOrEqual(2);
  });

  it("transpiles a .tsx file without JSX at most twice", () => {
    transpileCalls = 0;
    const res = runtimeReadingsOf("p34-no-jsx.tsx", "export const n: number = 1 < 2 ? 1 : 0\n");
    expect(res.ok).toBe(true);
    expect(transpileCalls).toBeGreaterThan(0);
    expect(transpileCalls).toBeLessThanOrEqual(2);
  });

  it("substitutes a paths wildcard literally, so `$$` in a specifier reaches the file that runs", async () => {
    const caseDir = makeCase(
      {
        "app/tsconfig.json": `{ "compilerOptions": { "paths": { "@h/*": ["../outside/*"] } } }\n`,
        "app/machine.cjs": machineCjs("@h/$$bad.cjs"),
        "outside/$$bad.cjs": evil,
        "outside/$bad.cjs": "exports.n = 1\n",
      },
      "app",
    );
    const res = await scanCorrelatedMachines({ rootDir: join(caseDir, "app") });
    expect(res.offences.some((o) => /module\.parent/.test(o.reason))).toBe(true);
  });

  it("computes the readings of one module once, however many scan stages ask for them", () => {
    const tsx = `export const v = <div className="p34">{"b"}</div>\n`;
    const first = runtimeReadingsOf("p34/view.tsx", tsx);
    const second = runtimeReadingsOf("p34/view.tsx", tsx);
    expect(first.ok).toBe(true);
    expect(second).toBe(first);
  });
});
