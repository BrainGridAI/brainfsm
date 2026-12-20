import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { AnyMachine } from "../../src/index.js";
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
      rule: "PUBLISHING:DEPLOY_READY:0",
      intents: [{ type: "TRIGGER_EDGE_BUILD", id: "PUBLISHING:DEPLOY_READY:0#0" }],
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
    const iterations = 1_000_000;
    const runWindow = (): number => {
      let count = 0;
      for (let i = 0; i < iterations; i++) {
        const res = researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx);
        if (res.ok) count += 1;
      }
      return count;
    };

    // Warmup JIT compiler (including OSR / concurrent TurboFan tier-up of runWindow itself)
    for (let i = 0; i < 50_000; i++) {
      researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx);
      researchRunMachine.transition("RUNNING", "ALL_PROVIDERS_DONE", benchCtx);
    }
    for (let w = 0; w < 3; w++) {
      expect(runWindow()).toBe(iterations);
    }
    await new Promise((resolve) => setImmediate(resolve));

    runGc();
    runGc();
    const heapBefore = process.memoryUsage().heapUsed;

    let checksum = 0;

    // 1. Exact K5 = 1,000,000 unguarded transition window for forced-GC heap retention check
    checksum += runWindow();

    runGc();
    runGc();
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaBytes = heapAfter - heapBefore;

    // 2. 5-sample median steady-state latency check (K5 <= 250 ns/op)
    const nsSamples: number[] = [];
    for (let sample = 0; sample < 5; sample++) {
      const startNs = process.hrtime.bigint();
      checksum += runWindow();
      const elapsedNs = Number(process.hrtime.bigint() - startNs);
      nsSamples.push(elapsedNs / iterations);
    }
    nsSamples.sort((a, b) => a - b);

    expect(checksum).toBe(iterations * 6);
    const nsPerOp = nsSamples[2] ?? nsSamples[0] ?? 0;

    expect(nsPerOp).toBeLessThanOrEqual(250);
    expect(heapDeltaBytes).toBeLessThanOrEqual(65_536);

    // 3. Direct zero-per-op allocation check without intermediate GC:
    // pre-allocated frozen singleton identity + < 0.33 B/op uncollected heap delta across 100,000 calls
    const firstSingleton = researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx);
    const secondSingleton = researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx);
    expect(Object.is(firstSingleton, secondSingleton)).toBe(true);
    expect(Object.isFrozen(firstSingleton)).toBe(true);

    runGc();
    runGc();
    const noGcBefore = process.memoryUsage().heapUsed;
    let noGcCount = 0;
    for (let i = 0; i < 100_000; i++) {
      if (researchRunMachine.transition("QUEUED", "CLAIMED", benchCtx).ok) noGcCount += 1;
    }
    const noGcDeltaBytes = process.memoryUsage().heapUsed - noGcBefore;
    expect(noGcCount).toBe(100_000);
    expect(noGcDeltaBytes).toBeLessThanOrEqual(32_768);
  });
});

describe("FSM-10 R9: a 0.1.x machine with valid input keeps its results", () => {
  it("FSM-10 AC17: the 20 production machines give the legacy fields recorded on the 0.1.1 build", () => {
    // Recorded on f2717ab (0.1.1): for each cell of each machine, one input per branch that takes
    // that branch with a true guard, one input where every guard is false, and one input for each
    // cell with no edge. Each row: machine, state, event, ctx, payload, to or reason, effects.
    const rows = JSON.parse(
      readFileSync(join(ROOT, "tests", "fixtures", "legacy-transitions-0.1.1.json"), "utf8"),
    ) as Array<[string, string, string, object, object | null, string, string[] | null]>;
    const byName = new Map<string, AnyMachine>(ALL_PRODUCTION_MACHINES.map((m) => [m.name, m]));
    expect(rows.length).toBe(440);
    expect(new Set(rows.map((r) => r[0])).size).toBe(20);
    for (const [name, state, event, ctx, payload, toOrReason, effects] of rows) {
      const machine = byName.get(name);
      expect(machine, name).toBeDefined();
      const r = machine?.transition(state, event, ctx, ...(payload === null ? [] : [payload]));
      const legacy = r?.ok
        ? { ok: true, from: r.from, event: r.event, to: r.to, effects: r.effects }
        : { ok: false, from: r?.from, event: r?.event, reason: r?.reason };
      const expected =
        effects === null
          ? { ok: false, from: state, event, reason: toOrReason }
          : { ok: true, from: state, event, to: toOrReason, effects };
      expect(legacy, `${name} ${state} ${event}`).toEqual(expected);
    }
  });
});
