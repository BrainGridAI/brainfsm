/**
 * FSM-35: reproductions of the second and third sets of explorer defects, one per mechanism.
 */
import { constants } from "node:buffer";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { context, defineMachine, InvalidMachineDefinitionError } from "../../src/index.js";
import {
  exploreMachine,
  MachineVerificationError,
  verifyMachine,
} from "../../src/testing/index.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const { MAX_STRING_LENGTH } = constants;

/** A to the terminal B on GO, with an optional update. */
const goMachine = (update?: (p: { ctx: { n: number } }) => { n: number }) =>
  defineMachine({
    name: "go",
    context: context<{ n: number }>(),
    events: { GO: null },
    initial: "A",
    terminal: ["B"],
    transitions: { A: { GO: [update ? { to: "B", update } : { to: "B" }] }, B: {} },
  });

/** Runs `fn`, waits for the next macrotask, and returns each unhandled rejection it saw. */
const rejectionsOf = async (fn: () => void): Promise<unknown[]> => {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    fn();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  return seen;
};

describe("FSM-35 R7: the second run of a probe cannot change the first outcome", () => {
  it("FSM-35 AC10: an update that returns one shared object it changes is UNSTABLE", () => {
    const out = { n: 0 };
    const machine = goMachine(() => {
      out.n++;
      return out;
    });
    const result = exploreMachine(machine, { start: [{ ctx: { n: 0 } }] });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "UNSTABLE", rule: "A:GO:0" }),
    );
    expect(result.coverage).toBe("bounded");
  });
});

describe("FSM-35 R13: a promise is found by its brand, not its prototype", () => {
  it("FSM-35 AC24: a rejected promise with a null prototype from abstract is handled and not plain", async () => {
    let result: ReturnType<typeof exploreMachine> | undefined;
    const seen = await rejectionsOf(() => {
      result = exploreMachine(goMachine(), {
        start: [{ ctx: { n: 0 } }],
        abstract: () => Object.setPrototypeOf(Promise.reject(new Error("oops")), null),
      });
    });
    expect(seen).toEqual([]);
    expect(result?.issues).toContainEqual(
      expect.objectContaining({ kind: "CONTEXT_NOT_PLAIN", path: "abstract" }),
    );
    expect(result?.coverage).toBe("bounded");
  });

  it("FSM-35 AC24: a rejected promise with a null prototype from an invariant is handled", async () => {
    let result: ReturnType<typeof exploreMachine> | undefined;
    const seen = await rejectionsOf(() => {
      result = exploreMachine(goMachine(), {
        start: [{ ctx: { n: 0 } }],
        invariants: {
          later: () =>
            Object.setPrototypeOf(Promise.reject(new Error("oops")), null) as unknown as boolean,
        },
      });
    });
    expect(seen).toEqual([]);
    expect(result?.issues[0]).toMatchObject({ kind: "INVARIANT", name: "later" });
  });

  it("FSM-35 AC34: an object that only inherits Promise.prototype is data, and abstract did not throw", () => {
    const result = exploreMachine(goMachine(), {
      start: [{ ctx: { n: 0 } }],
      abstract: () => Object.create(Promise.prototype),
    });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "CONTEXT_NOT_PLAIN", path: "abstract" }),
    );
    expect(result.coverage).toBe("bounded");
  });
});

describe("FSM-35 R11: every line of the message stays one line", () => {
  const BREAKING = ["\u0085", "\u2028", "\u2029", "\u007f", "\u009b"];

  it.each(
    BREAKING.map((c) => [c.charCodeAt(0).toString(16), c]),
  )("FSM-35 AC14: an unused event name with U+%s is escaped in the graph message", (_hex, c) => {
    const name = `unused${c}event`;
    const machine = defineMachine({
      name: "m",
      events: { GO: null, [name]: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    } as never);
    let message = "";
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: {} }] } } as never);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(`unused\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}event`);
    expect(message).not.toContain(c);
  });

  it("FSM-35 AC14: a faulting event with U+2028 is escaped in the trace line", () => {
    const name = "go\u2028now";
    const machine = defineMachine({
      name: "m",
      events: { [name]: null },
      initial: "A",
      terminal: ["B"],
      transitions: {
        A: {
          [name]: [
            {
              to: "B",
              guard: () => {
                throw new Error("down");
              },
            },
          ],
        },
        B: {},
      },
    } as never);
    let message = "";
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: {} }] } } as never);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('1. "go\\u2028now"');
    expect(message).not.toContain("\u2028");
  });

  it("FSM-35 AC14: options that are null are refused by the graph check, as before", () => {
    expect(() => verifyMachine(goMachine(), null as never)).toThrow(InvalidMachineDefinitionError);
  });
});

