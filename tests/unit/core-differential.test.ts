/**
 * FSM-35 R17: the core against a reference scan of the branch lists, on generated machines.
 *
 * Each property runs RUNS cases on a new seed. On a failure fast-check prints the seed and the
 * shrunk counterexample; rerun one case with `seed` (and `path`) in the `fc.assert` parameters.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { replay } from "../../src/flow/index.js";
import {
  build,
  type Ctx,
  caseArb,
  coreView,
  entryOf,
  eventName,
  type Input,
  type MachineData,
  outcomeClass,
  type ReferenceStep,
  RUNS,
  referenceStep,
  referenceView,
  stateName,
} from "./generated-machines.js";

interface Walked {
  readonly s: number;
  readonly ctx: Ctx;
  readonly input: Input;
  readonly ref: ReferenceStep;
}

/** The reference steps of a sequence from S0 with { n: 0 }; a refused step keeps the state. */
const walk = (
  data: MachineData,
  inputs: readonly Input[],
  options: { readonly skipGuards?: boolean } = {},
): Walked[] => {
  let s = 0;
  let ctx: Ctx = { n: 0 };
  const out: Walked[] = [];
  for (const input of inputs) {
    const ref = referenceStep(data, s, input, ctx, options);
    out.push({ s, ctx, input, ref });
    if (ref.ok) {
      s = Number((ref.to as string).slice(1));
      if (ref.nextCtx) ctx = ref.nextCtx;
    }
  }
  return out;
};

/** Each core step equals the reference step. */
const agrees = (
  data: MachineData,
  inputs: readonly Input[],
  options: { readonly skipGuards?: boolean } = {},
) => {
  const machine = build(data);
  for (const step of walk(data, inputs, options)) {
    const core = machine.transition(
      stateName(step.s),
      eventName(step.input.e),
      step.ctx,
      step.input.payload,
    );
    expect(coreView(core)).toEqual(referenceView(step.ref));
  }
};

describe("FSM-35 R17: the core agrees with a reference scan of the branch lists", () => {
  it("FSM-35 AC28: each generated step of the core equals the reference step", async () => {
    await fc.assert(
      fc.property(caseArb, ({ data, inputs }) => agrees(data, inputs)),
      { numRuns: RUNS },
    );
  });

  // The rows of AC28, in the plan's order. A fixed-seed sample reaches each one.
  const AC28_ROWS = [
    "a success on an own cell",
    "a success on a shared cell",
    "NO_TRANSITION",
    "GUARD_BLOCKED with every guard false",
    "GUARD_FAULT before an unguarded fallback",
    "UPDATE_FAULT",
    "MISSING_PAYLOAD",
    "a success with two effects in order",
    "GUARD_BLOCKED on a shared cell",
    "GUARD_FAULT on a shared cell",
    "UPDATE_FAULT on a shared cell",
    "MISSING_PAYLOAD on a shared cell",
  ] as const;
  const seen = (async () => {
    const out = new Set<string>();
    for (const { data, inputs } of await fc.sample(caseArb, { seed: 35, numRuns: RUNS })) {
      // Each counted step is also compared with the core, so a counted row is a checked row.
      agrees(data, inputs);
      for (const step of walk(data, inputs)) for (const c of outcomeClass(step.ref)) out.add(c);
    }
    return out;
  })();
  AC28_ROWS.forEach((row, i) => {
    it(`FSM-35 AC28.${i + 1}: the fixed sample has a step with ${row}`, async () => {
      expect([...(await seen)]).toContain(row);
    });
  });

  it("FSM-35 AC29: replay over a generated sequence equals the steps one by one", async () => {
    await fc.assert(
      fc.property(caseArb, ({ data, inputs }) => {
        const machine = build(data);
        const result = replay(
          machine as never,
          { state: stateName(0), ctx: { n: 0 } } as never,
          inputs.map(entryOf) as never,
        ) as unknown as {
          ok: boolean;
          at?: number;
          state: string;
          ctx: Ctx;
          failure?: { reason: string; rule?: string };
          steps: readonly { event: string; from: string; to: string; rule: string }[];
        };
        const steps = walk(data, inputs);
        const firstFail = steps.findIndex((x) => !x.ref.ok);
        const okSteps = firstFail === -1 ? steps : steps.slice(0, firstFail);
        expect(result.steps).toEqual(
          okSteps.map((x) => ({
            event: eventName(x.input.e),
            from: stateName(x.s),
            to: x.ref.to,
            rule: x.ref.rule,
          })),
        );
        if (firstFail === -1) {
          const last = steps.at(-1);
          const endState = last ? last.ref.to : stateName(0);
          const endCtx = last ? (last.ref.nextCtx ?? last.ctx) : { n: 0 };
          expect(result).toMatchObject({ ok: true, state: endState, ctx: endCtx });
        } else {
          const failed = steps[firstFail] as Walked;
          expect(result.ok).toBe(false);
          expect(result.at).toBe(firstFail);
          expect(result.failure?.reason).toBe(failed.ref.reason);
          expect(result.failure?.rule).toBe(failed.ref.rule);
          expect(result.state).toBe(stateName(failed.s));
          expect(result.ctx).toEqual(failed.ctx);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("FSM-35 AC30: a reference that skips every guard fails with the seed and a small counterexample", async () => {
    let message = "";
    try {
      await fc.assert(
        fc.property(caseArb, ({ data, inputs }) => agrees(data, inputs, { skipGuards: true })),
        { numRuns: RUNS, seed: 30 },
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/seed: 30/);
    expect(message).toMatch(/Counterexample: /);
    const counterexample = message.slice(message.indexOf("Counterexample: "));
    // fast-check prints the counterexample as JSON: [{"data":{"states":2,...},"inputs":[...]}]
    const states = Number(/"states":(\d+)/.exec(counterexample)?.[1]);
    expect(states).toBe(2);
    const inputs = counterexample.slice(counterexample.indexOf('"inputs":'));
    const steps = (inputs.match(/"e":/g) ?? []).length;
    expect(steps).toBeGreaterThanOrEqual(1);
    expect(steps).toBeLessThanOrEqual(2);
  });
});
