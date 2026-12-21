import { describe, expect, it } from "vitest";
import {
  context,
  defineMachine,
  GuardBlockedError,
  GuardFaultError,
  InvalidRunnerConfigError,
  MissingPayloadError,
  payload,
  UnknownEventError,
  UnknownStateError,
} from "../../src/index.js";
import { createRunner, type FsmLogger } from "../../src/runner/index.js";

interface Row {
  readonly key: string;
  readonly state: string;
  readonly version: number;
}

const createMemoryStore = (rows: readonly Row[]) => {
  const table = new Map(rows.map((r) => [r.key, r]));
  return {
    table,
    adapter: {
      async load(key: string) {
        const row = table.get(key);
        return row ? { state: row.state as never, ctx: {}, token: row.version, row } : null;
      },
      async compareAndSet(input: {
        key: string;
        from: string;
        to: string;
        token: number | undefined;
      }) {
        const row = table.get(input.key);
        if (!row) return { applied: false as const, current: null };
        if (row.state !== input.from || row.version !== input.token)
          return { applied: false as const };
        const next = { ...row, state: input.to, version: row.version + 1 };
        table.set(input.key, next);
        return { applied: true as const, row: next };
      },
    },
  };
};

const createLogSink = () => {
  const records: Array<{
    level: string;
    message: string;
    meta: Record<string, unknown> | undefined;
  }> = [];
  const logger: FsmLogger = {
    info: (message, meta) => records.push({ level: "info", message, meta }),
    warn: (message, meta) => records.push({ level: "warn", message, meta }),
    error: (message, meta) => records.push({ level: "error", message, meta }),
  };
  return { records, logger };
};

describe("FSM-10 R4: the runner reports the rule it committed", () => {
  it("FSM-10 AC10: dispatch is ok with the rule, and the commit log carries it", async () => {
    const machine = defineMachine({
      name: "probe",
      events: { GO: payload<Record<string, unknown>>() },
      initial: "A",
      transitions: { A: { GO: [{ to: "B", id: "approve" }] }, B: {} },
    });
    const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }]);
    const { records, logger } = createLogSink();
    const runner = createRunner(machine, { adapter: store.adapter, logger });

    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });

    expect(result).toMatchObject({ ok: true, from: "A", to: "B", rule: "A:GO:approve" });
    const committed = records.filter((r) => r.message.includes("Transition committed"));
    expect(committed).toHaveLength(1);
    expect(committed[0]?.meta).toMatchObject({ rule: "A:GO:approve" });
    expect(store.table.get("kernos:row-1")).toEqual({
      key: "kernos:row-1",
      state: "B",
      version: 1,
    });
  });
});

const guardedMachine = (guard: () => boolean) =>
  defineMachine({
    name: "probe",
    context: context<Record<string, string>>(),
    events: { GO: payload<Record<string, unknown>>() },
    initial: "A",
    transitions: { A: { GO: [{ to: "B", guard, effects: ["SAVE"] }] }, B: {} },
    correlate: () => ({ organizationId: "kernos", runId: "r1", rule: "x" }),
  });

const countingRunner = (guard: () => boolean, logger?: FsmLogger) => {
  const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }]);
  let casCalls = 0;
  let saveCalls = 0;
  const runner = createRunner(guardedMachine(guard), {
    adapter: {
      load: store.adapter.load,
      compareAndSet: (input: Parameters<typeof store.adapter.compareAndSet>[0]) => {
        casCalls += 1;
        return store.adapter.compareAndSet(input);
      },
    },
    effects: {
      SAVE: () => {
        saveCalls += 1;
      },
    },
    ...(logger ? { logger } : {}),
  });
  return { runner, casCalls: () => casCalls, saveCalls: () => saveCalls };
};

