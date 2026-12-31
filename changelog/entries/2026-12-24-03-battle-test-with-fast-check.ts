import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "battle-test-with-fast-check",
  kind: "feature",
  title: "Battle-test a machine with fast-check in a few lines",
  date: "2026-12-24",
  summary:
    "`replayGenerated` and `exploreGenerated` in `@braingrid/brainfsm/testing` take your fast-check arbitraries for the payloads, generate event histories or explorer domains, and run `replay` or `exploreMachine` on each case. On a failure you get the shortest event sequence that leads to it: `replayGenerated` marks it `shortest: true`, or gives the shrunk one when the search hits its limit. Pass fast-check as `fc`: it is an optional peer dependency, and brainfsm still has no runtime dependency.",
  items: [
    {
      title: "The same failure through the shrink",
      body: "The helper keeps the kind of the first failure, and its invariant name or its rule, while fast-check shrinks the case, so a smaller case that fails another way does not replace it. The trace passes no other failure before its last entry.",
    },
    {
      title: "Exactly your cases",
      body: "The report holds the seed, the number of cases that ran and a message that lists each entry of the trace. A global fast-check setting adds no case.",
    },
    {
      title: "The core stays the same size",
      body: "The core bundle (`dist/index.mjs`) does not grow: it stays at 4,341 B gzipped.",
    },
  ],
} satisfies ChangelogEntry;
