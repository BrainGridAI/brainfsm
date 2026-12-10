# Persistence Adapters Guide

`brainfsm` keeps SQL schemas, ORM clients, and transaction boundaries in your application. `brainfsm/runner` coordinates optimistic Compare-And-Set (CAS) retries, ownership fences, post-commit effects, and correlated telemetry over a two-method `BrainFsmAdapter` contract.

See [README.md](../README.md#persistence-adapters) for full copy-paste recipes across Prisma, Supabase RPC, Drizzle ORM, `node-postgres` (`pg`), `node:sqlite`, and durable workflow steps (`Inngest` / `Temporal`).

## The Two-Method Adapter Contract

```ts
export interface LoadedSnapshot<State extends string, Ctx, Token, Row> {
  readonly state: State;
  readonly ctx: Ctx;
  readonly token?: Token | undefined;
  readonly row: Row;
}

export type CasWriteResult<State extends string, Ctx, Token, Row> =
  | { readonly applied: true; readonly row: Row }
  | {
      readonly applied: false;
      readonly current?: LoadedSnapshot<State, Ctx, Token, Row> | null | undefined;
    };
```

Your adapter implements `load(key)` and `compareAndSet(input)` (typed with `AdapterFor<typeof myMachine, Key, Token, Row>`, alongside `EffectsFor<typeof myMachine, Key, Row>` for `effects` handler maps):

1. **`load(key)`**: SELECT the entity row scoped by tenant and primary key (`WHERE tenant_id = $1 AND id = $2`). Return `null` (or `undefined`) when missing or belonging to another tenant. Return `{ state, ctx, token, row }` when found.
2. **`compareAndSet(input)`**: Execute one atomic conditional write (`WHERE tenant_id = $1 AND id = $2 AND status = $3 AND version = $4`).
   - If `1` row updated, return `{ applied: true, row: updatedRow }` (with an explicit `row` property).
   - If `0` rows updated, return `{ applied: false }` (and `runner` will call `load(key)` on retry attempts (`attempt < maxAttempts`) or whenever `options.isOwned` is set to classify `NOT_FOUND`, `OWNERSHIP_LOST`, or retryable `CONFLICT`), or return `{ applied: false, current }` if your query already fetched the conflicting row (`current: null` means deleted; `current: snapshot` skips an extra SELECT round-trip).

Never mutate `key`: `runner` forwards the caller's exact `===` `key` reference to every `load`, `compareAndSet`, and `effects` handler call so tenant and transaction handles stay bound.

## Pattern 1: Status-Only CAS vs Versioned CAS

Status-only CAS (`WHERE id = $1 AND status = $2`) works for acyclic machines without self-transitions. As soon as a machine has a cycle (`ACTIVE -> PAUSED -> ACTIVE`) or a self-edge (`STREAMING -> STREAMING` on `POLLED`, `SYNTHESIZING -> SYNTHESIZING` on retry), status-only CAS suffers from ABA overwrites:

- Worker A reads `status = 'STREAMING'`, `version = 4`.
- Worker B transitions `STREAMING -> PAUSED -> STREAMING`, advancing `version` to `6`.
- A status-only `WHERE status = 'STREAMING'` write from Worker A still matches and clobbers Worker B's columns.

Include a monotonic integer `version INTEGER NOT NULL DEFAULT 0` column (`SET status = $3, version = version + 1 WHERE tenant_id = $1 AND id = $2 AND status = $4 AND version = $5`) on every mutable entity table, and map `token: row.version` in `LoadedSnapshot`. On PostgreSQL 11+, `ALTER TABLE runs ADD COLUMN version INTEGER NOT NULL DEFAULT 0` populates existing and concurrent rows atomically in one metadata-only statement; on engines without instant `NOT NULL DEFAULT`, add `version INTEGER DEFAULT 0` first so new inserts default to `0`, backfill `UPDATE ... SET version = 0 WHERE version IS NULL`, and then apply `NOT NULL`. Always return the updated row from a single atomic `UPDATE ... RETURNING *` statement (such as `tx.$queryRaw` in Prisma) rather than a separate `UPDATE` followed by `SELECT`, which under `READ COMMITTED` isolation can observe a later writer's row.

## Pattern 2: Lease and Turn-Fence Checks (`isOwned`)

Background workers, streaming LLM turns, and queue consumers often hold a generation counter or lease token (`turnFence`, `leaseToken`). Checking the fence only inside `compareAndSet` leaves two failure windows:

1. **Stale load before write.** Turn `7` calls `load(key)` after Turn `8` has already taken over and moved the row to `ARCHIVED`. Without a pre-transition fence check, Turn `7` evaluates `machine.transition("ARCHIVED", "TURN_COMPLETED")`, logs a bogus `NoTransition` warning, and returns `NO_TRANSITION` instead of `OWNERSHIP_LOST`.
2. **Mid-flight rotation on `maxAttempts: 1`.** Turn `7` loads at `turnFence: 7`, Turn `8` rotates the row to `turnFence: 8` before `compareAndSet`, and `compareAndSet` returns `{ applied: false }`. Without a post-conflict reload check, a single-attempt call misreports `CONFLICT` instead of `OWNERSHIP_LOST`.

Pass `isOwned` in `DispatchOptions` **and** include the fence column in your SQL `WHERE` predicate (or increment `version` whenever a fence takeover rotates `turn_fence`):

```ts
const result = await sessionRunner.dispatch(
  { tenantId: "kernos", id: sessionId },
  "TURN_COMPLETED",
  {
    isOwned: (snap) => snap.ctx.turnFence === myTurnFence,
  },
);

if (!result.ok && result.reason === "OWNERSHIP_LOST") {
  return; // Stop worker cleanly without retrying or emitting alerts.
}
```

`isOwned` and the CAS `WHERE` predicate work as a pair:

- **SQL `WHERE` predicate (`AND turn_fence = $expectedFence` or version bump on fence rotation)** guarantees atomic database-level fencing between `load` and `compareAndSet`.
- **`isOwned(snapshot)`** runs synchronously before `machine.transition` on every attempt (returning `OWNERSHIP_LOST` before `compareAndSet` runs) and on reload after a failed `compareAndSet` write (even at `attempt === maxAttempts`, classifying a mid-flight fence rotation as `{ ok: false, reason: "OWNERSHIP_LOST" }` and `OwnershipLostError` on `dispatchOrThrow` rather than `NO_TRANSITION` or `CONFLICT`). Non-boolean returns (including accidental `async` callbacks) fail closed as `OWNERSHIP_LOST`, whereas synchronous exceptions thrown by `isOwned` or `adapter` log `[<name>] Ownership check threw` or `[<name>] Adapter failed` and propagate to the caller so bugs in host predicates surface directly.

## Pattern 3: Mirror Columns and Outbox Rows via `input.effects`

`compareAndSet` receives `input.effects` (`readonly Effect[]`), the exact frozen list of declarative effect tags selected by the winning transition branch. You can use `input.effects` inside the same SQL statement or database transaction to:

- Set mirror timestamps (`completed_at = CASE WHEN $6 THEN NOW() ELSE completed_at END` when `input.effects.includes("PUBLISH_REPORT")`).
- Insert transactional outbox rows (`INSERT INTO outbox_events ...`) inside the same ACID commit as the `UPDATE` statement, while keeping fast in-process notifications (`revalidateTag`, WebSocket broadcast) in `createRunner` `effects` handlers.

## Pattern 4: Multi-Machine Transactions with `deferEffects`

When one business operation transitions two related rows inside one SQL transaction (for example, `publishAttempt` `DEPLOY_TRIGGERED -> READY` and `workspace` `PUBLISHING -> BUILDING`), neither machine's `"Transition committed"` log nor post-commit effects may fire until the outer transaction commits.

Scope `afterCommit` inside each transaction attempt (clearing it on transaction retries) and invoke each captured `run` thunk only after `COMMIT` settles (never before commit) so neither commit logs nor effects run on an uncommitted or rolled-back transaction, and one machine's effect error never skips another committed machine's effects:

```ts
const committedCallbacks = await db.transaction(async (tx) => {
  const attemptCallbacks: Array<() => Promise<void>> = [];

  await attemptRunner.dispatchOrThrow(
    { tx, tenantId, id: attemptId },
    "PROBE_OK",
    { deferEffects: (run) => attemptCallbacks.push(run) },
  );
  await workspaceRunner.dispatchOrThrow(
    { tx, tenantId, id: workspaceId },
    "ATTEMPT_READY",
    { deferEffects: (run) => attemptCallbacks.push(run) },
  );

  return attemptCallbacks;
});

const effectFailures: unknown[] = [];
for (const runDeferred of committedCallbacks) {
  try {
    await runDeferred();
  } catch (err) {
    effectFailures.push(err);
  }
}
if (effectFailures.length > 0) {
  throw new AggregateError(effectFailures, "Post-commit deferred effects failed");
}
```

Each staged `run` thunk rejects with `EffectsFailedError` when a post-commit effect handler throws, and again on every repeat `await run()` call. Keep the `try/catch` around each `run` so one failure never skips the callbacks after it.

If either `dispatchOrThrow` call or the database `COMMIT` itself fails, `db.transaction` rejects before `committedCallbacks` is returned: both rows roll back, `0` `"Transition committed"` logs emit, and `0` effects run. `deferEffects` runs on every committed transition (even when `effects` is `[]`, because it also stages the `"Transition committed"` log) and must register synchronously (`(run: () => Promise<void>) => void`): throwing or returning a `Promise` or generator iterator from `deferEffects` disarms the staged thunk (any later call to `run()` resolves `undefined` as a no-op) and rejects `dispatch` / `dispatchOrThrow` (`InvalidRunnerConfigError` on async or generator return). On autocommit adapters (`pool.query`), the CAS write has already landed and its staged commit log and effects are skipped if `deferEffects` fails; rollback on a `deferEffects` throw occurs only when `compareAndSet` ran inside an open SQL transaction, so reconcile out-of-band (transactional outbox or idempotent re-dispatch) on autocommit and wrap background schedulers in a block (`deferEffects: (run) => { void queue.add(run); }`) so `deferEffects` returns `void`.

## Pattern 5: Unknown-Commit Network Timeouts

If `adapter.compareAndSet` throws an error (such as `ETIMEDOUT` or a dropped TCP socket after sending `UPDATE`), `brainfsm/runner` does **not** catch and retry `compareAndSet` automatically, because the database may have already committed the write before the connection dropped.

Handle transport timeouts explicitly:

1. Let the `ETIMEDOUT` error surface to your caller or job queue retry policy.
2. Make external effects idempotent by keying outbound webhooks, emails, or workflow triggers on `(entityId, toState, version)` (`Idempotency-Key: run_123:DISPATCHING:5`).
3. On retry, reload the row (`load(key)`) or include an `applied_op_id` column on the entity row so a retried worker sees whether its write already landed before re-dispatching.

## Pattern 6: Schema Evolution and Rolling Deploys

1. **Retiring legacy status values safely.** `runner.dispatch` treats `null` (or `undefined`) from `adapter.load` as `NOT_FOUND`, validates every returned `LoadedSnapshot` from both `adapter.load` and conflicting `adapter.compareAndSet` `current` snapshots (`state` in `machine.states` plus own properties `state`, `ctx`, and `row` via `Object.hasOwn`, snapshotting each property once), and rejects undeclared database strings with `TypeError` naming the undeclared state (logging `"Adapter failed"`). Once all transitions into a deprecated status are removed (`0` incoming edges), keep its key in `transitions` (`LEGACY_ACTIVE: {}`) and pass `allowUnreachable: ["LEGACY_ACTIVE"]` to `verifyMachine` while backfilling rows (if mapping legacy strings in `adapter.load` to `null` for `NOT_FOUND`, omit `current` on conflicting `compareAndSet` for legacy rows rather than returning `current: null` unless row deletion semantics are intended); remove the state key only after `SELECT COUNT(*) FROM runs WHERE status = 'LEGACY_ACTIVE'` returns `0`.
2. **Adding a `version` CAS column across two deploys.** Follow Pattern `1`: in deploy `1`, run `ALTER TABLE runs ADD COLUMN version INTEGER NOT NULL DEFAULT 0` (atomic on PostgreSQL 11+; on engines without instant `NOT NULL DEFAULT`, add `version INTEGER DEFAULT 0` first so concurrent inserts default to `0`, backfill `UPDATE runs SET version = 0 WHERE version IS NULL`, and then apply `NOT NULL`) while existing workers still CAS on `WHERE status = $from`. Once all rows carry `version`, deploy `2` updates `load` to read `token: row.version` and `compareAndSet` to write `SET status = $to, version = version + 1 WHERE status = $from AND version = $token`. During the rolling overlap between deploy `1` and deploy `2`, deploy-`1` workers still match only `WHERE status = $from` (leaving `S -> S` self-edges and `A -> B -> A` cycles unversioned on deploy-`1` pods), so finish draining deploy-`1` pods before relying on fleet-wide versioned CAS.

