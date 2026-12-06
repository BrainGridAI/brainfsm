# Actors

Project: BrainFSM (`BrainGridAI/brainfsm`).

Actors describe responsibilities in a workflow. One person can hold several roles. Plans
reference these definitions and group jobs under the relevant actor.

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

Cannot:

- Trigger side effects or log lines from pure `machine.transition`, `can`, `validEvents`, or
  `isTerminal` calls.
- Execute effect handlers or emit commit log lines on a transition that lost its Compare-And-Set
  write or failed tenant lookup.
- Forge protected logger, tenancy, or engine fields (`organizationId`, `userId`, `_time`, `level`,
  `to`, `from`) through a correlation projection.
- Read or transition another tenant's entity when the adapter scopes keys by tenant.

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

Cannot:

- Bypass `assertCorrelatedMachines` using comments, template strings, inline arrows, object spreads,
  computed keys, or decoy object literals.
- Break a live transition when a correlation projection throws, returns a cycle, or hits a
  throwing getter.
