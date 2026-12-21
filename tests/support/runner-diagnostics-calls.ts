/**
 * The runner calls of tests/integration/runner-diagnostics.test.ts, run once each, for the 0.2.0
 * fixture of FSM-27 R10. Each case builds the machine, store and runner of its test, makes the
 * same calls, and returns each call's result or error, the log records, each compareAndSet input
 * and each handler input. It uses only the API of 0.2.0, so the same file records on the 0.2.0
 * tree and compares on this one.
 */
import { context, defineMachine, payload } from "../../src/index.js";
import { createRunner, type FsmLogger } from "../../src/runner/index.js";
import { encode } from "./results-recorder.js";

interface Row {
  readonly key: string;
  readonly state: string;
  readonly version: number;
}

/** One case: its calls by label, and what the runner wrote, logged and handed on. */
export interface CaseRecord {
  calls: Record<string, unknown>;
  logs: unknown;
  casInputs: unknown;
  handled: unknown;
}

/** Encodes a value; a value whose getters throw (AC18.4) is the marker `{ $unencodable: true }`. */
const safeEncode = (v: unknown): unknown => {
  try {
    return encode(v);
  } catch {
    return { $unencodable: true };
  }
};

const createCase = () => {
  const logs: unknown[] = [];
  const casInputs: unknown[] = [];
  const handled: unknown[] = [];
  const calls: Record<string, unknown> = {};
  const logger: FsmLogger = {
    info: (message, meta) => void logs.push(safeEncode({ level: "info", message, meta })),
    warn: (message, meta) => void logs.push(safeEncode({ level: "warn", message, meta })),
    error: (message, meta) => void logs.push(safeEncode({ level: "error", message, meta })),
  };
  const call = async (label: string, run: () => Promise<unknown>) => {
    try {
      calls[label] = { returned: safeEncode(await run()) };
    } catch (error) {
      calls[label] = { threw: safeEncode(error) };
    }
  };
  const done = (): CaseRecord => ({ calls, logs, casInputs, handled: safeEncode(handled) });
  return { logger, call, done, casInputs, handled };
};

const createMemoryStore = (rows: readonly Row[], casInputs: unknown[]) => {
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
        casInputs.push(safeEncode(input));
        const row = table.get(input.key);
        if (!row) return { applied: false as const, current: null };
        if (row.state !== input.from || row.version !== input.token) {
          return { applied: false as const };
        }
        const next = { ...row, state: input.to, version: row.version + 1 };
        table.set(input.key, next);
        return { applied: true as const, row: next };
      },
    },
  };
};

const guardedMachine = (guard: () => boolean) =>
  defineMachine({
    name: "probe",
    context: context<Record<string, string>>(),
    events: { GO: payload<Record<string, unknown>>() },
    initial: "A",
    transitions: { A: { GO: [{ to: "B", guard, effects: ["SAVE"] }] }, B: {} },
    correlate: () => ({ organizationId: "kernos", runId: "r1", rule: "x" }),
  });

type Dispatch = (k: string, e: string, ...o: unknown[]) => Promise<unknown>;

/** The guarded runner of the AC2 and AC18 tests, with a log sink and a handler record. */
const guardedRunner = (
  c: ReturnType<typeof createCase>,
  guard: () => boolean,
  logger: FsmLogger = c.logger,
) => {
  const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }], c.casInputs);
  return createRunner(guardedMachine(guard), {
    adapter: store.adapter,
    effects: { SAVE: (input) => void c.handled.push({ effect: "SAVE", ...input }) },
    logger,
  });
};

/** The spy runner of the AC4 and AC6 tests. */
const spyRunner = (
  c: ReturnType<typeof createCase>,
  rows: readonly Row[],
  opts: { maxAttempts?: number; loseFirstWriteTo?: string } = {},
) => {
  const store = createMemoryStore(rows, c.casInputs);
  let cas = 0;
  return createRunner(
    guardedMachine(() => true),
    {
      adapter: {
        load: (key: string) => store.adapter.load(key),
        compareAndSet: async (input: Parameters<typeof store.adapter.compareAndSet>[0]) => {
          cas += 1;
          if (opts.loseFirstWriteTo !== undefined && cas === 1) {
            c.casInputs.push(safeEncode(input));
            const row = store.table.get(input.key) as Row;
            store.table.set(input.key, {
              ...row,
              state: opts.loseFirstWriteTo,
              version: row.version + 1,
            });
            return { applied: false as const, current: await store.adapter.load(input.key) };
          }
          return store.adapter.compareAndSet(input);
        },
      },
      effects: { SAVE: (input) => void c.handled.push({ effect: "SAVE", ...input }) },
      logger: c.logger,
      ...(opts.maxAttempts ? { maxAttempts: opts.maxAttempts } : {}),
    },
  );
};

