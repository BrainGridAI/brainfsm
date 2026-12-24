# In-Depth Ecosystem Comparison

This document compares the same `8`-state `researchRun` lifecycle and concurrent webhook persistence flow across `brainfsm` and seven TypeScript state-management and workflow families.

See [README.md](../README.md) for the quickstart and [docs/adapters.md](./adapters.md) for database adapter contracts.

## Contents

1. [The Reference Domain Problem](#the-reference-domain-problem)
2. [Side-by-Side Implementations](#side-by-side-implementations)
3. [Concurrent Webhook Race Timeline](#concurrent-webhook-race-timeline)
4. [Compile-Time Type Safety Audit](#compile-time-type-safety-audit)
5. [Glue-Code Line Count Summary](#glue-code-line-count-summary)
6. [Benchmark Methodology and Reproduction](#benchmark-methodology-and-reproduction)
7. [Ecosystem Comparison Matrix](#ecosystem-comparison-matrix)

## The Reference Domain Problem

Every implementation below models the same multi-tenant `researchRun` lifecycle:

- **States (`8`)**: `DRAFT`, `QUEUED`, `DISPATCHING`, `RUNNING`, `SYNTHESIZING`, `COMPLETED` (terminal), `FAILED` (terminal), `CANCELLED` (terminal).
- **Guarded branch**: on `SYNTH_FAILED` in `SYNTHESIZING`, stay in `SYNTHESIZING` with effect `RETRY_SYNTHESIS` while `synthAttempts < 3`; otherwise transition to `FAILED` with effect `RECORD_FAILURE`.
- **Shared cancel edge**: `CANCEL` from any of the `5` non-terminal states transitions to `CANCELLED` with effect `ABORT_PROVIDERS`.
- **Concurrent persistence requirement**: two workers receive `"CLAIMED"` simultaneously for `run_42` in tenant `kernos` while holding `turnFence`. Exactly one worker may commit `QUEUED -> DISPATCHING`, emit `"Transition committed"`, and trigger `START_PROVIDERS`. If `turnFence` was rotated by a newer turn, the stale worker must stop with `OWNERSHIP_LOST` and `0` false `NoTransition` alerts.

## Side-by-Side Implementations

### 1. `brainfsm` (`0.3.0`)

```ts
import { context, defineMachine, payload } from "@braingrid/brainfsm";
import { createRunner } from "@braingrid/brainfsm/runner";

interface RunRow {
  id: string;
  tenantId: string;
  status:
    | "DRAFT"
    | "QUEUED"
    | "DISPATCHING"
    | "RUNNING"
    | "SYNTHESIZING"
    | "COMPLETED"
    | "FAILED"
    | "CANCELLED";
  version: number;
  turnFence: number;
  synthAttempts: number;
}

export const correlateRun = (row: RunRow) => ({ runId: row.id, turnFence: row.turnFence });
const canRetry = ({ ctx }: { ctx: RunRow }) => ctx.synthAttempts < 3;

export const researchRunMachine = defineMachine({
  name: "researchRun",
  context: context<RunRow>(),
  correlate: correlateRun,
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
        { to: "SYNTHESIZING", guard: canRetry, effects: ["RETRY_SYNTHESIS"] },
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

// Concurrent webhook handler: CAS, fence check, post-commit effects, and safe logs built in.
export async function claimWithBrainFsm(
  runner: ReturnType<
    typeof createRunner<typeof researchRunMachine, { tenantId: string; id: string }, number, RunRow>
  >,
  fence: number,
) {
  return runner.dispatch(
    { tenantId: "kernos", id: "run_42" },
    "CLAIMED",
    { payload: { workerId: "w1" }, isOwned: (s) => s.ctx.turnFence === fence },
  );
}
```

### 2. `xstate` v5 (`5.33.5`)

`xstate` excels at hierarchical SCXML statecharts and browser actor trees. For database-backed entities, you must avoid `createActor` actions (which fire before your SQL write) and instead pair `setup()` + stateless `transition()` (`5,673.79` ns/op, `12,058` B gzipped) with a custom CAS loop, custom fence checks, and manual action filtering:

```ts
import { createMachine, transition } from "xstate";

export const xstateResearchMachine = createMachine({
  id: "researchRun",
  initial: "DRAFT",
  states: {
    DRAFT: { on: { ENQUEUE: "QUEUED", CANCEL: "CANCELLED" } },
    QUEUED: {
      on: {
        CLAIMED: { target: "DISPATCHING", actions: [{ type: "START_PROVIDERS" }] },
        CANCEL: "CANCELLED",
      },
    },
    DISPATCHING: { on: { PROVIDERS_STARTED: "RUNNING", CANCEL: "CANCELLED" } },
    RUNNING: { on: { ALL_PROVIDERS_DONE: "SYNTHESIZING", CANCEL: "CANCELLED" } },
    SYNTHESIZING: {
      on: {
        SYNTH_OK: "COMPLETED",
        SYNTH_FAILED: [
          { target: "SYNTHESIZING", guard: ({ context }) => context.synthAttempts < 3 },
          { target: "FAILED" },
        ],
        CANCEL: "CANCELLED",
      },
    },
    COMPLETED: { type: "final" },
    FAILED: { type: "final" },
    CANCELLED: { type: "final" },
  },
});

// Caller still has to write ~70 lines of custom SQL CAS loop, NoTransition detection
// (because XState returns the unchanged state value on invalid events!), fence checks,
// and executableActions extraction after commit.
export function evaluateXStateStep(row: { status: string; synthAttempts: number }) {
  const snap = xstateResearchMachine.resolveState({ value: row.status, context: row });
  const [nextSnap, actions] = transition(xstateResearchMachine, snap, { type: "CLAIMED" });
  const changed = nextSnap.value !== row.status; // Fails to detect self-transitions!
  return { changed, nextState: String(nextSnap.value), actions };
}
```

`changed = nextSnap.value !== row.status` fails on self-transitions (`SYNTHESIZING -> SYNTHESIZING`), where `nextSnap.value === row.status`. Read XState action descriptors or transition definitions directly to distinguish an applied self-edge from an ignored invalid event. `@xstate/fsm` is deprecated.

### 3. `robot3` (`1.4.0`)

`robot3` (`1,024` B gzipped, `499.99` ns/op) composes `state`, `transition`, `guard`, and `reduce` functions cleanly for small UI components. It lacks shared multi-state edges and `NoInfer` state narrowing, and it mutates state through a fresh interpreted service per call:

```ts
import { createMachine, guard, interpret, state, transition } from "robot3";

export const robotResearchStates = {
  DRAFT: state(transition("ENQUEUE", "QUEUED"), transition("CANCEL", "CANCELLED")),
  QUEUED: state(transition("CLAIMED", "DISPATCHING"), transition("CANCEL", "CANCELLED")),
  DISPATCHING: state(transition("PROVIDERS_STARTED", "RUNNING"), transition("CANCEL", "CANCELLED")),
  RUNNING: state(transition("ALL_PROVIDERS_DONE", "SYNTHESIZING"), transition("CANCEL", "CANCELLED")),
  SYNTHESIZING: state(
    transition("SYNTH_OK", "COMPLETED"),
    transition("SYNTH_FAILED", "SYNTHESIZING", guard((ctx: { synthAttempts: number }) => ctx.synthAttempts < 3)),
    transition("SYNTH_FAILED", "FAILED"),
    transition("CANCEL", "CANCELLED"),
  ),
  COMPLETED: state(),
  FAILED: state(),
  CANCELLED: state(),
};

// Robot3 freezes machine.current to the initial state, so every backend request must
// construct a fresh machine at row.status, boot an interpreted service, send the event,
// detect silent no-ops manually, and write all CAS + fence + effect logic by hand.
export function evaluateRobotStep(
  currentStatus: keyof typeof robotResearchStates,
  event:
    | "ENQUEUE"
    | "CLAIMED"
    | "PROVIDERS_STARTED"
    | "ALL_PROVIDERS_DONE"
    | "SYNTH_OK"
    | "SYNTH_FAILED"
    | "CANCEL",
  synthAttempts: number,
) {
  const machine = createMachine(currentStatus, robotResearchStates, (ctx: { synthAttempts: number }) => ctx);
  const svc = interpret(machine, () => {}, { synthAttempts });
  svc.send(event);
  return svc.machine.current;
}
```

### 4. `@zag-js/core` (`1.49.0`)

`@zag-js/core` (`747` B gzipped for `findTransition`, `116.59` ns/op) powers Zag and Ark UI headless DOM components. Its type system models DOM refs, `watch`, `effects`, and browser state schemas rather than pure domain payloads or backend CAS runners, and `findTransition(...).transitions` returns a union `Transition | Transition[]` without evaluating guard predicates for you:

```ts
import { createMachine, findTransition } from "@zag-js/core";

interface ZagResearchCtx {
  readonly synthAttempts: number;
}

const canRetrySynth = (ctx: ZagResearchCtx): boolean => ctx.synthAttempts < 3;

export const zagResearchMachine = createMachine({
  initialState: () => "DRAFT",
  states: {
    DRAFT: { on: { ENQUEUE: { target: "QUEUED" }, CANCEL: { target: "CANCELLED" } } },
    QUEUED: { on: { CLAIMED: { target: "DISPATCHING" }, CANCEL: { target: "CANCELLED" } } },
    DISPATCHING: { on: { PROVIDERS_STARTED: { target: "RUNNING" }, CANCEL: { target: "CANCELLED" } } },
    RUNNING: { on: { ALL_PROVIDERS_DONE: { target: "SYNTHESIZING" }, CANCEL: { target: "CANCELLED" } } },
    SYNTHESIZING: {
      on: {
        SYNTH_OK: { target: "COMPLETED" },
        SYNTH_FAILED: [{ target: "SYNTHESIZING", guard: "canRetrySynth" }, { target: "FAILED" }],
        CANCEL: { target: "CANCELLED" },
      },
    },
    COMPLETED: {},
    FAILED: {},
    CANCELLED: {},
  },
});

export function evaluateZagStep(
  status: string,
  event: string,
  ctx: ZagResearchCtx,
): string | undefined {
  const res = findTransition(zagResearchMachine, status, event);
  if (!res?.transitions) return undefined;
  const branches = Array.isArray(res.transitions) ? res.transitions : [res.transitions];
  for (const branch of branches) {
    if (!branch.guard || (branch.guard === "canRetrySynth" && canRetrySynth(ctx))) {
      return branch.target;
    }
  }
  return undefined;
}
```

### 5. `typescript-fsm` (`1.6.0`)

`typescript-fsm` (`1,232` B gzipped, `28.74` ns/op) wraps a flat `ITransition[]` array that it scans with `Array.prototype.find`. Two limitations apply:

1. Calling `t("DRAFT", "ENQUEUE", "QUEUED")` infers `ITransition<string, string, unknown>`, which fails TypeScript assignment to `SyncStateMachine` unless every edge manually passes `<State, Event, SyncCallback>`.
2. Inline transition callbacks run *during* `syncDispatch` (before your database CAS write), cannot express ordered guarded fallbacks cleanly without throwing inside callbacks, and require allocating a mutable `new SyncStateMachine(row.status, ...)` per request.

```ts
import { type SyncCallback, SyncStateMachine, t } from "typescript-fsm";

const edges = [
  t<string, string, SyncCallback>("DRAFT", "ENQUEUE", "QUEUED"),
  t<string, string, SyncCallback>("QUEUED", "CLAIMED", "DISPATCHING"),
  t<string, string, SyncCallback>("DISPATCHING", "PROVIDERS_STARTED", "RUNNING"),
  t<string, string, SyncCallback>("RUNNING", "ALL_PROVIDERS_DONE", "SYNTHESIZING"),
  t<string, string, SyncCallback>("SYNTHESIZING", "SYNTH_OK", "COMPLETED"),
];

export function evaluateTypescriptFsmStep(status: string): string {
  const fsm = new SyncStateMachine(status, edges, { error() {} });
  fsm.syncDispatch("CLAIMED");
  return fsm.getState();
}
```

### 6. `ts-pattern` (`5.9.2`) + Hand-Rolled SQL `UPDATE`

`ts-pattern` (`1,816` B gzipped, `251.86` ns/op) matches `[State, Event]` tuples cleanly, and `.exhaustive()` checks that every input case is handled (usually via `.otherwise(...)`). Because the graph lives inside opaque closures rather than a declarative edge table:

- Computing `validEvents(state)` for React buttons requires duplicating every transition rule.
- Mermaid diagram export (`toMermaid`) and static trap-state verification (`verifyMachine`) have no edge table to inspect.
- Every service duplicates `70+` lines of CAS retry, fence checking, `deferEffects`, and `K3` log sanitization.

```ts
import { match } from "ts-pattern";

export function evaluateTsPattern(status: string, event: string, synthAttempts: number) {
  return match([status, event] as [string, string])
    .with(["DRAFT", "ENQUEUE"], () => ({ ok: true as const, to: "QUEUED", effects: ["ENQUEUE_JOB"] }))
    .with(["QUEUED", "CLAIMED"], () => ({ ok: true as const, to: "DISPATCHING", effects: ["START_PROVIDERS"] }))
    .with(["DISPATCHING", "PROVIDERS_STARTED"], () => ({ ok: true as const, to: "RUNNING", effects: [] }))
    .with(["RUNNING", "ALL_PROVIDERS_DONE"], () => ({ ok: true as const, to: "SYNTHESIZING", effects: ["START_SYNTHESIS"] }))
    .with(["SYNTHESIZING", "SYNTH_OK"], () => ({ ok: true as const, to: "COMPLETED", effects: ["PUBLISH_REPORT"] }))
    .with(["SYNTHESIZING", "SYNTH_FAILED"], () =>
      synthAttempts < 3
        ? { ok: true as const, to: "SYNTHESIZING", effects: ["RETRY_SYNTHESIS"] }
        : { ok: true as const, to: "FAILED", effects: ["RECORD_FAILURE"] },
    )
    .with(
      ["DRAFT", "CANCEL"],
      ["QUEUED", "CANCEL"],
      ["DISPATCHING", "CANCEL"],
      ["RUNNING", "CANCEL"],
      ["SYNTHESIZING", "CANCEL"],
      () => ({ ok: true as const, to: "CANCELLED", effects: ["ABORT_PROVIDERS"] }),
    )
    .otherwise(() => ({ ok: false as const, reason: "NO_TRANSITION" }));
}
```

### 7. Durable Workflow Engines (`Inngest` + `brainfsm`)

`Inngest`, `Temporal`, `Trigger.dev`, and `DBOS` pair with `brainfsm` at different layers:

- A workflow engine tracks *execution steps* (`step.run`, `step.sleep("2h")`), while `brainfsm` validates the allowed status transitions of your Postgres row when a user clicks **Cancel** in the UI at the exact millisecond a worker finishes synthesis.
- Without `brainfsm` + SQL CAS inside `step.run`, a workflow step executing `UPDATE research_runs SET status = 'COMPLETED' WHERE id = $1` silently overwrites `status = 'CANCELLED'` written by the user's API route `5` ms earlier.

```ts
// Recommended architecture: Inngest owns durable step orchestration;
// brainfsm owns valid state transitions, UI button gating, and atomic SQL CAS.
export async function runResearchWorkflow(
  step: { run<T>(id: string, fn: () => Promise<T>): Promise<T> },
  claimStep: () => Promise<{
    token: string;
    intents: readonly { readonly type: string; readonly id: string }[];
  }>,
  startProviders: (idempotencyKey: string) => Promise<void>,
) {
  // The claim step returns the token its write replaced and the committed intents.
  const committed = await step.run("cas-claim-run", claimStep);
  for (const intent of committed.intents) {
    if (intent.type !== "START_PROVIDERS") continue;
    // One key per commit and intent: the machine, the tenant, the entity, the replaced token and
    // the intent id.
    const key = JSON.stringify(["researchRun", "kernos", "run_42", committed.token, intent.id]);
    await step.run(`start-providers-${intent.id}-${committed.token}`, () => startProviders(key));
  }
}
```

## Concurrent Webhook Race Timeline

Suppose `run_42` is in `QUEUED` (`version = 1`) and two webhook deliveries (`Worker A` and `Worker B`) arrive within `1` ms:

| Millisecond | Naive In-Memory FSM + `UPDATE` | `@braingrid/brainfsm/runner` (`createRunner`) |
| --- | --- | --- |
| `t = 0 ms` | `A` and `B` both `SELECT` `QUEUED (v1)`. | `A` and `B` both `load()` `QUEUED (v1)` and verify `isOwned`. |
| `t = 1 ms` | `A` and `B` both run `actor.send("CLAIMED")`; **both log `"Transitioned"` and both call `startProviders()`** (`2x` duplicate billing). | `A` and `B` both evaluate pure `machine.transition()` in `13.84` ns (the `0.1.1` run, `0` logs, `0` effects). |
| `t = 3 ms` | `A` runs `UPDATE ... WHERE version = 1` (`1` row). `B` runs `UPDATE ... WHERE version = 1` (`0` rows, too late to undo `B`'s side effects). | `A`'s `compareAndSet` returns `{ applied: true }`; `B`'s returns `{ applied: false }`. |
| `t = 4 ms` | Log aggregator shows two transitions; downstream provider runs twice. | **Only `A`** logs `"Transition committed"` and runs `START_PROVIDERS` (`1x` total). `B` returns `{ ok: false, reason: "CONFLICT" }` at default `maxAttempts: 1` (or reloads `DISPATCHING` and returns `{ ok: false, reason: "NO_TRANSITION" }` when `maxAttempts >= 2`). |

## Compile-Time Type Safety Audit

| Mistake Introduced in Code | `brainfsm` | `xstate` v5 | `robot3` | `typescript-fsm` | `ts-pattern` |
| --- | --- | --- | --- | --- | --- |
| Typo in target state (`to: "COMPELTED"`) | **Compile error (`NoInfer<State>`)** | Compile error in `setup()`, runtime error in untyped `createMachine` | **Compiles silently** (widens string) | Compiles if `<string>` used | **Compiles silently** (widens return string) |
| Missing required event payload (`transition(s, "CLAIMED", ctx)`) | **Compile error** | Allowed unless `setup({ types })` declared | No typed event payloads | Untyped `...args: any[]` | Manual tuple typing |
| Passing payload on payload-free event (`transition(s, "CANCEL", ctx, { x: 1 })`) | **Compile error** | Extra props ignored | Ignored | Ignored | Manual |
| Unhandled declarative effect in `createRunner` | **Compile error (`Record<Effect, Handler>`)** | Unimplemented action string ignored at runtime unless `setup()` bound | N/A | N/A | Manual `switch` over string array |
| Unreachable state or dead-end trap state | **Caught in CI (`verifyMachine`)** | Not checked | Not checked | Not checked | Not checked |
| Missing or leaky `organizationId` in logs | **Caught in CI (`assertCorrelatedMachines`)** | Not checked | Not checked | Not checked | Not checked |

## Glue-Code Line Count Summary

Lines of application code required to ship `researchRun` with UI `can`/`validEvents` helpers, versioned SQL CAS retries, `turnFence` ownership checks, multi-machine transaction `deferEffects`, trap-state CI verification, and Mermaid diagram export:

| Capability | With `brainfsm` | With `xstate` v5 + Custom Glue | With `ts-pattern` + Custom Glue |
| --- | ---: | ---: | ---: |
| Machine + `can`/`validEvents` | `48` LOC | `55` LOC | `68` LOC (must duplicate `validEvents` map) |
| Database adapter (`load` + `compareAndSet`) | `32` LOC | `32` LOC | `32` LOC |
| CAS retry + `isOwned` fence + `deferEffects` + post-commit effects | **`0` LOC (in `@braingrid/brainfsm/runner`)** | `~115` LOC per project | `~115` LOC per project |
| Trap-state, shadowed-guard, & correlation CI checks | **`2` LOC (`verifyMachine` + `assertCorrelatedMachines`)** | `~220` LOC custom scripts | Not possible on opaque closures |
| Live Mermaid `stateDiagram-v2` export | **`1` LOC (`toMermaid`)** | External tooling | Manual diagram maintenance |
| **Total application code** | **`83` LOC** | **`~422` LOC** | **`~215` LOC (without graph CI or Mermaid)** |

## Benchmark Methodology and Reproduction

All numbers in [README.md](../README.md#architecture-and-measured-benchmarks) come from [`scripts/bench-report.mjs`](../scripts/bench-report.mjs):

1. **Identical domain graph**: every contender models the `8`-state `researchRun` graph and executes the full `5`-transition lifecycle (`DRAFT -> QUEUED -> DISPATCHING -> RUNNING -> SYNTHESIZING -> COMPLETED`), dividing total `process.hrtime.bigint()` elapsed nanoseconds by `iterations * 5` so stateful libraries (`xstate` `createActor`, `robot3`, `@xstate/store`, `typescript-fsm`) amortize instance creation fairly across a complete lifecycle.
2. **Dead-code elimination guard**: every benchmark iteration checks `finalState === "COMPLETED"` and increments a live counter verified after the loop so V8 TurboFan cannot hoist or elide pure calls.
3. **Forced GC heap measurement**: `node --expose-gc` triggers `globalThis.gc()` twice before and twice after each contender's timed loop to measure net retained V8 heap bytes.
4. **Real bundler measurement**: `esbuild@0.28.2` (`bundle: true, minify: true, format: "esm", platform: "browser", target: "es2022"`) bundles a minimal consumer entrypoint for each package and pipes the output through `zlib.gzipSync(..., { level: 9 })`.

Run the suite yourself:

```bash
pnpm build
pnpm bench:report
pnpm bench:report -- --json
pnpm bench
```

## Ecosystem Comparison Matrix

| Dimension | `brainfsm` (`0.3.0`) | `xstate` v5 (`5.33.5`) & `@xstate/fsm` | `robot3` (`1.4.0`) | `@zag-js/core` (`1.49.0`) | `@xstate/store` (`4.3.0`) & Client Stores | `typescript-fsm` (`1.6.0`), `typestate`, `javascript-state-machine` | `ts-pattern` (`5.9.2`) & `switch` + SQL | `Temporal`, `Inngest`, `Trigger.dev`, `DBOS` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **1. Primary model** | Stateless `O(1)` table + CAS runner | Actor statecharts (SCXML) | Functional UI FSM | Headless DOM widget FSM | Reactive client state store | Mutable OOP class instance | Pattern matching + manual SQL | Durable workflow replay engine |
| **2. Latency (`ns/op`)** | **`13.84`** (`0.1.1` run) | `2,208.19` to `5,673.79` | `499.99` | `116.59` | `564.48` | `28.74` | `251.86` | Not measured (one network step per transition) |
| **3. Tree-shaken gzip** | **`3,552` B** (measured on the current source) | `11,921` to `12,058` B (`@xstate/fsm` deprecated) | `1,024` B | `747` B | `2,994` B | `1,232` B | `1,816` B | Server SDK + worker infra |
| **4. Runtime dependencies** | **`0`** | `0` | `0` | `2` (`@zag-js/*`) | `0` (optional `xstate` peer) | `0` | `0` | SDK + broker/server |
| **5. Browser + Edge + Node** | **Yes (`"types": []`)** | Yes | Yes | DOM-oriented | Yes | Yes (`javascript-state-machine` unmaintained) | Yes | Backend workers only |
| **6. Strict `NoInfer` types** | **Yes (typos fail compile)** | Partial (`setup()` verbose) | Weak string generics | Widget-schema oriented | Store event types only | Manual generic params required | Manual union annotations | Workflow step I/O only |
| **7. Ordered branch guards** | **Yes (`TransitionBranch[]`)** | Yes | Yes (`guard()`) | Guard map strings | Manual `if` in reducers | No built-in multi-branch fallback | Manual `.when()` chains | Manual `if` in code |
| **8. Shared multi-state edges** | **Yes (`shared: [{ from, on }]`)** | Parent compound state | Duplicated per state | Root `on` only | Manual `if` in reducer | Duplicated `t()` rows | Multi-tuple `.with(...)` | Manual code |
| **9. Optimistic CAS runner** | **Built-in (`@braingrid/brainfsm/runner`)** | None | None | None | None | None | Hand-rolled per table | Step retries, no row CAS |
| **10. Pre/post fence (`isOwned`)** | **Built-in (`OWNERSHIP_LOST`)** | None | None | None | None | None | Hand-rolled | Cancel-on-event rules |
| **11. Post-CAS `deferEffects`** | **Built-in (logs + effects)** | Actions fire pre-persistence | `reduce` runs inline | Actions target DOM | Emits synchronously | Callbacks fire inline | Hand-rolled | Durable `step.run` |
| **12. Static trap verifier** | **Built-in (`verifyMachine`)** | External tooling only | None | None | None | None | None (`exhaustive` checks inputs, not graph traps) | None |
| **13. Log-correlation guard** | **Built-in (`K3` + AST/lexer CI)** | None | None | None | None | None | None | Trace IDs per workflow |
| **14. Deterministic Mermaid** | **Built-in (`toMermaid`)** | Stately Inspector | Third-party | None | None | None | None | Workflow UI DAG only |
