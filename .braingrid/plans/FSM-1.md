# FSM-1: Applications and engineers run and verify fast state machines with adapter-backed atomic transitions

**Type:** feature · **Size (predicted):** large (T3: over a T2 size limit (39 files of 12, ? lines of 600; 12 subsystems)) · **Parent:** FSM-1

## Goal

Application developers and quality engineers define, statically verify, and execute domain state machines in one zero-dependency TypeScript package (`brainfsm`) across browser components, Edge handlers, and Node backends while keeping database queries inside host-app adapters. Today `20` production state machines sit on `3` diverged internal copies that allow one target per event, cast untyped effect strings, log transitions before Compare-And-Set writes commit, and re-implement concurrency and lexer guards by hand in each repository.

**Fails if:**

- a lost Compare-And-Set write, rotated ownership fence, rolled-back outer transaction, or failed tenant lookup executes any post-commit effect handler or emits a committed transition log line.
- importing `brainfsm` in a browser or Edge bundle pulls any runtime npm dependency, references a Node-only module or global, exceeds the transitive core bundle budget (K1), mutates pre-computed results across calls, or misses the steady-state latency and heap ceiling (K5).
- a machine containing a non-terminal trap state with no path out, a shadowed branch after an unguarded branch, or a missing or leaky correlation projection passes `brainfsm/testing` checks in continuous integration.
- `README.md` or `docs/comparison.md` ships unmeasured benchmark claims, omits any of the `7` ecosystem alternative categories or `When not to use brainfsm` guidance, or ships persistence adapter snippets that fail TypeScript `strict` compilation.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/FSM-1/542829cd-c420-4e57-9acb-86319b719ff6 · contracts only (no UI surface).

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | `developer` (fixture tenant `kernos`) | J1 Define and evaluate synchronous transitions in any JS runtime · J2 Persist atomic Compare-And-Set transitions and run post-commit effects via an app adapter · J3 Export state diagrams and inspect machine metadata |
| Quality and Operations Engineer | `operator` (CI runner and log auditor for `kernos`) | J4 Block broken state graphs and uncorrelated machines in CI · J5 Trace committed transitions and failures safely in production logs |

Starting state of every scenario: an application holds two isolated tenants `"kernos"` and `"rival"`, an app-implemented `BrainFsmAdapter` stores entity rows keyed by `(tenantId, id)`, and an optional structured logger captures emitted log records. An automated worker or AI agent calling `brainfsm` or `brainfsm/runner` acts through a surface (`@core`, `@runner`, `@tooling`), never as an actor.

## Surfaces

The columns are the surfaces of the project ([surfaces.md](surfaces.md)), all of them.

| Job | Core Engine | Persistence Runner | Graph Verifier and Mermaid |
|---|---|---|---|
| J1 Define and evaluate synchronous transitions in any JS runtime | `defineMachine`, `context`, `payload`, `transition`, `assert`, `can`, `validEvents`, `isTerminal` · AC1 | no change | no change |
| J2 Persist atomic Compare-And-Set transitions and run post-commit effects via an app adapter | `TransitionResult` and `.code` error contracts · AC4 | `createRunner`, `BrainFsmAdapter`, `dispatch`, `dispatchOrThrow`, `isOwned`, `deferEffects` · AC5 | no change |
| J3 Export state diagrams and inspect machine metadata | Frozen machine metadata (`name`, `initial`, `states`, `terminal`, `events`) · AC9 | no change | `toMermaid`, `inspectGraph` · AC10 |
| J4 Block broken state graphs and uncorrelated machines in CI | no change | no change | `verifyMachine`, `assertCorrelatedMachines` · AC11, AC12 |
| J5 Trace committed transitions and failures safely in production logs | no change | Commit-only and failure correlation logging in `createRunner` · AC13 | no change |

A rule is proven one time, at the core module or on one surface. Each surface proves the main path of every job exposed on it.

## Application Developer

### J1 Define and evaluate synchronous transitions in any JS runtime

When I model an entity lifecycle shared by browser UI controls, Edge routes, and backend services, I want one pure, constant-time state machine definition with ordered conditional branches and typed payloads, so UI probes and transition checks agree without side effects or heap churn.

#### R1 Validate machine topology at definition time and resolve deterministic edges in constant time

When a developer calls `defineMachine` with a non-blank `name`, an explicit `events` map (`null` or `payload<P>()`), an `initial` state present in `transitions`, optional `terminal` states that declare zero outgoing transitions, valid target states on every branch, non-empty branch arrays, and disjoint `(state, event)` pairs across `transitions` and `shared`, the app must return an immutable machine.
The returned machine must resolve valid `(state, event)` pairs through an integer lookup table to their target state and declared effects, narrow terminal states to the `Terminal` union via `isTerminal` while narrowing `false` to `Exclude<State, Terminal>`, and return `NO_TRANSITION` without throwing on missing edges or prototype property names (`__proto__`, `constructor`, `toString`).
If `defineMachine` receives a blank `name`, an empty `events` map, an `initial` or `terminal` or target `to` or `shared.from` state missing from `transitions`, an undeclared event key in `transitions` or `shared.on`, an outgoing edge on a declared `terminal` state, an empty branch array `[]`, or a duplicate `(state, event)` pair across `transitions` and `shared`, then the app must throw `InvalidMachineDefinitionError` (`code: "INVALID_MACHINE_DEFINITION"`) naming the machine and offending state or event.

**Scope:** `defineMachine` configuration checks (`name`, `events`, `initial`, `terminal`, `transitions`, inline `shared: [{ from, on }]`), `NoInfer` state and terminal type inference, `transition`, `can`, `isTerminal`, and runtime prototype-key or unknown-string inputs. Out: guard predicates and per-event payloads (R2).

```gherkin
@AC1 @unit @core
Scenario Outline: Machine definition enforces structural rules and resolves deterministic and shared transitions safely
  Given a machine definition attempt with <configCase>
  When the developer builds or evaluates the machine with <probe>
  Then the outcome is <result>

  Examples:
    | configCase                                                                              | probe                                           | result                                                                            |
    | valid states DRAFT, RUNNING, COMPLETED (terminal: COMPLETED) and shared CANCEL -> CANCELLED | transition("RUNNING", "CANCEL", ctx)            | ok: true, from: "RUNNING", to: "CANCELLED", effects: []                           |
    | valid machine with terminal ["COMPLETED", "CANCELLED"]                                  | isTerminal("COMPLETED") and isTerminal("DRAFT") | true narrows to "COMPLETED" \| "CANCELLED"; false narrows to "DRAFT" \| "RUNNING" |
    | valid machine receiving runtime strings "__proto__" and "toString"                      | transition("__proto__", "toString", ctx)        | ok: false, reason: "NO_TRANSITION" with Object.prototype untouched                |
    | blank machine name "   "                                                                | defineMachine(config)                           | throws InvalidMachineDefinitionError with code "INVALID_MACHINE_DEFINITION"       |
    | initial state "MISSING" absent from transitions                                         | defineMachine(config)                           | throws InvalidMachineDefinitionError naming "MISSING"                             |
    | branch targeting undeclared state "GHOST"                                               | defineMachine(config)                           | throws InvalidMachineDefinitionError naming "GHOST"                               |
    | terminal state "COMPLETED" declaring an outgoing REOPEN branch                          | defineMachine(config)                           | throws InvalidMachineDefinitionError naming terminal state "COMPLETED"            |
    | empty branch array [] on event "SYNTH_FAILED"                                           | defineMachine(config)                           | throws InvalidMachineDefinitionError naming "SYNTH_FAILED"                        |
    | event "CANCEL" declared in both transitions.RUNNING and shared[{ from: ["RUNNING"] }]   | defineMachine(config)                           | throws InvalidMachineDefinitionError naming duplicate ("RUNNING", "CANCEL")       |
```

#### R2 Evaluate ordered conditional branch arrays, typed event payloads, and frozen singletons safely

Every event entry on a state or `shared.on` block must be a non-empty `readonly TransitionBranch[]` array (one way to declare transitions, D4).
When `transition`, `assert`, or `can` evaluates a `(state, event)` pair, the app must evaluate branches from index `0` to `length - 1` with `{ ctx, event, payload }`, select the first branch with no guard or a guard returning `true` without invoking later guards, and return that `(state, event, branchIndex)` cell's pre-built deeply frozen `TransitionSuccess` singleton (`Object.freeze`).
If a branch guard throws an error, then the app must abort evaluation immediately as `GUARD_BLOCKED` without falling through to any subsequent branch on that event.
If every branch has a guard returning `false`, then `transition` must return the pre-built frozen `GUARD_BLOCKED` singleton and `assert` must throw `GuardBlockedError` (`code: "GUARD_BLOCKED"`), while `assert` on a missing edge must throw `NoTransitionError` (`code: "NO_TRANSITION"`).
When `validEvents(state)` is called with `ctx === undefined`, the app must return the pre-frozen per-state event tuple in `events` declaration order; when `ctx` is provided, `validEvents(state, ctx)` must include payload-free events whose branch guards pass and include payload-requiring events (`payload<P>()`) whenever an edge exists on `state` without invoking payload-dependent guards.

**Scope:** ordered `TransitionBranch[]` evaluation, typed per-event `payload<P>()` inputs, `transition`, `assert`, `can`, `validEvents(state)` and `validEvents(state, ctx)`, and `Object.freeze` singleton reuse on declared branches and failure cells. Out: database persistence (R3), runner logging (R8).

```gherkin
@AC2 @unit @core
Scenario Outline: Ordered branch arrays, throwing guards, payloads, and assertions follow exact evaluation rules
  Given a synthesis machine in state "SYNTHESIZING" with ordered branches on "SYNTH_FAILED" (retry while attempts < 3, else "FAILED" with effect "EMIT_FAILED") and payload event "ABORT" requiring "{ reason: string }"
  When the developer calls <call>
  Then the call produces <outcome>

  Examples:
    | call                                                                          | outcome                                                                                 |
    | transition("SYNTHESIZING", "SYNTH_FAILED", { attempts: 1 })                   | ok: true, to: "SYNTHESIZING", effects: [], and second branch guard is not invoked       |
    | transition("SYNTHESIZING", "SYNTH_FAILED", { attempts: 3 })                   | ok: true, to: "FAILED", effects: ["EMIT_FAILED"]                                        |
    | transition on an event whose first branch guard throws Error("boom") before an unguarded fallback | ok: false, reason: "GUARD_BLOCKED" (fallback branch is never taken)    |
    | transition("SYNTHESIZING", "ABORT", { attempts: 1 }, { reason: "timeout" })   | ok: true, to: "FAILED", guard receives payload.reason === "timeout"                     |
    | assert("SYNTHESIZING", "SYNTH_OK", { attempts: 1 })                           | returns TransitionSuccess with to: "COMPLETED"                                          |
    | assert("COMPLETED", "SYNTH_OK", { attempts: 1 })                              | throws NoTransitionError with code "NO_TRANSITION"                                      |
    | assert on an event where all branch guards return false                       | throws GuardBlockedError with code "GUARD_BLOCKED"                                      |

@AC3 @unit @core
Scenario: Pre-computed branch results and validEvents lists are frozen singletons and handle payload events safely
  Given a machine with unguarded branch IDLE -> RUNNING ("START", effects: ["NOTIFY"]), guarded no-payload event "FINISH" (`ctx.ready`), throwing-guard no-payload event "BOOM", and guarded payload event "ABORT" (`payload.reason.length > 0`) on RUNNING
  When the developer calls `transition("IDLE", "START", ctx)` twice, `validEvents("RUNNING")` twice, and `validEvents("RUNNING", { ready: false })`
  Then the two `transition` results share strict `===` identity and throw `TypeError` if a caller mutates `.to` or `.effects`
  And the two `validEvents("RUNNING")` results share strict `===` identity `["FINISH", "BOOM", "ABORT"]` and are frozen
  And `validEvents("RUNNING", { ready: false })` returns `["ABORT"]` without invoking the payload guard or throwing
```

