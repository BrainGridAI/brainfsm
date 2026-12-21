/**
 * Worked example for `subject` and `transitionAll` of `brainfsm` 0.3.0: cancel an order and each of
 * its lines in one transaction, or none of them.
 *
 * Each `// #region <name>` block is copied word for word into docs/api.md under
 * `<!-- example: <name> -->`, and the test suite runs this file. Apps import from
 * "@braingrid/brainfsm" and "@braingrid/brainfsm/flow"; this file imports the sources so the tests
 * run this tree.
 */
import { subject, transitionAll } from "../../src/flow/index.js";
import { defineMachine } from "../../src/index.js";

// #region order and line machines
export const order = defineMachine({
  name: "order",
  events: { CANCEL: null },
  initial: "OPEN",
  terminal: ["CANCELLED"],
  transitions: { OPEN: { CANCEL: [{ to: "CANCELLED" }] }, CANCELLED: {} },
});

export const orderLine = defineMachine({
  name: "orderLine",
  events: { CANCEL: null },
  initial: "PICKING",
  terminal: ["SHIPPED", "CANCELLED"],
  transitions: {
    PICKING: { CANCEL: [{ to: "CANCELLED" }] },
    SHIPPED: {},
    CANCELLED: {},
  },
});
// #endregion

/** One stored row: its tenant and id, its status, and a version that each write adds 1 to. */
export interface StoredRow {
  readonly tenantId: string;
  readonly id: string;
  readonly status: string;
  readonly version: number;
  /** The order a line belongs to; absent on an order. */
  readonly orderId?: string;
  /** The row's context, written from `nextCtx` when a branch has an `update`. */
  readonly ctx?: unknown;
}

/** The key of a row: an injective encoding of the tenant and the id, never a joined string. */
export const rowKey = (tenantId: string, id: string) => JSON.stringify([tenantId, id]);

/**
 * A small in-memory store with transactions, in place of a database for this example. Adding a
 * line adds 1 to its order's version, so a check made before the new line no longer matches.
 */
export const createStore = (rows: readonly StoredRow[]) => {
  const table = new Map(rows.map((row) => [rowKey(row.tenantId, row.id), row] as const));
  let commits = 0;
  const read = (tenantId: string, id: string) => table.get(rowKey(tenantId, id));
  return {
    commits: () => commits,
    read,
    /** Writes a row at once, as another writer outside the transaction does. */
    set: (row: StoredRow) => table.set(rowKey(row.tenantId, row.id), row),
    /** The lines of one order of one tenant, matched on the stored tenant and order ids. */
    linesOf: (tenantId: string, orderId: string) =>
      [...table.values()].filter((row) => row.tenantId === tenantId && row.orderId === orderId),
    /** Inserts a new line, as a database insert with a primary key does: an id in use is refused. */
    addLine(tenantId: string, id: string, orderId: string) {
      const o = read(tenantId, orderId);
      if (!o) throw new Error(`no order ${rowKey(tenantId, orderId)}`);
      if (table.has(rowKey(tenantId, id))) throw new Error(`duplicate key ${rowKey(tenantId, id)}`);
      table.set(rowKey(tenantId, id), { tenantId, id, status: "PICKING", version: 1, orderId });
      table.set(rowKey(tenantId, orderId), { ...o, version: o.version + 1 });
    },
    /**
     * Runs `work`, which queues writes, each with the version it expects. At commit every queued
     * row must still have that version, or nothing is written; only the queued rows change.
     */
    transaction(work: (write: (row: StoredRow, expected: number) => void) => void) {
      const queued: Array<{ row: StoredRow; expected: number }> = [];
      work((row, expected) => queued.push({ row, expected }));
      for (const { row, expected } of queued) {
        if (read(row.tenantId, row.id)?.version !== expected) {
          throw new Error(`${row.id} changed since it was checked`);
        }
      }
      for (const { row } of queued) table.set(rowKey(row.tenantId, row.id), row);
      commits += 1;
    },
  };
};

export type Store = ReturnType<typeof createStore>;

/** Hooks a test uses to act between the check and the write. */
export interface CancelHooks {
  readonly afterCheck?: () => void;
  readonly beforeWrite?: (row: StoredRow) => void;
}

// #region cancel all or none
export function cancelOrder(
  store: Store,
  tenantId: string,
  orderId: string,
  hooks: CancelHooks = {},
) {
  const orderRow = store.read(tenantId, orderId);
  if (!orderRow) return undefined;
  // Copy each row as it was read: the check and the expected versions come from these copies,
  // so a writer that changes a stored row later cannot change what was checked.
  const read = [orderRow, ...store.linesOf(tenantId, orderId)].map((row) =>
    Object.freeze({ ...row }),
  );

  // 1. Check the event against the order and each line, with no write.
  const checked = transitionAll(
    read.map((row, i) =>
      i === 0
        ? subject(order, row.status as "OPEN", {}, row.id)
        : subject(orderLine, row.status as "PICKING", {}, row.id),
    ),
    "CANCEL",
  );
  if (!checked.ok) return checked; // { ok: false, at, key, failure }: nothing was written
  hooks.afterCheck?.();

  // 2. Queue every write with the version it was checked at, in one transaction. A row that
  //    changed since the read fails the commit, and the transaction writes nothing.
  store.transaction((write) => {
    checked.results.forEach((success, i) => {
      const row = read[i] as StoredRow;
      hooks.beforeWrite?.(row);
      // A branch with an `update` gives `nextCtx` (it may be null): write it as the new context.
      const ctx = Object.hasOwn(success, "nextCtx") ? { ctx: success.nextCtx } : {};
      write({ ...row, ...ctx, status: success.to, version: row.version + 1 }, row.version);
    });
  });
  return checked; // { ok: true, results: [one success per row] }
}
// #endregion
