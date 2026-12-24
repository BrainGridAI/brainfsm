import { describe, expect, it } from "vitest";
import {
  type CancelHooks,
  cancelOrder,
  createStore as createOrderStore,
  type Store as OrderStore,
} from "../../docs/examples/order-cancel-all.js";
import { deadlines, replay } from "../../src/flow/index.js";
import { context, defineMachine, payload, UpdateFaultError } from "../../src/index.js";
import { createRunner, type FsmLogger } from "../../src/runner/index.js";
import { encode, fixtureSection } from "../support/results-recorder.js";
import { runnerDiagnosticsRecord } from "../support/runner-diagnostics-calls.js";

interface PaymentCtx {
  readonly attempts: number;
  readonly amount: number;
}

interface Row {
  readonly key: string;
  readonly state: string;
  readonly ctx: unknown;
  readonly version: number;
  readonly log: readonly { readonly event: string; readonly payload: unknown }[];
}

/**
 * An in-memory store with a version token per row. `compareAndSet` writes the state, the next
 * context, and the event with its payload in one step, and records every input it gets.
 */
const createStore = (rows: readonly Omit<Row, "log" | "version">[], returnCurrent = false) => {
  const table = new Map<string, Row>(
    rows.map((r) => [r.key, { ...r, version: 1, log: [] }] as const),
  );
  const casInputs: Record<string, unknown>[] = [];
  const beforeWrite: Array<(key: string) => void> = [];
  const adapter = {
    async load(key: string) {
      const row = table.get(key);
      return row
        ? { state: row.state as never, ctx: row.ctx as never, token: row.version, row }
        : null;
    },
    async compareAndSet(input: Record<string, unknown>) {
      casInputs.push(input);
      const key = input.key as string;
      beforeWrite.shift()?.(key);
      const row = table.get(key);
      if (!row) return { applied: false as const, current: null };
      if (row.state !== input.from || row.version !== input.token) {
        if (!returnCurrent) return { applied: false as const };
        return {
          applied: false as const,
          current: { state: row.state as never, ctx: row.ctx as never, token: row.version, row },
        };
      }
      const next: Row = {
        ...row,
        state: input.to as string,
        ctx: "nextCtx" in input ? input.nextCtx : row.ctx,
        version: row.version + 1,
        log: [...row.log, { event: input.event as string, payload: input.payload }],
      };
      table.set(key, next);
      return { applied: true as const, row: next };
    },
  };
  return { table, adapter, casInputs, beforeWrite };
};

const createLogSink = () => {
  const records: Array<{ level: string; message: string; meta: unknown }> = [];
  const logger: FsmLogger = {
    info: (message, meta) => records.push({ level: "info", message, meta }),
    warn: (message, meta) => records.push({ level: "warn", message, meta }),
    error: (message, meta) => records.push({ level: "error", message, meta }),
  };
  return { records, logger };
};

/** The plan's payment machine with its updates removed: the 0.2.0 shape of the same graph. */
const paymentWithoutUpdates = defineMachine({
  name: "payment",
  context: context<PaymentCtx>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [{ id: "authorize", to: "AUTHORIZED", effects: ["NOTIFY"] }],
      DECLINE: [
        {
          id: "retry",
          to: "PENDING",
          guard: ({ ctx }) => {
            if (ctx.amount < 0) throw new Error("bad amount");
            return ctx.attempts < 2;
          },
        },
        { id: "give-up", to: "FAILED" },
      ],
      TIMEOUT: [{ to: "FAILED" }],
    },
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
    CAPTURED: {},
    FAILED: {},
  },
  correlate: (ctx) => ({ attempts: ctx.attempts }),
});

