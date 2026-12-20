import { describe, expect, it } from "vitest";
import { defineMachine, InvalidMachineDefinitionError, payload } from "../../src/index.js";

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
