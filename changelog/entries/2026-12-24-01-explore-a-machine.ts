import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "explore-a-machine",
  kind: "feature",
  title:
    "Explore a machine over sample inputs, and get each stuck order with an event sequence you can replay",
  date: "2026-12-24",
  summary:
    "`exploreMachine` in `@braingrid/brainfsm/testing` runs your real guards and updates from start contexts you choose, with each event and each payload sample you list. It names each deadlock, each state where an order cannot finish, each guard or update fault, each invariant that breaks, each rule that never fired and each state never reached. Each stuck order and each fault comes with the shortest event sequence that `replay` reproduces. Pass the same domain as `explore` to `verifyMachine` to fail the build on any of them.",
  items: [
    {
      title: "The result holds for your samples only",
      body: "A clean result covers the start points and payloads you supplied. Rule coverage shows when the samples never reach a branch.",
    },
    {
      title: "A limit keeps what it found",
      body: 'A search that leaves a configuration out at `maxConfigurations` (default `10,000`) or `maxDepth` returns `coverage: "bounded"` with every defect it found.',
    },
    {
      title: "Bundle",
      body: "No byte added to the core closure.",
    },
  ],
} satisfies ChangelogEntry;
