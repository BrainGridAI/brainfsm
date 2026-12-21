import { describe, expect, it } from "vitest";
import { context, defineMachine, payload } from "../../src/index.js";
import { createRunner, type FsmLogger } from "../../src/runner/index.js";
import { encode, fixtureSection } from "../fixtures/results-recorder.js";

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
const createStore = (rows: readonly Omit<Row, "log" | "version">[]) => {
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
      if (row.state !== input.from || row.version !== input.token)
        return { applied: false as const };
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

/** Drops the new `nextCtx` field (R3) so a 0.3.0 runner output compares with 0.2.0. */
const withoutNextCtx = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(withoutNextCtx);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== "nextCtx") out[k] = withoutNextCtx(x);
    return out;
  }
  return v;
};

describe("FSM-27 R10: the runner keeps its 0.2.0 results for a machine with no update", () => {
  it("FSM-27 AC16.runner: results, errors, logs and compareAndSet inputs equal 0.2.0 plus nextCtx", async () => {
    const actual = await runnerRecord();
    const recorded = fixtureSection("runner", actual) as typeof actual;
    expect(recorded, "run with BRAINFSM_RECORD=1 on 0.2.0 to record").toBeDefined();
    expect(withoutNextCtx(actual.results)).toEqual(recorded.results);
    expect(actual.logs).toEqual(recorded.logs);
    expect(withoutNextCtx(actual.casInputs)).toEqual(recorded.casInputs);
    expect(withoutNextCtx(actual.handled)).toEqual(recorded.handled);
  });
});
