import { describe, expect, it } from "vitest";
import { paymentMachine } from "../../docs/examples/payment-retry.js";
import { type ReplayEntry, replay } from "../../src/flow/index.js";
import { context, defineMachine } from "../../src/index.js";

type Entry = ReplayEntry<typeof paymentMachine>;
const start = { state: "PENDING" as const, ctx: { attempts: 0, amount: 0 } };

/** Replays a list that the types would refuse, as data from a store can be. */
const replayRaw = (entries: unknown, from: unknown = start) =>
  replay(paymentMachine, from as typeof start, entries as Entry[]);

describe("FSM-27 R4: a replay folds the stored events", () => {
  it("FSM-27 AC6.1: [] gives ok, the start state and context, and no steps", () => {
    expect(replay(paymentMachine, start, [])).toEqual({
      ok: true,
      state: "PENDING",
      ctx: { attempts: 0, amount: 0 },
      steps: [],
    });
  });

  it("FSM-27 AC6.2: DECLINE, DECLINE, AUTHORIZE and CAPTURE reach CAPTURED with each rule", () => {
    const result = replay(paymentMachine, start, [
      { event: "DECLINE" },
      { event: "DECLINE" },
      { event: "AUTHORIZE", payload: { amount: 4200 } },
      { event: "CAPTURE" },
    ]);
    expect(result).toMatchObject({
      ok: true,
      state: "CAPTURED",
      ctx: { attempts: 2, amount: 4200 },
    });
    expect(result.steps.map((s) => s.rule)).toEqual([
      "PENDING:DECLINE:retry",
      "PENDING:DECLINE:retry",
      "PENDING:AUTHORIZE:authorize",
      "AUTHORIZED:CAPTURE:0",
    ]);
    expect(result.steps[2]).toEqual({
      event: "AUTHORIZE",
      from: "PENDING",
      to: "AUTHORIZED",
      rule: "PENDING:AUTHORIZE:authorize",
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.steps)).toBe(true);
    expect(result.steps.every((s) => Object.isFrozen(s))).toBe(true);
    expect(start.ctx).toEqual({ attempts: 0, amount: 0 });
  });

  it("FSM-27 AC6.3: DECLINE, CAPTURE stops at 1 with NO_TRANSITION and the last good state", () => {
    const result = replay(paymentMachine, start, [
      { event: "DECLINE" },
      { event: "CAPTURE" },
      { event: "AUTHORIZE", payload: { amount: 4200 } },
    ]);
    expect(result).toMatchObject({
      ok: false,
      at: 1,
      failure: { ok: false, reason: "NO_TRANSITION", from: "PENDING", event: "CAPTURE" },
      state: "PENDING",
      ctx: { attempts: 1, amount: 0 },
    });
    expect(result.steps).toHaveLength(1);
  });

  const atZero: Array<[string, unknown, string]> = [
    ["AUTHORIZE with no payload", [{ event: "AUTHORIZE" }], "MISSING_PAYLOAD"],
    ['{ event: "REFUND" }', [{ event: "REFUND" }], "UNKNOWN_EVENT"],
    ["the number 7 as an entry", [7], "INVALID_ENTRY"],
    ["null as an entry", [null], "INVALID_ENTRY"],
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test
    ["a hole at index 0", [, { event: "DECLINE" }], "INVALID_ENTRY"],
    ["{ event: 7 }", [{ event: 7 }], "INVALID_ENTRY"],
  ];
  atZero.forEach(([label, entries, reason], i) => {
    it(`FSM-27 AC6.${i + 4}: ${label} stops at 0 with ${reason}`, () => {
      const result = replayRaw(entries);
      expect(result).toMatchObject({ ok: false, at: 0, failure: { ok: false, reason }, steps: [] });
      if (reason === "INVALID_ENTRY") {
        expect(result.ok === false && result.failure).toEqual({
          ok: false,
          reason: "INVALID_ENTRY",
          event: undefined,
        });
      }
    });
  });

  it("FSM-27 AC6.10: a revoked proxy as an entry is INVALID_ENTRY", () => {
    const { proxy, revoke } = Proxy.revocable({ event: "DECLINE" }, {});
    revoke();
    expect(replayRaw([proxy])).toMatchObject({
      ok: false,
      at: 0,
      failure: { reason: "INVALID_ENTRY" },
    });
  });

  it("FSM-27 AC6.11: an entry whose event is a getter is INVALID_ENTRY, and the getter ran 0 times", () => {
    let reads = 0;
    const entry = {
      get event() {
        reads += 1;
        return "DECLINE";
      },
    };
    expect(replayRaw([entry])).toMatchObject({
      ok: false,
      at: 0,
      failure: { reason: "INVALID_ENTRY" },
    });
    expect(reads).toBe(0);
  });

  it("FSM-27 AC6.12: AUTHORIZE whose payload is a getter is INVALID_ENTRY, and the getter ran 0 times", () => {
    let reads = 0;
    const entry = {
      event: "AUTHORIZE",
      get payload() {
        reads += 1;
        return { amount: 1 };
      },
    };
    expect(replayRaw([entry])).toMatchObject({
      ok: false,
      at: 0,
      failure: { reason: "INVALID_ENTRY" },
    });
    expect(reads).toBe(0);
  });

  it('FSM-27 AC6.13: { event: "REFUND" } then a throwing getter at index 1 stops at 0, index 1 read 0 times', () => {
    let reads = 0;
    const entries: unknown[] = [{ event: "REFUND" }];
    Object.defineProperty(entries, 1, {
      enumerable: true,
      get() {
        reads += 1;
        throw new Error("index 1");
      },
    });
    expect(replayRaw(entries)).toMatchObject({
      ok: false,
      at: 0,
      failure: { reason: "UNKNOWN_EVENT" },
    });
    expect(reads).toBe(0);
  });

  it("FSM-27 AC6.14: DECLINE with an update that throws is UPDATE_FAULT at 0, state PENDING", () => {
    const broken = defineMachine({
      name: "payment",
      context: context<{ attempts: number; amount: number }>(),
      events: { DECLINE: null },
      initial: "PENDING",
      transitions: {
        PENDING: {
          DECLINE: [
            {
              id: "retry",
              to: "PENDING",
              update: () => {
                throw new Error("boom");
              },
            },
          ],
        },
      },
    });
    const result = replay(broken, start, [{ event: "DECLINE" }]);
    expect(result).toMatchObject({
      ok: false,
      at: 0,
      failure: { reason: "UPDATE_FAULT", rule: "PENDING:DECLINE:retry", branch: 0 },
      state: "PENDING",
      steps: [],
    });
  });

  it("FSM-27 AC6: an index that is a getter is INVALID_ENTRY, and the getter ran 0 times", () => {
    let reads = 0;
    const entries: unknown[] = [];
    Object.defineProperty(entries, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return { event: "DECLINE" };
      },
    });
    expect(replayRaw(entries)).toMatchObject({
      ok: false,
      at: 0,
      failure: { reason: "INVALID_ENTRY" },
    });
    expect(reads).toBe(0);
  });

  it("FSM-27 AC6: an inherited event or payload, or a class instance, is INVALID_ENTRY", () => {
    const inheritedEvent = Object.create({ event: "DECLINE" });
    class Stored {
      readonly event = "DECLINE";
    }
    expect(replayRaw([inheritedEvent])).toMatchObject({ failure: { reason: "INVALID_ENTRY" } });
    expect(replayRaw([new Stored()])).toMatchObject({ failure: { reason: "INVALID_ENTRY" } });
    Object.defineProperty(Object.prototype, "payload", {
      configurable: true,
      value: { amount: 1 },
    });
    try {
      expect(replayRaw([{ event: "AUTHORIZE" }])).toMatchObject({
        failure: { reason: "INVALID_ENTRY" },
      });
    } finally {
      delete (Object.prototype as { payload?: unknown }).payload;
    }
  });

  it("FSM-27 AC6: a null-prototype entry and a null next context are accepted", () => {
    const entry = Object.assign(Object.create(null), { event: "DECLINE" });
    const toNull = defineMachine({
      name: "payment",
      context: context<{ attempts: number } | null>(),
      events: { DECLINE: null },
      initial: "PENDING",
      transitions: { PENDING: { DECLINE: [{ to: "PENDING", update: () => null }] } },
    });
    expect(
      replay(toNull, { state: "PENDING", ctx: { attempts: 0 } }, [entry, entry]),
    ).toMatchObject({
      ok: true,
      ctx: null,
    });
  });

  it("FSM-27 AC6: replay runs no effect handler, no correlate and no logger", () => {
    let correlated = 0;
    const m = defineMachine({
      name: "document",
      events: { SIGN: null },
      initial: "DRAFT",
      terminal: ["SIGNED"],
      transitions: { DRAFT: { SIGN: [{ to: "SIGNED", effects: ["ARCHIVE"] }] }, SIGNED: {} },
      correlate: () => {
        correlated += 1;
        return {};
      },
    });
    expect(replay(m, { state: "DRAFT", ctx: {} }, [{ event: "SIGN" }])).toMatchObject({
      ok: true,
      state: "SIGNED",
    });
    expect(correlated).toBe(0);
  });
});