describe("FSM-35 R9: the doc comment names the class the call throws", () => {
  it("FSM-35 AC11: a copied machine throws InvalidMachineDefinitionError, as the doc comment says", () => {
    const machine = goMachine();
    expect(() =>
      exploreMachine({ ...machine } as never, { start: [{ ctx: { n: 0 } }] } as never),
    ).toThrow(InvalidMachineDefinitionError);
    const source = readFileSync(join(ROOT, "src", "testing", "explore.ts"), "utf8");
    expect(source).toContain(
      "@throws InvalidMachineDefinitionError when the machine was not made by `defineMachine`.",
    );
    expect(source).not.toContain(
      "@throws TypeError when the machine was not made by `defineMachine`",
    );
  });
});

describe("FSM-35 R7: no issue comes from the second run of an unstable probe", () => {
  it("FSM-35 AC10: an update that changes its shared result gives UNSTABLE and no INVARIANT from n=2", () => {
    const out = { n: 0 };
    const machine = goMachine(() => {
      out.n++;
      return out;
    });
    const result = exploreMachine(machine, {
      start: [{ ctx: { n: 0 } }],
      invariants: { "one step": ({ state, ctx }) => state === "A" || ctx.n === 1 },
    });
    expect(result.issues.map((i) => i.kind)).toEqual(["UNSTABLE"]);
    expect(result.coverage).toBe("bounded");
    // B was visited, with the first run's n=1, so the invariant held there.
    expect(result.configurations).toBe(2);
  });
});

describe("FSM-35 R7: the first success of an unstable probe is followed", () => {
  it("FSM-35 AC10: a guard true on its first call only reaches B and reports its INVARIANT", () => {
    let calls = 0;
    const machine = defineMachine({
      name: "go",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B", guard: () => ++calls === 1 }] }, B: {} },
    });
    const result = exploreMachine(machine, {
      start: [{ ctx: {} }],
      invariants: { "not in B": ({ state }) => state !== "B" },
    });
    expect(result.configurations).toBe(2);
    expect(result.issues.map((i) => i.kind).sort()).toEqual(["INVARIANT", "UNSTABLE"]);
    expect(result.issues.find((i) => i.kind === "INVARIANT")).toMatchObject({ state: "B" });
  });

  it("FSM-35 AC10: the shared-object update goes on with its first outcome, n=1, as R7 says", () => {
    const out = { n: 0 };
    const machine = goMachine(() => {
      out.n++;
      return out;
    });
    const result = exploreMachine(machine, {
      start: [{ ctx: { n: 0 } }],
      invariants: { "B holds n 2": ({ state, ctx }) => state === "A" || ctx.n === 2 },
    });
    // B is visited with the n of the first run, so the invariant fails there with n=1.
    expect(result.configurations).toBe(2);
    expect(result.issues.map((i) => i.kind).sort()).toEqual(["INVARIANT", "UNSTABLE"]);
    expect(result.issues.find((i) => i.kind === "INVARIANT")).toMatchObject({
      state: "B",
      ctx: { n: 1 },
    });
  });
});

describe("FSM-35 R7: a run that changed the context is followed by a third run", () => {
  it("FSM-35 AC10: a guard that adds 1 to ctx.cycles runs three times, and the search goes on", () => {
    let runs = 0;
    const machine = defineMachine({
      name: "light",
      context: context<{ cycles: number }>(),
      events: { NEXT: null },
      initial: "RED",
      terminal: ["GREEN"],
      transitions: {
        RED: {
          NEXT: [
            {
              to: "GREEN",
              guard: ({ ctx }) => {
                runs++;
                (ctx as { cycles: number }).cycles++;
                return true;
              },
            },
          ],
        },
        GREEN: {},
      },
    });
    const result = exploreMachine(machine, { start: [{ ctx: { cycles: 0 } }] });
    expect(runs).toBe(3);
    expect(result.issues.map((i) => i.kind)).toEqual(["UNSTABLE"]);
    expect(result.configurations).toBe(2);
  });
});