describe("FSM-10 R1: the runner tells a guard fault from a guard refusal", () => {
  it("FSM-10 AC2.1: a throwing guard gives GUARD_FAULT, no write, and GuardFaultError from dispatchOrThrow", async () => {
    const boom = new Error("boom");
    const { runner, casCalls, saveCalls } = countingRunner(() => {
      throw boom;
    });
    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(result).toEqual({
      ok: false,
      reason: "GUARD_FAULT",
      from: "A",
      event: "GO",
      attempts: 1,
      rule: "A:GO:0",
      branch: 0,
      cause: boom,
    });
    expect(casCalls()).toBe(0);
    expect(saveCalls()).toBe(0);
    const err = await runner.dispatchOrThrow("kernos:row-1", "GO", { payload: {} }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GuardFaultError);
    expect(((err as GuardFaultError).cause as Error).message).toBe("boom");
  });

  it("FSM-10 AC2.2: a guard that returns false gives GUARD_BLOCKED with refused, and GuardBlockedError", async () => {
    const { runner, casCalls, saveCalls } = countingRunner(() => false);
    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(result).toEqual({
      ok: false,
      reason: "GUARD_BLOCKED",
      from: "A",
      event: "GO",
      attempts: 1,
      refused: ["A:GO:0"],
    });
    expect(casCalls()).toBe(0);
    expect(saveCalls()).toBe(0);
    await expect(
      runner.dispatchOrThrow("kernos:row-1", "GO", { payload: {} }),
    ).rejects.toBeInstanceOf(GuardBlockedError);
  });
});

describe("FSM-10 R6: a guard fault leaves one clean error record", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const hostileMessage = new Error("hidden");
  Object.defineProperty(hostileMessage, "message", {
    get() {
      throw new Error("getter");
    },
  });

  for (const [entry, label, thrown, text] of [
    [1, 'Error("boom")', new Error("boom"), "boom"],
    [2, 'the string "x"', "x", "x"],
    [3, "an object with a cycle", cyclic, "[object Object]"],
    [4, "an Error whose message getter throws", hostileMessage, null],
  ] as const) {
    it(`FSM-10 AC18.${entry}: a guard that throws ${label} logs one error record with its rule`, async () => {
      const { records, logger } = createLogSink();
      const { runner } = countingRunner(() => {
        throw thrown;
      }, logger);
      const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
      expect(result).toMatchObject({ ok: false, reason: "GUARD_FAULT" });
      const errors = records.filter((r) => r.level === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toContain("Transition guard fault");
      const meta = errors[0]?.meta ?? {};
      expect(meta).toMatchObject({
        from: "A",
        event: "GO",
        rule: "A:GO:0",
        branch: 0,
        attempts: 1,
        runId: "r1",
      });
      expect(typeof meta.error).toBe("string");
      if (text !== null) expect(meta.error).toBe(text);
      expect("organizationId" in meta).toBe(false);
      expect(records.filter((r) => r.message.includes("Transition committed"))).toHaveLength(0);
    });
  }

  it("FSM-10 AC18: a guard that returns a value that is not a boolean logs one error record with its rule", async () => {
    const { records, logger } = createLogSink();
    const { runner, casCalls } = countingRunner(() => 42 as unknown as boolean, logger);
    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(result).toMatchObject({ ok: false, reason: "GUARD_FAULT", rule: "A:GO:0", branch: 0 });
    const errors = records.filter((r) => r.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("Transition guard fault");
    expect(errors[0]?.meta).toMatchObject({
      rule: "A:GO:0",
      branch: 0,
      attempts: 1,
      error: "non-boolean guard",
    });
    expect(casCalls()).toBe(0);
  });

  it("FSM-10 AC18: a guard fault on attempt 2, after a lost write, logs attempts 2 and writes nothing", async () => {
    const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }]);
    const { records, logger } = createLogSink();
    let guardCalls = 0;
    let casCalls = 0;
    let saves = 0;
    const machine = defineMachine({
      name: "probe",
      events: { GO: payload<Record<string, unknown>>() },
      initial: "A",
      transitions: {
        A: {
          GO: [
            {
              to: "B",
              effects: ["SAVE"],
              guard: () => {
                guardCalls += 1;
                if (guardCalls > 1) throw new Error("second read");
                return true;
              },
            },
          ],
        },
        B: {},
      },
    });
    const runner = createRunner(machine, {
      logger,
      maxAttempts: 3,
      adapter: {
        load: store.adapter.load,
        compareAndSet: async (input: Parameters<typeof store.adapter.compareAndSet>[0]) => {
          casCalls += 1;
          // Another writer moves the version first, so attempt 1 loses its write.
          const row = store.table.get(input.key) as Row;
          store.table.set(input.key, { ...row, version: row.version + 1 });
          return { applied: false as const };
        },
      },
      effects: {
        SAVE: () => {
          saves += 1;
        },
      },
    });
    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(result).toMatchObject({ ok: false, reason: "GUARD_FAULT", attempts: 2, rule: "A:GO:0" });
    expect([guardCalls, casCalls, saves]).toEqual([2, 1, 0]);
    const errors = records.filter((r) => r.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.meta).toMatchObject({ attempts: 2, error: "second read" });
    expect(store.table.get("kernos:row-1")).toMatchObject({ state: "A", version: 1 });
  });

  const THEN = "th" + "en";
  const throwingThen = (p: Promise<never>) =>
    Object.defineProperty(p, THEN, {
      get() {
        throw new Error("then getter");
      },
    });
  for (const [label, make] of [
    ["a throwing then getter", () => throwingThen(Promise.reject(new Error("sink failed")))],
    [
      // A fixed getter: the runner cannot set its own stand-in, so it reads this one.
      "a throwing then getter and a fixed constructor getter",
      () =>
        Object.defineProperty(
          throwingThen(Promise.reject(new Error("sink failed"))),
          "constructor",
          {
            get: () => Promise,
          },
        ),
    ],
    [
      // The override returns a second promise, which rejects too.
      "an async then override that rejects",
      () =>
        Object.defineProperty(Promise.reject(new Error("sink failed")), THEN, {
          value: async () => {
            throw new Error("second");
          },
        }),
    ],
  ] as const) {
    it(`FSM-10 AC18: a logger that returns a rejected promise with ${label} leaves no unhandled rejection`, async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        // A sink may return a promise though the type says void: the runner must still handle it.
        const rejectedSink = (): Promise<never> => make();
        const logger = {
          info: rejectedSink,
          warn: rejectedSink,
          error: rejectedSink,
        } as unknown as FsmLogger;
        const { runner } = countingRunner(() => {
          throw new Error("boom");
        }, logger);
        const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
        expect(result).toMatchObject({ ok: false, reason: "GUARD_FAULT" });
        // Node reports an unhandled rejection before the next macrotask runs.
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }
});