### J2 Persist atomic Compare-And-Set transitions and run post-commit effects via an app adapter

When multiple serverless requests, webhooks, or cron workers race to advance the same entity row, I want `brainfsm/runner` to coordinate `load -> isOwned -> transition -> compareAndSet -> post-commit effects` through my application's database adapter, so losing or stale writers never commit or run effects and multi-machine transactions commit atomically.

#### R3 Commit transitions through the app adapter with status, version, or fence tokens and bounded retries

When a developer calls `runner.dispatch` or `runner.dispatchOrThrow` for an entity key, the runner must track `attempts` as the `1`-based index of the current attempt (starting at `1` on the initial `load`, and advancing to `attempt + 1` whenever the next attempt begins via either a retry `load` or reuse of a non-null `current` snapshot), check `options.isOwned` when provided, evaluate the transition, and invoke `adapter.compareAndSet` with `{ key, from, to, token, event, effects, ctx, payload, row, attempt }`.
When `compareAndSet` returns `{ applied: false, current }`, the runner must treat `current: null` as `NOT_FOUND` (`attempts: attempt`), reuse a non-null `current` snapshot without calling `load` (checking `isOwned(current)` first, then stopping with `CONFLICT` if `attempt === maxAttempts` or advancing to `attempt + 1`), or call `adapter.load(key)` when `current === undefined` and either `attempt < maxAttempts` (beginning `attempt + 1`) or `options.isOwned` is set at `attempt === maxAttempts` (classification-only reload keeping `attempts: maxAttempts`).
If `adapter.load` returns `null` on initial load (`attempts: 1`) or retry reload (`attempts: attempt + 1`), then `dispatch` must return `{ ok: false, reason: "NOT_FOUND", attempts }` (`dispatchOrThrow` throws `EntityNotFoundError`, `code: "ENTITY_NOT_FOUND"`) and must run zero effects.
If `compareAndSet` returns `{ applied: false }` on `attempt === maxAttempts` while ownership still holds, then `dispatch` must return `{ ok: false, reason: "CONFLICT", attempts: maxAttempts }` (`dispatchOrThrow` throws `TransitionConflictError`, `code: "TRANSITION_CONFLICT"`) and must run zero effects.
If `adapter.load` or `adapter.compareAndSet` throws an unexpected exception, then the runner must log `logger.error("[<name>] Adapter failed")`, execute zero effects, emit zero commit logs, and rethrow the adapter exception unchanged.
If `createRunner` receives `maxAttempts` below `1`, above K2, or non-integer, then it must throw `InvalidRunnerConfigError` (`code: "INVALID_RUNNER_CONFIG"`).

**Scope:** `createRunner` configuration (`InvalidRunnerConfigError`), `dispatch`, `dispatchOrThrow`, `compareAndSet` input (`effects`, `attempt`, `payload: undefined` for payload-free events), `current` (`object` vs `undefined` vs `null`) reload rules, adapter exception propagation, and bounded retries (K2). Out: `isOwned` fence revocation and post-commit effect execution (R4).

```gherkin
@AC4 @unit @core
Scenario: All core, runner, and tooling error classes expose stable string code discriminants
  Given instances of `InvalidMachineDefinitionError`, `InvalidRunnerConfigError`, `NoTransitionError`, `GuardBlockedError`, `EntityNotFoundError`, `TransitionConflictError`, `OwnershipLostError`, `EffectsFailedError`, `MachineVerificationError`, and `MachineCorrelationError`
  When a caller inspects `err.code`, `err.name`, and `err instanceof Error`
  Then each error exposes its exact literal `.code` string (`INVALID_MACHINE_DEFINITION`, `INVALID_RUNNER_CONFIG`, `NO_TRANSITION`, `GUARD_BLOCKED`, `ENTITY_NOT_FOUND`, `TRANSITION_CONFLICT`, `OWNERSHIP_LOST`, `EFFECTS_FAILED`, `MACHINE_VERIFICATION_FAILED`, `MACHINE_CORRELATION_FAILED`)

@AC5 @integration @runner
Scenario Outline: Adapter-backed Compare-And-Set enforces status, version, deleted-row reloads, adapter errors, and retry bounds
  Given an app SQLite Compare-And-Set adapter for tenant "kernos" and <setup>
  When the developer invokes <operation>
  Then the runner produces <outcome> and persisted state is <persisted>

  Examples:
    | setup                                                                 | operation                                                          | outcome                                                     | persisted                                |
    | row "r1" in "QUEUED" at version 0                                     | dispatch({ tenantId: "kernos", id: "r1" }, "CLAIMED")              | ok: true, from: "QUEUED", to: "DISPATCHING", attempts: 1    | status "DISPATCHING", version 1          |
    | row "r1" contended once during maxAttempts: 3 (`current: undefined`)  | dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED")       | ok: true, to: "STOPPING", attempts: 2                       | status "STOPPING"                        |
    | row "r1" deleted mid-attempt (`compareAndSet` returns `current: null`) | dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED")      | ok: false, reason: "NOT_FOUND", attempts: 1, 0 effects      | row absent                               |
    | row "r1" deleted before attempt-2 reload (`maxAttempts: 3`, reload `null`) | dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED")  | ok: false, reason: "NOT_FOUND", attempts: 2, 0 effects      | row absent                               |
    | row "r1" contended on all 2 attempts returning non-null `current` (`maxAttempts: 2`) | dispatch({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED") | ok: false, reason: "CONFLICT", attempts: 2 (2 CAS calls) | concurrent winner's state kept, 0 effects |
    | row "r1" contended on all 2 attempts with maxAttempts: 2              | dispatchOrThrow({ tenantId: "kernos", id: "r1" }, "STOP_REQUESTED") | throws TransitionConflictError (code "TRANSITION_CONFLICT") | concurrent winner's state kept, 0 effects |
    | adapter.compareAndSet throws Error("db socket closed")                | dispatch({ tenantId: "kernos", id: "r1" }, "CLAIMED")              | rejects with Error("db socket closed"), 0 effects, 0 commit logs | status "QUEUED"                     |
    | createRunner called with maxAttempts: 0 or maxAttempts: 17 (> K2)     | createRunner(machine, { adapter, maxAttempts })                    | throws InvalidRunnerConfigError (code "INVALID_RUNNER_CONFIG") | runner not created                    |
```

#### R4 Check ownership before every attempt and execute exhaustive post-commit effects with isolated error reporting

When the caller passes `isOwned` in `dispatch` or `dispatchOrThrow` options, the runner must evaluate `isOwned(snapshot)` on every loaded or returned snapshot (initial `load`, retry `load`, and failed-CAS `current` or classification reload) before evaluating `machine.transition` or calling `compareAndSet`.
If `isOwned(snapshot)` returns `false`, then the runner must stop at once and return `{ ok: false, reason: "OWNERSHIP_LOST", attempts }` (`dispatchOrThrow` throws `OwnershipLostError`, `code: "OWNERSHIP_LOST"`) with zero subsequent `compareAndSet` calls, zero `NoTransition` warnings, and zero effects.
When a machine's `Effect` union is `never`, `createRunner` must make `effects` optional (`undefined`); when `Effect` is non-`never`, `createRunner` must require at compile time an exhaustive handler map covering every declared `Effect` tag and rejecting unknown tags.
After `compareAndSet` returns `{ applied: true }`, the runner must execute the winning branch's `effects` in array order, continuing to run remaining handlers even if an earlier handler throws, logging `logger.error("[<name>] Effect failed: <effect>")` for each failure, returning `{ ok: true, ..., effectErrors }` from `dispatch`, and throwing `EffectsFailedError` (`code: "EFFECTS_FAILED"`, carrying `.result`) from `dispatchOrThrow` when `effectErrors.length > 0`.
Where the caller passes `deferEffects`, `dispatch` and `dispatchOrThrow` must return immediately with `effectErrors: []` (throwing `EffectsFailedError` only on the inline path) and invoke `deferEffects(thunk)` once per applied write (even when `effects` is empty); `thunk` must emit the `Transition committed` `info` log first, run every handler in order while logging each failure, and reject with `EffectsFailedError` when any deferred handler failed, so rolling back an outer SQL transaction emits zero commit log lines and runs zero effects.

**Scope:** pre-transition and post-conflict `isOwned` fence check on `DispatchOptions`, compile-time exhaustive `effects` map (`Effect = never` vs non-`never`), ordered post-commit effect execution, `effectErrors` / `EffectsFailedError` continuation semantics, concurrent CAS deduplication, and `deferEffects` transactional staging of commit logs + effects. Out: host-application database outbox tables (D3).

```gherkin
@AC6 @integration @runner
Scenario Outline: Fence ownership checks reject stale workers both before load commit and after mid-flight rotation
  Given session "s1" in tenant "kernos" with <fenceState>
  When stale turn `7` calls `dispatch({ tenantId: "kernos", id: "s1" }, <event>, { isOwned: (snap) => snap.token === 7 })`
  Then `dispatch` returns `{ ok: false, reason: "OWNERSHIP_LOST", attempts: 1 }` with <sideEffects>

  Examples:
    | fenceState                                                                                | event            | sideEffects                                                      |
    | row already at `turnFence: 8` in "STREAMING" before turn 7 calls `load`                   | "POLLED"         | 0 `compareAndSet` calls, 0 effects, and row stays `turnFence: 8` |
    | row loaded at `turnFence: 7`, rotated to `turnFence: 8` ("ARCHIVED") before `compareAndSet` | "TURN_COMPLETED" | 1 failed `compareAndSet`, 0 retries, 0 `NoTransition` warnings, 0 effects |

@AC7 @integration @runner
Scenario: Concurrent double-dispatch runs effects once for the winner and isolates throwing post-commit effects
  Given run "run-1" in "QUEUED" with two workers racing behind a barrier, and a second run "run-2" whose 2nd of 3 post-commit effects throws `Error("webhook 502")`
  When both workers dispatch "CLAIMED" on "run-1", then a caller runs `dispatch` and `dispatchOrThrow` on "run-2"
  Then on "run-1" one worker gets `ok: true` and the other gets `reason: "CONFLICT"`, executing `START_PROVIDERS` 1 time total
  And on "run-2" all 3 effect handlers execute in order, `dispatch` returns `ok: true` with `effectErrors` of length 1, and `dispatchOrThrow` throws `EffectsFailedError` (`code: "EFFECTS_FAILED"`) with `result.to` committed

@AC8 @integration @runner
Scenario Outline: Multi-machine transactions stage commit logs and effects via deferEffects and drop both on rollback
  Given a parent `workspaceMachine` row in "PUBLISHING", a child `publishAttemptMachine` row in "DEPLOY_TRIGGERED", and a spy logger
  When a coordinator transitions both machines inside one SQL transaction using `deferEffects` and <txOutcome>
  Then persisted states, executed effects, and `Transition committed` log lines match <expected>

  Examples:
    | txOutcome                                                            | expected                                                                                                |
    | both transitions succeed and the SQL transaction commits             | attempt is "READY", workspace is "BUILDING", 2 `Transition committed` info logs, and both effect lists run |
    | attempt succeeds, workspace transition fails, and transaction rolls back | attempt stays "DEPLOY_TRIGGERED", workspace stays "PUBLISHING", 0 `Transition committed` logs, and 0 effects |
```

