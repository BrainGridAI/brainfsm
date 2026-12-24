import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Payment, paymentMachine } from "../../docs/examples/payment-retry.js";
import { replay } from "../../src/flow/index.js";
import {
  context,
  defineMachine,
  InvalidMachineDefinitionError,
  MachineVerificationError,
  payload,
} from "../../src/index.js";
import {
  type ExploreIssue,
  type ExploreOptions,
  type ExploreTrace,
  exploreMachine,
  verifyMachine,
} from "../../src/testing/index.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

/** The payment machine with one more guard: capture needs fewer than 2 declines. */
const guarded = defineMachine({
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
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", guard: ({ ctx }) => ctx.attempts < 2 }] },
    CAPTURED: {},
    FAILED: {},
  },
});

/** The same guarded copy with one more event, REFUND, that no transition uses. */
const guardedWithRefund = defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: {
    AUTHORIZE: payload<{ amount: number }>(),
    DECLINE: null,
    CAPTURE: null,
    TIMEOUT: null,
    REFUND: null,
  },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [
        {
          id: "authorize",
          to: "AUTHORIZED",
          update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }),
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
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", guard: ({ ctx }) => ctx.attempts < 2 }] },
    CAPTURED: {},
    FAILED: {},
  },
});

const fresh: Payment = { attempts: 0, amount: 0 };
const domain = {
  start: [{ ctx: fresh }],
  payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }] },
} as const;

const door = defineMachine({
  name: "door",
  initial: "LOCKED",
  events: { WAIT: null, OPEN: null },
  terminal: ["OPEN"],
  transitions: {
    LOCKED: { WAIT: [{ to: "LOCKED" }], OPEN: [{ to: "OPEN", guard: () => false }] },
    OPEN: {},
  },
});

const lock = defineMachine({
  name: "lock",
  initial: "LOCKED",
  events: { OPEN: null },
  terminal: ["OPEN"],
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
});

type Meter = { readonly count: number };
type ExplorePoints = ExploreOptions<typeof paymentMachine>["start"];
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
const countBelowOne = { "count stays below 1": (p: { ctx: Meter }) => p.ctx.count < 1 };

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

/** A machine whose TICK update sets the field note to the value `make` returns. */
const noteMachine = (make: () => unknown) =>
  defineMachine({
    name: "meter",
    context: context<{ note: unknown }>(),
    events: { TICK: null },
    initial: "RUNNING",
    terminal: ["STOPPED"],
    transitions: {
      RUNNING: { TICK: [{ to: "RUNNING", update: () => ({ note: make() }) }] },
      STOPPED: {},
    },
  });

/** A machine whose SET update copies the payload into the context. */
const setMachine = defineMachine({
  name: "settings",
  context: context<{ value: unknown }>(),
  events: { SET: payload<unknown>() },
  initial: "OPEN",
  transitions: {
    OPEN: { SET: [{ to: "OPEN", update: ({ payload: p }) => ({ value: p }) }] },
  },
});

/** A traffic light whose NEXT on RED uses the given guard. */
const light = (guard: (input: { ctx: { cycles: number } }) => boolean) =>
  defineMachine({
    name: "light",
    context: context<{ cycles: number }>(),
    events: { NEXT: null },
    initial: "RED",
    transitions: {
      RED: { NEXT: [{ to: "GREEN", guard }] },
      GREEN: { NEXT: [{ to: "YELLOW" }] },
      YELLOW: { NEXT: [{ to: "RED" }] },
    },
  });

const kinds = (issues: readonly { kind: string }[]) => issues.map((i) => i.kind);

describe("FSM-35 R1: exploration visits every reachable configuration", () => {
  it("FSM-35 AC1: the payment machine closes over 18 configurations, 45 probes and depth 4", () => {
    expect(exploreMachine(paymentMachine, domain)).toEqual({
      coverage: "complete",
      exact: true,
      configurations: 18,
      probes: 45,
      depth: 4,
      issues: [],
    });
  });
});

const ac2Cases = {
  deadlocks: () => exploreMachine(guarded, domain),
  door: () => exploreMachine(door, { start: [{ ctx: {} }] }),
  lock: () => exploreMachine(lock, { start: [{ ctx: {} }] }),
  zero: () =>
    exploreMachine(paymentMachine, {
      start: [{ ctx: fresh }],
      payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }, { amount: 0 }] },
      invariants: {
        "captured amount is positive": ({ state, ctx }) => state !== "CAPTURED" || ctx.amount > 0,
      },
    }),
  throwing: () =>
    exploreMachine(paymentMachine, {
      ...domain,
      invariants: {
        "reads a field": ({ state }) => {
          if (state === "FAILED") throw new Error("bad read");
          return true;
        },
      },
    }),
};

describe("FSM-35 R2: each defect comes back with its kind and its shortest trace", () => {
  it("FSM-35 AC2.1: guarded gives a DEADLOCK in AUTHORIZED with amount 1 after two declines", () => {
    const [first] = ac2Cases.deadlocks().issues;
    expect(first).toEqual({
      kind: "DEADLOCK",
      state: "AUTHORIZED",
      ctx: { attempts: 2, amount: 1 },
      refused: ["AUTHORIZED:CAPTURE:0"],
      trace: {
        start: { state: "PENDING", ctx: fresh },
        entries: [
          { event: "DECLINE" },
          { event: "DECLINE" },
          { event: "AUTHORIZE", payload: { amount: 1 } },
        ],
      },
    });
  });

  it("FSM-35 AC2.2: guarded gives a second DEADLOCK with amount 4200", () => {
    const issues = ac2Cases.deadlocks().issues;
    expect(kinds(issues)).toEqual(["DEADLOCK", "DEADLOCK"]);
    expect(issues[1]).toMatchObject({
      kind: "DEADLOCK",
      state: "AUTHORIZED",
      ctx: { attempts: 2, amount: 4200 },
      refused: ["AUTHORIZED:CAPTURE:0"],
      trace: {
        entries: [
          { event: "DECLINE" },
          { event: "DECLINE" },
          { event: "AUTHORIZE", payload: { amount: 4200 } },
        ],
      },
    });
  });

  it("FSM-35 AC2.3: a door that waits forever cannot finish", () => {
    expect(ac2Cases.door().issues).toEqual([
      {
        kind: "CANNOT_FINISH",
        state: "LOCKED",
        ctx: {},
        trace: { start: { state: "LOCKED", ctx: {} }, entries: [] },
      },
      { kind: "RULE_NEVER_FIRED", rule: "LOCKED:OPEN:0" },
      { kind: "STATE_NEVER_REACHED", state: "OPEN" },
    ]);
  });

  it("FSM-35 AC2.4: a throwing guard is a FAULT with its rule, its cause and the input", () => {
    const fault = ac2Cases.lock().issues.find((i) => i.kind === "FAULT");
    expect(fault).toMatchObject({
      kind: "FAULT",
      reason: "GUARD_FAULT",
      rule: "LOCKED:OPEN:0",
      trace: { entries: [{ event: "OPEN" }] },
    });
    expect(((fault as { cause: Error }).cause as Error).message).toBe("sensor");
  });

  it("FSM-35 AC2.5: a zero amount breaks the capture invariant after AUTHORIZE(0), CAPTURE", () => {
    const issues = ac2Cases.zero().issues;
    expect(issues).toEqual([
      {
        kind: "INVARIANT",
        name: "captured amount is positive",
        state: "CAPTURED",
        ctx: { attempts: 0, amount: 0 },
        trace: {
          start: { state: "PENDING", ctx: fresh },
          entries: [{ event: "AUTHORIZE", payload: { amount: 0 } }, { event: "CAPTURE" }],
        },
      },
    ]);
  });

  it("FSM-35 AC2.6: an invariant that throws is an INVARIANT with its cause", () => {
    const [issue] = ac2Cases.throwing().issues;
    expect(issue).toMatchObject({
      kind: "INVARIANT",
      name: "reads a field",
      state: "FAILED",
      ctx: { attempts: 0, amount: 0 },
      trace: { entries: [{ event: "TIMEOUT" }] },
    });
    expect(((issue as { cause: Error }).cause as Error).message).toBe("bad read");
  });

  const lockWith = (branch: Record<string, unknown>) =>
    defineMachine({
      name: "lock",
      initial: "LOCKED",
      events: { OPEN: null },
      terminal: ["OPEN"],
      transitions: { LOCKED: { OPEN: [{ to: "OPEN", ...branch } as never] }, OPEN: {} },
    });
  it.each([
    ["8", 'a guard that returns "yes"', { guard: () => "yes" }, "GUARD_FAULT", TypeError],
    [
      "9",
      'an update that throws Error("motor")',
      {
        update: (): never => {
          throw new Error("motor");
        },
      },
      "UPDATE_FAULT",
      Error,
    ],
    [
      "10",
      "an update that returns undefined",
      { update: (): undefined => undefined },
      "UPDATE_FAULT",
      TypeError,
    ],
  ] as const)("FSM-35 AC2.%s: lock with %s is a FAULT %s with its cause", (_id, _n, branch, reason, cause) => {
    const result = exploreMachine(lockWith(branch), { start: [{ ctx: {} }] });
    const fault = result.issues.find((i) => i.kind === "FAULT");
    expect(fault).toMatchObject({
      kind: "FAULT",
      reason,
      rule: "LOCKED:OPEN:0",
      trace: { entries: [{ event: "OPEN" }] },
    });
    expect((fault as { cause: unknown }).cause).toBeInstanceOf(cause);
    // The update's own error is the cause, not a replacement.
    if (reason === "UPDATE_FAULT" && cause === Error) {
      expect((fault as { cause: Error }).cause.message).toBe("motor");
      expect((fault as { cause: Error }).cause.constructor).toBe(Error);
    }
  });

  it('FSM-35 AC2.11: an invariant that returns "yes" is an INVARIANT with a TypeError cause', () => {
    const result = exploreMachine(paymentMachine, {
      ...domain,
      invariants: { "says yes": () => "yes" as unknown as boolean },
    });
    const [issue] = result.issues;
    expect(issue).toMatchObject({
      kind: "INVARIANT",
      name: "says yes",
      state: "PENDING",
      ctx: fresh,
      trace: { entries: [] },
    });
    expect((issue as { cause: unknown }).cause).toBeInstanceOf(TypeError);
  });

  it("FSM-35 AC2.7: a configuration that only faults has no DEADLOCK and no CANNOT_FINISH", () => {
    expect(kinds(ac2Cases.lock().issues)).toEqual(["FAULT", "STATE_NEVER_REACHED"]);
    // With WAIT declared and no WAIT transition, the NO_TRANSITION of WAIT after the fault does
    // not clear the fault: still no DEADLOCK and no CANNOT_FINISH.
    const waiting = defineMachine({
      name: "lock",
      initial: "LOCKED",
      events: { OPEN: null, WAIT: null },
      terminal: ["OPEN"],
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
    });
    const result = exploreMachine(waiting, { start: [{ ctx: {} }] });
    expect(kinds(result.issues)).toEqual(["FAULT", "STATE_NEVER_REACHED"]);
    expect(result.issues[0]).toMatchObject({
      kind: "FAULT",
      reason: "GUARD_FAULT",
      rule: "LOCKED:OPEN:0",
      trace: { start: { state: "LOCKED", ctx: {} }, entries: [{ event: "OPEN" }] },
    });
  });
});

