import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  context,
  defineMachine,
  GuardBlockedError,
  GuardFaultError,
  payload,
} from "../../src/index.js";
import {
  type BrainFsmAdapter,
  createRunner,
  EffectsFailedError,
  type EffectsFor,
  EntityNotFoundError,
  type FsmLogger,
  InvalidRunnerConfigError,
  type LoadedSnapshot,
  MissingPayloadError,
  OwnershipLostError,
  TransitionConflictError,
  UnknownStateError,
} from "../../src/runner/index.js";

interface TenantKey {
  readonly tenantId: string;
  readonly id: string;
}

interface RunRow {
  readonly tenant_id: string;
  readonly id: string;
  readonly status: "QUEUED" | "DISPATCHING" | "RUNNING" | "STOPPING" | "COMPLETED";
  readonly version: number;
}

const runMachine = defineMachine({
  name: "researchRun",
  context: context<{ readonly id: string; readonly version: number }>(),
  events: {
    CLAIMED: null,
    PROVIDERS_STARTED: null,
    STOP_REQUESTED: null,
    COMPLETE: null,
  },
  initial: "QUEUED",
  terminal: ["COMPLETED"],
  transitions: {
    QUEUED: {
      CLAIMED: [{ to: "DISPATCHING", effects: ["START_PROVIDERS"] }],
    },
    DISPATCHING: {
      PROVIDERS_STARTED: [{ to: "RUNNING" }],
    },
    RUNNING: {
      COMPLETE: [{ to: "COMPLETED", effects: ["NOTIFY_OWNER"] }],
    },
    STOPPING: {
      COMPLETE: [{ to: "COMPLETED" }],
    },
    COMPLETED: {},
  },
  shared: [
    {
      from: ["QUEUED", "DISPATCHING", "RUNNING"],
      on: {
        STOP_REQUESTED: [{ to: "STOPPING", effects: ["CANCEL_PROVIDERS"] }],
      },
    },
  ],
  correlate: (ctx) => ({ runId: ctx.id }),
});