### J3 Export state diagrams and inspect machine metadata

When I document a domain machine or build an admin state inspector, I want deterministic Mermaid `stateDiagram-v2` output and serializable graph metadata directly from the live machine definition, so diagrams never drift from code.

#### R5 Render deterministic Mermaid state diagrams with safe state aliases and immutable graph snapshots

When a developer inspects a machine or passes it to `inspectGraph` and `toMermaid`, the machine must expose frozen `name`, `initial`, `states` (in `transitions` key order), `terminal`, and `events` (in `events` key order) collections, and `inspectGraph` must return a deeply frozen `{ name, initial, states, terminal, events, edges }` snapshot listing `transitions` edges followed by expanded `shared` edges.
`toMermaid(machine)` must render valid `stateDiagram-v2` text that declares every state explicitly with an escaped display label (`state "<escaped>" as s<index>` so isolated states and names containing spaces, colons, hyphens, or Mermaid keywords remain valid), emits `[*] --> s<initialIndex>`, renders every edge in `inspectGraph` order with sanitized single-line guard names (`guard.name` when named, `[guard]` when inline) and effect tags, and emits `s<termIndex> --> [*]` for each terminal state.

**Scope:** `machine` readonly metadata properties, `inspectGraph(machine)`, and `toMermaid(machine, options?)` across isolated states, special-character state/event names, guarded branches, expanded `shared` edges, and self-loops. Out: static invariant errors (R6).

```gherkin
@AC9 @unit @core
Scenario: Defined machine exposes frozen states, terminal states, events, and initial metadata in declaration order
  Given `researchRunMachine` defined with `initial: "DRAFT"` and `terminal: ["COMPLETED", "FAILED", "CANCELLED"]`
  When a caller reads `machine.name`, `machine.initial`, `machine.states`, `machine.terminal`, and `machine.events`
  Then each collection preserves exact declaration order and throws `TypeError` on mutation attempts

@AC10 @unit @tooling
Scenario Outline: Mermaid exporter and graph inspector produce valid deterministic output across edge and name shapes
  Given a machine configured with <shape>
  When the developer calls `toMermaid(machine)` and `inspectGraph(machine)`
  Then `toMermaid` outputs valid `stateDiagram-v2` containing <expectedMermaid> and `inspectGraph` returns <edgeCount> frozen edges

  Examples:
    | shape                                                                                                     | expectedMermaid                                                                              | edgeCount |
    | states DRAFT (`s0`), QUEUED (`s1`), COMPLETED (`s2`, terminal) with DRAFT -> QUEUED ("APPROVE" / "NOTIFY") and QUEUED -> COMPLETED ("DONE") | `state "DRAFT" as s0`, `[*] --> s0`, `s0 --> s1: APPROVE / NOTIFY`, and `s2 --> [*]`         | 2         |
    | states SYNTHESIZING (`s0`), FAILED (`s1`, terminal), COMPLETED (`s2`, terminal) with named guard `canRetry`, fallback to FAILED, and SYNTH_OK -> COMPLETED | `s0 --> s0: SYNTH_FAILED [canRetry]`, `s0 --> s1: SYNTH_FAILED`, and `s0 --> s2: SYNTH_OK`   | 3         |
    | isolated legacy state `"state: legacy-v1"` (`s2`) and inline guard containing `]` and newline             | `state "state: legacy-v1" as s2` declared and inline guard sanitized to `[guard]`            | 1         |
```

## Quality and Operations Engineer

### J4 Block broken state graphs and uncorrelated machines in CI

When a pull request adds or edits a state machine, I want fast deterministic checks in the unit suite to catch unreachable states, trap states with no exit to completion, dead shadowed branches, unused events, and missing or leaky row correlation projections before merge.

#### R6 Refuse unreachable states, trap states, shadowed branches, and dead events in static verification

When an engineer calls `verifyMachine(machine, options)` on a machine where every state not in `allowUnreachable` is reachable from `initial`, every non-terminal state not in `allowUnreachable` has a directed path to at least one `terminal` state (or at least one outgoing edge to a different state `to !== state` when `terminal` is empty), every multi-branch event places an unguarded branch only last, and every declared event in `events` appears on at least one edge, `verifyMachine` must pass and return the frozen `MachineAnalysis` report.
If any of those graph invariants fails, then `verifyMachine` must throw `MachineVerificationError` (`code: "MACHINE_VERIFICATION_FAILED"`) listing every violation by kind, state, and event.

**Scope:** `analyzeMachine` and `verifyMachine` checks for reachability from `initial` (with `allowUnreachable` opt-out for deprecated legacy database statuses), reverse co-reachability to `terminal` states (catching 0-exit dead ends, self-loop-only traps, and closed non-terminal cycles), non-self exit check when `terminal` is empty, shadowed branches after an unguarded branch, and unused declared events. Out: source-file correlation scanning (R7).

```gherkin
@AC11 @unit @tooling
Scenario Outline: Static graph verifier catches unreachable states, traps, shadowed branches, and dead events
  Given a machine graph with <graphCase>
  When the engineer runs `verifyMachine(machine, options)`
  Then the verification <verdict>

  Examples:
    | graphCase                                                                                      | verdict                                                                           |
    | all states reachable from DRAFT and every live state able to reach COMPLETED or CANCELLED      | passes with 0 violations                                                          |
    | deprecated legacy state "LEGACY_ACTIVE" with 0 incoming edges, listed in allowUnreachable      | compiles cleanly via NoInfer and passes with "LEGACY_ACTIVE" allowed unreachable  |
    | state "ORPHAN" unreachable from initial with default options                                   | throws MachineVerificationError naming unreachable state "ORPHAN"                 |
    | non-terminal state "PUSHING" with 0 outgoing edges                                             | throws MachineVerificationError naming trap state "PUSHING"                       |
    | non-terminal state "RUNNING" with only self-edge `POLLED -> RUNNING` and terminal ["COMPLETED"] | throws MachineVerificationError naming trap state "RUNNING" (no path to terminal) |
    | non-terminal 2-state cycle `A <-> B` with no path to terminal ["COMPLETED"]                    | throws MachineVerificationError naming trap states "A" and "B"                    |
    | cyclic UI machine with `terminal: []` where every state has an edge to another state           | passes with 0 violations                                                          |
    | multi-branch event `[{ to: "FAILED" }, { to: "RETRY", guard: canRetry }]`                      | throws MachineVerificationError naming shadowed branch index 1                    |
    | event "UNUSED_EVENT" declared in `events` map with 0 edges in `transitions` or `shared`        | throws MachineVerificationError naming unused event "UNUSED_EVENT"                |
```

#### R7 Enforce named member-access correlation projections across consumer source trees without fail-open evasions

When an engineer calls `assertCorrelatedMachines({ rootDir, exclude })` on a TypeScript directory, the scanner must scan `.ts`, `.tsx`, `.mts`, and `.cts` files (excluding `*.test.*`, `*.spec.*`, `__tests__/`, `.d.ts`, `node_modules`, and `.git`), lex non-code spans while failing closed on unterminated strings/comments/templates or hidden `defineMachine` tokens, resolve both direct `defineMachine` calls and aliased imports (`import { defineMachine as dm } from "brainfsm"`), refuse object spreads in the machine config (`{ correlate: fn, ...rest }`), and require `correlate: <identifier>` to reference an in-file `export const <id> = (<param>) => ({ ... })` or `export function <id>(<param>) { return { ... }; }`.
Each exported projection must return a plain object literal with `1` to K4 explicit static keys, zero spreads, zero computed keys, zero getters or methods, zero protected keys (K3), and property values restricted to parameter member chains (`ctx.id`, `ctx.meta.runId`) or destructured parameter identifiers (refusing arbitrary calls such as `JSON.stringify(ctx)`).
If any file or machine violates any rule, then `assertCorrelatedMachines` must throw `MachineCorrelationError` (`code: "MACHINE_CORRELATION_FAILED"`) listing every offending file, machine name, and exact reason.

**Scope:** `lexTypeScriptNonCode`, `scanCorrelatedMachines`, and `assertCorrelatedMachines` across `.ts`, `.tsx`, `.mts`, and `.cts` files, covering import aliases, JSX/regex apostrophe safety, fail-closed token parity, config-spread rejection, and member-only projection value enforcement. Out: runtime dynamic value filtering (R8).

