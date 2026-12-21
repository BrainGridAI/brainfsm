import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  defineMachine,
  GuardBlockedError,
  GuardFaultError,
  InvalidMachineDefinitionError,
  MissingPayloadError,
  NoTransitionError,
  payload,
  UnknownEventError,
  UnknownStateError,
} from "../../src/index.js";

const GO_EVENTS = { GO: payload<Record<string, unknown>>() };
/** Every console method a stray log could use; each silencing stub covers all of them. */
const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

/** Runs `run` with every console method stubbed, and returns the console methods it called. */
const consoleCallsOf = (run: () => void): string[] => {
  const calls: string[] = [];
  const saved = CONSOLE_METHODS.map((name) => [name, console[name]] as const);
  for (const name of CONSOLE_METHODS) console[name] = () => calls.push(name);
  try {
    run();
  } finally {
    for (const [name, fn] of saved) console[name] = fn;
  }
  return calls;
};

/** Resolves after the current macrotask, when Node has reported each unhandled rejection. */
const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

const approveReject = (order: readonly ("approve" | "reject")[]) =>
  defineMachine({
    name: "probe",
    events: GO_EVENTS,
    initial: "A",
    transitions: {
      A: {
        GO: order.map((id) => ({
          to: id === "approve" ? ("B" as const) : ("C" as const),
          id,
          guard: ({ payload: p }: { readonly payload: Record<string, unknown> }) => p.choice === id,
        })),
      },
      B: {},
      C: {},
    },
  });

describe("FSM-10 R4: every decision carries a stable rule id", () => {
  it("FSM-10 AC8.1: a declared id names the rule", () => {
    const result = approveReject(["approve", "reject"]).transition(
      "A",
      "GO",
      {},
      { choice: "approve" },
    );
    expect(result).toMatchObject({ ok: true, to: "B", rule: "A:GO:approve" });
  });

  it("FSM-10 AC8.2: a declared id keeps its rule when the branches are reordered", () => {
    const result = approveReject(["reject", "approve"]).transition(
      "A",
      "GO",
      {},
      { choice: "approve" },
    );
    expect(result).toMatchObject({ ok: true, to: "B", rule: "A:GO:approve" });
  });

  const colonMachine = defineMachine({
    name: "colons",
    events: { C: null, "B:C": null },
    initial: "A",
    transitions: {
      "A:B": { C: [{ to: "A" }] },
      A: { "B:C": [{ to: "A:B" }] },
    },
  });

  it("FSM-10 AC8.3: a colon in a state name is escaped, so the rule stays distinct", () => {
    expect(colonMachine.transition("A:B", "C", {})).toMatchObject({ ok: true, rule: "A\\:B:C:0" });
  });

  it("FSM-10 AC8.4: a colon in an event name is escaped, so the rule stays distinct", () => {
    expect(colonMachine.transition("A", "B:C", {})).toMatchObject({ ok: true, rule: "A:B\\:C:0" });
  });

  it("FSM-10 AC8.5: a backslash in a name is escaped, and a shared branch gets one rule per source state", () => {
    const m = defineMachine({
      name: "shared",
      events: { GO: null },
      initial: "X\\Y",
      transitions: { "X\\Y": {}, Z: {}, DONE: {} },
      shared: [{ from: ["X\\Y", "Z"], on: { GO: [{ to: "DONE", id: "finish" }] } }],
    });
    expect(m.transition("X\\Y", "GO", {})).toMatchObject({ rule: "X\\\\Y:GO:finish" });
    expect(m.transition("Z", "GO", {})).toMatchObject({ rule: "Z:GO:finish" });
  });
});

