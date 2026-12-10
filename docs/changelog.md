# BrainFSM Changelog

Release history for `brainfsm`. [CHANGELOG.md](../CHANGELOG.md) at the repository root ships in npm tarballs.

## 0.1.1 (2026-12-10)

**Fix: README logo renders on npm.** The package now ships `docs/assets/logo.png` and `docs/assets/logo.svg`, and the README loads the logo from the published package, so it shows on npmjs.com and GitHub.

## 0.1.0 (2026-12-06)

**Feature: Define, verify, and run fast TypeScript state machines with `brainfsm`.** Install `@braingrid/brainfsm` from npm (`0` runtime dependencies, `2,324` B tree-shaken gzip, `3,065` B bundled ESM closure, `3,067` B `dist/` closure, budget `<= 3,072` B) to run one pure state machine across React client components, Edge handlers, and backend services while keeping database queries in your own app adapter.

- **Constant-time transitions with conditional branch arrays.** Declare initial and terminal states, shared multi-state edges, typed event payloads, and ordered guarded branches with `defineMachine`, resolved through a flat integer table with frozen pre-built results.
- **Atomic Compare-And-Set runner and post-commit effects.** Plug Prisma, Supabase, Drizzle, `pg`, or `node:sqlite` into `@braingrid/brainfsm/runner` (`load` and `compareAndSet`) to check ownership fences before writes, run compile-time-checked effects only after the write commits, and stage multi-machine transactions with `deferEffects`.
- **Static trap-state checks and Mermaid diagrams.** Catch unreachable states, dead-end trap states, shadowed guards, and missing or leaky log correlation in CI with `@braingrid/brainfsm/testing`, and export valid `stateDiagram-v2` charts from live code with `@braingrid/brainfsm/mermaid`.
