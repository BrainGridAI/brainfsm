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

/** One stored row: its status and a version that each write adds 1 to. */
export interface StoredRow {
  readonly status: string;
  readonly version: number;
  /** The order a line belongs to; absent on an order. */
  readonly orderId?: string;
}

/**
 * A small in-memory store with transactions, in place of a database for this example. Adding a
 * line adds 1 to its order's version, so a check made before the new line no longer matches.
 */
export const createStore = (rows: Record<string, StoredRow>) => {
  const table = new Map(Object.entries(rows));
  let commits = 0;
  return {
    table,
    commits: () => commits,
    read: (key: string) => table.get(key),
    linesOf: (tenantId: string, orderId: string) =>
      [...table.entries()]
        .filter(([key, row]) => key.startsWith(`${tenantId}:`) && row.orderId === orderId)
        .map(([key]) => key),
    addLine(key: string, orderKey: string, orderId: string) {
      table.set(key, { status: "PICKING", version: 1, orderId });
      const o = table.get(orderKey) as StoredRow;
      table.set(orderKey, { ...o, version: o.version + 1 });
    },
    /** Runs `work` on a copy; the copy replaces the table only when `work` returns. */
    transaction(work: (write: (key: string, row: StoredRow) => void) => void) {
      const copy = new Map(table);
      work((key, row) => {
        copy.set(key, row);
      });
      table.clear();
      for (const [k, v] of copy) table.set(k, v);
      commits += 1;
    },
  };
};

export type Store = ReturnType<typeof createStore>;

/** Hooks a test uses to act between the check and the write. */
export interface CancelHooks {
  readonly afterCheck?: () => void;
  readonly beforeWrite?: (key: string) => void;
}

// #region cancel all or none
export function cancelOrder(
  store: Store,
  tenantId: string,
  orderId: string,
  hooks: CancelHooks = {},
) {
  const orderKey = `${tenantId}:${orderId}`;
  const lineKeys = store.linesOf(tenantId, orderId);
  const read = [orderKey, ...lineKeys].map((key) => ({ key, row: store.read(key) as StoredRow }));

  // 1. Check the event against the order and each line, with no write.
  const checked = transitionAll(
    read.map(({ key, row }, i) =>
      i === 0
        ? subject(order, row.status as "OPEN", {}, key)
        : subject(orderLine, row.status as "PICKING", {}, key),
    ),
    "CANCEL",
  );
  if (!checked.ok) return checked; // { ok: false, at, key, failure }: nothing was written
  hooks.afterCheck?.();

  // 2. Write every row in one transaction. A row that changed since the read throws, and the
  //    transaction rolls back every write before it.
  store.transaction((write) => {
    checked.results.forEach((success, i) => {
      const { key, row } = read[i] as { key: string; row: StoredRow };
      hooks.beforeWrite?.(key);
      const now = store.read(key);
      if (now?.version !== row.version || now.status !== success.from) {
        throw new Error(`${key} changed since it was checked`);
      }
      write(key, { ...row, status: success.to, version: row.version + 1 });
    });
  });
  return checked; // { ok: true, results: [one success per row] }
}
// #endregion
