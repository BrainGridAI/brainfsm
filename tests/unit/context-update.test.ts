import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { orderMachine } from "../../docs/examples/order-workflow.js";
import { type AnyMachine, context, defineMachine, payload } from "../../src/index.js";
import { inspectGraph, toMermaid } from "../../src/mermaid/index.js";
import { ALL_PRODUCTION_MACHINES } from "../fixtures/production-machines.js";
import { encode, fixtureSection, ROOT } from "../fixtures/results-recorder.js";

interface PaymentCtx {
  readonly attempts: number;
  readonly amount: number;
}

/** The plan's payment machine with its updates removed: the 0.2.0 shape of the same graph. */
const paymentWithoutUpdates = defineMachine({
  name: "payment",
  context: context<PaymentCtx>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [{ id: "authorize", to: "AUTHORIZED", effects: ["NOTIFY"] }],
      DECLINE: [
        { id: "retry", to: "PENDING", guard: ({ ctx }) => ctx.attempts < 2 },
        { id: "give-up", to: "FAILED" },
      ],
      TIMEOUT: [{ to: "FAILED" }],
    },
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
    CAPTURED: {},
    FAILED: {},
  },
});

type Call = readonly [state: unknown, event: unknown, ctx: unknown, payload?: unknown];

const LEGACY_ROWS = JSON.parse(
  readFileSync(join(ROOT, "tests", "fixtures", "legacy-transitions-0.1.1.json"), "utf8"),
) as Array<[string, string, string, object, object | null, string, string[] | null]>;

const callsOf = (m: AnyMachine): Call[] => {
  if (m === orderMachine) {
    const order = { orderId: "order-17", creditApproved: false };
    const credit = { orderId: "order-18", creditApproved: true };
    return [
      ["PLACED", "PAY", order, { method: "card", authorization: "approved" }],
      ["PLACED", "PAY", order, { method: "card", authorization: "declined" }],
      ["PLACED", "PAY", order, { method: "card", authorization: "unavailable" }],
      ["PLACED", "PAY", credit, { method: "invoice" }],
      ["PLACED", "PAY", order, { method: "invoice" }],
      ["PLACED", "PAY", order],
      ["PLACED", "CANCEL", order],
      ["PAID", "CANCEL", order],
      ["PAID", "PAY", order, { method: "card", authorization: "approved" }],
      ["CANCELLED", "CANCEL", order],
      ["SHIPPED", "PAY", order, { method: "card" }],
      ["PLACED", "REFUND", order],
    ];
  }
  if (m === paymentWithoutUpdates) {
    const calls: Call[] = [];
    for (const state of [...m.states, "ARCHIVED"]) {
      for (const event of [...m.events, "REFUND"]) {
        for (const attempts of [0, 2]) {
          const ctx = { attempts, amount: 0 };
          calls.push(
            event === "AUTHORIZE" ? [state, event, ctx, { amount: 4200 }] : [state, event, ctx],
          );
        }
      }
      calls.push([state, "AUTHORIZE", { attempts: 0, amount: 0 }]);
    }
    return calls;
  }
  return LEGACY_ROWS.filter((r) => r[0] === m.name).map(
    ([, state, event, ctx, p]) =>
      (p === null ? [state, event, ctx] : [state, event, ctx, p]) as Call,
  );
};

const MACHINES: readonly AnyMachine[] = [
  ...ALL_PRODUCTION_MACHINES,
  orderMachine,
  paymentWithoutUpdates,
];

const run = (fn: () => unknown): unknown => {
  try {
    return { returned: encode(fn()) };
  } catch (error) {
    return { threw: encode(error) };
  }
};

const coreRecord = (m: AnyMachine) => ({
  name: m.name,
  calls: callsOf(m).map((call) => {
    const [state, event, ctx, ...rest] = call;
    return {
      call: encode(call),
      transition: run(() => m.transition(state, event, ctx, ...rest)),
      can: run(() => m.can(state, event, ctx, ...rest)),
      assert: run(() => m.assert(state, event, ctx, ...rest)),
    };
  }),
  validEvents: [...m.states, "ARCHIVED"].map((s) => ({
    state: s,
    static: run(() => m.validEvents(s)),
    withCtx: run(() => m.validEvents(s, {})),
  })),
  mermaid: run(() => toMermaid(m)),
  graph: run(() => inspectGraph(m)),
});

describe("FSM-27 R10: a 0.2.0 machine with valid input keeps its results", () => {
  it("FSM-27 AC16: each core result, error, diagram and graph equals the 0.2.0 recording", () => {
    const actual = MACHINES.map(coreRecord);
    const recorded = fixtureSection("core", actual) as ReturnType<typeof coreRecord>[];
    expect(recorded, "run with BRAINFSM_RECORD=1 on 0.2.0 to record").toBeDefined();
    expect(actual.length).toBe(recorded.length);
    for (let i = 0; i < actual.length; i++) {
      const a = actual[i] as ReturnType<typeof coreRecord>;
      const r = recorded[i] as ReturnType<typeof coreRecord>;
      expect(a.name).toBe(r.name);
      expect(a.calls.length, a.name).toBe(r.calls.length);
      a.calls.forEach((c, j) => {
        expect(c, `${a.name} call ${j}`).toEqual(r.calls[j]);
      });
      expect(a.validEvents, a.name).toEqual(r.validEvents);
      expect(a.mermaid, a.name).toEqual(r.mermaid);
      expect(a.graph, a.name).toEqual(r.graph);
    }
  });
});
