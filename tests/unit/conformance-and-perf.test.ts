import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertCorrelatedMachines, verifyMachine } from "../../src/testing/index.js";
import {
  ALL_PRODUCTION_MACHINES,
  composerMachine,
  domainOrderMachine,
  issueStatusMachine,
  publishAttemptMachine,
  researchRunMachine,
  workspaceMachine,
} from "../fixtures/production-machines.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

describe("20-machine production conformance and K5 steady-state latency + heap bounds", () => {
  it("FSM-1 AC17: verifies all 20 production machines, passes correlation scanning, and meets K5 latency and heap bounds", async () => {
    expect(ALL_PRODUCTION_MACHINES).toHaveLength(20);

    for (const machine of ALL_PRODUCTION_MACHINES) {
      const report = verifyMachine(machine);
      expect(report.violations).toEqual([]);
    }

    const scanSummary = await assertCorrelatedMachines({
      rootDir: join(ROOT, "tests", "fixtures"),
    });
    expect(scanSummary).toEqual({
      checkedFiles: 1,
      checkedMachines: 20,
    });

    // Spot-check lifecycle transitions across BrainGrid, Plansmith, and Radial machines with zero casts
    expect(
      workspaceMachine.transition("PUBLISHING", "DEPLOY_READY", {
        workspaceId: "ws-kernos-1",
        hasActivePreview: true,
      }),
    ).toEqual({
      ok: true,
      from: "PUBLISHING",
      event: "DEPLOY_READY",
      to: "BUILDING",
      effects: ["TRIGGER_EDGE_BUILD"],
    });

    expect(
      publishAttemptMachine.transition("DEPLOY_TRIGGERED", "BUILD_FAILED", {
        attemptId: "att-1",
        workspaceId: "ws-1",
        retries: 1,
      }),
    ).toMatchObject({ ok: true, to: "QUEUED", effects: ["SCHEDULE_RETRY"] });

    expect(
      domainOrderMachine.transition(
        "REGISTERING",
        "ORDER_FAILED",
        { orderId: "ord-1", domainName: "kernos.example" },
        { code: "REGISTRAR_UNAVAILABLE" },
      ),
    ).toMatchObject({ ok: true, to: "ORDER_CANCELLED" });

    expect(
      composerMachine.transition("DIRTY", "SUBMIT", {
        composerId: "cmp-1",
        hasText: true,
      }),
    ).toMatchObject({ ok: true, to: "SUBMITTING" });

    expect(
      issueStatusMachine.transition("IN_REVIEW", "COMPLETE_ISSUE", {
        issueIdentifier: "FSM-1",
        prMerged: true,
      }),
    ).toMatchObject({ ok: true, to: "DONE", effects: ["CLOSE_LINKED_BRANCH"] });

    expect(typeof globalThis.gc).toBe("function");
    const runGc = globalThis.gc as () => void;

    const benchCtx = Object.freeze({ runId: "run-k5", synthAttempts: 0 });

    // Warmup JIT compiler
    for (let i = 0; i < 50_000; i++) {
      researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx);
      researchRunMachine.transition("RUNNING", "ALL_PROVIDERS_DONE", benchCtx);
    }

    runGc();
    runGc();
    const heapBefore = process.memoryUsage().heapUsed;

    const iterations = 1_000_000;
    let checksum = 0;

    // 1. Direct 1,000,000-transition average latency check (R11 + K5)
    const singleRunStartNs = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) {
      const res = researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx);
      if (res.ok) checksum += 1;
    }
    const singleRunAvgNs = Number(process.hrtime.bigint() - singleRunStartNs) / iterations;

    // 2. 5-sample median + forced-GC heap retention check
    const nsSamples: number[] = [];
    for (let sample = 0; sample < 5; sample++) {
      const startNs = process.hrtime.bigint();
      for (let i = 0; i < iterations; i++) {
        const res = researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx);
        if (res.ok) checksum += 1;
      }
      const elapsedNs = Number(process.hrtime.bigint() - startNs);
      nsSamples.push(elapsedNs / iterations);
    }
    nsSamples.sort((a, b) => a - b);

    runGc();
    runGc();
    const heapAfter = process.memoryUsage().heapUsed;

    expect(checksum).toBe(iterations * 6);
    const nsPerOp = nsSamples[2] ?? nsSamples[0] ?? 0;
    const heapDeltaBytes = heapAfter - heapBefore;

    expect(singleRunAvgNs).toBeLessThanOrEqual(250);
    expect(nsPerOp).toBeLessThanOrEqual(250);
    expect(heapDeltaBytes).toBeLessThanOrEqual(65_536);
  });
});