describe("FSM-10 R4: a bad branch id is refused at definition", () => {
  const defineWithIds = (first: PropertyDescriptor | undefined, second: unknown) => {
    const branch0: Record<string, unknown> = { to: "B", guard: () => false };
    if (first) Object.defineProperty(branch0, "id", { enumerable: true, ...first });
    return defineMachine({
      name: "ids",
      events: GO_EVENTS,
      initial: "A",
      transitions: {
        A: { GO: [branch0 as { to: "B" }, { to: "B", id: second as string }] },
        B: {},
      },
    });
  };

  /** Each row: the label, the first id, the second id, and the AC9 entry of the plan ("" for none). */
  const refused: Array<[string, PropertyDescriptor, string, string]> = [
    ['"x" and "x"', { value: "x" }, "x", ".1"],
    ['"" and "y"', { value: "" }, "y", ".2"],
    ['"   " and "y"', { value: "   " }, "y", ".3"],
    ['"1" and "y"', { value: "1" }, "y", ".4"],
    ['"a:b" and "y"', { value: "a:b" }, "y", ".5"],
    ['7 and "y"', { value: 7 }, "y", ".6"],
    ['"équipe" and "y"', { value: "équipe" }, "y", ".7"],
    ['a 65-character id and "y"', { value: `a${"b".repeat(64)}` }, "y", ""],
    ['".a" and "y"', { value: ".a" }, "y", ""],
    ['"-a" and "y"', { value: "-a" }, "y", ""],
    ['null and "y"', { value: null }, "y", ""],
    ['an object and "y"', { value: { id: "x" } }, "y", ""],
  ];
  for (const [label, desc, second, entry] of refused) {
    it(`FSM-10 AC9${entry}: ids ${label} give InvalidMachineDefinitionError`, () => {
      expect(() => defineWithIds(desc, second)).toThrow(InvalidMachineDefinitionError);
    });
  }

  it("FSM-10 AC9: one id in a shared cell and in an own cell of one state names two rules", () => {
    const m = defineMachine({
      name: "ids",
      events: { GO: null, STOP: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B", id: "x" }] }, B: {}, C: {} },
      shared: [{ from: ["A", "B"], on: { STOP: [{ to: "C", id: "x" }] } }],
    });
    expect(m.transition("A", "GO", {})).toMatchObject({ rule: "A:GO:x" });
    expect(m.transition("A", "STOP", {})).toMatchObject({ rule: "A:STOP:x" });
    // The same cell from an own map and a shared block is refused, whatever the ids.
    expect(() =>
      defineMachine({
        name: "ids",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", id: "x" }] }, B: {} },
        shared: [{ from: ["A"], on: { GO: [{ to: "B", id: "y" }] } }],
      }),
    ).toThrow(InvalidMachineDefinitionError);
  });

  it("FSM-10 AC9.8: a getter id gives InvalidMachineDefinitionError, and the getter never runs", () => {
    let calls = 0;
    const get = () => {
      calls += 1;
      return "x";
    };
    expect(() => defineWithIds({ get }, "y")).toThrow(InvalidMachineDefinitionError);
    expect(calls).toBe(0);
  });

  it('FSM-10 AC9.9: ids undefined and "y" give a machine with rules "A:GO:0" and "A:GO:y"', () => {
    const m = defineWithIds({ value: undefined }, "y");
    expect(m.transition("A", "GO", {}, {})).toMatchObject({ ok: true, rule: "A:GO:y" });
    const ruleOf0 = defineMachine({
      name: "ids0",
      events: GO_EVENTS,
      initial: "A",
      transitions: {
        A: {
          GO: [
            { to: "B", id: undefined },
            { to: "B", id: "y" },
          ],
        },
        B: {},
      },
    }).transition("A", "GO", {}, {});
    expect(ruleOf0).toMatchObject({ ok: true, rule: "A:GO:0" });
  });

  it('FSM-10 AC9.10: ids "x" and "y" give a machine', () => {
    const m = defineWithIds({ value: "x" }, "y");
    expect(m.transition("A", "GO", {}, {})).toMatchObject({ ok: true, rule: "A:GO:y" });
  });

  it("FSM-10 AC9: the longest id of 64 characters is accepted", () => {
    const id = `a${"b".repeat(63)}`;
    expect(defineWithIds({ value: id }, "y").transition("A", "GO", {}, {})).toMatchObject({
      rule: "A:GO:y",
    });
  });
});

describe("FSM-10 R1: a guard fault is reported apart from a refusal", () => {
  const withGuard = (guard: () => unknown) => {
    let fallbackTaken = 0;
    const machine = defineMachine({
      name: "probe",
      events: GO_EVENTS,
      initial: "A",
      transitions: {
        A: {
          GO: [
            { to: "B", guard: guard as () => boolean, effects: ["SAVE"] },
            {
              to: "A",
              guard: () => {
                fallbackTaken += 1;
                return true;
              },
            },
          ],
        },
        B: {},
      },
    });
    return { machine, fallbackTaken: () => fallbackTaken };
  };

  it("FSM-10 AC1.1: a guard that throws an Error gives GUARD_FAULT with that Error, and no fallback", () => {
    const boom = new Error("boom");
    const { machine, fallbackTaken } = withGuard(() => {
      throw boom;
    });
    const result = machine.transition("A", "GO", {}, {});
    expect(result).toEqual({
      ok: false,
      from: "A",
      event: "GO",
      reason: "GUARD_FAULT",
      rule: "A:GO:0",
      branch: 0,
      cause: boom,
    });
    expect(result.ok === false && result.reason === "GUARD_FAULT" && result.cause).toBe(boom);
    expect(fallbackTaken()).toBe(0);
  });

  it('FSM-10 AC1.2: a guard that throws the string "x" gives GUARD_FAULT with cause "x"', () => {
    const { machine, fallbackTaken } = withGuard(() => {
      throw "x";
    });
    expect(machine.transition("A", "GO", {}, {})).toMatchObject({
      reason: "GUARD_FAULT",
      rule: "A:GO:0",
      branch: 0,
      cause: "x",
    });
    expect(fallbackTaken()).toBe(0);
  });

  for (const [label, value] of [
    ["42", 42],
    ["undefined", undefined],
    ["a Promise", Promise.resolve(true)],
    ["null", null],
    ["a string", "true"],
    ["an object", {}],
    ["a Boolean object", Object(true)],
    ["a function", () => true],
    ["a thenable", Object.defineProperty({}, "th" + "en", { value: () => undefined })],
  ] as const) {
    const entry = { "42": ".3", undefined: ".4", "a Promise": ".5" }[label as string] ?? "";
    it(`FSM-10 AC1${entry}: a guard that returns ${label} gives GUARD_FAULT with a TypeError`, () => {
      const { machine, fallbackTaken } = withGuard(() => value);
      const result = machine.transition("A", "GO", {}, {});
      expect(result).toMatchObject({ reason: "GUARD_FAULT", rule: "A:GO:0", branch: 0 });
      const cause = result.ok === false && result.reason === "GUARD_FAULT" ? result.cause : null;
      expect(cause).toBeInstanceOf(TypeError);
      expect((cause as TypeError).message).toBe("non-boolean guard");
      expect(fallbackTaken()).toBe(0);
    });
  }

  it("FSM-10 AC1: a rejected promise from a guard is never an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { machine } = withGuard(() => Promise.reject(new Error("late")));
      expect(machine.transition("A", "GO", {}, {})).toMatchObject({ reason: "GUARD_FAULT" });
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("FSM-10 AC1.6: a guard that returns false lets the next branch run", () => {
    const { machine, fallbackTaken } = withGuard(() => false);
    expect(machine.transition("A", "GO", {}, {})).toMatchObject({
      ok: true,
      to: "A",
      rule: "A:GO:1",
    });
    expect(fallbackTaken()).toBe(1);
  });

  it("FSM-10 AC1.7: a guard that returns true takes its branch with its effects", () => {
    const { machine, fallbackTaken } = withGuard(() => true);
    expect(machine.transition("A", "GO", {}, {})).toMatchObject({
      ok: true,
      to: "B",
      rule: "A:GO:0",
      effects: ["SAVE"],
    });
    expect(fallbackTaken()).toBe(0);
  });

  it("FSM-10 AC1: assert throws GuardFaultError with the same cause, and GuardBlockedError for a refusal", () => {
    const boom = new Error("boom");
    const faulting = withGuard(() => {
      throw boom;
    }).machine;
    let thrown: unknown;
    try {
      faulting.assert("A", "GO", {}, {});
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(GuardFaultError);
    expect(thrown).toMatchObject({ code: "GUARD_FAULT", rule: "A:GO:0", branch: 0, cause: boom });
    const refusing = defineMachine({
      name: "probe",
      events: GO_EVENTS,
      initial: "A",
      transitions: { A: { GO: [{ to: "B", guard: () => false }] }, B: {} },
    });
    expect(() => refusing.assert("A", "GO", {}, {})).toThrow(GuardBlockedError);
  });
});

describe("FSM-10 R4: each result names its rule", () => {
  const twoBranches = (g0: () => unknown, g1: () => unknown) =>
    defineMachine({
      name: "probe",
      events: GO_EVENTS,
      initial: "A",
      transitions: {
        A: {
          GO: [
            { to: "B", id: "approve", guard: g0 as () => boolean },
            { to: "C", guard: g1 as () => boolean },
          ],
        },
        B: {},
        C: {},
      },
    });
  const yes = () => true;
  const no = () => false;
  const boom = () => {
    throw new Error("boom");
  };

  it('FSM-10 AC7.1: guards true and true give ok with rule "A:GO:approve"', () => {
    expect(twoBranches(yes, yes).transition("A", "GO", {}, {})).toMatchObject({
      ok: true,
      rule: "A:GO:approve",
    });
  });

  it('FSM-10 AC7.2: guards false and true give ok with rule "A:GO:1"', () => {
    expect(twoBranches(no, yes).transition("A", "GO", {}, {})).toMatchObject({
      ok: true,
      rule: "A:GO:1",
    });
  });

  it("FSM-10 AC7.3: guards false and false give GUARD_BLOCKED with every rule refused, in order", () => {
    const m = twoBranches(no, no);
    const result = m.transition("A", "GO", {}, {});
    expect(result).toEqual({
      ok: false,
      from: "A",
      event: "GO",
      reason: "GUARD_BLOCKED",
      refused: ["A:GO:approve", "A:GO:1"],
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(
      result.ok === false && result.reason === "GUARD_BLOCKED" && Object.isFrozen(result.refused),
    ).toBe(true);
    expect(m.transition("A", "GO", {}, {})).toBe(result);
  });

  it('FSM-10 AC7.4: guards false and a throw give GUARD_FAULT with rule "A:GO:1" and branch 1', () => {
    expect(twoBranches(no, boom).transition("A", "GO", {}, {})).toMatchObject({
      ok: false,
      reason: "GUARD_FAULT",
      rule: "A:GO:1",
      branch: 1,
    });
  });
});

describe("FSM-10 R7: the pure methods stay silent", () => {
  it("FSM-10 AC20: assert, can, validEvents and isTerminal run no console method and no correlate", () => {
    let correlateCalls = 0;
    let pingGuardRuns = 0;
    const boom = () => {
      throw new Error("boom");
    };
    const consoleCalls = consoleCallsOf(() => {
      const machine = defineMachine({
        name: "probe",
        events: { ...GO_EVENTS, PING: null },
        initial: "A",
        transitions: {
          A: {
            GO: [{ to: "B", guard: boom }],
            // A guard of an event with no payload: validEvents with a context runs it.
            PING: [
              {
                to: "B",
                guard: () => {
                  pingGuardRuns += 1;
                  return boom();
                },
              },
            ],
          },
          B: {},
        },
        correlate: () => {
          correlateCalls += 1;
          return { runId: "r1" };
        },
      });
      expect(() => machine.assert("A", "GO", {}, {})).toThrow(GuardFaultError);
      expect(() => machine.assert("A", "PING", {})).toThrow(GuardFaultError);
      expect(machine.can("A", "GO", {}, {})).toBe(false);
      expect(machine.can("A", "PING", {})).toBe(false);
      const runsBefore = pingGuardRuns;
      // A payload event stays valid with no payload to check; the faulting PING guard is not.
      expect(machine.validEvents("A", {})).toEqual(["GO"]);
      expect(pingGuardRuns).toBe(runsBefore + 1);
      expect(machine.validEvents("A")).toEqual(["GO", "PING"]);
      expect(machine.isTerminal("A")).toBe(false);
      expect(machine.transition("A", "GO", {}, {})).toMatchObject({ reason: "GUARD_FAULT" });
    });
    expect(consoleCalls).toEqual([]);
    expect(correlateCalls).toBe(0);
  });
});

describe("FSM-10 R2: a payload event without a payload is refused before the guards", () => {
  type Guard = (input: { readonly payload: { readonly ok?: boolean } | null }) => boolean;
  const withGuard = (guard: Guard | null) => {
    let runs = 0;
    const counted = guard
      ? (input: { readonly payload: { readonly ok?: boolean } | null }) => {
          runs += 1;
          return guard(input);
        }
      : undefined;
    const machine = defineMachine({
      name: "probe",
      events: { GO: payload<{ readonly ok?: boolean } | null>() },
      initial: "A",
      transitions: {
        A: {
          GO: [
            counted
              ? { to: "B", guard: counted as Guard, effects: ["SAVE"] }
              : { to: "B", effects: ["SAVE"] },
          ],
        },
        B: {},
      },
    });
    return { machine, runs: () => runs };
  };
  const call = (m: ReturnType<typeof withGuard>["machine"], ...p: unknown[]) =>
    (m.transition as (s: string, e: string, c: object, ...rest: unknown[]) => unknown)(
      "A",
      "GO",
      {},
      ...p,
    );

  const rows: Array<[string, Guard | null, unknown[], string, number]> = [
    ["AC3.1: () => true with no payload", () => true, [], "MISSING_PAYLOAD", 0],
    [
      "AC3.2: ({payload}) => payload.ok with no payload",
      ({ payload: p }) => p?.ok === true,
      [],
      "MISSING_PAYLOAD",
      0,
    ],
    ["AC3.3: no guard with no payload", null, [], "MISSING_PAYLOAD", 0],
    ["AC3.4: () => true with the payload undefined", () => true, [undefined], "MISSING_PAYLOAD", 0],
    ["AC3.5: () => true with the payload {}", () => true, [{}], "ok", 1],
    ["AC3.6: () => true with the payload null", () => true, [null], "ok", 1],
  ];
  for (const [label, guard, args, expected, runs] of rows) {
    it(`FSM-10 ${label} gives ${expected}, and the guard ran ${runs} times`, () => {
      const probe = withGuard(guard);
      const result = call(probe.machine, ...args);
      if (expected === "ok") {
        expect(result).toMatchObject({ ok: true, to: "B" });
      } else {
        expect(result).toEqual({ ok: false, from: "A", event: "GO", reason: "MISSING_PAYLOAD" });
        expect(Object.isFrozen(result)).toBe(true);
        expect(call(probe.machine, ...args)).toBe(result);
        expect(
          (probe.machine.can as (s: string, e: string, c: object, ...p: unknown[]) => boolean)(
            "A",
            "GO",
            {},
            ...args,
          ),
        ).toBe(false);
        expect(() =>
          (probe.machine.assert as (s: string, e: string, c: object, ...p: unknown[]) => unknown)(
            "A",
            "GO",
            {},
            ...args,
          ),
        ).toThrowError(MissingPayloadError);
      }
      expect(probe.runs()).toBe(runs);
    });
  }

  it("FSM-10 AC3: a payload<undefined>() event called with undefined is refused, and a shared cell too", () => {
    const m = defineMachine({
      name: "probe",
      events: { GO: payload<undefined>(), STOP: payload<{ readonly why: string }>() },
      initial: "A",
      transitions: { A: { GO: [{ to: "B" }] }, B: {}, C: {} },
      shared: [{ from: ["A", "B"], on: { STOP: [{ to: "C" }] } }],
    });
    expect(m.transition("A", "GO", {}, undefined)).toMatchObject({ reason: "MISSING_PAYLOAD" });
    const stop = m.transition as (s: string, e: string, c: object) => unknown;
    expect(stop("B", "STOP", {})).toMatchObject({ reason: "MISSING_PAYLOAD", from: "B" });
    // The edge is checked before the payload: a state with no edge says NO_TRANSITION.
    expect(stop("C", "GO", {})).toMatchObject({ reason: "NO_TRANSITION" });
  });
});

describe("FSM-10 R3: each bad input has its own reason", () => {
  const probe = defineMachine({
    name: "probe",
    events: GO_EVENTS,
    initial: "A",
    transitions: { A: { GO: [{ to: "B" }] }, B: {} },
  });
  const call = probe.transition as (s: unknown, e: unknown, c: object, p: unknown) => unknown;

  for (const [label, state, event, reason] of [
    ['AC5.1: "Z" and "GO"', "Z", "GO", "UNKNOWN_STATE"],
    ['AC5.2: "__proto__" and "GO"', "__proto__", "GO", "UNKNOWN_STATE"],
    ['AC5.3: 42 and "GO"', 42, "GO", "UNKNOWN_STATE"],
    ['AC5.4: "A" and "NOPE"', "A", "NOPE", "UNKNOWN_EVENT"],
    ['AC5.5: "A" and "constructor"', "A", "constructor", "UNKNOWN_EVENT"],
    ['AC5.6: "Z" and "NOPE"', "Z", "NOPE", "UNKNOWN_STATE"],
    ['AC5.7: "B" and "GO"', "B", "GO", "NO_TRANSITION"],
    ['AC5.8: "B" and "NOPE"', "B", "NOPE", "UNKNOWN_EVENT"],
  ] as const) {
    it(`FSM-10 ${label} give ${reason}`, () => {
      const result = call(state, event, {}, {});
      expect(result).toEqual({ ok: false, from: state, event, reason });
      expect(Object.isFrozen(result)).toBe(true);
    });
  }

  it("FSM-10 AC5: assert throws the error class of each reason", () => {
    const assert = probe.assert as (s: unknown, e: unknown, c: object, p: unknown) => unknown;
    expect(() => assert("Z", "GO", {}, {})).toThrowError(UnknownStateError);
    expect(() => assert("A", "NOPE", {}, {})).toThrowError(UnknownEventError);
    expect(() => assert("B", "GO", {}, {})).toThrowError(NoTransitionError);
    let err: unknown;
    try {
      assert("Z", "GO", {}, {});
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: "UNKNOWN_STATE",
      from: "Z",
      event: "GO",
      machineName: "probe",
    });
  });
});

describe("FSM-10 R5: effects become typed intents", () => {
  it("FSM-10 AC12: an object effect becomes a typed intent, frozen, and the caller's data stays its own", () => {
    const data = { table: "orders" };
    const m = defineMachine({
      name: "probe",
      events: GO_EVENTS,
      initial: "A",
      transitions: {
        A: { GO: [{ to: "B", effects: ["AUDIT", { type: "SAVE", data }, "AUDIT"] }] },
        B: {},
      },
    });
    const result = m.transition("A", "GO", {}, {});
    expect(result).toMatchObject({ ok: true, effects: ["AUDIT", "SAVE", "AUDIT"] });
    if (!result.ok) throw new Error("expected ok");
    expect(result.intents).toEqual([
      { type: "AUDIT", id: "A:GO:0#0" },
      { type: "SAVE", id: "A:GO:0#1", data: { table: "orders" } },
      { type: "AUDIT", id: "A:GO:0#2" },
    ]);
    expect("data" in (result.intents[0] ?? {})).toBe(false);
    expect(Object.isFrozen(result.intents)).toBe(true);
    for (const intent of result.intents) expect(Object.isFrozen(intent)).toBe(true);
    expect(Object.isFrozen(result.intents[1]?.data)).toBe(true);
    expect(result.intents[1]?.data).not.toBe(data);
    expect(Object.isFrozen(result.effects)).toBe(true);
    expect(Object.isFrozen(data)).toBe(false);
  });

  it("FSM-10 AC12: a shared branch gets intent ids from the rule of each source state", () => {
    const m = defineMachine({
      name: "probe",
      events: { STOP: null },
      initial: "A",
      transitions: { A: {}, B: {}, C: {} },
      shared: [{ from: ["A", "B"], on: { STOP: [{ to: "C", effects: [{ type: "LOG" }] }] } }],
    });
    expect(m.transition("B", "STOP", {})).toMatchObject({
      intents: [{ type: "LOG", id: "B:STOP:0#0" }],
    });
  });
});

describe("FSM-10 R5: an effect entry is checked at definition", () => {
  const define = (entry: unknown) =>
    defineMachine({
      name: "probe",
      events: GO_EVENTS,
      initial: "A",
      transitions: { A: { GO: [{ to: "B", effects: [entry as "SAVE"] }] }, B: {} },
    });
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const getterData = Object.defineProperty({}, "x", { enumerable: true, get: () => 1 });
  const symbolData = { [Symbol("k")]: 1 };
  const getterArray = [0];
  Object.defineProperty(getterArray, 0, { get: () => 1, enumerable: true });
  const extraArray = Object.assign([1, 2], { extra: 3 });
  const symbolArray = Object.assign([1], { [Symbol("k")]: 1 });
  /** Nests `depth` arrays: depth 1 is `[0]`. */
  const nest = (depth: number): unknown => {
    let v: unknown = 0;
    for (let i = 0; i < depth; i += 1) v = [v];
    return v;
  };
  const accessorEntries = () => {
    const counter = { reads: 0 };
    const typeGetter = Object.defineProperty({}, "type", {
      enumerable: true,
      get: () => {
        counter.reads += 1;
        return "SAVE";
      },
    });
    const dataGetter = Object.defineProperty({ type: "SAVE" }, "data", {
      enumerable: true,
      get: () => {
        counter.reads += 1;
        return {};
      },
    });
    return { counter, typeGetter, dataGetter };
  };
  const { typeGetter, dataGetter } = accessorEntries();
  const inheritedType = Object.create({ type: "SAVE" });
  const inheritedData = Object.assign(Object.create(Object.create(null, { data: { value: {} } })), {
    type: "SAVE",
  });
  class Entry {
    readonly type = "SAVE";
  }

  /**
   * A branch whose `to` is a data property that a proxy computes on each descriptor read. FSM-27
   * R11 refuses a getter on a branch field, so the read-order checks count descriptor reads.
   */
  const countedBranch = <T extends string>(next: () => T): { to: T } =>
    new Proxy(
      { to: "" as T },
      {
        getOwnPropertyDescriptor(target, key) {
          if (key !== "to") return Reflect.getOwnPropertyDescriptor(target, key);
          return { value: next(), writable: true, enumerable: true, configurable: true };
        },
      },
    );

  /** The refusals of the plan's AC13 table, in its order: entry k is AC13.k. */
  const AC13_REFUSED: readonly string[] = [
    "{ data: {} }",
    "{ type: 7 }",
    '{ type: "SAVE", data: () => 1 }',
    '{ type: "SAVE", data: new Date() }',
    '{ type: "SAVE", data: a cycle }',
    '{ type: "SAVE", data: { n: NaN } }',
    '{ type: "SAVE", data: [1, , 3] }',
    '{ type: "SAVE", data: an object with a getter }',
    '{ type: "SAVE", data: an object with a symbol key }',
    '{ type: "SAVE", data: an array with a getter at 0 }',
    '{ type: "SAVE", data: an array with an extra key }',
    "an entry whose type is inherited, not own",
    "an entry whose type is a getter",
    "an entry whose data is a getter",
    "an entry whose data is inherited, not own",
  ];
  const refused: Array<[string, unknown]> = [
    ["{ data: {} }", { data: {} }],
    ["{ type: 7 }", { type: 7 }],
    ['{ type: "SAVE", data: () => 1 }', { type: "SAVE", data: () => 1 }],
    ['{ type: "SAVE", data: new Date() }', { type: "SAVE", data: new Date() }],
    ['{ type: "SAVE", data: a cycle }', { type: "SAVE", data: cycle }],
    ['{ type: "SAVE", data: { n: NaN } }', { type: "SAVE", data: { n: Number.NaN } }],
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
    ['{ type: "SAVE", data: [1, , 3] }', { type: "SAVE", data: [1, , 3] }],
    ['{ type: "SAVE", data: an object with a getter }', { type: "SAVE", data: getterData }],
    ['{ type: "SAVE", data: an object with a symbol key }', { type: "SAVE", data: symbolData }],
    ['{ type: "SAVE", data: an array with a getter at 0 }', { type: "SAVE", data: getterArray }],
    ['{ type: "SAVE", data: an array with an extra key }', { type: "SAVE", data: extraArray }],
    ['{ type: "SAVE", data: an array with a symbol key }', { type: "SAVE", data: symbolArray }],
    ["an entry whose type is inherited, not own", inheritedType],
    ["an entry whose type is a getter", typeGetter],
    ["an entry whose data is a getter", dataGetter],
    ["an entry whose data is inherited, not own", inheritedData],
    ["a class instance", new Entry()],
    ["an array", ["SAVE"]],
    ["a function", () => "SAVE"],
    ['{ type: "SAVE", data: Infinity }', { type: "SAVE", data: Number.POSITIVE_INFINITY }],
    ['{ type: "SAVE", data: undefined inside }', { type: "SAVE", data: { a: undefined } }],
    [
      '{ type: "SAVE", data: an object with a non-enumerable property }',
      { type: "SAVE", data: Object.defineProperty({}, "x", { value: 1, enumerable: false }) },
    ],
  ];
  for (const [label, entry] of refused) {
    const id = AC13_REFUSED.indexOf(label) + 1;
    it(`FSM-10 AC13${id ? `.${id}` : ""}: ${label} gives InvalidMachineDefinitionError`, () => {
      expect(() => define(entry)).toThrowError(InvalidMachineDefinitionError);
    });
  }

  it("FSM-10 AC13: an accessor type or data is refused without a call", () => {
    const { counter, typeGetter: t, dataGetter: d } = accessorEntries();
    expect(() => define(t)).toThrowError(InvalidMachineDefinitionError);
    expect(() => define(d)).toThrowError(InvalidMachineDefinitionError);
    expect(counter.reads).toBe(0);
  });

  it("FSM-10 AC13.16: a shared value that is no cycle is accepted, copied one time and deeply frozen", () => {
    const shared = { n: 1, tags: ["x"] };
    const m = define({
      type: "SAVE",
      data: { a: shared, b: shared, list: [shared, null, "x", true] },
    });
    const result = m.transition("A", "GO", {}, {});
    expect(result).toMatchObject({
      intents: [
        {
          type: "SAVE",
          data: {
            a: { n: 1, tags: ["x"] },
            b: { n: 1, tags: ["x"] },
            list: [{ n: 1, tags: ["x"] }, null, "x", true],
          },
        },
      ],
    });
    const data = (result.ok ? result.intents[0]?.data : {}) as Record<string, unknown>;
    const a = data.a as { tags: unknown[] };
    expect(data.b).toBe(data.a);
    expect((data.list as unknown[])[0]).toBe(data.a);
    for (const part of [data, a, a.tags, data.list]) expect(Object.isFrozen(part)).toBe(true);
    expect(Object.isFrozen(shared)).toBe(false);
  });

  it("FSM-10 AC13: a value repeated at every level of 20 is copied 21 times, not 2^20", () => {
    let data: Record<string, unknown> = { n: 0 };
    for (let i = 0; i < 20; i += 1) data = { left: data, right: data };
    const m = define({ type: "SAVE", data });
    const result = m.transition("A", "GO", {}, {});
    const copy = result.ok ? (result.intents[0]?.data as Record<string, unknown>) : {};
    expect(copy.left).toBe(copy.right);
    // Count the distinct objects of the copy: one per level, so 21.
    const copies = new Set<object>();
    for (let level: unknown = copy; level && typeof level === "object"; ) {
      copies.add(level);
      const node = level as Record<string, unknown>;
      expect(node.left).toBe(node.right);
      level = node.left;
    }
    expect(copies.size).toBe(21);
  });

  it("FSM-10 AC13: 10,000 nested arrays are accepted and copied deeply frozen, with no depth limit", () => {
    const result = define({ type: "SAVE", data: nest(10_000) }).transition("A", "GO", {}, {});
    let level = result.ok ? result.intents[0]?.data : undefined;
    let depth = 0;
    while (Array.isArray(level)) {
      expect(Object.isFrozen(level)).toBe(true);
      level = level[0];
      depth += 1;
    }
    expect([depth, level]).toEqual([10_000, 0]);
  });

  it("FSM-10 AC13: an array proxy that hides a hole behind its length is refused, and a dense one is copied", () => {
    const holed = [1];
    holed.length = 2;
    const hidden = new Proxy(holed, {
      get: (t, k) => (k === "length" ? 1 : Reflect.get(t, k)),
    });
    expect(() => define({ type: "SAVE", data: hidden })).toThrowError(
      InvalidMachineDefinitionError,
    );
    const noGet = new Proxy([1, 2], {
      get: () => {
        throw new Error("no get");
      },
    });
    const result = define({ type: "SAVE", data: noGet }).transition("A", "GO", {}, {});
    expect(result.ok && result.intents[0]?.data).toEqual([1, 2]);
  });

  it("FSM-10 AC13: arrays with a non-enumerable index, a null or other prototype, or another realm are accepted", () => {
    const nonEnumerable = Object.defineProperty([], 0, { value: 1 });
    const bare = Object.setPrototypeOf([1, 2], null);
    const odd = Object.setPrototypeOf([5], {});
    const foreign = runInNewContext("[3, [4]]") as unknown[];
    expect(Object.getPrototypeOf(foreign)).not.toBe(Array.prototype);
    for (const [data, copy] of [
      [nonEnumerable, [1]],
      [bare, [1, 2]],
      [odd, [5]],
      [foreign, [3, [4]]],
    ] as const) {
      const result = define({ type: "SAVE", data }).transition("A", "GO", {}, {});
      expect(result.ok && result.intents[0]?.data).toEqual(copy);
      expect(Array.isArray(result.ok && result.intents[0]?.data)).toBe(true);
    }
  });

  it("FSM-10 AC13: a shared block reads its on map one time, so every source state gets the same branch", () => {
    let onReads = 0;
    let toReads = 0;
    const on = {
      get GO() {
        onReads += 1;
        return [
          countedBranch<"C" | "D">(() => {
            toReads += 1;
            return toReads === 1 ? "C" : "D";
          }),
        ];
      },
    };
    const m = defineMachine({
      name: "probe",
      events: { GO: null },
      initial: "A",
      transitions: { A: {}, B: {}, C: {}, D: {} },
      shared: [{ from: ["A", "B"], on: on as never }],
    });
    expect([onReads, toReads]).toEqual([1, 1]);
    expect(m.transition("A", "GO", {})).toMatchObject({ to: "C" });
    expect(m.transition("B", "GO", {})).toMatchObject({ to: "C" });
  });

  it("FSM-10 AC13: a shared block reads each event's list before the next event, as in 0.1.x", () => {
    let target: "B" | "A" = "B";
    const on = {
      get GO() {
        return [countedBranch(() => target)];
      },
      get STOP() {
        target = "A";
        return [{ to: "A" }];
      },
    };
    const m = defineMachine({
      name: "probe",
      events: { GO: null, STOP: null },
      initial: "A",
      transitions: { A: {}, B: {} },
      shared: [{ from: ["A"], on: on as never }],
    });
    expect(m.transition("A", "GO", {})).toMatchObject({ to: "B" });
  });

  it("FSM-10 AC13: an array proxy that reports another key in place of an index is refused", () => {
    const data = new Proxy(Object.assign([1], { extra: 2 }), {
      ownKeys: () => ["extra", "length"],
    });
    expect(() =>
      defineMachine({
        name: "probe",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", effects: [{ type: "X", data }] }] }, B: {} },
      }),
    ).toThrow(InvalidMachineDefinitionError);
  });

  it("FSM-10 AC13: a list that two events of one shared block name is read for each event, as in 0.1.x", () => {
    let reads = 0;
    const list = [
      countedBranch<"B" | "C">(() => {
        reads += 1;
        return reads === 1 ? "B" : "C";
      }),
    ];
    const m = defineMachine({
      name: "probe",
      events: { GO: null, STOP: null },
      initial: "A",
      transitions: { A: {}, B: {}, C: {} },
      shared: [{ from: ["A"], on: { GO: list, STOP: list } }],
    });
    expect(reads).toBe(2);
    expect(m.transition("A", "GO", {})).toMatchObject({ to: "B" });
    expect(m.transition("A", "STOP", {})).toMatchObject({ to: "C" });
  });

  it("FSM-10 AC13: an array proxy whose prototype trap throws is copied, as no array prototype is read", () => {
    const data = new Proxy([1], {
      getPrototypeOf() {
        throw new Error("proto");
      },
    });
    const m = defineMachine({
      name: "probe",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B", effects: [{ type: "X", data }] }] }, B: {} },
    });
    expect(m.transition("A", "GO", {})).toMatchObject({ intents: [{ type: "X", data: [1] }] });
  });

  it("FSM-10 AC13: a list that an own cell and a shared block both name is read by each, as in 0.1.x", () => {
    let reads = 0;
    const list = [
      countedBranch<"C" | "D">(() => {
        reads += 1;
        return reads === 1 ? "C" : "D";
      }),
    ];
    const m = defineMachine({
      name: "probe",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: list }, B: {}, C: {}, D: {} },
      shared: [{ from: ["B", "C"], on: { GO: list } }],
    });
    expect(reads).toBe(2);
    expect(m.transition("A", "GO", {})).toMatchObject({ to: "C" });
    expect(m.transition("B", "GO", {})).toMatchObject({ to: "D" });
    expect(m.transition("C", "GO", {})).toMatchObject({ to: "D" });
  });

  it("FSM-10 AC13: own cells are read in the 0.1.x order, each list right after its event", () => {
    const log: string[] = [];
    const branch = (ev: string) => [
      countedBranch<"B">(() => {
        log.push(`${ev}.to`);
        return "B";
      }),
    ];
    const on = {
      get GO() {
        log.push("GO");
        return branch("GO");
      },
      get STOP() {
        log.push("STOP");
        return branch("STOP");
      },
    };
    defineMachine({
      name: "probe",
      events: { GO: null, STOP: null },
      initial: "A",
      transitions: { A: on, B: {} },
    });
    expect(log).toEqual(["GO", "GO.to", "STOP", "STOP.to"]);
  });

  it("FSM-10 AC13: a branch list that two own cells name is read for each cell, as in 0.1.x", () => {
    let reads = 0;
    const list = [
      countedBranch<"B" | "C">(() => {
        reads += 1;
        return reads === 1 ? "B" : "C";
      }),
    ];
    const m = defineMachine({
      name: "probe",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: list }, B: { GO: list }, C: {} },
    });
    expect(reads).toBe(2);
    expect(m.transition("A", "GO", {})).toMatchObject({ to: "B", rule: "A:GO:0" });
    expect(m.transition("B", "GO", {})).toMatchObject({ to: "C", rule: "B:GO:0" });
  });

  it("FSM-10 AC13: a shared block reads its branch id, effect type and data one time for all source states", () => {
    const reads: Record<string, number> = {};
    const count = <T extends object>(target: T): T =>
      new Proxy(target, {
        getOwnPropertyDescriptor(t, key) {
          if (typeof key === "string") reads[key] = (reads[key] ?? 0) + 1;
          return Reflect.getOwnPropertyDescriptor(t, key);
        },
      });
    const entry = count({ type: "LOG", data: { level: "info" } });
    const branch = count({ id: "stop", to: "C", effects: [entry] });
    const m = defineMachine({
      name: "probe",
      events: { STOP: null },
      initial: "A",
      transitions: { A: {}, B: {}, C: {} },
      shared: [{ from: ["A", "B"], on: { STOP: [branch as never] } }],
    });
    expect(reads).toMatchObject({ id: 1, type: 1, data: 1 });
    for (const from of ["A", "B"] as const) {
      expect(m.transition(from, "STOP", {})).toMatchObject({
        rule: `${from}:STOP:stop`,
        intents: [{ type: "LOG", id: `${from}:STOP:stop#0`, data: { level: "info" } }],
      });
    }
  });

  it("FSM-10 AC13.17: a null-prototype data object is accepted, and its __proto__ key stays data", () => {
    const data = Object.create(null) as Record<string, unknown>;
    data.__proto__ = { x: 1 };
    const result = define({ type: "SAVE", data }).transition("A", "GO", {}, {});
    if (!result.ok) throw new Error("expected ok");
    const copy = result.intents[0]?.data as Record<string, unknown>;
    expect(Object.getOwnPropertyNames(copy)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
  });

  it("FSM-10 AC13: a null-prototype entry is read through its own type and data", () => {
    const entry = Object.assign(Object.create(null), { type: "SAVE", data: { n: 1 } });
    const result = define(entry).transition("A", "GO", {}, {});
    expect(result).toMatchObject({ ok: true, intents: [{ type: "SAVE", data: { n: 1 } }] });
  });

  it("FSM-10 AC13.18: data undefined gives an intent with no data", () => {
    expect(define({ type: "SAVE", data: undefined }).transition("A", "GO", {}, {})).toMatchObject({
      intents: [{ type: "SAVE", id: "A:GO:0#0" }],
    });
  });

  it("FSM-10 AC13.19: a string entry stays a tag", () => {
    const result = define("SAVE").transition("A", "GO", {}, {});
    if (!result.ok) throw new Error("expected ok");
    expect(result.intents).toEqual([{ type: "SAVE", id: "A:GO:0#0" }]);
    expect(result.effects).toEqual(["SAVE"]);
  });
});

describe("FSM-10 R7: shared results are frozen and reused", () => {
  const probe = (guard: () => boolean) =>
    defineMachine({
      name: "probe",
      events: GO_EVENTS,
      initial: "A",
      transitions: {
        A: { GO: [{ to: "B", guard, effects: [{ type: "SAVE", data: { n: 1 } }] }] },
        B: {},
      },
      correlate: () => {
        throw new Error("correlate must not run");
      },
    });
  const call = (m: ReturnType<typeof probe>, ...args: unknown[]) =>
    (m.transition as (...a: unknown[]) => unknown)(...args);

  for (const [label, guard, args, same] of [
    ['AC15.1: a true guard and ("A", "GO", {}, {})', () => true, ["A", "GO", {}, {}], true],
    ['AC15.2: a false guard and ("A", "GO", {}, {})', () => false, ["A", "GO", {}, {}], true],
    ['AC15.3: a true guard and ("A", "GO", {})', () => true, ["A", "GO", {}], true],
    ['AC15.4: a true guard and ("B", "GO", {}, {})', () => true, ["B", "GO", {}, {}], true],
    ['AC15.5: a true guard and ("Z", "GO", {}, {})', () => true, ["Z", "GO", {}, {}], false],
  ] as const) {
    it(`FSM-10 ${label} ${same ? "returns the same frozen object" : "returns two frozen objects"}`, () => {
      const consoleCalls = consoleCallsOf(() => {
        const m = probe(guard);
        const first = call(m, ...args);
        const second = call(m, ...args);
        if (same) expect(second).toBe(first);
        else {
          expect(second).not.toBe(first);
          expect(second).toEqual(first);
        }
        expect(Object.isFrozen(first)).toBe(true);
        const r = first as { intents?: readonly { data?: unknown }[] };
        if (r.intents) {
          expect(Object.isFrozen(r.intents)).toBe(true);
          expect(Object.isFrozen(r.intents[0]?.data)).toBe(true);
        }
      });
      expect(consoleCalls).toEqual([]);
    });
  }

  it("FSM-10 AC15.6: a guard that throws a mutable object keeps it as the cause, not frozen", () => {
    const e = { code: "E_DOWN" };
    const m = probe(() => {
      throw e;
    });
    const result = m.transition("A", "GO", {}, {});
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.ok === false && result.reason === "GUARD_FAULT" && result.cause).toBe(e);
    expect(Object.isFrozen(e)).toBe(false);
    // A fault result is built per call: a second call gives a new frozen object with the same cause.
    const again = m.transition("A", "GO", {}, {});
    expect(again).not.toBe(result);
    expect(again).toEqual(result);
    expect(Object.isFrozen(again)).toBe(true);
  });
});

