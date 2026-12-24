/**
 * Worked example for a set-based move with `transitionAll` of `brainfsm` 0.4.0: expire every due
 * order of one tenant with one SQL update, and run the effects and write the logs only for the
 * rows that the update returned, after the commit.
 *
 * Each `// #region <name>` block is copied word for word into docs/adapters.md under
 * `<!-- example: <name> -->`, and the test suite runs this file. Apps import the package
 * entrypoints; this file imports the sources so the tests run this tree.
 */
import { subject, transitionAll } from "../../src/flow/index.js";
import { defineMachine, type EffectIntent, type TransitionSuccess } from "../../src/index.js";

// #region order machine
export const order = defineMachine({
  name: "order",
  events: { CONFIRM: null, EXPIRE: null, CANCEL: null },
  initial: "PENDING",
  terminal: ["EXPIRED", "CANCELLED"],
  transitions: {
    PENDING: {
      CONFIRM: [{ to: "CONFIRMED" }],
      EXPIRE: [{ to: "EXPIRED", effects: ["NOTIFY_EXPIRED"] }],
      CANCEL: [{ to: "CANCELLED" }],
    },
    CONFIRMED: { CANCEL: [{ to: "CANCELLED" }] },
    EXPIRED: {},
    CANCELLED: {},
  },
});
// #endregion

export type OrderState = "PENDING" | "CONFIRMED" | "EXPIRED" | "CANCELLED";

/** One stored row: its tenant and id, its status, a version that each write adds 1 to, its due time. */
export interface OrderRow {
  readonly tenantId: string;
  readonly id: string;
  readonly status: OrderState;
  readonly version: number;
  readonly dueAt: number;
}

/** The input of one set-based update: one source and one destination state, and the rows. */
export interface UpdateMany {
  readonly tenantId: string;
  readonly from: OrderState;
  readonly to: OrderState;
  readonly ids: readonly string[];
  readonly versions: readonly number[];
}

/** Hooks a test uses to act between the check and the write, and inside the transaction. */
export interface SweepHooks {
  readonly beforeWrite?: () => void;
  readonly afterUpdate?: () => void;
}

/**
 * A small in-memory store with transactions, in place of a database for this example. `update`
 * does what this SQL does, and returns the ids it changed:
 *
 *   UPDATE orders AS o SET status = $to, version = o.version + 1
 *   FROM unnest($ids::text[], $versions::int[]) AS t(id, version)
 *   WHERE o.tenant_id = $tenant AND o.id = t.id AND o.version = t.version AND o.status = $from
 *   RETURNING o.id
 */
export const createStore = (rows: readonly OrderRow[]) => {
  const key = (tenantId: string, id: string) => JSON.stringify([tenantId, id]);
  const table = new Map(rows.map((row) => [key(row.tenantId, row.id), row] as const));
  let commits = 0;
  let updates = 0;
  return {
    commits: () => commits,
    updates: () => updates,
    read: (tenantId: string, id: string) => table.get(key(tenantId, id)),
    /** Writes a row at once, as another writer outside the transaction does. */
    set: (row: OrderRow) => table.set(key(row.tenantId, row.id), row),
    /** The rows of one tenant that are due at `now`, in any state, each copied as it was read. */
    loadDue: (tenantId: string, now: number) =>
      [...table.values()]
        .filter((row) => row.tenantId === tenantId && row.dueAt <= now)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((row) => Object.freeze({ ...row })),
    /** Runs `work` in one transaction: a throw rolls every update back, and nothing is written. */
    transaction<T>(work: (update: (input: UpdateMany) => string[]) => T): T {
      const staged = new Map<string, OrderRow>();
      const result = work((input) => {
        updates += 1;
        const changed: string[] = [];
        input.ids.forEach((id, i) => {
          const k = key(input.tenantId, id);
          const row = staged.get(k) ?? table.get(k);
          if (row && row.version === input.versions[i] && row.status === input.from) {
            staged.set(k, { ...row, status: input.to, version: row.version + 1 });
            changed.push(id);
          }
        });
        return changed;
      });
      for (const [k, row] of staged) table.set(k, row);
      commits += 1;
      return result;
    },
  };
};

export type Store = ReturnType<typeof createStore>;

/** One log record the sweep writes for a row it moved. */
export interface MovedRecord {
  readonly message: string;
  readonly tenantId: string;
  readonly orderId: string;
  readonly from: string;
  readonly to: string;
}

// #region expire due orders
export function expireDue(
  store: Store,
  tenantId: string,
  now: number,
  notify: (intent: EffectIntent<string>, orderId: string) => void,
  log: (record: MovedRecord) => void,
  hooks: SweepHooks = {},
) {
  // (a) Load the due rows of one tenant, in any state.
  const rows = store.loadDue(tenantId, now);

  // (b) Check them with transitionAll. A refusal at `at` names its row: keep it, drop the row,
  //     and check the rest again. transitionAll returns no success with a refusal, so the rows
  //     before `at` are checked again; guards are pure, so they give the same result.
  const moves: Array<{ row: OrderRow; success: TransitionSuccess<string, string, string> }> = [];
  const refused: Array<{ id: string; reason: string }> = [];
  let rest = rows;
  while (rest.length > 0) {
    const checked = transitionAll(
      rest.map((row) => subject(order, row.status, {}, row.id)),
      "EXPIRE",
    );
    if (checked.ok) {
      checked.results.forEach((success, i) => {
        moves.push({ row: rest[i] as OrderRow, success });
      });
      break;
    }
    refused.push({ id: checked.key as string, reason: checked.failure.reason });
    rest = rest.filter((_, i) => i !== checked.at);
  }
  if (moves.length === 0) return { moved: [] as string[], refused };

  // (c) One update per pair of source and destination state, each row matched to its version.
  const groups = new Map<string, typeof moves>();
  for (const move of moves) {
    const pair = JSON.stringify([move.success.from, move.success.to]);
    const group = groups.get(pair);
    if (group) group.push(move);
    else groups.set(pair, [move]);
  }
  hooks.beforeWrite?.();
  const moved = store.transaction((update) => {
    const ids: string[] = [];
    for (const group of groups.values()) {
      const { from, to } = (group[0] as (typeof moves)[number]).success;
      const returned = update({
        tenantId,
        from: from as OrderState,
        to: to as OrderState,
        ids: group.map((m) => m.row.id),
        versions: group.map((m) => m.row.version),
      });
      // One push per id: a spread of a large group can pass the limit of function arguments.
      for (const id of returned) ids.push(id);
    }
    hooks.afterUpdate?.();
    return ids;
  });

  // (d) After the commit, run the effects and write the logs only for the returned ids. A row the
  //     update did not return lost a race to another writer and needs nothing.
  const byId = new Map(moves.map((m) => [m.row.id, m]));
  for (const id of moved) {
    const { success } = byId.get(id) as (typeof moves)[number];
    log({ message: "Order expired", tenantId, orderId: id, from: success.from, to: success.to });
    for (const intent of success.intents) notify(intent, id);
  }
  return { moved, refused };
}
// #endregion
