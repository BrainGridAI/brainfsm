# Actors

Project: BrainFSM (`BrainGridAI/brainfsm`).

Actors describe responsibilities in a workflow. One person can hold several roles. Each plan
references these definitions and groups jobs under the relevant actor.

An AI agent or automated worker that invokes `brainfsm` or `brainfsm/runner` acts through a
surface (`@core`, `@runner`, `@tooling`) on behalf of the host application, never as an actor.

## Application Developer

ID: `developer`

Defines domain state machines with `brainfsm` across browser UI components, Edge handlers, and
backend services; implements a tenant-scoped `BrainFsmAdapter` (`load` and `compareAndSet`) in the
host application; wires `createRunner` to commit transitions atomically and execute exhaustive
post-commit effect handlers; and exports state diagrams for documentation and debug views.

Can:

- Define strongly typed machines (`defineMachine`) with initial and terminal states, ordered
  guarded branch arrays, inline `shared` multi-source rules, typed effect tags, and per-event
  payloads.
- Probe `can`, `validEvents`, and `isTerminal` synchronously in UI and Edge code with zero logging
  and zero heap allocation on pre-computed paths.
- Execute atomic Compare-And-Set transitions (`dispatch` and `dispatchOrThrow`) through an
  app-owned `BrainFsmAdapter` using status, version, or monotonic fence tokens, with post-commit or
  deferred effect execution (`deferEffects`).
- Render deterministic `stateDiagram-v2` diagrams and inspect graph metadata via `brainfsm/mermaid`.

Boundaries:

- Pure `machine.transition`, `can`, `validEvents`, and `isTerminal` calls remain side-effect-free
  and silent.
- Effect handlers and commit log entries run only after `compareAndSet` succeeds on the tenant-scoped
  row.
- Reserved tenancy, envelope, and engine fields (`organizationId`, `userId`, `_time`, `level`, `to`,
  `from`) stay owned by the host logger and runner envelope.
- Tenant isolation stays enforced at the adapter key boundary.

## Quality and Operations Engineer

ID: `operator`

Enforces structural graph invariants and telemetry correlation rules in continuous integration and
investigates live production state transitions from structured log records.

Can:

- Run `verifyMachine` in unit tests to fail builds on unreachable states, non-terminal trap states
  with no path to completion, shadowed branches after an unguarded branch, or unused events.
- Run `assertCorrelatedMachines` over a TypeScript codebase to require a named exported plain-object
  correlation projection on every `defineMachine` call site outside tests.
- Trace individual entity lifecycles in production logs via correlated commit, conflict, no-edge,
  and guard-blocked records without phantom commit entries from lost Compare-And-Set attempts.

Boundaries:

- `assertCorrelatedMachines` fails closed on comments, template strings, inline arrows, object
  spreads, computed keys, and decoy object literals.
- `safeCorrelate` isolates live transitions from throwing correlation functions, cyclic objects, and
  accessor getters.

## Maintainer

ID: `maintainer`

Changes the `brainfsm` repository itself: opens pull requests into `dev`, writes the release note
of each change a developer can see, and cuts releases to npm.

Can:

- Add a release note as one file in `changelog/entries/`.
- Preview unreleased entries with `pnpm changelog preview`, and in a version pull request run
  `pnpm changelog release <version>`, the one step that changes `CHANGELOG.md` and
  `docs/changelog.md`.

Boundaries:

- Never edits `CHANGELOG.md` or `docs/changelog.md` by hand; `pnpm changelog check` fails a pull
  request that does.
