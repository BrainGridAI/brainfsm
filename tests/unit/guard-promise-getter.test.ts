import { describe, expect, it } from "vitest";
import { defineMachine } from "../../src/index.js";

/** FSM-10 R1: a guard that returns a promise is a fault, and the library runs no getter of it. */
describe("FSM-10 R1: a guard promise", () => {
  it("FSM-10 AC1: a guard promise with its own constructor getter gives GUARD_FAULT and never runs the getter", () => {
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
      transitions: { A: { GO: [{ to: "B", guard: () => rejected as unknown as boolean }] }, B: {} },
    });
    expect(machine.transition("A", "GO", {})).toMatchObject({ ok: false, reason: "GUARD_FAULT" });
    expect(getterCalls).toBe(0);
    // The getter is the host's own: the library leaves it alone, so the host handles the promise.
    Object.defineProperty(rejected, "constructor", { value: Promise });
    rejected.catch(() => {});
  });
});
