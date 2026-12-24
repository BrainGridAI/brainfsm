import { describe, expect, it } from "vitest";
import { deadlines } from "../../src/flow/index.js";
import { defineMachine, InvalidMachineDefinitionError } from "../../src/index.js";
import { analyzeMachine, verifyMachine } from "../../src/testing/index.js";

/** TRIAL (initial) ends or starts; ACTIVE and PAUSED cycle, and reach no terminal state. */
const plan = defineMachine({
  name: "plan",
  events: { END: null, START: null, PAUSE: null, RESUME: null },
  initial: "TRIAL",
  terminal: ["ENDED"],
  transitions: {
    TRIAL: { END: [{ to: "ENDED" }], START: [{ to: "ACTIVE" }] },
    ACTIVE: { PAUSE: [{ to: "PAUSED" }] },
    PAUSED: { RESUME: [{ to: "ACTIVE" }] },
    ENDED: {},
  },
});

/** The plan machine plus LOCKED, which ACTIVE reaches and which has only a self edge. */
const planWithLock = defineMachine({
  name: "planWithLock",
  events: { END: null, START: null, PAUSE: null, RESUME: null, LOCK: null, POKE: null },
  initial: "TRIAL",
  terminal: ["ENDED"],
  transitions: {
    TRIAL: { END: [{ to: "ENDED" }], START: [{ to: "ACTIVE" }] },
    ACTIVE: { PAUSE: [{ to: "PAUSED" }], LOCK: [{ to: "LOCKED" }] },
    PAUSED: { RESUME: [{ to: "ACTIVE" }] },
    LOCKED: { POKE: [{ to: "LOCKED" }] },
    ENDED: {},
  },
});

/** No terminal states: A goes to B, and B has only a self edge. */
const open = defineMachine({
  name: "open",
  events: { GO: null, STAY: null },
  initial: "A",
  transitions: { A: { GO: [{ to: "B" }] }, B: { STAY: [{ to: "B" }] } },
});

const order = defineMachine({
  name: "order",
  events: { CONFIRM: null, EXPIRE: null, CANCEL: null },
  initial: "PENDING",
  terminal: ["EXPIRED", "CANCELLED"],
  transitions: {
    PENDING: {
      CONFIRM: [{ to: "CONFIRMED" }],
      EXPIRE: [{ to: "EXPIRED" }],
      CANCEL: [{ to: "CANCELLED" }],
    },
    CONFIRMED: { CANCEL: [{ to: "CANCELLED" }] },
    EXPIRED: {},
    CANCELLED: {},
  },
});

const trapsOf = (a: ReturnType<typeof analyzeMachine>) =>
  a.violations.filter((v) => v.kind === "TRAP_STATE").map((v) => v.state);

describe("FSM-39 R3: a settled state is a valid end", () => {
  it("FSM-39 AC5.1: with no settled state, ACTIVE and PAUSED are traps", () => {
    expect(trapsOf(analyzeMachine(plan, {}))).toEqual(["ACTIVE", "PAUSED"]);
  });

  it("FSM-39 AC5.2: settled ACTIVE clears both traps, and the reachable states are the same", () => {
    const a = analyzeMachine(plan, { settled: ["ACTIVE"] });
    expect(trapsOf(a)).toEqual([]);
    expect(a.reachableStates).toEqual(analyzeMachine(plan).reachableStates);
    expect(a.violations).toEqual([]);
    expect(() => verifyMachine(plan, { settled: ["ACTIVE"] })).not.toThrow();
  });

  it("FSM-39 AC5.3: settled PAUSED clears both traps", () => {
    expect(trapsOf(analyzeMachine(plan, { settled: ["PAUSED"] }))).toEqual([]);
  });

  it("FSM-39 AC5.4: settled ACTIVE leaves LOCKED a trap, since LOCKED reaches no end", () => {
    const a = analyzeMachine(planWithLock, { settled: ["ACTIVE"] });
    expect(trapsOf(a)).toEqual(["LOCKED"]);
    expect(() => verifyMachine(planWithLock, { settled: ["ACTIVE"] })).toThrow(/LOCKED/);
  });

  it("FSM-39 AC5.5: with no terminal state, a settled B needs no edge to another state", () => {
    expect(trapsOf(analyzeMachine(open, { settled: ["B"] }))).toEqual([]);
  });

  it("FSM-39 AC5.6: with no terminal state and no settled state, B is a trap", () => {
    expect(trapsOf(analyzeMachine(open, {}))).toEqual(["B"]);
  });

  it("FSM-39 AC5.7: an empty settled list changes nothing", () => {
    expect(analyzeMachine(order, { settled: [] })).toEqual(analyzeMachine(order, {}));
  });

  it("FSM-39 AC5.8: a terminal state in settled changes nothing", () => {
    expect(analyzeMachine(order, { settled: ["EXPIRED"] })).toEqual(analyzeMachine(order, {}));
  });

  it("FSM-39 AC5: a settled state keeps its edges: what it reaches stays reachable", () => {
    // TRIAL reaches PAUSED only through ACTIVE, so the edge out of ACTIVE is still followed.
    expect(analyzeMachine(plan, { settled: ["ACTIVE"] }).reachableStates).toContain("PAUSED");
  });
});

