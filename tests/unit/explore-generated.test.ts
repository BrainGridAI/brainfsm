/**
 * FSM-35 R18: exploreMachine against replay and a brute-force search, on generated machines.
 *
 * Each property runs RUNS cases on a new seed; fast-check prints the seed and the shrunk
 * counterexample on a failure. Updates keep `n` in 0..2, so every search is complete.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { replay } from "../../src/flow/index.js";
import { exploreMachine } from "../../src/testing/index.js";
import {
  BRUTE_FORCE_LENGTH,
  build,
  type Ctx,
  eventName,
  type LooseMachine,
  type MachineData,
  machineDataArb,
  RUNS,
  stateName,
} from "./generated-machines.js";

interface LooseIssue {
  readonly kind: string;
  readonly state?: string;
  readonly ctx?: Ctx;
  readonly reason?: string;
  readonly rule?: string;
  readonly trace?: {
    readonly start: { readonly state: string; readonly ctx: Ctx };
    readonly entries: readonly { readonly event: string; readonly payload?: unknown }[];
  };
}

interface LooseExploration {
  readonly coverage: string;
  readonly exact: boolean;
  readonly issues: readonly LooseIssue[];
}

const SAMPLES = [{ k: 1 }, { k: 2 }] as const;

/** The domain of R18: one start, the two samples per payload event, and one invariant. */
const explore = (data: MachineData, machine: LooseMachine): LooseExploration => {
  const payloads: Record<string, readonly { k: number }[]> = {};
  data.payloadEvents.forEach((p, i) => {
    if (p) payloads[eventName(i)] = SAMPLES;
  });
  return exploreMachine(
    machine as never,
    {
      start: [{ ctx: { n: 0 } }],
      payloads,
      invariants: { "n stays below 2": (point: { ctx: Ctx }) => point.ctx.n < 2 },
    } as never,
  ) as unknown as LooseExploration;
};

/** The inputs of the domain: each event with no payload, and each payload event per sample. */
const inputsOf = (data: MachineData): { event: string; payload?: { k: number } }[] =>
  data.payloadEvents.flatMap((p, i) =>
    p ? SAMPLES.map((k) => ({ event: eventName(i), payload: k })) : [{ event: eventName(i) }],
  );

/**
 * Every configuration that a sequence of up to BRUTE_FORCE_LENGTH inputs reaches from S0 with
 * { n: 0 }, following successes only, that is not terminal, refuses every input and faults on
 * none. It calls `machine.transition` alone.
 */
const bruteForceStuck = (data: MachineData, machine: LooseMachine): Set<string> => {
  const inputs = inputsOf(data);
  const terminal = new Set(data.terminal.map(stateName));
  const stuck = new Set<string>();
  const visit = (state: string, ctx: Ctx, left: number) => {
    if (!terminal.has(state)) {
      const results = inputs.map((x) => machine.transition(state, x.event, ctx, x.payload));
      const blocked = results.every(
        (r) => !r.ok && r.reason !== "GUARD_FAULT" && r.reason !== "UPDATE_FAULT",
      );
      if (blocked) stuck.add(`${state} ${ctx.n}`);
      if (left === 0) return;
      for (const r of results) {
        if (r.ok) visit(r.to, Object.hasOwn(r, "nextCtx") ? (r.nextCtx as Ctx) : ctx, left - 1);
      }
    }
  };
  visit(stateName(0), { n: 0 }, BRUTE_FORCE_LENGTH);
  return stuck;
};

describe("FSM-35 R18: the explorer agrees with replay and a brute-force search", () => {
  it("FSM-35 AC31: each trace of each issue on a generated machine replays to its issue", async () => {
    await fc.assert(
      fc.property(machineDataArb, (data) => {
        const machine = build(data);
        const result = explore(data, machine);
        expect(result).toMatchObject({ coverage: "complete", exact: true });
        for (const issue of result.issues) {
          expect(["UNSTABLE", "CONTEXT_NOT_PLAIN"]).not.toContain(issue.kind);
          // Only RULE_NEVER_FIRED and STATE_NEVER_REACHED have no trace by contract.
          if (issue.kind === "RULE_NEVER_FIRED" || issue.kind === "STATE_NEVER_REACHED") continue;
          if (!issue.trace) throw new Error(`${issue.kind} has no trace`);
          const r = replay(
            machine as never,
            issue.trace.start as never,
            issue.trace.entries as never,
          ) as unknown as {
            ok: boolean;
            at?: number;
            state: string;
            ctx: Ctx;
            failure?: { reason: string; rule?: string };
          };
          if (issue.kind === "FAULT") {
            expect(r.ok).toBe(false);
            expect(r.at).toBe(issue.trace.entries.length - 1);
            expect(r.failure?.reason).toBe(issue.reason);
            expect(r.failure?.rule).toBe(issue.rule);
          } else {
            expect(r.ok).toBe(true);
            expect(r.state).toBe(issue.state);
            expect(r.ctx).toEqual(issue.ctx);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("FSM-35 AC32: each stuck configuration the brute-force search finds is a DEADLOCK", async () => {
    await fc.assert(
      fc.property(machineDataArb, (data) => {
        const machine = build(data);
        const result = explore(data, machine);
        expect(result).toMatchObject({ coverage: "complete", exact: true });
        const deadlocks = new Set(
          result.issues
            .filter((i) => i.kind === "DEADLOCK")
            .map((i) => `${i.state} ${(i.ctx as Ctx).n}`),
        );
        for (const key of bruteForceStuck(data, machine)) expect(deadlocks).toContain(key);
      }),
      { numRuns: RUNS },
    );
  });

  it("FSM-35 AC32: on the fixed sample the brute-force search itself finds a stuck configuration", async () => {
    const sample = await fc.sample(machineDataArb, { seed: 32, numRuns: RUNS });
    const found = sample.filter((data) => bruteForceStuck(data, build(data)).size > 0);
    expect(found.length).toBeGreaterThan(0);
  });
});
