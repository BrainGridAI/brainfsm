import assert from "node:assert/strict";
import test from "node:test";
import type { Payment } from "../../docs/examples/payment-retry.js";
import { context, defineMachine, payload } from "../../src/index.js";
import { inspectGraph } from "../../src/mermaid/index.js";
import { explore } from "./explore.js";

// Each test pins one weakness of the prototype explorer that DIRECTION.md names.

const guardedCapture = defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [
        { to: "AUTHORIZED", update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }) },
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
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", guard: ({ ctx }) => ctx.attempts < 2 }] },
    CAPTURED: {},
    FAILED: {},
  },
});

const inputs = [
  { event: "DECLINE" },
  { event: "AUTHORIZE", payload: { amount: 4200 } },
  { event: "CAPTURE" },
  { event: "TIMEOUT" },
] as const;

test("a key that drops one context field reports complete and hides the deadlock", () => {
  const exact = explore(guardedCapture, {
    initialCtx: { attempts: 0, amount: 0 },
    inputs,
    key: (p) => JSON.stringify([p.state, p.ctx.attempts, p.ctx.amount]),
    invariant: () => true,
    limit: 100,
  });
  assert.equal(exact.status, "complete");
  assert.equal(exact.deadlocks.length, 1);

  const lossy = explore(guardedCapture, {
    initialCtx: { attempts: 0, amount: 0 },
    inputs,
    key: (p) => p.state,
    invariant: () => true,
    limit: 100,
  });
  // The same machine and inputs. The caller's key merged the retry counts, and nothing says so.
  assert.equal(lossy.status, "complete");
  assert.deepEqual(lossy.deadlocks, []);
  assert.deepEqual(lossy.cannotFinish, []);
});

type Meter = { readonly count: number };
const meter = defineMachine({
  name: "meter",
  context: context<Meter>(),
  events: { TICK: null, STOP: null },
  initial: "RUNNING",
  terminal: ["STOPPED"],
  transitions: {
    RUNNING: {
      TICK: [{ to: "RUNNING", update: ({ ctx }) => ({ count: ctx.count + 1 }) }],
      STOP: [{ to: "STOPPED" }],
    },
    STOPPED: {},
  },
});

test("an open counter returns incomplete and drops the violation found at step 1", () => {
  const result = explore(meter, {
    initialCtx: { count: 0 },
    inputs: [{ event: "TICK" }, { event: "STOP" }],
    key: (p) => JSON.stringify([p.state, p.ctx.count]),
    // Broken after one tick: the shortest failing trace has 1 entry.
    invariant: (p) => p.ctx.count < 1,
    limit: 50,
  });
  assert.deepEqual(result, { status: "incomplete", visited: 50 });
});

type Order = { readonly amount: number; readonly large: boolean };
const order = defineMachine({
  name: "order",
  context: context<Order>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), CAPTURE: null, CANCEL: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "CANCELLED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [
        {
          id: "large",
          to: "AUTHORIZED",
          guard: ({ payload: p }) => p.amount > 5000,
          update: ({ payload: p }) => ({ amount: p.amount, large: true }),
        },
        {
          id: "normal",
          to: "AUTHORIZED",
          update: ({ payload: p }) => ({ amount: p.amount, large: false }),
        },
      ],
      CANCEL: [{ to: "CANCELLED" }],
    },
    // A large order can never be captured, and it has no other exit.
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", guard: ({ ctx }) => !ctx.large }] },
    CAPTURED: {},
    CANCELLED: {},
  },
});

test("a domain that never fires one rule passes clean, and rule coverage exposes it", () => {
  const thin = [
    { event: "AUTHORIZE", payload: { amount: 1 } },
    { event: "AUTHORIZE", payload: { amount: 4200 } },
    { event: "CAPTURE" },
    { event: "CANCEL" },
  ] as const;
  const key = (p: { state: string; ctx: Order }) => JSON.stringify([p.state, p.ctx]);
  const result = explore(order, {
    initialCtx: { amount: 0, large: false },
    inputs: thin,
    key,
    invariant: () => true,
    limit: 100,
  });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.unreachable, []);
  assert.deepEqual(result.deadlocks, []);
  assert.deepEqual(result.cannotFinish, []);

  // The same search, 12 lines, keeping the `rule` of each success that the prototype discards.
  const fired = new Set<string>();
  const seen = new Set<string>();
  const queue: { state: (typeof order.states)[number]; ctx: Order }[] = [
    { state: order.initial, ctx: { amount: 0, large: false } },
  ];
  for (const point of queue) {
    for (const input of thin) {
      const step =
        input.event === "AUTHORIZE"
          ? order.transition(point.state, input.event, point.ctx, input.payload)
          : order.transition(point.state, input.event, point.ctx);
      if (!step.ok) continue;
      fired.add(step.rule);
      const next = { state: step.to, ctx: step.nextCtx ?? point.ctx };
      if (seen.has(key(next))) continue;
      seen.add(key(next));
      queue.push(next);
    }
  }
  const neverFired = inspectGraph(order)
    .edges.map((edge) => edge.rule)
    .filter((rule) => !fired.has(rule));
  assert.deepEqual(neverFired, ["PENDING:AUTHORIZE:large"]);
});

test("search cost: a chain of n configurations stores n traces of mean length n / 2", () => {
  const run = (n: number) => {
    const began = performance.now();
    const result = explore(meter, {
      initialCtx: { count: 0 },
      inputs: [{ event: "TICK" }, { event: "STOP" }],
      key: (p) => JSON.stringify([p.state, p.ctx.count]),
      invariant: () => true,
      limit: n,
    });
    return { result, ms: performance.now() - began };
  };
  const small = run(2_000);
  const large = run(16_000);
  assert.deepEqual(small.result, { status: "incomplete", visited: 2_000 });
  assert.deepEqual(large.result, { status: "incomplete", visited: 16_000 });
  // Printed for DIRECTION.md. Timing is not asserted: it depends on the host.
  // A limit of 60,000 on this chain ends in a heap fault at the default 4 GB of Node 22.
  console.log(`chain 2,000: ${small.ms.toFixed(0)} ms; chain 16,000: ${large.ms.toFixed(0)} ms`);
});
