<p align="center">
  <img src="./docs/assets/logo.svg" alt="brainfsm logo" width="120">
</p>

# brainfsm

Zero-dependency, constant-time finite state machine engine, adapter-backed Compare-And-Set (`CAS`) runner, static trap-state verifier, and Mermaid diagram exporter for TypeScript.

`brainfsm` runs one pure state machine definition across React `'use client'` components, Edge middleware, API routes, and background workers while keeping SQL queries, ORM clients, and transactions in your own application adapter.

- **Core Guarantees**: `0` runtime dependencies, `2,324` B tree-shaken gzip, `3,065` B bundled ESM closure (`3,067` B `dist/` closure, `<= 3,072` B budget), `13.84` ns/op (`72.3M` transitions/sec), `0` B per-op unguarded heap allocation, Browser + Edge + Node (`"types": []`, TypeScript `>= 5.4`, `moduleResolution: "bundler" | "nodenext" | "node16"`).
- **Subpath Entrypoints**: `brainfsm` (core), `brainfsm/runner` (CAS + fences + post-commit effects), `brainfsm/testing` (CI graph & log-correlation verifiers), `brainfsm/mermaid` (`stateDiagram-v2` exporter).
- **Deep Dives**: [Ecosystem Comparison (`docs/comparison.md`)](./docs/comparison.md) | [Persistence Adapters (`docs/adapters.md`)](./docs/adapters.md) | [Engine Architecture (`docs/architecture.md`)](./docs/architecture.md) | [Changelog (`CHANGELOG.md`)](./CHANGELOG.md)

## Contents