describe("FSM-35 R3: the library owns the visit key", () => {
  it("FSM-35 AC3: a key on the state alone is marked not exact and reports no absence", () => {
    const exact = exploreMachine(guarded, domain);
    expect(exact.exact).toBe(true);
    expect(kinds(exact.issues)).toEqual(["DEADLOCK", "DEADLOCK"]);
    const lossy = exploreMachine(guarded, { ...domain, abstract: ({ state }) => state });
    expect(lossy.exact).toBe(false);
    // One configuration per state: the abstraction collapses every context of a state.
    expect(lossy.configurations).toBe(4);
    expect(exact.configurations).toBeGreaterThan(lossy.configurations);
    expect(
      lossy.issues.filter((i) =>
        ["CANNOT_FINISH", "RULE_NEVER_FIRED", "STATE_NEVER_REACHED"].includes(i.kind),
      ),
    ).toEqual([]);
  });

  const withGetter = () =>
    Object.defineProperty({}, "at", { get: () => 1, enumerable: true }) as unknown;
  const withSetter = () =>
    Object.defineProperty({}, "at", { set: () => {}, enumerable: true }) as unknown;
  const hidden = () => Object.defineProperty({}, "at", { value: 1, enumerable: false }) as unknown;
  const selfish = () => {
    const o: Record<string, unknown> = {};
    o.self = o;
    return o;
  };
  const extraKey = () => Object.assign([1, 2], { x: 1 }) as unknown;
  const cases: Array<[string, () => unknown, string]> = [
    ["NaN", () => Number.NaN, "ctx.note"],
    ["Infinity", () => Number.POSITIVE_INFINITY, "ctx.note"],
    ["undefined", () => undefined, "ctx.note"],
    ["new Date(0)", () => new Date(0), "ctx.note"],
    ["a function", () => () => 1, "ctx.note"],
    ["1n", () => 1n, "ctx.note"],
    // biome-ignore lint/suspicious/noSparseArray: the sparse array is the input under test
    ["[1, , 3]", () => [1, , 3], "ctx.note[1]"],
    ['an object with a getter "at"', withGetter, "ctx.note.at"],
    ["an object with a symbol key", () => ({ [Symbol("k")]: 1 }), "ctx.note"],
    ["an object that holds itself", selfish, "ctx.note.self"],
    ['[1, 2] with the key "x"', extraKey, "ctx.note"],
    ['an object with a setter "at"', withSetter, "ctx.note.at"],
    ['an object whose "at" is not enumerable', hidden, "ctx.note.at"],
  ];
  cases.forEach(([name, make, path], i) => {
    it(`FSM-35 AC4.${i + 1}: ${name} is CONTEXT_NOT_PLAIN at ${path}`, () => {
      const result = exploreMachine(noteMachine(make), { start: [{ ctx: { note: "start" } }] });
      expect(result.coverage).toBe("bounded");
      expect(result.issues).toContainEqual({
        kind: "CONTEXT_NOT_PLAIN",
        path,
        trace: {
          start: { state: "RUNNING", ctx: { note: "start" } },
          entries: [{ event: "TICK" }],
        },
      });
    });
  });

  it("FSM-35 AC22: an abstraction does not let a context that is not plain data in", () => {
    const result = exploreMachine(
      noteMachine(() => new Date(0)),
      {
        start: [{ ctx: { note: "start" } }],
        abstract: () => 0,
      },
    );
    expect(result.exact).toBe(false);
    expect(result.coverage).toBe("bounded");
    expect(result.issues).toContainEqual({
      kind: "CONTEXT_NOT_PLAIN",
      path: "ctx.note",
      trace: { start: { state: "RUNNING", ctx: { note: "start" } }, entries: [{ event: "TICK" }] },
    });
  });

  it("FSM-35 AC5: equal plain data is one configuration, and -0 is not 0", () => {
    const s = { n: 1 };
    const result = exploreMachine(setMachine, {
      start: [{ ctx: { value: null } }],
      payloads: {
        SET: [
          { a: 1, b: 2 },
          { b: 2, a: 1 },
          { a: 0, b: 0 },
          { a: -0, b: 0 },
          { a: s, b: s },
        ],
      },
    });
    expect(result.configurations).toBe(5);
    expect(result.coverage).toBe("complete");
    // Each rule alone, so two wrong rules cannot cancel out.
    const order = exploreMachine(setMachine, {
      start: [{ ctx: { value: null } }],
      payloads: {
        SET: [
          { a: 1, b: 2 },
          { b: 2, a: 1 },
        ],
      },
    });
    expect(order.configurations).toBe(2);
    const zero = exploreMachine(setMachine, {
      start: [{ ctx: { value: null } }],
      payloads: {
        SET: [
          { a: 0, b: 0 },
          { a: -0, b: 0 },
        ],
      },
    });
    expect(zero.configurations).toBe(3);
  });
});

