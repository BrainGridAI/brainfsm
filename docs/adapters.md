# Persistence Adapters Guide

`brainfsm` keeps SQL schemas, ORM clients, and transaction boundaries in your application. `@braingrid/brainfsm/runner` coordinates optimistic Compare-And-Set (CAS) retries, ownership fences, post-commit effects, and correlated telemetry over a two-method `BrainFsmAdapter` contract.

The [README](../README.md#persistence-adapters) has the `node-postgres` (`pg`) recipe. [Copy-Paste Recipes](#copy-paste-recipes) below covers Prisma, Supabase, Drizzle ORM, `node:sqlite`, and durable workflow engines.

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

Your adapter implements `load(key)` and `compareAndSet(input)` (typed with `AdapterFor<typeof myMachine, Key, Token, Row>`, alongside `EffectsFor<typeof myMachine, Key, Row, Token>` for `effects` handler maps):

1. **`load(key)`**: SELECT the entity row scoped by tenant and primary key (`WHERE tenant_id = $1 AND id = $2`). Return `null` (or `undefined`) when missing or belonging to another tenant. Return `{ state, ctx, token, row }` when found.
2. **`compareAndSet(input)`**: Execute one atomic conditional write (`WHERE tenant_id = $1 AND id = $2 AND status = $3 AND version = $4`). Write `input.nextCtx` as the new context in the same statement. It is the value the branch `update` returned, or the loaded `input.ctx` itself when the branch has no `update`, so an adapter that always writes `input.nextCtx` never loses a field. A `null` next context is written as `null`. On a retry after a lost write, the runner calls `update` again on the context it loaded again, so `input.nextCtx` never comes from a lost read.
   - If `1` row updated, return `{ applied: true, row: updatedRow }` (with an explicit `row` property).
   - If `0` rows updated, return `{ applied: false }` (and `runner` will call `load(key)` once more to classify `NOT_FOUND`, `OWNERSHIP_LOST`, or `CONFLICT`: before a retry, and also after the last attempt, at `maxAttempts: 1` too, with no write after that load), or return `{ applied: false, current }` if your query already fetched the conflicting row (`current: null` means deleted; `current: snapshot` skips an extra SELECT round-trip).

Never mutate `key`: `runner` forwards the caller's exact `===` `key` reference to every `load`, `compareAndSet`, and `effects` handler call so tenant and transaction handles stay bound. The caller must not change it either while `dispatch` runs. When a key comes from an object that other code can change, pass a copy (`{ tenantId: key.tenantId, id: key.id }`), as `fireDeadline` in [docs/api.md](./api.md) does.

## Pattern 1: Status-Only CAS vs Versioned CAS

Status-only CAS (`WHERE id = $1 AND status = $2`) works for acyclic machines without self-transitions. As soon as a machine has a cycle (`ACTIVE -> PAUSED -> ACTIVE`) or a self-edge (`STREAMING -> STREAMING` on `POLLED`, `SYNTHESIZING -> SYNTHESIZING` on retry), status-only CAS suffers from ABA overwrites:

- Worker A reads `status = 'STREAMING'`, `version = 4`.
- Worker B transitions `STREAMING -> PAUSED -> STREAMING`, advancing `version` to `6`.
- A status-only `WHERE status = 'STREAMING'` write from Worker A still matches and clobbers Worker B's columns.

Include a monotonic integer `version INTEGER NOT NULL DEFAULT 0` column (`SET status = $3, version = version + 1 WHERE tenant_id = $1 AND id = $2 AND status = $4 AND version = $5`) on every mutable entity table, and map `token: row.version` in `LoadedSnapshot`. On PostgreSQL 11+, `ALTER TABLE runs ADD COLUMN version INTEGER NOT NULL DEFAULT 0` populates existing and concurrent rows atomically in one metadata-only statement; on engines without instant `NOT NULL DEFAULT`, add `version INTEGER DEFAULT 0` first so new inserts default to `0`, backfill `UPDATE ... SET version = 0 WHERE version IS NULL`, and then apply `NOT NULL`. Always return the updated row from a single atomic `UPDATE ... RETURNING *` statement (such as `tx.$queryRaw` in Prisma) rather than a separate `UPDATE` followed by `SELECT`, which under `READ COMMITTED` isolation can observe a later writer's row.

When a write loses, return `{ applied: false, current }` with the row you read back, `current: null` when the row is gone, or no `current` when the adapter cannot read it in the same statement. With no `current` on the last attempt, the runner loads the row one time and returns `NOT_FOUND` (no row), `OWNERSHIP_LOST` (`isOwned` refuses the loaded row) or `CONFLICT`, also at `maxAttempts: 1`, and writes nothing more. Before the last attempt, a lost write with no `current` loads the row and retries.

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

## Pattern 3: Mirror Columns and Outbox Rows via `input.effects` and `input.intents`

`compareAndSet` receives `input.effects` (`readonly Effect[]`), the exact frozen list of declarative effect tags selected by the winning transition branch, and `input.intents`, the same effects as typed intents `{ type, id, data? }`. A branch lists an effect as a tag or as `{ type, data }` with plain data; each intent `id` is `<rule>#<position>`. You can use them inside the same SQL statement or database transaction to:

- Set mirror timestamps (`completed_at = CASE WHEN $6 THEN NOW() ELSE completed_at END` when `input.effects.includes("PUBLISH_REPORT")`).
- Insert transactional outbox rows (`INSERT INTO outbox_events ...`) inside the same ACID commit as the `UPDATE` statement, one per intent, while keeping fast in-process notifications (`revalidateTag`, WebSocket broadcast) in `createRunner` `effects` handlers.

Key each outbox row on the machine name, the entity key, the token that the write replaced (`input.token`) and `intent.id`, with an injective encoding of the whole tuple, for example `JSON.stringify([machine.name, key, token, intent.id])` where the key and the token are strings. An adapter with another key or token type maps each to a string that it never reuses for another value. The key is the same for each delivery of one commit and different for two commits only when the adapter never reuses a token for an entity: a version column that only goes up does this. Each `effects` handler gets the same `intent` and `token`, so it can use the same key. The machine name keeps two machines apart that share an outbox or a downstream service: two machines can reach the same rule id, such as `PENDING:APPROVE:0#0`, at the same token. The runner has no request id of its own. When your host retries one request (a queue message or an HTTP call with its own id), keep that id in your own table to drop a second delivery of the request; the intent key only drops a second delivery of one commit. [docs/api.md](./api.md#an-outbox-in-the-same-write-intents-in-compareandset) shows a worked example.

A row whose stored status the machine does not declare makes `dispatch` reject with `UnknownStateError`, with no write and no effect: keep legacy states in `transitions` during a migration (Pattern 6).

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

### All or none with `transitionAll`

When one action must move several rows of one or more machines, such as an order and each of its lines, check them first with `transitionAll` from `@braingrid/brainfsm/flow`, then write every success in one transaction of your own store:

1. Read the parent row with its state and version first, then list its child rows, each scoped by tenant (`WHERE tenant_id = $1 AND order_id = $2`). A child added after the parent read adds `1` to the parent's version (step 4), so the parent's version check in step 3 fails; a child list read before the parent can miss that child and still pass.
2. Call `transitionAll([subject(order, row.status, ctx, key), ...lines], "CANCEL")`. A refusal names the row (`at`, `key`) and its `failure`; write nothing. Keep the tenant and the id as separate values in each key and in each query (`JSON.stringify([tenantId, id])`, never `` `${tenantId}:${id}` ``), so two tenants never share a key.
3. In one transaction, write each success with a version check on its row (`UPDATE ... WHERE tenant_id = $1 AND id = $2 AND status = $from AND version = $version`). When an update matches `0` rows, throw so the transaction rolls back every write before it. When a success has `nextCtx` (its branch has an `update`), write `success.nextCtx` as the new context in the same statement; a `null` next context is written as `null`. A success with no `nextCtx` keeps the context you read: unlike the runner's `input.nextCtx`, it is absent when the branch has no `update`.
4. When a new child row changes the result (a line added after the check), add `1` to the parent's version when you add the child, so the parent's version check fails.

`brainfsm` runs no effect and logs nothing for these rows. Run your effects after `COMMIT`, as for Pattern 4. [docs/api.md](./api.md#one-event-several-records-subject-transitionall) shows a worked example that the test suite runs.

### Move many rows in one write

A sweep that moves many rows with one event, such as expiring every overdue order of a tenant,
can write them with one SQL update instead of one `dispatch` per row. The runner has no batch
method; this recipe uses `transitionAll` from `@braingrid/brainfsm/flow` and your own SQL:

1. **Load** the rows of one tenant that are due (your own cutoff, such as `due_at <= $now`), in
   any state, each with its state and version.
2. **Check** them with `transitionAll`. When a row refuses at `at`, keep its refusal, drop the
   row, and check the rest again until the check passes. `transitionAll` returns no successes
   with a refusal, so the rows before `at` are checked again; guards are pure, so the result is
   the same. A sweep that wants one check per row can call `machine.transition` for each row.
3. **Write** with one update per pair of source and destination state, each row matched to its
   own version, which the update adds `1` to, and scoped by tenant:

   ```sql
   UPDATE orders AS o SET status = $to, version = o.version + 1
   FROM unnest($ids::text[], $versions::int[]) AS t(id, version)
   WHERE o.tenant_id = $tenant AND o.id = t.id AND o.version = t.version AND o.status = $from
   RETURNING o.id
   ```

4. **After the commit**, run the effects and write the log lines only for the returned ids. A row
   that the update did not return lost a race to another writer and needs nothing.

Keep these limits in mind:

- A branch with an `update` gives each row its own `nextCtx`. Set it per row in the same
  statement (add it to the `unnest` list), `null` included.
- A store with no version column must repeat each guard condition in the `WHERE`, such as
  `due_at <= $now`, so a row another writer postponed is not moved. Do not use the recipe there
  for a self-transition or a branch with an `update`: two sweeps can then both match one row
  (Pattern 1).
- The effects and the log lines after the commit are best effort, as the runner's are: a crash
  after the commit, or a lost answer of the update, loses them, and a second sweep cannot find the
  moved rows again. A host that needs them durable writes the intents to an outbox in the same
  transaction (Pattern 3).
- `brainfsm` writes nothing and logs nothing for these rows: the log lines are your own.

The example below comes from [`examples/order-expire-many.ts`](./examples/order-expire-many.ts),
which the test suite runs.

<!-- example: order machine -->

```ts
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
```

<!-- example: expire due orders -->

```ts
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
```

## Pattern 5: Unknown-Commit Network Timeouts

If `adapter.compareAndSet` throws an error (such as `ETIMEDOUT` or a dropped TCP socket after sending `UPDATE`), `@braingrid/brainfsm/runner` does **not** catch and retry `compareAndSet` automatically, because the database may have already committed the write before the connection dropped.

Handle transport timeouts explicitly:

1. Let the `ETIMEDOUT` error surface to your caller or job queue retry policy.
2. Make external effects idempotent by keying outbound webhooks, emails, or workflow triggers on the machine name, the entity key, the replaced token and the intent id (`Idempotency-Key: ["job","run_123","5","QUEUED:CLAIM:0#0"]`). Each handler gets `intent` and `token`; two effects with one tag in one commit have different intent ids. An effect that a 0.2.x worker sent before the upgrade keeps its 0.2.x key `[key, token, intent.id]`: store which key form each receipt used, so a retry after the upgrade is not delivered twice. The durable recipe below shows it.
3. On retry, reload the row (`load(key)`) or include an `applied_op_id` column on the entity row so a retried worker sees whether its write already landed before re-dispatching.

## Pattern 6: Schema Evolution and Rolling Deploys

1. **Retiring legacy status values safely.** `runner.dispatch` treats `null` (or `undefined`) from `adapter.load` as `NOT_FOUND`, validates every returned `LoadedSnapshot` from both `adapter.load` and conflicting `adapter.compareAndSet` `current` snapshots (`state` in `machine.states` plus own properties `state`, `ctx`, and `row` via `Object.hasOwn`, snapshotting each property once), and rejects undeclared database strings with `UnknownStateError` naming the undeclared state (logging `"Adapter failed"`). Once all transitions into a deprecated status are removed (`0` incoming edges), keep its key in `transitions` (`LEGACY_ACTIVE: {}`) and pass `allowUnreachable: ["LEGACY_ACTIVE"]` to `verifyMachine` while backfilling rows (if mapping legacy strings in `adapter.load` to `null` for `NOT_FOUND`, omit `current` on conflicting `compareAndSet` for legacy rows rather than returning `current: null` unless row deletion semantics are intended); remove the state key only after `SELECT COUNT(*) FROM runs WHERE status = 'LEGACY_ACTIVE'` returns `0`.
2. **Adding a `version` CAS column across two deploys.** Follow Pattern `1`: in deploy `1`, run `ALTER TABLE runs ADD COLUMN version INTEGER NOT NULL DEFAULT 0` (atomic on PostgreSQL 11+; on engines without instant `NOT NULL DEFAULT`, add `version INTEGER DEFAULT 0` first so concurrent inserts default to `0`, backfill `UPDATE runs SET version = 0 WHERE version IS NULL`, and then apply `NOT NULL`) while existing workers still CAS on `WHERE status = $from`. Once all rows carry `version`, deploy `2` updates `load` to read `token: row.version` and `compareAndSet` to write `SET status = $to, version = version + 1 WHERE status = $from AND version = $token`. During the rolling overlap between deploy `1` and deploy `2`, deploy-`1` workers still match only `WHERE status = $from` (leaving `S -> S` self-edges and `A -> B -> A` cycles unversioned on deploy-`1` pods), so finish draining deploy-`1` pods before relying on fleet-wide versioned CAS.

## Copy-Paste Recipes

CI extracts every recipe below and compiles it under `tsc --strict`.

### Prisma

```ts snippet="adapter-prisma"
import { context, defineMachine } from "@braingrid/brainfsm";
import { type AdapterFor, createRunner } from "@braingrid/brainfsm/runner";

interface RunRow {
  id: string;
  tenantId: string;
  status: "QUEUED" | "RUNNING" | "COMPLETED";
  version: number;
  leaseToken: number;
}

interface PrismaTx {
  researchRun: {
    findFirst(args: { where: { id: string; tenantId: string } }): Promise<RunRow | null>;
  };
  $queryRaw<T = unknown>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

interface PrismaClientLike extends PrismaTx {
  $transaction<T>(fn: (tx: PrismaTx) => Promise<T>): Promise<T>;
}

export const correlatePrismaRun = (row: RunRow) => ({
  runId: row.id,
  leaseToken: row.leaseToken,
});

export const runMachine = defineMachine({
  name: "prismaRun",
  context: context<RunRow>(),
  correlate: correlatePrismaRun,
  events: { START: null, FINISH: null },
  initial: "QUEUED",
  terminal: ["COMPLETED"],
  transitions: {
    QUEUED: { START: [{ to: "RUNNING", effects: ["NOTIFY_START"] }] },
    RUNNING: { FINISH: [{ to: "COMPLETED", effects: ["NOTIFY_DONE"] }] },
    COMPLETED: {},
  },
});

export function makePrismaAdapter(
  db: PrismaTx,
): AdapterFor<typeof runMachine, { tenantId: string; id: string }, number, RunRow> {
  return {
    async load(key) {
      const row = await db.researchRun.findFirst({
        where: { id: key.id, tenantId: key.tenantId },
      });
      return row ? { state: row.status, ctx: row, token: row.version, row } : null;
    },
    async compareAndSet({ key, from, to, token, row }) {
      const updatedRows = await db.$queryRaw<RunRow[]>`
        UPDATE research_runs
        SET status = ${to}, version = version + 1
        WHERE id = ${key.id}
          AND tenant_id = ${key.tenantId}
          AND status = ${from}
          AND version = ${token ?? 0}
          AND lease_token = ${row.leaseToken}
        RETURNING id, tenant_id AS "tenantId", status, version, lease_token AS "leaseToken"
      `;
      const updated = updatedRows[0];
      return updated ? { applied: true, row: updated } : { applied: false };
    },
  };
}

export async function runInPrismaTransaction(
  prisma: PrismaClientLike,
  key: { tenantId: string; id: string },
  expectedLease: number,
): Promise<void> {
  let committedCallbacks: Array<() => Promise<void>> = [];
  await prisma.$transaction(async (tx) => {
    const attemptCallbacks: Array<() => Promise<void>> = [];
    const runner = createRunner(runMachine, {
      adapter: makePrismaAdapter(tx),
      maxAttempts: 3,
      effects: {
        NOTIFY_START: async () => {},
        NOTIFY_DONE: async () => {},
      },
    });
    await runner.dispatchOrThrow(key, "START", {
      isOwned: (snap) => snap.ctx.leaseToken === expectedLease,
      deferEffects: (thunk) => attemptCallbacks.push(thunk),
    });
    committedCallbacks = attemptCallbacks;
  });
  const effectFailures: unknown[] = [];
  for (const flush of committedCallbacks) {
    try {
      await flush();
    } catch (err) {
      effectFailures.push(err);
    }
  }
  if (effectFailures.length > 0) {
    throw new AggregateError(effectFailures, "Post-commit deferred effects failed");
  }
}
```

### Supabase

Because PostgREST `PATCH` responses do not distinguish `0` rows matched on CAS conflict from `0` rows visible under RLS without an extra query, pair a `20`-line `plpgsql` function with `.rpc()`:

```sql
CREATE OR REPLACE FUNCTION cas_research_run(
  p_tenant_id uuid, p_id uuid, p_from text, p_to text, p_version int, p_lease_token int
) RETURNS TABLE(applied boolean, status text, version int, lease_token int)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  UPDATE research_runs AS r
     SET status = p_to, version = r.version + 1
   WHERE r.tenant_id = p_tenant_id AND r.id = p_id
     AND r.status = p_from AND r.version = p_version AND r.lease_token = p_lease_token
  RETURNING true, r.status, r.version, r.lease_token;

  IF NOT FOUND THEN
    RETURN QUERY
    SELECT false, r.status, r.version, r.lease_token
      FROM research_runs AS r
     WHERE r.tenant_id = p_tenant_id AND r.id = p_id;
  END IF;
END;
$$;
```

```ts snippet="adapter-supabase"
import { context, defineMachine } from "@braingrid/brainfsm";
import type { AdapterFor } from "@braingrid/brainfsm/runner";

type RunState = "QUEUED" | "RUNNING" | "COMPLETED";

interface SupabaseRunRow {
  id: string;
  tenant_id: string;
  status: RunState;
  version: number;
  lease_token: number;
}

interface CasRpcRow {
  applied: boolean;
  status: RunState;
  version: number;
  lease_token: number;
}

interface SupabaseClientLike {
  from(table: "research_runs"): {
    select(columns: string): {
      eq(col: string, val: string): {
        eq(col2: string, val2: string): {
          maybeSingle(): Promise<{ data: SupabaseRunRow | null; error: Error | null }>;
        };
      };
    };
  };
  rpc(
    fn: "cas_research_run",
    params: {
      p_tenant_id: string;
      p_id: string;
      p_from: RunState;
      p_to: RunState;
      p_version: number;
      p_lease_token: number;
    },
  ): Promise<{ data: CasRpcRow[] | null; error: Error | null }>;
}

export const correlateSupabaseRun = (row: SupabaseRunRow) => ({
  runId: row.id,
  leaseToken: row.lease_token,
});

export const supabaseRunMachine = defineMachine({
  name: "supabaseRun",
  context: context<SupabaseRunRow>(),
  correlate: correlateSupabaseRun,
  events: { START: null, COMPLETE: null },
  initial: "QUEUED",
  terminal: ["COMPLETED"],
  transitions: {
    QUEUED: { START: [{ to: "RUNNING" }] },
    RUNNING: { COMPLETE: [{ to: "COMPLETED" }] },
    COMPLETED: {},
  },
});

export function makeSupabaseAdapter(
  supabase: SupabaseClientLike,
): AdapterFor<typeof supabaseRunMachine, { tenantId: string; id: string }, number, SupabaseRunRow> {
  return {
    async load(key) {
      const { data, error } = await supabase
        .from("research_runs")
        .select("id, tenant_id, status, version, lease_token")
        .eq("tenant_id", key.tenantId)
        .eq("id", key.id)
        .maybeSingle();
      if (error) throw error;
      return data ? { state: data.status, ctx: data, token: data.version, row: data } : null;
    },
    async compareAndSet({ key, from, to, token, row }) {
      const { data, error } = await supabase.rpc("cas_research_run", {
        p_tenant_id: key.tenantId,
        p_id: key.id,
        p_from: from,
        p_to: to,
        p_version: token ?? 0,
        p_lease_token: row.lease_token,
      });
      if (error) throw error;
      const rpcRow = data?.[0];
      if (!rpcRow) return { applied: false, current: null };
      const entityRow: SupabaseRunRow = {
        id: key.id,
        tenant_id: key.tenantId,
        status: rpcRow.status,
        version: rpcRow.version,
        lease_token: rpcRow.lease_token,
      };
      if (!rpcRow.applied) {
        return {
          applied: false,
          current: {
            state: rpcRow.status,
            ctx: entityRow,
            token: rpcRow.version,
            row: entityRow,
          },
        };
      }
      return { applied: true, row: entityRow };
    },
  };
}
```

### Drizzle ORM

```ts snippet="adapter-drizzle"
import { context, defineMachine } from "@braingrid/brainfsm";
import type { AdapterFor } from "@braingrid/brainfsm/runner";

type OrderState = "PENDING" | "PAID" | "CANCELLED";

interface OrderRow {
  id: string;
  tenantId: string;
  status: OrderState;
  version: number;
}

interface DrizzleDbLike {
  findOrder(tenantId: string, id: string): Promise<OrderRow | undefined>;
  casUpdateOrder(input: {
    tenantId: string;
    id: string;
    from: OrderState;
    to: OrderState;
    version: number;
  }): Promise<OrderRow[]>;
}

export const correlateDrizzleOrder = (row: OrderRow) => ({ orderId: row.id });

export const drizzleOrderMachine = defineMachine({
  name: "drizzleOrder",
  context: context<OrderRow>(),
  correlate: correlateDrizzleOrder,
  events: { PAY: null, CANCEL: null },
  initial: "PENDING",
  terminal: ["PAID", "CANCELLED"],
  transitions: {
    PENDING: {
      PAY: [{ to: "PAID", effects: ["SEND_RECEIPT"] }],
      CANCEL: [{ to: "CANCELLED" }],
    },
    PAID: {},
    CANCELLED: {},
  },
});

export function makeDrizzleAdapter(
  db: DrizzleDbLike,
): AdapterFor<typeof drizzleOrderMachine, { tenantId: string; id: string }, number, OrderRow> {
  return {
    async load(key) {
      const row = await db.findOrder(key.tenantId, key.id);
      return row ? { state: row.status, ctx: row, token: row.version, row } : null;
    },
    async compareAndSet({ key, from, to, token }) {
      // Maps directly to:
      // db.update(orders)
      //   .set({ status: to, version: (token ?? 0) + 1 })
      //   .where(and(eq(orders.tenantId, key.tenantId), eq(orders.id, key.id), eq(orders.status, from), eq(orders.version, token ?? 0)))
      //   .returning()
      const updated = await db.casUpdateOrder({
        tenantId: key.tenantId,
        id: key.id,
        from,
        to,
        version: token ?? 0,
      });
      const row = updated[0];
      if (!row) return { applied: false };
      return { applied: true, row };
    },
  };
}
```

### SQLite (`node:sqlite`)

```ts snippet="adapter-sqlite"
import { context, defineMachine } from "@braingrid/brainfsm";
import type { AdapterFor } from "@braingrid/brainfsm/runner";

type TaskState = "OPEN" | "IN_PROGRESS" | "CLOSED";

interface SqliteTaskRow {
  id: string;
  tenant_id: string;
  status: TaskState;
  version: number;
}

interface SqliteStatementLike {
  get(...params: Array<string | number>): Record<string, unknown> | undefined;
}

interface SqliteDbLike {
  prepare(sql: string): SqliteStatementLike;
}

function parseSqliteTaskRow(raw: Record<string, unknown> | undefined): SqliteTaskRow | null {
  if (!raw) return null;
  const { id, tenant_id, status, version } = raw;
  if (
    typeof id !== "string" ||
    typeof tenant_id !== "string" ||
    (status !== "OPEN" && status !== "IN_PROGRESS" && status !== "CLOSED") ||
    typeof version !== "number"
  ) {
    throw new TypeError("Invalid tasks row returned by SQLite statement");
  }
  return { id, tenant_id, status, version };
}

export const correlateSqliteTask = (row: SqliteTaskRow) => ({ taskId: row.id });

export const sqliteTaskMachine = defineMachine({
  name: "sqliteTask",
  context: context<SqliteTaskRow>(),
  correlate: correlateSqliteTask,
  events: { START: null, CLOSE: null },
  initial: "OPEN",
  terminal: ["CLOSED"],
  transitions: {
    OPEN: { START: [{ to: "IN_PROGRESS" }] },
    IN_PROGRESS: { CLOSE: [{ to: "CLOSED" }] },
    CLOSED: {},
  },
});

export function makeSqliteAdapter(
  db: SqliteDbLike,
): AdapterFor<typeof sqliteTaskMachine, { tenantId: string; id: string }, number, SqliteTaskRow> {
  const selectStmt = db.prepare(
    "SELECT id, tenant_id, status, version FROM tasks WHERE tenant_id = ? AND id = ?",
  );
  const updateStmt = db.prepare(
    "UPDATE tasks SET status = ?, version = version + 1 WHERE tenant_id = ? AND id = ? AND status = ? AND version = ? RETURNING id, tenant_id, status, version",
  );

  return {
    async load(key) {
      const row = parseSqliteTaskRow(selectStmt.get(key.tenantId, key.id));
      return row ? { state: row.status, ctx: row, token: row.version, row } : null;
    },
    async compareAndSet({ key, from, to, token }) {
      const updated = parseSqliteTaskRow(
        updateStmt.get(to, key.tenantId, key.id, from, token ?? 0),
      );
      if (!updated) {
        const latest = parseSqliteTaskRow(selectStmt.get(key.tenantId, key.id));
        return {
          applied: false,
          current: latest
            ? { state: latest.status, ctx: latest, token: latest.version, row: latest }
            : null,
        };
      }
      return { applied: true, row: updated };
    },
  };
}
```

### Durable Workflow Engines (Inngest and Temporal)

Durable workflow engines (`Inngest`, `Temporal`, `Trigger.dev`, `DBOS`) own multi-hour retries, sleeps, and crash replay, while `brainfsm` owns your database entity's valid status graph and atomic CAS writes inside each workflow step:

```ts snippet="adapter-workflow"
import { context, defineMachine } from "@braingrid/brainfsm";
import { type AdapterFor, createRunner } from "@braingrid/brainfsm/runner";

type StepState = "QUEUED" | "RUNNING" | "COMPLETED";
type WorkflowEffect = "EMIT_STARTED" | "EMIT_COMPLETED";

interface WorkflowRunReceipt {
  stepId: string;
  version: number;
  effects: readonly WorkflowEffect[];
  /** The token (version) that this commit replaced. Absent on a receipt of the 0.1.x recipe. */
  token?: string;
  /** Absent on a receipt that the 0.1.x recipe stored before the upgrade. */
  intentIds?: readonly string[];
  /** The machine name. Absent on a receipt that the 0.1.x or 0.2.x recipe stored. */
  machine?: string;
}

interface WorkflowRunRow {
  id: string;
  tenantId: string;
  status: StepState;
  version: number;
  leaseToken: number;
  lastReceipt: WorkflowRunReceipt | null;
}

interface WorkflowStepTools {
  run<T>(stepId: string, fn: () => Promise<T>): Promise<T>;
}

export const correlateWorkflowRun = (row: WorkflowRunRow) => ({
  runId: row.id,
  leaseToken: row.leaseToken,
});

export const workflowEntityMachine = defineMachine({
  name: "workflowEntity",
  context: context<WorkflowRunRow>(),
  correlate: correlateWorkflowRun,
  events: { START: null, COMPLETE: null },
  initial: "QUEUED",
  terminal: ["COMPLETED"],
  transitions: {
    QUEUED: { START: [{ to: "RUNNING", effects: ["EMIT_STARTED"] }] },
    RUNNING: { COMPLETE: [{ to: "COMPLETED", effects: ["EMIT_COMPLETED"] }] },
    COMPLETED: {},
  },
});

export async function executeWorkflowSteps(
  step: WorkflowStepTools,
  adapter: AdapterFor<
    typeof workflowEntityMachine,
    { tenantId: string; id: string },
    number,
    WorkflowRunRow
  >,
  key: { tenantId: string; id: string },
  leaseToken: number,
): Promise<void> {
  // `adapter.compareAndSet` enforces `WHERE status = from AND version = token AND lease_token = row.leaseToken`
  // and persists `lastReceipt = { stepId: "cas-queued-to-running", version: nextVersion, effects: params.effects,
  // token: String(params.token), intentIds: params.intents.map((intent) => intent.id),
  // machine: workflowEntityMachine.name }`
  // in the same atomic SQL write so a worker crash before step checkpointing replays without NO_TRANSITION.
  const runner = createRunner(workflowEntityMachine, {
    adapter,
    maxAttempts: 3,
    effects: {
      EMIT_STARTED: async () => {},
      EMIT_COMPLETED: async () => {},
    },
  });

  const stepId = "cas-queued-to-running";
  const receipt = await step.run("cas-queued-to-running", async (): Promise<WorkflowRunReceipt> => {
    const existing = await adapter.load(key);
    if (
      existing &&
      existing.ctx.leaseToken === leaseToken &&
      existing.row.lastReceipt?.stepId === stepId
    ) {
      return existing.row.lastReceipt;
    }
    const transitioned = await runner.dispatchOrThrow(key, "START", {
      isOwned: (snap) => snap.ctx.leaseToken === leaseToken,
    });
    // The adapter wrote the receipt, with the token this commit replaced, in the same write.
    const stored = transitioned.row.lastReceipt;
    if (stored?.stepId !== stepId) throw new Error("compareAndSet did not store the step receipt");
    return stored;
  });

  // Each receipt replays with the key of the recipe that stored it, so a delivery made before an
  // upgrade is not made again. A 0.1.x receipt has no token and no intent ids. A 0.2.x receipt
  // has both and no machine name.
  const { token, intentIds, machine } = receipt;
  for (const intentId of intentIds ?? receipt.effects) {
    await step.run(`effect-${intentId}-${receipt.version}`, async () => {
      // Key downstream calls as each effect handler does: the machine name, the whole entity key,
      // the replaced token and the intent id. Two effects with one tag stay apart, and so do two
      // tenants and two machines.
      if (!intentIds || token === undefined) return `${key.id}:${intentId}:${receipt.version}`;
      return machine === undefined
        ? JSON.stringify([key.tenantId, key.id, token, intentId])
        : JSON.stringify([machine, key.tenantId, key.id, token, intentId]);
    });
  }
}
```
