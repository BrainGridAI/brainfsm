import { describe, expect, it } from "vitest";
import {
  createStore,
  expireDue,
  type MovedRecord,
  type OrderRow,
  type OrderState,
  type SweepHooks,
} from "../../docs/examples/order-expire-many.js";

const NOW = 1_000;
const due = (id: string, status: OrderState, version = 1): OrderRow => ({
  tenantId: "kernos",
  id,
  status,
  version,
  dueAt: NOW - 10,
});
const tomorrow: OrderRow = {
  tenantId: "kernos",
  id: "later",
  status: "PENDING",
  version: 1,
  dueAt: NOW + 86_400_000,
};
const rival: OrderRow = { tenantId: "rival", id: "o1", status: "PENDING", version: 1, dueAt: 0 };

/** Runs the sweep for "kernos" at NOW, and records each effect and each log with the commit count. */
const sweep = (
  rows: readonly OrderRow[],
  hooks: (store: ReturnType<typeof createStore>) => SweepHooks = () => ({}),
) => {
  const store = createStore([...rows, tomorrow, rival]);
  const notified: string[] = [];
  const commitsAtNotify: number[] = [];
  const logs: Array<MovedRecord & { commitsAtLog: number }> = [];
  const run = () =>
    expireDue(
      store,
      "kernos",
      NOW,
      (intent, id) => {
        expect(intent.type).toBe("NOTIFY_EXPIRED");
        notified.push(id);
        commitsAtNotify.push(store.commits());
      },
      (record) => logs.push({ ...record, commitsAtLog: store.commits() }),
      hooks(store),
    );
  return { store, notified, commitsAtNotify, logs, run };
};

const expectUntouched = (store: ReturnType<typeof createStore>) => {
  expect(store.read("kernos", "later")).toEqual(tomorrow);
  expect(store.read("rival", "o1")).toEqual(rival);
};

const expectLogsAfterCommit = (
  logs: ReadonlyArray<MovedRecord & { commitsAtLog: number }>,
  moved: readonly string[],
) => {
  expect(logs.map((l) => l.orderId)).toEqual(moved);
  for (const l of logs) {
    expect(l.commitsAtLog).toBe(1);
    expect(l).toMatchObject({ tenantId: "kernos", from: "PENDING", to: "EXPIRED" });
  }
};