/** Runner calls of every outcome on a machine with no update, as the 0.2.0 runner gives them. */
const runnerRecord = async () => {
  const store = createStore([
    { key: "kernos:pay-1", state: "PENDING", ctx: { attempts: 0, amount: 0 } },
    { key: "kernos:pay-2", state: "PENDING", ctx: { attempts: 0, amount: -1 } },
    { key: "kernos:pay-3", state: "ARCHIVED", ctx: { attempts: 0, amount: 0 } },
    { key: "rival:pay-1", state: "PENDING", ctx: { attempts: 0, amount: 0 } },
  ]);
  const { records, logger } = createLogSink();
  const handled: unknown[] = [];
  const runner = createRunner(paymentWithoutUpdates, {
    adapter: store.adapter as never,
    logger,
    effects: {
      NOTIFY: (input) => {
        handled.push({ effect: "NOTIFY", ...input });
      },
      RECEIPT: (input) => {
        handled.push({ effect: "RECEIPT", ...input });
        throw new Error("printer down");
      },
    },
  });
  const steps: Array<[string, () => Promise<unknown>]> = [
    ["decline", () => runner.dispatch("kernos:pay-1", "DECLINE")],
    [
      "authorize",
      () => runner.dispatch("kernos:pay-1", "AUTHORIZE", { payload: { amount: 4200 } }),
    ],
    ["capture", () => runner.dispatch("kernos:pay-1", "CAPTURE")],
    ["captureThrow", () => runner.dispatchOrThrow("kernos:pay-1", "CAPTURE")],
    ["fault", () => runner.dispatch("kernos:pay-2", "DECLINE")],
    ["faultThrow", () => runner.dispatchOrThrow("kernos:pay-2", "DECLINE")],
    ["missing", () => runner.dispatch("kernos:pay-2", "AUTHORIZE" as never)],
    ["unknownEvent", () => runner.dispatch("kernos:pay-2", "REFUND" as never)],
    ["unknownState", () => runner.dispatch("kernos:pay-3", "DECLINE")],
    ["notFound", () => runner.dispatch("kernos:pay-9", "DECLINE")],
    ["noEdgeThrow", () => runner.dispatchOrThrow("rival:pay-1", "CAPTURE")],
  ];
  const results: Record<string, unknown> = {};
  for (const [name, step] of steps) {
    try {
      results[name] = { returned: encode(await step()) };
    } catch (error) {
      results[name] = { threw: encode(error) };
    }
  }
  return {
    results,
    logs: encode(records),
    casInputs: encode(store.casInputs),
    handled: encode(handled),
  };
};

