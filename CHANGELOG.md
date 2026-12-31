# Changelog

All notable changes to `brainfsm` are documented in this file.

## 0.5.0 - 2026-12-31

### Feature

**Battle-test a machine with fast-check in a few lines.** `replayGenerated` and `exploreGenerated` in `@braingrid/brainfsm/testing` take your fast-check arbitraries for the payloads, generate event histories or explorer domains, and run `replay` or `exploreMachine` on each case. On a failure you get the shortest event sequence that leads to it: `replayGenerated` marks it `shortest: true`, or gives the shrunk one when the search hits its limit. Pass fast-check as `fc`: it is an optional peer dependency, and brainfsm still has no runtime dependency.

- **The same failure through the shrink.** The helper keeps the kind of the first failure, and its invariant name or its rule, while fast-check shrinks the case, so a smaller case that fails another way does not replace it. The trace passes no other failure before its last entry.
- **Exactly your cases.** The report holds the seed, the number of cases that ran and a message that lists each entry of the trace. A global fast-check setting adds no case.
- **The core stays the same size.** The core bundle (`dist/index.mjs`) does not grow: it stays at 4,341 B gzipped.

## 0.4.0 - 2026-12-24

### Feature

**Explore a machine over sample inputs, and get each stuck order with an event sequence you can replay.** `exploreMachine` in `@braingrid/brainfsm/testing` runs your real guards and updates from start contexts you choose, with each event and each payload sample you list. It names each deadlock, each state where an order cannot finish, each guard or update fault, each invariant that breaks, each rule that never fired and each state never reached. Each stuck order and each fault comes with the shortest event sequence that `replay` reproduces. Pass the same domain as `explore` to `verifyMachine` to fail the build on any of them.

- **The result holds for your samples only.** A clean result covers the start points and payloads you supplied. Rule coverage shows when the samples never reach a branch.
- **A limit keeps what it found.** A search that leaves a configuration out at `maxConfigurations` (default `10,000`) or `maxDepth` returns `coverage: "bounded"` with every defect it found.
- **Bundle.** No byte added to the core closure.

**Tag the logs of one dispatch, move many rows in one write, and mark settled states.** Pass `logContext` to `dispatch` to add fields such as a tenant or a request id to each log line of that call. The docs show how to move many rows with `transitionAll` and one SQL update. `analyzeMachine`, `verifyMachine` and `exploreMachine` take `settled` states that are valid ends and keep their edges.

- **One runner for every request.** `runner.dispatch(key, event, { logContext: { organizationId, requestId } })` adds those fields to each warning, error and `Transition committed` line of that call, inline or through `deferEffects`. Protected keys are allowed here, because you supply them. The runner reads `logContext` one time with the limits of `correlate` (at most 32 primitive fields), drops a field named like one of its own (`from`, `event`, `to`, `machineName`, `attempts`, `effects`, `error`, `effect`, `rule`, `branch`), and keeps a `logContext` field over a `correlate` field of the same name.
- **A set-based move in the adapters guide.** A sweep such as expiring every overdue order loads the due rows, checks them with `transitionAll`, writes one `UPDATE ... RETURNING id` per pair of states with each row matched to its version, and runs effects and writes logs only for the returned ids after the commit. The worked example runs in the test suite.
- **Settled states with no fake terminal step.** `verifyMachine(machine, { settled: ["CONFIRMED"] })` counts `CONFIRMED` as a valid end for the trap check while it keeps its outgoing edges. Names are checked as `allowUnreachable` checks them. `exploreMachine(machine, { start, settled })` counts a settled state as one that can finish, so it gives no `CANNOT_FINISH`; with `verifyMachine` and `explore`, pass `settled` at the top level.
- **A write-once machine with no events.** `defineMachine` accepts `events: {}` when the machine has one state that is both `initial` and `terminal`, such as an uploaded file stored as processed. The verifier passes it, `exploreMachine` reports one configuration and no issue, `validEvents` returns `[]`, `can` returns `false`, and a runner refuses every `dispatch` as for an undeclared event. Any other machine with no events is still refused: a second state, or an initial state that is not terminal, throws `empty events`.
- **Generate the inputs of your own tests with fast-check.** The testing guide shows how to generate events, payloads and start rows with fast-check in the tests of your app, and run each case through `replay` or `exploreMachine`. When a property fails, fast-check shrinks it to a smaller counterexample, such as the three events that leave a payment unable to capture. brainfsm adds no API for this and does not depend on fast-check. The worked example runs in the test suite.