```gherkin
@AC12 @unit @tooling
Scenario Outline: Source-code correlation scanner blocks fail-open evasions and context-dump leaks
  Given a TypeScript source fixture containing <fixture>
  When the engineer runs `assertCorrelatedMachines` over the fixture
  Then the scan result is <result>

  Examples:
    | fixture                                                                                       | result                                                             |
    | `const mime = "*/*";` twice, regex `/[{'"]}/g`, and JSX `<p>Don't</p>` around compliant `defineMachine` | passes with 0 offences                                   |
    | destructured parameter `export const corr = ({ id }: Ctx) => ({ rowId: id })`                 | passes with 0 offences                                             |
    | `defineMachine` with no `correlate` property                                                  | throws MachineCorrelationError: passes no correlate                |
    | aliased `import { defineMachine as dm } from "brainfsm"; dm({ ... })` with no `correlate`     | throws MachineCorrelationError: passes no correlate                |
    | config spread `defineMachine({ name: "m", correlate: corr, ...overrides })`                   | throws MachineCorrelationError: config spread refused              |
    | `defineMachine` with `// correlate: corr` only in a comment or `` `correlate: corr` ``        | throws MachineCorrelationError: passes no correlate                |
    | `defineMachine` with inline `correlate: (ctx) => ({ rowId: ctx.id })` or re-export `export { corr }` | throws MachineCorrelationError: must be in-file exported projection |
    | `export const corr = (c: Ctx) => ({ rowId: c.id, dump: JSON.stringify(c) })`                  | throws MachineCorrelationError: non-member value expression        |
    | `export const corr = (c: Ctx) => ({ get rowId() { return c.id; } })`                          | throws MachineCorrelationError: getter/method refused              |
    | `export const corr = () => ({})` or `({ ...c })` or `({ [k]: c.id })`                         | throws MachineCorrelationError naming empty, spread, or computed   |
    | `export const corr = (c: Ctx) => ({ rowId: c.id, organizationId: c.orgId })`                  | throws MachineCorrelationError: protected key organizationId       |
    | uncorrelated `defineMachine` inside `foo.test.ts` or `__tests__/foo.ts`                       | passes (test paths excluded by default)                            |
```

### J5 Trace committed transitions and failures safely in production logs

When an incident hits a live service, I want every committed transition, guard rejection, missing edge, and CAS retry logged with the entity's row identifiers and attempt count, while guaranteeing that telemetry bugs or forged keys never break a transition or corrupt log indexes.

#### R8 Emit correlated telemetry only on runner outcomes while isolating faulty projections and stripping protected keys

The pure `machine.transition`, `assert`, `can`, `validEvents`, and `isTerminal` methods must emit zero log lines and must never invoke `correlate`.
When `createRunner` runs with a `logger`, it must emit `logger.info` (`[<name>] Transition committed: <from> ->(<event>)-> <to>`) only after `compareAndSet` commits (and inside the deferred thunk when `deferEffects` is used), emit `logger.info` when a retry reload observes `NO_TRANSITION` after a concurrent writer already advanced the row, emit correlated `logger.warn` on attempt-1 `NO_TRANSITION`, `GUARD_BLOCKED` (carrying `guardError` via `Symbol.for("brainfsm.internal")` when a guard threw), `OWNERSHIP_LOST`, retryable CAS contention, and exhausted `CONFLICT`, and emit `logger.error` only on post-commit `Effect failed` and unexpected `Adapter failed` faults.
When `safeCorrelate` runs `correlate(ctx)`, it must return `{}` for non-plain-object returns (`null`, primitives, arrays) or any thrown error, inspect own enumerable keys in `Object.keys` order without invoking `JSON.stringify`, skip getters (`Object.getOwnPropertyDescriptor` `value`-only check so throwing getters never fire!), keep at most K4 kept primitive values (`string`, finite `number`, `boolean`, `null`), strip all K3 protected keys, and place engine fields after correlation fields so engine keys always win.

**Scope:** zero-logging guarantee on `@core` methods, exact log-level discipline (`info` vs `warn` vs `error`) in `createRunner`, `Symbol.for("brainfsm.internal")` cross-module `guardError` forwarding, `1`-based `attempts`, and descriptor-safe `safeCorrelate` filtering (K3, K4). Out: static source-file scanning (R7).

```gherkin
@AC13 @integration @runner
Scenario: Pure machine probes stay silent while runner logs commits, guard errors, and CAS retries at exact levels
  Given a spy logger and a runner (`maxAttempts: 2`) over a machine whose `correlate` returns `{ sessionId: ctx.sessionId }` and whose "BOOM" guard throws `Error("bad state")`
  When the developer calls `machine.transition`, `machine.can`, and `machine.validEvents`, then dispatches a transition winning on attempt 2, an exhausted 2-attempt conflict, a "BOOM" guard failure, and an attempt-1 `NO_TRANSITION`
  Then the pure `machine.*` calls invoke `logger` 0 times and `correlate` 0 times
  And `logger.info` is called 1 time carrying `{ sessionId: "s-1", attempts: 2, from: "ACTIVE", to: "STREAMING" }`
  And the exhausted conflict, `NO_TRANSITION`, and "BOOM" (`guardError: "bad state"`) each emit `logger.warn` while `logger.error` is called 0 times

@AC14 @unit
Scenario Outline: Runtime correlation sanitizer skips getters via descriptors and strips protected and non-primitive fields
  Given a machine configured with `correlate` returning <projectionCase>
  When `safeCorrelate` sanitizes the projection for `{ rowId: "r-1" }`
  Then no exception escapes and the sanitized record holds <loggedFields>

  Examples:
    | projectionCase                                                                   | loggedFields                                                          |
    | throwing `new Error("projection boom")` or returning `["array"]` or `null`       | `{}` (empty correlation record; engine fields unaffected)             |
    | top-level throwing getter `{ rowId: "r-1", get trap() { throw Error("boom"); } }` | `{ rowId: "r-1" }` (`trap` skipped via property descriptor without invoking getter) |
    | nested throwing getter `{ rowId: "r-1", nested: { get x() { throw Error(); } } }` | `{ rowId: "r-1" }` (`nested` dropped without traversing nested keys)  |
    | cyclic object `const o = { rowId: "r-1" }; o.self = o; return o`                 | `{ rowId: "r-1" }`                                                    |
    | `{ rowId: undefined, count: NaN, inf: Infinity, big: 10n, ok: true }`            | `{ ok: true }`                                                        |
    | all 21 keys in K3 plus `rowId: "r-1"`                                            | `{ rowId: "r-1" }` (all 21 K3 keys stripped)                          |
    | 5 dropped `undefined` keys followed by 35 valid primitive keys (`k1`..`k35`)     | first 32 kept valid primitive keys (`k1`..`k32`, K4 counts kept keys) |
```

## Always

Rules that no one job owns. They hold on every surface.

#### R9 Enforce tenant isolation and exact key pass-through across reads, writes, retries, and effects

When a host application scopes `BrainFsmAdapter` keys by tenant (`tenantId` / `organizationId`), `createRunner` must pass the caller's exact `key` reference (`===`) unchanged to every `load`, retry `load`, `compareAndSet`, and post-commit effect handler, and must refuse any transition where `load` or `compareAndSet` rejects a cross-tenant key, running zero effects and leaving the other tenant's state untouched.

**Scope:** `createRunner` `dispatch`, `dispatchOrThrow`, CAS retry loops, `deferEffects`, and reference SQLite/SQL adapter isolation in `tests/integration/`. Out: database row-level security policies inside the host application's own database (D3).

```gherkin
@AC15 @integration @runner
Scenario Outline: Cross-tenant dispatch attempts preserve key identity and cannot read, mutate, or trigger effects on another tenant's row
  Given tenant "kernos" owns entity "ord-1" in state "PAYMENT_PENDING" and tenant "rival" owns entity "ord-2" in state "PAYMENT_PENDING"
  When caller "rival" executes <probe>
  Then the call ends with <outcome>, every adapter and effect call receives the caller's `===` key object, and "kernos" entity "ord-1" stays "PAYMENT_PENDING" with 0 "kernos" effects

  Examples:
    | probe                                                               | outcome                                                          |
    | `dispatch({ tenantId: "rival", id: "ord-1" }, "PAY_SUCCESS")`       | ok: false, reason: "NOT_FOUND", 0 effects                        |
    | `dispatchOrThrow({ tenantId: "rival", id: "ord-1" }, "PAY_SUCCESS")` | throws EntityNotFoundError, 0 effects                           |
    | `dispatch({ tenantId: "rival", id: "ord-2" }, "PAY_SUCCESS")`       | ok: true on "rival" "ord-2" only; "kernos" "ord-1" untouched     |
```

#### R10 Keep isomorphic subpaths free of Node imports and globals, zero-dependency, and within the transitive bundle budget

`package.json` must declare zero runtime `dependencies` and expose dual ESM (`.mjs` + `.d.mts`) and CommonJS (`.cjs` + `.d.cts`) entrypoints for `.`, `./runner`, `./testing`, and `./mermaid`.
`src/core/`, `src/runner/`, and `src/mermaid/` must compile with `"types": []` (zero `@types/node` globals), contain zero `node:*`, `fs`, `path`, `process`, `Buffer`, `__dirname`, or `__filename` references, and keep the gzipped transitive ESM module closure of `dist/index.mjs` (concatenating `dist/index.mjs` and every relative `.mjs` file it imports) at or below K1 bytes.

**Scope:** `package.json` manifest and `exports`, `tsconfig.build.json` (`"types": []` for isomorphic modules), dual ESM/CJS `dist/` artifacts, Node import and global identifier ban across `src/core/`, `src/runner/`, and `src/mermaid/`, and transitive gzipped byte size of `dist/index.mjs` (K1). Out: `assertCorrelatedMachines` directory walker in `src/testing/`, which dynamically imports `node:fs` and `node:path` in Node test suites (R7).

```gherkin
@AC16 @unit @core
Scenario: Built package has zero runtime dependencies, zero Node globals or imports in isomorphic subpaths, valid ESM/CJS exports, and a transitive core bundle within K1
  Given the built `brainfsm` package and `dist/` output
  When the contract check inspects `package.json`, compiles isomorphic sources with `"types": []`, scans `src/core/`, `src/runner/`, and `src/mermaid/` for Node imports and globals, loads all 4 subpaths via ESM `import()` and CJS `createRequire`, and gzips the full transitive `.mjs` closure of `dist/index.mjs`
  Then `package.json` has zero `dependencies`, isomorphic subpaths have 0 Node imports or globals, an ESM-built machine runs cleanly inside a CJS-loaded runner, and the transitive gzipped core closure is at most 3072 bytes (K1)
```

#### R11 Prove steady-state throughput, bounded heap allocation, and 20-machine production conformance

On `1,000,000` unguarded `machine.transition` evaluations after warmup under `--expose-gc` (configured in `vitest.config.ts`, failing explicitly if `globalThis.gc` is absent), `brainfsm` must complete within the steady-state latency ceiling (`<= 250` ns/op in CI, K5) and retain at most `65,536` bytes (`64 KiB`, K5) of net V8 heap growth across forced garbage collection.
In addition, a conformance fixture module (`tests/fixtures/production-machines.ts`, outside excluded `*.test.*` globs) modeling all `20` domain machines audited across BrainGrid (`7` machines), Plansmith (`12` machines), and Radial (`1` machine) must compile with zero type casts, pass `verifyMachine` and `assertCorrelatedMachines` (`checkedMachines === 20`), and execute transition assertions accurately.

**Scope:** steady-state `transition` latency and mandatory `--expose-gc` heap-retention check (K5) plus full `20`-machine conformance module (`tests/fixtures/production-machines.ts`: `workspace`, `publishAttempt`, `planningSession` x2, `organization`, `domainOrder`, `sandbox`, `buildSession`, `researchRun`, `trackerCheckout`, `checkIn`, `prototypeEdit`, `thread`, `comment`, `suggestion`, `handoff`, `composer`, `codeSnapshot`, `notificationDelivery`, `issueStatus`). Out: none.

```gherkin
@AC17 @unit @core
Scenario: One million transitions stay within K5 latency and heap bounds under --expose-gc and all twenty production machines pass conformance
  Given all twenty production machine topologies (`7` BrainGrid, `12` Plansmith, `1` Radial) defined in `tests/fixtures/production-machines.ts` and `globalThis.gc` enabled via `--expose-gc`
  When the suite runs `verifyMachine` on all twenty machines, runs `assertCorrelatedMachines` on `tests/fixtures`, and executes 1,000,000 unguarded `transition` calls on `researchRun`
  Then all twenty machines pass static verification, `assertCorrelatedMachines` reports `checkedMachines: 20` with 0 offences, and lifecycle transition checks pass with zero type assertions
  And `globalThis.gc` runs cleanly while the 1,000,000 transitions average at most 250 ns/op and retain at most 65536 bytes of net heap (K5)
```

#### R12 Benchmark brainfsm head-to-head against installed alternatives on an identical domain machine

`scripts/bench-report.mjs` and `tests/bench/machine.bench.ts` must model the same `8`-state `researchRun` machine (`DRAFT`, `QUEUED`, `DISPATCHING`, `RUNNING`, `SYNTHESIZING`, `COMPLETED`, `FAILED`, `CANCELLED`, guarded `SYNTH_FAILED` retry, and shared `CANCEL`) across `brainfsm` (`transition` unguarded, `transition` guarded, and `validEvents`), `xstate` (`5.33.5`, both stateless `transition` and `createActor` snapshot rehydration), `robot3` (`1.4.0`, `interpret` + `send`), `@zag-js/core` (`1.49.0`, `findTransition`), `@xstate/store` (`4.3.0`, per-request store trigger), `typescript-fsm` (`1.6.0`, `SyncStateMachine`), `ts-pattern` (`5.9.2`, `match([state, event])`), and Node `worker_threads` `MessageChannel` `postMessage` round-trip.
`scripts/bench-report.mjs` must measure steady-state `nsPerOp` and `opsPerSec`, net V8 heap delta under `--expose-gc`, tree-shaken browser ESM `minifiedBytes` and `gzipBytes` via `esbuild` + `node:zlib`, and full transitive package `dist` closure `gzipBytes`, emitting structured JSON so automated tests verify that `brainfsm` leads FSM throughput and keeps its tree-shaken gzipped bundle below `xstate` v5 (`<= 3,072` B vs `> 12,000` B).

**Scope:** `scripts/bench-report.mjs`, `tests/bench/machine.bench.ts`, live measurements against installed `devDependencies` (`xstate`, `robot3`, `@zag-js/core`, `@xstate/store`, `typescript-fsm`, `ts-pattern`), and `worker_threads` IPC baseline. Out: architectural comparisons and durable-workflow step-integration patterns for hosted engines (`Temporal` / `Inngest`) (R13).

```gherkin
@AC18 @unit @tooling
Scenario: Head-to-head benchmark harness measures latency, heap, and tree-shaken gzipped bundles across all installed contenders
  Given `brainfsm` built in `dist/` and `xstate@5.33.5`, `robot3@1.4.0`, `@zag-js/core@1.49.0`, `@xstate/store@4.3.0`, `typescript-fsm@1.6.0`, and `ts-pattern@5.9.2` installed in `devDependencies`
  When `scripts/bench-report.mjs --json` runs on the 8-state `researchRun` workload under `--expose-gc`
  Then every contender reports finite `nsPerOp`, `opsPerSec`, `heapDeltaBytes`, `treeShakenGzipBytes`, and `packageClosureGzipBytes` with exact installed package versions
  And `brainfsm` unguarded `transition` achieves higher `opsPerSec` than `xstate` (`transition` and `createActor`), `robot3`, `@xstate/store`, `typescript-fsm`, `ts-pattern`, and `worker_threads` `MessageChannel`, with `treeShakenGzipBytes <= 3072`
```

#### R13 Ship a reference-grade README.md and in-depth docs/comparison.md across 5 persistence stacks and 7 alternative families

`README.md` must present: (1) core design guarantees (`0` runtime dependencies, `<= 3 KiB` core gzipped, `O(1)` `S * E` integer dispatch, `0` B unguarded heap retention, Browser + Edge + Node); (2) concrete code breakdown of the `5` production entity-FSM failure modes (pre-CAS phantom logs and side effects, un-fenced self-edge overwrites, multi-machine rollback leaks, trap states, and uncorrelated or key-forging logs); (3) a 60-second end-to-end quickstart (`defineMachine`, `can`/`validEvents`, `createRunner` + `BrainFsmAdapter` + `isOwned`, `verifyMachine` + `assertCorrelatedMachines`, and `toMermaid`); (4) the `S * E` architecture diagram and full measured `9`-contender benchmark and bundle table matching `scripts/bench-report.mjs` (plus why single-thread V8 beats N-API FFI and `worker_threads`); (5) compiler-checked `BrainFsmAdapter` recipes for the top `5` TypeScript persistence stacks (Prisma `$transaction` + `deferEffects`, Supabase `plpgsql` atomic CAS RPC, Drizzle ORM `.returning()`, `node-postgres` `pg` `UPDATE ... RETURNING` + Next.js `after()`, and `node:sqlite`) plus durable-workflow step integration (`Inngest` / `Temporal`) and unknown-commit timeout guidance; (6) a `14`-dimension capability and performance matrix across all `7` alternative categories (`xstate` v5 & `@xstate/fsm`, `robot3`, `@zag-js/core`, `@xstate/store` & client stores, `typescript-fsm` / `typestate` / `javascript-state-machine`, `ts-pattern` & hand-rolled `switch` + `UPDATE`, and `Temporal` / `Inngest` / `Trigger.dev` / `DBOS`); and (7) an explicit `6`-case `When not to use brainfsm` decision guide naming the exact tool to pick instead.
`docs/comparison.md` must implement the identical `researchRun` machine and concurrent webhook persistence flow side-by-side across `brainfsm`, `xstate` v5, `robot3`, `@zag-js/core`, `typescript-fsm`, `ts-pattern` + SQL, and `Inngest` + `brainfsm`, documenting compile-time type safety differences, CAS conflict race timelines, glue-code line counts, and `pnpm bench:report` reproduction steps.
All markdown files (`README.md`, `docs/*.md`, `CHANGELOG.md`) must resolve `100%` of relative file links and `#anchor` slugs, contain zero em dashes (`\u2014`) or en dashes (`\u2013`), and contain zero AI-slop filler words (`seamless`, `robust`, `leverage`, `streamline`, `empower`, `elevate`, `game-changer`, `supercharge`, `cutting-edge`, `delve`, `tapestry`).

**Scope:** `README.md`, `docs/comparison.md`, `docs/architecture.md`, `docs/adapters.md`, `docs/changelog.md`, `CHANGELOG.md`, `strict` TypeScript compilation of the `5` persistence adapters plus durable-workflow step recipe, `7`-category ecosystem comparison and `When not to use brainfsm` guide, link/`#anchor` integrity, and prose hygiene checks. Out: none.

```gherkin
@AC19 @unit @tooling
Scenario Outline: README.md and docs/comparison.md deliver type-checked 5-stack adapters, 7-family side-by-side comparisons, and honest non-goals
  Given `README.md`, `docs/comparison.md`, `docs/architecture.md`, `docs/adapters.md`, and `docs/changelog.md`
  When the documentation suite inspects and type-checks <artifact>
  Then the verification passes with <verified>

  Examples:
    | artifact                                                                                                | verified                                                                                              |
    | 5 persistence adapters (Prisma, Supabase RPC, Drizzle ORM, node-postgres pg, node:sqlite) + workflow step | all 6 snippets compile under `tsc --strict` against local driver interfaces and enforce CAS + fences |
    | README.md 5 production failure modes, 60s quickstart, and 9-contender measured benchmark table          | all sections present and every benchmark/bundle cell cites measured numbers and exact package versions |
    | 14-dimension comparison matrix across all 7 alternative categories + `When not to use brainfsm` (6 cases) | every alternative category, trade-off breakdown, and replacement recommendation is present            |
    | `docs/comparison.md` side-by-side `researchRun` implementations and concurrent CAS race walkthrough     | side-by-side code blocks for `brainfsm`, `xstate` v5, `robot3`, `@zag-js/core`, `typescript-fsm`, `ts-pattern`, and `Inngest` + `pnpm bench:report` guide |

@AC20 @unit @tooling
Scenario: Markdown documentation contains valid relative links and anchors with zero em/en dashes or AI-slop vocabulary
  Given `README.md`, `CHANGELOG.md`, `docs/comparison.md`, `docs/architecture.md`, `docs/adapters.md`, and `docs/changelog.md`
  When the prose and link verifier scans every markdown heading, relative link, `#anchor` fragment, code-stripped prose line, and character code point
  Then 100% of relative file paths and `#anchor` fragments resolve to existing targets on disk
  And the files contain 0 `\u2014` or `\u2013` characters and 0 banned AI-slop words
```

## Docs and changelog

**Changelog** (feature), the text a customer reads:

> **Define, verify, and run fast TypeScript state machines with `brainfsm`.** Install `brainfsm` from npm (`0` runtime dependencies, core closure `<= 3 KiB` gzipped) to run one pure state machine across React client components, Edge handlers, and backend services while keeping database queries in your own app adapter.
>
> - **Constant-time transitions with conditional branch arrays.** Declare initial and terminal states, shared multi-state edges, typed event payloads, and ordered guarded branches with `defineMachine`, resolved through a flat integer table with frozen pre-built results.
> - **Atomic Compare-And-Set runner and post-commit effects.** Plug Prisma, Supabase, Drizzle, or `pg` into `brainfsm/runner` (`load` and `compareAndSet`) to check ownership fences before writes, run compile-time-checked effects only after the write commits, and stage multi-machine transactions with `deferEffects`.
> - **Static trap-state checks and Mermaid diagrams.** Catch unreachable states, dead-end trap states, shadowed guards, and missing or leaky log correlation in CI with `brainfsm/testing`, and export valid `stateDiagram-v2` charts from live code with `brainfsm/mermaid`.

**Docs**

- `README.md`: hero design invariants, walkthrough of the `5` production entity-FSM failure modes, 60-second end-to-end quickstart, flat `S * E` architecture diagram and `9`-contender measured benchmark + gzipped bundle table, compiler-checked `BrainFsmAdapter` recipes for the top `5` TypeScript persistence stacks (Prisma, Supabase `plpgsql` RPC, Drizzle ORM, `node-postgres` `pg`, `node:sqlite`) plus durable-workflow step integration (`Inngest` / `Temporal`), `14`-dimension comparison matrix across `7` alternative categories, and `6`-case `When not to use brainfsm` decision guide.
- `docs/comparison.md`: side-by-side `researchRun` lifecycle and concurrent webhook CAS race implementations across `brainfsm`, `xstate` v5, `robot3`, `@zag-js/core`, `typescript-fsm`, `ts-pattern` + SQL, and `Inngest` + `brainfsm`, covering compile-time error detection, pre-commit action double-fire timelines, glue-code line counts, and `pnpm bench:report` benchmark methodology.
- `docs/architecture.md`: flat `S * E` dispatch table layout, `NoInfer` type design, frozen singleton results, `Symbol.for("brainfsm.internal")` cross-module boundary, commit-only telemetry, and descriptor-safe `safeCorrelate` isolation.
- `docs/adapters.md`: reference patterns for status CAS, versioned optimistic locking, pre-transition and post-conflict fence checks (`OwnershipLostError`), mirror-column and outbox updates via `effects` in `compareAndSet`, unknown-outcome network timeout handling, and multi-machine atomic transactions.
- `docs/changelog.md` and `CHANGELOG.md`: initial `v0.1.0` Feature entry.

## Constraints

- **K1 Core transitive bundle ceiling:** `3,072` bytes (`3 KiB`) maximum gzipped size across `dist/index.mjs` and its entire transitive relative-import `.mjs` closure, with `0` runtime npm `dependencies`. Source: browser `'use client'` and Edge isolate budget established in architecture discovery.
- **K2 Runner CAS retry ceiling:** `16` maximum Compare-And-Set attempts (`1 <= maxAttempts <= 16`, default `1`). Source: bounded optimistic-concurrency retry discipline preventing unbounded database spin loops.
- **K3 Protected correlation keys:** the fixed `21` reserved tenancy, log-envelope, and engine field names (`requestId`, `route`, `method`, `action`, `userId`, `organizationId`, `clientAgent`, `timestamp`, `level`, `message`, `component`, `service`, `env`, `_time`, `from`, `event`, `to`, `machineName`, `effects`, `guardError`, `attempts`) stripped at runtime by `safeCorrelate` and refused at test time by `assertCorrelatedMachines`. Source: production correlation hardening from `PSM-1119`, extended with `attempts` for runner commit records.
- **K4 Correlation property cap:** `32` maximum kept shallow own enumerable data properties (`string`, finite `number`, `boolean`, `null`) extracted per `correlate(ctx)` call via `Object.getOwnPropertyDescriptor` without invoking getters, `JSON.stringify`, or recursive traversal. Source: fault-isolation rule blocking throwing getters, Proxy traps, and cyclic references.
- **K5 Steady-state core transition budget:** `<= 250` ns/op average latency and `<= 65,536` bytes (`64 KiB`) net retained heap delta across `1,000,000` unguarded `machine.transition` calls after warmup. Source: single-thread V8 zero-allocation performance bar (D2).

## Assumptions

- Unscoped `brainfsm` is available on the public npm registry (`404 Not Found` on `https://registry.npmjs.org/brainfsm`), and `BrainGridAI/brainfsm`, Radial team `FSM`, and Orca project `brainfsm` are provisioned. Checked: `npm view brainfsm`, `radial repo list --team FSM --json`, and `orca project list --json` on 2026-12-06.
- Node.js `>= 22.5.0` (`v22.23.4` verified by `kit doctor`) provides built-in `node:sqlite` (`DatabaseSync`), `worker_threads`, and `node:zlib` (`gzipSync`), allowing SQL Compare-And-Set integration tests, worker round-trip benchmarks, and transitive gzipped bundle checks to run deterministically with `KIT_DB=none`. Checked: `kit doctor` (`node 22.23.4`) on 2026-12-06.
- Every existing machine across `braingrid-app` (`7` machines), `plansmith` (`12` machines), and `radial` (`1` machine) uses string-literal states, string-literal events, synchronous pure guards over persisted row context, declarative string effect tags, and flat primitive correlation IDs. Checked: read all `20` machine definitions across the three repositories during discovery.
- Pinned benchmark `devDependencies` (`xstate@5.33.5`, `robot3@1.4.0`, `@zag-js/core@1.49.0`, `@xstate/store@4.3.0`, `typescript-fsm@1.6.0`, `ts-pattern@5.9.2`, and `esbuild@0.28.2`) install and execute offline under `pnpm install --frozen-lockfile` while keeping `package.json` runtime `dependencies` empty. Checked: `pnpm install --frozen-lockfile` and Node ESM module load + `esbuild` bundle measurement on 2026-12-06.

## Decisions

- **D1** (made): Name the open-source repository and unscoped npm package `brainfsm` under Radial team `FSM` and `BrainGridAI/brainfsm`. Decided: Nico ("4 that works").
- **D2** (made): Build `brainfsm` as a single-threaded, zero-runtime-dependency TypeScript library with pre-compiled integer dispatch tables rather than `brainfs`'s Rust N-API architecture (which adds FFI boundary overhead on tiny in-memory state lookups and cannot run in browser `'use client'` bundles) or `worker_threads` (whose `postMessage` serialization cost exceeds pure table lookup; benchmarked directly in R12). Decided: planner, answering Nico ("1. What will be more performant. I have to be able to use it from my apps but want it to be blazing fast. Is multi threading important here").
- **D3** (made): Keep persistence schemas and database queries inside host applications and provide an adapter-based transition and effect runner (`load` and `compareAndSet`) in `brainfsm` with zero SQL or ORM dependencies. Decided: Nico ("2 adapter based. Persistence should be implanted in the app not here").
- **D4** (made): Ship one clean canonical API (`defineMachine`) with one way to declare each concept (required `events` map, `TransitionBranch[]` arrays everywhere, inline typed `shared: [{ from, on }]`, fixed K3 protected keys, and explicit non-throwing/throwing pairs `transition`/`assert`, `dispatch`/`dispatchOrThrow`, and `analyzeMachine`/`verifyMachine`) with no legacy `createStateMachine` alias. Decided: Nico ("3. Have 1 way to do things keep the api clean. It’s fine if it’s not a drop in replacement and we have to refactor a bit").
- **D5** (made): Use Grok with `claude-opus-5-5` when an independent adversarial review is needed. Decided: Nico ("Let’s do /kit-plan if you need adversarial do grok with opus 55").
- **D6** (made): Scope `FSM-1` in `BrainGridAI/brainfsm` to shipping the standalone `brainfsm` library with conformance fixtures modeling all `20` audited production machines, migrating `braingrid-app`, `plansmith`, and `radial` in their own PRs after `v0.1.0` releases. Decided: planner, following `one goal, one branch, one PR` and Nico ("want to pull it to its own library... It’s fine if it’s not a drop in replacement and we have to refactor a bit").
- **D7** (made): Ship a reference-grade `README.md` and dedicated `docs/comparison.md` backed by reproducible head-to-head latency, heap, and gzipped-bundle benchmarks (`scripts/bench-report.mjs`) and side-by-side architectural and code comparisons across all `7` alternative categories (`xstate` v5 & `@xstate/fsm`, `robot3`, `@zag-js/core`, `@xstate/store` & client stores, `typescript-fsm` & OOP FSMs, `ts-pattern` & `switch`+`UPDATE`, and `Temporal`/`Inngest`/`Trigger.dev`/`DBOS`). Decided: Nico ("We also need a world class readme with and in depth comparison of other alternatives. We have to be the best.").

## Technical design

### Approach

Build `brainfsm` as a strict TypeScript package (`Node >= 22`, `MIT`, `0` runtime `dependencies`) compiled into dual ESM (`.mjs` + `.d.mts`) and CommonJS (`.cjs` + `.d.cts`) outputs under `dist/` across four tree-shakeable entrypoints (`brainfsm`, `brainfsm/runner`, `brainfsm/testing`, `brainfsm/mermaid`).

1. **`src/core/` (`brainfsm`)**: `defineMachine` infers `State` solely from `keyof transitions` (`State extends string = never`), `Event` solely from `keyof EventsMap`, `Terminal` via `const Terminal extends State = never`, and `Effect` (`default = never`) across both `transitions` and inline `shared` blocks, wrapping `initial`, `to`, and `shared.from` in TypeScript `NoInfer<>` so unreachable legacy states compile cleanly. At boot, `defineMachine` validates all topology invariants, maps states (`0..S-1`) and events (`0..E-1`) via `Map<string, number>`, and pre-builds one deeply frozen `TransitionSuccess` singleton per `(state, event, branchIndex)` cell, frozen `TransitionFailure` singletons per `(S, E)` cell, and frozen per-state `validEvents` tuples. Cross-subpath metadata and raw `guardError` diagnostics attach to `[Symbol.for("brainfsm.internal")]` so ESM and CJS consumers interoperate cleanly.
2. **`src/runner/` (`brainfsm/runner`)**: `createRunner(machine, config)` wraps an app-provided `BrainFsmAdapter`. On each `dispatch(key, event, options)`, the runner checks `options.isOwned(snapshot)` BEFORE evaluating `machine.transition` or calling `compareAndSet`, closing the stale-fence race even when a worker loads after fence rotation. On `{ applied: false }`, the runner handles `current` (`object` vs `null` vs `undefined` reload) deterministically and checks `isOwned` even when `maxAttempts === 1`. On `{ applied: true }`, the runner executes all declared `effects` in order (continuing past individual throws to collect `effectErrors` / throw `EffectsFailedError` on `dispatchOrThrow`), or stages both the `Transition committed` `info` log and effects inside a single `deferEffects` thunk so outer transaction rollbacks emit zero commit logs and run zero effects.
3. **`src/testing/` and `src/mermaid/`**: `verifyMachine` runs forward BFS reachability from `initial` and reverse BFS co-reachability from `terminal` states, plus shadowed-guard and unused-event checks. `assertCorrelatedMachines` scans `.ts`, `.tsx`, `.mts`, and `.cts` files, tracks import aliases of `defineMachine`, fails closed on unterminated tokens or raw-token count mismatches, refuses config spreads, getters, and non-member value expressions (`JSON.stringify(ctx)`), and enforces K3/K4 on exported projections. `toMermaid` declares every state as `state "<escaped>" as s<i>` and renders deterministic `stateDiagram-v2` diagrams.

Planner's call: `scripts/build.mjs` invokes `tsc` twice against `tsconfig.build.json` (`"types": []` for `src/core`, `src/runner`, and `src/mermaid`): once emitting ESM into a temp stage and rewriting `.js`/`.d.ts` files and relative specifiers to `.mjs`/`.d.mts`, and once emitting CommonJS into `.cjs`/`.d.cts`, keeping output deterministic with zero bundler runtime wrappers and verifying K1 across the full transitive `.mjs` closure of `dist/index.mjs`.

Planner's call: keep all `10` error classes in `src/core/errors.ts` (compact shared subclass factory under `650` bytes gzipped) and re-export subsystem errors from their respective subpaths (`brainfsm`, `brainfsm/runner`, `brainfsm/testing`) so every error shares one base `BrainFsmError` hierarchy while staying well inside K1 (`3,072` B).

Planner's call: set `KIT_DB=none` and `KIT_E2E=none` in `.kit/kit.env` and prove SQL Compare-And-Set, version locks, pre-load and mid-flight fence revocation, concurrent worker barriers, throwing post-commit effects, and multi-machine transaction rollbacks in `tests/integration/runner-cas-concurrency.test.ts` against real SQL tables in Node's built-in `node:sqlite`.

### Data and state

`brainfsm` owns no database tables (D3). `defineMachine` compiles declarative config into immutable indexed lookup tables in memory, and `createRunner` coordinates transitions against the host application's row store:

```mermaid
flowchart LR
  Config["defineMachine(config)"] --> Validate["Boot Validator\n(events, initial, terminal,\ntargets, disjoint shared)"]
  Validate --> Table["Flat S x E Dispatch Table\n+ Frozen Singleton Results\n+ Symbol.for('brainfsm.internal')"]
  Table --> Core["Pure Core (@core)\ntransition / assert / can /\nvalidEvents / isTerminal"]
  Core --> Runner["createRunner (@runner)\nload -> isOwned -> transition\n-> CAS -> commit log -> effects"]
  Runner <--> Adapter["Host App BrainFsmAdapter\n(Prisma / Supabase / Drizzle / pg)"]
```

Runner single-dispatch lifecycle with pre-transition `isOwned` check, classification reload, and transactional `deferEffects`:

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> NotFound: load() === null
    Loading --> OwnershipLost: isOwned(snap) === false (0 CAS calls)
    Loading --> Evaluating: isOwned ok
    Evaluating --> Blocked: NO_TRANSITION or GUARD_BLOCKED
    Evaluating --> ComparingAndSetting: transition ok
    ComparingAndSetting --> Staged: applied === true and deferEffects set
    ComparingAndSetting --> CommittedInline: applied === true (info log + effects[])
    ComparingAndSetting --> Reloading: applied === false (current or load)
    Reloading --> NotFound: snapshot === null
    Reloading --> OwnershipLost: isOwned(snap) === false
    Reloading --> Evaluating: attempt < maxAttempts
    Reloading --> Conflict: attempt == maxAttempts
    NotFound --> [*]
    Blocked --> [*]
    OwnershipLost --> [*]
    Conflict --> [*]
    Staged --> [*]
    CommittedInline --> [*]
```

### Contracts

**Core Engine (`brainfsm`)**

```ts
export interface ContextMarker<Ctx> { readonly __context?: (ctx: Ctx) => Ctx }
export interface PayloadMarker<P> { readonly __payload: true; readonly __type?: () => P }

export function context<Ctx>(): ContextMarker<Ctx>;
export function payload<P>(): PayloadMarker<P>;

export type EventPayload<EventsMap, E> =
  E extends keyof EventsMap
    ? EventsMap[E] extends PayloadMarker<infer P>
      ? P
      : undefined
    : undefined;

export type PayloadArgs<EventsMap, E> =
  E extends keyof EventsMap
    ? EventsMap[E] extends PayloadMarker<infer P>
      ? [payload: P]
      : []
    : [];

export interface TransitionBranch<State extends string, Event extends string, Ctx, Payload, Effect extends string> {
  readonly to: State;
  readonly guard?: (input: { readonly ctx: Ctx; readonly event: Event; readonly payload: Payload }) => boolean;
  readonly effects?: readonly Effect[];
}

export interface SharedTransitionBlock<
  State extends string,
  EventsMap extends Record<string, PayloadMarker<unknown> | null>,
  Ctx,
  Effect extends string,
> {
  readonly from: readonly NoInfer<State>[];
  readonly on: {
    readonly [E in Extract<keyof EventsMap, string>]?: readonly TransitionBranch<
      NoInfer<State>,
      E,
      NoInfer<Ctx>,
      EventPayload<EventsMap, E>,
      Effect
    >[];
  };
}

export function defineMachine<
  Ctx = Record<string, never>,
  const EventsMap extends Record<string, PayloadMarker<unknown> | null> = Record<string, null>,
  State extends string = never,
  const Effect extends string = never,
  const Terminal extends State = never,
>(config: {
  readonly name: string;
  readonly context?: ContextMarker<Ctx>;
  readonly events: EventsMap;
  readonly initial: NoInfer<State>;
  readonly terminal?: readonly Terminal[];
  readonly transitions: {
    readonly [S in State]: {
      readonly [E in Extract<keyof EventsMap, string>]?: readonly TransitionBranch<
        NoInfer<State>,
        E,
        Ctx,
        EventPayload<EventsMap, E>,
        Effect
      >[];
    };
  };
  readonly shared?: readonly SharedTransitionBlock<State, EventsMap, Ctx, Effect>[];
  readonly correlate?: (ctx: Ctx) => Record<string, unknown>;
}): Machine<State, Extract<keyof EventsMap, string>, Ctx, Effect, Terminal, EventsMap>;

export type TransitionSuccess<State extends string, Event extends string, Effect extends string> = {
  readonly ok: true;
  readonly from: State;
  readonly event: Event;
  readonly to: State;
  readonly effects: readonly Effect[];
};

export type TransitionFailure<State extends string, Event extends string> = {
  readonly ok: false;
  readonly from: State;
  readonly event: Event;
  readonly reason: 'NO_TRANSITION' | 'GUARD_BLOCKED';
};

export type TransitionResult<State extends string, Event extends string, Effect extends string> =
  | TransitionSuccess<State, Event, Effect>
  | TransitionFailure<State, Event>;

export interface Machine<State extends string, Event extends string, Ctx, Effect extends string, Terminal extends State, EventsMap> {
  readonly name: string;
  readonly initial: State;
  readonly states: readonly State[];
  readonly terminal: readonly Terminal[];
  readonly events: readonly Event[];
  transition<E extends Event>(state: State, event: E, ctx: Ctx, ...payload: PayloadArgs<EventsMap, E>): TransitionResult<State, E, Effect>;
  assert<E extends Event>(state: State, event: E, ctx: Ctx, ...payload: PayloadArgs<EventsMap, E>): TransitionSuccess<State, E, Effect>;
  can<E extends Event>(state: State, event: E, ctx: Ctx, ...payload: PayloadArgs<EventsMap, E>): boolean;
  validEvents(state: State, ctx?: Ctx): readonly Event[];
  isTerminal(state: State): state is Terminal;
}

export type AnyMachine = Machine<any, any, any, any, any, any>;
export type MachineState<M> = M extends Machine<infer S, any, any, any, any, any> ? S : never;
export type MachineEvent<M> = M extends Machine<any, infer E, any, any, any, any> ? E : never;
export type MachineCtx<M> = M extends Machine<any, any, infer C, any, any, any> ? C : never;
export type MachineEffect<M> = M extends Machine<any, any, any, infer Ef, any, any> ? Ef : never;
export type MachineEventsMap<M> = M extends Machine<any, any, any, any, any, infer EM> ? EM : never;
```

**Persistence Runner (`brainfsm/runner`)**

```ts
export interface FsmLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface LoadedSnapshot<State extends string, Ctx, Token, Row> {
  readonly state: State;
  readonly ctx: Ctx;
  readonly token?: Token;
  readonly row: Row;
}

export type CasWriteResult<State extends string, Ctx, Token, Row> =
  | { readonly applied: true; readonly row: Row }
  | { readonly applied: false; readonly current?: LoadedSnapshot<State, Ctx, Token, Row> | null };

export interface BrainFsmAdapter<State extends string, Event extends string, Ctx, Effect extends string, Key, Token, Row, EventsMap> {
  load(key: Key): Promise<LoadedSnapshot<State, Ctx, Token, Row> | null>;
  compareAndSet<E extends Event>(input: {
    readonly key: Key;
    readonly from: State;
    readonly to: State;
    readonly token: Token | undefined;
    readonly event: E;
    readonly effects: readonly Effect[];
    readonly ctx: Ctx;
    readonly payload: EventPayload<EventsMap, E>;
    readonly row: Row;
    readonly attempt: number;
  }): Promise<CasWriteResult<State, Ctx, Token, Row>>;
}

export interface EffectFailure<Effect extends string> {
  readonly effect: Effect;
  readonly error: unknown;
}

export type EffectHandler<State extends string, Event extends string, Ctx, Key, Row, EventsMap> = (input: {
  readonly key: Key;
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly ctx: Ctx;
  readonly payload: EventPayload<EventsMap, Event>;
  readonly row: Row;
  readonly attempts: number;
}) => Promise<void> | void;

export type RunnerConfig<M extends AnyMachine, Key, Token, Row> = {
  readonly adapter: BrainFsmAdapter<MachineState<M>, MachineEvent<M>, MachineCtx<M>, MachineEffect<M>, Key, Token, Row, MachineEventsMap<M>>;
  readonly maxAttempts?: number;
  readonly logger?: FsmLogger;
} & ([MachineEffect<M>] extends [never]
  ? { readonly effects?: undefined }
  : { readonly effects: { readonly [K in MachineEffect<M>]: EffectHandler<MachineState<M>, MachineEvent<M>, MachineCtx<M>, Key, Row, MachineEventsMap<M>> } });

export type DispatchOptions<State extends string, Ctx, Token, Row, EventsMap, E> = {
  readonly isOwned?: (snapshot: LoadedSnapshot<State, Ctx, Token, Row>) => boolean;
  readonly deferEffects?: (runPostCommit: () => Promise<void>) => void;
} & (E extends keyof EventsMap
  ? EventsMap[E] extends PayloadMarker<infer P>
    ? { readonly payload: P }
    : { readonly payload?: undefined }
  : { readonly payload?: undefined });

export type DispatchSuccess<State extends string, Event extends string, Effect extends string, Row> = {
  readonly ok: true;
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly effects: readonly Effect[];
  readonly row: Row;
  readonly attempts: number;
  readonly effectErrors: readonly EffectFailure<Effect>[];
};

export type DispatchFailure<State extends string, Event extends string> =
  | { readonly ok: false; readonly reason: 'NOT_FOUND' | 'CONFLICT' | 'OWNERSHIP_LOST'; readonly event: Event; readonly attempts: number }
  | { readonly ok: false; readonly reason: 'NO_TRANSITION' | 'GUARD_BLOCKED'; readonly from: State; readonly event: Event; readonly attempts: number };

export interface Runner<M extends AnyMachine, Key, Token, Row> {
  dispatch<E extends MachineEvent<M>>(
    key: Key,
    event: E,
    ...options: E extends keyof MachineEventsMap<M>
      ? MachineEventsMap<M>[E] extends PayloadMarker<unknown>
        ? [options: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>]
        : [options?: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>]
      : [options?: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>]
  ): Promise<DispatchSuccess<MachineState<M>, E, MachineEffect<M>, Row> | DispatchFailure<MachineState<M>, E>>;
  dispatchOrThrow<E extends MachineEvent<M>>(
    key: Key,
    event: E,
    ...options: E extends keyof MachineEventsMap<M>
      ? MachineEventsMap<M>[E] extends PayloadMarker<unknown>
        ? [options: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>]
        : [options?: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>]
      : [options?: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>]
  ): Promise<DispatchSuccess<MachineState<M>, E, MachineEffect<M>, Row>>;
}

export function createRunner<M extends AnyMachine, Key, Token = undefined, Row = unknown>(
  machine: M,
  config: RunnerConfig<M, Key, Token, Row>,
): Runner<M, Key, Token, Row>;
```

**Graph Verifier and Mermaid (`brainfsm/testing`, `brainfsm/mermaid`)**

```ts
export interface GraphEdge<State extends string, Event extends string, Effect extends string> {
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly branchIndex: number;
  readonly guardName: string | null;
  readonly effects: readonly Effect[];
  readonly shared: boolean;
}

export interface GraphSnapshot<State extends string, Event extends string, Effect extends string> {
  readonly name: string;
  readonly initial: State;
  readonly states: readonly State[];
  readonly terminal: readonly State[];
  readonly events: readonly Event[];
  readonly edges: readonly GraphEdge<State, Event, Effect>[];
}

export interface VerifyMachineOptions<State extends string> {
  readonly allowUnreachable?: readonly State[];
}

export interface GraphViolation {
  readonly kind: 'UNREACHABLE_STATE' | 'TRAP_STATE' | 'SHADOWED_BRANCH' | 'UNUSED_EVENT';
  readonly state?: string;
  readonly event?: string;
  readonly branchIndex?: number;
  readonly message: string;
}

export interface MachineAnalysis<State extends string, Event extends string> {
  readonly machineName: string;
  readonly reachableStates: readonly State[];
  readonly allowedUnreachableStates: readonly State[];
  readonly violations: readonly GraphViolation[];
}

export interface CorrelatedMachinesOptions {
  readonly rootDir: string;
  readonly exclude?: readonly string[];
}

export interface CorrelatedMachinesSummary {
  readonly checkedFiles: number;
  readonly checkedMachines: number;
}

export function analyzeMachine<M extends AnyMachine>(machine: M, options?: VerifyMachineOptions<MachineState<M>>): MachineAnalysis<MachineState<M>, MachineEvent<M>>;
export function verifyMachine<M extends AnyMachine>(machine: M, options?: VerifyMachineOptions<MachineState<M>>): MachineAnalysis<MachineState<M>, MachineEvent<M>>;
export function assertCorrelatedMachines(options: CorrelatedMachinesOptions): Promise<CorrelatedMachinesSummary>;

export function inspectGraph<M extends AnyMachine>(machine: M): GraphSnapshot<MachineState<M>, MachineEvent<M>, MachineEffect<M>>;
export function toMermaid<M extends AnyMachine>(machine: M, options?: { readonly direction?: 'TB' | 'LR' }): string;
```

### Service boundaries

`src/core/` has zero knowledge of async I/O, adapters, loggers, or file systems. `src/runner/` orchestrates async `load` and `compareAndSet` calls against `src/core/` (reading internal `guardError` via `Symbol.for("brainfsm.internal")`), emits correlated telemetry via `safeCorrelate`, and invokes post-commit effect handlers. `src/testing/` and `src/mermaid/` read `[Symbol.for("brainfsm.internal")]` descriptors without mutating machine state.

```mermaid
sequenceDiagram
    actor Caller as Service / Route
    participant Runner as brainfsm/runner
    participant Core as brainfsm (@core)
    participant Adapter as Host BrainFsmAdapter
    participant Effects as Exhaustive EffectMap
    Caller->>Runner: dispatch(key, event, { isOwned, payload, deferEffects })
    Runner->>Adapter: load(key)
    Adapter-->>Runner: { state, ctx, token, row }
    Runner->>Runner: check isOwned(snapshot) before transition
    Runner->>Core: [Symbol.for("brainfsm.internal")].evaluate(...)
    Core-->>Runner: { ok: true, from, to, effects }
    Runner->>Adapter: compareAndSet({ key, from, to, token, effects, attempt })
    Adapter-->>Runner: { applied: true, row: updated }
    Runner->>Effects: run commit log + ordered effects (inline or via deferEffects)
    Runner-->>Caller: { ok: true, from, to, row: updated, effects, attempts, effectErrors }
```

### Replace or coexist

`brainfsm` is a standalone greenfield repository (`BrainGridAI/brainfsm`) with one clean API (`defineMachine`, D4) and a conformance suite proving all `20` existing machine topologies across BrainGrid, Plansmith, and Radial (R11). Outside this repository's goal (`one goal, one branch, one PR`): refactoring `braingrid-app`, `plansmith`, and `radial` to import `brainfsm` happens in separate pull requests in those repositories once `brainfsm` `v0.1.0` releases.

### UI library

no UI surface.

### Events

none. `brainfsm` is an open-source library and emits no product analytics events; structured operational logs route exclusively through the caller's optional `FsmLogger` interface.

### Proof needs

none. All unit, integration, static-lexer, transitive bundle-size, heap/latency, and benchmark checks run locally on Node.js (`KIT_DB=none`, `KIT_E2E=none`) with zero external network calls or cloud credentials.

### Rollout

none. Merging to `dev` publishes no npm artifact; cutting and publishing `v0.1.0` to npm and making `BrainGridAI/brainfsm` public are separate release acts gated on explicit user approval via `/kit-cut-release`.

### Files

modify:

- none (greenfield repository initialized with `LICENSE` at baseline `35a265f`).

create:

- `.kit/kit.env`
- `.kit/kit.sh`
- `.kit/kit.version`
- `orca.yaml`
- `.gitignore`
- `.nvmrc`
- `package.json`
- `pnpm-lock.yaml`
- `pnpm-workspace.yaml`
- `tsconfig.json`
- `tsconfig.build.json`
- `biome.json`
- `commitlint.config.cjs`
- `.husky/pre-commit`
- `.husky/commit-msg`
- `.husky/pre-push`
- `vitest.config.ts`
- `scripts/build.mjs`
- `scripts/bench-report.mjs`
- `scripts/dev-preview.mjs`
- `scripts/preflight.mjs`
- `CLAUDE.md`
- `AGENTS.md`
- `.braingrid/surfaces.md`
- `.braingrid/actors.md`
- `.braingrid/plans/FSM-1.md`
- `src/index.ts`
- `src/core/types.ts`
- `src/core/errors.ts`
- `src/core/correlate.ts`
- `src/core/machine.ts`
- `src/runner/index.ts`
- `src/testing/index.ts`
- `src/mermaid/index.ts`
- `tests/fixtures/production-machines.ts`
- `tests/unit/core-machine.test.ts`
- `tests/unit/correlate-isolation.test.ts`
- `tests/unit/testing-and-mermaid.test.ts`
- `tests/unit/package-and-docs.test.ts`
- `tests/unit/conformance-and-perf.test.ts`
- `tests/integration/runner-cas-concurrency.test.ts`
- `tests/bench/machine.bench.ts`
- `README.md`
- `CHANGELOG.md`
- `docs/changelog.md`
- `docs/architecture.md`
- `docs/adapters.md`
- `docs/comparison.md`

## Record

- Agent: Claude Code. Session ID: grok-brainfsm-v1-plan.
- Build agent: claude. Build session: 10b85ddc-7fe4-495a-bdf5-16677a819214.
- Baseline: origin/dev @ 35a265f949f52d44358e8d1616aa4727ed845e7f fetched 2026-12-06T17:23:44Z.
- Plan review: Codex unavailable
- Proof: a test proves a scenario by its name (`FSM-1 AC5: Adapter-backed Compare-And-Set enforces status, version, deleted-row reloads, adapter errors, and retry bounds`), and an example of an outline by its number (`AC5.2`).
- Inputs checked: blank machine name, missing initial/target state, outgoing edge on terminal state, empty branch array, duplicate shared edge, and `__proto__`/`toString` runtime strings → AC1 · throwing guard before unguarded fallback, false guards, payload events in `validEvents(state, ctx)`, and frozen singleton mutation attempts → AC2, AC3 · all 10 `.code` error classes → AC4 · missing/deleted row (`current: null` vs retry `null`), retry contention up to K2, adapter exceptions, out-of-range `maxAttempts`, pre-load and mid-flight fence rotation (`isOwned`), concurrent double-dispatch, throwing 2nd-of-3 post-commit effects (`effectErrors`/`EffectsFailedError`), and rolled-back `deferEffects` transactions (0 commit logs, 0 effects) → AC5, AC6, AC7, AC8 · isolated states and special-character/keyword names in `toMermaid` → AC10 · unreachable states, `NoInfer` legacy states, 0-exit and self-loop/cycle trap states, shadowed guards, and dead events → AC11 · `/* */` inside strings, JSX apostrophes, regex literals, import aliases, config spreads, `JSON.stringify(ctx)` value leaks, getters, spreads, computed keys, and K3 keys in `assertCorrelatedMachines` and descriptor-safe `safeCorrelate` → AC12, AC14 · cross-tenant (`rival` vs `kernos`) probes and `===` key identity → AC15 · zero runtime deps, `"types": []` Node global/import ban, ESM+CJS interop, and transitive K1 gzipped closure → AC16 · 1M-call K5 latency/heap gate under `--expose-gc` and all 20 production machines conformance → AC17 · live 9-contender latency, heap, and tree-shaken gzipped bundle benchmark harness → AC18 · `tsc --strict` 5-stack adapters + workflow step, 14-dimension 7-family competitor comparison matrix, side-by-side `docs/comparison.md`, 6-case `When not to use` guide, valid links/`#anchor` slugs, and zero em/en dashes or AI-slop words → AC19, AC20.

## Tree

| ID | Title | Touches | Files Δ | New | Needs | Proves | Tags |
|---|---|---|---|---|---|---|---|
| FSM-2 | Developers define and evaluate fast, zero-dependency state machines with safe correlation projections | `.kit/`, `scripts/`, `src/core/`, `src/index.ts`, `tests/unit/` | +32 / ~0 | none | none | AC1, AC2, AC3, AC4, AC9, AC14 | [] |
| FSM-3 | Applications persist atomic state transitions and run post-commit effects across isolated tenants | `src/runner/`, `tests/integration/` | +2 / ~0 | none | FSM-2 | AC5, AC6, AC7, AC8, AC13, AC15 | [auth] |
| FSM-4 | Engineers catch broken state graphs and uncorrelated machines automatically and export live state diagrams | `src/mermaid/`, `src/testing/`, `tests/fixtures/`, `tests/unit/` | +5 / ~0 | none | FSM-2 | AC10, AC11, AC12, AC17 | [] |
| FSM-5 | Developers adopt verified dual-module builds, benchmarked comparisons, and multi-stack adapter guides | `scripts/`, `tests/bench/`, `tests/unit/`, `README.md`, `CHANGELOG.md`, `docs/` | +9 / ~0 | none | FSM-3, FSM-4 | AC16, AC18, AC19, AC20 | [] |

| Item | Owner |
|---|---|
| AC1, AC2, AC3, AC4, AC9, AC14 | FSM-2 |
| AC5, AC6, AC7, AC8, AC13, AC15 | FSM-3 |
| AC10, AC11, AC12, AC17 | FSM-4 |
| AC16, AC18, AC19, AC20 | FSM-5 |
| Surfaces: Core Engine (J1, J2, J3) | FSM-2 |
| Surfaces: Persistence Runner (J2, J5) | FSM-3 |
| Surfaces: Graph Verifier and Mermaid (J3, J4) | FSM-4 |
| Docs and changelog (`README.md`, `CHANGELOG.md`, `docs/*.md`) | FSM-5 |
| Files (`48` `create:` paths, `0` `modify:` paths) | FSM-2 (`32`), FSM-3 (`2`), FSM-4 (`5`), FSM-5 (`9`) |
