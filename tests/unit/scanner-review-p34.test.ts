import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanCorrelatedMachines } from "../../src/testing/index.js";
import { runtimeReadingsOf } from "../../src/testing/scanner-ts-erase.js";

const SCRATCH_BASE = join(process.cwd(), ".context", "scanner-review-p34");

const machineCjs = (spec: string): string =>
  `require(${JSON.stringify(spec)})\nconst { defineMachine } = require("brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`;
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
  symlinkSync(process.cwd(), join(scanDir, "node_modules", "brainfsm"));
  return caseDir;
};

describe("review pass 34 regressions", () => {
  afterEach(() => {
    rmSync(SCRATCH_BASE, { recursive: true, force: true });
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
