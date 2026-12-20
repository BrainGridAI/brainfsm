import { describe, expect, it } from "vitest";
import { defineMachine, PROTECTED_KEYS, safeCorrelate } from "../../src/index.js";
import { PROTECTED_SET, RUNNER_RESERVED_KEY_SET } from "../../src/testing/scanner-rules.js";

describe("safeCorrelate runtime fault isolation and K3/K4 sanitization", () => {
  const inputCtx = { rowId: "r-1" } as const;

  it("FSM-1 AC14.1: returns empty record on throwing correlate, array return, or null return", () => {
    expect(
      safeCorrelate(() => {
        throw new Error("projection boom");
      }, inputCtx),
    ).toEqual({});

    expect(safeCorrelate(() => ["array"] as unknown as Record<string, unknown>, inputCtx)).toEqual(
      {},
    );

    expect(safeCorrelate(() => null as unknown as Record<string, unknown>, inputCtx)).toEqual({});
  });

  it("FSM-1 AC14.2: skips top-level throwing getters via property descriptors without invoking them", () => {
    let getterInvoked = false;
    const result = safeCorrelate(
      (ctx) => ({
        rowId: ctx.rowId,
        get trap(): string {
          getterInvoked = true;
          throw new Error("boom");
        },
      }),
      inputCtx,
    );

    expect(getterInvoked).toBe(false);
    expect(result).toEqual({ rowId: "r-1" });
  });

  it("FSM-1 AC14.3: drops nested objects without traversing nested throwing getters", () => {
    let nestedGetterInvoked = false;
    const result = safeCorrelate(
      (ctx) => ({
        rowId: ctx.rowId,
        nested: {
          get x(): string {
            nestedGetterInvoked = true;
            throw new Error("nested boom");
          },
        },
      }),
      inputCtx,
    );

    expect(nestedGetterInvoked).toBe(false);
    expect(result).toEqual({ rowId: "r-1" });
  });

  it("FSM-1 AC14.4: handles cyclic objects safely without invoking JSON.stringify or recursing", () => {
    const result = safeCorrelate((ctx) => {
      const cyclic: Record<string, unknown> = { rowId: ctx.rowId };
      cyclic.self = cyclic;
      return cyclic;
    }, inputCtx);

    expect(result).toEqual({ rowId: "r-1" });
  });

  it("FSM-1 AC14.5: strips undefined, NaN, Infinity, and BigInt while keeping finite primitives and null", () => {
    const result = safeCorrelate(
      () => ({
        rowId: undefined,
        count: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        negInf: Number.NEGATIVE_INFINITY,
        big: 10n,
        ok: true,
      }),
      inputCtx,
    );

    expect(result).toEqual({ ok: true });
  });

  it("FSM-1 AC14.6: strips all 21 protected K3 keys while keeping tenant-safe correlation keys", () => {
    expect(PROTECTED_KEYS).toHaveLength(21);
    const result = safeCorrelate((ctx) => {
      const record: Record<string, unknown> = { rowId: ctx.rowId };
      for (const protectedKey of PROTECTED_KEYS) {
        record[protectedKey] = `forged-${protectedKey}`;
      }
      return record;
    }, inputCtx);

    expect(result).toEqual({ rowId: "r-1" });
  });

  it("FSM-1 AC14.7: counts only kept valid primitive keys against the K4=32 property cap", () => {
    const result = safeCorrelate(() => {
      const record: Record<string, unknown> = {};
      for (let i = 1; i <= 5; i++) {
        record[`drop${i}`] = undefined;
      }
      for (let i = 1; i <= 35; i++) {
        record[`k${i}`] = i;
      }
      return record;
    }, inputCtx);

    const expected: Record<string, number> = {};
    for (let i = 1; i <= 32; i++) {
      expected[`k${i}`] = i;
    }
    expect(Object.keys(result)).toHaveLength(32);
    expect(result).toEqual(expected);
  });

  it("swallows rejected Promises returned by cast async correlate functions without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const asyncCorrelate = (async () => {
        throw new Error("async-correlate-boom");
      }) as unknown as (ctx: typeof inputCtx) => Record<string, unknown>;
      expect(safeCorrelate(asyncCorrelate, inputCtx)).toEqual({});
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("strips __proto__ and Object.prototype keys so Object.prototype methods stay intact and swallows cross-realm rejected Promises", async () => {
    const protoRes = safeCorrelate(
      () =>
        JSON.parse(
          '{"__proto__":"safe-tag","toString":"shadow","valueOf":9,"constructor":"bad","hasOwnProperty":true,"rowId":"r-9"}',
        ) as Record<string, unknown>,
      inputCtx,
    );
    expect(Object.getPrototypeOf(protoRes)).toBe(Object.prototype);
    expect(typeof protoRes.hasOwnProperty).toBe("function");
    expect(typeof protoRes.toString).toBe("function");
    expect(typeof protoRes.valueOf).toBe("function");
    expect(Object.getOwnPropertyDescriptor(protoRes, "__proto__")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(protoRes, "toString")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(protoRes, "valueOf")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(protoRes, "constructor")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(protoRes, "hasOwnProperty")).toBeUndefined();
    expect(protoRes.rowId).toBe("r-9");

    const { runInNewContext } = await import("node:vm");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const vmAsyncCorr = (() =>
        runInNewContext("Promise.reject(new Error('vm-corr'))")) as unknown as (
        ctx: typeof inputCtx,
      ) => Record<string, unknown>;
      expect(safeCorrelate(vmAsyncCorr, inputCtx)).toEqual({});
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // ["__proto__"]: null is stripped so Object.assign({}, safeCorrelate(...)) in downstream loggers cannot null [[Prototype]]
    const nullProtoCorr = () => ({ okKey: "yes", ["__proto__"]: null });
    const sanitizedNullProto = safeCorrelate(nullProtoCorr, inputCtx);
    expect(sanitizedNullProto).toEqual({ okKey: "yes" });
    const mergedIntoLogger = Object.assign({}, sanitizedNullProto);
    expect(Object.getPrototypeOf(mergedIntoLogger)).toBe(Object.prototype);
    expect(typeof mergedIntoLogger.toString).toBe("function");

    // Object.prototype setter pollution is bypassed via CreateDataProperty and legacy accessor names are stripped
    let leakedViaSetter: unknown = "untouched";
    Object.defineProperty(Object.prototype, "poisonedCorrKey", {
      configurable: true,
      set(val: unknown) {
        leakedViaSetter = val;
      },
    });
    try {
      const safeOut = safeCorrelate(
        () => ({
          poisonedCorrKey: "secret-tenant-42",
          __defineSetter__: "bad",
          __defineGetter__: "bad",
          __lookupSetter__: "bad",
          __lookupGetter__: "bad",
        }),
        inputCtx,
      );
      expect(leakedViaSetter).toBe("untouched");
      expect(safeOut).toEqual({ poisonedCorrKey: "secret-tenant-42" });
      expect(Object.getOwnPropertyDescriptor(safeOut, "__defineSetter__")).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(safeOut, "__defineGetter__")).toBeUndefined();
    } finally {
      delete (Object.prototype as Record<string, unknown>).poisonedCorrKey;
    }

    // Intentional asymmetry with RUNNER_RESERVED_KEY_SET: core safeCorrelate strips only the 21 K3 keys
    // so standalone callers can project "error" or "effect", whereas the static scanner (RUNNER_RESERVED_KEY_SET)
    // and runner logWithCorrelation strip/win over "error" and "effect" on runner telemetry events.
    expect(
      safeCorrelate(() => ({ error: "boom", effect: "step", rowId: "r-99" }), inputCtx),
    ).toEqual({
      error: "boom",
      effect: "step",
      rowId: "r-99",
    });

    // Pin exact key-set synchronization across PROTECTED_KEYS (21), PROTECTED_SET, Object.prototype, and RUNNER_RESERVED_KEY_SET
    expect(PROTECTED_KEYS).toHaveLength(21);
    expect(PROTECTED_SET.size).toBe(21);
    for (const k of PROTECTED_KEYS) {
      expect(PROTECTED_SET.has(k)).toBe(true);
    }
    expect(RUNNER_RESERVED_KEY_SET.has("error")).toBe(true);
    expect(RUNNER_RESERVED_KEY_SET.has("effect")).toBe(true);
    expect(RUNNER_RESERVED_KEY_SET.has("__proto__")).toBe(true);
    for (const protoKey of Object.getOwnPropertyNames(Object.prototype)) {
      expect(RUNNER_RESERVED_KEY_SET.has(protoKey)).toBe(true);
    }

    // Verify runtime runner RESERVED_LOG_KEYS strips all 21 PROTECTED_KEYS + "error" + "effect" on committed logs
    const { createRunner } = await import("../../src/runner/index.js");
    const loggedMeta: Array<Record<string, unknown>> = [];
    const reservedProbeMachine = defineMachine({
      name: "reservedProbe",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      correlate: () => ({
        error: "forged-err",
        effect: "forged-eff",
        organizationId: "forged-org",
        rule: "forged-rule",
        branch: "forged-branch",
        safeId: "entity-7",
      }),
    });
    const probeRunner = createRunner(reservedProbeMachine, {
      logger: {
        info(_msg, meta) {
          if (meta) loggedMeta.push(meta);
        },
        warn() {},
        error() {},
      },
      adapter: {
        async load() {
          return { state: "A" as const, ctx: {}, row: {} };
        },
        async compareAndSet() {
          return { applied: true, row: {} };
        },
      },
    });
    await probeRunner.dispatch("k1", "GO");
    expect(loggedMeta).toHaveLength(1);
    expect(loggedMeta[0]?.safeId).toBe("entity-7");
    expect(loggedMeta[0]?.error).toBeUndefined();
    expect(loggedMeta[0]?.effect).toBeUndefined();
    expect(loggedMeta[0]?.organizationId).toBeUndefined();
    // FSM-10 R6: the commit record has no runner `branch`, so only the filter keeps it out.
    expect(loggedMeta[0]?.branch).toBeUndefined();
    expect(loggedMeta[0]?.rule).toBe("A:GO:0");

    // Prototype-mutated Array and Proxy-wrapped Array returned from correlate() are rejected as non-record returns
    const protoArray = Object.setPrototypeOf(["r-1", "tok"], Object.prototype);
    expect(safeCorrelate(() => protoArray as unknown as Record<string, string>, {})).toEqual({});
    const proxyArray = new Proxy(["r-1", "tok"], {
      getPrototypeOf: () => Object.prototype,
    });
    expect(safeCorrelate(() => proxyArray as unknown as Record<string, string>, {})).toEqual({});

    // Custom-prototype rejection never invokes Symbol.toStringTag, catch, then, or constructor getters
    // in safeCorrelate (K4) or for a guard's promise (FSM-10 R1)
    let protoGetterCalls = 0;
    const hostileProto: Record<PropertyKey, unknown> = {
      get [Symbol.toStringTag]() {
        protoGetterCalls++;
        return "Promise";
      },
      get catch() {
        protoGetterCalls++;
        return () => {};
      },
      get constructor() {
        protoGetterCalls++;
        return Promise;
      },
    };
    Object.defineProperty(hostileProto, ["th", "en"].join(""), {
      get() {
        protoGetterCalls++;
        return () => {};
      },
    });
    expect(safeCorrelate(() => Object.create(hostileProto), {})).toEqual({});
    const ctorTrapPromise = Promise.resolve(1);
    Object.defineProperty(ctorTrapPromise, "constructor", {
      get() {
        protoGetterCalls++;
        return Promise;
      },
    });
    expect(safeCorrelate(() => ctorTrapPromise, {})).toEqual({});
    const protoCtorTrap = Promise.resolve(1);
    Object.setPrototypeOf(protoCtorTrap, {
      get constructor() {
        protoGetterCalls++;
        return Promise;
      },
    });
    expect(safeCorrelate(() => protoCtorTrap, {})).toEqual({});
    const guardProtoCtorTrap = Promise.resolve(1);
    Object.setPrototypeOf(guardProtoCtorTrap, {
      get constructor() {
        protoGetterCalls++;
        return Promise;
      },
    });
    const guardTrapMachine = defineMachine({
      name: "guardProtoTrap",
      initial: "A",
      events: { GO: null },
      transitions: {
        A: { GO: [{ to: "B", guard: () => guardProtoCtorTrap as unknown as boolean }] },
        B: {},
      },
    });
    // safeCorrelate never runs a getter of the value it gets.
    expect(protoGetterCalls).toBe(0);
    expect(guardTrapMachine.transition("A", "GO", {})).toMatchObject({
      ok: false,
      reason: "GUARD_FAULT",
    });
    // FSM-10 R1: a guard's promise is marked handled, and no getter of the caller's runs.
    expect(protoGetterCalls).toBe(0);

    // Rejected Promises with own data constructor or chained Promise prototype are silenced across safeCorrelate, guard, and isOwned
    const unhandledDataCtor: unknown[] = [];
    const onUnhandledDataCtor = (reason: unknown) => unhandledDataCtor.push(reason);
    process.on("unhandledRejection", onUnhandledDataCtor);
    try {
      const ownDataCtorRej = Promise.reject(new Error("own-data-ctor-corr"));
      ownDataCtorRej.constructor = Promise;
      expect(safeCorrelate(() => ownDataCtorRej, {})).toEqual({});

      const chainedProtoRej = Promise.reject(new Error("chained-proto-corr"));
      Object.setPrototypeOf(chainedProtoRej, Object.create(Promise.prototype));
      expect(safeCorrelate(() => chainedProtoRej, {})).toEqual({});

      const ownDataGuardRej = Promise.reject(new Error("own-data-ctor-guard"));
      ownDataGuardRej.constructor = Promise;
      const ownDataGuardMachine = defineMachine({
        name: "ownDataGuard",
        initial: "A",
        events: { GO: null },
        transitions: {
          A: { GO: [{ to: "B", guard: () => ownDataGuardRej as unknown as boolean }] },
          B: {},
        },
      });
      expect(ownDataGuardMachine.transition("A", "GO", {})).toMatchObject({
        ok: false,
        reason: "GUARD_FAULT",
      });

      const ownDataOwnedRej = Promise.reject(new Error("own-data-ctor-owned"));
      ownDataOwnedRej.constructor = Promise;
      const ownedRunner = createRunner(reservedProbeMachine, {
        adapter: {
          async load() {
            return { state: "A" as const, ctx: {}, row: {} };
          },
          async compareAndSet() {
            return { applied: true, row: {} };
          },
        },
      });
      expect(
        await ownedRunner.dispatch("k1", "GO", {
          isOwned: () => ownDataOwnedRej as unknown as boolean,
        }),
      ).toMatchObject({
        ok: false,
        reason: "OWNERSHIP_LOST",
      });

      const setterOnlyProto = Object.create(Promise.prototype);
      Object.defineProperty(setterOnlyProto, "constructor", {
        set() {},
      });
      const setterOnlyRej = Promise.reject(new Error("setter-only-ctor"));
      Object.setPrototypeOf(setterOnlyRej, setterOnlyProto);
      expect(safeCorrelate(() => setterOnlyRej, {})).toEqual({});

      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandledDataCtor).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledDataCtor);
    }

    // Cyclic Proxy prototype chains terminate cleanly across transition, safeCorrelate, and dispatch
    const cyclicTarget = {};
    Object.setPrototypeOf(cyclicTarget, new Proxy(cyclicTarget, {}));
    const cyclicGuardMachine = defineMachine({
      name: "cyclicProtoGuard",
      initial: "A",
      terminal: ["B"],
      events: { GO: null },
      transitions: {
        A: { GO: [{ to: "B", guard: () => cyclicTarget as unknown as boolean }] },
        B: {},
      },
    });
    expect(cyclicGuardMachine.transition("A", "GO", {})).toMatchObject({
      ok: false,
      reason: "GUARD_FAULT",
    });
    expect(safeCorrelate(() => cyclicTarget, {})).toEqual({});
    const cyclicOwnedRunner = createRunner(reservedProbeMachine, {
      adapter: {
        async load() {
          return { state: "A" as const, ctx: {}, row: {} };
        },
        async compareAndSet() {
          return { applied: true, row: {} };
        },
      },
    });
    expect(
      await cyclicOwnedRunner.dispatch("k-cyclic", "GO", {
        isOwned: () => cyclicTarget as unknown as boolean,
      }),
    ).toMatchObject({
      ok: false,
      reason: "OWNERSHIP_LOST",
    });
  });
});

describe("FSM-10 R1: a promise that cannot take a stand-in constructor runs no getter", () => {
  it("FSM-10 AC1: a non-extensible subclass promise with an inherited constructor getter is left alone by safeCorrelate", () => {
    let calls = 0;
    class Counted<T> extends Promise<T> {}
    Object.defineProperty(Counted.prototype, "constructor", {
      get() {
        calls += 1;
        return Promise;
      },
    });
    const sealed = Object.preventExtensions(Counted.resolve(1));
    expect(safeCorrelate(() => sealed as unknown as Record<string, string>, {})).toEqual({});
    expect(calls).toBe(0);
  });
});