describe("FSM-39 R3: the settled cases the owner confirmed", () => {
  it("FSM-39 AC5: with terminal states, the end set is terminal plus settled", () => {
    // ACTIVE and PAUSED reach only each other; ENDED is terminal. Settling PAUSED makes ACTIVE an
    // end too (it reaches PAUSED); TRIAL already reaches ENDED.
    const a = analyzeMachine(plan, { settled: ["PAUSED"] });
    expect(trapsOf(a)).toEqual([]);
    expect(trapsOf(analyzeMachine(plan, {}))).toEqual(["ACTIVE", "PAUSED"]);
  });

  it("FSM-39 AC5: with no terminal state, a state with no exit that is not settled is still a trap", () => {
    const threeStates = defineMachine({
      name: "threeStates",
      events: { GO: null, STOP: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B" }], STOP: [{ to: "C" }] }, B: {}, C: {} },
    });
    expect(trapsOf(analyzeMachine(threeStates, { settled: ["B"] }))).toEqual(["C"]);
  });

  it("FSM-39 AC5: a cycle of two settled states with no path to a terminal state passes", () => {
    expect(() => verifyMachine(plan, { settled: ["ACTIVE", "PAUSED"] })).not.toThrow();
    expect(trapsOf(analyzeMachine(plan, { settled: ["ACTIVE", "PAUSED"] }))).toEqual([]);
  });

  it("FSM-39 AC5: the owner's example passes: A and B settled, A GO to B, END to Z, B BACK to A", () => {
    const example = defineMachine({
      name: "example",
      events: { GO: null, END: null, BACK: null },
      initial: "A",
      terminal: ["Z"],
      transitions: {
        A: { GO: [{ to: "B" }], END: [{ to: "Z" }] },
        B: { BACK: [{ to: "A" }] },
        Z: {},
      },
    });
    const a = verifyMachine(example, { settled: ["A", "B"] });
    expect(a.violations).toEqual([]);
    expect(a.reachableStates).toEqual(["A", "B", "Z"]);
  });

  it("FSM-39 AC5: a settled state stays non-terminal: deadlines() accepts it and refuses a terminal state", () => {
    expect(verifyMachine(plan, { settled: ["ACTIVE"] }).violations).toEqual([]);
    expect(plan.isTerminal("ACTIVE")).toBe(false);
    expect(() => deadlines(plan, { ACTIVE: { after: 60_000, send: "PAUSE" } })).not.toThrow();
    expect(() => deadlines(plan, { ENDED: { after: 60_000, send: "PAUSE" } } as never)).toThrow(
      InvalidMachineDefinitionError,
    );
  });
});

describe("FSM-39 R3: settled is validated as allowUnreachable is", () => {
  it('FSM-39 AC6.1: a string throws "settled must be an array"', () => {
    expect(() => analyzeMachine(order, { settled: "CONFIRMED" as never })).toThrow(
      InvalidMachineDefinitionError,
    );
    expect(() => analyzeMachine(order, { settled: "CONFIRMED" as never })).toThrow(
      "settled must be an array",
    );
  });

  it("FSM-39 AC6.2: an undeclared state throws, naming it", () => {
    expect(() => verifyMachine(order, { settled: ["NOPE" as never] })).toThrow(
      InvalidMachineDefinitionError,
    );
    expect(() => verifyMachine(order, { settled: ["NOPE" as never] })).toThrow(
      'settled state "NOPE" missing from transitions',
    );
  });

  it("FSM-39 AC6.3: a number throws, naming it", () => {
    expect(() => analyzeMachine(order, { settled: [42 as never] })).toThrow(
      'settled state "42" missing from transitions',
    );
  });
});