describe("FSM-35 R13: a promise with a bad constructor is still handled", () => {
  it.each([
    [
      "a prototype whose constructor is null",
      () => Object.setPrototypeOf(Promise.reject(new Error("oops")), { constructor: null }),
    ],
    [
      "an own constructor 0",
      () => Object.assign(Promise.reject(new Error("oops")), { constructor: 0 }),
    ],
    [
      "a prototype constructor null on a promise that takes no new key",
      () =>
        Object.preventExtensions(
          Object.setPrototypeOf(Promise.reject(new Error("oops")), { constructor: null }),
        ),
    ],
    [
      "an own writable constructor 1 that is not configurable",
      () =>
        Object.defineProperty(Promise.reject(new Error("oops")), "constructor", {
          value: 1,
          writable: true,
          configurable: false,
        }),
    ],
  ])("FSM-35 AC24: a rejected promise with %s from abstract is handled and not plain", async (_name, make) => {
    let result: ReturnType<typeof exploreMachine> | undefined;
    let made: unknown;
    const seen = await rejectionsOf(() => {
      result = exploreMachine(goMachine(), {
        start: [{ ctx: { n: 0 } }],
        abstract: () => {
          made = make();
          return made;
        },
      });
    });
    expect(seen).toEqual([]);
    expect(result?.issues).toContainEqual(
      expect.objectContaining({ kind: "CONTEXT_NOT_PLAIN", path: "abstract" }),
    );
    // The stand-in constructor is gone again, and an own one has its old value.
    const after = Object.getOwnPropertyDescriptor(made as object, "constructor");
    if (_name.startsWith("a prototype")) {
      expect(after).toBeUndefined();
      expect(Object.getPrototypeOf(made).constructor).toBe(null);
    } else expect(after?.value).toBe(_name === "an own constructor 0" ? 0 : 1);
  });
});

describe("FSM-35 R7: the stability check reads only own fields of a failure", () => {
  it.each([
    [
      "refused",
      "a guard that throws",
      (): boolean => {
        throw new Error("down");
      },
    ],
    ["rule", "a guard that returns false", (): boolean => false],
  ] as const)("FSM-35 AC10: an inherited %s does not change %s", (key, _what, guard) => {
    const machine = defineMachine({
      name: "m",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B", guard }] }, B: {} },
    });
    let getterRuns = 0;
    let result: ReturnType<typeof exploreMachine> | undefined;
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      get() {
        getterRuns++;
        return "none";
      },
    });
    try {
      result = exploreMachine(machine, { start: [{ ctx: {} }] });
    } finally {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
    expect(getterRuns).toBe(0);
    expect(result?.issues[0]?.kind).toBe(key === "refused" ? "FAULT" : "DEADLOCK");
  });
});

describe("FSM-35 R11: the machine name stays on the first line", () => {
  it("FSM-35 AC14: a machine name with a line break is escaped in the message prefix", () => {
    const machine = defineMachine({
      name: "bad\nname",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B", guard: () => false }] }, B: {} },
    });
    let message = "";
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: {} }] } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message.startsWith("[bad\\nname] DEADLOCK")).toBe(true);
  });
});

describe("FSM-35 R14: the README promises a trace only where the issue has one", () => {
  it("FSM-35 AC18: the README row of exploreMachine gives no trace to the two absence kinds", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const row = readme.split("\n").find((l) => l.startsWith("| `exploreMachine` |")) ?? "";
    expect(row).toContain(
      "Each deadlock, fault and broken invariant comes with a trace that `replay` reproduces.",
    );
    expect(row).not.toContain("rule never fired and state never reached, with a trace");
    // The two absence kinds carry no trace in the result.
    const machine = defineMachine({
      name: "m",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B", guard: () => false }] }, B: {} },
    });
    const absences = exploreMachine(machine, { start: [{ ctx: {} }] }).issues.filter(
      (i) => i.kind === "RULE_NEVER_FIRED" || i.kind === "STATE_NEVER_REACHED",
    );
    expect(absences).toHaveLength(2);
    for (const issue of absences) expect("trace" in issue).toBe(false);
  });
});

