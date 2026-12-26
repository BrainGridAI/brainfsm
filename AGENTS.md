# AGENTS.md: BrainFSM (BrainGridAI/brainfsm)

<!-- kit:note start -->
## The kit
This repository is on the kit. `kit --help` lists what the kit does. Start a piece of work with
`/kit-plan`. A merge goes through `kit merge` and needs the user's approval. `kit status` says
when the kit is off here. The kit's config is `.kit/kit.env`.
<!-- kit:note end -->

**Index of entrypoints and expensive production mistakes.** It records where each
subsystem starts and the rules whose violation passes unit tests yet breaks production.
Everything else lives in the code. If the code contradicts something here, the code wins. Fix
this file with it.

## Coordinates

| | |
|---|---|
| Repo | `BrainGridAI/brainfsm` |
| Tracker | radial.build, workspace `braingrid`, team **`FSM`** |
| Package | npm `@braingrid/brainfsm` (public; subpaths `/runner`, `/testing`, `/mermaid`, `/flow`). The scanner reads the name from `BRAINFSM_PACKAGE_NAME` in `src/testing/scanner-rules.ts` |

Root `orca.yaml` calls the shared kit for setup and archive and waits for setup before agent startup.
Provisioning runs through `.kit/kit.sh` and `.kit/kit.env`; read failures in `.kit/state/kit-errors.log` (`.context/kit-errors.log` in an old checkout that has `.context` and no `.kit/state`).

## The product

BrainFSM (`brainfsm`) is an open-source (`MIT`), zero-runtime-dependency TypeScript finite state
machine engine, adapter-based Compare-And-Set persistence runner, static graph verifier, and
Mermaid diagram exporter for browser, Edge, and Node applications.

Ontology: a machine is defined once with `defineMachine` (`State`, `Event`, `Ctx`, `Effect`,
`PayloadMap`), compiled at creation into a flat `S * E` integer dispatch table, and persisted only
through a host application's `BrainFsmAdapter` (`load` and `compareAndSet`) inside `brainfsm/runner`.
Database schemas, SQL queries, and ORM clients stay in the host application, never in `brainfsm`.

## Stack

TypeScript 5.9 (`Node >= 22`), `pnpm` 12, Biome, Vitest (`unit` + `integration` + `bench`), and
dual ESM (`.mjs` + `.d.mts`) / CommonJS (`.cjs` + `.d.cts`) build output under `dist/`.

## Where things live

| Area | Start at |
|---|---|
| Pure machine compiler, dispatch table, errors, `safeCorrelate` | `src/core/` and `src/index.ts` |
| Adapter-based CAS retry runner, `isOwned` fence check, `deferEffects` | `src/runner/index.ts` |
| Graph verifier (`verifyMachine`), explorer over sample inputs (`explore.ts`), TS lexer (`lex.ts`), and correlation scanner (`correlate-scanner.ts`, `scanner-*.ts`) | `src/testing/` |
| Generated tests of the core and the explorer (fast-check, development only) | `tests/unit/generated-machines.ts` |
| Flow entrypoint (`replay`, `subject`, `transitionAll`, `deadlines`): pure functions over a defined machine, no storage, clock or logger | `src/flow/index.ts` |
| Mermaid `stateDiagram-v2` exporter and `inspectGraph` | `src/mermaid/index.ts` |
| Unit, SQLite CAS concurrency integration, and V8 microbenchmarks | `tests/unit/`, `tests/integration/`, `tests/bench/` |
| Customer changelog: one typed file per entry; `CHANGELOG.md` and `docs/changelog.md` are generated, list released versions only, and change only in a version pull request (`pnpm changelog release <version>`) | `changelog/entries/`, how to add one: [changelog/README.md](changelog/README.md) |

## Non-negotiables

### Isomorphic purity and bundle ceiling
- Zero runtime `dependencies` in `package.json`, and zero `node:*`, `fs`, `path`, or `process`
  imports in `src/core/`, `src/runner/`, `src/flow/`, or `src/mermaid/`.
