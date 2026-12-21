import { afterEach, describe, expect, it } from "vitest";
import { paymentMachine } from "../../docs/examples/payment-retry.js";
import { deadlines, replay, subject, transitionAll } from "../../src/flow/index.js";
import { defineMachine, InvalidMachineDefinitionError, safeCorrelate } from "../../src/index.js";
import { createRunner, InvalidRunnerConfigError } from "../../src/runner/index.js";

/**
 * A property descriptor is an ordinary object, so `"value" in d` and `d.value` also see an
 * `Object.prototype.value`. Each reader must take `value` from the descriptor itself, so an own
 * accessor stays an accessor whatever another script puts on `Object.prototype`.
 */
const proto = Object.prototype as unknown as Record<string, unknown>;
const setInheritedValue = (v: unknown) => {
  Object.defineProperty(proto, "value", { value: v, configurable: true, writable: true });
};
afterEach(() => {
  delete proto.value;
});

const start = { state: "PENDING" as const, ctx: { attempts: 0, amount: 0 } };

describe("FSM-27 RR2 fixes: an inherited Object.prototype.value never stands in for an accessor", () => {
  it("FSM-27 AC17.1: a branch with an own getter for to is refused while Object.prototype.value is a state (FND29)", () => {
    let reads = 0;
    const branch = Object.defineProperty({}, "to", {
      enumerable: true,
      get: () => {
        reads += 1;
        return "B";
      },
    });
    setInheritedValue("B");
    expect(() =>
      defineMachine({
        name: "document",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [branch as { to: "B" }] }, B: {} },
      }),
    ).toThrowError(InvalidMachineDefinitionError);
    expect(reads).toBe(0);
  });

  it("FSM-27 AC17.1: an effect entry with an own getter for type is refused while Object.prototype.value is a string (FND29)", () => {
    const entry = Object.defineProperty({}, "type", { enumerable: true, get: () => "NOTIFY" });
    setInheritedValue("NOTIFY");
    expect(() =>
      defineMachine({
        name: "document",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", effects: [entry as { type: "NOTIFY" }] }] }, B: {} },
      }),
    ).toThrowError(InvalidMachineDefinitionError);
  });

  it("FSM-27 AC7.5: an entry with an own getter for event is INVALID_ENTRY while Object.prototype.value is an event (FND30)", () => {
    const entry = Object.defineProperty({}, "event", { enumerable: true, get: () => "DECLINE" });
    setInheritedValue("DECLINE");
    const result = replay(paymentMachine, start, [entry as never]);
    expect(result).toMatchObject({ ok: false, at: 0, failure: { reason: "INVALID_ENTRY" } });
  });

  it("FSM-27 AC9.6: an accessor at index 0 is a TypeError while Object.prototype.value is a subject (FND31)", () => {
    const made = subject(paymentMachine, "PENDING", start.ctx, "p-1");
    const list = Object.defineProperty([made], 0, { get: () => made });
    setInheritedValue(made);
    expect(() => transitionAll(list, "DECLINE")).toThrowError(TypeError);
  });

  it("FSM-27 AC12.6: an entry with an enumerable getter for after is refused while Object.prototype.value is 1 (FND32)", () => {
    const entry = Object.defineProperty({ send: "TIMEOUT" }, "after", {
      enumerable: true,
      get: () => 1,
    });
    setInheritedValue(1);
    expect(() => deadlines(paymentMachine, { PENDING: entry as never })).toThrowError(
      InvalidMachineDefinitionError,
    );
  });

  it("FSM-27 AC17.1: safeCorrelate drops an own getter while Object.prototype.value is a string (FND29 sibling)", () => {
    const c = Object.defineProperty({ kept: "yes" }, "leak", { enumerable: true, get: () => "x" });
    setInheritedValue("inherited");
    expect(safeCorrelate(() => c, {})).toEqual({ kept: "yes" });
  });

  it("FSM-27 AC17.1: the runner refuses an own getter handler while Object.prototype.value is a function (FND29 sibling)", () => {
    let ran = 0;
    const effects = Object.defineProperty({}, "notify", { enumerable: true, get: () => () => {} });
    const machine = defineMachine({
      name: "document",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B", effects: ["notify"] }] }, B: {} },
    });
    setInheritedValue(() => {
      ran += 1;
    });
    expect(() =>
      createRunner(machine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: {}, token: 0, row: null }),
          compareAndSet: async () => ({ applied: true as const, row: null }),
        },
        effects: effects as never,
      }),
    ).toThrowError(InvalidRunnerConfigError);
    expect(ran).toBe(0);
  });
});
