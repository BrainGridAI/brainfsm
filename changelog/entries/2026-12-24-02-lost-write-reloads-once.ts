import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "lost-write-reloads-once",
  kind: "improvement",
  title: "A lost write with no current row now says why",
  date: "2026-12-24",
  summary:
    "When `compareAndSet` returns `{ applied: false }` with no `current` on the last attempt, the runner loads the row one time and returns `NOT_FOUND`, `OWNERSHIP_LOST` or `CONFLICT`, also at `maxAttempts: 1`. The runner never writes again after that load.",
  items: [
    {
      title: "Behavior change: one more `load` on that path",
      body: "A runner with no `isOwned` makes one more `load` call on that path than in 0.3.0; with `isOwned` it already did. A throw from that load, or a row with a state the machine does not declare, rejects the dispatch as every other load does. The `Transition conflict exhausted` log line now names the state of the loaded row. A miss before the last attempt still reloads and retries as in 0.3.0.",
    },
  ],
} satisfies ChangelogEntry;
