import { describe, expect, it } from "vitest";
import { deadlines } from "../../src/flow/index.js";
import {
  defineMachine,
  InvalidMachineDefinitionError,
  MachineVerificationError,
} from "../../src/index.js";
import { analyzeMachine, exploreMachine, verifyMachine } from "../../src/testing/index.js";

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

  it("FSM-39 AC5: a settled state that nothing reaches stays unreachable, and allowUnreachable still exempts it", () => {
    const island = defineMachine({
      name: "island",
      events: { END: null, STAY: null },
      initial: "A",
      terminal: ["Z"],
      transitions: { A: { END: [{ to: "Z" }] }, B: { STAY: [{ to: "B" }] }, Z: {} },
    });
    const settledOnly = analyzeMachine(island, { settled: ["B"] });
    expect(settledOnly.reachableStates).not.toContain("B");
    expect(settledOnly.violations.map((v) => `${v.kind}:${v.state}`)).toContain(
      "UNREACHABLE_STATE:B",
    );
    const both = analyzeMachine(island, { settled: ["B"], allowUnreachable: ["B"] });
    expect(both.reachableStates).not.toContain("B");
    expect(both.violations).toEqual([]);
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

  it("FSM-39 AC6.3: an object entry throws InvalidMachineDefinitionError, with no call of its conversion", () => {
    let calls = 0;
    const hostile = {
      [Symbol.toPrimitive]() {
        calls += 1;
        throw new Error("conversion");
      },
    };
    for (const entry of [Object.create(null), hostile]) {
      const call = () => analyzeMachine(order, { settled: [entry as never] });
      expect(call).toThrow(InvalidMachineDefinitionError);
      expect(call).toThrow('settled state "a value of type object" missing from transitions');
      expect(() => verifyMachine(order, { settled: [entry as never] })).toThrow(
        InvalidMachineDefinitionError,
      );
    }
    expect(calls).toBe(0);
  });

  it("FSM-39 AC7.3: the graph check and the explorer name a null or a symbol entry the same way", () => {
    for (const entry of [null, Symbol("s")]) {
      const graph = () => analyzeMachine(plan, { settled: [entry as never] });
      const explorer = () =>
        exploreMachine(plan, { start: [{ ctx: {} }], settled: [entry as never] });
      const name = entry === null ? "null" : "symbol";
      const message = `settled state "a value of type ${name}" missing from transitions`;
      expect(graph).toThrow(message);
      expect(explorer).toThrow(message);
    }
  });

  it("FSM-39 AC6.2: the graph check reads the entries of settled by index, never its iterator", () => {
    const loop = defineMachine({
      name: "loop",
      events: { GO: null },
      initial: "S",
      transitions: { S: { GO: [{ to: "S" }] } },
    });
    const hidden = Object.assign([] as "S"[], {
      *[Symbol.iterator]() {
        yield "S" as const;
      },
    });
    expect(trapsOf(analyzeMachine(loop, { settled: hidden }))).toEqual(["S"]);
    const bad = Object.assign(["BAD"] as never[], { *[Symbol.iterator]() {} });
    expect(() => analyzeMachine(order, { settled: bad })).toThrow(
      'settled state "BAD" missing from transitions',
    );
  });

  it("FSM-39 AC6.1: a list proxy with a length no array can have is refused, and its length is read once", () => {
    for (const key of ["settled", "allowUnreachable"] as const) {
      let lengthReads = 0;
      const endless = new Proxy(["PENDING"], {
        get(t, k, r) {
          if (k === "length") {
            lengthReads += 1;
            // A fractional length: the same check refuses Infinity, which an unchecked loop
            // would never leave.
            return 1.5;
          }
          return typeof k === "string" && /^\d+$/.test(k) ? "PENDING" : Reflect.get(t, k, r);
        },
      });
      const call = () => analyzeMachine(order, { [key]: endless as never });
      expect(call).toThrow(InvalidMachineDefinitionError);
      expect(call).toThrow(`${key} must be an array`);
      expect(lengthReads).toBe(2);
    }
  });

  it("FSM-39 AC7.4: verifyMachine refuses array options that carry explore, as analyzeMachine does", () => {
    const options = Object.assign([], { explore: { start: [{ ctx: {} }] } });
    expect(() => verifyMachine(plan, options as never)).toThrow(InvalidMachineDefinitionError);
    expect(() => verifyMachine(plan, options as never)).toThrow(
      "analyzeMachine options must be an object",
    );
  });

  it("FSM-39 AC6.3: a number throws, naming it", () => {
    const call = () => analyzeMachine(order, { settled: [42 as never] });
    expect(call).toThrow(InvalidMachineDefinitionError);
    expect(call).toThrow('settled state "42" missing from transitions');
  });
});