describe("FSM-35 R7: after a second run the search goes on with the first outcome", () => {
  it("FSM-35 AC10: an update that changes its last result and returns an equal fresh one is followed with n=1", () => {
    let previous: { n: number } | undefined;
    const machine = goMachine(() => {
      if (previous) previous.n = 2;
      previous = { n: 1 };
      return previous;
    });
    const result = exploreMachine(machine, {
      start: [{ ctx: { n: 0 } }],
      invariants: { "B holds n 2": ({ state, ctx }) => state === "A" || ctx.n === 2 },
    });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "INVARIANT", state: "B", ctx: { n: 1 } }),
    );
  });
});

describe("FSM-35 R6: a context that shares objects stops with a RangeError, not a hang", () => {
  it("FSM-35 AC9: a context of 31 objects shared 2^30 times throws a RangeError that names the limit", () => {
    let v: object = { n: 0 };
    for (let i = 0; i < 30; i++) v = { a: v, b: v };
    const machine = defineMachine({
      name: "go",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    });
    expect(() => exploreMachine(machine, { start: [{ ctx: v as never }] })).toThrow(
      /passed 10000000 steps/,
    );
  });
});

describe("FSM-35 R6: a long string shared many times stops at the character limit", () => {
  it("FSM-35 AC9: a 65,536-character string in 16 levels of shared pairs throws a RangeError", () => {
    let v: unknown = "Y".repeat(65_536);
    for (let i = 0; i < 16; i++) v = { a: v, b: v };
    const machine = defineMachine({
      name: "go",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    });
    expect(() => exploreMachine(machine, { start: [{ ctx: v as never }] })).toThrow(
      /passed 50000000 characters/,
    );
  });
});

describe("FSM-35 R11: a message too long for a string keeps the error and its exploration", () => {
  it("FSM-35 AC14: a trace of 300 entries with a 20,000-character event name gives a capped message", () => {
    const name = "X".repeat(20_000);
    const machine = defineMachine({
      name: "long",
      context: context<number>(),
      events: { [name]: null },
      initial: "A",
      transitions: {
        A: {
          [name]: [
            {
              to: "A",
              guard: ({ ctx }: { ctx: number }) => ctx < 300,
              update: ({ ctx }: { ctx: number }) => ctx + 1,
            },
          ],
        },
      },
    } as never);
    let thrown: unknown;
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: 0 }] } } as never);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MachineVerificationError);
    const err = thrown as MachineVerificationError & {
      exploration?: { issues: readonly unknown[] };
    };
    expect(err.exploration?.issues).toContainEqual(expect.objectContaining({ kind: "DEADLOCK" }));
    expect(err.message.length).toBeLessThanOrEqual(1_000_100);
    expect(err.message).toContain("more characters)");
    expect(err.message).toContain("(more lines: read error.exploration)");
    expect(err.message.startsWith("[long] ")).toBe(true);
    expect(err.message).toContain('DEADLOCK in "A" with 300');
  });
});

describe("FSM-35 R14: the CI example lets the error fail the run", () => {
  it("FSM-35 AC18: the verify block calls verifyMachine with no catch, and the call throws", async () => {
    const docs = readFileSync(join(ROOT, "docs", "testing.md"), "utf8");
    const at = docs.indexOf("export const verifyPayment");
    expect(at).toBeGreaterThan(0);
    const block = docs.slice(docs.lastIndexOf("```ts", at), docs.indexOf("```", at));
    expect(block).not.toContain("catch");
    expect(block).not.toContain("try {");
    // A line that runs the check, with no wrapper, as a CI file would have it.
    expect(block).toContain("\nverifyMachine(paymentMachine, { explore: domain });\n");
    const ex = await import("../../docs/examples/payment-explore.js");
    expect(() => ex.verifyPayment()).toThrow(MachineVerificationError);
  });
});

