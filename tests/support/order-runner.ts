/**
 * The `order` machine of FSM-39 and an in-memory adapter for it, with a version token that adds 1
 * on each commit, hooks that act inside `load` and `compareAndSet`, and a logger that records each
 * line. The rows are keyed `<tenant>:<id>`, so `kernos:order-1` and `rival:order-1` never share one.
 */
import { context, defineMachine } from "../../src/index.js";
import {
  type BrainFsmAdapter,
  type CasWriteResult,
  createRunner,
  type FsmLogger,
  type LoadedSnapshot,
} from "../../src/runner/index.js";

export interface OrderCtx {
  readonly tenantId: string;
  readonly orderId: string;
}

export type OrderState = "PENDING" | "CONFIRMED" | "EXPIRED" | "CANCELLED";

export const makeOrder = (correlate?: (ctx: OrderCtx) => object) =>
  defineMachine({
    name: "order",
    context: context<OrderCtx>(),
    events: { CONFIRM: null, EXPIRE: null, CANCEL: null },
    initial: "PENDING",
    terminal: ["EXPIRED", "CANCELLED"],
    transitions: {
      PENDING: {
        CONFIRM: [
          {
            to: "CONFIRMED",
            guard: ({ ctx }) => {
              if (ctx.orderId === "explode") throw new Error("guard exploded");
              return ctx.orderId !== "blocked";
            },
          },
        ],
        EXPIRE: [{ to: "EXPIRED", effects: ["NOTIFY_EXPIRED"] }],
        CANCEL: [
          {
            to: "CANCELLED",
            update: ({ ctx }) => {
              if (ctx.orderId === "badupdate") throw new Error("update exploded");
              return ctx;
            },
          },
        ],
      },
      CONFIRMED: { CANCEL: [{ to: "CANCELLED" }] },
      EXPIRED: {},
      CANCELLED: {},
    },
    correlate: correlate ?? ((ctx) => ({ tenantId: ctx.tenantId, orderId: ctx.orderId })),
  });

export type OrderMachine = ReturnType<typeof makeOrder>;

export interface StoredOrder {
  readonly state: OrderState;
  readonly ctx: OrderCtx;
  readonly version: number;
}

export interface LogLine {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
  readonly meta: Record<string, unknown>;
}

export const recordingLogger = () => {
  const lines: LogLine[] = [];
  const logger: FsmLogger = {
    info: (message, meta) => void lines.push({ level: "info", message, meta: meta ?? {} }),
    warn: (message, meta) => void lines.push({ level: "warn", message, meta: meta ?? {} }),
    error: (message, meta) => void lines.push({ level: "error", message, meta: meta ?? {} }),
  };
  return { lines, logger };
};

export interface StoreHooks {
  /** Runs inside `load` before it reads; `n` counts loads of that key from 1. */
  beforeLoad?: (key: string, n: number) => void | Promise<void>;
  /** Runs inside `compareAndSet` before it compares; `n` counts writes of that key from 1. */
  beforeWrite?: (key: string, n: number) => void | Promise<void>;
  /** When true, a lost write returns no `current` (the adapter cannot read the row back). */
  noCurrent?: boolean;
}

export const orderStore = (rows: Record<string, StoredOrder>, hooks: StoreHooks = {}) => {
  const table = new Map<string, StoredOrder>(Object.entries(rows));
  const loads = new Map<string, number>();
  const writes = new Map<string, number>();
  const count = (m: Map<string, number>, key: string) => {
    const n = (m.get(key) ?? 0) + 1;
    m.set(key, n);
    return n;
  };
  const snapshotOf = (
    row: StoredOrder,
  ): LoadedSnapshot<OrderState, OrderCtx, number, StoredOrder> => ({
    state: row.state,
    ctx: row.ctx,
    token: row.version,
    row,
  });
  const adapter: BrainFsmAdapter<
    OrderState,
    "CONFIRM" | "EXPIRE" | "CANCEL",
    OrderCtx,
    "NOTIFY_EXPIRED",
    string,
    number,
    StoredOrder,
    { CONFIRM: null; EXPIRE: null; CANCEL: null }
  > = {
    async load(key) {
      const n = count(loads, key);
      await hooks.beforeLoad?.(key, n);
      const row = table.get(key);
      return row ? snapshotOf(row) : null;
    },
    async compareAndSet(input): Promise<CasWriteResult<OrderState, OrderCtx, number, StoredOrder>> {
      const n = count(writes, input.key);
      await hooks.beforeWrite?.(input.key, n);
      const row = table.get(input.key);
      if (!row || row.version !== input.token || row.state !== input.from) {
        if (hooks.noCurrent) return { applied: false };
        return { applied: false, current: row ? snapshotOf(row) : null };
      }
      const next: StoredOrder = { state: input.to, ctx: input.nextCtx, version: row.version + 1 };
      table.set(input.key, next);
      return { applied: true, row: next };
    },
  };
  return {
    adapter,
    table,
    loads: (key: string) => loads.get(key) ?? 0,
    writes: (key: string) => writes.get(key) ?? 0,
  };
};

export const pending = (tenantId: string, orderId: string): StoredOrder => ({
  state: "PENDING",
  ctx: { tenantId, orderId },
  version: 1,
});

export const orderRunner = (
  store: ReturnType<typeof orderStore>,
  opts: {
    machine?: OrderMachine;
    logger?: FsmLogger;
    maxAttempts?: number;
    onExpired?: () => void | Promise<void>;
  } = {},
) =>
  createRunner(opts.machine ?? makeOrder(), {
    adapter: store.adapter,
    logger: opts.logger,
    maxAttempts: opts.maxAttempts,
    effects: { NOTIFY_EXPIRED: async () => opts.onExpired?.() },
  });