/** The runner output that a 0.3.0 runner gives, and the recorded 0.2.0 one. */
interface RunnerOutput {
  results?: Record<string, unknown>;
  calls?: Record<string, unknown>;
  logs: unknown;
  casInputs: unknown;
  handled: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Compares a 0.3.0 runner output with the recorded 0.2.0 one (R3, R10). Each success,
 * compareAndSet input and handler input must have `nextCtx` at its top level, and equal the
 * recorded value without it. Each failure and each thrown error must have no `nextCtx` at any
 * depth, and equal the recorded value as it is. Log records are equal as they are.
 */
const expectRecordedPlusNextCtx = (actual: RunnerOutput, recorded: RunnerOutput, where: string) => {
  const withNext = (v: unknown, label: string) => {
    expect(isRecord(v) && Object.hasOwn(v, "nextCtx"), `${label}: has nextCtx`).toBe(true);
    const { nextCtx: _drop, ...rest } = v as Record<string, unknown>;
    return rest;
  };
  const calls = (actual.results ?? actual.calls) as Record<string, Record<string, unknown>>;
  const recordedCalls = (recorded.results ?? recorded.calls) as Record<string, unknown>;
  expect(Object.keys(calls).sort(), where).toEqual(Object.keys(recordedCalls).sort());
  for (const [label, outcome] of Object.entries(calls)) {
    const returned = outcome.returned;
    if (isRecord(returned) && returned.ok === true) {
      expect({ returned: withNext(returned, `${where} ${label}`) }, `${where} ${label}`).toEqual(
        recordedCalls[label],
      );
    } else {
      expect(JSON.stringify(outcome), `${where} ${label}: no nextCtx`).not.toContain('"nextCtx"');
      expect(outcome, `${where} ${label}`).toEqual(recordedCalls[label]);
    }
  }
  expect(actual.logs, `${where} logs`).toEqual(recorded.logs);
  const inputs = actual.casInputs as unknown[];
  expect(
    inputs.map((v, i) => withNext(v, `${where} compareAndSet input ${i}`)),
    `${where} compareAndSet inputs`,
  ).toEqual(recorded.casInputs);
  const handled = actual.handled as unknown[];
  expect(
    handled.map((v, i) => withNext(v, `${where} handler input ${i}`)),
    `${where} handler inputs`,
  ).toEqual(recorded.handled);
};

/**
 * The one change of FSM-39 R5 to a recorded 0.2.0 run: a last lost write with no `current` now
 * loads the row one time, so its `Transition conflict exhausted` line names the state of the
 * loaded row (the winner moved it to "B"), not the state the loser read. Every other field and
 * every other record stays as recorded.
 */
const withReloadOfFsm39 = (name: string, recorded: RunnerOutput): RunnerOutput => {
  if (name !== "AC14 one commit and one lost write") return recorded;
  const logs = (recorded.logs as Array<{ message: string; meta: Record<string, unknown> }>).map(
    (line) =>
      line.message.endsWith("Transition conflict exhausted")
        ? { ...line, meta: { ...line.meta, from: "B" } }
        : line,
  );
  return { ...recorded, logs };
};

describe("FSM-27 R10: the runner keeps its 0.2.0 results for a machine with no update", () => {
  it("FSM-27 AC16.runner: results, errors, logs and compareAndSet inputs equal 0.2.0 plus nextCtx", async () => {
    const actual = await runnerRecord();
    const recorded = fixtureSection("runner", actual) as typeof actual;
    expect(recorded, "run with BRAINFSM_RECORD=1 on 0.2.0 to record").toBeDefined();
    expectRecordedPlusNextCtx(actual, recorded, "payment");
  });

  it("FSM-27 AC16.runner: the runner calls of runner-diagnostics equal 0.2.0 plus nextCtx (FND34)", async () => {
    const actual = await runnerDiagnosticsRecord();
    const recorded = fixtureSection("runnerDiagnostics", actual) as typeof actual | undefined;
    expect(recorded, "run with BRAINFSM_RECORD=1 on 0.2.0 to record").toBeDefined();
    if (!recorded) return;
    expect(Object.keys(actual)).toEqual(Object.keys(recorded));
    for (const [name, record] of Object.entries(actual)) {
      expectRecordedPlusNextCtx(
        record,
        withReloadOfFsm39(name, recorded[name] as RunnerOutput),
        name,
      );
    }
  });

  it("FSM-27 AC16.runner: a failure that carries nextCtx fails the comparison (FND35)", () => {
    const recorded: RunnerOutput = {
      results: { fault: { returned: { ok: false, reason: "GUARD_FAULT" } } },
      logs: [],
      casInputs: [],
      handled: [],
    };
    const leaked: RunnerOutput = {
      ...recorded,
      results: { fault: { returned: { ok: false, reason: "GUARD_FAULT", nextCtx: {} } } },
    };
    const nested: RunnerOutput = {
      ...recorded,
      results: {
        fault: { threw: { $error: "GuardFaultError", fields: { nextCtx: {} } } },
      },
    };
    expect(() => expectRecordedPlusNextCtx(recorded, recorded, "control")).not.toThrow();
    expect(() => expectRecordedPlusNextCtx(leaked, recorded, "leaked")).toThrow(/no nextCtx/);
    expect(() => expectRecordedPlusNextCtx(nested, recorded, "nested")).toThrow(/no nextCtx/);
  });
});

describe("FSM-27 R3: the runner hands on the loaded context when a branch has no update", () => {
  it("FSM-27 AC16.runner: each compareAndSet and handler gets nextCtx as the loaded ctx itself", async () => {
    const loaded = { attempts: 0, amount: 0 };
    const store = createStore([{ key: "kernos:pay-1", state: "PENDING", ctx: loaded }]);
    const handled: Array<{ ctx: unknown; nextCtx: unknown }> = [];
    const runner = createRunner(paymentWithoutUpdates, {
      adapter: store.adapter as never,
      effects: {
        NOTIFY: ({ ctx, nextCtx }) => {
          handled.push({ ctx, nextCtx });
        },
        RECEIPT: () => {},
      },
    });
    const result = await runner.dispatch("kernos:pay-1", "AUTHORIZE", { payload: { amount: 1 } });
    expect(result.ok && result.nextCtx).toBe(loaded);
    expect(store.casInputs[0]?.nextCtx).toBe(loaded);
    expect(store.casInputs[0]?.ctx).toBe(loaded);
    expect(handled).toEqual([{ ctx: loaded, nextCtx: loaded }]);
    expect(handled[0]?.nextCtx).toBe(loaded);
  });
});

/** The plan's payment machine, with the update of "retry" replaced when one is given. */
const paymentWith = (retryUpdate?: (input: { ctx: PaymentCtx }) => PaymentCtx | null) =>
  defineMachine({
    name: "payment",
    context: context<PaymentCtx>(),
    events: {
      AUTHORIZE: payload<{ amount: number }>(),
      DECLINE: null,
      CAPTURE: null,
      TIMEOUT: null,
    },
    initial: "PENDING",
    terminal: ["CAPTURED", "FAILED"],
    transitions: {
      PENDING: {
        AUTHORIZE: [
          {
            id: "authorize",
            to: "AUTHORIZED",
            update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }),
            effects: ["NOTIFY"],
          },
        ],
        DECLINE: [
          {
            id: "retry",
            to: "PENDING",
            guard: ({ ctx }) => ctx.attempts < 2,
            update: (retryUpdate ??
              (({ ctx }) => ({ ...ctx, attempts: ctx.attempts + 1 }))) as (input: {
              ctx: PaymentCtx;
            }) => PaymentCtx,
          },
          { id: "give-up", to: "FAILED" },
        ],
        TIMEOUT: [{ to: "FAILED" }],
      },
      AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
      CAPTURED: {},
      FAILED: {},
    },
    correlate: () => ({ paymentId: "pay-1" }),
  });

