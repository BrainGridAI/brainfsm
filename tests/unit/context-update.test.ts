import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { orderMachine } from "../../docs/examples/order-workflow.js";
import { paymentMachine } from "../../docs/examples/payment-retry.js";
import { deadlines, replay, subject, transitionAll } from "../../src/flow/index.js";
import {
  type AnyMachine,
  context,
  defineMachine,
  InvalidMachineDefinitionError,
  payload,
  UpdateFaultError,
} from "../../src/index.js";
import { inspectGraph, toMermaid } from "../../src/mermaid/index.js";
import { ALL_PRODUCTION_MACHINES } from "../fixtures/production-machines.js";
import { encode, fixtureSection, ROOT } from "../support/results-recorder.js";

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

/**
 * Runs each call in record mode and returns a problem for each call that did not throw its
 * message, or that changed `file`. It compares the file after each call and restores it only at
 * the end, so a recorder that writes and then throws the expected error is still caught (FND6).
 */
const recordingProblemsOf = (
  file: string,
  calls: ReadonlyArray<readonly [string, () => unknown, string]>,
): string[] => {
  const before = readFileSync(file, "utf8");
  const problems: string[] = [];
  vi.stubEnv("BRAINFSM_RECORD", "1");
  try {
    for (const [label, call, message] of calls) {
      try {
        call();
        problems.push(`${label}: no error`);
      } catch (e) {
        if (!String((e as Error).message).includes(message)) problems.push(`${label}: ${e}`);
      }
      if (readFileSync(file, "utf8") !== before) problems.push(`${label}: changed the file`);
    }
  } finally {
    vi.unstubAllEnvs();
    if (readFileSync(file, "utf8") !== before) writeFileSync(file, before);
  }
  return problems;
};

