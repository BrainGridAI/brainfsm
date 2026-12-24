import assert from "node:assert/strict";
import test from "node:test";
import {
  type Payment,
  type PaymentState,
  paymentMachine,
} from "../../docs/examples/payment-retry.js";
import { replay } from "../../src/flow/index.js";
import { context, defineMachine, payload } from "../../src/index.js";
import { analyzeMachine } from "../../src/testing/index.js";
import { explore } from "./explore.js";

type Point = { state: PaymentState; ctx: Payment };
const authorize = { event: "AUTHORIZE", payload: { amount: 4200 } } as const;
const decline = { event: "DECLINE" } as const;
const capture = { event: "CAPTURE" } as const;
const domain = {
  initialCtx: { attempts: 0, amount: 0 },
  inputs: [
    decline,
    authorize,
    { event: "AUTHORIZE", payload: { amount: 1 } },
    capture,
    { event: "TIMEOUT" },
  ],
  key: ({ state, ctx }: Point) => JSON.stringify([state, ctx.attempts, ctx.amount]),
  invariant: ({ state, ctx }: Point) =>
    ctx.attempts >= 0 && ctx.attempts <= 2 && (state !== "CAPTURED" || ctx.amount > 0),
  limit: 100,
} as const;

test("the documented payment machine closes over 18 configurations", () => {
  assert.deepEqual(explore(paymentMachine, domain), {
    status: "complete",
    visited: 18,
    probes: 45,
    unreachable: [],
    deadlocks: [],
    cannotFinish: [],
    violations: [],
  });
});

// Copy the example here so the extra guard cannot affect the original.
const mutant = defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [
        {
          id: "authorize",
          to: "AUTHORIZED",
          update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }),
          effects: ["NOTIFY"],
        },
      ],
      DECLINE: [
        {
          id: "retry",
          to: "PENDING",
          guard: ({ ctx }) => ctx.attempts < 2,
          update: ({ ctx }) => ({ ...ctx, attempts: ctx.attempts + 1 }),
        },
        { id: "give-up", to: "FAILED" },
      ],
      TIMEOUT: [{ to: "FAILED" }],
    },
    AUTHORIZED: {
      CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"], guard: ({ ctx }) => ctx.attempts < 2 }],
    },
    CAPTURED: {},
    FAILED: {},
  },
});

test("the graph passes but two declines and an authorization block capture", () => {
  assert.deepEqual(analyzeMachine(mutant).violations, []);
  const result = explore(mutant, domain);
  assert.equal(result.status, "complete");
  assert.deepEqual(result.unreachable, []);
  assert.equal(result.deadlocks.length, 2);
  assert.deepEqual(result.cannotFinish, result.deadlocks);
  const [first] = result.deadlocks;
  assert.ok(first);
  assert.deepEqual(first, {
    state: "AUTHORIZED",
    ctx: { attempts: 2, amount: 4200 },
    trace: [decline, decline, authorize],
  });
  const start = { state: "PENDING", ctx: domain.initialCtx } as const;
  const trace = [...first.trace, capture];
  const blocked = replay(mutant, start, trace);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.at, 3);
  assert.equal(blocked.failure.reason, "GUARD_BLOCKED");
  assert.equal(replay(paymentMachine, start, trace).state, "CAPTURED");
});

test("an enabled self-loop hides a trap when a guard disables the exit", () => {
  const door = defineMachine({
    name: "door",
    initial: "LOCKED",
    events: { WAIT: null, OPEN: null },
    transitions: {
      LOCKED: { WAIT: [{ to: "LOCKED" }], OPEN: [{ to: "OPEN", guard: () => false }] },
      OPEN: {},
    },
    terminal: ["OPEN"],
  });
  assert.deepEqual(analyzeMachine(door).violations, []);
  const result = explore(door, {
    initialCtx: {},
    inputs: [{ event: "WAIT" }, { event: "OPEN" }],
    key: (p) => p.state,
    invariant: () => true,
    limit: 1,
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.deadlocks, []);
  assert.deepEqual(result.unreachable, ["OPEN"]);
  assert.deepEqual(result.cannotFinish, [{ state: "LOCKED", ctx: {}, trace: [] }]);
});

test("a zero amount from the host violates a positive capture policy", () => {
  const zero = { event: "AUTHORIZE", payload: { amount: 0 } } as const;
  const result = explore(paymentMachine, { ...domain, inputs: [...domain.inputs, zero] });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.violations[0]?.trace, [zero, capture]);
});

test("a limit or a missing event cannot yield a clean result", () => {
  assert.deepEqual(explore(paymentMachine, { ...domain, limit: 1 }), {
    status: "incomplete",
    visited: 1,
  });
  assert.throws(() => explore(paymentMachine, { ...domain, inputs: [decline] }), /Missing input/);
});

test("a throwing guard reports a fault with the input that caused it", () => {
  const lock = defineMachine({
    name: "door",
    initial: "LOCKED",
    events: { OPEN: null },
    transitions: {
      LOCKED: {
        OPEN: [
          {
            to: "OPEN",
            guard: () => {
              throw new Error("sensor");
            },
          },
        ],
      },
      OPEN: {},
    },
    terminal: ["OPEN"],
  });
  const result = explore(lock, {
    initialCtx: {},
    inputs: [{ event: "OPEN" }],
    key: (p) => p.state,
    invariant: () => true,
    limit: 2,
  });
  assert.equal(result.status, "fault");
  assert.equal(result.failure.reason, "GUARD_FAULT");
  assert.deepEqual(result.trace, [{ event: "OPEN" }]);
});
