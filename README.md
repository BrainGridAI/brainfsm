<div align="center">

<img src="https://cdn.jsdelivr.net/npm/@braingrid/brainfsm/docs/assets/logo.png" alt="brainfsm logo" width="120">

# BrainFSM

**State machines for TypeScript that keep your database rows correct when many workers change them at once.**

[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![npm: @braingrid/brainfsm v0.3.0](https://img.shields.io/badge/npm-%40braingrid%2Fbrainfsm%20v0.3.0-cb3837)](https://www.npmjs.com/package/@braingrid/brainfsm)

<sub>Built and maintained by [BrainGrid](https://www.braingrid.ai/?utm_source=github&utm_medium=readme&utm_campaign=brainfsm)</sub>

</div>

`brainfsm` runs one state machine definition across Node and Edge backends, React `'use client'` components, API routes, and background workers. Your SQL queries, ORM client, and transactions stay in your own code.

- **Safe writes.** `@braingrid/brainfsm/runner` saves each change with a Compare-And-Set (`CAS`) update, so only one of two racing workers wins. Side effects run after the write lands, never before.
- **Checked in CI.** `@braingrid/brainfsm/testing` finds states that can never finish and branches that can never run. It also checks that every log line carries your entity IDs.
- **Small and fast.** `0` runtime dependencies. `3,552` B gzipped after tree-shaking, or `4,300` B for the whole entry bundle. One unguarded transition takes `13.84` ns (`72.3M` per second, measured on `0.1.1`) on an Apple Silicon Mac and allocates `0` B.
- **Diagrams included.** `@braingrid/brainfsm/mermaid` draws any machine as a Mermaid chart.

[Quickstart](#60-second-quickstart) · [Adapters](./docs/adapters.md) · [Comparison](./docs/comparison.md) · [Architecture](./docs/architecture.md) · [API](./docs/api.md) · [Changelog](./CHANGELOG.md)

## Contents

1. [What to Tell Your Agent](#what-to-tell-your-agent)
2. [Why State Machines Build Quality Software](#why-state-machines-build-quality-software)
3. [60-Second Quickstart](#60-second-quickstart)
4. [Architecture and Measured Benchmarks](#architecture-and-measured-benchmarks)
5. [Persistence Adapters](#persistence-adapters)
6. [Ecosystem Comparison Matrix](#ecosystem-comparison-matrix)
7. [When Not to Use brainfsm](#when-not-to-use-brainfsm)
8. [Results, Reasons, Rules, and Intents](#results-reasons-rules-and-intents)
9. [Context Updates, Replay, All-or-None, and Deadlines](#context-updates-replay-all-or-none-and-deadlines)
10. [Moving from 0.2.x](#moving-from-02x)
11. [Moving from 0.1.x](#moving-from-01x)
12. [API Summary](#api-summary)

## What to Tell Your Agent

Give this prompt to your coding agent in your repository:

```text
Find all the implicit and explicit state machines in my code.
Implement BrainFSM.
Make sure everything is:
- fully tested
- hardened
- production ready
```

## Why State Machines Build Quality Software

Your database rows change status all day, often from an API request, a webhook, and a queue worker at the same moment. `brainfsm` makes every status change explicit and checked, so race conditions and stuck records stop reaching your users.

Apps that drive rows with `switch` statements, or with state libraries that keep state in memory and leave the database write to you (`xstate`, `robot3`, `@zag-js/core`), hit five bugs. Here is what `brainfsm` gives you for each one:

- Two webhooks arrive at once and both workers start the same job. `@braingrid/brainfsm/runner` runs effects and writes the log only after your database accepts the write, so only the worker that wins the write runs them.
- A slow worker finishes after a newer one took over, and overwrites its work. Pass `isOwned` and the runner checks ownership before every write, then stops the old worker with `OWNERSHIP_LOST`.
- One transaction moves two rows. The second update fails, but the first row already sent its webhook. `deferEffects` holds logs and effects until the whole transaction commits.
- A status that can never finish (a trap state), or a retry branch that an earlier branch always beats (a shadowed guard), ships without anyone noticing. `verifyMachine` fails CI on both. A state that is a valid place to stop but still has edges out, such as a confirmed order that can be cancelled, goes in `settled`, with no fake terminal step.
- During an incident, a log line without the entity ID is useless. Each commit log carries the IDs you pick, such as `runId`, and row data cannot overwrite the `21` protected fields such as `userId` or `organizationId`. To add fields that only the caller knows, such as the tenant or the request ID, pass `logContext` to one `dispatch` call.

The `20` reference machines in [`tests/fixtures/production-machines.ts`](./tests/fixtures/production-machines.ts) pin each case. [Engine Architecture](./docs/architecture.md) and [Persistence Adapters](./docs/adapters.md) explain how each guarantee works.

## 60-Second Quickstart

```bash
pnpm add @braingrid/brainfsm    # or: npm install @braingrid/brainfsm
```

### 1. Define the machine (`src/machines/research-run.ts`)

One file, safe to import in `'use client'` React components, Edge routes, and Node workers:

```ts
import { context, defineMachine, payload } from "@braingrid/brainfsm";

export interface ResearchRunContext {
  readonly id: string;
  readonly organizationId: string;
  readonly turnFence: number;
  readonly synthAttempts: number;
}

export const correlateResearchRun = (ctx: ResearchRunContext) => ({
  runId: ctx.id,
  turnFence: ctx.turnFence,
});

function canRetrySynthesis({ ctx }: { ctx: ResearchRunContext }): boolean {
  return ctx.synthAttempts < 3;
}

export const researchRunMachine = defineMachine({
  name: "researchRun",
  context: context<ResearchRunContext>(),
  correlate: correlateResearchRun,
  events: {
    ENQUEUE: null,
    CLAIMED: payload<{ workerId: string }>(),
    PROVIDERS_STARTED: null,
    ALL_PROVIDERS_DONE: null,
    SYNTH_OK: null,
    SYNTH_FAILED: null,
    CANCEL: null,
  },
  initial: "DRAFT",
  terminal: ["COMPLETED", "FAILED", "CANCELLED"],
  transitions: {
    DRAFT: { ENQUEUE: [{ to: "QUEUED", effects: ["ENQUEUE_JOB"] }] },
    QUEUED: { CLAIMED: [{ to: "DISPATCHING", effects: ["START_PROVIDERS"] }] },
    DISPATCHING: { PROVIDERS_STARTED: [{ to: "RUNNING" }] },
    RUNNING: { ALL_PROVIDERS_DONE: [{ to: "SYNTHESIZING", effects: ["START_SYNTHESIS"] }] },
    SYNTHESIZING: {
      SYNTH_OK: [{ to: "COMPLETED", effects: ["PUBLISH_REPORT"] }],
      SYNTH_FAILED: [
        { to: "SYNTHESIZING", guard: canRetrySynthesis, effects: ["RETRY_SYNTHESIS"] },
        { to: "FAILED", effects: ["RECORD_FAILURE"] },
      ],
    },
    COMPLETED: {},
    FAILED: {},
    CANCELLED: {},
  },
  shared: [
    {
      from: ["DRAFT", "QUEUED", "DISPATCHING", "RUNNING", "SYNTHESIZING"],
      on: { CANCEL: [{ to: "CANCELLED", effects: ["ABORT_PROVIDERS"] }] },
    },
  ],
});
```

### 2. Check allowed actions in the UI (no database imports)

```ts
const canCancel = researchRunMachine.can(run.status, "CANCEL", run);

// Every event the state declares, as a frozen array (no guard runs)
const allDeclaredEvents = researchRunMachine.validEvents(run.status);

// Only events whose guards pass for this run. Events that need a payload stay in the list.
const guardPassingEvents = researchRunMachine.validEvents(run.status, run);
```

### 3. Save a transition safely in your backend (`@braingrid/brainfsm/runner`)

```ts
import { createRunner } from "@braingrid/brainfsm/runner";
import { researchRunMachine } from "./machines/research-run.js";

const runRunner = createRunner(researchRunMachine, {
  adapter: myDatabaseAdapter, // load + compareAndSet, see Persistence Adapters
  maxAttempts: 3,
  effects: {
    ENQUEUE_JOB: async ({ key }) => queue.send("run.start", key),
    START_PROVIDERS: async ({ key }) => providers.launch(key.id),
    START_SYNTHESIS: async ({ key }) => synthesizer.start(key.id),
    PUBLISH_REPORT: async ({ key }) => reports.publish(key.id),
    RETRY_SYNTHESIS: async ({ key }) => synthesizer.retry(key.id),
    RECORD_FAILURE: async ({ key }) => metrics.increment("run.failed", key),
    ABORT_PROVIDERS: async ({ key }) => providers.abort(key.id),
  },
});

// The fence is a counter that goes up when another worker takes over this run.
const expectedFence = 1;
const result = await runRunner.dispatch(
  { tenantId: "kernos", id: "run_42" },
  "CLAIMED",
  {
    payload: { workerId: "worker_9" },
    isOwned: (snap) => snap.ctx.turnFence === expectedFence,
  },
);

if (!result.ok) {
  // NOT_FOUND, CONFLICT, OWNERSHIP_LOST, NO_TRANSITION, GUARD_BLOCKED, GUARD_FAULT, or UPDATE_FAULT
  console.warn("run_42 did not move:", result.reason);
}
```

### 4. Verify the machine in CI

```ts
import { toMermaid } from "@braingrid/brainfsm/mermaid";
import { assertCorrelatedMachines, verifyMachine } from "@braingrid/brainfsm/testing";
import { researchRunMachine } from "./machines/research-run.js";

verifyMachine(researchRunMachine);
await assertCorrelatedMachines({ rootDir: "src/machines" });
const diagram = toMermaid(researchRunMachine);
```

- **Mermaid guard labels**: named guard functions (`function canRetrySynthesis(...)`) appear directly on exported Mermaid edges (`SYNTH_FAILED [canRetrySynthesis]`), whereas anonymous inline arrow guards render as `[guard]`.
- **Explore the guards**: pass `explore: { start, payloads }` to `verifyMachine` to run your real guards and updates over sample start contexts and payloads. It fails CI on an order that gets stuck, with the event sequence that `replay` reproduces. `exploreMachine` returns the same result as data. See [docs/testing.md](./docs/testing.md#explore-a-machine-over-sample-inputs-exploremachine).
- **Correlation check**: point `assertCorrelatedMachines({ rootDir })` at the folder that holds your machines, such as `src/machines`. It fails CI when a machine has no exported `correlate` projection, or when a projection key collides with a protected log field.
- **TypeScript sources**: the check compiles `.ts`, `.tsx`, and `.jsx` files, so install the optional `typescript` peer (`>= 5.4`). Scan scope, JSX settings, and projection rules are in [docs/testing.md](./docs/testing.md).

## Architecture and Measured Benchmarks

### How a Transition Runs

`defineMachine` turns your states and events into one flat array of `S * E` cells when the module loads, and freezes every result up front. An unguarded `machine.transition()` call is two dictionary reads and one array read. It returns a frozen object and allocates nothing. [docs/architecture.md](./docs/architecture.md) shows the layout.

### Head-to-Head Benchmark (`8`-State `researchRun` Lifecycle)

`pnpm bench:report` ([`scripts/bench-report.mjs`](./scripts/bench-report.mjs)) runs the same `5`-step `researchRun` lifecycle on every library and reports the cost of one transition. This run used Node.js `22.23.4` on `darwin/arm64` with `--expose-gc`.

| Contender | Version | Latency (`ns/op`) | Throughput (`ops/sec`) | `brainfsm` Is Faster By | Tree-Shaken Gzip (`B`) | Entry Closure Gzip (`B`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **`brainfsm` (`transition`, unguarded)** | `0.3.0` (speed: `0.1.1` run) | **`13.84`** | **`72,260,862`** | **`1.0x` (baseline)** | **`3,552`** | **`4,300`** |
| `typescript-fsm` (`SyncStateMachine`) | `1.6.0` | `28.74` | `34,794,575` | `2.1x` | `1,232` | `1,207` |
| `@zag-js/core` (`findTransition`) | `1.49.0` | `116.59` | `8,577,325` | `8.4x` | `747` | `16,456` |
| `ts-pattern` (`match([state, event])`) | `5.9.2` | `251.86` | `3,970,462` | `18.2x` | `1,816` | `2,680` |
| `robot3` (`interpret + send`) | `1.4.0` | `499.99` | `2,000,033` | `36.1x` | `1,024` | `1,259` |
| `@xstate/store` (`createStore + send`) | `4.3.0` | `564.48` | `1,771,532` | `40.8x` | `2,994` | `4,373` |
| `xstate` v5 (`createActor` + snapshot) | `5.33.5` | `2,208.19` | `452,860` | `159.6x` | `11,921` | `15,018` |
| `xstate` v5 (stateless `transition`) | `5.33.5` | `5,673.79` | `176,249` | `410.0x` | `12,058` | `15,018` |
| `node:worker_threads` (`MessageChannel` IPC) | `22.23.4` | `12,921.53` | `77,390` | `933.6x` | `0` | `0` |

How the numbers were measured:

- `brainfsm`, `xstate` stateless `transition`, `@zag-js/core` `findTransition`, and `ts-pattern` evaluate pure transitions.
- Stateful contenders (`xstate` `createActor`, `robot3` `interpret`, `@xstate/store` `createStore`, `typescript-fsm` `SyncStateMachine`) create one fresh instance per `5`-step run. Results are per step.
- Each latency is the median of `5` passes after a `25,000`-iteration warmup.
- `Tree-Shaken Gzip` bundles each library's minimal browser machine with `esbuild@0.28.2` and gzip level `9`. `Entry Closure Gzip` bundles the whole root entrypoint with tree-shaking off.
- Bundle sizes are deterministic. Latency comes from one Apple Silicon host and varies across hardware.
- The `brainfsm` sizes are measured on the current source, which adds rule ids, typed intents and the new failure reasons to `0.1.1`. Its latency, its throughput, its speed ratios and the hot paths below come from the published `0.1.1` run, and the row says so. The version column is the `package.json` version, which changes only when a version is published.

The full method is in [docs/comparison.md](./docs/comparison.md#benchmark-methodology-and-reproduction).

Other `@braingrid/brainfsm@0.1.1` hot paths from the same run:

- Guarded `SYNTH_FAILED` transition: `46.65` ns/op (`21,437,564` ops/sec).
- `validEvents("RUNNING")` lookup: `8.88` ns/op (`112,602,088` ops/sec). It returns a frozen array.

Reproduce it:

```bash
pnpm bench:report          # Formatted table with latency, heap delta, and gzipped bundle sizes
pnpm bench:report -- --json # Machine-readable JSON output verified in CI
pnpm bench                 # Vitest v5 bench.compare statistical comparison
```

A database round trip takes about `0.5` to `5` ms, so the transition is rarely your bottleneck. [docs/architecture.md](./docs/architecture.md#why-the-engine-runs-on-the-calling-thread) explains why the engine runs on the calling thread instead of in Rust or a worker thread.

### Runtimes, TypeScript, and Bundle Budget

- **Runtimes**: browsers, Edge runtimes, and Node `>= 22`. The core, `@braingrid/brainfsm/runner`, `@braingrid/brainfsm/mermaid`, and `@braingrid/brainfsm/flow` compile with `"types": []`, so they import no Node or DOM globals.
- **TypeScript**: `>= 5.4`, with `moduleResolution` set to `"bundler"`, `"nodenext"`, or `"node16"`.
- **Entrypoints**: `@braingrid/brainfsm` (core engine), `@braingrid/brainfsm/runner` (CAS writes, `isOwned` fences, post-commit effects), `@braingrid/brainfsm/testing` (CI graph and log-correlation checks), `@braingrid/brainfsm/mermaid` (`stateDiagram-v2` exporter), and `@braingrid/brainfsm/flow` (`replay`, `transitionAll`, `deadlines`). The flow entrypoint is not in the core closure.
- **Bundle budget**: the unbundled `dist/index.mjs` closure is `4,341` B gzipped. The build fails above `4,352` B.

## Persistence Adapters

`brainfsm` ships no SQL or ORM code. You write one adapter per entity with two methods, `load` and `compareAndSet`, using the driver you already have. Add a `version INTEGER NOT NULL DEFAULT 0` column to each table whose rows change status.

CI compiles every recipe under `tsc --strict`. The `node-postgres` recipe is below. The others live in [docs/adapters.md](./docs/adapters.md#copy-paste-recipes):

- [Prisma](./docs/adapters.md#prisma), with `$transaction` and `deferEffects`
- [Supabase](./docs/adapters.md#supabase), with a `plpgsql` CAS function
- [Drizzle ORM](./docs/adapters.md#drizzle-orm)
- [SQLite (`node:sqlite`)](./docs/adapters.md#sqlite-nodesqlite)
- [Durable workflow engines (Inngest and Temporal)](./docs/adapters.md#durable-workflow-engines-inngest-and-temporal)

If `compareAndSet` throws a transport error such as `ETIMEDOUT`, the runner does not retry, because the write may have committed. Key outbound side effects by the machine name, the entity key, the replaced token and the intent id (`JSON.stringify([machine.name, key, token, intent.id])` when the key and the token are strings; map any other type to a string first, as [docs/adapters.md](./docs/adapters.md) shows) so your own retries stay idempotent. Two effects with one tag in one commit have different intent ids, and two machines that reach one rule id at one token have different names.

### `node-postgres` (`pg` with Next.js `after()`)

```ts snippet="adapter-pg"
import { context, defineMachine } from "@braingrid/brainfsm";
import { type AdapterFor, createRunner } from "@braingrid/brainfsm/runner";

type JobState = "QUEUED" | "RUNNING" | "DONE";

interface JobRow {
  id: string;
  tenant_id: string;
  status: JobState;
  version: number;
  worker_fence: number;
}

interface PgPoolLike {
  query<R>(sql: string, values: readonly unknown[]): Promise<{ rows: R[] }>;
}

export const correlatePgJob = (row: JobRow) => ({
  jobId: row.id,
  workerFence: row.worker_fence,
});

export const pgJobMachine = defineMachine({
  name: "pgJob",
  context: context<JobRow>(),
  correlate: correlatePgJob,
  events: { CLAIM: null, COMPLETE: null },
  initial: "QUEUED",
  terminal: ["DONE"],
  transitions: {
    QUEUED: { CLAIM: [{ to: "RUNNING", effects: ["EMIT_METRIC"] }] },
    RUNNING: { COMPLETE: [{ to: "DONE", effects: ["EMIT_METRIC"] }] },
    DONE: {},
  },
});

export function makePgAdapter(
  pool: PgPoolLike,
): AdapterFor<typeof pgJobMachine, { tenantId: string; id: string }, number, JobRow> {
  return {
    async load(key) {
      const { rows } = await pool.query<JobRow>(
        "SELECT id, tenant_id, status, version, worker_fence FROM jobs WHERE tenant_id = $1 AND id = $2",
        [key.tenantId, key.id],
      );
      const row = rows[0];
      return row ? { state: row.status, ctx: row, token: row.version, row } : null;
    },
    async compareAndSet({ key, from, to, token, row }) {
      const { rows } = await pool.query<JobRow>(
        `UPDATE jobs
            SET status = $3, version = version + 1
          WHERE tenant_id = $1 AND id = $2
            AND status = $4 AND version = $5 AND worker_fence = $6
          RETURNING id, tenant_id, status, version, worker_fence`,
        [key.tenantId, key.id, to, from, token ?? 0, row.worker_fence],
      );
      const updated = rows[0];
      if (!updated) return { applied: false };
      return { applied: true, row: updated };
    },
  };
}

export async function handleRoutePost(
  pool: PgPoolLike,
  afterResponse: (task: () => Promise<void>) => void,
  key: { tenantId: string; id: string },
  fence: number,
): Promise<boolean> {
  const runner = createRunner(pgJobMachine, {
    adapter: makePgAdapter(pool),
    maxAttempts: 3,
    effects: {
      EMIT_METRIC: async () => {},
    },
  });
  const res = await runner.dispatch(key, "CLAIM", {
    isOwned: (snap) => snap.ctx.worker_fence === fence,
    deferEffects: (thunk) => {
      afterResponse(async () => {
        try {
          await thunk();
        } catch {
          // Effect failures are already logged via FsmLogger; swallow inside background hook.
        }
      });
    },
  });
  return res.ok;
}
```

## Ecosystem Comparison Matrix

How `brainfsm` compares with `xstate`, `ts-pattern` plus hand-written SQL, and durable workflow engines:

| | `brainfsm` | `xstate` v5 | `ts-pattern` + hand-written SQL | Workflow engines (`Temporal`, `Inngest`) |
| --- | --- | --- | --- | --- |
| Model | Flat state table + CAS runner | Actor statecharts | Pattern matching | Durable workflow replay |
| Latency per transition | **`13.84` ns** (`0.1.1` run) | `2,208.19` to `5,673.79` ns | `251.86` ns | Not measured (network step) |
| Safe concurrent writes | **Built in (`@braingrid/brainfsm/runner`)** | None | Hand-written per table | Step retries, no row CAS |
| Effects after commit | **Built in (`deferEffects`)** | Actions fire before you save | Hand-written | Durable `step.run` |
| Trap-state check in CI | **Built in (`verifyMachine`)** | External tools only | None | None |
| Browser, Edge, and Node | **Yes** | Yes | Yes | Backend workers only |

The full `14`-row matrix across `8` approaches, side-by-side code, and a CAS race timeline are in [docs/comparison.md](./docs/comparison.md#ecosystem-comparison-matrix).

## When Not to Use brainfsm

`brainfsm` is built for flat, high-throughput entity and UI state graphs (`3` to `30` states) with strict TypeScript inference, database CAS concurrency, and CI verification. Pick a specialized tool instead in these six cases:

1. **Hierarchical nested states, parallel orthogonal regions, or SCXML history states**: use **`xstate` v5**. `brainfsm` intentionally models flat state sets (`S * E` table) so every entity state maps `1:1` to a single database column value.
2. **Accessible DOM widget state machines (comboboxes, dialogs, sliders, focus traps, pointer tracking)**: use **`@zag-js/core`**, **Ark UI**, or **Radix UI**. They ship WAI-ARIA attributes and browser event listeners out of the box.
3. **Multi-hour sleeps, cron schedules, human-in-the-loop waits, and crash-resumed workflow orchestration**: use **`Inngest`**, **`Temporal`**, **`Trigger.dev`**, or **`DBOS`**, and call `brainfsm` inside `step.run(...)` to validate and CAS-commit entity status changes.
4. **General reactive client stores (`sidebarOpen`, filter drafts, optimistic form slices)**: use **`@xstate/store`** or **`zustand`**. They optimize React selector subscriptions rather than finite graph verification or database CAS.
5. **One-off pure union data mapping with no persisted lifecycle and no graph invariants**: use **`ts-pattern`** or a TypeScript `switch` with `satisfies never`.
6. **Guaranteed cross-process side-effect delivery across process crashes (`SIGKILL` after SQL commit)**: pair `brainfsm`'s `compareAndSet` (`input.intents`, with their ids and data) with a transactional SQL outbox table drained by **`Inngest`**, **`Temporal`**, or a queue worker rather than relying solely on in-process post-commit callbacks.

## Results, Reasons, Rules, and Intents

`machine.transition` returns `{ ok: true, from, to, event, rule, effects, intents }` or `{ ok: false, from, event, reason }`. Each reason has one meaning:

| `reason` | When | Extra fields | `assert` throws |
| --- | --- | --- | --- |
| `NO_TRANSITION` | The state and the event are declared, and the cell has no edge. | none | `NoTransitionError` |
| `GUARD_BLOCKED` | Each branch has a guard and each guard returned `false`. | `refused`: the rule ids, in order | `GuardBlockedError` |
| `GUARD_FAULT` | A guard threw or returned a value that is not a boolean. Later branches do not run. | `rule`, `branch`, `cause` | `GuardFaultError` |
| `MISSING_PAYLOAD` | The event is declared with `payload()` and the payload is `undefined`. No guard runs. | none | `MissingPayloadError` |
| `UPDATE_FAULT` | The branch `update` threw, returned `undefined` or returned a promise. Later branches do not run. | `rule`, `branch`, `cause` | `UpdateFaultError` |
| `UNKNOWN_STATE` | The machine does not declare the state. | none | `UnknownStateError` |
| `UNKNOWN_EVENT` | The machine does not declare the event. | none | `UnknownEventError` |

A rule id names the branch that decided: `<state>:<event>:<id>` for a branch with an `id`, else `<state>:<event>:<index>`. A `:` or `\` in a state or event name is escaped with `\`. Give a branch an `id` (letters, digits, `_`, `.` and `-`, at most 64) to keep its rule id when you reorder branches.

A branch lists each effect as a tag (`"SEND_RECEIPT"`) or as `{ type, data }` with plain data. `effects` stays the list of tags, and `intents` holds `{ type, id, data? }` for each one, with the id `<rule>#<position>`. The data is copied and frozen when the machine is defined. `compareAndSet` gets the intents to write an outbox in the same transaction, and each `effects` handler gets its `intent` and the `token` that the write replaced. [docs/api.md](./docs/api.md#results-reasons-and-rules) has one worked example for each.

## Context Updates, Replay, All-or-None, and Deadlines

- **Update the context on a branch.** A branch takes `update: ({ ctx, event, payload }) => nextCtx`. `transition` returns the value as `nextCtx`, and the runner passes it to `compareAndSet`, to each handler and on the `dispatch` result. Write `update` as a pure, synchronous function that returns a new object.
- **Replay stored events.** `replay(machine, start, entries)` from `@braingrid/brainfsm/flow` folds stored events through the machine with no effect, and names the first entry that does not apply.
- **All or none.** `transitionAll([subject(order, ...), subject(orderLine, ...)], "CANCEL")` checks one event against several records and gives every success or the one record that refused. Your own transaction writes all of them or none.
- **State deadlines.** `deadlines(machine, { PENDING: { after: 1800000, send: "TIMEOUT" } })` checks each deadline against the machine, and `due(state, enteredAt, now)` gives the event to send from times your scheduler observed. No `brainfsm` code reads a clock.

[docs/api.md](./docs/api.md#context-updates-update-and-nextctx) has a worked example for each, and the test suite runs every one.

## Moving from 0.2.x

`0.3.0` changes these results. Each one can break a caller:

1. `TransitionFailureReason`, `DispatchFailureReason` and `BrainFsmErrorCode` have the new member `UPDATE_FAULT`, and `assert` and `dispatchOrThrow` can throw `UpdateFaultError`: add them to each exhaustive `switch`.
2. `defineMachine` refuses a getter or a setter on the branch fields `to`, `guard`, `effects` and `update` with `InvalidMachineDefinitionError`. Write each as a plain property. A proxy branch now sees one `getOwnPropertyDescriptor` call per field.
3. `compareAndSet` gets `nextCtx` beside `ctx`. Store it: an adapter that ignores it still commits the state, and loses the update. A machine with no `update` passes the loaded `ctx` as `nextCtx`.

One upgrade step changes no result: key an outbox row or an idempotency key on `[machine.name, key, token, intent.id]`, so two machines never share a key. An effect that a 0.2.x worker already sent has a key with no machine name. For an intent committed before the upgrade, keep the 0.2.x key `[key, token, intent.id]` (store which form each receipt used, as the durable recipe in [docs/adapters.md](./docs/adapters.md) does), so a retry after the upgrade is not delivered twice.

## Moving from 0.1.x

`0.2.0` changes these results. Each one can break a caller:

1. A guard that throws or returns a value that is not a boolean gives `GUARD_FAULT`, not `GUARD_BLOCKED`. `assert` and `dispatchOrThrow` throw `GuardFaultError`, not `GuardBlockedError`.
2. A payload event called with no payload, or with `undefined`, fails with `MISSING_PAYLOAD`. In `0.1.x`, `transition` could succeed, and `dispatch` threw `InvalidRunnerConfigError` for a missing `payload` option but accepted `undefined`; now `dispatch` rejects with `MissingPayloadError` in both cases. Change a `payload<undefined>()` event to `payload<null>()` and send `null`.
3. An unknown state or event gives `UNKNOWN_STATE` or `UNKNOWN_EVENT`, not `NO_TRANSITION`. `assert` throws `UnknownStateError` or `UnknownEventError`. A stored row with an undeclared state makes `dispatch` reject with `UnknownStateError`, not `TypeError`. `dispatch` with an undeclared event rejects with `UnknownEventError` before it reads the row.
4. `TransitionFailureReason`, `DispatchFailureReason` and `BrainFsmErrorCode` have new members: add them to each exhaustive `switch`. Results and `inspectGraph` edges have new fields (`rule`, `intents`, `refused`): update fixtures that compare whole objects.
5. `defineMachine` checks a branch `id`: it must be a unique string data property that matches the id format above.
6. A `correlate` that returns `rule` or `branch` is refused by the scanner, and the runner drops those keys from its log records.

## API Summary

The functions most apps call:

| Function | Entrypoint | What it does |
| --- | --- | --- |
| `defineMachine` | `@braingrid/brainfsm` | Defines and compiles a machine. Use `context<T>()` and `payload<T>()` to type it. |
| `machine.transition`, `can`, `validEvents`, `assert` | `@braingrid/brainfsm` | Pure checks. They never log and never touch the database. |
| `createRunner` | `@braingrid/brainfsm/runner` | Saves transitions through your adapter with CAS retries (`maxAttempts` up to `MAX_RUNNER_ATTEMPTS`, which is `16`). |
| `verifyMachine` | `@braingrid/brainfsm/testing` | Fails CI on unreachable states, trap states, shadowed branches, and unused events. With `explore`, also on each defect `exploreMachine` finds. |
| `exploreMachine` | `@braingrid/brainfsm/testing` | Runs the real guards and updates over sample inputs and names each deadlock, fault, broken invariant, rule never fired and state never reached. Each deadlock, fault and broken invariant comes with a trace that `replay` reproduces. |
| `replayGenerated`, `exploreGenerated` | `@braingrid/brainfsm/testing` | Generate event histories or explorer domains from your fast-check arbitraries, run `replay` or `exploreMachine` on each case, and give the shortest event sequence that leads to a failure. Pass fast-check as `fc`: it is an optional peer dependency. |
| `assertCorrelatedMachines` | `@braingrid/brainfsm/testing` | Fails CI when a machine's log projection is missing or collides with a protected field. |
| `toMermaid` | `@braingrid/brainfsm/mermaid` | Renders a machine as a Mermaid `stateDiagram-v2` chart. |
| `replay` | `@braingrid/brainfsm/flow` | Folds stored events through a machine with no effect, and names the first refusal. |
| `subject`, `transitionAll` | `@braingrid/brainfsm/flow` | Checks one event against several records: every success, or the one that refused. |
| `deadlines` | `@braingrid/brainfsm/flow` | Declares a deadline per state; `due` gives the event to send from observed times. |
| `safeCorrelate` | `@braingrid/brainfsm` | Copies up to `MAX_CORRELATION_KEYS` (`32`) primitive fields for a log line and drops the `21` `PROTECTED_KEYS`. |

Every export and type, plus usage notes, is in [docs/api.md](./docs/api.md).

## License

[MIT](./LICENSE)

Built and maintained by [BrainGrid](https://www.braingrid.ai/?utm_source=github&utm_medium=readme&utm_campaign=brainfsm)
