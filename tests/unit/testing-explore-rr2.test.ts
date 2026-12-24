/**
 * FSM-35: reproductions of the second set of explorer defects, one per mechanism.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { context, defineMachine, InvalidMachineDefinitionError } from "../../src/index.js";
import { exploreMachine, verifyMachine } from "../../src/testing/index.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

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