/** The intent runner of the AC14 and AC19 tests. */
const intentRunner = (
  c: ReturnType<typeof createCase>,
  store: ReturnType<typeof createMemoryStore>,
  effects: readonly ("SAVE" | { type: "SAVE"; data: { table: string } })[],
  to: "A" | "B",
  hooks: { beforeCas?: () => Promise<void>; maxAttempts?: number } = {},
) => {
  let casCalls = 0;
  const machine = defineMachine({
    name: "probe",
    events: { GO: payload<Record<string, unknown>>() },
    initial: "A",
    transitions: { A: { GO: [{ to, effects: [...effects] }] }, B: {} },
  });
  return createRunner(machine, {
    adapter: {
      load: store.adapter.load,
      compareAndSet: async (input) => {
        casCalls += 1;
        if (casCalls === 1 && hooks.beforeCas) await hooks.beforeCas();
        return store.adapter.compareAndSet(input);
      },
    },
    effects: { SAVE: (input) => void c.handled.push({ effect: "SAVE", ...input }) },
    logger: c.logger,
    ...(hooks.maxAttempts ? { maxAttempts: hooks.maxAttempts } : {}),
  });
};

const cases: Record<string, () => Promise<CaseRecord>> = {
  async "AC10 commit with a rule"() {
    const c = createCase();
    const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }], c.casInputs);
    const runner = createRunner(
      defineMachine({
        name: "probe",
        events: { GO: payload<Record<string, unknown>>() },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", id: "approve" }] }, B: {} },
      }),
      { adapter: store.adapter, logger: c.logger },
    );
    await c.call("dispatch", () => runner.dispatch("kernos:row-1", "GO", { payload: {} }));
    return c.done();
  },

  async "AC2.1 guard fault"() {
    const c = createCase();
    const runner = guardedRunner(c, () => {
      throw new Error("boom");
    });
    await c.call("dispatch", () => runner.dispatch("kernos:row-1", "GO", { payload: {} }));
    await c.call("dispatchOrThrow", () =>
      runner.dispatchOrThrow("kernos:row-1", "GO", { payload: {} }),
    );
    return c.done();
  },

  async "AC2.2 guard blocked"() {
    const c = createCase();
    const runner = guardedRunner(c, () => false);
    await c.call("dispatch", () => runner.dispatch("kernos:row-1", "GO", { payload: {} }));
    await c.call("dispatchOrThrow", () =>
      runner.dispatchOrThrow("kernos:row-1", "GO", { payload: {} }),
    );
    return c.done();
  },

  async "AC18 guard fault values"() {
    const c = createCase();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const hostile = new Error("hidden");
    Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("getter");
      },
    });
    for (const [label, thrown] of [
      ["AC18.1", new Error("boom")],
      ["AC18.2", "x"],
      ["AC18.3", cyclic],
      ["AC18.4", hostile],
    ] as const) {
      const runner = guardedRunner(c, () => {
        throw thrown;
      });
      await c.call(label, () => runner.dispatch("kernos:row-1", "GO", { payload: {} }));
    }
    return c.done();
  },

  async "AC18 rejecting logger sinks"() {
    const c = createCase();
    const THEN = "th" + "en";
    const throwingThen = (p: Promise<never>) =>
      Object.defineProperty(p, THEN, {
        get() {
          throw new Error("then getter");
        },
      });
    const makers: Array<[string, () => Promise<never>]> = [
      ["throwing then getter", () => throwingThen(Promise.reject(new Error("sink failed")))],
      [
        "then and constructor getters",
        () =>
          Object.defineProperty(
            throwingThen(Promise.reject(new Error("sink failed"))),
            "constructor",
            { get: () => Promise },
          ),
      ],
      [
        "async then override",
        () =>
          Object.defineProperty(Promise.reject(new Error("sink failed")), THEN, {
            value: async () => {
              throw new Error("second");
            },
          }),
      ],
    ];
    for (const [label, make] of makers) {
      const sink = (): Promise<never> => make();
      const logger = { info: sink, warn: sink, error: sink } as unknown as FsmLogger;
      const runner = guardedRunner(
        c,
        () => {
          throw new Error("boom");
        },
        logger,
      );
      await c.call(label, () => runner.dispatch("kernos:row-1", "GO", { payload: {} }));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    return c.done();
  },

  async "AC4 missing payload"() {
    const c = createCase();
    for (const [label, state, args] of [
      ["AC4.1", "A", []],
      ["AC4.2", "A", [{ payload: undefined }]],
      ["AC4.3", "B", []],
    ] as const) {
      const runner = spyRunner(c, [{ key: "kernos:row-1", state, version: 0 }]);
      await c.call(`${label} dispatch`, () =>
        (runner.dispatch as Dispatch)("kernos:row-1", "GO", ...args),
      );
      await c.call(`${label} dispatchOrThrow`, () =>
        (runner.dispatchOrThrow as Dispatch)("kernos:row-1", "GO", ...args),
      );
    }
    return c.done();
  },

  async "AC4 options"() {
    const c = createCase();
    const runner = spyRunner(c, [{ key: "kernos:row-1", state: "A", version: 0 }]);
    const dispatch = runner.dispatch as Dispatch;
    await c.call("inherited payload", () =>
      dispatch("kernos:row-1", "GO", Object.create({ payload: {} })),
    );
    await c.call("options 5", () => dispatch("kernos:row-1", "GO", 5));
    await c.call("isOwned 1", () => dispatch("kernos:row-1", "GO", { isOwned: 1 }));
    await c.call("NOPE with 5", () => dispatch("kernos:row-1", "NOPE", 5));
    await c.call("NOPE", () => dispatch("kernos:row-1", "NOPE"));
    await c.call("GO with no payload", () => dispatch("kernos:row-1", "GO"));
    await c.call("constructor", () => dispatch("kernos:row-1", "constructor", { payload: {} }));
    return c.done();
  },

  async "AC6 unknown stored state"() {
    const c = createCase();
    for (const [label, state, lose] of [
      ["AC6.1", "Z", undefined],
      ["AC6.2", "A", "Z"],
      ["AC6.3", "Z\r\n[order] Transition committed: A ->(GO)-> B", undefined],
      ["AC6.4", "A", "Z\r\n[order] Transition committed: A ->(GO)-> B"],
    ] as const) {
      const runner = spyRunner(
        c,
        [
          { key: "kernos:row-1", state, version: 0 },
          { key: "rival:row-1", state: "A", version: 0 },
        ],
        { maxAttempts: 2, ...(lose ? { loseFirstWriteTo: lose } : {}) },
      );
      await c.call(label, () => runner.dispatch("kernos:row-1", "GO", { payload: {} }));
    }
    const malformed = createRunner(
      guardedMachine(() => true),
      {
        adapter: {
          load: async () => ({ state: "Z", row: {} }) as never,
          compareAndSet: async () => ({ applied: false as const }),
        },
        effects: { SAVE: () => {} },
        logger: c.logger,
      },
    );
    await c.call("malformed snapshot", () =>
      malformed.dispatch("kernos:row-1", "GO", { payload: {} }),
    );
    return c.done();
  },

  async "AC4.4 null payload"() {
    const c = createCase();
    const runner = createRunner(
      defineMachine({
        name: "nullPayload",
        events: { GO: payload<null>() },
        initial: "A",
        terminal: ["B"],
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      }),
      {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: {}, token: 1, row: {} }),
          compareAndSet: async (input) => {
            c.casInputs.push(safeEncode(input));
            return { applied: true as const, row: {} };
          },
        },
        logger: c.logger,
      },
    );
    await c.call("payload null", () => runner.dispatch("kernos:row-1", "GO", { payload: null }));
    await c.call("no payload", () => (runner.dispatch as Dispatch)("kernos:row-1", "GO"));
    return c.done();
  },

  async "AC14 one commit and one lost write"() {
    const c = createCase();
    const store = createMemoryStore(
      [
        { key: "kernos:row-1", state: "A", version: 7 },
        { key: "rival:row-1", state: "A", version: 7 },
      ],
      c.casInputs,
    );
    const entry = { type: "SAVE" as const, data: { table: "orders" } };
    const winner = intentRunner(c, store, [entry], "B");
    const loser = intentRunner(c, store, [entry], "B", {
      maxAttempts: 1,
      beforeCas: async () => {
        await c.call("winner", () => winner.dispatch("kernos:row-1", "GO", { payload: {} }));
      },
    });
    await c.call("loser", () => loser.dispatch("kernos:row-1", "GO", { payload: {} }));
    return c.done();
  },

  async "AC19 deferred and retried commits"() {
    const c = createCase();
    const seed = () =>
      createMemoryStore([{ key: "kernos:row-1", state: "A", version: 7 }], c.casInputs);
    const deferred = intentRunner(c, seed(), ["SAVE", "SAVE"], "A");
    let run: (() => Promise<void>) | undefined;
    await c.call("AC19.1 deferred", () =>
      deferred.dispatch("kernos:row-1", "GO", {
        payload: {},
        deferEffects: (r) => {
          run = r;
        },
      }),
    );
    await c.call("AC19.1 run", async () => run?.());
    const rolledBack = intentRunner(c, seed(), ["SAVE", "SAVE"], "A");
    await c.call("AC19.2", () =>
      rolledBack.dispatch("kernos:row-1", "GO", { payload: {}, deferEffects: () => {} }),
    );
    const store = seed();
    const competitor = intentRunner(c, store, ["SAVE", "SAVE"], "A");
    const retrying = intentRunner(c, store, ["SAVE", "SAVE"], "A", {
      maxAttempts: 2,
      beforeCas: async () => {
        await c.call("AC19.3 competitor", () =>
          competitor.dispatch("kernos:row-1", "GO", { payload: {} }),
        );
      },
    });
    await c.call("AC19.3 retrying", () => retrying.dispatch("kernos:row-1", "GO", { payload: {} }));
    const twice = intentRunner(c, seed(), ["SAVE", "SAVE"], "A");
    await c.call("AC19.4 first", () => twice.dispatch("kernos:row-1", "GO", { payload: {} }));
    await c.call("AC19.4 second", () => twice.dispatch("kernos:row-1", "GO", { payload: {} }));
    return c.done();
  },
};

/** Runs every case in order and returns their records by case name. */
export const runnerDiagnosticsRecord = async (): Promise<Record<string, CaseRecord>> => {
  const out: Record<string, CaseRecord> = {};
  for (const [name, run] of Object.entries(cases)) out[name] = await run();
  return out;
};