### Improvement

**A lost write with no current row now says why.** When `compareAndSet` returns `{ applied: false }` with no `current` on the last attempt, the runner loads the row one time and returns `NOT_FOUND`, `OWNERSHIP_LOST` or `CONFLICT`, also at `maxAttempts: 1`. The runner never writes again after that load.

- **Behavior change: one more `load` on that path.** A runner with no `isOwned` makes one more `load` call on that path than in 0.3.0; with `isOwned` it already did. A throw from that load, or a row with a state the machine does not declare, rejects the dispatch as every other load does. The `Transition conflict exhausted` log line now names the state of the loaded row. A miss before the last attempt still reloads and retries as in 0.3.0.

## 0.3.0 - 2026-12-21

### Feature

**A branch can update the context, and new pure helpers replay events, check several records at once and fire state deadlines.** A branch takes an `update` function that returns the next context; `transition` returns it as `nextCtx`, and the runner passes it to `compareAndSet` and to each handler. The new `@braingrid/brainfsm/flow` entrypoint adds `replay`, which folds stored events through a machine with no effect and names the first refusal; `transitionAll`, which checks one event against an order and its lines and gives all successes or the one record that refused; and `deadlines`, which turns "after 30 minutes in `PENDING`, send `TIMEOUT`" into an event your scheduler fires from a time it observed.

- **Breaking for exhaustive `switch` statements.** `TransitionFailureReason`, `DispatchFailureReason` and `BrainFsmErrorCode` have the new member `UPDATE_FAULT`, and `assert` and `dispatchOrThrow` can throw the new `UpdateFaultError`. An update that throws, returns `undefined` or returns a promise gives `UPDATE_FAULT`; the runner then writes nothing, runs no handler and logs one `Transition update fault` record.
- **Breaking: a branch field that is a getter is refused.** `defineMachine` throws `InvalidMachineDefinitionError` when `to`, `guard`, `effects` or `update` of a branch is a getter or a setter. In 0.2.0 a shared block read such a getter one time for all its source states; write the value as a plain property. `defineMachine` now reads each branch field through its property descriptor, so a proxy branch sees one `getOwnPropertyDescriptor` call per field where 0.2.0 made a `has` check and a `get`.
- **Adapters must store `nextCtx`.** `compareAndSet` now gets `nextCtx` beside `ctx`: the value the branch `update` returned, or the loaded `ctx` itself when the branch has none. An adapter that ignores it still commits the state, and loses the update. `DispatchSuccess` and each handler also get `nextCtx`.
- **Key each outbox row on the machine name too.** The docs now key an intent on `[machine.name, key, token, intent.id]`, so two machines with different names that reach the same rule id at the same token never share a key. Give each machine that writes to one outbox its own stable name. An effect that a 0.2.x worker sent before the upgrade keeps its 0.2.x key `[key, token, intent.id]`: store which key form each receipt used, so a retry after the upgrade is not delivered twice.
- **Bundle.** The core closure ceiling is `4,352` B gzipped. The flow entrypoint is not in it.

## 0.2.0 - 2026-12-21

### Feature

**Every transition says which rule decided it, or exactly why it did not happen.** `transition`, `assert` and `dispatch` now tell a refusal from a fault: `GUARD_FAULT` (a guard threw or returned a value that is not a boolean, with the error as `cause`), `MISSING_PAYLOAD`, `UNKNOWN_STATE` and `UNKNOWN_EVENT` join `NO_TRANSITION` and `GUARD_BLOCKED`. Each success carries the `rule` it took, and each guard refusal lists the rules it `refused`. Effects can be typed intents with data and an id for idempotent handlers.