describe("FSM-27 R4: a replay refuses a bad start or a bad list", () => {
  it('FSM-27 AC7.1: a start state "ARCHIVED" gives UNKNOWN_STATE at 0, even for []', () => {
    expect(replayRaw([], { state: "ARCHIVED", ctx: {} })).toEqual({
      ok: false,
      at: 0,
      failure: { ok: false, reason: "UNKNOWN_STATE", event: undefined },
      state: "ARCHIVED",
      ctx: {},
      steps: [],
    });
  });

  it('FSM-27 AC7.2: the list "DECLINE" is a TypeError', () => {
    expect(() => replayRaw("DECLINE")).toThrowError(TypeError);
  });

  it("FSM-27 AC7.3: { transition() {} } as the machine is a TypeError", () => {
    expect(() =>
      replay({ transition() {} } as unknown as typeof paymentMachine, start, []),
    ).toThrowError(TypeError);
  });

  it("FSM-27 AC7.4: a start whose ctx is a getter is a TypeError, and the getter ran 0 times", () => {
    let reads = 0;
    const from = {
      state: "PENDING",
      get ctx() {
        reads += 1;
        return {};
      },
    };
    expect(() => replayRaw([], from)).toThrowError(TypeError);
    expect(reads).toBe(0);
  });

  it("FSM-27 AC7.5: 100,000 DECLINE entries on a looping machine give 100,000 steps", () => {
    const counter = defineMachine({
      name: "payment",
      context: context<{ attempts: number }>(),
      events: { DECLINE: null },
      initial: "PENDING",
      transitions: {
        PENDING: {
          DECLINE: [{ to: "PENDING", update: ({ ctx }) => ({ attempts: ctx.attempts + 1 }) }],
        },
      },
    });
    const entries = Array.from({ length: 100_000 }, () => ({ event: "DECLINE" as const }));
    const result = replay(counter, { state: "PENDING", ctx: { attempts: 0 } }, entries);
    expect(result.ok).toBe(true);
    expect(result.ctx).toEqual({ attempts: 100_000 });
    expect(result.steps).toHaveLength(100_000);
  });

  it("FSM-27 AC7: a list whose length throws, and a start that is not a plain object, are TypeErrors", () => {
    const list = new Proxy([], {
      getOwnPropertyDescriptor(target, key) {
        if (key === "length") throw new Error("length");
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(() => replayRaw(list)).toThrowError(TypeError);
    expect(() => replayRaw([], null)).toThrowError(TypeError);
    expect(() =>
      replayRaw(
        [],
        new (class {
          state = "PENDING";
          ctx = {};
        })(),
      ),
    ).toThrowError(TypeError);
    expect(() => replayRaw([], { state: "PENDING" })).toThrowError(TypeError);
  });
});

describe("FSM-27 RR1 fixes: replay reads only an own nextCtx", () => {
  it("FSM-27 AC6: an inherited nextCtx getter neither runs nor replaces the context (FND18)", () => {
    let reads = 0;
    Object.defineProperty(Object.prototype, "nextCtx", {
      configurable: true,
      get() {
        reads += 1;
        return null;
      },
    });
    try {
      const result = replay(paymentMachine, start, [{ event: "TIMEOUT" }]);
      expect(result).toMatchObject({ ok: true, state: "FAILED", ctx: { attempts: 0, amount: 0 } });
      expect(reads).toBe(0);
    } finally {
      delete (Object.prototype as { nextCtx?: unknown }).nextCtx;
    }
  });
});

describe("FSM-27 RR2 fixes: replay reads the list length as an own number", () => {
  it("FSM-27 AC7.6: a proxy whose length is an object with a valueOf getter runs no caller code (FND33)", () => {
    let calls = 0;
    const lying = {
      get valueOf() {
        calls += 1;
        return () => 0;
      },
    };
    const list = new Proxy([{ event: "DECLINE" }], {
      get: (target, key, receiver) =>
        key === "length" ? lying : Reflect.get(target, key, receiver),
    });
    const result = replayRaw(list);
    expect(calls).toBe(0);
    expect(result).toMatchObject({ ok: true });
    expect(result.steps).toHaveLength(1);
  });

  it("FSM-27 AC7.6: a length whose valueOf throws does not escape replay (FND33)", () => {
    const list = new Proxy([{ event: "DECLINE" }], {
      get: (target, key, receiver) =>
        key === "length"
          ? {
              valueOf() {
                throw new Error("caller code ran");
              },
            }
          : Reflect.get(target, key, receiver),
    });
    expect(() => replayRaw(list)).not.toThrow();
  });
});