describe("FSM-39 R2: the set-based move moves, skips and reports the right rows", () => {
  it("FSM-39 AC4.1: two due PENDING rows and no other writer: both move", () => {
    const { store, notified, logs, run } = sweep([due("o1", "PENDING"), due("o2", "PENDING")]);
    const res = run();
    expect(res).toEqual({ moved: ["o1", "o2"], refused: [] });
    expect(notified).toEqual(["o1", "o2"]);
    expectLogsAfterCommit(logs, ["o1", "o2"]);
    expect(store.read("kernos", "o1")).toMatchObject({ status: "EXPIRED", version: 2 });
    expectUntouched(store);
  });

  it("FSM-39 AC4.2: a CONFIRMED row between two PENDING rows refuses, the others move", () => {
    const { store, notified, logs, run } = sweep([
      due("o1", "PENDING"),
      due("o2", "CONFIRMED"),
      due("o3", "PENDING"),
    ]);
    const res = run();
    expect(res).toEqual({ moved: ["o1", "o3"], refused: [{ id: "o2", reason: "NO_TRANSITION" }] });
    expect(notified).toEqual(["o1", "o3"]);
    expectLogsAfterCommit(logs, ["o1", "o3"]);
    expect(store.read("kernos", "o2")).toMatchObject({ status: "CONFIRMED", version: 1 });
    expect(store.updates()).toBe(1);
    expectUntouched(store);
  });

  it("FSM-39 AC4.3: another writer confirms o2 before the update: only o1 moves", () => {
    const { store, notified, logs, run } = sweep(
      [due("o1", "PENDING"), due("o2", "PENDING")],
      (s) => ({
        beforeWrite: () => s.set({ ...due("o2", "CONFIRMED"), version: 2 }),
      }),
    );
    const res = run();
    expect(res).toEqual({ moved: ["o1"], refused: [] });
    expect(notified).toEqual(["o1"]);
    expectLogsAfterCommit(logs, ["o1"]);
    expect(store.read("kernos", "o2")).toMatchObject({ status: "CONFIRMED", version: 2 });
    expectUntouched(store);
  });

  it("FSM-39 AC4.4: no due row: nothing moves, and no update runs", () => {
    const { store, notified, logs, run } = sweep([]);
    expect(run()).toEqual({ moved: [], refused: [] });
    expect(notified).toEqual([]);
    expect(logs).toEqual([]);
    expect(store.updates()).toBe(0);
    expectUntouched(store);
  });

  it("FSM-39 AC4.5: 500 due PENDING rows move with one update", () => {
    const rows = Array.from({ length: 500 }, (_, i) =>
      due(`o${String(i).padStart(3, "0")}`, "PENDING"),
    );
    const { store, notified, logs, run } = sweep(rows);
    const res = run();
    expect(res.moved).toHaveLength(500);
    expect(res.refused).toEqual([]);
    expect(new Set(notified)).toEqual(new Set(rows.map((r) => r.id)));
    expect(logs).toHaveLength(500);
    expectLogsAfterCommit(logs, res.moved);
    expect(new Set(logs.map((l) => l.orderId))).toEqual(new Set(rows.map((r) => r.id)));
    expect(store.updates()).toBe(1);
    expect(store.commits()).toBe(1);
    expectUntouched(store);
  });

  it("FSM-39 AC4.5: 200,000 due PENDING rows in one group move with one update and no stack error", () => {
    const rows = Array.from({ length: 200_000 }, (_, i) => due(`o${i}`, "PENDING"));
    const { store, notified, run } = sweep(rows);
    const res = run();
    expect(res.moved).toHaveLength(200_000);
    expect(notified).toHaveLength(200_000);
    expect(store.updates()).toBe(1);
    expect(store.commits()).toBe(1);
  }, 60_000);

  it("FSM-39 AC4.6: a CANCELLED and a CONFIRMED row both refuse, and no update runs", () => {
    const { store, notified, logs, run } = sweep([due("o1", "CANCELLED"), due("o2", "CONFIRMED")]);
    const res = run();
    expect(res).toEqual({
      moved: [],
      refused: [
        { id: "o1", reason: "NO_TRANSITION" },
        { id: "o2", reason: "NO_TRANSITION" },
      ],
    });
    expect(notified).toEqual([]);
    expect(logs).toEqual([]);
    expect(store.updates()).toBe(0);
    expectUntouched(store);
  });

  it("FSM-39 AC4.1: each effect runs after the commit", () => {
    const { notified, commitsAtNotify, run } = sweep([due("o1", "PENDING"), due("o2", "PENDING")]);
    run();
    expect(notified).toEqual(["o1", "o2"]);
    expect(commitsAtNotify).toEqual([1, 1]);
  });

  it("FSM-39 AC4.1: each of 500 effects runs after the one commit, never inside the transaction", () => {
    const ids = Array.from({ length: 500 }, (_, i) => `o${i}`);
    const { store, notified, commitsAtNotify, run } = sweep(ids.map((id) => due(id, "PENDING")));
    run();
    expect(store.commits()).toBe(1);
    expect([...notified].sort()).toEqual([...ids].sort());
    expect(commitsAtNotify).toEqual(ids.map(() => 1));
  });

  it("FSM-39 AC4.5: rows of one group at different versions each move with their own version", () => {
    const { store, notified, logs, run } = sweep([
      due("o1", "PENDING", 1),
      due("o2", "PENDING", 7),
    ]);
    const res = run();
    expect(res.moved).toEqual(["o1", "o2"]);
    expect(store.updates()).toBe(1);
    expect(store.read("kernos", "o1")).toMatchObject({ status: "EXPIRED", version: 2 });
    expect(store.read("kernos", "o2")).toMatchObject({ status: "EXPIRED", version: 8 });
    expect(notified).toEqual(["o1", "o2"]);
    expectLogsAfterCommit(logs, ["o1", "o2"]);
  });

  it("FSM-39 AC4.5: the update matches each row to its own version, never to the version of another row", () => {
    const { store, notified, logs, run } = sweep(
      [due("o1", "PENDING", 1), due("o2", "PENDING", 7)],
      (s) => ({
        // Another writer moves o1 to version 7: the version of o2, but not the one o1 was read at.
        beforeWrite: () => s.set({ ...due("o1", "PENDING", 1), version: 7 }),
      }),
    );
    const res = run();
    expect(res).toEqual({ moved: ["o2"], refused: [] });
    expect(store.read("kernos", "o1")).toMatchObject({ status: "PENDING", version: 7 });
    expect(store.read("kernos", "o2")).toMatchObject({ status: "EXPIRED", version: 8 });
    expect(notified).toEqual(["o2"]);
    expectLogsAfterCommit(logs, ["o2"]);
    expectUntouched(store);
  });

  it("FSM-39 AC4.7: another writer changes the context of o2 and adds 1 to its version: only o1 moves", () => {
    const { store, notified, logs, run } = sweep(
      [due("o1", "PENDING"), due("o2", "PENDING")],
      (s) => ({
        beforeWrite: () => s.set({ ...due("o2", "PENDING"), version: 2, dueAt: NOW + 5 }),
      }),
    );
    const res = run();
    expect(res).toEqual({ moved: ["o1"], refused: [] });
    expect(notified).toEqual(["o1"]);
    expectLogsAfterCommit(logs, ["o1"]);
    expect(store.read("kernos", "o2")).toMatchObject({ status: "PENDING", version: 2 });
    expectUntouched(store);
  });

  it("FSM-39 AC4.8: the transaction rolls back after the update: nothing moves and nothing is logged", () => {
    const { store, notified, logs, run } = sweep(
      [due("o1", "PENDING"), due("o2", "PENDING")],
      () => ({
        afterUpdate: () => {
          throw new Error("commit failed");
        },
      }),
    );
    expect(run).toThrow("commit failed");
    expect(notified).toEqual([]);
    expect(logs).toEqual([]);
    expect(store.commits()).toBe(0);
    expect(store.read("kernos", "o1")).toMatchObject({ status: "PENDING", version: 1 });
    expect(store.read("kernos", "o2")).toMatchObject({ status: "PENDING", version: 1 });
    expectUntouched(store);
  });
});
