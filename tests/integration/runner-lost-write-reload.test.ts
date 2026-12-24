import { describe, expect, it } from "vitest";
import { createRunner, UnknownStateError } from "../../src/runner/index.js";
import {
  makeOrder,
  orderRunner,
  orderStore,
  pending,
  recordingLogger,
  type StoredOrder,
} from "../support/order-runner.js";

const KEY = "kernos:order-1";
const RIVAL = "rival:order-1";

/**
 * A store whose compareAndSet loses with no `current`; before it answers, `race` changes the
 * stored row as another writer would. The `rival` row of the same id is never touched.
 */
const losingStore = (race: (table: Map<string, StoredOrder>) => void, noCurrent = true) => {
  const store = orderStore(
    { [KEY]: pending("kernos", "order-1"), [RIVAL]: pending("rival", "order-1") },
    {
      noCurrent,
      beforeWrite: (key) => {
        if (key === KEY) race(store.table);
      },
    },
  );
  return store;
};

const moveTo = (state: StoredOrder["state"]) => (table: Map<string, StoredOrder>) => {
  const row = table.get(KEY);
  if (row) table.set(KEY, { ...row, state, version: row.version + 1 });
};
const takeLease = (table: Map<string, StoredOrder>) => {
  const row = table.get(KEY);
  if (row)
    table.set(KEY, { ...row, ctx: { ...row.ctx, orderId: "taken" }, version: row.version + 1 });
};
const bumpVersion = (table: Map<string, StoredOrder>) => {
  const row = table.get(KEY);
  if (row) table.set(KEY, { ...row, version: row.version + 1 });
};

const expectRivalUntouched = (store: ReturnType<typeof orderStore>) => {
  expect(store.table.get(RIVAL)).toEqual(pending("rival", "order-1"));
  expect(store.loads(RIVAL)).toBe(0);
  expect(store.writes(RIVAL)).toBe(0);
};

/** A runner with a recording logger and an effect counter, so each case can show no commit. */
const observed = (store: ReturnType<typeof orderStore>) => {
  const { lines, logger } = recordingLogger();
  let effects = 0;
  const runner = orderRunner(store, {
    logger,
    onExpired: () => {
      effects += 1;
    },
  });
  const expectNoCommit = () => {
    expect(effects).toBe(0);
    expect(lines.some((l) => l.message.includes("Transition committed"))).toBe(false);
  };
  return { runner, lines, expectNoCommit };
};

