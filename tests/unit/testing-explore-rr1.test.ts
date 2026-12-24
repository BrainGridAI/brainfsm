/**
 * FSM-35: reproductions of the first set of explorer defects, one per mechanism.
 */
import { describe, expect, it, vi } from "vitest";
import { paymentMachine } from "../../docs/examples/payment-retry.js";
import { context, defineMachine, payload } from "../../src/index.js";
import { exploreMachine, verifyMachine } from "../../src/testing/index.js";

const fresh = { attempts: 0, amount: 0 };
const domain = {
  start: [{ ctx: fresh }],
  payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }] },
};

describe("FSM-35 R3: a deep context is plain data, not a crash", () => {
  it("FSM-35 AC5: a context nested 10000 arrays deep is keyed with no stack overflow", () => {
    const deep = Array.from({ length: 10_000 }).reduce<unknown>((a) => [a], 0);
    const keeper = defineMachine({
      name: "keeper",
      context: context<{ v: unknown }>(),
      events: { DONE: null },
      initial: "OPEN",
      terminal: ["CLOSED"],
      transitions: { OPEN: { DONE: [{ to: "CLOSED" }] }, CLOSED: {} },
    });
    const r = exploreMachine(keeper, { start: [{ ctx: { v: deep } }] });
    expect(r).toMatchObject({ coverage: "complete", configurations: 2, issues: [] });
  });
});

describe("FSM-35 R2: a configuration where an input faulted gets no CANNOT_FINISH", () => {
  it("FSM-35 AC2: a LOOP that succeeds beside an END that faults gives the FAULT only", () => {
    const loop = defineMachine({
      name: "loop",
      events: { LOOP: null, END: null },
      initial: "A",
      terminal: ["B"],
      transitions: {
        A: {
          LOOP: [{ to: "A" }],
          END: [
            {
              to: "B",
              guard: () => {
                throw new Error("sensor");
              },
            },
          ],
        },
        B: {},
      },
    });
    const r = exploreMachine(loop, { start: [{ ctx: {} }], allow: { unreachedStates: ["B"] } });
    expect(r.issues.map((i) => i.kind)).toEqual(["FAULT"]);
  });
});

describe("FSM-35 R7: a guard that changes the context blames its own rule only", () => {
  it("FSM-35 AC10: MOVE changes ctx.x, and OTHER on the same configuration is not UNSTABLE", () => {
    const two = defineMachine({
      name: "two",
      context: context<{ x: number }>(),
      events: { MOVE: null, OTHER: null },
      initial: "A",
      terminal: ["B"],
      transitions: {
        A: {
          MOVE: [
            {
              to: "B",
              guard: ({ ctx }) => {
                (ctx as { x: number }).x++;
                return true;
              },
            },
          ],
          OTHER: [{ to: "B" }],
        },
        B: {},
      },
    });
    const r = exploreMachine(two, { start: [{ ctx: { x: 0 } }] });
    const unstable = r.issues.filter((i) => i.kind === "UNSTABLE");
    expect(unstable).toEqual([expect.objectContaining({ rule: "A:MOVE:0" })]);
  });
});