const freshRows = () => [
  { key: "kernos:pay-1", state: "PENDING", ctx: { attempts: 0, amount: 0 } },
  { key: "rival:pay-1", state: "PENDING", ctx: { attempts: 0, amount: 0 } },
];

/** A second writer that commits DECLINE on the row before the next compareAndSet checks it. */
const secondWriterDeclines = (store: ReturnType<typeof createStore>) => {
  store.beforeWrite.push((key) => {
    const row = store.table.get(key) as Row;
    const ctx = row.ctx as PaymentCtx;
    store.table.set(key, {
      ...row,
      ctx: { ...ctx, attempts: ctx.attempts + 1 },
      version: row.version + 1,
    });
  });
};

describe("FSM-27 R3: write and hand on the next context in the runner", () => {
  const rows: Array<{
    race: string;
    returnCurrent: boolean;
    raced: boolean;
    update?: (input: { ctx: PaymentCtx }) => PaymentCtx | null;
    loaded: PaymentCtx;
    next: PaymentCtx | null;
    tries: number;
  }> = [
    {
      race: "no other writer",
      returnCurrent: false,
      raced: false,
      loaded: { attempts: 0, amount: 0 },
      next: { attempts: 1, amount: 0 },
      tries: 1,
    },
    {
      race: "a second writer commits DECLINE first, and the lost write returns no current snapshot",
      returnCurrent: false,
      raced: true,
      loaded: { attempts: 1, amount: 0 },
      next: { attempts: 2, amount: 0 },
      tries: 2,
    },
    {
      race: "a second writer commits DECLINE first, and the lost write returns the current snapshot",
      returnCurrent: true,
      raced: true,
      loaded: { attempts: 1, amount: 0 },
      next: { attempts: 2, amount: 0 },
      tries: 2,
    },
    {
      race: 'the update of "retry" returns null',
      returnCurrent: false,
      raced: false,
      update: () => null,
      loaded: { attempts: 0, amount: 0 },
      next: null,
      tries: 1,
    },
  ];

  rows.forEach((row, i) => {
    it(`FSM-27 AC4.${i + 1}: ${row.race}`, async () => {
      const store = createStore(freshRows(), row.returnCurrent);
      if (row.raced) secondWriterDeclines(store);
      const runner = createRunner(paymentWith(row.update), {
        adapter: store.adapter as never,
        maxAttempts: 2,
        effects: { NOTIFY: () => {}, RECEIPT: () => {} },
      });
      const result = await runner.dispatch("kernos:pay-1", "DECLINE");
      expect(result).toMatchObject({ ok: true, attempts: row.tries });
      expect(result.ok && result.nextCtx).toEqual(row.next);
      const applied = store.casInputs.at(-1);
      expect(store.casInputs).toHaveLength(row.tries);
      expect(applied?.ctx).toEqual(row.loaded);
      expect(applied?.nextCtx).toEqual(row.next);
      expect(store.table.get("kernos:pay-1")?.ctx).toEqual(row.next);
      expect(store.table.get("rival:pay-1")?.ctx).toEqual({ attempts: 0, amount: 0 });
    });
  });
});