describe("FSM-35 R4: a limit keeps every defect it found", () => {
  it.each([
    ["1", "maxConfigurations 50", { maxConfigurations: 50 }, 50],
    ["2", "maxDepth 3", { maxDepth: 3 }, 7],
  ] as const)("FSM-35 AC6.%s: %s keeps the INVARIANT at step 1", (_id, _name, limit, configurations) => {
    const result = exploreMachine(meter, {
      start: [{ ctx: { count: 0 } }],
      invariants: countBelowOne,
      ...limit,
    });
    expect(result.coverage).toBe("bounded");
    expect(result.configurations).toBe(configurations);
    expect(result.issues).toEqual([
      {
        kind: "INVARIANT",
        name: "count stays below 1",
        state: "RUNNING",
        ctx: { count: 1 },
        trace: { start: { state: "RUNNING", ctx: { count: 0 } }, entries: [{ event: "TICK" }] },
      },
      {
        kind: "INVARIANT",
        name: "count stays below 1",
        state: "STOPPED",
        ctx: { count: 1 },
        trace: {
          start: { state: "RUNNING", ctx: { count: 0 } },
          entries: [{ event: "TICK" }, { event: "STOP" }],
        },
      },
    ]);
  });

  it.each([
    ["1", 18, "complete"],
    ["2", 17, "bounded"],
  ] as const)("FSM-35 AC20.%s: maxConfigurations %i gives coverage %s", (_id, limit, coverage) => {
    const result = exploreMachine(paymentMachine, { ...domain, maxConfigurations: limit });
    expect(result.coverage).toBe(coverage);
    expect(result.configurations).toBe(limit);
  });
});

describe("FSM-35 R5: rules that never fired and states never reached", () => {
  const run = (amounts: number[], allow?: object) =>
    exploreMachine(order, {
      start: [{ ctx: { amount: 0, large: false } }],
      payloads: { AUTHORIZE: amounts.map((amount) => ({ amount })) },
      ...(allow ? { allow } : {}),
    }).issues;

  it("FSM-35 AC7.1: a thin domain reports the rule large that never fired", () => {
    expect(run([1, 4200])).toEqual([{ kind: "RULE_NEVER_FIRED", rule: "PENDING:AUTHORIZE:large" }]);
  });
  it("FSM-35 AC7.2: allow.unfiredRules accepts it", () => {
    expect(run([1, 4200], { unfiredRules: ["PENDING:AUTHORIZE:large"] })).toEqual([]);
  });
  it("FSM-35 AC7.3: the sample 6000 shows the DEADLOCK of a large order", () => {
    expect(run([1, 4200, 6000])).toMatchObject([
      { kind: "DEADLOCK", state: "AUTHORIZED", ctx: { amount: 6000, large: true } },
    ]);
  });
  it("FSM-35 AC7.4: allow.deadlocks accepts it", () => {
    expect(run([1, 4200, 6000], { deadlocks: ["AUTHORIZED"] })).toEqual([]);
  });

  it("FSM-35 AC8.1: allow of a declared rule returns a result with no issue", () => {
    expect(
      exploreMachine(paymentMachine, {
        ...domain,
        allow: { unfiredRules: ["PENDING:DECLINE:retry"] },
      }).issues,
    ).toEqual([]);
  });
  it.each([
    ["2", { unfiredRules: ["PENDING:DECLINE:retyr"] }, "PENDING:DECLINE:retyr"],
    ["3", { unreachedStates: ["REFUNDED"] }, "REFUNDED"],
  ])("FSM-35 AC8.%s: allow %o throws a TypeError that names it", (_id, allow, name) => {
    expect(() => exploreMachine(paymentMachine, { ...domain, allow: allow as never })).toThrow(
      new RegExp(`TypeError|${name}`),
    );
    expect(() => exploreMachine(paymentMachine, { ...domain, allow: allow as never })).toThrow(
      TypeError,
    );
    expect(() => exploreMachine(paymentMachine, { ...domain, allow: allow as never })).toThrow(
      name,
    );
  });
});

describe("FSM-35 R5: a state never reached", () => {
  const held = defineMachine({
    name: "held",
    context: context<Order>(),
    events: { AUTHORIZE: payload<{ amount: number }>(), CAPTURE: null, HOLD: null, FREE: null },
    initial: "PENDING",
    terminal: ["CAPTURED"],
    transitions: {
      PENDING: {
        AUTHORIZE: [
          { to: "AUTHORIZED", update: ({ payload: p }) => ({ amount: p.amount, large: false }) },
        ],
        HOLD: [{ to: "HELD", guard: () => false }],
      },
      HELD: { FREE: [{ to: "PENDING" }] },
      AUTHORIZED: { CAPTURE: [{ to: "CAPTURED" }] },
      CAPTURED: {},
    },
  });
  const run = (allow?: object) =>
    exploreMachine(held, {
      start: [{ ctx: { amount: 0, large: false } }],
      payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }] },
      ...(allow ? { allow } : {}),
    }).issues;
  it("FSM-35 AC25.1: HELD is never reached, and its rule FREE is not listed again", () => {
    expect(run()).toEqual([
      { kind: "RULE_NEVER_FIRED", rule: "PENDING:HOLD:0" },
      { kind: "STATE_NEVER_REACHED", state: "HELD" },
    ]);
  });
  it("FSM-35 AC25.2: allow of the rule and the state gives no issue", () => {
    expect(run({ unfiredRules: ["PENDING:HOLD:0"], unreachedStates: ["HELD"] })).toEqual([]);
  });
});

describe("FSM-35 R9: repeated starts and starts beyond the limit", () => {
  const failed = { state: "FAILED" as const, ctx: { attempts: 1, amount: 0 } };
  const captured = { state: "CAPTURED" as const, ctx: { attempts: 0, amount: 1 } };
  const cases: readonly [string, ExplorePoints, number | undefined, string, number][] = [
    ["PENDING two times", [{ ctx: fresh }, { ctx: { ...fresh } }], undefined, "complete", 18],
    ["FAILED two times at maxConfigurations 1", [failed, { ...failed }], 1, "complete", 1],
    ["FAILED and CAPTURED at maxConfigurations 1", [failed, captured], 1, "bounded", 1],
    ["FAILED and CAPTURED with no limit", [failed, captured], undefined, "complete", 2],
  ];
  cases.forEach(([name, start, limit, coverage, configurations], i) => {
    it(`FSM-35 AC27.${i + 1}: ${name} gives coverage ${coverage} with ${configurations}`, () => {
      const r = exploreMachine(paymentMachine, {
        ...domain,
        start,
        ...(limit === undefined ? {} : { maxConfigurations: limit }),
      });
      expect(r).toMatchObject({ coverage, configurations });
    });
  });
  it("FSM-35 AC27.5: a start whose ctx is not plain data is reported, and the other start runs", () => {
    const bad = { ctx: { attempts: 0, amount: new Date(0) as unknown as number } };
    const r = exploreMachine(paymentMachine, { ...domain, start: [{ ctx: fresh }, bad] });
    expect(r).toMatchObject({ coverage: "bounded", configurations: 18 });
    expect(r.issues).toContainEqual({
      kind: "CONTEXT_NOT_PLAIN",
      path: "ctx.amount",
      trace: { start: { state: "PENDING", ctx: bad.ctx }, entries: [] },
    });
  });
  it("FSM-35 R8: two starts that are not plain data at one path give two issues", () => {
    const a = { ctx: { attempts: 0, amount: new Date(0) as unknown as number } };
    const b = { ctx: { attempts: 1, amount: new Date(1) as unknown as number } };
    const r = exploreMachine(paymentMachine, { ...domain, start: [a, b] });
    expect(r.issues.filter((x) => x.kind === "CONTEXT_NOT_PLAIN")).toHaveLength(2);
  });
});

describe("FSM-35 R4: a configuration at maxDepth is still probed", () => {
  it("FSM-35 AC26: its fault has maxDepth + 1 entries", () => {
    const overflow = defineMachine({
      name: "meter",
      context: context<Meter>(),
      events: { TICK: null },
      initial: "RUNNING",
      transitions: {
        RUNNING: {
          TICK: [
            {
              to: "RUNNING",
              update: ({ ctx }) => {
                if (ctx.count === 3) throw new Error("overflow");
                return { count: ctx.count + 1 };
              },
            },
          ],
        },
      },
    });
    const r = exploreMachine(overflow, { start: [{ ctx: { count: 0 } }], maxDepth: 3 });
    expect(r.depth).toBe(3);
    const fault = r.issues.find((i) => i.kind === "FAULT");
    expect(fault).toMatchObject({ reason: "UPDATE_FAULT", rule: "RUNNING:TICK:0" });
    expect(fault && "trace" in fault ? fault.trace.entries : []).toHaveLength(4);
  });
});

