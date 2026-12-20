import { describe, expect, it } from "vitest";
import { defineMachine } from "../../src/index.js";

/** FSM-10 R1: a guard that returns a promise is a fault, and its rejection is always handled. */
describe("FSM-10 R1: a guard promise", () => {
  it("FSM-10 AC1: a rejected guard promise with its own constructor getter gives GUARD_FAULT and no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let getterCalls = 0;
      const rejected = Promise.reject(new Error("guard"));
      Object.defineProperty(rejected, "constructor", {
        configurable: true,
        get: () => {
          getterCalls += 1;
          return Promise;
        },
      });
      const machine = defineMachine({
        name: "probe",
        events: { GO: null },
        initial: "A",
        transitions: {
          A: { GO: [{ to: "B", guard: () => rejected as unknown as boolean }] },
          B: {},
        },
      });
      expect(machine.transition("A", "GO", {})).toMatchObject({
        ok: false,
        reason: "GUARD_FAULT",
      });
      // Marking the promise handled reads its constructor one time: R1 puts the handler first.
      expect(getterCalls).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("FSM-10 R1: the limit of marking a promise handled", () => {
  it("FSM-10 AC1: no built-in attaches a handler to a promise whose own constructor getter throws", async () => {
    const tries: string[] = [];
    const makeHostile = () => {
      const p = Promise.reject(new Error("guard"));
      Object.defineProperty(p, "constructor", {
        configurable: true,
        get: () => {
          throw new Error("oops");
        },
      });
      return p;
    };
    for (const [name, attach] of [
      [
        "Promise.prototype.then",
        (p: Promise<unknown>) =>
          Promise.prototype.then.call(
            p,
            () => {},
            () => {},
          ),
      ],
      [
        "Promise.prototype.catch",
        (p: Promise<unknown>) => Promise.prototype.catch.call(p, () => {}),
      ],
      ["Promise.resolve", (p: Promise<unknown>) => Promise.resolve(p)],
    ] as const) {
      const p = makeHostile();
      try {
        attach(p);
        tries.push(`${name}: attached`);
      } catch {
        tries.push(`${name}: threw before attaching`);
      }
      // Clean up: the test, not the library, drops the getter and handles the promise.
      Object.defineProperty(p, "constructor", { value: Promise });
      p.catch(() => {});
    }
    expect(tries).toEqual([
      "Promise.prototype.then: threw before attaching",
      "Promise.prototype.catch: threw before attaching",
      "Promise.resolve: threw before attaching",
    ]);
  });

  it("FSM-10 AC1: no built-in attaches a handler to a promise subclass whose species getter throws", () => {
    let hostile = true;
    class Hostile<T> extends Promise<T> {
      static override get [Symbol.species](): PromiseConstructor {
        if (hostile) throw new Error("oops");
        return Promise;
      }
    }
    const p = Hostile.reject(new Error("guard"));
    const tries = [
      () => Promise.prototype.then.call(p, undefined, () => {}),
      () => Promise.prototype.catch.call(p, () => {}),
      () => Promise.prototype.finally.call(p, () => {}),
    ].map((attach) => {
      try {
        attach();
        return "attached";
      } catch {
        return "threw before attaching";
      }
    });
    expect(tries).toEqual(Array(3).fill("threw before attaching"));
    // Clean up: the test, not the library, lets the lookup pass and handles the promise.
    hostile = false;
    p.catch(() => {});
  });
});