- **Breaking: a guard that throws or returns a value that is not a boolean now gives `GUARD_FAULT`.** `assert` and `dispatchOrThrow` throw `GuardFaultError`, not `GuardBlockedError`. The result carries the `rule`, the `branch` index and the error as `cause`. A guard must return a boolean. If it returns a promise, the core marks the promise handled so a rejection does not stop the process: it sets a `constructor` property on the returned value for a moment and then restores it, and a proxy that refuses the restore keeps the property. A frozen promise whose `constructor` lookup throws cannot be marked handled, so return a boolean from each guard.
- **Breaking: a payload event called with no payload now fails with `MISSING_PAYLOAD`.** In `0.1.x` `transition` could succeed, and `dispatch` threw `InvalidRunnerConfigError` for a missing option but accepted `undefined`; now `dispatch` rejects with `MissingPayloadError` in both cases. A `payload<undefined>()` event must become `payload<null>()`, and its callers send `null`.
- **Breaking: an unknown state or event now gives `UNKNOWN_STATE` or `UNKNOWN_EVENT`.** `assert` throws `UnknownStateError` or `UnknownEventError`, not `NoTransitionError`. A stored row with an undeclared state makes `dispatch` reject with `UnknownStateError`, not `TypeError`, and `dispatch` with an undeclared event rejects with `UnknownEventError` before it reads the row.
- **Breaking for exhaustive `switch` statements, fixtures and branch `id` fields.** `TransitionFailureReason`, `DispatchFailureReason` and `BrainFsmErrorCode` have new members, results and `inspectGraph` edges have new fields, and `TransitionBranch.effects` accepts objects. `defineMachine` now checks a branch `id`, the scanner refuses a `correlate` that returns `rule` or `branch`, and the runner drops those two keys from the correlation fields of its log records.
- **Name a branch with `id`.** A branch `id` keeps its rule id when you reorder branches. Without one, the rule id is `<state>:<event>:<index>`.
- **List an effect as `{ type, data }`.** The result adds `intents`, the adapter gets them in `compareAndSet` to write an outbox in the same transaction, and each handler gets its `intent` and the replaced `token`.

## 0.1.1 - 2026-12-10

### Fix

- **README logo renders on npm.** The package now ships `docs/assets/logo.png` and `docs/assets/logo.svg`, and the README loads the logo from the published package, so it shows on npmjs.com and GitHub.

## 0.1.0 - 2026-12-06

### Feature

**Define, verify, and run fast TypeScript state machines with `brainfsm`.** Install `@braingrid/brainfsm` from npm (`0` runtime dependencies, `2,324` B tree-shaken gzip, `3,065` B bundled ESM closure, `3,067` B `dist/` closure, budget `<= 3,072` B) to run one pure state machine across React client components, Edge handlers, and backend services while keeping database queries in your own app adapter.

- **Constant-time transitions with conditional branch arrays.** Declare initial and terminal states, shared multi-state edges, typed event payloads, and ordered guarded branches with `defineMachine`, resolved through a flat integer table with frozen pre-built results.
- **Atomic Compare-And-Set runner and post-commit effects.** Plug Prisma, Supabase, Drizzle, `pg`, or `node:sqlite` into `@braingrid/brainfsm/runner` (`load` and `compareAndSet`) to check ownership fences before writes, run compile-time-checked effects only after the write commits, and stage multi-machine transactions with `deferEffects`.
- **Static trap-state checks and Mermaid diagrams.** Catch unreachable states, dead-end trap states, shadowed guards, and missing or leaky log correlation in CI with `@braingrid/brainfsm/testing`, and export valid `stateDiagram-v2` charts from live code with `@braingrid/brainfsm/mermaid`.