describe("FSM-10 R4: branch ids accept the whole charset and only an own id", () => {
  for (const id of ["_x", "a.b-c", "Approve", "x9_.-"]) {
    it(`FSM-10 AC9: the id "${id}" is accepted and names the rule`, () => {
      const m = defineMachine({
        name: "probe",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", id }] }, B: {} },
      });
      expect(m.transition("A", "GO", {})).toMatchObject({ rule: `A:GO:${id}` });
    });
  }

  it("FSM-10 AC9: an inherited id is not read, so the rule keeps the branch index", () => {
    const branch = Object.assign(Object.create({ id: "inherited" }), { to: "B" });
    const m = defineMachine({
      name: "probe",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: [branch] }, B: {} },
    });
    expect(m.transition("A", "GO", {})).toMatchObject({ rule: "A:GO:0" });
  });
});

describe("FSM-10 R3: any state or event that is not declared gets its own reason", () => {
  const m = defineMachine({
    name: "probe",
    events: { GO: null },
    initial: "A",
    transitions: { A: { GO: [{ to: "B", guard: () => 1 as unknown as boolean }] }, B: {} },
  });
  const call = m.transition as (s: unknown, e: unknown, c: unknown) => { reason?: string };
  for (const [label, state, event, reason] of [
    ["a symbol state", Symbol("A"), "GO", "UNKNOWN_STATE"],
    ["a null state", null, "GO", "UNKNOWN_STATE"],
    ["an undefined state", undefined, "GO", "UNKNOWN_STATE"],
    ["an object state", { toString: () => "A" }, "GO", "UNKNOWN_STATE"],
    // The state is checked before the event, whatever type the event has.
    ["a symbol state and a number event", Symbol("A"), 7, "UNKNOWN_STATE"],
    ["a null state and a null event", null, null, "UNKNOWN_STATE"],
    ['the state "toString"', "toString", "GO", "UNKNOWN_STATE"],
    ["a number event", "A", 7, "UNKNOWN_EVENT"],
    ["a symbol event", "A", Symbol("GO"), "UNKNOWN_EVENT"],
    ['the event "__proto__"', "A", "__proto__", "UNKNOWN_EVENT"],
  ] as const) {
    it(`FSM-10 AC5: ${label} gives ${reason}`, () => {
      expect(call(state, event, {})).toMatchObject({ ok: false, reason });
    });
  }

  it("FSM-10 AC1: can and validEvents treat a non-boolean guard as no transition", () => {
    expect(m.can("A", "GO", {})).toBe(false);
    expect(m.validEvents("A", {})).toEqual([]);
  });
});