describe("FSM-27 R10: a 0.2.0 machine with valid input keeps its results", () => {
  it("FSM-27 AC16: record mode refuses a tree that is not 0.2.0, and leaves the recording as it is (FND4)", () => {
    const file = join(ROOT, "tests", "fixtures", "results-0.2.0.json");
    const before = readFileSync(file, "utf8");
    // The version comes from this tree's package.json, which names a version after 0.2.0.
    const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    expect(version).not.toBe("0.2.0");
    expect(
      recordingProblemsOf(file, [
        [
          "core",
          () => fixtureSection("core", []),
          `BRAINFSM_RECORD=1 records results-0.2.0.json only on the 0.2.0 tree, not on ${version}`,
        ],
        // A section that exists is refused too, so no section of the recording can be overwritten.
        ["runner", () => fixtureSection("runner", {}), "only on the 0.2.0 tree"],
        // A caller cannot name the version: an extra "0.2.0" argument changes nothing (FND4).
        [
          "core with 0.2.0",
          () => (fixtureSection as (...args: unknown[]) => unknown)("core", [], "0.2.0"),
          "only on the 0.2.0 tree",
        ],
      ]),
    ).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
    // With record mode off, the recording is read on any tree.
    expect(fixtureSection("core", [])).toBeDefined();
  });

  it("FSM-27 AC16: the refusal check catches a recorder that writes and then throws the expected error (FND6)", () => {
    const dir = mkdtempSync(join(tmpdir(), "brainfsm-recording-"));
    const file = join(dir, "results.json");
    writeFileSync(file, "{}\n");
    try {
      const writesThenThrows = () => {
        writeFileSync(file, '{"core":[]}\n');
        throw new Error("only on the 0.2.0 tree");
      };
      expect(
        recordingProblemsOf(file, [["bad", writesThenThrows, "only on the 0.2.0 tree"]]),
      ).toEqual(["bad: changed the file"]);
      // The check restores the file after it has compared it.
      expect(readFileSync(file, "utf8")).toBe("{}\n");
      expect(recordingProblemsOf(file, [["silent", () => undefined, "x"]])).toEqual([
        "silent: no error",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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

/** The plan's payment machine with branch 0 of "PENDING" on "DECLINE" given `update`. */
const paymentWithUpdate = (update: unknown, onGiveUp: () => void = () => {}) =>
  defineMachine({
    name: "payment",
    context: context<PaymentCtx>(),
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
            update: update as (input: { ctx: PaymentCtx }) => PaymentCtx,
          },
          {
            id: "give-up",
            to: "FAILED",
            update: ({ ctx }) => {
              onGiveUp();
              return ctx;
            },
          },
        ],
        TIMEOUT: [{ to: "FAILED" }],
      },
      AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
      CAPTURED: {},
      FAILED: {},
    },
  });

const isDeepFrozen = (value: unknown): boolean =>
  value === null ||
  typeof value !== "object" ||
  (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));

describe("FSM-27 R1: return the context a branch computes", () => {
  const rows = [
    {
      name: "DECLINE with attempts 0 retries and counts the attempt",
      ctx: { attempts: 0, amount: 0 },
      event: "DECLINE",
      payload: undefined,
      expected: {
        ok: true,
        to: "PENDING",
        rule: "PENDING:DECLINE:retry",
        nextCtx: { attempts: 1, amount: 0 },
      },
    },
    {
      name: "DECLINE with attempts 2 gives up with no nextCtx key",
      ctx: { attempts: 2, amount: 0 },
      event: "DECLINE",
      payload: undefined,
      expected: { ok: true, to: "FAILED", rule: "PENDING:DECLINE:give-up" },
    },
    {
      name: "AUTHORIZE stores the amount and lists NOTIFY",
      ctx: { attempts: 0, amount: 0 },
      event: "AUTHORIZE",
      payload: { amount: 4200 },
      expected: {
        ok: true,
        to: "AUTHORIZED",
        nextCtx: { attempts: 0, amount: 4200 },
        effects: ["NOTIFY"],
      },
    },
    {
      name: "TIMEOUT has no update and returns the same object each call",
      ctx: { attempts: 0, amount: 0 },
      event: "TIMEOUT",
      payload: undefined,
      expected: { ok: true, to: "FAILED" },
    },
  ] as const;

  rows.forEach((row, i) => {
    it(`FSM-27 AC1.${i + 1}: ${row.name}`, () => {
      const ctx = { ...row.ctx };
      const result = (paymentMachine.transition as AnyMachine["transition"])(
        "PENDING",
        row.event,
        ctx,
        row.payload,
      );
      expect(result).toMatchObject(row.expected);
      expect("nextCtx" in result).toBe("nextCtx" in row.expected);
      expect(ctx).toEqual(row.ctx);
      expect(Object.isFrozen(result)).toBe(true);
      if (row.event === "TIMEOUT") {
        expect(paymentMachine.transition("PENDING", "TIMEOUT", ctx)).toBe(result);
      }
    });
  });

  it("FSM-27 AC1: the core does not copy or freeze the value the update returns", () => {
    const returned = { attempts: 9, amount: 9 };
    const m = paymentWithUpdate(() => returned);
    const result = m.transition("PENDING", "DECLINE", { attempts: 0, amount: 0 });
    expect(result.ok && result.nextCtx).toBe(returned);
    expect(Object.isFrozen(returned)).toBe(false);
  });

  it("FSM-27 AC1: can runs the update, and validEvents keeps its 0.2.0 discovery", () => {
    let calls = 0;
    const m = paymentWithUpdate(() => {
      calls += 1;
      throw new Error("boom");
    });
    const ctx = { attempts: 0, amount: 0 };
    expect(m.can("PENDING", "DECLINE", ctx)).toBe(false);
    expect(calls).toBe(1);
    expect(m.validEvents("PENDING")).toEqual(["AUTHORIZE", "DECLINE", "TIMEOUT"]);
    expect(calls).toBe(1);
    expect(m.validEvents("PENDING", ctx)).toEqual(["AUTHORIZE", "TIMEOUT"]);
    expect(calls).toBe(2);
    expect(paymentMachine.validEvents("PENDING", ctx)).toEqual(["AUTHORIZE", "DECLINE", "TIMEOUT"]);
  });

  it("FSM-27 AC1: the docs say validEvents lists a payload event whose update faults (FND5)", () => {
    const m = defineMachine({
      name: "payment",
      context: context<{ attempts: number }>(),
      events: { AUTHORIZE: payload<{ amount: number }>() },
      initial: "PENDING",
      transitions: {
        PENDING: {
          AUTHORIZE: [
            {
              to: "AUTHORIZED",
              update: () => {
                throw new Error("boom");
              },
            },
          ],
        },
        AUTHORIZED: {},
      },
    });
    // The payload is not known yet, so the update does not run and the event stays listed.
    expect(m.validEvents("PENDING", { attempts: 0 })).toEqual(["AUTHORIZE"]);
    const api = readFileSync(join(ROOT, "docs", "api.md"), "utf8").replace(/\s+/g, " ");
    expect(api).toContain(
      "it lists an event declared with `payload()` without running its guard or its update",
    );
  });

  it("FSM-27 AC1: a shared block branch with an update gives nextCtx from each source state", () => {
    const m = defineMachine({
      name: "document",
      context: context<{ edits: number }>(),
      events: { EDIT: null },
      initial: "DRAFT",
      transitions: { DRAFT: {}, REVIEWED: {} },
      shared: [
        {
          from: ["DRAFT", "REVIEWED"],
          on: { EDIT: [{ to: "DRAFT", update: ({ ctx }) => ({ edits: ctx.edits + 1 }) }] },
        },
      ],
    });
    expect(m.transition("DRAFT", "EDIT", { edits: 0 })).toMatchObject({ nextCtx: { edits: 1 } });
    expect(m.transition("REVIEWED", "EDIT", { edits: 4 })).toMatchObject({ nextCtx: { edits: 5 } });
  });
});

describe("FSM-27 R2: report an update fault apart from a refusal", () => {
  const boom = new Error("boom");
  const rows: Array<{ name: string; update: () => unknown; cause: (c: unknown) => void }> = [
    {
      name: 'an update that throws Error("boom")',
      update: () => {
        throw boom;
      },
      cause: (c) => expect(c).toBe(boom),
    },
    {
      name: 'an update that throws the string "x"',
      update: () => {
        throw "x";
      },
      cause: (c) => expect(c).toBe("x"),
    },
    {
      name: "an update that returns undefined",
      update: () => undefined,
      cause: (c) => {
        expect(c).toBeInstanceOf(TypeError);
        expect((c as Error).message).toBe("invalid update");
      },
    },
    {
      name: "an update that returns a rejected promise",
      update: () => Promise.reject(new Error("later")),
      cause: (c) => {
        expect(c).toBeInstanceOf(TypeError);
        expect((c as Error).message).toBe("invalid update");
      },
    },
  ];

  rows.forEach((row, i) => {
    it(`FSM-27 AC2.${i + 1}: ${row.name} is UPDATE_FAULT, and no later branch runs`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        let gaveUp = 0;
        const m = paymentWithUpdate(row.update, () => {
          gaveUp += 1;
        });
        const ctx = { attempts: 0, amount: 0 };
        const result = m.transition("PENDING", "DECLINE", ctx);
        expect(result).toMatchObject({
          ok: false,
          reason: "UPDATE_FAULT",
          rule: "PENDING:DECLINE:retry",
          branch: 0,
        });
        row.cause(result.ok === false && result.reason === "UPDATE_FAULT" ? result.cause : null);
        expect(gaveUp).toBe(0);
        let thrown: unknown;
        try {
          m.assert("PENDING", "DECLINE", ctx);
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(UpdateFaultError);
        expect((thrown as UpdateFaultError).code).toBe("UPDATE_FAULT");
        const cause = (thrown as UpdateFaultError).cause;
        row.cause(cause);
        expect(m.can("PENDING", "DECLINE", ctx)).toBe(false);
        expect(gaveUp).toBe(0);
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  it("FSM-27 AC2: a revoked proxy makes the promise test throw, which is UPDATE_FAULT", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const result = paymentWithUpdate(() => proxy).transition("PENDING", "DECLINE", {
      attempts: 0,
      amount: 0,
    });
    expect(result).toMatchObject({ ok: false, reason: "UPDATE_FAULT", branch: 0 });
  });

  it("FSM-27 AC2: null, a number, a string and a promise of another realm are returned as the next context", () => {
    const foreignPromise: unknown = runInNewContext("Promise.resolve(1)");
    for (const value of [null, 0, "", foreignPromise]) {
      const result = paymentWithUpdate(() => value).transition("PENDING", "DECLINE", {
        attempts: 0,
        amount: 0,
      });
      expect(result.ok && result.nextCtx).toBe(value);
    }
  });

  it("FSM-27 AC2: a guard fault keeps its GUARD_FAULT reason and runs no update", () => {
    let updates = 0;
    const m = defineMachine({
      name: "payment",
      context: context<PaymentCtx>(),
      events: { DECLINE: null },
      initial: "PENDING",
      transitions: {
        PENDING: {
          DECLINE: [
            {
              to: "FAILED",
              guard: () => {
                throw new Error("guard down");
              },
              update: ({ ctx }) => {
                updates += 1;
                return ctx;
              },
            },
          ],
        },
        FAILED: {},
      },
    });
    expect(m.transition("PENDING", "DECLINE", { attempts: 0, amount: 0 })).toMatchObject({
      reason: "GUARD_FAULT",
    });
    expect(updates).toBe(0);
  });
});

describe("FSM-27 R1: a branch update is checked at definition", () => {
  const refused: Array<[string, unknown]> = [
    ["7", 7],
    ['"attempts + 1"', "attempts + 1"],
    ["null", null],
  ];
  refused.forEach(([label, update], i) => {
    it(`FSM-27 AC3.${i + 1}: update ${label} gives InvalidMachineDefinitionError`, () => {
      expect(() => paymentWithUpdate(update)).toThrowError(InvalidMachineDefinitionError);
    });
  });

  it("FSM-27 AC3.4: update undefined gives a machine, and its success has no nextCtx", () => {
    const result = paymentWithUpdate(undefined).transition("PENDING", "DECLINE", {
      attempts: 0,
      amount: 0,
    });
    expect(result).toMatchObject({ ok: true, rule: "PENDING:DECLINE:retry" });
    expect("nextCtx" in result).toBe(false);
  });

  it("FSM-27 AC3.5: update ({ ctx }) => ctx gives a machine", () => {
    const ctx = { attempts: 0, amount: 0 };
    const result = paymentWithUpdate(({ ctx: c }: { ctx: PaymentCtx }) => c).transition(
      "PENDING",
      "DECLINE",
      ctx,
    );
    expect(result.ok && result.nextCtx).toBe(ctx);
  });

  it("FSM-27 AC3: an update in a shared block that is not a function is refused", () => {
    expect(() =>
      defineMachine({
        name: "document",
        events: { EDIT: null },
        initial: "DRAFT",
        transitions: { DRAFT: {}, REVIEWED: {} },
        shared: [
          { from: ["DRAFT", "REVIEWED"], on: { EDIT: [{ to: "DRAFT", update: 7 as never }] } },
        ],
      }),
    ).toThrowError(InvalidMachineDefinitionError);
  });
});

describe("FSM-27 R11: a branch field that is a getter is refused", () => {
  const withTimeoutBranch = (branch: object) =>
    defineMachine({
      name: "payment",
      events: { TIMEOUT: null },
      initial: "PENDING",
      transitions: { PENDING: { TIMEOUT: [branch as never] }, AUTHORIZED: {}, FAILED: {} },
    });
  const values: Record<string, unknown> = {
    to: "FAILED",
    guard: () => true,
    effects: ["NOTIFY"],
    update: ({ ctx }: { ctx: unknown }) => ctx,
  };

  (["to", "guard", "effects", "update"] as const).forEach((field, i) => {
    it(`FSM-27 AC17.${i + 1}: a getter on ${field} of "PENDING" on "TIMEOUT" is refused, and never called`, () => {
      let reads = 0;
      const branch: Record<string, unknown> = { to: "FAILED" };
      Object.defineProperty(branch, field, {
        enumerable: true,
        configurable: true,
        get() {
          reads += 1;
          return values[field];
        },
      });
      expect(() => withTimeoutBranch(branch)).toThrowError(InvalidMachineDefinitionError);
      expect(reads).toBe(0);
    });
  });

  it("FSM-27 AC17: a setter alone on a branch field is refused too", () => {
    const branch = { to: "FAILED" };
    Object.defineProperty(branch, "guard", { enumerable: true, configurable: true, set() {} });
    expect(() => withTimeoutBranch(branch)).toThrowError(InvalidMachineDefinitionError);
  });

  const sharedWith = (branch: object) =>
    defineMachine({
      name: "payment",
      events: { TIMEOUT: null },
      initial: "PENDING",
      transitions: { PENDING: {}, AUTHORIZED: {}, FAILED: {} },
      shared: [{ from: ["PENDING", "AUTHORIZED"], on: { TIMEOUT: [branch as never] } }],
    });

  it('FSM-27 AC17.5: a getter on to in a shared block from "PENDING" and "AUTHORIZED" is refused', () => {
    let reads = 0;
    const branch = {
      get to() {
        reads += 1;
        return "FAILED";
      },
    };
    expect(() => sharedWith(branch)).toThrowError(InvalidMachineDefinitionError);
    expect(reads).toBe(0);
  });

  it("FSM-27 AC17.6: a data to in that shared block gives a machine, and a proxy counts 1 read of to", () => {
    const reads: PropertyKey[] = [];
    const branch = new Proxy(
      { to: "FAILED" },
      {
        getOwnPropertyDescriptor(target, key) {
          reads.push(key);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        get(target, key, receiver) {
          reads.push(`get ${String(key)}`);
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const m = sharedWith(branch);
    expect(reads.filter((k) => k === "to" || k === "get to")).toEqual(["to"]);
    expect(m.transition("PENDING", "TIMEOUT", {})).toMatchObject({ ok: true, to: "FAILED" });
    expect(m.transition("AUTHORIZED", "TIMEOUT", {})).toMatchObject({ ok: true, to: "FAILED" });
  });

  it("FSM-27 AC17: an inherited branch field is not read, as in 0.2.0", () => {
    let reads = 0;
    const proto = {
      get guard() {
        reads += 1;
        return () => false;
      },
    };
    const branch = Object.assign(Object.create(proto), { to: "FAILED" });
    const result = (() => {
      try {
        return withTimeoutBranch(branch).transition("PENDING", "TIMEOUT", {});
      } catch (err) {
        return err;
      }
    })();
    expect(reads).toBe(0);
    expect(result).toMatchObject({ ok: true, to: "FAILED" });
  });
});

describe("FSM-27 R8: pure calls stay silent, read no clock, and results stay frozen", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("FSM-27 AC14: the new pure calls are silent, clock-free and frozen", () => {
    let correlated = 0;
    const machine = defineMachine({
      name: "payment",
      context: context<PaymentCtx>(),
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
        AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
        CAPTURED: {},
        FAILED: {},
      },
      correlate: (ctx) => {
        correlated += 1;
        return { attempts: ctx.attempts };
      },
    });
    const clock = () => {
      throw new Error("a clock was read");
    };
    vi.spyOn(Date, "now").mockImplementation(clock);
    vi.spyOn(performance, "now").mockImplementation(clock);
    vi.stubGlobal("Date", new Proxy(Date, { construct: clock, apply: clock }));
    // Every function on console, so a call to table, dir, assert or count is caught too.
    const consoleMethods = Object.keys(console).filter(
      (m) => typeof (console as unknown as Record<string, unknown>)[m] === "function",
    ) as Array<keyof Console>;
    expect(consoleMethods).toEqual(
      expect.arrayContaining(["log", "info", "warn", "error", "debug", "trace", "table", "dir"]),
    );
    const consoleSpies = consoleMethods.map((m) =>
      vi.spyOn(console, m as "log").mockImplementation(() => {}),
    );

    const ctx = { attempts: 0, amount: 0 };
    const frozen: unknown[] = [];
    frozen.push(machine.transition("PENDING", "DECLINE", ctx));
    frozen.push(machine.assert("PENDING", "AUTHORIZE", ctx, { amount: 1 }));
    expect(machine.can("PENDING", "DECLINE", ctx)).toBe(true);
    frozen.push(machine.validEvents("PENDING", ctx));
    const replayed = replay(machine, { state: "PENDING", ctx }, [
      { event: "DECLINE" },
      { event: "DECLINE" },
      { event: "AUTHORIZE", payload: { amount: 4200 } },
      { event: "CAPTURE" },
    ]);
    expect(replayed.ok).toBe(true);
    frozen.push(replayed, replayed.steps, ...replayed.steps);
    const subjects = [
      subject(machine, "PENDING", ctx, "pay-1"),
      subject(machine, "PENDING", ctx, "pay-2"),
      subject(machine, "AUTHORIZED", ctx, "pay-3"),
    ];
    frozen.push(...subjects);
    const all = transitionAll(subjects, "TIMEOUT");
    expect(all.ok).toBe(false);
    const someOk = transitionAll(subjects.slice(0, 2), "TIMEOUT");
    frozen.push(all, someOk, someOk.ok && someOk.results);
    const table = deadlines(machine, { PENDING: { after: 1000, send: "TIMEOUT" } });
    frozen.push(table, table.of("PENDING"));
    expect(table.due("PENDING", 0, 1000)).toBe("TIMEOUT");

    expect(correlated).toBe(0);
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
    for (const value of frozen) expect(Object.isFrozen(value)).toBe(true);
  });
});
