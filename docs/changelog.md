# BrainFSM Changelog

Release history for `brainfsm`. [CHANGELOG.md](../CHANGELOG.md) at the repository root ships in npm tarballs.

## 0.2.0 (2026-12-21)

**Feature: Every transition says which rule decided it, or exactly why it did not happen.** `transition`, `assert` and `dispatch` now tell a refusal from a fault: `GUARD_FAULT` (a guard threw or returned a value that is not a boolean, with the error as `cause`), `MISSING_PAYLOAD`, `UNKNOWN_STATE` and `UNKNOWN_EVENT` join `NO_TRANSITION` and `GUARD_BLOCKED`. Each success carries the `rule` it took, and each guard refusal lists the rules it `refused`. Effects can be typed intents with data and an id for idempotent handlers.

- **Breaking: a guard that throws or returns a value that is not a boolean now gives `GUARD_FAULT`.** `assert` and `dispatchOrThrow` throw `GuardFaultError`, not `GuardBlockedError`. The result carries the `rule`, the `branch` index and the error as `cause`. A guard must return a boolean. If it returns a promise, the core marks the promise handled so a rejection does not stop the process: it sets a `constructor` property on the returned value for a moment and then restores it, and a proxy that refuses the restore keeps the property. A frozen promise whose `constructor` lookup throws cannot be marked handled, so return a boolean from each guard.
- **Breaking: a payload event called with no payload now fails with `MISSING_PAYLOAD`.** In `0.1.x` `transition` could succeed, and `dispatch` threw `InvalidRunnerConfigError` for a missing option but accepted `undefined`; now `dispatch` rejects with `MissingPayloadError` in both cases. A `payload<undefined>()` event must become `payload<null>()`, and its callers send `null`.
- **Breaking: an unknown state or event now gives `UNKNOWN_STATE` or `UNKNOWN_EVENT`.** `assert` throws `UnknownStateError` or `UnknownEventError`, not `NoTransitionError`. A stored row with an undeclared state makes `dispatch` reject with `UnknownStateError`, not `TypeError`, and `dispatch` with an undeclared event rejects with `UnknownEventError` before it reads the row.
- **Breaking for exhaustive `switch` statements, fixtures and branch `id` fields.** `TransitionFailureReason`, `DispatchFailureReason` and `BrainFsmErrorCode` have new members, results and `inspectGraph` edges have new fields, and `TransitionBranch.effects` accepts objects. `defineMachine` now checks a branch `id`, the scanner refuses a `correlate` that returns `rule` or `branch`, and the runner drops those two keys from the correlation fields of its log records.
- **Name a branch with `id`.** A branch `id` keeps its rule id when you reorder branches. Without one, the rule id is `<state>:<event>:<index>`.
- **List an effect as `{ type, data }`.** The result adds `intents`, the adapter gets them in `compareAndSet` to write an outbox in the same transaction, and each handler gets its `intent` and the replaced `token`.

## 0.1.1 (2026-12-10)

**Fix: README logo renders on npm.** The package now ships `docs/assets/logo.png` and `docs/assets/logo.svg`, and the README loads the logo from the published package, so it shows on npmjs.com and GitHub.

## 0.1.0 (2026-12-06)

**Feature: Define, verify, and run fast TypeScript state machines with `brainfsm`.** Install `@braingrid/brainfsm` from npm (`0` runtime dependencies, `2,324` B tree-shaken gzip, `3,065` B bundled ESM closure, `3,067` B `dist/` closure, budget `<= 3,072` B) to run one pure state machine across React client components, Edge handlers, and backend services while keeping database queries in your own app adapter.

- **Constant-time transitions with conditional branch arrays.** Declare initial and terminal states, shared multi-state edges, typed event payloads, and ordered guarded branches with `defineMachine`, resolved through a flat integer table with frozen pre-built results.
- **Atomic Compare-And-Set runner and post-commit effects.** Plug Prisma, Supabase, Drizzle, `pg`, or `node:sqlite` into `@braingrid/brainfsm/runner` (`load` and `compareAndSet`) to check ownership fences before writes, run compile-time-checked effects only after the write commits, and stage multi-machine transactions with `deferEffects`.
- **Static trap-state checks and Mermaid diagrams.** Catch unreachable states, dead-end trap states, shadowed guards, and missing or leaky log correlation in CI with `@braingrid/brainfsm/testing`, and export valid `stateDiagram-v2` charts from live code with `@braingrid/brainfsm/mermaid`.