function createSqliteRunStore() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE research_runs (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      status TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, id)
    ) STRICT;
  `);

  const selectStmt = db.prepare(
    "SELECT tenant_id, id, status, version FROM research_runs WHERE tenant_id = ? AND id = ?",
  );
  const casStmt = db.prepare(
    "UPDATE research_runs SET status = ?, version = version + 1 WHERE tenant_id = ? AND id = ? AND status = ? AND version = ?",
  );
  const insertStmt = db.prepare(
    "INSERT INTO research_runs (tenant_id, id, status, version) VALUES (?, ?, ?, ?)",
  );
  const deleteStmt = db.prepare("DELETE FROM research_runs WHERE tenant_id = ? AND id = ?");
  const forceUpdateStmt = db.prepare(
    "UPDATE research_runs SET status = ?, version = version + 1 WHERE tenant_id = ? AND id = ?",
  );

  const readRow = (key: TenantKey): RunRow | null => {
    const raw = selectStmt.get(key.tenantId, key.id) as RunRow | undefined;
    return raw ?? null;
  };

  const toSnapshot = (
    row: RunRow,
  ): LoadedSnapshot<
    RunRow["status"],
    { readonly id: string; readonly version: number },
    number,
    RunRow
  > => ({
    state: row.status,
    ctx: { id: row.id, version: row.version },
    token: row.version,
    row,
  });

  return {
    db,
    seed(tenantId: string, id: string, status: RunRow["status"], version = 0): void {
      insertStmt.run(tenantId, id, status, version);
    },
    deleteRow(tenantId: string, id: string): void {
      deleteStmt.run(tenantId, id);
    },
    forceTransition(tenantId: string, id: string, status: RunRow["status"]): void {
      forceUpdateStmt.run(status, tenantId, id);
    },
    readRow,
    toSnapshot,
    casUpdate(key: TenantKey, from: RunRow["status"], to: RunRow["status"], version: number) {
      const info = casStmt.run(to, key.tenantId, key.id, from, version);
      return Number(info.changes) === 1;
    },
  };
}

function createSpyLogger(): FsmLogger & {
  infos: Array<{ message: string; meta?: Record<string, unknown> }>;
  warns: Array<{ message: string; meta?: Record<string, unknown> }>;
  errors: Array<{ message: string; meta?: Record<string, unknown> }>;
} {
  const infos: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const errors: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  return {
    infos,
    warns,
    errors,
    info(message, meta) {
      infos.push({ message, meta });
    },
    warn(message, meta) {
      warns.push({ message, meta });
    },
    error(message, meta) {
      errors.push({ message, meta });
    },
  };
}

describe("Persistence Runner: SQLite CAS concurrency, ownership fences, deferEffects, telemetry, and tenant isolation", () => {
  describe("AC5: Adapter-backed Compare-And-Set enforces status, version, deleted-row reloads, adapter errors, and retry bounds", () => {
    it("FSM-1 AC5.1: commits first-attempt CAS transition and increments persisted version", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r1", "QUEUED", 0);
      const effectsRun: string[] = [];

      const runner = createRunner(runMachine, {
        adapter: {
          async load(key: TenantKey) {
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet({ key, from, to, token }) {
            if (store.casUpdate(key, from, to, token ?? -1)) {
              const updated = store.readRow(key);
              if (updated) return { applied: true, row: updated };
            }
            return { applied: false };
          },
        },
        effects: {
          START_PROVIDERS: () => {
            effectsRun.push("START_PROVIDERS");
          },
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {},
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "r1" }, "CLAIMED");
      expect(res).toMatchObject({
        ok: true,
        from: "QUEUED",
        to: "DISPATCHING",
        attempts: 1,
        effects: ["START_PROVIDERS"],
        effectErrors: [],
      });
      expect(effectsRun).toEqual(["START_PROVIDERS"]);
      expect(store.readRow({ tenantId: "kernos", id: "r1" })).toEqual({
        tenant_id: "kernos",
        id: "r1",
        status: "DISPATCHING",
        version: 1,
      });
    });

    it("FSM-1 AC5.2: reloads and commits on attempt 2 when attempt 1 loses CAS with current: undefined", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r1", "QUEUED", 0);
      let injectedConflict = false;

      let cancelCalls = 0;
      const runner = createRunner(runMachine, {
        maxAttempts: 3,
        adapter: {
          async load(key: TenantKey) {
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet({ key, from, to, token }) {
            if (!injectedConflict) {
              injectedConflict = true;
              store.forceTransition(key.tenantId, key.id, "DISPATCHING");
            }
            if (store.casUpdate(key, from, to, token ?? -1)) {
              const updated = store.readRow(key);
              if (updated) return { applied: true, row: updated };
            }
            return { applied: false };
          },
        },
        effects: {
          START_PROVIDERS: () => {},
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {
            cancelCalls += 1;
          },
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED");
      expect(res).toMatchObject({
        ok: true,
        from: "DISPATCHING",
        to: "STOPPING",
        effects: ["CANCEL_PROVIDERS"],
        effectErrors: [],
        attempts: 2,
      });
      expect(cancelCalls).toBe(1);
      expect(store.readRow({ tenantId: "kernos", id: "r1" })?.status).toBe("STOPPING");
    });

    it("FSM-1 AC5.3: returns NOT_FOUND on attempt 1 with 0 effects when compareAndSet reports current: null", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r1", "QUEUED", 0);
      let effectCalls = 0;

      const runner = createRunner(runMachine, {
        maxAttempts: 3,
        adapter: {
          async load(key: TenantKey) {
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet({ key }) {
            store.deleteRow(key.tenantId, key.id);
            return { applied: false, current: null };
          },
        },
        effects: {
          START_PROVIDERS: () => {},
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {
            effectCalls += 1;
          },
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED");
      expect(res).toEqual({
        ok: false,
        reason: "NOT_FOUND",
        event: "STOP_REQUESTED",
        attempts: 1,
      });
      expect(effectCalls).toBe(0);
      expect(store.readRow({ tenantId: "kernos", id: "r1" })).toBeNull();
    });

    it("FSM-1 AC5.4: returns NOT_FOUND on attempt 2 with 0 effects when row is deleted before retry reload", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r1", "QUEUED", 0);
      let effectCalls = 0;

      const runner = createRunner(runMachine, {
        maxAttempts: 3,
        adapter: {
          async load(key: TenantKey) {
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet({ key }) {
            store.deleteRow(key.tenantId, key.id);
            return { applied: false };
          },
        },
        effects: {
          START_PROVIDERS: () => {},
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {
            effectCalls += 1;
          },
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED");
      expect(res).toEqual({
        ok: false,
        reason: "NOT_FOUND",
        event: "STOP_REQUESTED",
        attempts: 2,
      });
      expect(effectCalls).toBe(0);
      expect(store.readRow({ tenantId: "kernos", id: "r1" })).toBeNull();
    });

    it("FSM-1 AC5.5: reuses non-null current snapshots across 2 contended attempts and returns CONFLICT with 0 effects", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r1", "QUEUED", 0);
      let loadCalls = 0;
      let casCalls = 0;
      let effectCalls = 0;
      const seenFroms: string[] = [];

      const runner = createRunner(runMachine, {
        maxAttempts: 2,
        adapter: {
          async load(key: TenantKey) {
            loadCalls += 1;
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet({ key, from, to, token }) {
            casCalls += 1;
            seenFroms.push(from);
            const nextContendedStatus = casCalls === 1 ? "DISPATCHING" : "RUNNING";
            store.forceTransition(key.tenantId, key.id, nextContendedStatus);
            if (store.casUpdate(key, from, to, token ?? -1)) {
              const updated = store.readRow(key);
              if (updated) return { applied: true, row: updated };
            }
            const currentRow = store.readRow(key);
            return {
              applied: false,
              current: currentRow ? store.toSnapshot(currentRow) : null,
            };
          },
        },
        effects: {
          START_PROVIDERS: () => {},
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {
            effectCalls += 1;
          },
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED");
      expect(res).toEqual({
        ok: false,
        reason: "CONFLICT",
        event: "STOP_REQUESTED",
        attempts: 2,
      });
      expect(loadCalls).toBe(1);
      expect(casCalls).toBe(2);
      expect(seenFroms).toEqual(["QUEUED", "DISPATCHING"]);
      expect(effectCalls).toBe(0);
      expect(store.readRow({ tenantId: "kernos", id: "r1" })?.status).toBe("RUNNING");
    });

    it("FSM-1 AC5.6: throws TransitionConflictError from dispatchOrThrow when all maxAttempts fail CAS", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r1", "QUEUED", 0);
      let effectCalls = 0;

      const runner = createRunner(runMachine, {
        maxAttempts: 2,
        adapter: {
          async load(key: TenantKey) {
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet({ key }) {
            store.forceTransition(key.tenantId, key.id, "RUNNING");
            const currentRow = store.readRow(key);
            return {
              applied: false,
              current: currentRow ? store.toSnapshot(currentRow) : null,
            };
          },
        },
        effects: {
          START_PROVIDERS: () => {},
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {
            effectCalls += 1;
          },
        },
      });

      await expect(
        runner.dispatchOrThrow({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED"),
      ).rejects.toThrowError(TransitionConflictError);
      await expect(
        runner.dispatchOrThrow({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED"),
      ).rejects.toMatchObject({
        code: "TRANSITION_CONFLICT",
      });
      expect(effectCalls).toBe(0);
      expect(store.readRow({ tenantId: "kernos", id: "r1" })?.status).toBe("RUNNING");
    });

    it("FSM-1 AC5.7: logs Adapter failed error, skips effects and commit logs, and rethrows unexpected adapter exception", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r1", "QUEUED", 0);
      const logger = createSpyLogger();
      let effectCalls = 0;

      const runner = createRunner(runMachine, {
        logger,
        adapter: {
          async load(key: TenantKey) {
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet() {
            throw new Error("db socket closed");
          },
        },
        effects: {
          START_PROVIDERS: () => {
            effectCalls += 1;
          },
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {},
        },
      });

      await expect(runner.dispatch({ tenantId: "kernos", id: "r1" }, "CLAIMED")).rejects.toThrow(
        "db socket closed",
      );

      expect(effectCalls).toBe(0);
      expect(logger.infos).toHaveLength(0);
      expect(logger.errors).toHaveLength(1);
      expect(logger.errors[0]?.message).toBe("[researchRun] Adapter failed");
      expect(store.readRow({ tenantId: "kernos", id: "r1" })?.status).toBe("QUEUED");
    });

    it("FSM-1 AC5.8: throws InvalidRunnerConfigError when maxAttempts is below 1, above K2=16, or non-integer", () => {
      const dummyAdapter: BrainFsmAdapter<
        RunRow["status"],
        "CLAIMED" | "PROVIDERS_STARTED" | "STOP_REQUESTED" | "COMPLETE",
        { readonly id: string; readonly version: number },
        "START_PROVIDERS" | "NOTIFY_OWNER" | "CANCEL_PROVIDERS",
        TenantKey,
        number,
        RunRow,
        typeof runMachine.events
      > = {
        load: async () => null,
        compareAndSet: async () => ({ applied: false }),
      };

      for (const bad of [0, -1, 17, 1.5, Number.NaN]) {
        expect(() =>
          createRunner(runMachine, {
            maxAttempts: bad,
            adapter: dummyAdapter as never,
            effects: {
              START_PROVIDERS: () => {},
              NOTIFY_OWNER: () => {},
              CANCEL_PROVIDERS: () => {},
            },
          }),
        ).toThrowError(InvalidRunnerConfigError);
      }

      // Upper boundary K2 = 16 is accepted cleanly
      const maxK2Runner = createRunner(runMachine, {
        maxAttempts: 16,
        adapter: dummyAdapter as never,
        effects: {
          START_PROVIDERS: () => {},
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {},
        },
      });
      expect(typeof maxK2Runner.dispatch).toBe("function");
    });

    it("reuses non-null current snapshot on attempt 1 conflict without calling load again and commits on attempt 2", async () => {
      const store = createSqliteRunStore();
      store.seed("kernos", "r-reuse", "QUEUED", 0);
      let loadCount = 0;
      let cancelCount = 0;
      let firstCas = true;

      const runner = createRunner(runMachine, {
        maxAttempts: 2,
        adapter: {
          async load(key: TenantKey) {
            loadCount += 1;
            const row = store.readRow(key);
            return row ? store.toSnapshot(row) : null;
          },
          async compareAndSet({ key, from, to, token }) {
            if (firstCas) {
              firstCas = false;
              store.forceTransition(key.tenantId, key.id, "DISPATCHING");
              const latest = store.readRow(key);
              return {
                applied: false,
                current: latest ? store.toSnapshot(latest) : null,
              };
            }
            if (store.casUpdate(key, from, to, token ?? -1)) {
              const updated = store.readRow(key);
              if (updated) return { applied: true, row: updated };
            }
            return { applied: false };
          },
        },
        effects: {
          START_PROVIDERS: () => {},
          NOTIFY_OWNER: () => {},
          CANCEL_PROVIDERS: () => {
            cancelCount += 1;
          },
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "r-reuse" }, "STOP_REQUESTED");
      expect(res).toMatchObject({
        ok: true,
        from: "DISPATCHING",
        to: "STOPPING",
        effects: ["CANCEL_PROVIDERS"],
        effectErrors: [],
        attempts: 2,
      });
      expect(loadCount).toBe(1);
      expect(cancelCount).toBe(1);
    });
  });

  describe("AC6: Fence ownership checks reject stale workers both before load commit and after mid-flight rotation", () => {
    const sessionMachine = defineMachine({
      name: "planningSession",
      context: context<{ readonly sessionId: string }>(),
      events: {
        POLLED: null,
        TURN_COMPLETED: null,
        ARCHIVE: null,
      },
      initial: "STREAMING",
      terminal: ["ARCHIVED"],
      transitions: {
        STREAMING: {
          POLLED: [{ to: "STREAMING", effects: ["REFRESH_HEARTBEAT"] }],
          TURN_COMPLETED: [{ to: "IDLE", effects: ["PERSIST_TURN"] }],
          ARCHIVE: [{ to: "ARCHIVED" }],
        },
        IDLE: {
          ARCHIVE: [{ to: "ARCHIVED" }],
        },
        ARCHIVED: {},
      },
      correlate: (ctx) => ({ sessionId: ctx.sessionId }),
    });

    it("FSM-1 AC6.1: rejects stale fence before transition or compareAndSet when row is already rotated at load", async () => {
      const db = new DatabaseSync(":memory:");
      db.exec(`
        CREATE TABLE sessions (
          tenant_id TEXT NOT NULL,
          id TEXT NOT NULL,
          status TEXT NOT NULL,
          turn_fence INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, id)
        ) STRICT;
      `);
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("kernos", "s1", "STREAMING", 8);

      let casCalls = 0;
      let effectCalls = 0;
      const logger = createSpyLogger();

      const runner = createRunner(sessionMachine, {
        logger,
        adapter: {
          async load(key: TenantKey) {
            const row = db
              .prepare("SELECT status, turn_fence FROM sessions WHERE tenant_id = ? AND id = ?")
              .get(key.tenantId, key.id) as
              | { status: "STREAMING" | "IDLE" | "ARCHIVED"; turn_fence: number }
              | undefined;
            if (!row) return null;
            return {
              state: row.status,
              ctx: { sessionId: key.id },
              token: row.turn_fence,
              row,
            };
          },
          async compareAndSet() {
            casCalls += 1;
            return { applied: false };
          },
        },
        effects: {
          REFRESH_HEARTBEAT: () => {
            effectCalls += 1;
          },
          PERSIST_TURN: () => {
            effectCalls += 1;
          },
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "s1" }, "POLLED", {
        isOwned: (snap) => snap.token === 7,
      });

      expect(res).toEqual({
        ok: false,
        reason: "OWNERSHIP_LOST",
        event: "POLLED",
        attempts: 1,
      });
      expect(casCalls).toBe(0);
      expect(effectCalls).toBe(0);

      const persisted = db
        .prepare("SELECT turn_fence FROM sessions WHERE tenant_id = ? AND id = ?")
        .get("kernos", "s1") as { turn_fence: number };
      expect(persisted.turn_fence).toBe(8);
    });

    it("FSM-1 AC6.2: classifies mid-flight fence rotation as OWNERSHIP_LOST on attempt 1 with 0 retries and 0 NoTransition warnings", async () => {
      const db = new DatabaseSync(":memory:");
      db.exec(`
        CREATE TABLE sessions (
          tenant_id TEXT NOT NULL,
          id TEXT NOT NULL,
          status TEXT NOT NULL,
          turn_fence INTEGER NOT NULL,
          PRIMARY KEY (tenant_id, id)
        ) STRICT;
      `);
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("kernos", "s1", "STREAMING", 7);

      let casCalls = 0;
      let effectCalls = 0;
      const logger = createSpyLogger();

      const runner = createRunner(sessionMachine, {
        maxAttempts: 1,
        logger,
        adapter: {
          async load(key: TenantKey) {
            const row = db
              .prepare("SELECT status, turn_fence FROM sessions WHERE tenant_id = ? AND id = ?")
              .get(key.tenantId, key.id) as
              | { status: "STREAMING" | "IDLE" | "ARCHIVED"; turn_fence: number }
              | undefined;
            if (!row) return null;
            return {
              state: row.status,
              ctx: { sessionId: key.id },
              token: row.turn_fence,
              row,
            };
          },
          async compareAndSet({ key, from, to, token }) {
            casCalls += 1;
            // Concurrent turn 8 rotates fence and archives the session mid-flight
            db.prepare(
              "UPDATE sessions SET status = 'ARCHIVED', turn_fence = 8 WHERE tenant_id = ? AND id = ?",
            ).run(key.tenantId, key.id);

            const info = db
              .prepare(
                "UPDATE sessions SET status = ? WHERE tenant_id = ? AND id = ? AND status = ? AND turn_fence = ?",
              )
              .run(to, key.tenantId, key.id, from, token ?? -1);
            if (Number(info.changes) === 1) {
              return { applied: true, row: { status: to, turn_fence: token ?? 7 } };
            }
            // Return current: undefined to exercise the classification-only reload at attempt === maxAttempts
            return { applied: false };
          },
        },
        effects: {
          REFRESH_HEARTBEAT: () => {
            effectCalls += 1;
          },
          PERSIST_TURN: () => {
            effectCalls += 1;
          },
        },
      });

      const res = await runner.dispatch({ tenantId: "kernos", id: "s1" }, "TURN_COMPLETED", {
        isOwned: (snap) => snap.token === 7,
      });

      expect(res).toEqual({
        ok: false,
        reason: "OWNERSHIP_LOST",
        event: "TURN_COMPLETED",
        attempts: 1,
      });
      expect(casCalls).toBe(1);
      expect(effectCalls).toBe(0);
      expect(logger.warns.map((w) => w.message)).toEqual([
        '[planningSession] Ownership lost on "TURN_COMPLETED"',
      ]);

      // Reset session to STREAMING with fence 7 so dispatchOrThrow exercises the mid-flight rotation path too
      db.prepare(
        "UPDATE sessions SET status = 'STREAMING', turn_fence = 7 WHERE tenant_id = 'kernos' AND id = 's1'",
      ).run();
      await expect(
        runner.dispatchOrThrow({ tenantId: "kernos", id: "s1" }, "TURN_COMPLETED", {
          isOwned: (snap) => snap.token === 7,
        }),
      ).rejects.toThrowError(OwnershipLostError);
      expect(casCalls).toBe(2);
      expect(logger.warns).toHaveLength(2);
      expect(logger.warns[1]?.message).toBe('[planningSession] Ownership lost on "TURN_COMPLETED"');
    });
  });

  it("FSM-1 AC7: executes effects once on concurrent double-dispatch and isolates throwing post-commit effects across remaining handlers", async () => {
    const store = createSqliteRunStore();
    store.seed("kernos", "run-1", "QUEUED", 0);

    let loadedCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    let startProvidersCount = 0;

    const raceRunner = createRunner(runMachine, {
      maxAttempts: 1,
      adapter: {
        async load(key: TenantKey) {
          const row = store.readRow(key);
          loadedCount += 1;
          if (loadedCount === 2) {
            releaseBarrier();
          }
          await barrier;
          return row ? store.toSnapshot(row) : null;
        },
        async compareAndSet({ key, from, to, token }) {
          if (store.casUpdate(key, from, to, token ?? -1)) {
            const updated = store.readRow(key);
            if (updated) return { applied: true, row: updated };
          }
          return { applied: false };
        },
      },
      effects: {
        START_PROVIDERS: () => {
          startProvidersCount += 1;
        },
        NOTIFY_OWNER: () => {},
        CANCEL_PROVIDERS: () => {},
      },
    });

    const [workerA, workerB] = await Promise.all([
      raceRunner.dispatch({ tenantId: "kernos", id: "run-1" }, "CLAIMED"),
      raceRunner.dispatch({ tenantId: "kernos", id: "run-1" }, "CLAIMED"),
    ]);

    const outcomes = [workerA, workerB];
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1);
    expect(outcomes.filter((r) => !r.ok && r.reason === "CONFLICT")).toHaveLength(1);
    expect(startProvidersCount).toBe(1);

    // Second part of AC7: 3 post-commit effects where the 2nd throws Error("webhook 502")
    const threeEffectsMachine = defineMachine({
      name: "multiEffectRun",
      context: context<{ readonly id: string }>(),
      events: {
        FINISH_STEP: null,
        ARCHIVE_STEP: null,
      },
      initial: "QUEUED",
      terminal: ["ARCHIVED"],
      transitions: {
        QUEUED: {
          FINISH_STEP: [{ to: "READY", effects: ["AUDIT_LOG", "SEND_WEBHOOK", "WARM_CACHE"] }],
        },
        READY: {
          ARCHIVE_STEP: [{ to: "ARCHIVED", effects: ["AUDIT_LOG", "SEND_WEBHOOK", "WARM_CACHE"] }],
        },
        ARCHIVED: {},
      },
      correlate: (ctx) => ({ runId: ctx.id }),
    });

    const multiStore = createSqliteRunStore();
    multiStore.seed("kernos", "run-2", "QUEUED", 0);
    const executionOrder: string[] = [];

    const multiRunner = createRunner(threeEffectsMachine, {
      adapter: {
        async load(key: TenantKey) {
          const row = multiStore.readRow(key);
          if (!row) return null;
          return {
            state: row.status as "QUEUED" | "READY" | "ARCHIVED",
            ctx: { id: row.id },
            token: row.version,
            row,
          };
        },
        async compareAndSet({ key, from, to, token }) {
          if (
            multiStore.casUpdate(key, from as RunRow["status"], to as RunRow["status"], token ?? -1)
          ) {
            const updated = multiStore.readRow(key);
            if (updated) return { applied: true, row: updated };
          }
          return { applied: false };
        },
      },
      effects: {
        AUDIT_LOG: () => {
          executionOrder.push("AUDIT_LOG");
        },
        SEND_WEBHOOK: () => {
          executionOrder.push("SEND_WEBHOOK");
          throw new Error("webhook 502");
        },
        WARM_CACHE: () => {
          executionOrder.push("WARM_CACHE");
        },
      },
    });

    const dispatchRes = await multiRunner.dispatch(
      { tenantId: "kernos", id: "run-2" },
      "FINISH_STEP",
    );
    expect(dispatchRes.ok).toBe(true);
    if (dispatchRes.ok) {
      expect(dispatchRes.to).toBe("READY");
      expect(dispatchRes.effectErrors).toHaveLength(1);
      expect(dispatchRes.effectErrors[0]?.effect).toBe("SEND_WEBHOOK");
    }
    expect(executionOrder).toEqual(["AUDIT_LOG", "SEND_WEBHOOK", "WARM_CACHE"]);

    executionOrder.length = 0;
    let caught: unknown;
    try {
      await multiRunner.dispatchOrThrow({ tenantId: "kernos", id: "run-2" }, "ARCHIVE_STEP");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EffectsFailedError);
    const effectsErr = caught as EffectsFailedError<{ readonly to: string }>;
    expect(effectsErr.code).toBe("EFFECTS_FAILED");
    expect(effectsErr.result.to).toBe("ARCHIVED");
    expect(executionOrder).toEqual(["AUDIT_LOG", "SEND_WEBHOOK", "WARM_CACHE"]);
    expect(multiStore.readRow({ tenantId: "kernos", id: "run-2" })?.status).toBe("ARCHIVED");
  });

  describe("AC8: Multi-machine transactions stage commit logs and effects via deferEffects and drop both on rollback", () => {
    const workspaceMachine = defineMachine({
      name: "workspace",
      context: context<{ readonly workspaceId: string; readonly allowBuild: boolean }>(),
      events: {
        DEPLOY_READY: null,
      },
      initial: "PUBLISHING",
      terminal: ["LIVE"],
      transitions: {
        PUBLISHING: {
          DEPLOY_READY: [
            {
              to: "BUILDING",
              guard: ({ ctx }) => ctx.allowBuild,
              effects: ["EMIT_WORKSPACE_BUILDING"],
            },
          ],
        },
        BUILDING: {},
        LIVE: {},
      },
      correlate: (ctx) => ({ workspaceId: ctx.workspaceId }),
    });

    const publishAttemptMachine = defineMachine({
      name: "publishAttempt",
      context: context<{ readonly attemptId: string }>(),
      events: {
        MARK_READY: null,
      },
      initial: "DEPLOY_TRIGGERED",
      terminal: ["READY"],
      transitions: {
        DEPLOY_TRIGGERED: {
          MARK_READY: [{ to: "READY", effects: ["EMIT_ATTEMPT_READY"] }],
        },
        READY: {},
      },
      correlate: (ctx) => ({ attemptId: ctx.attemptId }),
    });

    function setupMultiMachineDb(allowWorkspaceBuild: boolean) {
      const db = new DatabaseSync(":memory:");
      db.exec(`
        CREATE TABLE workspaces (
          tenant_id TEXT NOT NULL,
          id TEXT NOT NULL,
          status TEXT NOT NULL,
          PRIMARY KEY (tenant_id, id)
        ) STRICT;
        CREATE TABLE publish_attempts (
          tenant_id TEXT NOT NULL,
          id TEXT NOT NULL,
          status TEXT NOT NULL,
          PRIMARY KEY (tenant_id, id)
        ) STRICT;
      `);
      db.prepare("INSERT INTO workspaces VALUES (?, ?, ?)").run("kernos", "ws-1", "PUBLISHING");
      db.prepare("INSERT INTO publish_attempts VALUES (?, ?, ?)").run(
        "kernos",
        "att-1",
        "DEPLOY_TRIGGERED",
      );

      const logger = createSpyLogger();
      const executedEffects: string[] = [];

      const wsRunner = createRunner(workspaceMachine, {
        logger,
        adapter: {
          async load(key: TenantKey) {
            const row = db
              .prepare("SELECT status FROM workspaces WHERE tenant_id = ? AND id = ?")
              .get(key.tenantId, key.id) as
              | { status: "PUBLISHING" | "BUILDING" | "LIVE" }
              | undefined;
            return row
              ? {
                  state: row.status,
                  ctx: { workspaceId: key.id, allowBuild: allowWorkspaceBuild },
                  row,
                }
              : null;
          },
          async compareAndSet({ key, from, to }) {
            const info = db
              .prepare(
                "UPDATE workspaces SET status = ? WHERE tenant_id = ? AND id = ? AND status = ?",
              )
              .run(to, key.tenantId, key.id, from);
            return Number(info.changes) === 1
              ? { applied: true, row: { status: to } }
              : { applied: false };
          },
        },
        effects: {
          EMIT_WORKSPACE_BUILDING: () => {
            executedEffects.push("EMIT_WORKSPACE_BUILDING");
          },
        },
      });

      const attemptRunner = createRunner(publishAttemptMachine, {
        logger,
        adapter: {
          async load(key: TenantKey) {
            const row = db
              .prepare("SELECT status FROM publish_attempts WHERE tenant_id = ? AND id = ?")
              .get(key.tenantId, key.id) as { status: "DEPLOY_TRIGGERED" | "READY" } | undefined;
            return row ? { state: row.status, ctx: { attemptId: key.id }, row } : null;
          },
          async compareAndSet({ key, from, to }) {
            const info = db
              .prepare(
                "UPDATE publish_attempts SET status = ? WHERE tenant_id = ? AND id = ? AND status = ?",
              )
              .run(to, key.tenantId, key.id, from);
            return Number(info.changes) === 1
              ? { applied: true, row: { status: to } }
              : { applied: false };
          },
        },
        effects: {
          EMIT_ATTEMPT_READY: () => {
            executedEffects.push("EMIT_ATTEMPT_READY");
          },
        },
      });

      let midTransactionAttemptStatus: string | undefined;
      let midTransactionEffectsCount = -1;
      let midTransactionCommitLogsCount = -1;
      let stagedCountBeforeRollback = 0;
      async function runCoordinatedTransaction(): Promise<void> {
        const staged: Array<() => Promise<void>> = [];
        const deferEffects = (fn: () => Promise<void>) => {
          staged.push(fn);
        };

        db.exec("BEGIN IMMEDIATE");
        try {
          await attemptRunner.dispatchOrThrow({ tenantId: "kernos", id: "att-1" }, "MARK_READY", {
            deferEffects,
          });
          stagedCountBeforeRollback = staged.length;
          midTransactionAttemptStatus = (
            db
              .prepare(
                "SELECT status FROM publish_attempts WHERE tenant_id = 'kernos' AND id = 'att-1'",
              )
              .get() as { status: string }
          ).status;
          midTransactionEffectsCount = executedEffects.length;
          midTransactionCommitLogsCount = logger.infos.filter((entry) =>
            entry.message.includes("Transition committed"),
          ).length;
          await wsRunner.dispatchOrThrow({ tenantId: "kernos", id: "ws-1" }, "DEPLOY_READY", {
            deferEffects,
          });
          midTransactionEffectsCount = executedEffects.length;
          midTransactionCommitLogsCount = logger.infos.filter((entry) =>
            entry.message.includes("Transition committed"),
          ).length;
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }

        for (const runStaged of staged) {
          await runStaged();
        }
      }

      return {
        db,
        logger,
        executedEffects,
        runCoordinatedTransaction,
        getMidTransactionAttemptStatus: () => midTransactionAttemptStatus,
        getStagedCountBeforeRollback: () => stagedCountBeforeRollback,
        getMidTransactionCounts: () => ({
          effects: midTransactionEffectsCount,
          commitLogs: midTransactionCommitLogsCount,
        }),
      };
    }

    it("FSM-1 AC8.1: runs staged Transition committed logs and effects once outer SQL transaction commits", async () => {
      const {
        db,
        logger,
        executedEffects,
        runCoordinatedTransaction,
        getMidTransactionAttemptStatus,
        getMidTransactionCounts,
      } = setupMultiMachineDb(true);

      await runCoordinatedTransaction();
      expect(getMidTransactionAttemptStatus()).toBe("READY");
      expect(getMidTransactionCounts()).toEqual({ effects: 0, commitLogs: 0 });

      const attemptRow = db
        .prepare("SELECT status FROM publish_attempts WHERE tenant_id = 'kernos' AND id = 'att-1'")
        .get() as { status: string };
      const wsRow = db
        .prepare("SELECT status FROM workspaces WHERE tenant_id = 'kernos' AND id = 'ws-1'")
        .get() as { status: string };

      expect(attemptRow.status).toBe("READY");
      expect(wsRow.status).toBe("BUILDING");
      expect(
        logger.infos.filter((entry) => entry.message.includes("Transition committed")),
      ).toHaveLength(2);
      expect(executedEffects).toEqual(["EMIT_ATTEMPT_READY", "EMIT_WORKSPACE_BUILDING"]);
    });

    it("FSM-1 AC8.2: drops both Transition committed logs and post-commit effects when outer SQL transaction rolls back", async () => {
      const {
        db,
        logger,
        executedEffects,
        runCoordinatedTransaction,
        getMidTransactionAttemptStatus,
        getStagedCountBeforeRollback,
        getMidTransactionCounts,
      } = setupMultiMachineDb(false);

      await expect(runCoordinatedTransaction()).rejects.toThrowError(GuardBlockedError);
      expect(getStagedCountBeforeRollback()).toBe(1);
      expect(getMidTransactionAttemptStatus()).toBe("READY");
      expect(getMidTransactionCounts()).toEqual({ effects: 0, commitLogs: 0 });

      const attemptRow = db
        .prepare("SELECT status FROM publish_attempts WHERE tenant_id = 'kernos' AND id = 'att-1'")
        .get() as { status: string };
      const wsRow = db
        .prepare("SELECT status FROM workspaces WHERE tenant_id = 'kernos' AND id = 'ws-1'")
        .get() as { status: string };

      expect(attemptRow.status).toBe("DEPLOY_TRIGGERED");
      expect(wsRow.status).toBe("PUBLISHING");
      expect(
        logger.infos.filter((entry) => entry.message.includes("Transition committed")),
      ).toHaveLength(0);
      expect(executedEffects).toEqual([]);
    });
  });

  it("FSM-1 AC13: keeps pure machine probes silent while runner logs commits, guard errors, and CAS conflicts at exact levels", async () => {
    const correlateSpy = vi.fn((ctx: { readonly sessionId: string }) => ({
      sessionId: ctx.sessionId,
    }));

    const sessionMachine = defineMachine({
      name: "buildSession",
      context: context<{ readonly sessionId: string }>(),
      events: {
        START_STREAM: null,
        BOOM: null,
      },
      initial: "IDLE",
      terminal: ["DONE"],
      transitions: {
        IDLE: {
          START_STREAM: [{ to: "ACTIVE" }],
        },
        ACTIVE: {
          START_STREAM: [{ to: "STREAMING" }],
          BOOM: [
            {
              to: "DONE",
              guard: () => {
                throw new Error("bad state");
              },
            },
          ],
        },
        STREAMING: {},
        DONE: {},
      },
      correlate: correlateSpy,
    });

    const logger = createSpyLogger();

    // Pure machine calls must invoke logger 0 times and correlate 0 times
    sessionMachine.transition("IDLE", "START_STREAM", { sessionId: "s-1" });
    sessionMachine.can("ACTIVE", "START_STREAM", { sessionId: "s-1" });
    sessionMachine.validEvents("ACTIVE");
    sessionMachine.validEvents("ACTIVE", { sessionId: "s-1" });

    expect(logger.infos).toHaveLength(0);
    expect(logger.warns).toHaveLength(0);
    expect(logger.errors).toHaveLength(0);
    expect(correlateSpy).toHaveBeenCalledTimes(0);

    let mode: "win-attempt-2" | "exhaust-conflict" | "normal" = "win-attempt-2";
    let state: "IDLE" | "ACTIVE" | "STREAMING" | "DONE" = "IDLE";
    let casStep = 0;

    const runner = createRunner(sessionMachine, {
      maxAttempts: 2,
      logger,
      adapter: {
        async load() {
          return {
            state,
            ctx: { sessionId: "s-1" },
            token: casStep,
            row: { state },
          };
        },
        async compareAndSet({ to }) {
          casStep += 1;
          if (mode === "win-attempt-2" && casStep === 1) {
            state = "ACTIVE";
            return { applied: false };
          }
          if (mode === "exhaust-conflict") {
            return { applied: false };
          }
          state = to;
          return { applied: true, row: { state } };
        },
      },
    });

    // 1. Transition winning on attempt 2 (IDLE -> ACTIVE concurrent, then ACTIVE -> STREAMING)
    const winRes = await runner.dispatch({ tenantId: "kernos", id: "s-1" }, "START_STREAM");
    expect(winRes).toMatchObject({
      ok: true,
      from: "ACTIVE",
      to: "STREAMING",
      attempts: 2,
    });

    // 2. Exhausted 2-attempt conflict
    state = "ACTIVE";
    mode = "exhaust-conflict";
    const conflictRes = await runner.dispatch({ tenantId: "kernos", id: "s-1" }, "START_STREAM");
    expect(conflictRes).toEqual({
      ok: false,
      reason: "CONFLICT",
      event: "START_STREAM",
      attempts: 2,
    });

    // 3. Throwing "BOOM" guard failure
    mode = "normal";
    const boomRes = await runner.dispatch({ tenantId: "kernos", id: "s-1" }, "BOOM");
    expect(boomRes).toEqual({
      ok: false,
      reason: "GUARD_FAULT",
      from: "ACTIVE",
      event: "BOOM",
      attempts: 1,
      rule: "ACTIVE:BOOM:0",
      branch: 0,
      cause: new Error("bad state"),
    });

    // 4. Attempt-1 NO_TRANSITION (from STREAMING)
    state = "STREAMING";
    const noTransRes = await runner.dispatch({ tenantId: "kernos", id: "s-1" }, "START_STREAM");
    expect(noTransRes).toEqual({
      ok: false,
      reason: "NO_TRANSITION",
      from: "STREAMING",
      event: "START_STREAM",
      attempts: 1,
    });

    expect(logger.infos).toHaveLength(1);
    expect(logger.infos[0]?.meta).toMatchObject({
      sessionId: "s-1",
      attempts: 2,
      from: "ACTIVE",
      to: "STREAMING",
    });

    expect(logger.warns).toHaveLength(4);
    expect(logger.warns.filter((w) => w.message.includes("Retryable CAS contention"))).toHaveLength(
      2,
    );
    expect(
      logger.warns.filter((w) => w.message.includes("Transition conflict exhausted")),
    ).toHaveLength(1);
    expect(logger.warns.filter((w) => w.message.includes("Guard blocked"))).toHaveLength(0);
    expect(logger.warns.filter((w) => w.message.includes("NoTransition"))).toHaveLength(1);
    expect(logger.errors).toHaveLength(1);
    expect(logger.errors[0]?.message).toContain("Transition guard fault");
    expect(logger.errors[0]?.meta).toMatchObject({
      from: "ACTIVE",
      event: "BOOM",
      rule: "ACTIVE:BOOM:0",
      branch: 0,
      attempts: 1,
      error: "bad state",
    });
  });

  it("handles multi-attempt isOwned branches, deferred effect failures, null-prototype throws, throwing loggers, and prototype effect tags", async () => {
    // 1. Prototype effect tag (`toString`) is rejected without explicit own handler
    const protoEffMachine = defineMachine({
      name: "protoEffect",
      events: { GO: null },
      initial: "A",
      transitions: {
        A: { GO: [{ to: "B", effects: ["toString"] }] },
        B: {},
      },
    });
    expect(() =>
      createRunner(protoEffMachine, {
        adapter: { load: async () => null, compareAndSet: async () => ({ applied: false }) },
        effects: {} as never,
      } as never),
    ).toThrow(/missing effect handler for "toString"/);

    // 2. Multi-attempt isOwned branches: non-null current rotation, reload rotation on attempt 2, final reload undefined -> NOT_FOUND, final reload owned -> CONFLICT
    const fenceMachine = defineMachine({
      name: "fenceMulti",
      context: context<{ readonly id: string; readonly fence: number }>(),
      events: { STEP: null },
      initial: "A",
      transitions: { A: { STEP: [{ to: "B" }] }, B: {} },
    });

    // 2a. Non-null `current` with rotated fence stops immediately as OWNERSHIP_LOST
    const rCurrentFence = createRunner(fenceMachine, {
      maxAttempts: 3,
      adapter: {
        async load() {
          return { state: "A" as const, ctx: { id: "1", fence: 7 }, token: 1, row: {} };
        },
        async compareAndSet() {
          return {
            applied: false,
            current: { state: "A" as const, ctx: { id: "1", fence: 8 }, token: 2, row: {} },
          };
        },
      },
    });
    expect(
      await rCurrentFence.dispatch("1", "STEP", { isOwned: (s) => s.ctx.fence === 7 }),
    ).toEqual({ ok: false, reason: "OWNERSHIP_LOST", event: "STEP", attempts: 1 });

    // 2b. Reload on attempt 2 sees rotated fence -> OWNERSHIP_LOST at top of loop
    let loadCall = 0;
    const rReloadFence = createRunner(fenceMachine, {
      maxAttempts: 3,
      adapter: {
        async load() {
          loadCall += 1;
          const fence = loadCall === 1 ? 7 : 8;
          return { state: "A" as const, ctx: { id: "1", fence }, token: loadCall, row: {} };
        },
        async compareAndSet() {
          return { applied: false };
        },
      },
    });
    expect(await rReloadFence.dispatch("1", "STEP", { isOwned: (s) => s.ctx.fence === 7 })).toEqual(
      { ok: false, reason: "OWNERSHIP_LOST", event: "STEP", attempts: 2 },
    );

    // 2c. Final-attempt reload returning `undefined` maps cleanly to NOT_FOUND
    let seenLoad = 0;
    const rDeletedMidFlight = createRunner(fenceMachine, {
      maxAttempts: 1,
      adapter: {
        async load() {
          seenLoad += 1;
          return seenLoad === 1
            ? { state: "A" as const, ctx: { id: "1", fence: 7 }, token: 1, row: {} }
            : undefined;
        },
        async compareAndSet() {
          return { applied: false };
        },
      },
    });
    expect(
      await rDeletedMidFlight.dispatch("1", "STEP", { isOwned: (s) => s.ctx.fence === 7 }),
    ).toEqual({ ok: false, reason: "NOT_FOUND", event: "STEP", attempts: 1 });

    // 2d. Final-attempt reload where isOwned still passes classifies as CONFLICT
    const spyLog = createSpyLogger();
    const rStillOwnedConflict = createRunner(fenceMachine, {
      maxAttempts: 1,
      logger: spyLog,
      adapter: {
        async load() {
          return { state: "A" as const, ctx: { id: "1", fence: 7 }, token: 1, row: {} };
        },
        async compareAndSet() {
          return { applied: false };
        },
      },
    });
    expect(
      await rStillOwnedConflict.dispatch("1", "STEP", { isOwned: (s) => s.ctx.fence === 7 }),
    ).toEqual({ ok: false, reason: "CONFLICT", event: "STEP", attempts: 1 });
    expect(spyLog.warns.some((w) => w.message.includes("Transition conflict exhausted"))).toBe(
      true,
    );

    // 3. Null-prototype thrown object + throwing logger isolation + deferEffects once-guard and EffectsFailedError
    const nullProtoBoom: Record<string, unknown> = Object.create(null);
    nullProtoBoom.reason = "raw-null-proto";

    const effectOrder: string[] = [];
    const resilientMachine = defineMachine({
      name: "resilient",
      context: context<{ readonly id: string }>(),
      events: { GO: null, GUARD_NULL: null, ADAPTER_NULL: null },
      initial: "A",
      transitions: {
        A: {
          GO: [{ to: "B", effects: ["E1", "E2"] }],
          GUARD_NULL: [
            {
              to: "B",
              guard: () => {
                throw nullProtoBoom;
              },
            },
          ],
          ADAPTER_NULL: [{ to: "B" }],
        },
        B: {},
      },
    });

    const brokenLogger = {
      info() {
        throw new Error("log sink down");
      },
      warn() {
        throw new Error("log sink down");
      },
      error() {
        throw new Error("log sink down");
      },
    };

    const resilientRunner = createRunner(resilientMachine, {
      logger: brokenLogger,
      adapter: {
        async load() {
          return { state: "A" as const, ctx: { id: "1" }, row: { ok: true } };
        },
        async compareAndSet({ event }) {
          if (event === "ADAPTER_NULL") throw nullProtoBoom;
          return { applied: true, row: { ok: true } };
        },
      },
      effects: {
        E1: () => {
          effectOrder.push("E1");
          throw nullProtoBoom;
        },
        E2: () => {
          effectOrder.push("E2");
        },
      },
    });

    // Adapter rethrows exact null-prototype object unchanged
    await expect(resilientRunner.dispatch("1", "ADAPTER_NULL")).rejects.toBe(nullProtoBoom);

    // Guard throwing null-prototype object returns GUARD_FAULT cleanly, with the object as cause
    const guardNullRes = await resilientRunner.dispatch("1", "GUARD_NULL");
    expect(guardNullRes).toMatchObject({ ok: false, reason: "GUARD_FAULT", branch: 0 });
    expect(guardNullRes.ok === false && "cause" in guardNullRes && guardNullRes.cause).toBe(
      nullProtoBoom,
    );

    // Committed write with throwing logger still executes E1 and E2
    const inlineRes = await resilientRunner.dispatch("1", "GO");
    expect(inlineRes.ok).toBe(true);
    expect(effectOrder).toEqual(["E1", "E2"]);

    // Deferred execution returns immediately, throws EffectsFailedError on flush, and once-guards repeat calls
    effectOrder.length = 0;
    let capturedThunk: (() => Promise<void>) | undefined;
    const deferredImmediate = await resilientRunner.dispatchOrThrow("1", "GO", {
      deferEffects: (fn) => {
        capturedThunk = fn;
      },
    });
    expect(deferredImmediate.effectErrors).toEqual([]);
    expect(effectOrder).toEqual([]);
    expect(capturedThunk).toBeDefined();
    await expect(capturedThunk?.()).rejects.toBeInstanceOf(EffectsFailedError);
    expect(effectOrder).toEqual(["E1", "E2"]);
    // Calling capturedThunk a second time returns the cached rejected promise without re-running handlers
    await expect(capturedThunk?.()).rejects.toBeInstanceOf(EffectsFailedError);
    expect(effectOrder).toEqual(["E1", "E2"]);
  });

  describe("AC15: Cross-tenant dispatch attempts preserve key identity and cannot read, mutate, or trigger effects on another tenant's row", () => {
    const orderMachine = defineMachine({
      name: "domainOrder",
      context: context<{ readonly orderId: string }>(),
      events: {
        PAY_SUCCESS: null,
      },
      initial: "PAYMENT_PENDING",
      terminal: ["FULFILLED"],
      transitions: {
        PAYMENT_PENDING: {
          PAY_SUCCESS: [{ to: "FULFILLED", effects: ["PROVISION_DOMAIN"] }],
        },
        FULFILLED: {},
      },
      correlate: (ctx) => ({ orderId: ctx.orderId }),
    });

    function setupTenantOrders() {
      const db = new DatabaseSync(":memory:");
      db.exec(`
        CREATE TABLE domain_orders (
          tenant_id TEXT NOT NULL,
          id TEXT NOT NULL,
          status TEXT NOT NULL,
          PRIMARY KEY (tenant_id, id)
        ) STRICT;
      `);
      db.prepare("INSERT INTO domain_orders VALUES (?, ?, ?)").run(
        "kernos",
        "ord-1",
        "PAYMENT_PENDING",
      );
      db.prepare("INSERT INTO domain_orders VALUES (?, ?, ?)").run(
        "rival",
        "ord-2",
        "PAYMENT_PENDING",
      );

      const observedKeys: TenantKey[] = [];
      const provisionedForTenant: string[] = [];

      const runner = createRunner(orderMachine, {
        adapter: {
          async load(key: TenantKey) {
            observedKeys.push(key);
            const row = db
              .prepare(
                "SELECT tenant_id, id, status FROM domain_orders WHERE tenant_id = ? AND id = ?",
              )
              .get(key.tenantId, key.id) as
              | { tenant_id: string; id: string; status: "PAYMENT_PENDING" | "FULFILLED" }
              | undefined;
            return row ? { state: row.status, ctx: { orderId: row.id }, row } : null;
          },
          async compareAndSet({ key, from, to }) {
            observedKeys.push(key);
            const info = db
              .prepare(
                "UPDATE domain_orders SET status = ? WHERE tenant_id = ? AND id = ? AND status = ?",
              )
              .run(to, key.tenantId, key.id, from);
            return Number(info.changes) === 1
              ? { applied: true, row: { tenant_id: key.tenantId, id: key.id, status: to } }
              : { applied: false };
          },
        },
        effects: {
          PROVISION_DOMAIN: ({ key }) => {
            observedKeys.push(key);
            provisionedForTenant.push(`${key.tenantId}:${key.id}`);
          },
        },
      });

      const readStatus = (tenantId: string, id: string) =>
        (
          db
            .prepare("SELECT status FROM domain_orders WHERE tenant_id = ? AND id = ?")
            .get(tenantId, id) as { status: string }
        ).status;

      return { db, runner, observedKeys, provisionedForTenant, readStatus };
    }

    it("FSM-1 AC15.1: returns NOT_FOUND with 0 effects and exact === key pass-through when rival dispatches against kernos ord-1", async () => {
      const { runner, observedKeys, provisionedForTenant, readStatus } = setupTenantOrders();
      const callerKey: TenantKey = { tenantId: "rival", id: "ord-1" };

      const res = await runner.dispatch(callerKey, "PAY_SUCCESS");
      expect(res).toEqual({
        ok: false,
        reason: "NOT_FOUND",
        event: "PAY_SUCCESS",
        attempts: 1,
      });
      expect(observedKeys.length).toBeGreaterThan(0);
      for (const seen of observedKeys) {
        expect(seen).toBe(callerKey);
      }
      expect(provisionedForTenant).toEqual([]);
      expect(readStatus("kernos", "ord-1")).toBe("PAYMENT_PENDING");
    });

    it("FSM-1 AC15.2: throws EntityNotFoundError with 0 effects when rival calls dispatchOrThrow against kernos ord-1", async () => {
      const { runner, observedKeys, provisionedForTenant, readStatus } = setupTenantOrders();
      const callerKey: TenantKey = { tenantId: "rival", id: "ord-1" };

      await expect(runner.dispatchOrThrow(callerKey, "PAY_SUCCESS")).rejects.toThrowError(
        EntityNotFoundError,
      );
      expect(observedKeys.length).toBeGreaterThan(0);
      for (const seen of observedKeys) {
        expect(seen).toBe(callerKey);
      }
      expect(provisionedForTenant).toEqual([]);
      expect(readStatus("kernos", "ord-1")).toBe("PAYMENT_PENDING");
    });

    it("FSM-1 AC15.3: mutates only rival ord-2 with exact === key reference while kernos ord-1 remains untouched", async () => {
      const { db, runner, observedKeys, provisionedForTenant, readStatus } = setupTenantOrders();
      const callerKey: TenantKey = { tenantId: "rival", id: "ord-2" };

      const res = await runner.dispatch(callerKey, "PAY_SUCCESS");
      expect(res.ok).toBe(true);
      expect(observedKeys).toHaveLength(3);
      for (const seen of observedKeys) {
        expect(seen).toBe(callerKey);
      }
      expect(provisionedForTenant).toEqual(["rival:ord-2"]);
      expect(readStatus("rival", "ord-2")).toBe("FULFILLED");
      expect(readStatus("kernos", "ord-1")).toBe("PAYMENT_PENDING");

      // Colliding row id ("ord-1") across both tenants still isolates rival from kernos
      db.prepare("INSERT INTO domain_orders VALUES (?, ?, ?)").run(
        "rival",
        "ord-1",
        "PAYMENT_PENDING",
      );
      const collidingRes = await runner.dispatch({ tenantId: "rival", id: "ord-1" }, "PAY_SUCCESS");
      expect(collidingRes.ok).toBe(true);
      expect(readStatus("rival", "ord-1")).toBe("FULFILLED");
      expect(readStatus("kernos", "ord-1")).toBe("PAYMENT_PENDING");
    });
  });

  describe("Runner fault isolation, deferEffects registration, and telemetry hardening", () => {
    type TenantKey = { readonly tenantId: string; readonly id: string };

    function createHostileRunnerHarness() {
      const guardRootErr = new Error("guard-boom");
      const hostileMachine = defineMachine({
        name: "hostileRunner",
        context: context<{ readonly id: string }>(),
        events: {
          GO: null,
          GUARD_THROW: null,
        },
        initial: "A",
        terminal: ["B"],
        transitions: {
          A: {
            GO: [{ to: "B", effects: ["E1", "E2"] }],
            GUARD_THROW: [
              {
                to: "B",
                guard: () => {
                  throw guardRootErr;
                },
              },
            ],
          },
          B: {},
        },
        correlate: (c) => ({ rowId: c.id }),
      });

      const logger = createSpyLogger();
      const fired: string[] = [];
      let badAdapterErr: Error | undefined;
      let shouldThrowHostileAdapter = false;
      let dbCalls = 0;

      const runner = createRunner(hostileMachine, {
        logger: {
          info(msg, meta) {
            logger.info(msg, meta);
            return Promise.reject(new Error("async-log-rejected")) as unknown as undefined;
          },
          warn: logger.warn,
          error: logger.error,
        },
        adapter: {
          async load(key: TenantKey) {
            dbCalls += 1;
            if (shouldThrowHostileAdapter) {
              badAdapterErr = new Error("orig");
              Object.defineProperty(badAdapterErr, "message", {
                get() {
                  throw new Error("getter-explosion");
                },
              });
              throw badAdapterErr;
            }
            return { state: "A" as const, ctx: { id: key.id }, row: { id: key.id } };
          },
          async compareAndSet() {
            dbCalls += 1;
            return { applied: true, row: { id: "1" } };
          },
        },
        effects: {
          E1: () => {
            fired.push("E1");
            const badEffErr = new Error("eff");
            Object.defineProperty(badEffErr, "message", {
              get() {
                throw new Error("effect-message-getter-explosion");
              },
            });
            throw badEffErr;
          },
          E2: () => {
            fired.push("E2");
          },
        },
      });

      return {
        guardRootErr,
        logger,
        fired,
        runner,
        getDbCalls: () => dbCalls,
        getBadAdapterErr: () => badAdapterErr,
        setThrowHostileAdapter: (v: boolean) => {
          shouldThrowHostileAdapter = v;
        },
      };
    }

    it("FSM-1 AC8.3: enforces synchronous deferEffects registration and disarms captured thunks on sync throw, async return, or hostile thenable", async () => {
      const { logger, fired, runner, getDbCalls } = createHostileRunnerHarness();

      // 1. deferEffects registration pushes fn then throws -> logs post-CAS warn immediately, and flushing queue afterwards runs 0 effects & 0 commit logs
      const leakedQueue: Array<() => Promise<void>> = [];
      await expect(
        runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          deferEffects: (fn) => {
            leakedQueue.push(fn);
            throw new Error("tx-aborted-after-push");
          },
        }),
      ).rejects.toThrow("tx-aborted-after-push");
      expect(leakedQueue).toHaveLength(1);
      expect(
        logger.warns.some((entry) =>
          entry.message.includes("deferEffects registration failed after CAS write"),
        ),
      ).toBe(true);
      await leakedQueue[0]?.();
      expect(fired).toEqual([]);
      expect(
        logger.infos.filter((entry) => entry.message.includes("Transition committed")),
      ).toHaveLength(0);

      // 2. async deferEffects passed via cast rejects synchronously with InvalidRunnerConfigError, suppresses unhandledRejection, emits 0 post-CAS warns, and disarms thunk even across multiple microtasks
      const warnsBeforeAsyncCase = logger.warns.length;
      const asyncLeakedQueue: Array<() => Promise<void>> = [];
      await expect(
        runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          deferEffects: (async (fn: () => Promise<void>) => {
            asyncLeakedQueue.push(fn);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            throw new Error("async-reg-rejected-after-3-ticks");
          }) as unknown as (fn: () => Promise<void>) => void,
        }),
      ).rejects.toThrow(/deferEffects must register synchronously/);
      await new Promise((resolve) => setImmediate(resolve));
      await asyncLeakedQueue[0]?.();
      expect(fired).toEqual([]);
      expect(logger.errors).toHaveLength(0);
      expect(logger.warns.length).toBe(warnsBeforeAsyncCase);

      // 3. Hostile thenable getter logs warn once and disarms effects
      const warnCountBeforeHostileThen = logger.warns.length;
      // biome-ignore lint/suspicious/noThenProperty: intentional hostile thenable test fixture
      const hostileThenable = Object.defineProperty({}, "then", {
        get() {
          throw new Error("hostile-then-getter");
        },
      });
      await expect(
        runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          deferEffects: (() => hostileThenable) as unknown as (fn: () => Promise<void>) => void,
        }),
      ).rejects.toThrow("hostile-then-getter");
      expect(logger.warns.length - warnCountBeforeHostileThen).toBe(1);
      expect(fired).toEqual([]);

      // 4. Async deferEffects that invokes fn() synchronously before returning a Promise is rejected BEFORE CAS (0 DB calls, 0 effects)
      const dbCallsBeforeAsyncPrecheck = getDbCalls();
      await expect(
        runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          deferEffects: (async (fn: () => Promise<void>) => {
            void fn();
            await Promise.resolve();
            throw new Error("async-sync-call-then-reject");
          }) as unknown as (fn: () => Promise<void>) => void,
        }),
      ).rejects.toThrow(/deferEffects must register synchronously/);
      await new Promise((resolve) => setImmediate(resolve));
      expect(getDbCalls() - dbCallsBeforeAsyncPrecheck).toBe(0);
      expect(fired).toEqual([]);

      // 5. Synchronous fn()-then-throw deferEffects logs warn delta === 1 and fires 0 effects and 0 commit logs
      const warnBeforeSyncThrow = logger.warns.length;
      await expect(
        runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          deferEffects: (fn) => {
            void fn();
            throw new Error("sync-call-then-throw");
          },
        }),
      ).rejects.toThrow("sync-call-then-throw");
      expect(logger.warns.length - warnBeforeSyncThrow).toBe(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(fired).toEqual([]);

      // 6. Synchronous fn() followed by returning hostileThenable disarms fn() and logs warn delta === 1
      const warnBeforeFnThenHostile = logger.warns.length;
      await expect(
        runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          deferEffects: ((fn: () => Promise<void>) => {
            void fn();
            return hostileThenable;
          }) as unknown as (fn: () => Promise<void>) => void,
        }),
      ).rejects.toThrow("hostile-then-getter");
      expect(logger.warns.length - warnBeforeFnThenHostile).toBe(1);
      await Promise.resolve();
      expect(fired).toEqual([]);
      expect(
        logger.infos.filter((entry) => entry.message.includes("Transition committed")),
      ).toHaveLength(0);

      // 7. Plain arrow returning a Generator / Iterator (`(run) => stage(run)`) is rejected at compile time and runtime
      function* stageGen(run: () => Promise<void>) {
        yield run;
      }
      if (false as boolean) {
        await runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          // @ts-expect-error deferEffects returning a Generator/Iterator must fail type-checking
          deferEffects: (run) => stageGen(run),
        });
      }
      await expect(
        runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
          deferEffects: ((run: () => Promise<void>) => stageGen(run)) as unknown as (
            fn: () => Promise<void>,
          ) => void,
        }),
      ).rejects.toThrow(/must not return a Promise or generator/);
      expect(fired).toEqual([]);
      expect(
        logger.infos.filter((entry) => entry.message.includes("Transition committed")),
      ).toHaveLength(0);
    });

    it("FSM-1 AC13.2: isolates hostile Error.message getters in effects and adapters, fails closed on async isOwned, and preserves GuardFaultError.cause", async () => {
      const { guardRootErr, logger, fired, runner, getBadAdapterErr, setThrowHostileAdapter } =
        createHostileRunnerHarness();

      // 1. Hostile Error.message getter in E1 does not abort E2 and resolves cleanly with effectErrors
      const effRes = await runner.dispatch({ tenantId: "kernos", id: "1" }, "GO");
      expect(effRes.ok).toBe(true);
      if (effRes.ok) {
        expect(effRes.effectErrors).toHaveLength(1);
      }
      expect(fired).toEqual(["E1", "E2"]);

      // 2. Hostile Error.message getter on adapter error logs Adapter failed and rethrows the exact original adapter error instance
      const errCountBeforeHostileAdapter = logger.errors.length;
      setThrowHostileAdapter(true);
      let rethrownAdapterErr: unknown;
      try {
        await runner.dispatch({ tenantId: "kernos", id: "1" }, "GO");
      } catch (err) {
        rethrownAdapterErr = err;
      }
      expect(rethrownAdapterErr).toBe(getBadAdapterErr());
      expect(
        logger.errors
          .slice(errCountBeforeHostileAdapter)
          .some((entry) => entry.message.includes("Adapter failed")),
      ).toBe(true);
      setThrowHostileAdapter(false);

      // 3. Async/Promise-returning isOwned and non-Promise lazy thenables fail closed as OWNERSHIP_LOST without touching .then getters
      const asyncOwnedRes = await runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
        isOwned: (async () => true) as unknown as () => boolean,
      });
      expect(asyncOwnedRes).toEqual({
        ok: false,
        reason: "OWNERSHIP_LOST",
        event: "GO",
        attempts: 1,
      });

      let lazyThenTouched = false;
      // biome-ignore lint/suspicious/noThenProperty: intentional lazy thenable test fixture
      const lazyThenable = Object.defineProperty({}, "then", {
        get() {
          lazyThenTouched = true;
          throw new Error("should-not-read-then");
        },
      });
      const lazyOwnedRes = await runner.dispatch({ tenantId: "kernos", id: "1" }, "GO", {
        isOwned: (() => lazyThenable) as unknown as () => boolean,
      });
      expect(lazyOwnedRes.ok).toBe(false);
      expect(lazyThenTouched).toBe(false);

      // 4. dispatchOrThrow GuardFaultError preserves thrown guard error on .cause
      try {
        await runner.dispatchOrThrow({ tenantId: "kernos", id: "1" }, "GUARD_THROW");
        expect.unreachable("Expected GuardFaultError");
      } catch (err) {
        expect(err).toBeInstanceOf(GuardFaultError);
        expect((err as GuardFaultError).cause).toBe(guardRootErr);
      }
    });

    it("FSM-1 AC13.3: rejects missing payload options, malformed adapter snapshots/CAS shapes, and null maxAttempts while sanitizing log control characters", async () => {
      const payloadMachine = defineMachine({
        name: "payloadCheck",
        context: context<{ readonly id: string }>(),
        events: {
          WITH_PAYLOAD: payload<{ readonly reason: string }>(),
          PLAIN: null,
        },
        initial: "A",
        transitions: {
          A: { WITH_PAYLOAD: [{ to: "B" }] },
          B: {},
          "BOGUS\nFORGED_LOG_LINE": {},
        },
        correlate: (c) => ({ rowId: c.id }),
      });
      const logSpy = createSpyLogger();
      const payloadRunner = createRunner(payloadMachine, {
        logger: logSpy,
        adapter: {
          async load() {
            return {
              state: "BOGUS\nFORGED_LOG_LINE" as "A",
              ctx: { id: "p-1" },
              row: { id: "p-1" },
            };
          },
          async compareAndSet() {
            return { applied: true, row: { id: "p-1" } };
          },
        },
      });
      await expect(
        (payloadRunner.dispatch as (k: string, e: string) => Promise<unknown>)(
          "p-1",
          "WITH_PAYLOAD",
        ),
      ).rejects.toThrowError(MissingPayloadError);

      const bogusStateRes = await payloadRunner.dispatch("p-1", "PLAIN");
      expect(bogusStateRes.ok).toBe(false);
      expect(logSpy.warns).toHaveLength(1);
      expect(logSpy.warns[0]?.message).not.toContain("\n");

      // Union of payload-free and payload-requiring event is rejected at compile time on runner.dispatch
      const mixedRunnerEv = "WITH_PAYLOAD" as "PLAIN" | "WITH_PAYLOAD";
      const neverRun = false as boolean;
      if (neverRun) {
        // @ts-expect-error Mixed payload/non-payload event union must not allow omitting { payload }
        await payloadRunner.dispatch("p-1", mixedRunnerEv);
        // @ts-expect-error Mixed payload/non-payload event union must not allow omitting { payload }
        await payloadRunner.dispatchOrThrow("p-1", mixedRunnerEv);
      }

      expect(() =>
        createRunner(payloadMachine, {
          maxAttempts: null as unknown as number,
          adapter: {
            load: async () => null,
            compareAndSet: async () => ({ applied: false }),
          },
        }),
      ).toThrow(/maxAttempts must be an integer/);

      // Snapshot missing `ctx` property on load() fails as TypeError ("Adapter failed")
      const missingCtxLogs = createSpyLogger();
      const missingCtxRunner = createRunner(payloadMachine, {
        logger: missingCtxLogs,
        adapter: {
          async load() {
            return { state: "A" } as unknown as {
              state: "A";
              ctx: { id: string };
              row: { id: string };
            };
          },
          async compareAndSet() {
            return { applied: true, row: { id: "p-1" } };
          },
        },
      });
      await expect(
        missingCtxRunner.dispatch("p-1", "WITH_PAYLOAD", { payload: { reason: "ok" } }),
      ).rejects.toThrow(TypeError);
      expect(missingCtxLogs.errors.some((e) => e.message.includes("Adapter failed"))).toBe(true);

      // Prototype-inherited snapshot (`Object.create(...)` with no own properties) is rejected as TypeError
      const protoSnapRunner = createRunner(payloadMachine, {
        adapter: {
          async load() {
            return Object.create({
              state: "A",
              ctx: { id: "p-1" },
              row: { id: "p-1" },
            }) as { state: "A"; ctx: { id: string }; row: { id: string } };
          },
          async compareAndSet() {
            return { applied: true, row: { id: "p-1" } };
          },
        },
      });
      await expect(
        protoSnapRunner.dispatch("p-1", "WITH_PAYLOAD", { payload: { reason: "ok" } }),
      ).rejects.toThrow(TypeError);

      // Undeclared database state string in load() or compareAndSet current throws UnknownStateError ("Adapter failed")
      const undeclaredLoadLogs = createSpyLogger();
      const undeclaredLoadRunner = createRunner(payloadMachine, {
        logger: undeclaredLoadLogs,
        adapter: {
          async load() {
            return {
              state: "LEGACY_REMOVED" as "A",
              ctx: { id: "p-1" },
              row: { id: "p-1" },
            };
          },
          async compareAndSet() {
            return { applied: true, row: { id: "p-1" } };
          },
        },
      });
      await expect(
        undeclaredLoadRunner.dispatch("p-1", "WITH_PAYLOAD", { payload: { reason: "ok" } }),
      ).rejects.toThrow(UnknownStateError);
      expect(undeclaredLoadLogs.errors.some((e) => e.message.includes("Adapter failed"))).toBe(
        true,
      );

      // Malformed compareAndSet return shapes (including current snapshot missing `ctx`) throw
      // TypeError, an undeclared current `state` throws UnknownStateError, and each logs Adapter failed
      // Each case names the error class it must give, so a case cannot pick its own expectation.
      for (const [malformedCas, expectedError] of [
        [null, TypeError],
        [{ applied: "yes" }, TypeError],
        [{ applied: 1 }, TypeError],
        [{ applied: false, current: 42 }, TypeError],
        [{ applied: false, current: { state: "A" } }, TypeError],
        [{ applied: false, current: { state: "A", ctx: { id: "p-1" } } }, TypeError],
        [
          {
            applied: false,
            current: { state: "LEGACY_REMOVED", ctx: { id: "p-1" }, row: { id: "p-1" } },
          },
          UnknownStateError,
        ],
      ] as const) {
        const casLogs = createSpyLogger();
        const badCasRunner = createRunner(payloadMachine, {
          logger: casLogs,
          adapter: {
            async load() {
              return { state: "A" as const, ctx: { id: "p-1" }, row: { id: "p-1" } };
            },
            async compareAndSet() {
              return malformedCas as unknown as {
                readonly applied: true;
                readonly row: { id: string };
              };
            },
          },
        });
        const rejected = await badCasRunner
          .dispatch("p-1", "WITH_PAYLOAD", { payload: { reason: "ok" } })
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect(rejected).toBeInstanceOf(expectedError);
        // UnknownStateError is not a TypeError, so each pairing is exact.
        if (expectedError === TypeError) expect(rejected).not.toBeInstanceOf(UnknownStateError);
        expect(casLogs.errors.some((e) => e.message.includes("Adapter failed"))).toBe(true);
      }
    });

    it("FSM-1 AC13.4: freezes committed correlation before effects, preserves meta prototype under __proto__ keys, and supports class-instance effect handlers", async () => {
      const mutMachine = defineMachine({
        name: "mutCorr",
        context: context<{ id: string }>(),
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", effects: ["MUTATE_AND_FAIL"] }] }, B: {} },
        correlate: (c) => ({
          rowId: c.id,
          error: "spoofed-stale-error",
          effect: "spoofed-effect",
          ["__proto__"]: "proto-tag",
        }),
      });
      const mutLogs = createSpyLogger();
      const mutRow = { id: "clean-id\nFORGED_META_LINE" };
      const mutRunner = createRunner(mutMachine, {
        logger: mutLogs,
        adapter: {
          async load() {
            return { state: "A" as const, ctx: mutRow, row: mutRow };
          },
          async compareAndSet() {
            return { applied: true, row: mutRow };
          },
        },
        effects: {
          MUTATE_AND_FAIL: () => {
            mutRow.id = "spoofed-after-commit";
            throw new Error("boom\r\ninjected-error-line");
          },
        },
      });

      let inlineDeferredPromise: Promise<void> | undefined;
      const mutRes = await mutRunner.dispatch("k1", "GO", {
        deferEffects: (run) => {
          inlineDeferredPromise = run();
        },
      });
      expect(mutRes.ok).toBe(true);
      await expect(inlineDeferredPromise).rejects.toThrowError(EffectsFailedError);

      expect(
        mutLogs.warns.some((w) => w.message.includes("deferEffects registration failed")),
      ).toBe(false);
      const committedMeta = mutLogs.infos[0]?.meta;
      expect(committedMeta?.rowId).toBe("clean-id FORGED_META_LINE");
      expect("error" in (committedMeta ?? {})).toBe(false);
      expect("effect" in (committedMeta ?? {})).toBe(false);
      expect(Object.getPrototypeOf(committedMeta)).toBe(Object.prototype);
      expect(typeof committedMeta?.hasOwnProperty).toBe("function");
      expect(Object.getOwnPropertyDescriptor(committedMeta, "__proto__")).toBeUndefined();
      expect(mutLogs.errors[0]?.meta?.rowId).toBe("clean-id FORGED_META_LINE");
      expect(mutLogs.errors[0]?.meta?.effect).toBe("MUTATE_AND_FAIL");
      expect(String(mutLogs.errors[0]?.meta?.error ?? "")).not.toContain("\n");
      expect(String(mutLogs.errors[0]?.meta?.error ?? "")).not.toContain("\r");

      // Class-instance effect handlers bind `this` while still rejecting inherited `constructor` and `Object.prototype` methods
      class OrderEffects {
        readonly sent: string[] = [];
        constructor(private readonly prefix: string) {}
        async SEND({ ctx }: { readonly ctx: { readonly id: string } }) {
          this.sent.push(`${this.prefix}:${ctx.id}`);
          return { messageId: "msg-1" };
        }
      }
      const classMachine = defineMachine({
        name: "classEff",
        context: context<{ readonly id: string }>(),
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", effects: ["SEND"] }] }, B: {} },
      });
      const handlers = new OrderEffects("mail");
      const classRunner = createRunner(classMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: { id: "42" }, row: { id: "42" } }),
          compareAndSet: async () => ({ applied: true as const, row: { id: "42" } }),
        },
        effects: handlers,
      });
      const classRes = await classRunner.dispatch("42", "GO");
      expect(classRes.ok).toBe(true);
      expect(handlers.sent).toEqual(["mail:42"]);

      const ctorMachine = defineMachine({
        name: "ctorEff",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", effects: ["constructor"] }] }, B: {} },
      });
      expect(() =>
        createRunner(ctorMachine, {
          adapter: { load: async () => null, compareAndSet: async () => ({ applied: false }) },
          effects: handlers as never,
        }),
      ).toThrow(/missing effect handler for "constructor"/);

      // Async or generator `deferEffects` fails BEFORE `load` or `compareAndSet` runs (0 DB calls)
      let dbCalls = 0;
      const preCasRunner = createRunner(classMachine, {
        adapter: {
          load: async () => {
            dbCalls += 1;
            return { state: "A" as const, ctx: { id: "1" }, row: { id: "1" } };
          },
          compareAndSet: async () => {
            dbCalls += 1;
            return { applied: true as const, row: { id: "1" } };
          },
        },
        effects: handlers,
      });
      await expect(
        preCasRunner.dispatch("1", "GO", {
          deferEffects: (async () => {}) as unknown as (run: () => Promise<void>) => void,
        }),
      ).rejects.toThrowError(InvalidRunnerConfigError);
      await expect(
        preCasRunner.dispatch("1", "GO", {
          deferEffects: function* () {} as unknown as (run: () => Promise<void>) => void,
        }),
      ).rejects.toThrowError(InvalidRunnerConfigError);
      expect(dbCalls).toBe(0);

      // Multi-call `run()` inside synchronous `deferEffects` returns the memoized promise (`p1 === p2`),
      // whereas returning `run()` (`deferEffects: (run) => run()`) disarms effects and rejects with InvalidRunnerConfigError
      const multiDeferLogs = createSpyLogger();
      const multiDeferRunner = createRunner(classMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: { id: "99" }, row: { id: "99" } }),
          compareAndSet: async () => ({ applied: true as const, row: { id: "99" } }),
        },
        effects: handlers,
        logger: multiDeferLogs,
      });
      let firstIssued: Promise<void> | undefined;
      let secondIssued: Promise<void> | undefined;
      const multiRes = await multiDeferRunner.dispatch("99", "GO", {
        deferEffects: (run) => {
          firstIssued = run();
          secondIssued = run();
        },
      });
      expect(multiRes.ok).toBe(true);
      await Promise.all([firstIssued, secondIssued]);
      expect(multiDeferLogs.warns).toEqual([]);
      expect(handlers.sent.filter((x) => x === "mail:99")).toEqual(["mail:99"]);

      handlers.sent.length = 0;
      const returnedPromiseLogs = createSpyLogger();
      const returnedPromiseRunner = createRunner(classMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: { id: "100" }, row: { id: "100" } }),
          compareAndSet: async () => ({ applied: true as const, row: { id: "100" } }),
        },
        effects: handlers,
        logger: returnedPromiseLogs,
      });
      await expect(
        returnedPromiseRunner.dispatch("100", "GO", {
          deferEffects: ((run: () => Promise<void>) => run()) as unknown as (
            run: () => Promise<void>,
          ) => void,
        }),
      ).rejects.toThrowError(InvalidRunnerConfigError);
      expect(handlers.sent).toEqual([]);
      expect(returnedPromiseLogs.infos).toEqual([]);
      expect(returnedPromiseLogs.warns).toHaveLength(1);

      // Effect-free transition (`effects: []`) with `deferEffects` stages the commit log until the deferred callback runs,
      // and colliding control-char correlation keys (`id\n1` vs `id\r1`) are disambiguated (`id_1`, `id_1#2`)
      const noEffectMachine = defineMachine({
        name: "effectFreeDefer",
        context: context<{ readonly a: string; readonly b: string }>(),
        correlate: (c) => ({ "k\n1": c.a, "k\r1": c.b }),
        events: { STEP: null },
        initial: "A",
        transitions: {
          A: { STEP: [{ to: "B" }] },
          B: {},
        },
      });
      const noEffectLogs = createSpyLogger();
      const noEffectRunner = createRunner(noEffectMachine, {
        adapter: {
          load: async () => ({
            state: "A" as const,
            ctx: { a: "first", b: "second" },
            row: { ok: true },
          }),
          compareAndSet: async () => ({ applied: true as const, row: { ok: true } }),
        },
        logger: noEffectLogs,
      });
      let stagedCommitLogThunk: (() => Promise<void>) | undefined;
      const noEffectRes = await noEffectRunner.dispatch("k1", "STEP", {
        deferEffects: (run) => {
          stagedCommitLogThunk = run;
        },
      });
      expect(noEffectRes).toMatchObject({ ok: true, to: "B", effects: [] });
      expect(noEffectLogs.infos).toEqual([]);
      expect(stagedCommitLogThunk).toBeTypeOf("function");
      await stagedCommitLogThunk?.();
      expect(noEffectLogs.infos).toHaveLength(1);
      expect(noEffectLogs.infos[0]?.meta).toMatchObject({
        "k 1": "first",
        "k 1#2": "second",
      });

      // Payload-free events enforce `payload: undefined` in guards and effect handlers even if cast options pass `{ payload }`
      const seenPayloads: unknown[] = [];
      const payloadFreeMachine = defineMachine({
        name: "payloadFreeEnforce",
        events: { PING: null },
        initial: "A",
        transitions: {
          A: {
            PING: [
              {
                to: "B",
                guard: ({ payload: p }) => {
                  seenPayloads.push(p);
                  return true;
                },
                effects: ["OBSERVE"],
              },
            ],
          },
          B: {},
        },
      });
      const pfRunner = createRunner(payloadFreeMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
          compareAndSet: async () => ({ applied: true as const, row: {} }),
        },
        effects: {
          OBSERVE: ({ payload: p }) => {
            seenPayloads.push(p);
          },
        },
      });
      const pfRes = await pfRunner.dispatch("k", "PING", {
        payload: { spoofed: true },
      } as never);
      expect(pfRes.ok).toBe(true);
      expect(seenPayloads).toEqual([undefined, undefined]);

      // Forged `evaluate` returning an unregistered `to` state throws InvalidRunnerConfigError before compareAndSet
      let forgedWrites = 0;
      const forgedInternalSym = Symbol.for("brainfsm.internal");
      const origInternal = (
        payloadFreeMachine as unknown as Record<symbol, Record<string, unknown>>
      )[forgedInternalSym];
      const forgedEvalMachine = {
        ...payloadFreeMachine,
        [forgedInternalSym]: {
          ...origInternal,
          evaluate: () => ({
            result: { ok: true, from: "A", to: "GHOST_STATE", event: "PING", effects: [] },
          }),
        },
      } as unknown as typeof payloadFreeMachine;
      expect(() =>
        createRunner(forgedEvalMachine, {
          adapter: {
            load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
            compareAndSet: async () => {
              forgedWrites += 1;
              return { applied: true as const, row: {} };
            },
          },
          effects: {
            OBSERVE: () => {},
          },
        }),
      ).toThrowError(InvalidRunnerConfigError);
      expect(forgedWrites).toBe(0);

      // Forged clones carrying Symbol.for("brainfsm.internal") are rejected at createRunner boot via MACHINE_REGISTRY
      const forgedFromMachine = {
        ...payloadFreeMachine,
        [forgedInternalSym]: {
          ...origInternal,
          evaluate: () => ({
            result: { ok: true, from: "B", to: "B", event: "PING", effects: [] },
          }),
        },
      } as unknown as typeof payloadFreeMachine;
      expect(() =>
        createRunner(forgedFromMachine, {
          adapter: {
            load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
            compareAndSet: async () => {
              forgedWrites += 1;
              return { applied: true as const, row: {} };
            },
          },
          effects: { OBSERVE: () => {} },
        }),
      ).toThrowError(InvalidRunnerConfigError);
      expect(forgedWrites).toBe(0);

      const forgedReasonMachine = {
        ...payloadFreeMachine,
        [forgedInternalSym]: {
          ...origInternal,
          evaluate: () => ({
            result: { ok: false, from: "A", event: "PING", reason: "BOGUS_REASON" },
          }),
        },
      } as unknown as typeof payloadFreeMachine;
      expect(() =>
        createRunner(forgedReasonMachine, {
          adapter: {
            load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
            compareAndSet: async () => ({ applied: false as const }),
          },
          effects: { OBSERVE: () => {} },
        }),
      ).toThrowError(InvalidRunnerConfigError);

      // Undeclared DB state string fails closed as UnknownStateError, and a snapshot missing `"row"`
      // as TypeError ("Adapter failed")
      const badSnapRunner = createRunner(payloadFreeMachine, {
        adapter: {
          load: async (k: string) =>
            k === "undeclared"
              ? ({ state: "GARBAGE_STATE", ctx: {}, row: {} } as never)
              : ({ state: "A", ctx: {} } as never),
          compareAndSet: async () => ({ applied: false as const }),
        },
        effects: { OBSERVE: () => {} },
      });
      await expect(badSnapRunner.dispatch("undeclared", "PING")).rejects.toThrowError(
        UnknownStateError,
      );
      await expect(badSnapRunner.dispatch("missing-row", "PING")).rejects.toThrowError(TypeError);

      // deferEffects invoking `run()` inline AND returning a separate rejected Promise rejects with InvalidRunnerConfigError and logs a warning
      const hostileDeferLogs = createSpyLogger();
      const hostileDeferRunner = createRunner(payloadFreeMachine, {
        logger: hostileDeferLogs,
        adapter: {
          load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
          compareAndSet: async () => ({ applied: true as const, row: {} }),
        },
        effects: { OBSERVE: () => {} },
      });
      await expect(
        hostileDeferRunner.dispatch("k", "PING", {
          deferEffects: (run) => {
            void run();
            return Promise.reject(new Error("alien-thenable")) as unknown as undefined;
          },
        }),
      ).rejects.toThrowError(InvalidRunnerConfigError);
      expect(hostileDeferLogs.warns.length).toBeGreaterThanOrEqual(1);

      // Attempt >= 2 NO_TRANSITION logs at `info` (not `warn`), throwing `isOwned` logs `warn` before rethrowing,
      // stateful `snapshot.state` getter is read once, and accessor getters on `effects` are never invoked
      const retryNoTransLogs = createSpyLogger();
      let stateReads = 0;
      const retryNoTransRunner = createRunner(payloadFreeMachine, {
        maxAttempts: 2,
        logger: retryNoTransLogs,
        adapter: {
          async load() {
            return Object.defineProperty({ ctx: {}, row: {} }, "state", {
              enumerable: true,
              get() {
                stateReads += 1;
                return stateReads === 1 ? "A" : (42 as unknown as "A");
              },
            }) as { state: "A" | "B"; ctx: Record<string, never>; row: Record<string, never> };
          },
          async compareAndSet() {
            return {
              applied: false as const,
              current: { state: "B" as const, ctx: {}, row: {} },
            };
          },
        },
        effects: { OBSERVE: () => {} },
      });
      const retryNoTransRes = await retryNoTransRunner.dispatch("k", "PING");
      expect(retryNoTransRes).toEqual({
        ok: false,
        reason: "NO_TRANSITION",
        from: "B",
        event: "PING",
        attempts: 2,
      });
      expect(stateReads).toBe(1);
      expect(
        retryNoTransLogs.infos.some((i) => i.message.includes('NoTransition from "B" on "PING"')),
      ).toBe(true);
      expect(retryNoTransLogs.warns.some((w) => w.message.includes("NoTransition"))).toBe(false);

      stateReads = 0;
      await expect(
        retryNoTransRunner.dispatch("k", "PING", {
          isOwned: () => {
            throw new Error("owned-sync-boom");
          },
        }),
      ).rejects.toThrow("owned-sync-boom");
      expect(retryNoTransLogs.warns.some((w) => w.message.includes("Ownership check threw"))).toBe(
        true,
      );

      let getterInvoked = false;
      const getterEffects = Object.defineProperty({}, "OBSERVE", {
        enumerable: true,
        get() {
          getterInvoked = true;
          return () => {};
        },
      });
      expect(() =>
        createRunner(payloadFreeMachine, {
          adapter: { load: async () => null, compareAndSet: async () => ({ applied: false }) },
          effects: getterEffects as never,
        }),
      ).toThrowError(InvalidRunnerConfigError);
      expect(getterInvoked).toBe(false);

      // dispatchOrThrow reads opts.deferEffects getter at most once, and createRunner snapshots adapter/maxAttempts once at boot
      let deferGetterReads = 0;
      let maxAttemptsReads = 0;
      const failEffectRunner = createRunner(payloadFreeMachine, {
        get maxAttempts() {
          maxAttemptsReads += 1;
          return maxAttemptsReads === 1 ? 1 : 99;
        },
        adapter: {
          async load() {
            return { state: "A" as const, ctx: {}, row: {} };
          },
          async compareAndSet() {
            return { applied: true as const, row: {} };
          },
        },
        effects: {
          OBSERVE: () => {
            throw new Error("effect-kaboom");
          },
        },
      });
      expect(maxAttemptsReads).toBe(1);
      const deferOpts = Object.defineProperty({}, "deferEffects", {
        enumerable: true,
        get() {
          deferGetterReads += 1;
          return undefined;
        },
      });
      await expect(failEffectRunner.dispatchOrThrow("k", "PING", deferOpts)).rejects.toBeInstanceOf(
        EffectsFailedError,
      );
      expect(deferGetterReads).toBe(1);
      expect(maxAttemptsReads).toBe(1);

      // Repeat calls to deferred `run()` (both concurrent in-flight and post-failure retry) return the exact first promise and reject with EffectsFailedError after 1 handler run
      let deferredRunCount = 0;
      const repeatDeferRunner = createRunner(payloadFreeMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
          compareAndSet: async () => ({ applied: true as const, row: {} }),
        },
        effects: {
          OBSERVE: async () => {
            deferredRunCount += 1;
            await new Promise((resolve) => setTimeout(resolve, 25));
            throw new Error("deferred-observe-boom");
          },
        },
      });
      let stagedRun!: () => Promise<void>;
      await repeatDeferRunner.dispatch("k", "PING", {
        deferEffects: (thunk) => {
          stagedRun = thunk;
        },
      });
      const firstCallPromise = stagedRun();
      const secondConcurrentPromise = stagedRun();
      expect(secondConcurrentPromise).toBe(firstCallPromise);
      await expect(firstCallPromise).rejects.toBeInstanceOf(EffectsFailedError);
      await expect(secondConcurrentPromise).rejects.toBeInstanceOf(EffectsFailedError);
      const thirdRetryPromise = stagedRun();
      expect(thirdRetryPromise).toBe(firstCallPromise);
      await expect(thirdRetryPromise).rejects.toBeInstanceOf(EffectsFailedError);
      expect(deferredRunCount).toBe(1);

      // Compile-time guard: Promise-returning `deferEffects` callback is rejected by TypeScript
      if (Date.now() < 0) {
        // @ts-expect-error deferEffects must return synchronously (NonPromiseDeferReturn rejects Promise<void>)
        void repeatDeferRunner.dispatch("k", "PING", { deferEffects: (t) => Promise.resolve(t) });
      }

      // Hostile `{ get name() { throw ... } }` passed to createRunner throws typed InvalidRunnerConfigError with `.code`
      const hostileRunnerNameInput = {
        get name(): string {
          throw new Error("runner-name-getter-boom");
        },
      };
      expect(() =>
        createRunner(hostileRunnerNameInput as never, {
          adapter: {
            load: async () => null,
            compareAndSet: async () => ({ applied: false as const }),
          },
        }),
      ).toThrowError(InvalidRunnerConfigError);

      // State/event names containing `\0` do not collide in `validEdgeTriples`
      const nulMachine = defineMachine({
        name: "nulEdges",
        events: { c: null, "b\0c": null },
        initial: "a\0b",
        transitions: {
          "a\0b": { c: [{ to: "d" }] },
          a: { "b\0c": [{ to: "d" }] },
          d: {},
        },
      });
      let nulState: "a\0b" | "a" | "d" = "a\0b";
      const nulRunner = createRunner(nulMachine, {
        adapter: {
          load: async () => ({ state: nulState, ctx: {}, row: {} }),
          compareAndSet: async ({ to }) => {
            nulState = to;
            return { applied: true as const, row: {} };
          },
        },
      });
      const nulRes = await nulRunner.dispatch("k", "c");
      expect(nulRes).toMatchObject({ ok: true, from: "a\0b", to: "d" });

      // Control-char-padded reserved log keys ("error\x00", "timestamp\x00") and non-ASCII homoglyphs ("\u0435rror")
      // are stripped from runner telemetry while safe ASCII control-char keys ("k\n1", "k\r1") remain disambiguated
      const spoofLogs: Array<Record<string, unknown>> = [];
      const spoofMachine = defineMachine({
        name: "spoofLogKeys",
        events: { GO: null },
        initial: "A",
        terminal: ["B"],
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        correlate: () => ({
          "error\x00": "spoofed-err",
          "effect\r": "spoofed-eff",
          "timestamp\x00": "1999-01-01T00:00:00.000Z",
          "\u0435rror": "cyrillic-homoglyph",
          "k\n1": "first",
          "k\r1": "second",
          rowId: "r-safe",
        }),
      });
      const spoofRunner = createRunner(spoofMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
          compareAndSet: async () => ({ applied: true as const, row: {} }),
        },
        logger: {
          info: (_msg, meta) => spoofLogs.push(meta ?? {}),
          warn: (_msg, meta) => spoofLogs.push(meta ?? {}),
          error: (_msg, meta) => spoofLogs.push(meta ?? {}),
        },
      });
      await spoofRunner.dispatch("k1", "GO");
      expect(spoofLogs).toHaveLength(1);
      const loggedMeta = spoofLogs[0] ?? {};
      expect(loggedMeta.rowId).toBe("r-safe");
      expect(loggedMeta["k 1"]).toBe("first");
      expect(loggedMeta["k 1#2"]).toBe("second");
      expect(loggedMeta.error).toBeUndefined();
      expect(loggedMeta.effect).toBeUndefined();
      expect(loggedMeta["\u0435rror"]).toBeUndefined();
      expect(String(loggedMeta.timestamp)).not.toBe("1999-01-01T00:00:00.000Z");

      // compareAndSet returning { applied: true } without a `row` property rejects with TypeError
      const adapterErrLogs: string[] = [];
      const missingRowRunner = createRunner(spoofMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: {}, row: { ok: true } }),
          compareAndSet: async () => ({ applied: true }) as never,
        },
        logger: {
          info: () => {},
          warn: () => {},
          error: (msg) => adapterErrLogs.push(msg),
        },
      });
      await expect(missingRowRunner.dispatch("k1", "GO")).rejects.toThrowError(TypeError);
      expect(adapterErrLogs).toEqual(["[spoofLogKeys] Adapter failed"]);

      // EffectsFor helper type and untyped `any`-returning deferEffects callbacks compile and execute cleanly
      const effMachine = defineMachine({
        name: "effHelperCheck",
        events: { GO: null },
        initial: "A",
        terminal: ["B"],
        transitions: { A: { GO: [{ to: "B", effects: ["PING"] }] }, B: {} },
      });
      let pinged = 0;
      const typedEffects: EffectsFor<typeof effMachine, string, { version: number }> = {
        PING: ({ row }) => {
          pinged += row.version;
        },
      };
      const deferredQueue: Array<() => Promise<void>> = [];
      // biome-ignore lint/suspicious/noExplicitAny: intentionally testing untyped helper returning `any`
      const untypedStage = (cb: () => Promise<void>): any => {
        deferredQueue.push(cb);
        return undefined;
      };
      const effRunner = createRunner(effMachine, {
        adapter: {
          load: async (_key: string) => ({ state: "A" as const, ctx: {}, row: { version: 3 } }),
          compareAndSet: async () => ({ applied: true as const, row: { version: 4 } }),
        },
        effects: typedEffects,
      });
      const effRes = await effRunner.dispatch("k-eff", "GO", { deferEffects: untypedStage });
      expect(effRes.ok).toBe(true);
      expect(pinged).toBe(0);
      await deferredQueue[0]?.();
      expect(pinged).toBe(4);

      // compareAndSet adapter errors include safe entity correlation fields (`runId`)
      const corrCasErrLogs: Array<Record<string, unknown>> = [];
      const corrCasMachine = defineMachine({
        name: "corrCasErr",
        context: context<{ id: string }>(),
        correlate: (c) => ({ runId: c.id }),
        events: { GO: null },
        initial: "A",
        terminal: ["B"],
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      });
      const corrCasRunner = createRunner(corrCasMachine, {
        adapter: {
          load: async (_k: string) => ({ state: "A" as const, ctx: { id: "run-99" }, row: {} }),
          compareAndSet: async () => {
            throw new Error("db-cas-down");
          },
        },
        logger: {
          info: () => {},
          warn: () => {},
          error: (_m, meta) => {
            if (meta) corrCasErrLogs.push(meta);
          },
        },
      });
      await expect(corrCasRunner.dispatch("k99", "GO")).rejects.toThrow("db-cas-down");
      expect(corrCasErrLogs[0]).toMatchObject({
        machineName: "corrCasErr",
        runId: "run-99",
        from: "A",
        to: "B",
        event: "GO",
        attempts: 1,
      });

      // Retry reload failure on attempt 2 preserves prior snapshot correlation, and createRunner rejects misplaced isOwned/deferEffects
      const retryReloadErrLogs: Array<Record<string, unknown>> = [];
      let loadCalls = 0;
      const retryReloadRunner = createRunner(corrCasMachine, {
        maxAttempts: 2,
        adapter: {
          load: async () => {
            loadCalls += 1;
            if (loadCalls === 2) throw new Error("db-reload-down");
            return { state: "A" as const, ctx: { id: "run-100" }, row: {} };
          },
          compareAndSet: async () => ({ applied: false }),
        },
        logger: {
          info: () => {},
          warn: () => {},
          error: (_m, meta) => {
            if (meta) retryReloadErrLogs.push(meta);
          },
        },
      });
      await expect(retryReloadRunner.dispatch("k100", "GO")).rejects.toThrow("db-reload-down");
      expect(retryReloadErrLogs[0]).toMatchObject({
        machineName: "corrCasErr",
        runId: "run-100",
        from: "A",
        event: "GO",
        attempts: 2,
      });

      expect(() =>
        (createRunner as (m: unknown, c: unknown) => unknown)(corrCasMachine, {
          adapter: {
            load: async () => null,
            compareAndSet: async () => ({ applied: false }),
          },
          isOwned: () => true,
        }),
      ).toThrowError(InvalidRunnerConfigError);

      // Cross-realm Object.prototype effect maps are rejected at createRunner time, and post-CAS deferEffects errors carry committedResult
      const { runInNewContext } = await import("node:vm");
      const toStringEffectMachine = defineMachine({
        name: "crossRealmEffect",
        events: { GO: null },
        initial: "A",
        terminal: ["B"],
        transitions: {
          A: { GO: [{ to: "B", effects: ["toString"] }] },
          B: {},
        },
      });
      for (const foreignEffects of [runInNewContext("({})"), runInNewContext("Object.prototype")]) {
        expect(() =>
          createRunner(toStringEffectMachine, {
            adapter: {
              load: async () => null,
              compareAndSet: async () => ({ applied: false }),
            },
            effects: foreignEffects as Record<"toString", () => void>,
          }),
        ).toThrowError(InvalidRunnerConfigError);
      }

      const deferPostCasRunner = createRunner(corrCasMachine, {
        adapter: {
          load: async () => ({ state: "A" as const, ctx: { id: "run-101" }, row: { v: 2 } }),
          compareAndSet: async () => ({ applied: true, row: { v: 3 } }),
        },
      });
      let caughtDeferErr: unknown;
      try {
        await deferPostCasRunner.dispatch("k101", "GO", {
          deferEffects: () => {
            throw new Error("tx-hook-boom");
          },
        });
      } catch (err) {
        caughtDeferErr = err;
      }
      expect(caughtDeferErr).toBeInstanceOf(Error);
      expect((caughtDeferErr as { committedResult?: unknown }).committedResult).toMatchObject({
        ok: true,
        from: "A",
        to: "B",
        event: "GO",
        row: { v: 3 },
        attempts: 1,
      });

      // Non-object dispatch options reject with machine-prefixed InvalidRunnerConfigError before touching adapter
      for (const badOpts of [5, null, []]) {
        await expect(
          deferPostCasRunner.dispatch("k101", "GO", badOpts as never),
        ).rejects.toThrowError(/\[corrCasErr\] dispatch options must be an object/);
      }

      // Proxy trap throwing on config.effects wraps in InvalidRunnerConfigError
      const throwingEffectsProxy = new Proxy(
        {},
        {
          getOwnPropertyDescriptor() {
            throw new Error("effects-proxy-boom");
          },
        },
      );
      expect(() =>
        createRunner(toStringEffectMachine, {
          adapter: {
            load: async () => null,
            compareAndSet: async () => ({ applied: false }),
          },
          effects: throwingEffectsProxy as Record<"toString", () => void>,
        }),
      ).toThrowError(InvalidRunnerConfigError);
    });
  });
});
