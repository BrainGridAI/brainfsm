# Architecture

`brainfsm` separates pure state-machine evaluation from database persistence across five tree-shakeable entrypoints:

| Subpath | Environment | Purpose |
| --- | --- | --- |
| `@braingrid/brainfsm` | Browser, Edge, Node (`"types": []`) | `defineMachine`, `context`, `payload`, `BrainFsmError` hierarchy |
| `@braingrid/brainfsm/runner` | Browser, Edge, Node (`"types": []`) | `createRunner` Compare-And-Set engine, `isOwned` fences, `deferEffects` |
| `@braingrid/brainfsm/mermaid` | Browser, Edge, Node (`"types": []`) | `inspectGraph` and `toMermaid` `stateDiagram-v2` renderer |
| `@braingrid/brainfsm/flow` | Browser, Edge, Node (`"types": []`) | `replay`, `subject`, `transitionAll`, `deadlines`: pure functions over a machine, with no storage, no clock and no logger |
| `@braingrid/brainfsm/testing` | Node CI & unit suites | `analyzeMachine`, `verifyMachine`, `scanCorrelatedMachines`, `assertCorrelatedMachines` |

The flow entrypoint reads a machine that `defineMachine` made through its public `transition` and `validEvents`, and through the registry data that the core checks for it: the declared states (`replay` and `deadlines`), the terminal states and whether an event takes a payload (`deadlines`). It is not in the core closure and costs the core nothing. `replay` reads the list's `length` one time and each entry when it gets to it; `transitionAll` copies its list once and stops at the first refusal; `deadlines` keeps frozen copies of its entries and never reads a clock.

See [README.md](../README.md) for quickstart usage, [docs/adapters.md](./adapters.md) for database adapter contracts, and [docs/comparison.md](./comparison.md) for benchmarks and side-by-side comparisons.

## Flat S * E Dispatch Table

At `defineMachine` boot time, `brainfsm` compiles the state graph once into flat integer-indexed structures:

1. States in `Object.keys(config.transitions)` map to contiguous indices `0 .. S - 1` via a private null-prototype dictionary (`Object.create(null)`).
2. Events in `Object.keys(config.events)` map to contiguous indices `0 .. E - 1` via a private null-prototype dictionary (`Object.create(null)`).
3. Four flat arrays of length `S * E` (`unconditionalCells` for direct single-branch hits, `cells` for guarded branch lists, `failCells` for pre-allocated failure singletons, and `missCells` for the pre-allocated `MISSING_PAYLOAD` result of each payload event) store compiled dispatch entries for cell `(sIdx * E + eIdx)`, installing state-local `transitions[state][event]` rules and expanding `shared` rules while throwing `InvalidMachineDefinitionError` on any duplicate `(state, event)` overlap.
4. Every `(state, event, branchIndex)` triple pre-allocates one deeply frozen `TransitionSuccess` singleton `{ ok: true, from, to, event, rule, effects, intents }` at boot. The rule id is `<state>:<event>:<id or index>`, with `\` and `:` in a state or event name escaped by `\`, so two different branches never share a rule id. `defineMachine` reads a branch `id` through `Object.getOwnPropertyDescriptor`, refuses an accessor, and refuses an id that does not match `^[A-Za-z_][A-Za-z0-9_.-]{0,63}$` or that repeats in one cell.
5. Each effect entry becomes one frozen intent `{ type, id, data? }` with the id `<rule>#<position>`. The data is deep-copied into frozen plain objects and arrays, and a value that repeats is copied one time; `defineMachine` refuses a cycle, a number that is not finite, an array hole, a symbol, an accessor, an object property that is not enumerable and an object that is not plain. The copy keeps its own stack, so data of any depth is copied. A shared block reads each branch one time for all its source states.
6. Guarded cells pre-allocate frozen `GUARD_BLOCKED` `TransitionFailure` singletons (with the `refused` rule ids) in `failCells` at boot, empty cells pre-allocate frozen `NO_TRANSITION` `TransitionFailure` singletons in `failCells` at boot, and every state `0 .. S - 1` pre-allocates a frozen `validEvents` tuple.