1. [Why Entity State Machines Break in Production](#why-entity-state-machines-break-in-production)
2. [60-Second Quickstart](#60-second-quickstart)
3. [Architecture and Measured Benchmarks](#architecture-and-measured-benchmarks)
4. [Persistence Adapters](#persistence-adapters)
5. [Ecosystem Comparison Matrix](#ecosystem-comparison-matrix)
6. [When Not to Use brainfsm](#when-not-to-use-brainfsm)
7. [API Summary](#api-summary)

## Why Entity State Machines Break in Production

Libraries designed for UI actors (`xstate`, `robot3`, `@zag-js/core`) model state inside a single browser tab. Backend and full-stack TypeScript applications store state in a database row that API requests, webhooks, and queue workers mutate concurrently.

Five failure modes appear when in-memory FSMs or `switch` statements drive database rows. The `20` reference machines in `tests/fixtures/production-machines.ts` pin each case:

### 1. Pre-CAS Phantom Logs and Duplicate Side Effects

When two webhook deliveries arrive together for `run_42` in `QUEUED`, evaluating an FSM with inline actions runs side effects and logs `"Transitioned QUEUED -> DISPATCHING"` *before* the database `UPDATE ... WHERE status = 'QUEUED'` rejects the second worker:

```ts
// BROKEN: both concurrent workers log the transition and enqueue providers;
// only one wins the SQL UPDATE.
const next = actorOrSwitchTransition(row.status, "CLAIMED");
logger.info("Transitioned", { id: row.id, to: next });
await enqueueProviders(row.id); // Fires TWICE under race!
await db.query("UPDATE runs SET status = $1 WHERE id = $2 AND status = 'QUEUED'", [next, row.id]);
```

`brainfsm` keeps `machine.transition()` pure and silent. `brainfsm/runner` logs `"Transition committed"` and runs `effects` handlers **only after** `adapter.compareAndSet` returns `{ applied: true }`.

### 2. Un-Fenced Self-Edge and ABA Overwrites

Long-running agent turns and background leases rotate a generation counter (`turnFence: 7 -> 8`). If Turn `7` checks only `status = 'STREAMING'` or checks ownership only after evaluating transitions:

- Turn `7` can overwrite Turn `8` across a `STREAMING -> STREAMING` self-edge or `ACTIVE -> PAUSED -> ACTIVE` ABA cycle.
- If Turn `8` already moved the row to `ARCHIVED`, Turn `7` evaluates `transition("ARCHIVED", "TURN_COMPLETED")` and pages on-call with a false `NoTransition` warning instead of stopping quietly on lost ownership.

`brainfsm/runner` pairs versioned CAS (`status` + `version`) with `options.isOwned(snapshot)`, checked **before** `machine.transition()` on initial load, before every retry, and after any failed CAS write (even when `maxAttempts: 1`), returning `{ ok: false, reason: "OWNERSHIP_LOST" }` when `isOwned` returns `false` (or rejecting `dispatch` with the original error before any CAS write if `isOwned` throws).

### 3. Multi-Machine Transaction Rollback Leaks

When one SQL transaction advances both a child `publishAttempt` (`DEPLOY_TRIGGERED -> READY`) and its parent `workspace` (`PUBLISHING -> BUILDING`), firing the child's commit logs and webhooks immediately leaks side effects whenever the parent update fails and rolls back the transaction.

`brainfsm/runner` provides `deferEffects: (run) => { afterCommit.push(run); }`, staging both the `"Transition committed"` log and post-commit effects until the outer SQL transaction commits. `deferEffects` runs on every committed transition (even when `effects` is `[]`) and must register synchronously without returning a `Promise` or generator iterator: returning a `Promise` or generator rejects `dispatch` with `InvalidRunnerConfigError` and disarms the thunk. Because each deferred `run` thunk rejects with `EffectsFailedError` if a post-commit effect handler throws (including on repeat `await run()` calls), wrap `await run()` in `try/catch` inside your post-commit flush loop so every staged callback runs.

### 4. Silent Trap States and Shadowed Guards

Hand-rolled status columns and basic FSM tables allow non-terminal states that can never reach completion (zero outgoing edges, self-loop-only `RUNNING -> RUNNING` traps, or closed `A <-> B` cycles) and allow an unguarded branch placed ahead of a guarded retry branch to shadow the retry forever.

`verifyMachine(machine)` in `brainfsm/testing` runs forward BFS from `initial` and reverse BFS from `terminal`, failing CI on unreachable states, non-terminal trap states, shadowed branches, and dead events.

### 5. Uncorrelated or Key-Forging Structured Logs

During incident triage, transition logs without entity IDs (`runId`, `workspaceId`) cannot be traced, while logging raw ORM rows can trigger throwing lazy getters or let row columns overwrite envelope keys such as `organizationId`, `userId`, or `requestId`.

`brainfsm` strips `21` protected tenancy and log-envelope keys (`K3`) plus `Object.prototype` keys (`__proto__`, `constructor`, `toString`, and descriptor accessors) in `safeCorrelate`, and reserves runner `error` and `effect` log fields in `createRunner` and `assertCorrelatedMachines`. `safeCorrelate` keeps up to `32` own data properties (`K4`) on plain or null-prototype objects via `Object.getOwnPropertyDescriptor` without invoking getters or prototype setters, and `assertCorrelatedMachines` verifies static member-access projections across every machine file in CI.

## 60-Second Quickstart

```bash
pnpm add brainfsm
```

### 1. Define one isomorphic machine (`src/machines/research-run.ts`)

Safe to import in `'use client'` React components, Edge routes, and Node workers:

```ts
import { context, defineMachine, payload } from "brainfsm";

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

### 2. Gate UI controls in React or Edge (`0` database imports)

```ts
const canCancel = researchRunMachine.can(run.status, "CANCEL", run);
const allDeclaredEvents = researchRunMachine.validEvents(run.status); // O(1) pre-frozen tuple
const guardPassingEvents = researchRunMachine.validEvents(run.status, run); // evaluates context-only guards against run (keeps payload-carrying events included)
```

### 3. Execute atomic CAS transitions in your backend (`brainfsm/runner`)

```ts
import { createRunner } from "brainfsm/runner";
import { researchRunMachine } from "./machines/research-run.js";

const runRunner = createRunner(researchRunMachine, {
  adapter: myDatabaseAdapter, // see Persistence Adapters below for load(key) + compareAndSet(input)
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

const expectedFence = 1;
const result = await runRunner.dispatch(
  { tenantId: "kernos", id: "run_42" },
  "CLAIMED",
  {
    payload: { workerId: "worker_9" },
    isOwned: (snap) => snap.ctx.turnFence === expectedFence,
  },
);
```

### 4. Enforce graph invariants, correlation safety, and Mermaid charts in CI

```ts
import { toMermaid } from "brainfsm/mermaid";
import { assertCorrelatedMachines, verifyMachine } from "brainfsm/testing";
import { researchRunMachine } from "./machines/research-run.js";

verifyMachine(researchRunMachine);
await assertCorrelatedMachines({ rootDir: "src/machines" });
const diagram = toMermaid(researchRunMachine);
```

- **Mermaid guard labels**: named guard functions (`function canRetrySynthesis(...)`) appear directly on exported Mermaid edges (`SYNTH_FAILED [canRetrySynthesis]`), whereas anonymous inline arrow guards render as `[guard]`.
- **Machine module root**: point `assertCorrelatedMachines({ rootDir, include, exclude })` at your dedicated machine directory (such as `src/machines`, scanning `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and `.cjs` by default; non-glob file paths in `exclude` include the file extension, such as `"lib/i18n.ts"` or `"**/i18n.ts"`) so static reflection and dynamic-import anti-evasion checks audit first-party machine modules, reachable local/workspace helpers, and direct `brainfsm` wrapper exports without flagging unrelated UI components (third-party `node_modules` internals are outside static source-scan scope; pass `exclude` to skip custom dynamic plugins).
- **TypeScript and JSX sources need `typescript`**: the scanner audits the JavaScript that runtimes execute, so it compiles `.ts`, `.tsx`, `.mts`, `.cts`, and `.jsx` files (and `.js` files that contain JSX) with the optional `typescript` peer (`>= 5.4`) resolvable from the working directory, auditing the classic, automatic, and development JSX transforms plus every `jsxFactory`, `jsxFragmentFactory`, and `jsxImportSource` in every `tsconfig.json` or `jsconfig.json` chain in or above the scanned tree and above the file (package `extends` reads every `exports` and `tsconfig` target, and targets that disagree on `paths` or `baseUrl` fail closed). Only an exact `.json` import is treated as data; every other asset import (`.txt`, `.css`, `.md`, and others) is audited as source, because a CommonJS build runs it as JavaScript. A file with JSX and a `@jsx` pragma in any comment, a `.js` file that parses neither as plain JavaScript nor as JSX, a file reached through a name (specifier, alias, `imports`, `exports`, or `main`) or realpath whose extension disagrees with the file on disk, and an unresolved, circular, or over-deep (`> 32`) `extends` chain fail closed. Without it, or when TypeScript reports a syntax error, each TypeScript or `.jsx` file fails closed with a `<typescript>` offence. The core `brainfsm` and `brainfsm/runner` entrypoints keep `0` runtime dependencies.
- **Scanner scope**: the scanner reads the configs that TypeScript reads. It does not read build-tool JSX or loader settings outside them (Vite, webpack, Babel, or esbuild options in code), configs with other names passed by flag (`tsc -p tsconfig.build.json`), configs outside the scanned tree that include files inside it, or third-party `node_modules` packages. Keep correlation-audited machines in a tree whose build uses `tsconfig.json` or `jsconfig.json` for JSX settings.
- **Projection exports**: author projections as top-level exports (`export const correlateX = (ctx: Ctx) => ({ ... })`, `export function correlateX(ctx: Ctx) { return { ... }; }`, or `export const correlateX = function (ctx: Ctx) { return { ... }; }` in ESM/TypeScript, and `const correlateX = ...; export = { correlateX, ... }` in `.cts` under `verbatimModuleSyntax`).

## Architecture and Measured Benchmarks

### Flat `S * E` Dispatch Table

`defineMachine` compiles states (`0 .. S - 1`) and events (`0 .. E - 1`) once at boot into a flat dense array of length `S * E`. Every `(state, event, branchIndex)` cell pre-allocates and deeply freezes its `TransitionSuccess`, `TransitionFailure`, and per-state `validEvents` objects at boot:

```text
State index s in [0..S-1]      Event index e in [0..E-1]
        |                                |
        +------> cell = s * E + e <------+
                        |
                        v
        cells[cell]: Frozen Branch[]
          [0] { guard?: fn, result: Frozen<{ ok: true, from, to, event, effects }> }
          [1] { guard?: undefined, result: Frozen<{ ok: true, ... }> }
```

Unguarded `machine.transition(state, event, ctx)` executes two private `Object.create(null)` index reads, one `unconditionalCells[s * E + e]` array read, and returns the pre-frozen singleton with zero per-call object allocations. See [docs/architecture.md](./docs/architecture.md) for full details.

### Head-to-Head Benchmark (`8`-State `researchRun` Lifecycle)

Measured by [`scripts/bench-report.mjs`](./scripts/bench-report.mjs) (`pnpm bench:report`) on Node.js `22.23.4` (`darwin/arm64`, `--expose-gc`), executing the identical `5`-step `researchRun` lifecycle (`DRAFT -> QUEUED -> DISPATCHING -> RUNNING -> SYNTHESIZING -> COMPLETED`, normalized per transition) and bundling each contender's minimal browser machine entrypoint with `esbuild@0.28.2` + `zlib.gzipSync(..., { level: 9 })`:

| Contender | Version | Latency (`ns/op`) | Throughput (`ops/sec`) | Speedup vs Contender | Tree-Shaken Gzip (`B`) | Entry Closure Gzip (`B`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **`brainfsm` (`transition`, unguarded)** | `0.1.0` | **`13.84`** | **`72,260,862`** | **`1.0x` (baseline)** | **`2,324`** | **`3,065`** |
| `typescript-fsm` (`SyncStateMachine`) | `1.6.0` | `28.74` | `34,794,575` | `2.1x` | `1,232` | `1,207` |
| `@zag-js/core` (`findTransition`) | `1.49.0` | `116.59` | `8,577,325` | `8.4x` | `747` | `16,456` |
| `ts-pattern` (`match([state, event])`) | `5.9.2` | `251.86` | `3,970,462` | `18.2x` | `1,816` | `2,680` |
| `robot3` (`interpret + send`) | `1.4.0` | `499.99` | `2,000,033` | `36.1x` | `1,024` | `1,259` |
| `@xstate/store` (`createStore + send`) | `4.3.0` | `564.48` | `1,771,532` | `40.8x` | `2,994` | `4,373` |
| `xstate` v5 (`createActor` + snapshot) | `5.33.5` | `2,208.19` | `452,860` | `159.6x` | `11,921` | `15,018` |
| `xstate` v5 (stateless `transition`) | `5.33.5` | `5,673.79` | `176,249` | `410.0x` | `12,058` | `15,018` |
| `node:worker_threads` (`MessageChannel` IPC) | `22.23.4` | `12,921.53` | `77,390` | `933.6x` | `0` | `0` |

*Methodology note*: `brainfsm`, `xstate` stateless `transition`, `@zag-js/core` `findTransition`, and `ts-pattern` evaluate pure stateless transitions across the `5`-step lifecycle, while stateful actor/class contenders (`xstate` `createActor`, `robot3` `interpret`, `@xstate/store` `createStore`, `typescript-fsm` `SyncStateMachine`) instantiate one fresh lifecycle instance per `5`-step entity run (`ops/sec` normalized per step, `5`-pass median after a uniform `25,000`-iteration V8 TurboFan warmup on every synchronous contender). `Entry Closure Gzip` bundles every contender's single root ESM entrypoint with `esbuild` (`treeShaking: false`, `minify: true`, `gzipSync` level `9`) so all contenders are measured identically (unbundled `dist/index.mjs` closure is `3,067` B gzipped against the `<= 3,072` B `K1` budget).

Supplementary `brainfsm@0.1.0` hot paths from the same run:

- **`brainfsm` guarded `SYNTH_FAILED` transition**: `46.65` ns/op (`21,437,564` ops/sec).
- **`brainfsm` `validEvents("RUNNING")` lookup**: `8.88` ns/op (`112,602,088` ops/sec, returns pre-frozen tuple).

Reproduce locally at any time:

```bash
pnpm bench:report          # Formatted table with latency, heap delta, and gzipped bundle sizes
pnpm bench:report -- --json # Machine-readable JSON output verified in CI
pnpm bench                 # Vitest v5 bench.compare statistical comparison
```

### Why Single-Thread V8 Beats Rust N-API FFI and `worker_threads`

1. **Pure V8 table lookup costs `13.84` ns.** Crossing a Node N-API boundary with JS object and string marshaling typically costs tens to hundreds of nanoseconds before Rust runs one instruction. Native `.node` binaries also cannot ship inside React `'use client'` or Edge bundles.
2. **Cross-thread IPC costs `12,921.53` ns per step.** Passing `{ state, event, synthAttempts }` over `MessageChannel` (`postMessage` structured clone + event-loop wake-up) across the `5`-step `researchRun` lifecycle is **`933.6x` slower** than evaluating the transition inline on the calling V8 thread.
3. **Database I/O (`0.5 to 5` ms) dominates entity lifecycles.** Atomic SQL Compare-And-Set (`WHERE status = $1 AND version = $2`) enforces concurrency correctness across pods and threads. Gzipped bundle sizes above are deterministic; latency medians come from one Apple Silicon Node host and vary across hardware.

## Persistence Adapters

`brainfsm` ships zero SQL or ORM code. Your app implements `BrainFsmAdapter` (`load` and `compareAndSet`, typically `25 to 40` lines once per entity) using your existing driver. Add a `version INTEGER NOT NULL DEFAULT 0` column on mutable entity tables (backfill `UPDATE ... SET version = 0 WHERE version IS NULL` before adding `NOT NULL` on existing tables). Every recipe below is extracted and compiled under `tsc --strict` in CI. See [docs/adapters.md](./docs/adapters.md) for deeper transaction patterns.

### 1. Prisma (`$transaction` + Atomic `UPDATE ... RETURNING` CAS + `deferEffects`)

```ts snippet="adapter-prisma"
import { context, defineMachine } from "brainfsm";
import { type AdapterFor, createRunner } from "brainfsm/runner";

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

### 2. Supabase (`plpgsql` Atomic CAS RPC)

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
import { context, defineMachine } from "brainfsm";
import type { AdapterFor } from "brainfsm/runner";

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

### 3. Drizzle ORM (`update().where().returning()`)

```ts snippet="adapter-drizzle"
import { context, defineMachine } from "brainfsm";
import type { AdapterFor } from "brainfsm/runner";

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

### 4. `node-postgres` (`pg` `UPDATE ... RETURNING` + Next.js `after()`)

```ts snippet="adapter-pg"
import { context, defineMachine } from "brainfsm";
import { type AdapterFor, createRunner } from "brainfsm/runner";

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

### 5. `node:sqlite` (`DatabaseSync` Prepared CAS Statement)

```ts snippet="adapter-sqlite"
import { context, defineMachine } from "brainfsm";
import type { AdapterFor } from "brainfsm/runner";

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

### 6. Durable Workflow Engines (`Inngest` / `Temporal` Step Integration)

Durable workflow engines (`Inngest`, `Temporal`, `Trigger.dev`, `DBOS`) own multi-hour retries, sleeps, and crash replay, while `brainfsm` owns your database entity's valid status graph and atomic CAS writes inside each workflow step:

```ts snippet="adapter-workflow"
import { context, defineMachine } from "brainfsm";
import { type AdapterFor, createRunner } from "brainfsm/runner";

type StepState = "QUEUED" | "RUNNING" | "COMPLETED";
type WorkflowEffect = "EMIT_STARTED" | "EMIT_COMPLETED";

interface WorkflowRunReceipt {
  stepId: string;
  version: number;
  effects: readonly WorkflowEffect[];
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
  // and persists `lastReceipt = { stepId: "cas-queued-to-running", version: nextVersion, effects: params.effects }`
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
    return {
      stepId,
      version: transitioned.row.version,
      effects: transitioned.effects,
    };
  });

  for (const effect of receipt.effects) {
    await step.run(`effect-${effect}-${receipt.version}`, async () => {
      // Key downstream calls by (key.id, effect, version) for idempotency.
      return `${key.id}:${effect}:${receipt.version}`;
    });
  }
}
```

**Unknown-commit network timeouts**: if `compareAndSet` throws a transport error (`ETIMEDOUT`), `brainfsm/runner` surfaces the exception without retrying blindly because the SQL write may have already committed. Key outbound side effects by `(entityId, toState, version)` so retries remain idempotent.

## Ecosystem Comparison Matrix

Full side-by-side `researchRun` implementations, compile-time safety comparisons, CAS race timelines, and glue-code counts live in [docs/comparison.md](./docs/comparison.md).

| Dimension | `brainfsm` (`0.1.0`) | `xstate` v5 (`5.33.5`) & `@xstate/fsm` | `robot3` (`1.4.0`) | `@zag-js/core` (`1.49.0`) | `@xstate/store` (`4.3.0`) & Client Stores | `typescript-fsm` (`1.6.0`), `typestate`, `javascript-state-machine` | `ts-pattern` (`5.9.2`) & `switch` + SQL | `Temporal`, `Inngest`, `Trigger.dev`, `DBOS` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **1. Primary model** | Stateless `O(1)` table + CAS runner | Actor statecharts (SCXML) | Functional UI FSM | Headless DOM widget FSM | Reactive client state store | Mutable OOP class instance | Pattern matching + manual SQL | Durable workflow replay engine |
| **2. Latency (`ns/op`)** | **`13.84`** | `2,208.19` to `5,673.79` | `499.99` | `116.59` | `564.48` | `28.74` | `251.86` | `1,000,000+` (network step) |
| **3. Tree-shaken gzip** | **`2,324` B** | `11,921` to `12,058` B (`@xstate/fsm` deprecated) | `1,024` B | `747` B | `2,994` B | `1,232` B | `1,816` B | Server SDK + worker infra |
| **4. Runtime dependencies** | **`0`** | `0` | `0` | `2` (`@zag-js/*`) | `0` (optional `xstate` peer) | `0` | `0` | SDK + broker/server |
| **5. Browser + Edge + Node** | **Yes (`"types": []`)** | Yes | Yes | DOM-oriented | Yes | Yes (`javascript-state-machine` unmaintained) | Yes | Backend workers only |
| **6. Strict `NoInfer` types** | **Yes (typos fail compile)** | Partial (`setup()` verbose) | Weak string generics | Widget-schema oriented | Store event types only | Manual generic params required | Manual union annotations | Workflow step I/O only |
| **7. Ordered branch guards** | **Yes (`TransitionBranch[]`)** | Yes | Yes (`guard()`) | Guard map strings | Manual `if` in reducers | No built-in multi-branch fallback | Manual `.when()` chains | Manual `if` in code |
| **8. Shared multi-state edges** | **Yes (`shared: [{ from, on }]`)** | Parent compound state | Duplicated per state | Root `on` only | Manual `if` in reducer | Duplicated `t()` rows | Multi-tuple `.with(...)` | Manual code |
| **9. Optimistic CAS runner** | **Built-in (`brainfsm/runner`)** | None | None | None | None | None | Hand-rolled per table | Step retries, no row CAS |
| **10. Pre/post fence (`isOwned`)** | **Built-in (`OWNERSHIP_LOST`)** | None | None | None | None | None | Hand-rolled | Cancel-on-event rules |
| **11. Post-CAS `deferEffects`** | **Built-in (logs + effects)** | Actions fire pre-persistence | `reduce` runs inline | Actions target DOM | Emits synchronously | Callbacks fire inline | Hand-rolled | Durable `step.run` |
| **12. Static trap verifier** | **Built-in (`verifyMachine`)** | External tooling only | None | None | None | None | None (`exhaustive` checks inputs, not graph traps) | None |
| **13. Log-correlation guard** | **Built-in (`K3` + AST/lexer CI)** | None | None | None | None | None | None | Trace IDs per workflow |
| **14. Deterministic Mermaid** | **Built-in (`toMermaid`)** | Stately Inspector | Third-party | None | None | None | None | Workflow UI DAG only |

## When Not to Use brainfsm

`brainfsm` is built for flat, high-throughput entity and UI state graphs (`3` to `30` states) with strict TypeScript inference, database CAS concurrency, and CI verification. Pick a specialized tool instead in these six cases:

1. **Hierarchical nested states, parallel orthogonal regions, or SCXML history states**: use **`xstate` v5**. `brainfsm` intentionally models flat state sets (`S * E` table) so every entity state maps `1:1` to a single database column value.
2. **Accessible DOM widget state machines (comboboxes, dialogs, sliders, focus traps, pointer tracking)**: use **`@zag-js/core`**, **Ark UI**, or **Radix UI**. They ship WAI-ARIA attributes and browser event listeners out of the box.
3. **Multi-hour sleeps, cron schedules, human-in-the-loop waits, and crash-resumed workflow orchestration**: use **`Inngest`**, **`Temporal`**, **`Trigger.dev`**, or **`DBOS`**, and call `brainfsm` inside `step.run(...)` to validate and CAS-commit entity status changes.
4. **General reactive client stores (`sidebarOpen`, filter drafts, optimistic form slices)**: use **`@xstate/store`** or **`zustand`**. They optimize React selector subscriptions rather than finite graph verification or database CAS.
5. **One-off pure union data mapping with no persisted lifecycle and no graph invariants**: use **`ts-pattern`** or a TypeScript `switch` with `satisfies never`.
6. **Guaranteed cross-process side-effect delivery across process crashes (`SIGKILL` after SQL commit)**: pair `brainfsm`'s `compareAndSet` (`input.effects`) with a transactional SQL outbox table drained by **`Inngest`**, **`Temporal`**, or a queue worker rather than relying solely on in-process post-commit callbacks.

## API Summary

| Subpath | Runtime Exports & Key Types |
| --- | --- |
| `brainfsm` | `defineMachine`, `context`, `payload`, `PROTECTED_KEYS`, `MAX_CORRELATION_KEYS`, `safeCorrelate`, `BrainFsmError`, `InvalidMachineDefinitionError`, `InvalidRunnerConfigError`, `NoTransitionError`, `GuardBlockedError`, `RunnerAttemptError`, `EntityNotFoundError`, `TransitionConflictError`, `OwnershipLostError`, `EffectsFailedError`, `MachineVerificationError`, `MachineCorrelationError`; types `Machine`, `MachineBase`, `AnyMachine`, `MachineConfig`, `CorrelationObject`, `SharedTransitionBlock`, `TransitionBranch`, `GuardInput`, `ContextMarker`, `PayloadMarker`, `EventsRecord`, `EventPayload`, `EventPayloadTag`, `IntersectEventPayloads`, `PayloadArgs`, `MachineState`, `MachineEvent`, `MachineCtx`, `MachineEffect`, `MachineTerminal`, `MachineEventsMap`, `TransitionResult`, `TransitionSuccess`, `TransitionFailure`, `TransitionFailureReason`, `CorrelationPrimitive`, `ProtectedCorrelationKey`, `BrainFsmErrorCode`, `EffectFailure`, `GraphViolation`, `CorrelationOffenceRecord` |
| `brainfsm/runner` | `createRunner`, `MAX_RUNNER_ATTEMPTS`, `BrainFsmError`, `RunnerAttemptError`, `EntityNotFoundError`, `TransitionConflictError`, `OwnershipLostError`, `EffectsFailedError`, `InvalidRunnerConfigError`, `NoTransitionError`, `GuardBlockedError`; types `AdapterFor`, `EffectsFor`, `BrainFsmAdapter`, `LoadedSnapshot`, `CasWriteResult`, `Runner`, `RunnerConfig`, `DispatchOptions`, `DispatchOptionArgs`, `NonPromiseDeferReturn`, `DispatchResult`, `DispatchSuccess`, `DispatchFailure`, `DispatchFailureReason`, `EffectHandler`, `EffectFailure`, `FsmLogger`, `BrainFsmErrorCode` |
| `brainfsm/testing` | `analyzeMachine`, `verifyMachine`, `lexTypeScriptNonCode`, `scanCorrelatedMachines`, `scanCorrelatedMachinesInSource`, `assertCorrelatedMachines`, `BrainFsmError`, `MachineVerificationError`, `MachineCorrelationError`; types `MachineAnalysis`, `VerifyMachineOptions`, `GraphViolation`, `CorrelatedMachinesOptions`, `CorrelatedMachinesSummary`, `CorrelatedMachinesScanReport`, `CorrelationOffenceRecord`, `LexResult`, `LexedSpan`, `BrainFsmErrorCode` |
| `brainfsm/mermaid` | `inspectGraph`, `toMermaid`; types `GraphSnapshot`, `GraphEdge`, `MermaidOptions`, `MermaidDirection` |

Every `BrainFsmError` subclass exposes a stable `err.code` (`BrainFsmErrorCode`) string discriminant alongside `instanceof`. Across mixed ESM/CJS or bundled module graphs where separate copies of a package can exist, check `typeof err === "object" && err !== null && "code" in err` (for example `err.code === "TRANSITION_CONFLICT"` or `err.code === "EFFECTS_FAILED"`).

`machine.validEvents(state, ctx)` evaluates context-only guards and keeps payload-carrying events (`payload<T>()`) included because their payload is not yet known; call `machine.can(state, event, ctx, eventPayload)` once the caller supplies the payload, or `machine.assert(state, event, ctx, eventPayload)` to validate synchronously and throw `NoTransitionError` / `GuardBlockedError` without returning a result object. Use `AdapterFor<typeof machine, Key, Token, Row>` and `EffectsFor<typeof machine, Key, Row>` to type adapters and effect handler maps directly from a machine definition (`EffectHandler` receives `payload: undefined` for `null`-declared events), and `CorrelationObject` when annotating `correlate` return types explicitly. Subpath exports ship both `.d.mts` (ESM) and `.d.cts` (CJS) declarations for `moduleResolution: "bundler" | "nodenext" | "node16"`. In `verifyMachine(machine, { allowUnreachable })`, `allowUnreachable` exempts historical database states that are unreachable from `initial` while still flagging any reachable dead-end trap state.

## License

[MIT](./LICENSE)
