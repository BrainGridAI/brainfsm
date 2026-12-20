import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "transition-diagnostics-and-intents",
  kind: "feature",
  title: "Every transition says which rule decided it, or exactly why it did not happen",
  date: "2026-12-20",
  summary:
    "`transition`, `assert` and `dispatch` now tell a refusal from a fault: `GUARD_FAULT` (a guard threw or returned a value that is not a boolean, with the error as `cause`), `MISSING_PAYLOAD`, `UNKNOWN_STATE` and `UNKNOWN_EVENT` join `NO_TRANSITION` and `GUARD_BLOCKED`. Each success carries the `rule` it took, and each guard refusal lists the rules it `refused`. Effects can be typed intents with data and an id for idempotent handlers.",
  items: [
    {
      title:
        "Breaking: a guard that throws or returns a value that is not a boolean now gives `GUARD_FAULT`",
      body: "`assert` and `dispatchOrThrow` throw `GuardFaultError`, not `GuardBlockedError`. The result carries the `rule`, the `branch` index and the error as `cause`. When a guard returns a promise, the core marks it handled so its rejection does not stop the process: it puts an own `constructor` on the returned value while it attaches the handler, then restores the old property; a proxy that refuses to delete it keeps it. A promise whose `constructor` is a getter that throws and cannot be redefined (for example on a frozen promise) cannot be marked handled by any code.",
    },
    {
      title: "Breaking: a payload event called with no payload now fails with `MISSING_PAYLOAD`",
      body: "In `0.1.x` `transition` could succeed, and `dispatch` threw `InvalidRunnerConfigError` for a missing option but accepted `undefined`; now `dispatch` rejects with `MissingPayloadError` in both cases. A `payload<undefined>()` event must become `payload<null>()`, and its callers send `null`.",
    },
    {
      title: "Breaking: an unknown state or event now gives `UNKNOWN_STATE` or `UNKNOWN_EVENT`",
      body: "`assert` throws `UnknownStateError` or `UnknownEventError`, not `NoTransitionError`. A stored row with an undeclared state makes `dispatch` reject with `UnknownStateError`, not `TypeError`, and `dispatch` with an undeclared event rejects with `UnknownEventError` before it reads the row.",
    },
    {
      title: "Breaking for exhaustive `switch` statements, fixtures and branch `id` fields",
      body: "`TransitionFailureReason`, `DispatchFailureReason` and `BrainFsmErrorCode` have new members, results and `inspectGraph` edges have new fields, and `TransitionBranch.effects` accepts objects. `defineMachine` now checks a branch `id`, the scanner refuses a `correlate` that returns `rule` or `branch`, and the runner drops those two keys from the correlation fields of its log records.",
    },
    {
      title: "Name a branch with `id`",
      body: "A branch `id` keeps its rule id when you reorder branches. Without one, the rule id is `<state>:<event>:<index>`.",
    },
    {
      title: "List an effect as `{ type, data }`",
      body: "The result adds `intents`, the adapter gets them in `compareAndSet` to write an outbox in the same transaction, and each handler gets its `intent` and the replaced `token`.",
    },
  ],
} satisfies ChangelogEntry;
