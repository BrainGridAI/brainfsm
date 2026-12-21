import { describe, expect, it } from "vitest";
import { order, orderLine } from "../../docs/examples/order-cancel-all.js";
import { type Subject, subject, transitionAll } from "../../src/flow/index.js";
import { context, defineMachine } from "../../src/index.js";

/** The line machine with a guard on CANCEL that counts its runs, and throws when told to. */
const countedLine = (counter: { runs: number }, throwFor?: string) =>
  defineMachine({
    name: "orderLine",
    context: context<{ id: string }>(),
    events: { CANCEL: null },
    initial: "PICKING",
    terminal: ["SHIPPED", "CANCELLED"],
    transitions: {
      PICKING: {
        CANCEL: [
          {
            to: "CANCELLED",
            guard: ({ ctx }) => {
              counter.runs += 1;
              if (ctx.id === throwFor) throw new Error("line locked");
              return true;
            },
          },
        ],
      },
      SHIPPED: {},
      CANCELLED: {},
    },
  });

describe("FSM-27 R5: one event is checked against an order and its lines", () => {
  it('FSM-27 AC9.1: both lines "PICKING" give three successes in the order o-1, l-1, l-2', () => {
    const counter = { runs: 0 };
    const line = countedLine(counter);
    const result = transitionAll(
      [
        subject(order, "OPEN", {}, "o-1"),
        subject(line, "PICKING", { id: "l-1" }, "l-1"),
        subject(line, "PICKING", { id: "l-2" }, "l-2"),
      ],
      "CANCEL",
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.results.map((r) => [r.from, r.to])).toEqual([
      ["OPEN", "CANCELLED"],
      ["PICKING", "CANCELLED"],
      ["PICKING", "CANCELLED"],
    ]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.ok && Object.isFrozen(result.results)).toBe(true);
    expect(counter.runs).toBe(2);
  });

  it('FSM-27 AC9.2: "PICKING" and "SHIPPED" stop at 2 with key "l-2" and NO_TRANSITION', () => {
    const result = transitionAll(
      [
        subject(order, "OPEN", {}, "o-1"),
        subject(orderLine, "PICKING", {}, "l-1"),
        subject(orderLine, "SHIPPED", {}, "l-2"),
      ],
      "CANCEL",
    );
    expect(result).toEqual({
      ok: false,
      at: 2,
      key: "l-2",
      failure: { ok: false, from: "SHIPPED", event: "CANCEL", reason: "NO_TRANSITION" },
    });
  });

  it("FSM-27 AC9.3: a guard of l-1 that throws stops at 1 with GUARD_FAULT, and l-2 never runs", () => {
    const counter = { runs: 0 };
    const line = countedLine(counter, "l-1");
    const result = transitionAll(
      [
        subject(order, "OPEN", {}, "o-1"),
        subject(line, "PICKING", { id: "l-1" }, "l-1"),
        subject(line, "PICKING", { id: "l-2" }, "l-2"),
      ],
      "CANCEL",
    );
    expect(result).toMatchObject({
      ok: false,
      at: 1,
      key: "l-1",
      failure: { reason: "GUARD_FAULT" },
    });
    expect(counter.runs).toBe(1);
  });

  it("FSM-27 AC9.4: only the order gives one success", () => {
    const result = transitionAll([subject(order, "OPEN", {}, "o-1")], "CANCEL");
    expect(result).toMatchObject({ ok: true, results: [{ to: "CANCELLED" }] });
  });

  it("FSM-27 AC9.5: l-2 listed two times is a TypeError, and no guard ran", () => {
    const counter = { runs: 0 };
    const line = countedLine(counter);
    const l2 = subject(line, "PICKING", { id: "l-2" }, "l-2");
    expect(() =>
      transitionAll(
        [subject(order, "OPEN", {}, "o-1"), subject(line, "PICKING", { id: "l-1" }, "l-1"), l2, l2],
        "CANCEL",
      ),
    ).toThrowError(TypeError);
    expect(counter.runs).toBe(0);
  });

  it("FSM-27 AC9.6: { machine, state, ctx } not made by subject is a TypeError, and no guard ran", () => {
    const counter = { runs: 0 };
    const line = countedLine(counter);
    const forged = Object.freeze({
      machine: line,
      state: "PICKING",
      ctx: { id: "l-2" },
      key: "l-2",
    });
    expect(() =>
      transitionAll(
        [subject(line, "PICKING", { id: "l-1" }, "l-1"), forged as unknown as Subject],
        "CANCEL",
      ),
    ).toThrowError(TypeError);
    expect(counter.runs).toBe(0);
  });

  it("FSM-27 AC9.7: an empty list gives ok with results []", () => {
    expect(transitionAll([], "CANCEL")).toEqual({ ok: true, results: [] });
  });

  it("FSM-27 AC9.8: the key 7 given to subject is a TypeError", () => {
    expect(() => subject(orderLine, "PICKING", {}, 7 as unknown as string)).toThrowError(TypeError);
  });

  it("FSM-27 AC9: a machine not made by defineMachine, a list that is not an array, a hole or an accessor are TypeErrors", () => {
    expect(() => subject({ transition() {} } as never, "OPEN" as never, {} as never)).toThrowError(
      TypeError,
    );
    expect(() => transitionAll("o-1" as never, "CANCEL")).toThrowError(TypeError);
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
    expect(() => transitionAll([, subject(order, "OPEN", {})] as never, "CANCEL")).toThrowError(
      TypeError,
    );
    let reads = 0;
    const withGetter: unknown[] = [];
    Object.defineProperty(withGetter, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return subject(order, "OPEN", {});
      },
    });
    expect(() => transitionAll(withGetter as never, "CANCEL")).toThrowError(TypeError);
    expect(reads).toBe(0);
  });

  it("FSM-27 AC9: subjects with no key may repeat, and a subject is frozen", () => {
    const a = subject(order, "OPEN", {});
    const b = subject(order, "OPEN", {});
    expect(Object.isFrozen(a)).toBe(true);
    expect("key" in a).toBe(false);
    expect(transitionAll([a, b], "CANCEL")).toMatchObject({ ok: true });
    const result = transitionAll([a, subject(orderLine, "SHIPPED", {})], "CANCEL");
    expect(result).toMatchObject({ ok: false, at: 1, key: undefined });
  });

  it("FSM-27 AC9: an event one machine does not declare refuses with UNKNOWN_EVENT", () => {
    const document = defineMachine({
      name: "document",
      events: { SIGN: null },
      initial: "DRAFT",
      transitions: { DRAFT: { SIGN: [{ to: "DRAFT" }] } },
    });
    const result = transitionAll(
      [subject(order, "OPEN", {}, "o-1"), subject(document, "DRAFT", {}, "d-1")],
      "CANCEL",
    );
    expect(result).toMatchObject({
      ok: false,
      at: 1,
      key: "d-1",
      failure: { reason: "UNKNOWN_EVENT" },
    });
  });
});