describe("FSM-35 R3: an object with a locked constructor that is no object is not followed", () => {
  /** A resolved promise, so no rejection escapes, with no prototype and a locked constructor 0. */
  const locked = () =>
    Object.defineProperty(Object.setPrototypeOf(Promise.resolve(1), null), "constructor", {
      value: 0,
      enumerable: true,
    });

  it("FSM-35 AC11: an update that returns such a promise gives CONTEXT_NOT_PLAIN at ctx", () => {
    const machine = defineMachine({
      name: "u",
      context: context<unknown>(),
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B", update: () => locked() }] }, B: {} },
    });
    const result = exploreMachine(machine, { start: [{ ctx: {} }] });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "CONTEXT_NOT_PLAIN", path: "ctx" }),
    );
    expect(result.coverage).toBe("bounded");
  });

  it("FSM-35 AC34: abstract that returns such a promise gives CONTEXT_NOT_PLAIN at abstract", () => {
    const result = exploreMachine(goMachine(), {
      start: [{ ctx: { n: 0 } }],
      abstract: () => locked(),
    });
    expect(result.issues).toContainEqual(
      expect.objectContaining({ kind: "CONTEXT_NOT_PLAIN", path: "abstract" }),
    );
    expect(result.coverage).toBe("bounded");
  });

  it("FSM-35 AC11: a plain object with a writable key named constructor is still plain data", () => {
    const result = exploreMachine(goMachine(), {
      start: [{ ctx: { n: 0, constructor: 0 } as never }],
    });
    expect(result.issues).toEqual([]);
    expect(result.coverage).toBe("complete");
  });
});

describe("FSM-35 R11: the error of verifyMachine with explore holds every violation and a capped message", () => {
  it("FSM-35 AC14: 1,080 violations that name a 1,000,000-character state give the error, not a RangeError", () => {
    const initial = "A".repeat(1_000_000);
    const states: Record<string, Record<string, never>> = {};
    for (let i = 0; i < 540; i++) states[`S${i}`] = {};
    const machine = defineMachine({
      name: "wide",
      context: context<null>(),
      events: { GO: null },
      initial,
      terminal: ["B"],
      transitions: { [initial]: { GO: [{ to: "B" }] }, B: {}, ...states },
    } as never);
    let err: unknown;
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: null }] } } as never);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MachineVerificationError);
    const v = err as MachineVerificationError;
    expect(v.violations.length).toBeGreaterThan(540);
    expect(v.exploration).toBeDefined();
    expect(v.message.length).toBeLessThanOrEqual(1_100_000);
  });
});

describe("FSM-35 R14: the message reads only an own trace of an issue", () => {
  it("FSM-35 AC14: a trace on Object.prototype does not reach a STATE_NEVER_REACHED line", () => {
    const machine = defineMachine({
      name: "t",
      context: context<null>(),
      events: { GO: null },
      initial: "A",
      terminal: ["B", "C"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {}, C: {} },
    });
    Object.defineProperty(Object.prototype, "trace", { value: null, configurable: true });
    let err: unknown;
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: null }] } });
    } catch (e) {
      err = e;
    } finally {
      delete (Object.prototype as { trace?: unknown }).trace;
    }
    expect(err).toBeInstanceOf(MachineVerificationError);
    expect((err as Error).message).toContain("STATE_NEVER_REACHED");
  });
});

describe("FSM-35 R7: the copy that the explorer follows keeps the frozen state of the value", () => {
  it("FSM-35 AC10: a guard that refuses a frozen context gives the DEADLOCK that replay shows", () => {
    const machine = defineMachine({
      name: "frozen",
      context: context<{ n: number }>(),
      events: { GO: null },
      initial: "A",
      terminal: ["C"],
      transitions: {
        A: { GO: [{ to: "B", update: () => Object.freeze({ n: 1 }) }] },
        B: { GO: [{ to: "C", guard: ({ ctx }) => !Object.isFrozen(ctx) }] },
        C: {},
      },
    });
    const result = exploreMachine(machine, { start: [{ ctx: { n: 0 } }] });
    expect(result.issues).toContainEqual(expect.objectContaining({ kind: "DEADLOCK", state: "B" }));
  });
});