describe("FSM-35 R13: a rejected promise does not end the process", () => {
  it.each([
    ["1", "invariant"],
    ["2", "abstract"],
  ] as const)("FSM-35 AC24.%s: a rejecting %s is reported", async (_id, which) => {
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => seen.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const reject = () => Promise.reject(new Error("later"));
      const result = exploreMachine(paymentMachine, {
        ...domain,
        ...(which === "invariant"
          ? { invariants: { "async check": reject as unknown as () => boolean } }
          : { abstract: reject }),
      });
      await new Promise((r) => setTimeout(r, 10));
      if (which === "invariant") {
        expect(result.issues[0]).toMatchObject({ kind: "INVARIANT", name: "async check" });
        expect((result.issues[0] as { cause: unknown }).cause).toBeInstanceOf(TypeError);
      } else {
        expect(result.issues).toContainEqual(
          expect.objectContaining({ kind: "CONTEXT_NOT_PLAIN", path: "abstract" }),
        );
      }
      expect(seen).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });
});

describe("FSM-35 R6: cost grows with the configurations", () => {
  it("FSM-35 AC9: a chain of 200,000 configurations finishes with one 1-entry trace", () => {
    const result = exploreMachine(meter, {
      start: [{ ctx: { count: 0 } }],
      invariants: countBelowOne,
      maxConfigurations: 200_000,
    });
    expect(result.coverage).toBe("bounded");
    expect(result.configurations).toBe(200_000);
    expect(result.depth).toBe(100_000);
    expect(kinds(result.issues)).toEqual(["INVARIANT", "INVARIANT"]);
    const lengths = result.issues.map(
      (i) => (i as { trace: ExploreTrace<typeof meter> }).trace.entries.length,
    );
    expect(lengths).toEqual([1, 2]);
  });
});

describe("FSM-35 R7: a guard or an update that is not stable", () => {
  const alternating = () => {
    let calls = 0;
    return () => {
      calls++;
      return calls % 2 === 1;
    };
  };
  const firstFalse = () => {
    let calls = 0;
    return () => calls++ > 0;
  };
  const cases: Array<[string, () => (input: { ctx: { cycles: number } }) => boolean]> = [
    ["a guard that returns true on odd calls of a counter", alternating],
    [
      "a guard that adds 1 to ctx.cycles and returns true",
      () =>
        ({ ctx }) => {
          (ctx as { cycles: number }).cycles++;
          return true;
        },
    ],
    ["a guard that returns false on its first call and true after", firstFalse],
    [
      "a guard that throws on its first call and returns true after",
      () => {
        let calls = 0;
        return () => {
          if (calls++ === 0) throw new Error("sensor");
          return true;
        };
      },
    ],
  ];
  cases.forEach(([name, make], i) => {
    it(`FSM-35 AC10.${i + 1}: ${name} is UNSTABLE on RED:NEXT:0`, () => {
      const result = exploreMachine(light(make()), { start: [{ ctx: { cycles: 0 } }] });
      expect(result.issues).toContainEqual({
        kind: "UNSTABLE",
        rule: "RED:NEXT:0",
        trace: {
          start: result.issues.find((x) => x.kind === "UNSTABLE")?.trace.start,
          entries: [{ event: "NEXT" }],
        },
      });
    });
  });
});

describe("FSM-35 R7: a rule that succeeds first and faults later", () => {
  it("FSM-35 AC10.5: the first fault of a rule that already succeeded runs two times", () => {
    let thrown = false;
    const counting = defineMachine({
      name: "light",
      context: context<{ cycles: number }>(),
      events: { NEXT: null },
      initial: "RED",
      transitions: {
        RED: {
          NEXT: [
            {
              to: "GREEN",
              guard: ({ ctx }) => {
                if (ctx.cycles === 1 && !thrown) {
                  thrown = true;
                  throw new Error("sensor");
                }
                return ctx.cycles < 2;
              },
            },
          ],
        },
        GREEN: { NEXT: [{ to: "YELLOW" }] },
        YELLOW: { NEXT: [{ to: "RED", update: ({ ctx }) => ({ cycles: ctx.cycles + 1 }) }] },
      },
    });
    const result = exploreMachine(counting, { start: [{ ctx: { cycles: 0 } }] });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "UNSTABLE", rule: "RED:NEXT:0" }),
    );
    const unstable = result.issues.find((i) => i.kind === "UNSTABLE");
    if (!unstable || !("trace" in unstable)) throw new Error("no UNSTABLE trace");
    // Three NEXT reach RED with one cycle, and the fourth NEXT is the probe that faulted once.
    expect(unstable.trace).toEqual({
      start: { state: "RED", ctx: { cycles: 0 } },
      entries: [{ event: "NEXT" }, { event: "NEXT" }, { event: "NEXT" }, { event: "NEXT" }],
    });
    expect(
      replay(counting, unstable.trace.start, unstable.trace.entries.slice(0, -1)),
    ).toMatchObject({ ok: true, state: "RED", ctx: { cycles: 1 } });
  });
});

describe("FSM-35 R7: a next context or a payload that changes between two runs", () => {
  it("FSM-35 AC10.6: an update that returns a new count on each call is UNSTABLE", () => {
    let n = 0;
    const counting = defineMachine({
      name: "light",
      context: context<{ cycles: number }>(),
      events: { NEXT: null },
      initial: "RED",
      transitions: {
        RED: { NEXT: [{ to: "GREEN", update: () => ({ cycles: n++ }) }] },
        GREEN: { NEXT: [{ to: "YELLOW" }] },
        YELLOW: { NEXT: [{ to: "RED" }] },
      },
    });
    const result = exploreMachine(counting, { start: [{ ctx: { cycles: 0 } }] });
    const unstable = result.issues.find((i) => i.kind === "UNSTABLE");
    expect(unstable).toMatchObject({ kind: "UNSTABLE", rule: "RED:NEXT:0" });
    if (!unstable || !("trace" in unstable)) throw new Error("no UNSTABLE trace");
    // The first probe of RED is unstable: the trace is that one NEXT from the start.
    expect(unstable.trace).toEqual({
      start: { state: "RED", ctx: { cycles: 0 } },
      entries: [{ event: "NEXT" }],
    });
    expect(
      replay(counting, unstable.trace.start, unstable.trace.entries.slice(0, -1)),
    ).toMatchObject({ ok: true, state: "RED" });
  });

  it("FSM-35 AC10.7: a guard that adds 1 to payload.step is UNSTABLE", () => {
    const stepping = defineMachine({
      name: "light",
      context: context<{ cycles: number }>(),
      events: { NEXT: payload<{ step: number }>() },
      initial: "RED",
      transitions: {
        RED: {
          NEXT: [
            {
              to: "GREEN",
              guard: ({ payload: p }) => {
                (p as { step: number }).step++;
                return true;
              },
            },
          ],
        },
        GREEN: { NEXT: [{ to: "YELLOW" }] },
        YELLOW: { NEXT: [{ to: "RED" }] },
      },
    });
    const sample = { step: 1 };
    const result = exploreMachine(stepping, {
      start: [{ ctx: { cycles: 0 } }],
      payloads: { NEXT: [sample] },
    });
    const unstable = result.issues.find((i) => i.kind === "UNSTABLE");
    expect(unstable).toMatchObject({ kind: "UNSTABLE", rule: "RED:NEXT:0" });
    if (!unstable || !("trace" in unstable)) throw new Error("no UNSTABLE trace");
    // Each entry of NEXT carries its payload, and the prefix before the last entry replays.
    expect(unstable.trace.start).toEqual({ state: "RED", ctx: { cycles: 0 } });
    expect(unstable.trace.entries).toHaveLength(1);
    // The entry holds the caller's own sample, which the guard changed on each run.
    expect(unstable.trace.entries[0]).toEqual({ event: "NEXT", payload: sample });
    expect((unstable.trace.entries[0] as { payload: unknown }).payload).toBe(sample);
    expect(
      replay(stepping, unstable.trace.start, unstable.trace.entries.slice(0, -1)),
    ).toMatchObject({ ok: true, state: "RED" });
  });
});