describe("FSM-27 RR1 fixes: a subject key is read as an own property only", () => {
  it("FSM-27 AC9: two subjects with no key pass while Object.prototype.key is set (FND19)", () => {
    Object.defineProperty(Object.prototype, "key", { configurable: true, value: "inherited" });
    try {
      const a = subject(order, "OPEN", {});
      const b = subject(orderLine, "SHIPPED", {});
      const result = transitionAll([a, subject(order, "OPEN", {}), b], "CANCEL");
      expect(result).toMatchObject({ ok: false, at: 2, failure: { reason: "NO_TRANSITION" } });
      expect(result.ok === false && result.key).toBeUndefined();
    } finally {
      delete (Object.prototype as { key?: unknown }).key;
    }
  });
});

describe("FSM-27 RR2 fixes: transitionAll reads the list length as an own number", () => {
  it("FSM-27 AC9.6: a proxy whose length is an object with a valueOf getter runs no caller code (FND33 sibling)", () => {
    let calls = 0;
    const lying = {
      get valueOf() {
        calls += 1;
        return () => 0;
      },
    };
    const made = subject(order, "OPEN", {}, "o-1");
    const list = new Proxy([made], {
      get: (target, key, receiver) =>
        key === "length" ? lying : Reflect.get(target, key, receiver),
    });
    const result = transitionAll(list, "CANCEL");
    expect(calls).toBe(0);
    expect(result.ok).toBe(true);
  });
});

describe("FSM-27 RR3 fixes: transitionAll refuses a negative length", () => {
  it("FSM-27 AC9.6: a proxy whose own length is -1 is a TypeError, not an empty success (FND49)", () => {
    const list = new Proxy([subject(order, "CANCELLED", {}, "o-1")], {
      getOwnPropertyDescriptor: (target, key) => {
        const d = Reflect.getOwnPropertyDescriptor(target, key);
        return key === "length" && d ? { ...d, value: -1 } : d;
      },
    });
    expect(() => transitionAll(list, "CANCEL")).toThrowError(TypeError);
  });
});