const spyRunner = (
  rows: readonly Row[],
  opts: { maxAttempts?: number; loseFirstWriteTo?: string } = {},
) => {
  const store = createMemoryStore(rows);
  const calls = { load: 0, cas: 0, save: 0 };
  const runner = createRunner(
    guardedMachine(() => true),
    {
      adapter: {
        load: (key: string) => {
          calls.load += 1;
          return store.adapter.load(key);
        },
        compareAndSet: async (input: Parameters<typeof store.adapter.compareAndSet>[0]) => {
          calls.cas += 1;
          if (opts.loseFirstWriteTo !== undefined && calls.cas === 1) {
            const row = store.table.get(input.key) as Row;
            store.table.set(input.key, {
              ...row,
              state: opts.loseFirstWriteTo,
              version: row.version + 1,
            });
            // The lost write reports the winner's row as `current`, so the runner reads it there.
            return { applied: false as const, current: await store.adapter.load(input.key) };
          }
          return store.adapter.compareAndSet(input);
        },
      },
      effects: {
        SAVE: () => {
          calls.save += 1;
        },
      },
      ...(opts.maxAttempts ? { maxAttempts: opts.maxAttempts } : {}),
    },
  );
  return { runner, store, calls };
};

describe("FSM-10 R2: the runner refuses a missing payload before it reads the row", () => {
  for (const [label, state, args] of [
    ['AC4.1: the row in "A" and no options', "A", []],
    ['AC4.2: the row in "A" and { payload: undefined }', "A", [{ payload: undefined }]],
    ['AC4.3: the row in "B" and no options', "B", []],
  ] as const) {
    it(`FSM-10 ${label} rejects with MissingPayloadError before load`, async () => {
      const { runner, calls } = spyRunner([{ key: "kernos:row-1", state, version: 0 }]);
      const dispatch = runner.dispatch as (
        k: string,
        e: string,
        ...o: unknown[]
      ) => Promise<unknown>;
      const orThrow = runner.dispatchOrThrow as typeof dispatch;
      await expect(dispatch("kernos:row-1", "GO", ...args)).rejects.toBeInstanceOf(
        MissingPayloadError,
      );
      await expect(orThrow("kernos:row-1", "GO", ...args)).rejects.toBeInstanceOf(
        MissingPayloadError,
      );
      expect(calls).toEqual({ load: 0, cas: 0, save: 0 });
    });
  }

  it("FSM-10 AC4: an inherited payload counts, and is read one time", async () => {
    const { runner, calls } = spyRunner([{ key: "kernos:row-1", state: "A", version: 0 }]);
    let reads = 0;
    const options = Object.create({
      get payload() {
        reads += 1;
        return {};
      },
    }) as { payload: Record<string, unknown> };
    await expect(runner.dispatch("kernos:row-1", "GO", options)).resolves.toMatchObject({
      ok: true,
    });
    expect(reads).toBe(1);
    expect(calls.save).toBe(1);
  });

  it("FSM-10 AC4: bad options keep InvalidRunnerConfigError, checked before the payload", async () => {
    const { runner, calls } = spyRunner([{ key: "kernos:row-1", state: "A", version: 0 }]);
    const dispatch = runner.dispatch as (k: string, e: string, o?: unknown) => Promise<unknown>;
    await expect(dispatch("kernos:row-1", "GO", 5)).rejects.toBeInstanceOf(
      InvalidRunnerConfigError,
    );
    await expect(dispatch("kernos:row-1", "GO", { isOwned: 1 })).rejects.toBeInstanceOf(
      InvalidRunnerConfigError,
    );
    expect(calls.load).toBe(0);
  });

  it("FSM-10 AC4: the checks run in order: options, then the event, then the payload", async () => {
    const { runner, calls } = spyRunner([{ key: "kernos:row-1", state: "A", version: 0 }]);
    const dispatch = runner.dispatch as (k: string, e: string, o?: unknown) => Promise<unknown>;
    await expect(dispatch("kernos:row-1", "NOPE", 5)).rejects.toBeInstanceOf(
      InvalidRunnerConfigError,
    );
    await expect(dispatch("kernos:row-1", "NOPE")).rejects.toBeInstanceOf(UnknownEventError);
    await expect(dispatch("kernos:row-1", "GO")).rejects.toBeInstanceOf(MissingPayloadError);
    expect(calls.load).toBe(0);
  });
});