describe("FSM-35 R8: lists, undefined options and error text", () => {
  it("FSM-35 AC11: a start list with a null prototype throws a TypeError before any guard", () => {
    const start = Object.setPrototypeOf([{ ctx: fresh }], null);
    expect(() => exploreMachine(paymentMachine, { ...domain, start })).toThrow(
      "start must be an array",
    );
  });

  it("FSM-35 AC11: a sample list that is an Array subclass throws a TypeError", () => {
    class Samples extends Array<{ amount: number }> {}
    const list = Samples.from([{ amount: 1 }]);
    expect(() =>
      exploreMachine(paymentMachine, { ...domain, payloads: { AUTHORIZE: list } }),
    ).toThrow("payloads.AUTHORIZE must be an array");
  });

  it("FSM-35 AC21: a start whose own state is undefined starts in the initial state", () => {
    const r = exploreMachine(paymentMachine, {
      ...domain,
      start: [{ state: undefined, ctx: fresh }],
    });
    expect(r).toMatchObject({ coverage: "complete", configurations: 18 });
  });

  it("FSM-35 AC11: a state with a throwing toString gives the TypeError, and toString never runs", () => {
    let ran = 0;
    const state = {
      toString() {
        ran++;
        throw new Error("coercion");
      },
    };
    expect(() =>
      exploreMachine(paymentMachine, { ...domain, start: [{ state, ctx: fresh }] } as never),
    ).toThrow("start[0].state a value of type object is not a state of the machine");
    expect(() =>
      exploreMachine(paymentMachine, { ...domain, allow: { deadlocks: [state] } } as never),
    ).toThrow("allow.deadlocks names a value of type object");
    expect(ran).toBe(0);
  });
});

describe("FSM-35 R11: verifyMachine reads explore as an own data property", () => {
  it("FSM-35 AC14: an inherited value on Object.prototype does not hide an explore getter", () => {
    let ran = 0;
    const options = Object.defineProperty({}, "explore", {
      enumerable: true,
      get: () => {
        ran++;
        return domain;
      },
    });
    // Only the call runs with the polluted prototype: the test runner's own code needs a clean one.
    let thrown: unknown;
    Object.defineProperty(Object.prototype, "value", { value: 1, configurable: true });
    try {
      verifyMachine(paymentMachine, options as never);
    } catch (error) {
      thrown = error;
    } finally {
      delete (Object.prototype as { value?: unknown }).value;
    }
    expect((thrown as Error).message).toBe(
      "verifyMachine: explore must be a data property, not a getter",
    );
    expect(ran).toBe(0);
  });

  it("FSM-35 AC14: a graph message prints a line break of a name as \\n, on one line", () => {
    const events = { GO: null, "unused\nevent": null };
    const m = defineMachine({
      name: "names",
      events,
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    } as never);
    let message = "";
    try {
      verifyMachine(m, { explore: { start: [{ ctx: {} }] } } as never);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("unused\\nevent");
    expect(message).not.toContain("unused\nevent");
  });

  it("FSM-35 AC11: reading the payloads walks the event list a fixed number of times", () => {
    // Each array method that can walk a list. A walk of the event list per payload key makes the
    // count grow with the number of events; a fixed number of linear passes keeps it the same.
    const METHODS = [
      "includes",
      "indexOf",
      "lastIndexOf",
      "find",
      "findIndex",
      "findLast",
      "findLastIndex",
      "some",
      "every",
      "filter",
      "forEach",
      "map",
      "reduce",
      "join",
      "slice",
      "reduceRight",
      "flatMap",
      "flat",
      "at",
      "entries",
      "keys",
      "values",
    ] as const;
    const walksOf = (count: number): number => {
      const names = Array.from({ length: count }, (_, i) => `E${i}`);
      const many = defineMachine({
        name: "many",
        events: Object.fromEntries(names.map((n) => [n, payload<{ n: number }>()])),
        initial: "A",
        terminal: ["B"],
        transitions: { A: Object.fromEntries(names.map((n) => [n, [{ to: "B" }]])), B: {} },
      } as never);
      const payloads = Object.fromEntries(names.map((n) => [n, [{ n: 1 }]]));
      const spies = METHODS.map((m) => vi.spyOn(Array.prototype, m as "includes"));
      try {
        exploreMachine(many as never, { start: [{ ctx: {} }], payloads } as never);
        return spies
          .flatMap((s) => s.mock.contexts)
          .filter((c) => Array.isArray(c) && c.length >= count).length;
      } finally {
        for (const s of spies) s.mockRestore();
      }
    };
    const small = walksOf(60);
    expect(walksOf(120)).toBe(small);
    expect(small).toBeLessThan(10);
  });
});