describe("FSM-39 R5: a lost write with no current reloads one time", () => {
  it("FSM-39 AC8.1: maxAttempts 1, no isOwned, another writer moved the row: CONFLICT", async () => {
    const store = losingStore(moveTo("CONFIRMED"));
    const { lines, logger } = recordingLogger();
    let effects = 0;
    const runner = orderRunner(store, {
      logger,
      onExpired: () => {
        effects += 1;
      },
    });
    const res = await runner.dispatch(KEY, "EXPIRE");
    expect(res).toEqual({ ok: false, reason: "CONFLICT", event: "EXPIRE", attempts: 1 });
    expect(store.loads(KEY)).toBe(2);
    expect(store.writes(KEY)).toBe(1);
    const line = lines.find((l) => l.message.endsWith("Transition conflict exhausted"));
    expect(line?.meta).toMatchObject({ from: "CONFIRMED", attempts: 1 });
    expect(effects).toBe(0);
    expect(lines.some((l) => l.message.includes("Transition committed"))).toBe(false);
    expectRivalUntouched(store);
  });

  it("FSM-39 AC8.2: maxAttempts 1, no isOwned, another writer deleted the row: NOT_FOUND", async () => {
    const store = losingStore((table) => void table.delete(KEY));
    const obs = observed(store);
    const res = await obs.runner.dispatch(KEY, "EXPIRE");
    expect(res).toEqual({ ok: false, reason: "NOT_FOUND", event: "EXPIRE", attempts: 1 });
    obs.expectNoCommit();
    expect(store.loads(KEY)).toBe(2);
    expect(store.writes(KEY)).toBe(1);
    expectRivalUntouched(store);
  });

  it("FSM-39 AC8.3: maxAttempts 1, isOwned refuses the new row: OWNERSHIP_LOST", async () => {
    const store = losingStore(takeLease);
    const obs = observed(store);
    const res = await obs.runner.dispatch(KEY, "EXPIRE", {
      isOwned: (snap) => snap.ctx.orderId === "order-1",
    });
    expect(res).toEqual({ ok: false, reason: "OWNERSHIP_LOST", event: "EXPIRE", attempts: 1 });
    obs.expectNoCommit();
    expect(store.loads(KEY)).toBe(2);
    expect(store.writes(KEY)).toBe(1);
    expectRivalUntouched(store);
  });

  it("FSM-39 AC8.4: maxAttempts 2, every write loses: CONFLICT after 2 writes and 3 loads", async () => {
    const store = losingStore(bumpVersion);
    const { lines, logger } = recordingLogger();
    let effects = 0;
    const runner = orderRunner(store, {
      logger,
      maxAttempts: 2,
      onExpired: () => {
        effects += 1;
      },
    });
    const res = await runner.dispatch(KEY, "EXPIRE");
    expect(res).toEqual({ ok: false, reason: "CONFLICT", event: "EXPIRE", attempts: 2 });
    expect(store.loads(KEY)).toBe(3);
    expect(store.writes(KEY)).toBe(2);
    expect(effects).toBe(0);
    expect(lines.some((l) => l.message.includes("Transition committed"))).toBe(false);
    expectRivalUntouched(store);
  });

  it("FSM-39 AC8.5: the reload throws: the dispatch rejects with its error and logs Adapter failed", async () => {
    const store = orderStore(
      { [KEY]: pending("kernos", "order-1") },
      {
        noCurrent: true,
        beforeWrite: () => bumpVersion(store.table),
        beforeLoad: (_key, n) => {
          if (n === 2) throw new Error("db down");
        },
      },
    );
    const { runner, lines, expectNoCommit } = observed(store);
    await expect(runner.dispatch(KEY, "EXPIRE")).rejects.toThrow("db down");
    expectNoCommit();
    expect(store.loads(KEY)).toBe(2);
    expect(store.writes(KEY)).toBe(1);
    expect(lines.find((l) => l.message.endsWith("Adapter failed"))?.meta).toMatchObject({
      error: "db down",
      attempts: 1,
    });
  });

  it("FSM-39 AC8.6: current null still gives NOT_FOUND with no reload", async () => {
    const store = losingStore((table) => void table.delete(KEY), false);
    const obs = observed(store);
    const res = await obs.runner.dispatch(KEY, "EXPIRE");
    expect(res).toEqual({ ok: false, reason: "NOT_FOUND", event: "EXPIRE", attempts: 1 });
    obs.expectNoCommit();
    expect(store.loads(KEY)).toBe(1);
    expect(store.writes(KEY)).toBe(1);
    expectRivalUntouched(store);
  });

  it("FSM-39 AC8.7: the reload gives an undeclared state: the dispatch rejects with UnknownStateError", async () => {
    const store = losingStore((table) => {
      const row = table.get(KEY);
      if (row) table.set(KEY, { ...row, state: "GONE" as never, version: row.version + 1 });
    });
    const obs = observed(store);
    await expect(obs.runner.dispatch(KEY, "EXPIRE")).rejects.toBeInstanceOf(UnknownStateError);
    obs.expectNoCommit();
    expect(obs.lines.find((l) => l.message.endsWith("Adapter failed"))?.meta).toMatchObject({
      attempts: 1,
    });
    expect(store.loads(KEY)).toBe(2);
    expect(store.writes(KEY)).toBe(1);
  });

  it("FSM-39 AC8.7: the reload gives a snapshot with no row: TypeError, Adapter failed, and no further write", async () => {
    const store = losingStore(bumpVersion);
    const { lines, logger } = recordingLogger();
    let effects = 0;
    let loads = 0;
    const runner = createRunner(makeOrder(), {
      adapter: {
        load: async (key: string) => {
          loads += 1;
          if (loads === 2)
            return { state: "PENDING", ctx: { tenantId: "kernos", orderId: "order-1" } } as never;
          return store.adapter.load(key);
        },
        compareAndSet: (input) => store.adapter.compareAndSet(input),
      },
      logger,
      effects: {
        NOTIFY_EXPIRED: async () => {
          effects += 1;
        },
      },
    });
    await expect(runner.dispatch(KEY, "EXPIRE")).rejects.toBeInstanceOf(TypeError);
    expect(loads).toBe(2);
    expect(store.writes(KEY)).toBe(1);
    expect(effects).toBe(0);
    expect(lines.some((l) => l.message.includes("Transition committed"))).toBe(false);
    expect(lines.find((l) => l.message.endsWith("Adapter failed"))?.meta).toMatchObject({
      attempts: 1,
    });
  });

  it("FSM-39 AC8.8: isOwned throws on the new row: the dispatch rejects with that error", async () => {
    const store = losingStore(takeLease);
    const { runner, lines, expectNoCommit } = observed(store);
    const res = runner.dispatch(KEY, "EXPIRE", {
      isOwned: (snap) => {
        if (snap.ctx.orderId === "taken") throw new Error("lease read failed");
        return true;
      },
    });
    await expect(res).rejects.toThrow("lease read failed");
    expectNoCommit();
    expect(store.loads(KEY)).toBe(2);
    expect(store.writes(KEY)).toBe(1);
    expect(lines.some((l) => l.message.includes("Ownership check threw"))).toBe(true);
  });

  it("FSM-39 AC8: maxAttempts 2 and a current snapshot on each lost write: no reload, no effect, no commit log", async () => {
    const store = losingStore(bumpVersion, false);
    const { lines, logger } = recordingLogger();
    let effects = 0;
    const runner = orderRunner(store, {
      logger,
      maxAttempts: 2,
      onExpired: () => {
        effects += 1;
      },
    });
    const res = await runner.dispatch(KEY, "EXPIRE");
    expect(res).toMatchObject({ ok: false, reason: "CONFLICT", attempts: 2 });
    expect(store.loads(KEY)).toBe(1);
    expect(store.writes(KEY)).toBe(2);
    expect(effects).toBe(0);
    expect(lines.some((l) => l.message.includes("Transition committed"))).toBe(false);
    expectRivalUntouched(store);
  });

  it("FSM-39 AC8.7: maxAttempts 2, the load before the retry gives an undeclared state: UnknownStateError, Adapter failed, no second write", async () => {
    const store = losingStore((table) => {
      const row = table.get(KEY);
      if (row) table.set(KEY, { ...row, state: "GONE" as never, version: row.version + 1 });
    });
    const { lines, logger } = recordingLogger();
    let effects = 0;
    const runner = orderRunner(store, {
      logger,
      maxAttempts: 2,
      onExpired: () => {
        effects += 1;
      },
    });
    await expect(runner.dispatch(KEY, "EXPIRE")).rejects.toBeInstanceOf(UnknownStateError);
    expect(store.loads(KEY)).toBe(2);
    expect(store.writes(KEY)).toBe(1);
    expect(effects).toBe(0);
    expect(lines.some((l) => l.message.includes("Transition committed"))).toBe(false);
    // The reload is the load of the second attempt, so the line counts 2.
    expect(lines.find((l) => l.message.endsWith("Adapter failed"))?.meta).toMatchObject({
      attempts: 2,
    });
    expectRivalUntouched(store);
  });

  it("FSM-39 AC8: a current snapshot still needs no reload", async () => {
    const store = losingStore(moveTo("CONFIRMED"), false);
    const obs = observed(store);
    const res = await obs.runner.dispatch(KEY, "EXPIRE");
    expect(res).toMatchObject({ ok: false, reason: "CONFLICT", attempts: 1 });
    obs.expectNoCommit();
    expect(store.loads(KEY)).toBe(1);
    expect(store.writes(KEY)).toBe(1);
    expectRivalUntouched(store);
  });
});