describe("FSM-27 R3: every handler path gets the next context", () => {
  const ctx0 = { attempts: 0, amount: 0 };
  const next = { attempts: 0, amount: 4200 };
  const rows = [
    "with inline effects",
    "with deferEffects",
    "with inline effects and a NOTIFY that throws",
  ];

  rows.forEach((how, i) => {
    it(`FSM-27 AC22.${i + 1}: ${how}`, async () => {
      const store = createStore([{ key: "kernos:pay-1", state: "PENDING", ctx: ctx0 }]);
      const handled: Array<{ ctx: unknown; nextCtx: unknown }> = [];
      const runner = createRunner(paymentWith(), {
        adapter: store.adapter as never,
        effects: {
          NOTIFY: ({ ctx, nextCtx }) => {
            handled.push({ ctx, nextCtx });
            if (i === 2) throw new Error("mailer down");
          },
          RECEIPT: () => {},
        },
      });
      const staged: Array<() => Promise<void>> = [];
      const result = await runner.dispatch("kernos:pay-1", "AUTHORIZE", {
        payload: { amount: 4200 },
        ...(i === 1 ? { deferEffects: (run: () => Promise<void>) => void staged.push(run) } : {}),
      });
      for (const run of staged) await run();
      expect(handled).toEqual([{ ctx: ctx0, nextCtx: next }]);
      expect(result).toMatchObject({ ok: true, nextCtx: next });
      if (i === 2) {
        expect(result.ok && result.effectErrors.map((f) => f.effect)).toEqual(["NOTIFY"]);
      }
    });
  });
});

describe("FSM-27 R7: write nothing and log once on an update fault", () => {
  const rows = [
    { when: "always", onlyAfterRace: false },
    {
      when: "only on a context with attempts 1, after a second writer commits DECLINE first",
      onlyAfterRace: true,
    },
  ];

  rows.forEach((row, i) => {
    it(`FSM-27 AC5.${i + 1}: an update that throws ${row.when}`, async () => {
      const boom = new Error("boom");
      const store = createStore(freshRows());
      if (row.onlyAfterRace) secondWriterDeclines(store);
      const { records, logger } = createLogSink();
      let handlers = 0;
      const runner = createRunner(
        paymentWith(({ ctx }) => {
          if (!row.onlyAfterRace || ctx.attempts === 1) throw boom;
          return { ...ctx, attempts: ctx.attempts + 1 };
        }),
        {
          adapter: store.adapter as never,
          maxAttempts: 2,
          logger,
          effects: {
            NOTIFY: () => {
              handlers += 1;
            },
            RECEIPT: () => {},
          },
        },
      );
      const casBefore = store.casInputs.length;
      const result = await runner.dispatch("kernos:pay-1", "DECLINE");
      expect(result).toMatchObject({
        ok: false,
        reason: "UPDATE_FAULT",
        rule: "PENDING:DECLINE:retry",
        branch: 0,
      });
      expect(result.ok === false && result.reason === "UPDATE_FAULT" && result.cause).toBe(boom);
      // The lost write of the raced run is the only compareAndSet: the faulting attempt made none.
      expect(store.casInputs.length - casBefore).toBe(row.onlyAfterRace ? 1 : 0);
      expect(store.table.get("kernos:pay-1")?.log).toEqual([]);
      expect(handlers).toBe(0);
      expect(records.filter((r) => r.message.includes("Transition committed"))).toEqual([]);
      const faults = records.filter((r) => r.message === "[payment] Transition update fault");
      expect(faults).toHaveLength(1);
      expect(faults[0]?.level).toBe("error");
      expect(faults[0]?.meta).toMatchObject({
        rule: "PENDING:DECLINE:retry",
        branch: 0,
        paymentId: "pay-1",
      });
      // `attempts` is the runner's attempt count, never the context field of the same name.
      expect(faults[0]?.meta).toMatchObject({ attempts: row.onlyAfterRace ? 2 : 1 });
      const metaKeys = Object.keys(faults[0]?.meta as object);
      for (const k of ["ctx", "nextCtx", "payload", "amount"]) {
        expect(metaKeys).not.toContain(k);
      }
      const thrown = await runner.dispatchOrThrow("kernos:pay-1", "DECLINE").catch((e) => e);
      expect(thrown).toBeInstanceOf(UpdateFaultError);
      expect((thrown as UpdateFaultError).cause).toBe(boom);
      expect(((thrown as UpdateFaultError).cause as Error).message).toBe("boom");
      expect(store.table.get("rival:pay-1")?.ctx).toEqual({ attempts: 0, amount: 0 });
    });
  });
});

