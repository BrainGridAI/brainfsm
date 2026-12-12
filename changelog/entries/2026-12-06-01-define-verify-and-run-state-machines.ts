import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "define-verify-and-run-state-machines",
  kind: "feature",
  title: "Define, verify, and run fast TypeScript state machines with `brainfsm`",
  date: "2026-12-06",
  summary:
    "Install `@braingrid/brainfsm` from npm (`0` runtime dependencies, `2,324` B tree-shaken gzip, `3,065` B bundled ESM closure, `3,067` B `dist/` closure, budget `<= 3,072` B) to run one pure state machine across React client components, Edge handlers, and backend services while keeping database queries in your own app adapter.",
  items: [
    {
      title: "Constant-time transitions with conditional branch arrays",
      body: "Declare initial and terminal states, shared multi-state edges, typed event payloads, and ordered guarded branches with `defineMachine`, resolved through a flat integer table with frozen pre-built results.",
    },
    {
      title: "Atomic Compare-And-Set runner and post-commit effects",
      body: "Plug Prisma, Supabase, Drizzle, `pg`, or `node:sqlite` into `@braingrid/brainfsm/runner` (`load` and `compareAndSet`) to check ownership fences before writes, run compile-time-checked effects only after the write commits, and stage multi-machine transactions with `deferEffects`.",
    },
    {
      title: "Static trap-state checks and Mermaid diagrams",
      body: "Catch unreachable states, dead-end trap states, shadowed guards, and missing or leaky log correlation in CI with `@braingrid/brainfsm/testing`, and export valid `stateDiagram-v2` charts from live code with `@braingrid/brainfsm/mermaid`.",
    },
  ],
} satisfies ChangelogEntry;
