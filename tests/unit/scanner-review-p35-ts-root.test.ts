import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { scanCorrelatedMachines } from "../../src/testing/index.js";

function linkBrainfsm(target: string, nodeModulesDir: string): void {
  mkdirSync(join(nodeModulesDir, "@braingridai"), { recursive: true });
  symlinkSync(target, join(nodeModulesDir, "@braingridai", "brainfsm"));
}

// Its own file, so no earlier test has loaded `typescript` in this worker.
const REPO = process.cwd();
const SCRATCH_BASE = join(REPO, ".context", "scanner-review-p35-ts-root");

describe("review pass 35: typescript resolution", () => {
  afterAll(() => {
    process.chdir(REPO);
    rmSync(SCRATCH_BASE, { recursive: true, force: true });
  });

  it("resolves typescript from the scanned root when the working directory cannot", async () => {
    mkdirSync(SCRATCH_BASE, { recursive: true });
    const caseDir = mkdtempSync(join(SCRATCH_BASE, "case-"));
    writeFileSync(
      join(caseDir, "machine.cjs"),
      `require("./h.ts")\nconst { defineMachine } = require("@braingridai/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
      "utf8",
    );
    writeFileSync(join(caseDir, "h.ts"), "export const n: number = 1\n", "utf8");
    mkdirSync(join(caseDir, "node_modules"), { recursive: true });
    linkBrainfsm(REPO, join(caseDir, "node_modules"));
    const outside = mkdtempSync(join(tmpdir(), "brainfsm-p35-cwd-"));
    process.chdir(outside);
    try {
      const res = await scanCorrelatedMachines({ rootDir: caseDir });
      expect(res.offences.map((o) => o.reason)).toEqual([]);
    } finally {
      process.chdir(REPO);
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