describe("FSM-27 R4: a replay of what the runner committed gives the stored context", () => {
  it("FSM-27 AC8: replaying the stored events of kernos:pay-1 gives CAPTURED and the stored ctx", async () => {
    const fresh = { attempts: 0, amount: 0 };
    const store = createStore([
      { key: "kernos:pay-1", state: "PENDING", ctx: fresh },
      { key: "rival:pay-1", state: "PENDING", ctx: fresh },
    ]);
    const ran: string[] = [];
    const machine = paymentWith();
    const runner = createRunner(machine, {
      adapter: store.adapter as never,
      effects: {
        NOTIFY: () => {
          ran.push("NOTIFY");
        },
        RECEIPT: () => {
          ran.push("RECEIPT");
        },
      },
    });
    await runner.dispatchOrThrow("kernos:pay-1", "DECLINE");
    await runner.dispatchOrThrow("kernos:pay-1", "AUTHORIZE", { payload: { amount: 4200 } });
    await runner.dispatchOrThrow("kernos:pay-1", "CAPTURE");
    expect(ran).toEqual(["NOTIFY", "RECEIPT"]);

    const row = store.table.get("kernos:pay-1") as Row;
    const result = replay(machine, { state: "PENDING", ctx: fresh }, row.log as never);
    expect(result).toMatchObject({ ok: true, state: "CAPTURED" });
    expect(result.ctx).toEqual(row.ctx);
    expect(row.ctx).toEqual({ attempts: 1, amount: 4200 });
    expect(ran).toEqual(["NOTIFY", "RECEIPT"]);
    expect(store.table.get("rival:pay-1")?.log).toEqual([]);
  });
});