- Pre-computed `TransitionSuccess` and `validEvents` arrays returned by `src/core/` are deeply
  `Object.freeze`d so callers cannot corrupt shared table entries.
- Map state, event, and effect handler strings through `Map<string, number>` or frozen
  `Object.create(null)` records (or `Object.hasOwn`), never plain `{}` object indexing, so
  `__proto__`, `constructor`, and `toString` never resolve prototype properties.

### Commit-only telemetry and post-commit effects
- Pure `machine.transition`, `assert`, `can`, `validEvents`, and `isTerminal` never log and never
  invoke `correlate`.
- `brainfsm/runner` emits `Transition committed` logs and runs `effects` strictly after
  `adapter.compareAndSet` returns `{ applied: true }`, never before.
- No `console.*` in `src/`; operational telemetry routes exclusively through the optional
  `FsmLogger` interface after stripping `PROTECTED_KEYS`.

### Guard failure safety
- In multi-branch transitions, a guard that throws or returns a non-boolean aborts immediately as
  `GUARD_FAULT` (with `cause`, `rule` and `branch`) and never falls through to a subsequent
  unguarded fallback branch. `GUARD_BLOCKED` means every guard returned `false`.

## The guards: a rule and the test that pins it

| Guard | What it refuses |
|---|---|
| no-test-retry | `retry` in `vitest.config.ts` |
| general-purpose | a host-domain word (`kit`, `factory`, `stage`, `review`, `round`, `finding`, `shard`, `check run`, `approval`, `consent`, `merge`, `release`, `sandbox`, `task`, `braingrid`) in code, types, docs, examples, tests or changelog entries, outside its reasoned allow list (`tests/unit/general-purpose-words.test.ts`) |
| console-in-server | `console.*` inside `src/` (telemetry routes through `FsmLogger` only) |
| changelog-index | a hand edit of `CHANGELOG.md` or `docs/changelog.md`, a tracked `changelog/index.generated.ts` or other hand-kept changelog, and a malformed entry or release (`pnpm changelog check`, `tests/unit/changelog-index.test.ts`) |

## Copy rules

- No em dashes anywhere in code comments, errors, docs, or plans.
- Say "check run", never "battery".
- Lowercase plan and spec in prose.
- Customer material is banned everywhere; the demo tenant for examples and tests is `kernos` (and
  `rival` for cross-tenant isolation proofs).

## Review bar

- RB1: every `BrainFsmAdapter` reference pattern and runner retry path preserves tenant key isolation (`kernos` vs `rival`)
- RB2: `package.json` declares zero runtime `dependencies` and gzipped `dist/index.mjs` stays `<= 4,352` bytes
- RB3: `effects` and `Transition committed` logs fire 0 times on lost CAS writes, missing rows, or rolled-back `deferEffects` transactions
- RB4: `safeCorrelate` never invokes `JSON.stringify`, caps output at 32 shallow primitive keys, strips all 21 `PROTECTED_KEYS`, and isolates throwing getters

## Verification gates

- `pnpm verify` (`pnpm validate && pnpm test:all`) is the binding check invoked by
  `sh .kit/kit.sh check run`; a VERIFIED verdict requires it passed at the named tree.
- A push runs no test (`.husky/pre-push` exits 0); `git push --no-verify` is banned. A merge goes
  through `sh .kit/kit.sh merge <n>`.

## Conventions

Conventional commits under 100 chars · `pnpm` only · kebab-case filenames · `MIT` license · no AI attribution.

## Issue tracking: radial, team FSM

`https://app.radial.build/braingrid/issue/FSM-<n>`. Always `--team FSM`.

# AGENTS.md: BrainFSM

Read `CLAUDE.md` first for project coordinates, architecture boundaries, non-negotiables, and
review bar rules.
