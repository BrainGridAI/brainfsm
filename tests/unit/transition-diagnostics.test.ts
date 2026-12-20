import { describe, expect, it } from "vitest";
import {
  defineMachine,
  GuardBlockedError,
  GuardFaultError,
  InvalidMachineDefinitionError,
  payload,
} from "../../src/index.js";

const GO_EVENTS = { GO: payload<Record<string, unknown>>() };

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

  const refused: Array<[string, PropertyDescriptor]> = [
    ['"x" and "x"', { value: "x" }],
    ['"" and "y"', { value: "" }],
    ['"   " and "y"', { value: "   " }],
    ['"1" and "y"', { value: "1" }],
    ['"a:b" and "y"', { value: "a:b" }],
    ['7 and "y"', { value: 7 }],
    ['"équipe" and "y"', { value: "équipe" }],
    ['a 65-character id and "y"', { value: `a${"b".repeat(64)}` }],
  ];
  for (const [label, desc] of refused) {
    it(`FSM-10 AC9: ids ${label} give InvalidMachineDefinitionError`, () => {
      const second = label.startsWith('"x" and "x"') ? "x" : "y";
      expect(() => defineWithIds(desc, second)).toThrow(InvalidMachineDefinitionError);
    });
  }

  it("FSM-10 AC9: a getter id gives InvalidMachineDefinitionError, and the getter never runs", () => {
    let calls = 0;
    const get = () => {
      calls += 1;
      return "x";
    };
    expect(() => defineWithIds({ get }, "y")).toThrow(InvalidMachineDefinitionError);
    expect(calls).toBe(0);
  });

  it('FSM-10 AC9: ids undefined and "y" give a machine with rules "A:GO:0" and "A:GO:y"', () => {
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

  it('FSM-10 AC9: ids "x" and "y" give a machine', () => {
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
  ] as const) {
    it(`FSM-10 AC1: a guard that returns ${label} gives GUARD_FAULT with a TypeError`, () => {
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
      await new Promise((r) => setTimeout(r, 10));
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
    const consoleCalls: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const saved = methods.map((name) => [name, console[name]] as const);
    for (const name of methods) {
      console[name] = () => {
        consoleCalls.push(name);
      };
    }
    try {
      const machine = defineMachine({
        name: "probe",
        events: GO_EVENTS,
        initial: "A",
        transitions: {
          A: {
            GO: [
              {
                to: "B",
                guard: () => {
                  throw new Error("boom");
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
      expect(machine.can("A", "GO", {}, {})).toBe(false);
      expect(machine.validEvents("A", {})).toEqual(["GO"]);
      expect(machine.validEvents("A")).toEqual(["GO"]);
      expect(machine.isTerminal("A")).toBe(false);
      expect(machine.transition("A", "GO", {}, {})).toMatchObject({ reason: "GUARD_FAULT" });
    } finally {
      for (const [name, fn] of saved) console[name] = fn;
    }
    expect(consoleCalls).toEqual([]);
    expect(correlateCalls).toBe(0);
  });
});