describe("FSM-39 R4: exploreMachine accepts settled states", () => {
  const start = [{ ctx: {} }];
  const kinds = (issues: readonly { kind: string; state?: string }[]) =>
    issues.map((i) => `${i.kind}:${i.state ?? ""}`);

  it("FSM-39 AC7.1: settled ACTIVE gives no CANNOT_FINISH issue, and PAUSED is reached", () => {
    const x = exploreMachine(plan, { start, settled: ["ACTIVE"] });
    expect(x.coverage).toBe("complete");
    expect(x.exact).toBe(true);
    expect(x.issues).toEqual([]);
    // PAUSED is reached only through ACTIVE: the edges out of a settled state are followed.
    expect(x.configurations).toBe(4);
  });

  it("FSM-39 AC7.2: with no settled state, ACTIVE and PAUSED each give a CANNOT_FINISH issue", () => {
    const x = exploreMachine(plan, { start });
    expect(kinds(x.issues)).toEqual(["CANNOT_FINISH:ACTIVE", "CANNOT_FINISH:PAUSED"]);
  });

  it('FSM-39 AC7.3: an undeclared state throws settled state "NOPE" missing from transitions', () => {
    const call = () => exploreMachine(plan, { start, settled: ["NOPE" as never] });
    expect(call).toThrow(InvalidMachineDefinitionError);
    expect(call).toThrow('settled state "NOPE" missing from transitions');
  });

  it("FSM-39 AC7.4: verifyMachine with top-level settled and explore returns with no violation and no issue", () => {
    const a = verifyMachine(plan, { settled: ["ACTIVE"], explore: { start } });
    expect(a.violations).toEqual([]);
    expect(a.exploration.issues).toEqual([]);
  });

  it("FSM-39 AC7.5: a nested settled with a top-level list throws pass settled at the top level", () => {
    const call = () =>
      // @ts-expect-error settled goes at the top level, never inside explore
      verifyMachine(plan, {
        settled: ["ACTIVE"],
        explore: { start, settled: ["ACTIVE"] },
      });
    expect(call).toThrow(InvalidMachineDefinitionError);
    expect(call).toThrow("pass settled at the top level");
  });

  it("FSM-39 AC7.6: a nested settled with no top-level list throws pass settled at the top level", () => {
    // @ts-expect-error settled goes at the top level, never inside explore
    const call = () => verifyMachine(plan, { explore: { start, settled: ["ACTIVE"] } });
    expect(call).toThrow(InvalidMachineDefinitionError);
    expect(call).toThrow("pass settled at the top level");
  });

  it("FSM-39 AC7.7: with no terminal state, settled changes no issue", () => {
    const withSettled = exploreMachine(open, { start, settled: ["B"] });
    expect(withSettled.issues).toEqual(exploreMachine(open, { start }).issues);
  });

  it("FSM-39 AC7.8: the list check of the explorer refuses a getter entry, a hole and a non-array", () => {
    const getter = Object.defineProperty([] as string[], 0, {
      get: () => "ACTIVE",
      enumerable: true,
    });
    // biome-ignore lint/suspicious/noSparseArray: a hole is the case under test
    const hole = [, "ACTIVE"] as string[];
    for (const bad of [getter, hole, "ACTIVE"]) {
      expect(() => exploreMachine(plan, { start, settled: bad as never })).toThrow(TypeError);
      expect(() => verifyMachine(plan, { settled: bad as never, explore: { start } })).toThrow(
        TypeError,
      );
    }
  });

  it("FSM-39 AC7.8: neither entry point calls a getter entry before it refuses the list", () => {
    let calls = 0;
    const getter = Object.defineProperty([] as "ACTIVE"[], 0, {
      get: () => {
        calls += 1;
        return "ACTIVE";
      },
      enumerable: true,
    });
    expect(() => exploreMachine(plan, { start, settled: getter })).toThrow(TypeError);
    expect(() => verifyMachine(plan, { settled: getter, explore: { start } })).toThrow(TypeError);
    expect(calls).toBe(0);
  });

  it("FSM-39 AC7.4: an inherited settled list is used by neither check, as an inherited explore is not", () => {
    const opts = Object.assign(Object.create({ settled: ["ACTIVE"] }), { explore: { start } });
    const call = () => verifyMachine(plan, opts);
    expect(call).toThrow(MachineVerificationError);
    try {
      call();
    } catch (err) {
      const e = err as MachineVerificationError & { exploration: { issues: { kind: string }[] } };
      // The graph check and the explorer agree: both see no settled state.
      expect(e.violations.map((v) => `${v.kind}:${v.state}`)).toEqual([
        "TRAP_STATE:ACTIVE",
        "TRAP_STATE:PAUSED",
      ]);
      expect(kinds(e.exploration.issues)).toEqual(["CANNOT_FINISH:ACTIVE", "CANNOT_FINISH:PAUSED"]);
    }
  });

  it("FSM-39 AC7.5: an options variable with a nested settled does not compile", () => {
    const bad = { settled: ["ACTIVE"], explore: { start, settled: ["ACTIVE"] } } as const;
    // @ts-expect-error settled goes at the top level, never inside explore
    const call = () => verifyMachine(plan, bad);
    expect(call).toThrow("pass settled at the top level");
  });

  it("FSM-39 AC7.9: verifyMachine reads the top-level list one time and both checks use that copy", () => {
    let reads = 0;
    const list = ["ACTIVE"];
    const counted = new Proxy(list, {
      get(target, key, receiver) {
        if (key === "0") reads += 1;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        if (key === "0") reads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const a = verifyMachine(plan, { settled: counted as never, explore: { start } });
    expect(a.exploration.issues).toEqual([]);
    expect(reads).toBe(1);
  });

  it("FSM-39 AC7: a settled state with no enabled event is still a DEADLOCK", () => {
    const threeStates = defineMachine({
      name: "threeStates",
      events: { GO: null, STOP: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B" }], STOP: [{ to: "C" }] }, B: {}, C: {} },
    });
    const x = exploreMachine(threeStates, { start, settled: ["B"] });
    expect(kinds(x.issues)).toEqual(["DEADLOCK:B", "DEADLOCK:C"]);
    expect(x.issues).toEqual(exploreMachine(threeStates, { start }).issues);
  });

  it("FSM-39 AC7: with a terminal state, a settled state whose guard refuses is a DEADLOCK and not CANNOT_FINISH", () => {
    const held = defineMachine({
      name: "held",
      events: { GO: null, END: null, OUT: null },
      initial: "A",
      terminal: ["Z"],
      transitions: {
        A: { GO: [{ to: "B" }], END: [{ to: "Z" }] },
        B: { OUT: [{ to: "Z", guard: () => false }] },
        Z: {},
      },
    });
    const x = exploreMachine(held, { start, settled: ["B"] });
    expect(kinds(x.issues)).toEqual(["DEADLOCK:B", "RULE_NEVER_FIRED:"]);
    expect(x.issues.some((i) => i.kind === "CANNOT_FINISH")).toBe(false);
    const allowed = exploreMachine(held, {
      start,
      settled: ["B"],
      allow: { deadlocks: ["B"], unfiredRules: ["B:OUT:0"] },
    });
    expect(allowed.issues).toEqual([]);
  });

  it("FSM-39 AC7: with settled ACTIVE, LOCKED still gives CANNOT_FINISH, since it reaches no end", () => {
    const x = exploreMachine(planWithLock, { start, settled: ["ACTIVE"] });
    expect(kinds(x.issues).filter((k) => k.startsWith("CANNOT_FINISH"))).toEqual([
      "CANNOT_FINISH:LOCKED",
    ]);
  });

  it("FSM-39 AC7: a cycle of two settled states with no path to a terminal state passes", () => {
    expect(exploreMachine(plan, { start, settled: ["ACTIVE", "PAUSED"] }).issues).toEqual([]);
  });

  it("FSM-39 AC7: the owner's example explores clean with A and B settled", () => {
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
    const a = verifyMachine(example, { settled: ["A", "B"], explore: { start } });
    expect(a.exploration.issues).toEqual([]);
    expect(a.exploration.configurations).toBe(3);
  });
});