At runtime, an unguarded `machine.transition(state, event, ctx, payload)` call performs:

1. `stateLookup[state]` (`O(1)` null-prototype dictionary read). A miss returns a new frozen `UNKNOWN_STATE` result.
2. `eventLookup[event]` (`O(1)` null-prototype dictionary read). A miss returns a new frozen `UNKNOWN_EVENT` result.
3. When `payload` is `undefined`, `missCells[sIdx * E + eIdx]` (`O(1)` dense array read). A hit returns the frozen `MISSING_PAYLOAD` result, before any guard runs.
4. `unconditionalCells[sIdx * E + eIdx]` (`O(1)` dense array read).
5. Return `direct` (pre-frozen singleton, `0` heap allocations on the hot path).

When a cell has multiple guarded branches, `brainfsm` evaluates `branch.guard({ ctx, event, payload })` in declaration order and picks the first branch returning `true`. If a guard throws an exception or returns a value that is not a boolean, evaluation stops at once without running later fallback guards and returns a new frozen `{ ok: false, reason: "GUARD_FAULT", from, event, rule, branch, cause }`. A returned promise is marked handled, so its rejection does not stop the process. The exception is a promise whose `constructor` cannot be redefined (for example a frozen one) and whose `then` fails before it attaches a handler: its `constructor` or species lookup throws or gives a value that is not a constructor, or its species constructor fails when `then` calls it: it throws, or it does not give `then` callable resolve and reject functions. No code can mark that promise handled. When every guard returns `false`, the cell returns its frozen `GUARD_BLOCKED` singleton. `assert` maps each reason to its error class, and the runner logs a fault as `Transition guard fault` at `error` level.

The full check order is state, event, edge, payload, guards, then `update`. A branch with an `update` is never in `unconditionalCells`, so the core calls `branch.update({ ctx, event, payload })` with the same frozen input after the branch's guard returned `true`, or at once when it has no guard, and returns a new frozen `{ ...result, nextCtx }`. A branch with no `update` keeps the pre-frozen result and its zero allocations. If the update throws, returns `undefined` or returns a native promise (or the `instanceof Promise` test itself throws, as on a revoked proxy), evaluation stops at that branch with `{ ok: false, reason: "UPDATE_FAULT", from, event, rule, branch, cause }`. A returned promise is marked handled with the same limits as a guard's: a promise whose `constructor` cannot be replaced, and whose `then` fails before it attaches a handler (a `constructor` or species lookup that throws or gives a value that is not a constructor, or a species constructor that throws or gives no callable resolve and reject functions), cannot be marked handled, and a value that only inherits from `Promise.prototype` has no rejection to handle. The core never copies, freezes or checks the value an update returns, so an update must be a pure, synchronous function that returns a new object; one that changes `ctx` in place breaks replay.

`defineMachine` reads the branch fields `to`, `guard`, `effects` and `update` through their own property descriptors, one time per branch declaration, and refuses an own accessor (a getter or a setter) on any of them with `InvalidMachineDefinitionError`. A shared block therefore gives every source state the same branch, and a proxy branch sees one `getOwnPropertyDescriptor` call per field.

The compiled layout:

```text
State index s in [0..S-1]      Event index e in [0..E-1]
        |                                |
        +------> cell = s * E + e <------+
                        |
                        v
        cells[cell]: Frozen Branch[]
          [0] { guard?: fn, update?: fn, result: Frozen<{ ok: true, from, to, event, rule, effects, intents }> }
          [1] { guard?: undefined, result: Frozen<{ ok: true, ... }> }
```

## Strict TypeScript Inference and NoInfer

`defineMachine` uses four design choices to catch graph mistakes at compile time without forcing manual generic annotations:

