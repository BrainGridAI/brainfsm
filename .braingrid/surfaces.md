# Surfaces

Project: BrainFSM (`BrainGridAI/brainfsm`).

Every plan's `Surfaces` table uses these columns, in this order. A job that does not touch a
surface says `no change` or `not exposed (D<n>)` in its cell.

| Surface | Tag | Entry | What it is |
|---|---|---|---|
| Core Engine | `@core` | `brainfsm` (`src/index.ts`, `src/core/*`) and `brainfsm/flow` (`src/flow/*`) | Pure, zero-dependency, isomorphic TypeScript state machine compiler (`defineMachine`, `context`, `payload`, `safeCorrelate`, `PROTECTED_KEYS`) using flat integer lookup tables (`<= 4,352` B gzipped, zero runtime deps, Browser / Edge / Node), and the flow entrypoint of pure functions over a machine (`replay`, `subject`, `transitionAll`, `deadlines`), outside the core closure. |
| Persistence Runner | `@runner` | `brainfsm/runner` (`src/runner/index.ts`) | Adapter-based Compare-And-Set transition and post-commit effect runner (`createRunner`, `BrainFsmAdapter`, `dispatch`, `dispatchOrThrow`, `isOwned`, `deferEffects`) keeping SQL and ORM queries inside the host application. |
| Graph Verifier and Mermaid | `@tooling` | `brainfsm/testing` & `brainfsm/mermaid` (`src/testing/index.ts`, `src/mermaid/index.ts`) | Static graph reachability and trap-state verifier (`analyzeMachine`, `verifyMachine`), explorer of guards and updates over sample inputs (`exploreMachine`, `verifyMachine` with `explore`), source-code correlation scanner (`assertCorrelatedMachines`), and deterministic `stateDiagram-v2` exporter (`toMermaid`, `inspectGraph`). |