describe("FSM-35 R6: the encoder charges a key before it builds its escaped text", () => {
  it("FSM-35 AC9: 2,000 levels with a 65,536-character sibling key escape fewer keys than levels", () => {
    const key = "z".repeat(65_536);
    let v: unknown = 0;
    for (let i = 0; i < 2000; i++) v = { a: v, [key]: 0 };
    const stringify = JSON.stringify;
    let long = 0;
    JSON.stringify = ((x: unknown, ...rest: never[]) => {
      if (x === key) long++;
      return stringify(x, ...rest);
    }) as typeof JSON.stringify;
    try {
      expect(() => exploreMachine(goMachine(), { start: [{ ctx: v as never }] })).toThrow(
        /passed 50000000 characters/,
      );
    } finally {
      JSON.stringify = stringify;
    }
    expect(long).toBeGreaterThan(0);
    expect(long).toBeLessThan(1000);
  });
});

describe("FSM-35 R3: the explorer marks a native promise handled with no forwarded value", () => {
  it("FSM-35 AC24: a resolved promise whose value has a throwing then getter gives no unhandled rejection", async () => {
    const seen = await rejectionsOf(() => {
      const x = {};
      const p = Promise.resolve(x);
      // biome-ignore lint/suspicious/noThenProperty: the value needs a then getter that throws
      Object.defineProperty(x, "then", {
        get() {
          throw new Error("read then");
        },
      });
      exploreMachine(goMachine(), { start: [{ ctx: { n: 0 } }], abstract: () => p as never });
    });
    expect(seen).toEqual([]);
  });

  it("FSM-35 AC24: a rejected promise whose constructor null is 17 prototypes up is handled", async () => {
    const seen = await rejectionsOf(() => {
      let proto: object = { constructor: null };
      for (let i = 0; i < 16; i++) proto = Object.create(proto);
      const p = Object.preventExtensions(
        Object.setPrototypeOf(Promise.reject(new Error("deep")), proto),
      );
      exploreMachine(goMachine(), { start: [{ ctx: { n: 0 } }], abstract: () => p as never });
    });
    expect(seen).toEqual([]);
  });
});

describe("FSM-35 R11: a deadlock with many long refused rules keeps the error", () => {
  it("FSM-35 AC14: 540 refused rules of 1,000,000 characters each give the error, not a RangeError", () => {
    // Each event name differs at its start: names of one length share one hash, and a match would
    // run to the end of each name.
    const long = "E".repeat(1_000_000);
    const names = Array.from({ length: 540 }, (_, i) => `e${i}${long}`);
    const events = Object.fromEntries(names.map((n) => [n, null]));
    const fromA = Object.fromEntries(names.map((n) => [n, [{ to: "B", guard: () => false }]]));
    const machine = defineMachine({
      name: "refused",
      context: context<null>(),
      events,
      initial: "A",
      terminal: ["B"],
      transitions: { A: fromA, B: {} },
    } as never);
    let err: unknown;
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: null }] } } as never);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MachineVerificationError);
    const v = err as MachineVerificationError;
    expect(v.exploration?.issues).toContainEqual(expect.objectContaining({ kind: "DEADLOCK" }));
    expect(v.message).toContain("DEADLOCK in");
    expect(v.message.length).toBeLessThanOrEqual(1_100_000);
  });
});

describe("FSM-35 R3: the stand-in constructor can go on a prototype between the promise and the holder", () => {
  it("FSM-35 AC24: a frozen inherited constructor null under an open prototype is handled", async () => {
    const seen = await rejectionsOf(() => {
      const mid = Object.create(Object.freeze({ constructor: null }));
      const p = Object.preventExtensions(
        Object.setPrototypeOf(Promise.reject(new Error("inherited")), mid),
      );
      exploreMachine(goMachine(), { start: [{ ctx: { n: 0 } }], abstract: () => p as never });
    });
    expect(seen).toEqual([]);
  });
});