describe("FSM-35 R2: an allowed deadlock is an end for its predecessors", () => {
  const gate = defineMachine({
    name: "gate",
    initial: "IDLE",
    events: { GO: null, PASS: null },
    terminal: ["DONE"],
    transitions: {
      IDLE: { GO: [{ to: "WAITING" }] },
      WAITING: { PASS: [{ to: "DONE", guard: () => false }] },
      DONE: {},
    },
  });
  it("FSM-35 AC35.2: a state whose only end is an allowed deadlock gets no CANNOT_FINISH", () => {
    const allowed = exploreMachine(gate, {
      start: [{ ctx: {} }],
      allow: {
        deadlocks: ["WAITING"],
        unfiredRules: ["WAITING:PASS:0"],
        unreachedStates: ["DONE"],
      },
    });
    expect(allowed).toMatchObject({ coverage: "complete", issues: [] });
  });
  it("FSM-35 AC35.1: with no allowance, IDLE cannot finish", () => {
    const plain = exploreMachine(gate, { start: [{ ctx: {} }] });
    expect(kinds(plain.issues)).toEqual([
      "DEADLOCK",
      "CANNOT_FINISH",
      "RULE_NEVER_FIRED",
      "STATE_NEVER_REACHED",
    ]);
    expect(plain.issues).toMatchObject([
      { kind: "DEADLOCK", state: "WAITING", refused: ["WAITING:PASS:0"] },
      { kind: "CANNOT_FINISH", state: "IDLE" },
      { kind: "RULE_NEVER_FIRED", rule: "WAITING:PASS:0" },
      { kind: "STATE_NEVER_REACHED", state: "DONE" },
    ]);
  });
});

describe("FSM-35 R7: a guard fault and an update fault of one rule are two marks", () => {
  it("FSM-35 AC10.8: an update fault after a guard fault of the same rule still runs two times", () => {
    let updates = 0;
    const twoFaults = defineMachine({
      name: "light",
      context: context<{ cycles: number }>(),
      events: { NEXT: null },
      initial: "RED",
      transitions: {
        RED: {
          NEXT: [
            {
              to: "GREEN",
              guard: ({ ctx }) => {
                if (ctx.cycles === 0) throw new Error("sensor");
                return true;
              },
              update: ({ ctx }) => {
                if (updates++ === 0) throw new Error("motor");
                return ctx;
              },
            },
          ],
        },
        GREEN: { NEXT: [{ to: "YELLOW" }] },
        YELLOW: { NEXT: [{ to: "RED" }] },
      },
    });
    const result = exploreMachine(twoFaults, {
      start: [{ ctx: { cycles: 0 } }, { ctx: { cycles: 1 } }],
    });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "FAULT", reason: "GUARD_FAULT", rule: "RED:NEXT:0" }),
    );
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "UNSTABLE", rule: "RED:NEXT:0" }),
    );
    // The update fault is on the second start, and its input is the one NEXT of the trace.
    const unstable = result.issues.find((i) => i.kind === "UNSTABLE");
    expect(unstable && "trace" in unstable ? unstable.trace : null).toEqual({
      start: { state: "RED", ctx: { cycles: 1 } },
      entries: [{ event: "NEXT" }],
    });
  });
});