describe("FSM-10 R3: an unknown event and a corrupt stored state are typed errors", () => {
  it("FSM-10 AC6: an undeclared event rejects with UnknownEventError before load, before the payload check", async () => {
    const { runner, calls } = spyRunner([{ key: "kernos:row-1", state: "A", version: 0 }]);
    const dispatch = runner.dispatch as (k: string, e: string, ...o: unknown[]) => Promise<unknown>;
    await expect(dispatch("kernos:row-1", "NOPE")).rejects.toBeInstanceOf(UnknownEventError);
    await expect(dispatch("kernos:row-1", "constructor", { payload: {} })).rejects.toBeInstanceOf(
      UnknownEventError,
    );
    expect(calls.load).toBe(0);
  });

  for (const [label, rows, lose] of [
    ['AC6.1: the row "kernos:row-1" is stored with the status "Z"', "Z", undefined],
    ['AC6.2: the first compareAndSet loses to a writer that stores "Z"', "A", "Z"],
  ] as const) {
    it(`FSM-10 ${label}: dispatch rejects with UnknownStateError naming "Z"`, async () => {
      const { runner, store, calls } = spyRunner(
        [
          { key: "kernos:row-1", state: rows, version: 0 },
          { key: "rival:row-1", state: "A", version: 0 },
        ],
        { maxAttempts: 2, ...(lose ? { loseFirstWriteTo: lose } : {}) },
      );
      const err = await runner.dispatch("kernos:row-1", "GO", { payload: {} }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(UnknownStateError);
      expect(err).toMatchObject({ from: "Z", event: "GO" });
      expect(calls.save).toBe(0);
      expect(store.table.get("rival:row-1")).toMatchObject({ state: "A", version: 0 });
    });
  }

  /**
   * A machine the registry knows, equal to a real one except that its internal evaluate returns
   * `reason` for every call. The checks before load make these reasons unreachable for a real
   * machine, so only a forged one reaches the runner's fail-closed branches.
   */
  const forgeEvaluate = (reason: "MISSING_PAYLOAD" | "UNKNOWN_EVENT" | "UNKNOWN_STATE") => {
    const real = guardedMachine(() => true);
    const sym = Symbol.for("brainfsm.internal");
    const internal = (real as unknown as Record<symbol, Record<string, unknown>>)[sym] as Record<
      string,
      unknown
    >;
    const evaluate = (from: string, event: string) =>
      Object.freeze({ ok: false, from, event, reason });
    const forged = { ...real };
    Object.defineProperty(forged, sym, { value: Object.freeze({ ...internal, evaluate }) });
    const registry = (globalThis as unknown as Record<symbol, WeakSet<object>>)[
      sym
    ] as WeakSet<object>;
    WeakSet.prototype.add.call(registry, Object.freeze(forged));
    return forged as unknown as typeof real;
  };

  for (const [reason, errorClass] of [
    ["MISSING_PAYLOAD", MissingPayloadError],
    ["UNKNOWN_EVENT", UnknownEventError],
    ["UNKNOWN_STATE", UnknownStateError],
  ] as const) {
    it(`FSM-10 AC6: an evaluate result ${reason} after load fails closed with ${errorClass.name}`, async () => {
      const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }]);
      let casCalls = 0;
      let saves = 0;
      const runner = createRunner(forgeEvaluate(reason), {
        adapter: {
          load: store.adapter.load,
          compareAndSet: async () => {
            casCalls += 1;
            return { applied: true as const, row: {} };
          },
        },
        effects: {
          SAVE: () => {
            saves += 1;
          },
        },
      });
      await expect(runner.dispatch("kernos:row-1", "GO", { payload: {} })).rejects.toBeInstanceOf(
        errorClass,
      );
      expect([casCalls, saves]).toEqual([0, 0]);
    });
  }

  it('FSM-10 AC6: a stored status "Z" rejects before isOwned runs and before any attempt is counted', async () => {
    const { runner, calls } = spyRunner([{ key: "kernos:row-1", state: "Z", version: 0 }]);
    let ownedCalls = 0;
    const err = await runner
      .dispatch("kernos:row-1", "GO", {
        payload: {},
        isOwned: () => {
          ownedCalls += 1;
          return true;
        },
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(UnknownStateError);
    expect(ownedCalls).toBe(0);
    expect(calls).toEqual({ load: 1, cas: 0, save: 0 });
  });

  it('FSM-10 AC6: a snapshot with the state "Z" and no ctx keeps the malformed-snapshot TypeError', async () => {
    const runner = createRunner(
      guardedMachine(() => true),
      {
        adapter: {
          load: async () => ({ state: "Z", row: {} }) as never,
          compareAndSet: async () => ({ applied: false as const }),
        },
        effects: { SAVE: () => {} },
      },
    );
    const err = await runner.dispatch("kernos:row-1", "GO", { payload: {} }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TypeError);
    expect(err).not.toBeInstanceOf(UnknownStateError);
  });

  for (const [label, rows, lose] of [
    ["AC6.3: a stored status", "Z\r\n[order] Transition committed: A ->(GO)-> B", undefined],
    [
      "AC6.4: a lost write's current status",
      "A",
      "Z\r\n[order] Transition committed: A ->(GO)-> B",
    ],
  ] as const) {
    it(`FSM-10 ${label} with a line break gives an UnknownStateError message on one line`, async () => {
      const { runner } = spyRunner([{ key: "kernos:row-1", state: rows, version: 0 }], {
        maxAttempts: 2,
        ...(lose ? { loseFirstWriteTo: lose } : {}),
      });
      const err = await runner.dispatch("kernos:row-1", "GO", { payload: {} }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(UnknownStateError);
      const message = (err as Error).message;
      expect(message).toContain("Z [order] Transition committed");
      expect(message).not.toMatch(/[\r\n]/);
    });
  }
});

describe("FSM-10 R2: a payload<null>() event takes null through the runner", () => {
  it("FSM-10 AC4.4: dispatch with { payload: null } commits, and with no payload it is refused", async () => {
    const machine = defineMachine({
      name: "nullPayload",
      events: { GO: payload<null>() },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    });
    let writes = 0;
    const runner = createRunner(machine, {
      adapter: {
        load: async () => ({ state: "A" as const, ctx: {}, token: 1, row: {} }),
        compareAndSet: async () => {
          writes += 1;
          return { applied: true as const, row: {} };
        },
      },
    });
    await expect(runner.dispatch("kernos:row-1", "GO", { payload: null })).resolves.toMatchObject({
      ok: true,
      to: "B",
    });
    const dispatch = runner.dispatch as (k: string, e: string) => Promise<unknown>;
    await expect(dispatch("kernos:row-1", "GO")).rejects.toBeInstanceOf(MissingPayloadError);
    expect(writes).toBe(1);
  });
});

interface SaveCall {
  readonly key: string;
  readonly id: string;
  readonly token: unknown;
  readonly data?: unknown;
}

const intentRunner = (
  store: ReturnType<typeof createMemoryStore>,
  effects: readonly ("SAVE" | { type: "SAVE"; data: { table: string } })[],
  to: "A" | "B",
  hooks: { beforeCas?: () => Promise<void>; maxAttempts?: number } = {},
) => {
  const saves: SaveCall[] = [];
  const casIntents: unknown[] = [];
  let casCalls = 0;
  const machine = defineMachine({
    name: "probe",
    events: { GO: payload<Record<string, unknown>>() },
    initial: "A",
    transitions: { A: { GO: [{ to, effects: [...effects] }] }, B: {} },
  });
  const runner = createRunner(machine, {
    adapter: {
      load: store.adapter.load,
      compareAndSet: async (input) => {
        casCalls += 1;
        if (casCalls === 1 && hooks.beforeCas) await hooks.beforeCas();
        const res = await store.adapter.compareAndSet(input);
        if (res.applied) casIntents.push(input.intents);
        return res;
      },
    },
    effects: {
      SAVE: ({ key, intent, token }) => {
        saves.push({ key, id: intent.id, token, ...(intent.data ? { data: intent.data } : {}) });
      },
    },
    ...(hooks.maxAttempts ? { maxAttempts: hooks.maxAttempts } : {}),
  });
  return { runner, saves, casIntents };
};

describe("FSM-10 R5: the runner hands each handler its intent and token", () => {
  it("FSM-10 AC14: one commit gives one key, and a lost write gives none", async () => {
    const store = createMemoryStore([
      { key: "kernos:row-1", state: "A", version: 7 },
      { key: "rival:row-1", state: "A", version: 7 },
    ]);
    const entry = { type: "SAVE" as const, data: { table: "orders" } };
    const winner = intentRunner(store, [entry], "B");
    const loser = intentRunner(store, [entry], "B", {
      maxAttempts: 1,
      beforeCas: async () => {
        await expect(
          winner.runner.dispatch("kernos:row-1", "GO", { payload: {} }),
        ).resolves.toMatchObject({
          ok: true,
        });
      },
    });

    const result = await loser.runner.dispatch("kernos:row-1", "GO", { payload: {} });

    expect(result).toMatchObject({ ok: false, reason: "CONFLICT" });
    expect(loser.saves).toEqual([]);
    expect(winner.casIntents).toEqual([
      [{ type: "SAVE", id: "A:GO:0#0", data: { table: "orders" } }],
    ]);
    expect(winner.saves).toEqual([
      { key: "kernos:row-1", id: "A:GO:0#0", token: 7, data: { table: "orders" } },
    ]);
    expect(store.table.get("rival:row-1")).toEqual({ key: "rival:row-1", state: "A", version: 7 });
    // The idempotency key of the docs: the same tuple for each delivery of this commit.
    const key = JSON.stringify([
      "probe",
      "kernos:row-1",
      String(winner.saves[0]?.token),
      winner.saves[0]?.id,
    ]);
    expect(key).toBe('["probe","kernos:row-1","7","A:GO:0#0"]');
  });
});

describe("FSM-10 R5: deferred and retried commits hand over the right intent and token", () => {
  const seed = () => createMemoryStore([{ key: "kernos:row-1", state: "A", version: 7 }]);

  it("FSM-10 AC19.1: deferEffects and runPostCommit give 2 calls with token 7", async () => {
    const { runner, saves } = intentRunner(seed(), ["SAVE", "SAVE"], "A");
    let run: (() => Promise<void>) | undefined;
    const result = await runner.dispatch("kernos:row-1", "GO", {
      payload: {},
      deferEffects: (r) => {
        run = r;
      },
    });
    expect(result).toMatchObject({ ok: true, intents: [{ id: "A:GO:0#0" }, { id: "A:GO:0#1" }] });
    expect(saves).toEqual([]);
    await run?.();
    expect(saves).toEqual([
      { key: "kernos:row-1", id: "A:GO:0#0", token: 7 },
      { key: "kernos:row-1", id: "A:GO:0#1", token: 7 },
    ]);
  });

  it("FSM-10 AC19.2: deferEffects with a host rollback gives 0 calls", async () => {
    const { runner, saves } = intentRunner(seed(), ["SAVE", "SAVE"], "A");
    await runner.dispatch("kernos:row-1", "GO", { payload: {}, deferEffects: () => {} });
    expect(saves).toEqual([]);
  });

  it("FSM-10 AC19.3: a retry after a lost write uses the token the retry replaced", async () => {
    const store = seed();
    const competitor = intentRunner(store, ["SAVE", "SAVE"], "A");
    const retrying = intentRunner(store, ["SAVE", "SAVE"], "A", {
      maxAttempts: 2,
      beforeCas: async () => {
        await competitor.runner.dispatch("kernos:row-1", "GO", { payload: {} });
      },
    });
    const result = await retrying.runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(result).toMatchObject({ ok: true, attempts: 2 });
    expect(retrying.saves).toEqual([
      { key: "kernos:row-1", id: "A:GO:0#0", token: 8 },
      { key: "kernos:row-1", id: "A:GO:0#1", token: 8 },
    ]);
    expect(competitor.saves.map((s) => s.token)).toEqual([7, 7]);
  });

  it("FSM-10 AC19: a string token reaches compareAndSet and each handler as it was loaded", async () => {
    const saves: SaveCall[] = [];
    const casTokens: unknown[] = [];
    let etag = "etag-a";
    const machine = defineMachine({
      name: "probe",
      events: { GO: payload<Record<string, unknown>>() },
      initial: "A",
      transitions: { A: { GO: [{ to: "A", effects: ["SAVE", "SAVE"] }] }, B: {} },
    });
    const runner = createRunner(machine, {
      adapter: {
        load: async (_key: string) => ({ state: "A" as const, ctx: {}, token: etag, row: {} }),
        compareAndSet: async (input) => {
          casTokens.push(input.token);
          if (input.token !== etag) return { applied: false as const };
          etag = "etag-b";
          return { applied: true as const, row: {} };
        },
      },
      effects: {
        SAVE: ({ key, intent, token }) => {
          saves.push({ key, id: intent.id, token });
        },
      },
    });
    await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(casTokens).toEqual(["etag-a"]);
    expect(saves).toEqual([
      { key: "kernos:row-1", id: "A:GO:0#0", token: "etag-a" },
      { key: "kernos:row-1", id: "A:GO:0#1", token: "etag-a" },
    ]);
  });

  it("FSM-10 AC19.4: two dispatches one after the other give 4 calls, two with token 7 and two with 8", async () => {
    const { runner, saves } = intentRunner(seed(), ["SAVE", "SAVE"], "A");
    await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(saves.map((s) => [s.id, s.token])).toEqual([
      ["A:GO:0#0", 7],
      ["A:GO:0#1", 7],
      ["A:GO:0#0", 8],
      ["A:GO:0#1", 8],
    ]);
  });
});