describe("FSM-35 R11: a machine name of the longest string length keeps the error", () => {
  it("FSM-35 AC14: verifyMachine with explore throws MachineVerificationError with its exploration", () => {
    const name = "x".repeat(MAX_STRING_LENGTH);
    const machine = defineMachine({
      name,
      context: context<null>(),
      events: { go: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { go: [{ to: "B", guard: () => false }] }, B: {} },
    });
    let err: unknown;
    try {
      verifyMachine(machine, { explore: { start: [{ ctx: null }] } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MachineVerificationError);
    const v = err as MachineVerificationError;
    expect(v.machineName).toBe(name);
    expect(v.exploration?.issues).toContainEqual(expect.objectContaining({ kind: "DEADLOCK" }));
    expect(v.message.length).toBeLessThanOrEqual(1_100_000);
  });
});

describe("FSM-35 R3: a locked constructor object takes a stand-in species", () => {
  it("FSM-35 AC24: a rejected promise whose locked constructor has a species of 0 is handled", async () => {
    const species = { [Symbol.species]: 0 };
    const seen = await rejectionsOf(() => {
      const p = Object.defineProperty(Promise.reject(new Error("species")), "constructor", {
        value: species,
      });
      const result = exploreMachine(goMachine(), {
        start: [{ ctx: { n: 0 } }],
        abstract: () => p as never,
      });
      expect(result.issues).toContainEqual(
        expect.objectContaining({ kind: "CONTEXT_NOT_PLAIN", path: "abstract" }),
      );
    });
    expect(seen).toEqual([]);
    expect(species[Symbol.species]).toBe(0);
  });
});

describe("FSM-35 R11: a state name of the longest string length keeps the error", () => {
  it("FSM-35 AC14: an invariant that fails on such a start state gives MachineVerificationError", () => {
    const state = "x".repeat(MAX_STRING_LENGTH);
    const machine = defineMachine({
      name: "long-state",
      context: context<null>(),
      events: { go: null },
      initial: "A",
      terminal: [state],
      transitions: { A: { go: [{ to: state }] }, [state]: {} },
    } as never);
    let err: unknown;
    try {
      verifyMachine(machine, {
        explore: {
          start: [{ state, ctx: null }],
          allow: { unreachedStates: ["A"] },
          invariants: { bad: () => false },
        },
      } as never);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MachineVerificationError);
    const v = err as MachineVerificationError;
    expect(v.exploration?.issues).toContainEqual(expect.objectContaining({ kind: "INVARIANT" }));
    expect(v.message.length).toBeLessThanOrEqual(1_100_000);
  });

  it("FSM-35 AC11: a key of 2,000,000 characters that is not plain data gives a short path", () => {
    const key = "k".repeat(2_000_000);
    const result = exploreMachine(goMachine(), { start: [{ ctx: { [key]: undefined } as never }] });
    const issue = result.issues.find((i) => i.kind === "CONTEXT_NOT_PLAIN") as { path: string };
    expect(issue.path.length).toBeLessThan(2000);
    expect(issue.path).toContain("(1999000 more characters)");
  });
});

describe("FSM-35 R7: the copy that the explorer follows shares objects as the value does", () => {
  it("FSM-35 AC10: 16 levels of one shared pair give a copy of 17 objects, not 65,536", () => {
    let v: unknown = 0;
    for (let i = 0; i < 16; i++) v = [v, v];
    const seen: unknown[] = [];
    const machine = defineMachine({
      name: "shared",
      context: context<unknown>(),
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B", update: () => ({ v }) }] }, B: {} },
    });
    exploreMachine(machine, {
      start: [{ ctx: {} }],
      invariants: {
        record: ({ state, ctx }) => {
          if (state === "B") seen.push(ctx);
          return true;
        },
      },
    });
    expect(seen).toHaveLength(1);
    const objects = new Set<object>();
    const stack: unknown[] = [seen[0]];
    while (stack.length > 0) {
      const x = stack.pop();
      if (typeof x !== "object" || x === null || objects.has(x)) continue;
      objects.add(x);
      stack.push(...Object.values(x));
    }
    expect(objects.size).toBe(17);
  });
});