describe("FSM-27 R5: the host writes all subjects or none in one transaction", () => {
  const rows = (l2: string) => [
    { tenantId: "kernos", id: "o-1", status: "OPEN", version: 1 },
    { tenantId: "kernos", id: "o-2", status: "OPEN", version: 1 },
    { tenantId: "kernos", id: "l-1", status: "PICKING", version: 1, orderId: "o-1" },
    { tenantId: "kernos", id: "l-2", status: l2, version: 1, orderId: "o-1" },
    { tenantId: "rival", id: "o-1", status: "OPEN", version: 1 },
    { tenantId: "rival", id: "l-1", status: "PICKING", version: 1, orderId: "o-1" },
  ];
  const statuses = (store: OrderStore) =>
    ["o-1", "l-1", "l-2"].map((id) => store.read("kernos", id)?.status);

  const cases: Array<{
    name: string;
    l2: string;
    hooks: (store: OrderStore) => CancelHooks;
    after: string[];
    commits: number;
  }> = [
    {
      name: "nothing else happens",
      l2: "PICKING",
      hooks: () => ({}),
      after: ["CANCELLED", "CANCELLED", "CANCELLED"],
      commits: 1,
    },
    {
      name: "l-2 is SHIPPED",
      l2: "SHIPPED",
      hooks: () => ({}),
      after: ["OPEN", "PICKING", "SHIPPED"],
      commits: 0,
    },
    {
      name: "another writer ships kernos l-2 after the check and before the write",
      l2: "PICKING",
      hooks: (store) => ({
        afterCheck: () => {
          store.set({
            tenantId: "kernos",
            id: "l-2",
            status: "SHIPPED",
            version: 2,
            orderId: "o-1",
          });
        },
      }),
      after: ["OPEN", "PICKING", "SHIPPED"],
      commits: 0,
    },
    {
      name: "the write of the second row throws",
      l2: "PICKING",
      hooks: () => ({
        beforeWrite: (row) => {
          if (row.id === "l-1") throw new Error("disk full");
        },
      }),
      after: ["OPEN", "PICKING", "PICKING"],
      commits: 0,
    },
    {
      name: "another writer adds the line kernos l-3 after the check",
      l2: "PICKING",
      hooks: (store) => ({
        afterCheck: () => store.addLine("kernos", "l-3", "o-1"),
      }),
      after: ["OPEN", "PICKING", "PICKING"],
      commits: 0,
    },
    {
      // FND48: the writer changes the stored row object itself, not a copy of it.
      name: "another writer ships l-1 in place after the check",
      l2: "PICKING",
      hooks: (store) => ({
        afterCheck: () => {
          const line = store.read("kernos", "l-1") as { status: string; version: number };
          line.status = "SHIPPED";
          line.version += 1;
        },
      }),
      after: ["OPEN", "SHIPPED", "PICKING"],
      commits: 0,
    },
    {
      // FND55: a second insert of l-1, for another order, is refused before the store changes.
      name: "another writer inserts kernos l-1 again for the order o-2 after the check",
      l2: "PICKING",
      hooks: (store) => ({
        afterCheck: () => store.addLine("kernos", "l-1", "o-2"),
      }),
      after: ["OPEN", "PICKING", "PICKING"],
      commits: 0,
    },
  ];

  cases.forEach((c, i) => {
    it(`FSM-27 AC10.${i + 1}: ${c.name}`, () => {
      const store = createOrderStore(rows(c.l2));
      const run = () => cancelOrder(store, "kernos", "o-1", c.hooks(store));
      if (c.commits === 0 && c.l2 === "PICKING") expect(run).toThrowError(Error);
      else run();
      expect(statuses(store)).toEqual(c.after);
      expect(store.commits()).toBe(c.commits);
      expect(store.read("kernos", "l-1")?.orderId).toBe("o-1");
      expect(store.read("rival", "o-1")?.status).toBe("OPEN");
      expect(store.read("rival", "l-1")?.status).toBe("PICKING");
    });
  });

  it("FSM-27 AC10: a refused check returns the subject that refused, and writes nothing", () => {
    const store = createOrderStore(rows("SHIPPED"));
    expect(cancelOrder(store, "kernos", "o-1")).toMatchObject({
      ok: false,
      at: 2,
      key: "l-2",
      failure: { reason: "NO_TRANSITION" },
    });
  });

  it("FSM-27 AC10: a tenant whose id starts with another tenant's id keeps its rows (FND14)", () => {
    const store = createOrderStore([
      ...rows("PICKING"),
      { tenantId: "kernos:west", id: "l-1", status: "PICKING", version: 1, orderId: "o-1" },
      { tenantId: "kernos:west", id: "o-1", status: "OPEN", version: 1 },
    ]);
    expect(cancelOrder(store, "kernos", "o-1")).toMatchObject({ ok: true });
    expect(statuses(store)).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
    expect(store.read("kernos:west", "l-1")?.status).toBe("PICKING");
    expect(store.read("kernos:west", "o-1")?.status).toBe("OPEN");
    expect(cancelOrder(store, "kernos", "west:o-1")).toBeUndefined();
  });

  it("FSM-27 AC10: a line added during the write rolls the transaction back and stays (FND15)", () => {
    const store = createOrderStore(rows("PICKING"));
    const run = () =>
      cancelOrder(store, "kernos", "o-1", {
        beforeWrite: (row) => {
          if (row.id === "l-1") store.addLine("kernos", "l-3", "o-1");
        },
      });
    expect(run).toThrowError(Error);
    expect(statuses(store)).toEqual(["OPEN", "PICKING", "PICKING"]);
    expect(store.read("kernos", "l-3")?.status).toBe("PICKING");
    expect(store.commits()).toBe(0);
  });
});