1. **`context<T>()` and `payload<P>()` phantom carriers.** Callers declare `context: context<RunRow>()` and `events: { CLAIMED: payload<{ workerId: string }>(), CANCEL: null }` without passing runtime dummy values.
2. **Single-source `State` inference.** `State` infers strictly from `keyof transitions`. Wrapping `initial`, `to`, and `shared[i].from` in TypeScript 5.4+ `NoInfer<State>` prevents a typo such as `to: "COMPELTED"` from widening the `State` union instead of failing type-check.
3. **Deprecated database state support.** Because `State` comes from `keyof transitions`, a legacy status column value (`LEGACY_ACTIVE: {}`) with `0` incoming transitions compiles cleanly without casts and passes `verifyMachine(machine, { allowUnreachable: ["LEGACY_ACTIVE"] })`.
4. **Payload optionality.** `PayloadArgs<EventsMap, Ev>` resolves to `[]` when `EventsMap[Ev]` is `null` and `[payload: P]` when `EventsMap[Ev]` is `PayloadMarker<P>`, while `isTerminal(state)` narrows `state` to `Terminal`.

## Cross-Module Symbol Boundary

`brainfsm` ships dual ESM (`.mjs` + `.d.mts`) and CommonJS (`.cjs` + `.d.cts`) artifacts. If a Next.js or monorepo build loads `brainfsm` via ESM and a CJS helper loads `@braingrid/brainfsm/runner` via `require()`, `WeakMap` registries or `instanceof` checks across separate module graphs can fail when duplicated.

`brainfsm` avoids module-local `WeakMap` state by attaching compiled graph metadata (`correlate`, `edges`, and `evaluate`) onto non-configurable, non-writable `Symbol.for("brainfsm.internal")` descriptors (`Object.getOwnPropertyDescriptor`, never invoking `Proxy` `get` traps) and registering each frozen `defineMachine` instance in a shared non-writable, non-configurable `WeakSet` at `globalThis[Symbol.for("brainfsm.internal")]` (also pinned onto `defineMachine[Symbol.for("brainfsm.internal")]` so same-graph `verifyMachine` shares the `WeakSet` even if `globalThis` is frozen before import; cross-graph ESM-to-CJS brand sharing requires an extensible `globalThis` when `brainfsm` first loads). Global symbol keys resolve identically across ESM and CJS module graphs inside one trusted V8 isolate (this brand guards against accidental structural or cross-format confusion rather than acting as an intra-process capability boundary against arbitrary JavaScript execution in the same isolate, and `unwrapDefinedMachine` re-verifies structural, immutability, and topology invariants before accepting any machine), while `assertCorrelatedMachines` rejects source-level references to `"brainfsm.internal"` inside `rootDir`. When catching thrown errors across mixed ESM and CJS packages, prefer discriminating on the stable `err.code` (`BrainFsmErrorCode`) string property in addition to `instanceof`.

## Commit-Only Telemetry

Pure `machine.transition` and `machine.assert` calls emit zero log lines because an in-memory transition check has not persisted anything. Logging `"Transitioned QUEUED -> DISPATCHING"` before a database Compare-And-Set write creates phantom transition records whenever two workers race and one loses the CAS check.

Only `@braingrid/brainfsm/runner` emits transition telemetry:

- **`info` (`[<name>] Transition committed: <from> ->(<event>)-> <to>`, plus `[<name>] NoTransition from "<from>" on "<event>"` on retry attempts `> 1`)**: commit log emitted only after `adapter.compareAndSet` returns `{ applied: true }`. When `deferEffects` is supplied, this log line is staged inside the deferred callback alongside post-commit effects, so rolling back an outer SQL transaction emits `0` commit logs.
- **`warn` (`[<name>] NoTransition from "<from>" on "<event>"` on attempt `1`, `[<name>] Guard blocked from "<from>" on "<event>"`, `[<name>] Ownership lost on "<event>"`, `[<name>] Ownership check threw`, `[<name>] Retryable CAS contention on "<event>"`, `[<name>] Transition conflict exhausted`, `[<name>] deferEffects registration failed after CAS write`)**: emitted for rejected transitions, lost fences, throwing `isOwned` predicates, CAS retry contention, exhausted CAS retries, and `deferEffects` registration faults. `Guard blocked` means every guard returned `false`; it carries no error.
- **`error` (`[<name>] Transition guard fault`, `[<name>] Transition update fault`, `[<name>] Adapter failed`, `[<name>] Effect failed: <effect>`)**: emitted only when a guard throws or returns a value that is not a boolean, or a branch `update` faults (each with `rule`, `branch`, `attempts` and `error`, and no field of the context, the next context or the payload), an adapter call throws, or a post-commit effect handler fails. An update fault calls `compareAndSet` zero times on its attempt and runs no handler.