describe("FSM-35 R8: an event named constructor or __proto__ is an own key", () => {
  // JSON.parse makes "__proto__" an own key, as a literal would set the prototype.
  const events = JSON.parse('{"constructor": null, "__proto__": null}');
  events.constructor = payload<{ n: number }>();
  Object.defineProperty(events, "__proto__", {
    value: payload<{ n: number }>(),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const ready = JSON.parse('{"constructor": [{ "to": "DONE" }], "__proto__": [{ "to": "DONE" }]}');
  const keys = defineMachine({
    name: "keys",
    context: context<Record<string, never>>(),
    events,
    initial: "READY",
    terminal: ["DONE"],
    transitions: { READY: ready, DONE: {} },
  } as never) as never;
  const own = () => {
    const payloads = JSON.parse('{"constructor": [{ "n": 1 }], "__proto__": [{ "n": 2 }]}');
    return payloads;
  };
  it("FSM-35 AC33.1: own sample lists for both events explore both rules", () => {
    const r = exploreMachine(keys, { start: [{ ctx: {} }], payloads: own() } as never) as {
      coverage: string;
      configurations: number;
      issues: readonly unknown[];
    };
    expect(r).toMatchObject({ coverage: "complete", configurations: 2, issues: [] });
  });
  it("FSM-35 AC33.2: a constructor list that is inherited is refused", () => {
    const inherited = Object.create({ constructor: [{ n: 1 }] });
    Object.defineProperty(inherited, "__proto__", { value: [{ n: 2 }], enumerable: true });
    expect(() =>
      exploreMachine(keys, { start: [{ ctx: {} }], payloads: inherited } as never),
    ).toThrow(TypeError);
  });
  it("FSM-35 AC33.3: an own __proto__ list with no constructor key names constructor", () => {
    const payloads = JSON.parse('{"__proto__": [{ "n": 2 }]}');
    expect(() => exploreMachine(keys, { start: [{ ctx: {} }], payloads } as never)).toThrow(
      "constructor",
    );
  });
});

describe("FSM-35 R3: an abstract that throws or returns a value that is not plain data", () => {
  const start = [{ ctx: { count: 0 } }];
  it("FSM-35 AC34.1: an abstract that throws gives a TypeError with that cause", () => {
    const lossy = new Error("lossy");
    let thrown: unknown;
    try {
      exploreMachine(meter, {
        start,
        abstract: () => {
          throw lossy;
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toContain("abstract");
    expect((thrown as TypeError).cause).toBe(lossy);
  });
  it("FSM-35 AC34.2: a nested value is reported at abstract.note, and its trace replays in full", () => {
    const r = exploreMachine(meter, {
      start,
      abstract: ({ ctx }) => (ctx.count === 0 ? { note: "start" } : { note: new Date(0) }),
    });
    expect(r).toMatchObject({ exact: false, coverage: "bounded" });
    const issue = r.issues.find((i) => i.kind === "CONTEXT_NOT_PLAIN");
    expect(issue).toMatchObject({ kind: "CONTEXT_NOT_PLAIN", path: "abstract.note" });
    const trace = (issue as { trace: ExploreTrace<typeof meter> }).trace;
    // The replay reaches the configuration whose abstraction holds the Date.
    expect(replay(meter, trace.start, trace.entries)).toMatchObject({
      ok: true,
      state: "RUNNING",
      ctx: { count: 1 },
    });
  });
});

describe("FSM-35 R8: a malformed domain throws before any guard runs", () => {
  let calls = 0;
  let getterRuns = 0;
  const counted = defineMachine({
    name: "payment",
    context: context<Payment>(),
    events: {
      AUTHORIZE: payload<{ amount: number }>(),
      DECLINE: null,
      CAPTURE: null,
      TIMEOUT: null,
    },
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
            guard: ({ ctx }) => {
              calls++;
              return ctx.attempts < 2;
            },
            update: ({ ctx }) => ({ ...ctx, attempts: ctx.attempts + 1 }),
          },
          { id: "give-up", to: "FAILED" },
        ],
        TIMEOUT: [{ to: "FAILED" }],
      },
      AUTHORIZED: { CAPTURE: [{ to: "CAPTURED" }] },
      CAPTURED: {},
      FAILED: {},
    },
  });
  afterEach(() => {
    calls = 0;
  });
  const getterSamples = Object.defineProperty([], 0, {
    get: () => ({ amount: 1 }),
    enumerable: true,
  });
  // biome-ignore lint/suspicious/noSparseArray: the hole is the input under test
  const sparseStart = [, { ctx: fresh }];
  // biome-ignore lint/suspicious/noSparseArray: the hole is the input under test
  const sparseSamples = [, { amount: 1 }];
  // biome-ignore lint/suspicious/noSparseArray: the hole is the input under test
  const sparseAllow = [, "FAILED"];
  const cases: Array<
    [string, Record<string, unknown>, ErrorConstructor | typeof RangeError, string]
  > = [
    ["no AUTHORIZE key in payloads", { start: domain.start, payloads: {} }, TypeError, "AUTHORIZE"],
    ["AUTHORIZE: []", { start: domain.start, payloads: { AUTHORIZE: [] } }, TypeError, "AUTHORIZE"],
    [
      "AUTHORIZE: [undefined]",
      { start: domain.start, payloads: { AUTHORIZE: [undefined] } },
      TypeError,
      "AUTHORIZE",
    ],
    [
      "DECLINE: [{}] in payloads",
      { ...domain, payloads: { ...domain.payloads, DECLINE: [{}] } },
      TypeError,
      "DECLINE",
    ],
    ["start: []", { ...domain, start: [] }, TypeError, "start"],
    [
      'a start in the state "LOST"',
      { ...domain, start: [{ state: "LOST", ctx: fresh }] },
      TypeError,
      "LOST",
    ],
    [
      "the option payload in place of payloads",
      { start: domain.start, payload: domain.payloads },
      TypeError,
      "payload",
    ],
    ["maxConfigurations: 0", { ...domain, maxConfigurations: 0 }, RangeError, "maxConfigurations"],
    ["maxDepth: -1", { ...domain, maxDepth: -1 }, RangeError, "maxDepth"],
    ["start: [, { ctx }] (a hole)", { ...domain, start: sparseStart }, TypeError, "start[0]"],
    ["a start with no ctx", { ...domain, start: [{ state: "PENDING" }] }, TypeError, "start[0]"],
    [
      "AUTHORIZE: [, { amount: 1 }] (a hole)",
      { start: domain.start, payloads: { AUTHORIZE: sparseSamples } },
      TypeError,
      "payloads.AUTHORIZE[0]",
    ],
    [
      "AUTHORIZE with a getter at index 0",
      { start: domain.start, payloads: { AUTHORIZE: getterSamples } },
      TypeError,
      "payloads.AUTHORIZE[0]",
    ],
    [
      "invariants: { positive: true }",
      { ...domain, invariants: { positive: true } },
      TypeError,
      "positive",
    ],
    ["allow: { deadlock: [] }", { ...domain, allow: { deadlock: [] } }, TypeError, "deadlock"],
    ["abstract: 1", { ...domain, abstract: 1 }, TypeError, "abstract"],
    [
      "start: { length: 1, 0: { ctx } }",
      { ...domain, start: { length: 1, 0: { ctx: fresh } } },
      TypeError,
      "start",
    ],
    [
      'allow: { deadlocks: [, "FAILED"] }',
      { ...domain, allow: { deadlocks: sparseAllow } },
      TypeError,
      "allow.deadlocks[0]",
    ],
    [
      "a start with the key note",
      { ...domain, start: [{ ctx: fresh, note: 1 }] },
      TypeError,
      "note",
    ],
    ["invariants: []", { ...domain, invariants: [] }, TypeError, "invariants"],
    ["allow: new Date(0)", { ...domain, allow: new Date(0) }, TypeError, "allow"],
    [
      "an invariant with a symbol key",
      { ...domain, invariants: { [Symbol("x")]: () => true } },
      TypeError,
      "symbol",
    ],
    [
      "payloads that inherit AUTHORIZE and have no own key",
      { ...domain, payloads: Object.create({ AUTHORIZE: [{ amount: 1 }] }) },
      TypeError,
      "payloads must be a plain object",
    ],
    [
      "payloads with the own key constructor",
      { ...domain, payloads: { ...domain.payloads, constructor: [{}] } },
      TypeError,
      "constructor",
    ],
    [
      "payloads with the own key __proto__",
      { ...domain, payloads: { ...domain.payloads, ...JSON.parse('{"__proto__": [{}]}') } },
      TypeError,
      "__proto__",
    ],
    [
      "options whose payloads is a getter, which runs 0 times",
      Object.defineProperty({ start: domain.start }, "payloads", {
        enumerable: true,
        get: () => {
          getterRuns++;
          return domain.payloads;
        },
      }),
      TypeError,
      "payloads",
    ],
  ];
  cases.forEach(([name, options, error, word], i) => {
    it(`FSM-35 AC11.${i + 1}: ${name} throws ${error.name} that names ${word}`, () => {
      expect(() => exploreMachine(counted, options as never)).toThrow(error);
      expect(() => exploreMachine(counted, options as never)).toThrow(word);
      expect(calls).toBe(0);
      expect(getterRuns).toBe(0);
    });
  });

  it(`FSM-35 AC11.${cases.length + 1}: a copy of the machine that is not defined throws InvalidMachineDefinitionError`, () => {
    const copy = { ...counted };
    expect(() => exploreMachine(copy as never, domain as never)).toThrow(
      InvalidMachineDefinitionError,
    );
    expect(() => exploreMachine(copy as never, domain as never)).toThrow("defineMachine");
    expect(calls).toBe(0);
  });

  it("FSM-35 AC21: a valid domain passes the checks and runs the guards", () => {
    expect(exploreMachine(counted, domain).coverage).toBe("complete");
    expect(
      exploreMachine(counted, { ...domain, maxConfigurations: undefined, maxDepth: undefined })
        .configurations,
    ).toBe(18);
    expect(calls).toBeGreaterThan(0);
  });
});

describe("FSM-35 R9: several start points", () => {
  it("FSM-35 AC12: a stored row that is already stuck is reported from its own start", () => {
    const row = { state: "AUTHORIZED", ctx: { attempts: 2, amount: 50 } } as const;
    const result = exploreMachine(guarded, { ...domain, start: [{ ctx: fresh }, row] });
    expect(result.issues).toContainEqual({
      kind: "DEADLOCK",
      state: "AUTHORIZED",
      ctx: { attempts: 2, amount: 50 },
      refused: ["AUTHORIZED:CAPTURE:0"],
      trace: { start: row, entries: [] },
    });
  });
});

describe("FSM-35 R10: every trace replays", () => {
  type AnyIssue = ExploreIssue<typeof guarded>;
  const all: Array<[string, Parameters<typeof replay>[0], readonly AnyIssue[]]> = [
    ["guarded", guarded, ac2Cases.deadlocks().issues as readonly AnyIssue[]],
    ["door", door, ac2Cases.door().issues as never],
    ["lock", lock, ac2Cases.lock().issues as never],
    ["zero", paymentMachine, ac2Cases.zero().issues as never],
    ["throwing", paymentMachine, ac2Cases.throwing().issues as never],
    ...(
      [
        { guard: () => "yes" },
        {
          update: (): never => {
            throw new Error("motor");
          },
        },
        { update: (): undefined => undefined },
      ] as const
    ).map((branch, i): [string, Parameters<typeof replay>[0], readonly AnyIssue[]] => {
      const m = defineMachine({
        name: "lock",
        initial: "LOCKED",
        events: { OPEN: null },
        terminal: ["OPEN"],
        transitions: { LOCKED: { OPEN: [{ to: "OPEN", ...branch } as never] }, OPEN: {} },
      });
      return [`lock ${i}`, m, exploreMachine(m, { start: [{ ctx: {} }] }).issues as never];
    }),
    [
      "says yes",
      paymentMachine,
      exploreMachine(paymentMachine, {
        ...domain,
        invariants: { "says yes": () => "yes" as unknown as boolean },
      }).issues as never,
    ],
    [
      "stored row",
      guarded,
      exploreMachine(guarded, {
        ...domain,
        start: [{ state: "AUTHORIZED", ctx: { attempts: 2, amount: 50 } }],
      }).issues as readonly AnyIssue[],
    ],
  ];
  it("FSM-35 AC13: each DEADLOCK, INVARIANT, CANNOT_FINISH and FAULT trace replays to its issue", () => {
    let checked = 0;
    const perCase = new Map<string, number>();
    for (const [name, machine, issues] of all) {
      for (const issue of issues) {
        if (!("trace" in issue)) continue;
        const res = replay(machine, issue.trace.start, issue.trace.entries as never);
        if (issue.kind === "FAULT") {
          expect(res.ok).toBe(false);
          if (res.ok) continue;
          expect(res.at).toBe(issue.trace.entries.length - 1);
          expect(res.failure).toMatchObject({ reason: issue.reason, rule: issue.rule });
        } else if ("state" in issue && "ctx" in issue) {
          expect(res).toMatchObject({ ok: true, state: issue.state, ctx: issue.ctx });
        }
        checked++;
        perCase.set(name, (perCase.get(name) ?? 0) + 1);
      }
    }
    // Every case gives at least one trace, so no case passes with nothing checked.
    expect(all.filter(([name]) => !perCase.has(name)).map(([name]) => name)).toEqual([]);
    expect(checked).toBe(14);
    // The entries of an UNSTABLE or CONTEXT_NOT_PLAIN trace, but the last, replay ok, and the
    // last is the input that gave two outcomes.
    let calls = 0;
    const flipping = light(() => calls++ % 2 === 0);
    const unstable = exploreMachine(flipping, { start: [{ ctx: { cycles: 0 } }] });
    const shaky = unstable.issues.find((i) => i.kind === "UNSTABLE");
    if (!shaky || !("trace" in shaky)) throw new Error("no UNSTABLE");
    expect(shaky.trace.entries.at(-1)).toEqual({ event: "NEXT" });
    expect(replay(flipping, shaky.trace.start, shaky.trace.entries.slice(0, -1)).ok).toBe(true);
    const notPlain = exploreMachine(
      noteMachine(() => Number.NaN),
      { start: [{ ctx: { note: "a" } }] },
    );
    const [issue] = notPlain.issues as readonly ExploreIssue<ReturnType<typeof noteMachine>>[];
    if (!issue || !("trace" in issue)) throw new Error("no trace");
    const head = issue.trace.entries.slice(0, -1);
    expect(
      replay(
        noteMachine(() => Number.NaN),
        issue.trace.start,
        head,
      ).ok,
    ).toBe(true);
  });
});

describe("FSM-35 R11: verifyMachine with explore", () => {
  it("FSM-35 AC14.1: the payment machine passes with violations [] and a complete exploration", () => {
    const report = verifyMachine(paymentMachine, { explore: domain });
    expect(report.violations).toEqual([]);
    expect(report.exploration).toMatchObject({ coverage: "complete", issues: [] });
  });

  const thrown = (fn: () => unknown): MachineVerificationError => {
    try {
      fn();
    } catch (err) {
      if (err instanceof MachineVerificationError) return err;
      throw err;
    }
    throw new Error("no error");
  };

  it("FSM-35 AC14.2: guarded throws with DEADLOCK and the numbered trace lines", () => {
    const err = thrown(() => verifyMachine(guarded, { explore: domain }));
    expect(err.message).toContain("DEADLOCK");
    expect(err.message).toContain("1. DECLINE");
    expect(err.message).toContain("2. DECLINE");
    expect(err.message).toContain('3. AUTHORIZE {"amount":1}');
    expect(err.exploration?.issues).toHaveLength(2);
    expect(err.violations).toEqual([]);
  });

  it("FSM-35 AC14.3: an open counter with no limit throws and names maxConfigurations 10000", () => {
    const err = thrown(() => verifyMachine(meter, { explore: { start: [{ ctx: { count: 0 } }] } }));
    expect(err.message).toContain("maxConfigurations 10000");
  });

  it("FSM-35 AC14.4: maxConfigurations 100 returns a bounded exploration with no issue", () => {
    const report = verifyMachine(meter, {
      explore: { start: [{ ctx: { count: 0 } }], maxConfigurations: 100 },
    });
    expect(report.exploration).toMatchObject({ coverage: "bounded", issues: [] });
  });

  it("FSM-35 AC14.5: maxDepth 50000 alone still throws on the default limit", () => {
    const err = thrown(() =>
      verifyMachine(meter, { explore: { start: [{ ctx: { count: 0 } }], maxDepth: 50_000 } }),
    );
    expect(err.message).toContain("maxConfigurations 10000");
  });

  describe("FSM-35 AC14: docs/testing.md states what the call does", () => {
    const testingDocs = readFileSync(join(ROOT, "docs", "testing.md"), "utf8").replace(/\s+/g, " ");

    it("FSM-35 AC14: the docs say the call, not TypeScript, refuses an empty sample list", () => {
      // The public type allows [], so the runtime is the check that refuses it.
      const empty: ExploreOptions<typeof paymentMachine> = {
        ...domain,
        payloads: { AUTHORIZE: [] },
      };
      expect(() => exploreMachine(paymentMachine, empty)).toThrow(TypeError);
      expect(testingDocs).toContain(
        "TypeScript refuses a missing list, and the call throws a `TypeError` on a missing or an empty list.",
      );
      expect(testingDocs).not.toContain(
        "TypeScript and the call refuse a missing or an empty list",
      );
    });

    it("FSM-35 AC14: the docs say maxDepth alone can return bounded or throw on the default limit", () => {
      const start = [{ ctx: { count: 0 } }];
      expect(verifyMachine(meter, { explore: { start, maxDepth: 20 } }).exploration.coverage).toBe(
        "bounded",
      );
      expect(() => verifyMachine(meter, { explore: { start, maxDepth: 50_000 } })).toThrow(
        "maxConfigurations 10000",
      );
      expect(testingDocs).toContain(
        "the call returns a bounded result when the depth stops the search first, and throws when the default limit stops it first.",
      );
      expect(testingDocs).not.toContain("Set `maxConfigurations` or `maxDepth` to choose a bound");
    });

    it("FSM-35 AC14: the docs state exactness, sampled stability, the cost limits and the trace size", () => {
      const what = testingDocs.slice(testingDocs.indexOf("### What a result means"));
      expect(what).not.toContain("Only then does an empty issue list show");
      expect(what).not.toContain("Every issue in the list is still real, with a real trace.");
      for (const line of [
        'Only with `coverage: "complete"` and `exact: true` does an empty issue list show',
        "With `abstract`, two configurations can share a key, so a complete search can still miss a defect.",
        "a replay of it can give one outcome, because the guard or the update is not pure.",
        "So `exact` means equal plain data.",
        "gets no second run of its own.",
        "the internal slots (such as a `Date` whose prototype was changed)",
        "A change to a value that is not plain data cannot be compared.",
        "A proxy's traps, a nested exploration on the same values, and a promise from another realm",
        "the size of the `allow` lists, or the length of the traces the result returns.",
        "the property attributes or the extensibility of a value, or that changes a value it gets",
        "The explorer samples purity; it does not check every run.",
        "On the first success, the first refusal, the first guard fault and the first update fault of each rule, the probe runs two times; other probes run once.",
        "a guard that runs only on a later probe can change with no report",
        "The limits do not bound the size of each context and payload",
        "**Traces.** Each issue that has a trace holds the whole event sequence from its start",
      ]) {
        expect(what, line).toContain(line);
      }
    });
  });

  it("FSM-35 AC14.6: maxDepth 20 returns a bounded exploration with no issue", () => {
    const report = verifyMachine(meter, {
      explore: { start: [{ ctx: { count: 0 } }], maxDepth: 20 },
    });
    expect(report.exploration).toMatchObject({ coverage: "bounded", issues: [] });
  });

  it("FSM-35 AC14.7: a graph violation comes before the DEADLOCK in the message", () => {
    const err = thrown(() => verifyMachine(guardedWithRefund, { explore: domain }));
    expect(err.violations.map((v) => v.kind)).toEqual(["UNUSED_EVENT"]);
    expect(err.message.indexOf("REFUND")).toBeLessThan(err.message.indexOf("DEADLOCK"));
    expect(err.message.indexOf("REFUND")).toBeGreaterThan(-1);
  });

  it("FSM-35 AC14.9: an event name with a line break prints on one line as a JSON string", () => {
    const odd = defineMachine({
      name: "door",
      initial: "LOCKED",
      events: { "OPEN\nCLOSE": null },
      terminal: ["OPEN"],
      transitions: {
        LOCKED: {
          "OPEN\nCLOSE": [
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
    });
    const err = thrown(() => verifyMachine(odd, { explore: { start: [{ ctx: {} }] } }));
    expect(err.message).toContain('1. "OPEN\\nCLOSE"');
    expect(err.message.split("\n").filter((l) => l.includes("CLOSE"))).toHaveLength(2);
  });

  it("FSM-35 AC14.10: an explore option that is a getter throws a TypeError and never runs", () => {
    let ran = 0;
    const options = Object.defineProperty({}, "explore", {
      get: () => {
        ran++;
        return domain;
      },
      enumerable: true,
    });
    expect(() => verifyMachine(paymentMachine, options as never)).toThrow(TypeError);
    expect(() => verifyMachine(paymentMachine, options as never)).toThrow("explore");
    expect(ran).toBe(0);
  });

  it("FSM-35 AC14.11: a graph violation alone throws, with an exploration that has no issue", () => {
    const refundOnly = defineMachine({
      name: "payment",
      context: context<Payment>(),
      events: {
        AUTHORIZE: payload<{ amount: number }>(),
        DECLINE: null,
        CAPTURE: null,
        TIMEOUT: null,
        REFUND: null,
      },
      initial: "PENDING",
      terminal: ["CAPTURED", "FAILED"],
      transitions: {
        PENDING: {
          AUTHORIZE: [
            { to: "AUTHORIZED", update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }) },
          ],
          DECLINE: [{ to: "FAILED" }],
          TIMEOUT: [{ to: "FAILED" }],
        },
        AUTHORIZED: { CAPTURE: [{ to: "CAPTURED" }] },
        CAPTURED: {},
        FAILED: {},
      },
    });
    const err = thrown(() => verifyMachine(refundOnly, { explore: domain }));
    expect(err.violations.map((v) => v.kind)).toEqual(["UNUSED_EVENT"]);
    expect(err.exploration?.issues).toEqual([]);
  });

  it("FSM-35 AC14.12: maxDepth 4000 stays inside the default limit and returns bounded", () => {
    const report = verifyMachine(meter, {
      explore: { start: [{ ctx: { count: 0 } }], maxDepth: 4000 },
    });
    expect(report.exploration).toMatchObject({
      coverage: "bounded",
      issues: [],
      configurations: 8001,
    });
  });

  it("FSM-35 AC14.13: where both limits meet, the depth limit is read first and returns bounded", () => {
    const tick = defineMachine({
      name: "tick",
      context: context<Meter>(),
      events: { TICK: null, STOP: null },
      initial: "RUNNING",
      terminal: ["STOPPED"],
      transitions: {
        RUNNING: {
          TICK: [{ to: "RUNNING", update: ({ ctx }) => ({ count: ctx.count + 1 }) }],
          STOP: [{ to: "STOPPED", guard: () => false }],
        },
        STOPPED: {},
      },
    });
    const report = verifyMachine(tick, {
      explore: { start: [{ ctx: { count: 0 } }], maxDepth: 9999 },
    });
    expect(report.violations).toEqual([]);
    expect(report.exploration).toMatchObject({
      coverage: "bounded",
      issues: [],
      configurations: 10_000,
      depth: 9999,
    });
  });

  it("FSM-35 AC14.8: a payload with a throwing toJSON prints as [not plain data] and never runs", () => {
    let ran = 0;
    const sample = {
      toJSON() {
        ran++;
        throw new Error("no");
      },
    };
    const err = thrown(() =>
      verifyMachine(setMachine, {
        explore: {
          start: [{ ctx: { value: null } }],
          payloads: { SET: [sample] },
        },
      }),
    );
    expect(err.message).toMatch(/CONTEXT_NOT_PLAIN at ctx\.value\.toJSON$/m);
    expect(err.message).toContain("1. SET [not plain data]");
    expect(ran).toBe(0);
  });
});

describe("FSM-35 R12: no byte is added to the core", () => {
  it("FSM-35 AC16: the explorer imports no node: module and no Node builtin", () => {
    const file = join(ROOT, "src", "testing", "explore.ts");
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
    const specs: string[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        specs.push((node.moduleSpecifier as ts.StringLiteral).text);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        specs.push((node.arguments[0] as ts.StringLiteral).text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    const loaders: string[] = [];
    const scan = (node: ts.Node) => {
      if (ts.isImportEqualsDeclaration(node)) loaders.push(node.getText(sf));
      if (ts.isImportTypeNode(node)) loaders.push(node.getText(sf));
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword) loaders.push(node.getText(sf));
        if (ts.isIdentifier(callee) && callee.text === "require") loaders.push(node.getText(sf));
      }
      ts.forEachChild(node, scan);
    };
    scan(sf);
    expect(loaders).toEqual([]);
    const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
    expect(specs.length).toBeGreaterThan(0);
    expect(specs.filter((s) => s.startsWith("node:") || builtins.has(s))).toEqual([]);
  });
});

describe("FSM-35 R13: exploration is silent, clock-free and frozen", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("FSM-35 AC17: no console, no correlate, no clock, and frozen results", () => {
    const correlate = vi.fn(() => ({}));
    const spied = defineMachine({
      name: "payment",
      context: context<Payment>(),
      correlate,
      events: { AUTHORIZE: payload<{ amount: number }>(), CAPTURE: null },
      initial: "PENDING",
      terminal: ["CAPTURED"],
      transitions: {
        PENDING: {
          AUTHORIZE: [
            { to: "AUTHORIZED", update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }) },
          ],
        },
        AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", guard: ({ ctx }) => ctx.attempts < 2 }] },
        CAPTURED: {},
      },
    });
    const methods = Object.keys(console).filter(
      (m) => typeof (console as unknown as Record<string, unknown>)[m] === "function",
    ) as (keyof Console)[];
    expect(methods.length).toBeGreaterThan(6);
    const consoles = methods.map((m) => vi.spyOn(console, m as "log"));
    vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("clock");
    });
    vi.spyOn(performance, "now").mockImplementation(() => {
      throw new Error("clock");
    });
    const RealDate = Date;
    vi.stubGlobal(
      "Date",
      new Proxy(RealDate, {
        construct() {
          throw new Error("clock");
        },
      }),
    );
    const callerCtx = { attempts: 2, amount: 0 };
    const sample = { amount: 1 };
    const result = exploreMachine(spied, {
      start: [{ ctx: callerCtx }],
      payloads: { AUTHORIZE: [sample] },
    });
    vi.unstubAllGlobals();
    expect(correlate).not.toHaveBeenCalled();
    for (const c of consoles) expect(c).not.toHaveBeenCalled();
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.issues)).toBe(true);
    expect(result.issues.length).toBeGreaterThan(0);
    for (const issue of result.issues) {
      expect(Object.isFrozen(issue)).toBe(true);
      if ("trace" in issue) {
        expect(Object.isFrozen(issue.trace)).toBe(true);
        expect(Object.isFrozen(issue.trace.entries)).toBe(true);
        expect(Object.isFrozen(issue.trace.start)).toBe(true);
        expect(issue.trace.start.ctx).toBe(callerCtx);
        for (const entry of issue.trace.entries) {
          expect(Object.isFrozen(entry)).toBe(true);
          expect(Object.getPrototypeOf(entry)).toBe(null);
          if ("payload" in entry) expect(entry.payload).toBe(sample);
        }
      }
    }
    expect(Object.isFrozen(callerCtx)).toBe(false);
    expect(Object.isFrozen(sample)).toBe(false);
  });

  it("FSM-35 AC17: guarded with the default domain is silent and clock-free, with frozen traces", () => {
    const methods = Object.keys(console).filter(
      (m) => typeof (console as unknown as Record<string, unknown>)[m] === "function",
    ) as (keyof Console)[];
    const consoles = methods.map((m) => vi.spyOn(console, m as "log"));
    vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("clock");
    });
    vi.spyOn(performance, "now").mockImplementation(() => {
      throw new Error("clock");
    });
    const start = { attempts: 0, amount: 0 };
    const samples = [{ amount: 1 }, { amount: 4200 }];
    const result = exploreMachine(guarded, {
      start: [{ ctx: start }],
      payloads: { AUTHORIZE: samples },
    });
    for (const c of consoles) expect(c).not.toHaveBeenCalled();
    expect(kinds(result.issues)).toEqual(["DEADLOCK", "DEADLOCK"]);
    for (const issue of result.issues) {
      expect(Object.isFrozen(issue)).toBe(true);
      if (!("trace" in issue)) continue;
      expect(issue.trace.start.ctx).toBe(start);
      // Three entries: DECLINE, DECLINE, AUTHORIZE with the caller's own sample.
      expect(issue.trace.entries.map((e) => e.event)).toEqual(["DECLINE", "DECLINE", "AUTHORIZE"]);
      for (const entry of issue.trace.entries) {
        expect(Object.isFrozen(entry)).toBe(true);
        if ("payload" in entry) expect(samples).toContain(entry.payload);
      }
    }
    expect(
      result.issues
        .map((i) => ("trace" in i ? i.trace.entries[2] : null))
        .map((e) => e && "payload" in e && e.payload),
    ).toEqual([samples[0], samples[1]]);
    expect(Object.isFrozen(start)).toBe(false);
    expect(samples.some((x) => Object.isFrozen(x))).toBe(false);
  });
});