describe("FSM-27 R6: the host fires the due event through the runner", () => {
  const table = deadlines(paymentWith(), { PENDING: { after: 1_800_000, send: "TIMEOUT" } });
  const pending = { attempts: 0, amount: 0 };
  const setRow = (store: ReturnType<typeof createStore>, state: string, version: number, log = 0) =>
    store.table.set("kernos:pay-1", {
      key: "kernos:pay-1",
      state,
      ctx: pending,
      version,
      log: Array.from({ length: log }, () => ({ event: "TIMEOUT", payload: undefined })),
    });
  const timeouts = (store: ReturnType<typeof createStore>) =>
    (store.table.get("kernos:pay-1") as Row).log.filter((l) => l.event === "TIMEOUT").length;

  const cases: Array<{
    now: string;
    arrange: (store: ReturnType<typeof createStore>) => void;
    noToken?: boolean;
    result: Record<string, unknown>;
    after: string;
    applied?: number;
  }> = [
    {
      now: 'in "PENDING" at token 3',
      arrange: (s) => setRow(s, "PENDING", 3),
      result: { ok: true, to: "FAILED" },
      after: "FAILED",
      applied: 1,
    },
    {
      now: 'in "AUTHORIZED" at token 4',
      arrange: (s) => setRow(s, "AUTHORIZED", 4),
      result: { ok: false, reason: "OWNERSHIP_LOST" },
      after: "AUTHORIZED",
      applied: 0,
    },
    {
      now: 'in "PENDING" at token 5 (left and came back)',
      arrange: (s) => setRow(s, "PENDING", 5),
      result: { ok: false, reason: "OWNERSHIP_LOST" },
      after: "PENDING",
      applied: 0,
    },
    {
      now: 'in "PENDING" at token 3, and a second worker at token 3 commits first',
      arrange: (s) => {
        setRow(s, "PENDING", 3);
        s.beforeWrite.push(() => setRow(s, "FAILED", 4, 1));
      },
      result: { ok: false, reason: "OWNERSHIP_LOST" },
      after: "FAILED",
      applied: 1,
    },
    {
      now: 'in "FAILED" at token 4, after this same observation committed and its answer was lost',
      arrange: (s) => setRow(s, "FAILED", 4, 1),
      result: { ok: false, reason: "OWNERSHIP_LOST" },
      after: "FAILED",
      applied: 1,
    },
    {
      now: 'in "PENDING" with no token, observed with no token',
      arrange: (s) => setRow(s, "PENDING", 3),
      noToken: true,
      result: { ok: false, reason: "OWNERSHIP_LOST" },
      after: "PENDING",
      applied: 0,
    },
  ];

  cases.forEach((c, i) => {
    it(`FSM-27 AC13.${i + 1}: the row is ${c.now}`, async () => {
      const store = createStore([
        { key: "kernos:pay-1", state: "PENDING", ctx: pending },
        { key: "rival:pay-1", state: "PENDING", ctx: pending },
      ]);
      c.arrange(store);
      const observedToken = c.noToken ? undefined : 3;
      const adapter = c.noToken
        ? {
            ...store.adapter,
            load: async (key: string) => {
              const s = await store.adapter.load(key);
              return s && { state: s.state, ctx: s.ctx, row: s.row };
            },
          }
        : store.adapter;
      const runner = createRunner(paymentWith(), {
        adapter: adapter as never,
        maxAttempts: 2,
        effects: { NOTIFY: () => {}, RECEIPT: () => {} },
      });
      const event = table.due("PENDING", 0, 1_800_000);
      expect(event).toBe("TIMEOUT");
      const result = await runner.dispatch("kernos:pay-1", event as "TIMEOUT", {
        isOwned: (snapshot) => snapshot.token !== undefined && snapshot.token === observedToken,
      });
      expect(result).toMatchObject(c.result);
      expect(store.table.get("kernos:pay-1")?.state).toBe(c.after);
      expect(timeouts(store)).toBe(c.applied);
      expect(store.table.get("rival:pay-1")?.state).toBe("PENDING");
    });
  });
});

describe("FSM-27 RR1 fixes: an inherited nextCtx is never an update", () => {
  it("FSM-27 AC4: an inherited Object.prototype.nextCtx does not replace the loaded context (FND17)", async () => {
    const loaded = { attempts: 2, amount: 0 };
    const store = createStore([{ key: "kernos:pay-1", state: "PENDING", ctx: loaded }]);
    const runner = createRunner(paymentWithoutUpdates, {
      adapter: store.adapter as never,
      effects: { NOTIFY: () => {}, RECEIPT: () => {} },
    });
    Object.defineProperty(Object.prototype, "nextCtx", { configurable: true, value: null });
    try {
      const result = await runner.dispatch("kernos:pay-1", "TIMEOUT");
      expect(result.ok && result.nextCtx).toBe(loaded);
      expect(store.casInputs[0]?.nextCtx).toBe(loaded);
      expect(store.table.get("kernos:pay-1")?.ctx).toBe(loaded);
    } finally {
      delete (Object.prototype as { nextCtx?: unknown }).nextCtx;
    }
  });
});