## Descriptor-Safe Correlation Isolation

Every runner log payload merges `safeCorrelate(correlate, ctx)` behind fixed correlation rules:

1. **No getter execution.** `safeCorrelate` iterates `Object.keys(raw)` up to `K4` (`32` kept properties) and inspects `Object.getOwnPropertyDescriptor(raw, key)`. Accessor descriptors (`get` / `set`) are skipped without invoking the getter.
2. **Protected and prototype key stripping (`K3` + `Object.prototype` + runner envelope).** `safeCorrelate` drops any key in the `21` reserved tenancy, envelope, and engine keys (`requestId`, `route`, `method`, `action`, `userId`, `organizationId`, `clientAgent`, `timestamp`, `level`, `message`, `component`, `service`, `env`, `_time`, `from`, `event`, `to`, `machineName`, `effects`, `guardError`, `attempts`) or `Object.getOwnPropertyNames(Object.prototype)` (`__proto__`, `constructor`, `toString`, `valueOf`, `hasOwnProperty`, and legacy accessor methods), while `createRunner` and `assertCorrelatedMachines` additionally reserve `error`, `effect`, `rule` and `branch` (the runner's own record fields, so a correlation field never replaces them; pick other names for your own fields) before spreading onto `{}` via `CreateDataProperty` so row data cannot forge tenant fields, spoof error alerts, or trigger `Object.prototype` setters.
3. **Flat JSON primitives only.** Only `string`, finite `number` (`Number.isFinite`), `boolean`, and `null` values are copied onto a fresh shallow object (`{}`). Objects, arrays, functions, symbols, `undefined`, `BigInt`, `NaN`, and `Infinity` are dropped without calling `JSON.stringify`.
4. **Static source enforcement.** In CI, `assertCorrelatedMachines({ rootDir, include, exclude })` lexes `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and `.cjs` files by default, resolves relative, `tsconfig.json` (`paths`, `extends` arrays, composite `references`), `jsconfig.json`, and `package.json#imports` module graphs, fails closed on broken configs, unterminated strings, or unlinked workspace packages, and verifies that every first-party machine module, reachable local/workspace helper, and direct `brainfsm` wrapper passes an exported named projection returning static member-access keys free of `K3` and `Object.prototype` collisions (third-party `node_modules` internals are outside static R7 source scope).

5. **Host fields per dispatch (`logContext`).** A `dispatch` call can pass `logContext`. The runner reads it one time when the call starts, with the limits of rules 1 and 3, and drops a key that is empty, holds a non-ASCII character, or names a runner field (`from`, `event`, `to`, `machineName`, `attempts`, `effects`, `error`, `effect`, `rule`, `branch`) once its control characters are replaced and it is trimmed. It does not apply rule 2's protected keys: the host supplies these fields, not the row, so `organizationId` or `requestId` is kept. Each log line of that call is built in this order: the host fields, then the correlation fields (a correlation field with the name of a host field is dropped), then `machineName` and the runner's own fields. The log key cleaner keeps the first key of each cleaned name and gives a later one a `#<n>` suffix, so a host field keeps its name and a runner field always wins.

## Static Graph Verification

`verifyMachine(machine)` in `@braingrid/brainfsm/testing` runs in CI and throws `MachineVerificationError` on `4` kinds of graph defect. `analyzeMachine(machine)` returns the same violations as data.

1. **`UNREACHABLE_STATE`.** A forward BFS from `initial` never reaches the state. List deprecated database values in `allowUnreachable` to accept them.
2. **`TRAP_STATE`.** When the machine declares `terminal` states, a reverse BFS from them finds every state with a path to completion, and any other non-terminal state fails. This catches zero-edge states, self-loop-only `RUNNING -> RUNNING` traps, and closed `A <-> B` cycles. Without `terminal` states, a state fails when it has no edge to another state. A state in `settled` counts as a valid end for this check: it seeds the reverse BFS beside the terminal states, or needs no edge to another state, and it keeps its edges.
3. **`SHADOWED_BRANCH`.** An unguarded branch wins every time on its `(state, event)` pair, so any branch after it never runs. The common case is a guarded retry branch placed after an unguarded fallback.
4. **`UNUSED_EVENT`.** A declared event has `0` transitions.

The graph check reads edges and never calls a guard, so it cannot see an order that a guard refuses in every context that reaches it. `exploreMachine` in the same entrypoint runs the real guards and updates over a sample domain: start contexts and payload samples you give. It keys each configuration on its state and a canonical form of its context (sorted keys, `-0` kept apart from `0`), keeps one parent link per configuration, and rebuilds a trace only for a defect it reports. A search that stops at `maxConfigurations` (default `10,000`) or `maxDepth` returns `coverage: "bounded"` with every defect it found, and reports no absence. The rules are in [docs/testing.md](./testing.md#explore-a-machine-over-sample-inputs-exploremachine).

## How brainfsm tests itself

This section is for contributors. The tests below check the library, not your machine.

Beside the hand-written tests, the test suite generates machines with [fast-check](https://fast-check.dev), a devDependency of this repository. The published package lists it as an optional peer dependency and calls it only through the `fc` that a developer passes to `replayGenerated` and `exploreGenerated`. `tests/unit/generated-machines.ts` draws a machine as data: `2` to `4` states, `1` to `3` events with or without a payload, own cells and `shared` blocks, and guards, updates and effects from closed tables. It also holds the reference: a plain scan of the branch lists in order, which never reads the compiled table.

- `tests/unit/core-differential.test.ts` compares each `machine.transition` step with the reference: the rule or the reason, the next state, the next context and the effect order. It covers own and shared cells, a missing payload, guards that are all false, a guard that throws before an unguarded fallback, and an update that fails. It also checks that `replay` equals the steps one by one.
- `tests/unit/explore-generated.test.ts` runs `exploreMachine` on the same machines. Every trace of every issue must replay to its issue, and every stuck configuration that a brute-force search of sequences up to `5` inputs finds must be a reported `DEADLOCK`.

Each property runs `200` cases on a new seed. A failure prints the seed and the shrunk counterexample:

```text
Property failed after 1 tests
{ seed: 1439920357, path: "0:0:0:0:0:0", endOnFailure: true }
Counterexample: [{"states":2,"payloadEvents":[false],"terminal":[],"own":[],"shared":[]}]
```

To rerun that case, pass `{ seed, path }` from the output to the `fc.assert` call of the test.

## Why the Engine Runs on the Calling Thread

1. **Pure V8 table lookup costs `13.84` ns (measured on `0.1.1`).** Crossing a Node N-API boundary with JS object and string marshaling costs an estimated tens to hundreds of nanoseconds before Rust runs one instruction (not measured here). Native `.node` binaries also cannot ship inside React `'use client'` or Edge bundles.
2. **Cross-thread IPC costs `12,921.53` ns per step.** Passing `{ state, event, synthAttempts }` over `MessageChannel` (`postMessage` structured clone + event-loop wake-up) across the `5`-step `researchRun` lifecycle is **`933.6x` slower** than evaluating the transition inline on the calling V8 thread.
3. **Database I/O (`0.5 to 5` ms) dominates entity lifecycles.** Atomic SQL Compare-And-Set (`WHERE status = $1 AND version = $2`) enforces concurrency correctness across pods and threads.
