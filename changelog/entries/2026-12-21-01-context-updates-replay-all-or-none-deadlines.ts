import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "context-updates-replay-all-or-none-deadlines",
  kind: "feature",
  title:
    "A branch can update the context, and new pure helpers replay events, check several records at once and fire state deadlines",
  date: "2026-12-21",
  summary:
    'A branch takes an `update` function that returns the next context; `transition` returns it as `nextCtx`, and the runner passes it to `compareAndSet` and to each handler. The new `@braingrid/brainfsm/flow` entrypoint adds `replay`, which folds stored events through a machine with no effect and names the first refusal; `transitionAll`, which checks one event against an order and its lines and gives all successes or the one record that refused; and `deadlines`, which turns "after 30 minutes in `PENDING`, send `TIMEOUT`" into an event your scheduler fires from a time it observed.',
  items: [
    {
      title: "Breaking for exhaustive `switch` statements",
      body: "`TransitionFailureReason`, `DispatchFailureReason` and `BrainFsmErrorCode` have the new member `UPDATE_FAULT`, and `assert` and `dispatchOrThrow` can throw the new `UpdateFaultError`. An update that throws, returns `undefined` or returns a promise gives `UPDATE_FAULT`; the runner then writes nothing, runs no handler and logs one `Transition update fault` record.",
    },
    {
      title: "Breaking: a branch field that is a getter is refused",
      body: "`defineMachine` throws `InvalidMachineDefinitionError` when `to`, `guard`, `effects` or `update` of a branch is a getter or a setter. In 0.2.0 a shared block read such a getter one time for all its source states; write the value as a plain property. `defineMachine` now reads each branch field through its property descriptor, so a proxy branch sees one `getOwnPropertyDescriptor` call per field where 0.2.0 made a `has` check and a `get`.",
    },
    {
      title: "Adapters must store `nextCtx`",
      body: "`compareAndSet` now gets `nextCtx` beside `ctx`: the value the branch `update` returned, or the loaded `ctx` itself when the branch has none. An adapter that ignores it still commits the state, and loses the update. `DispatchSuccess` and each handler also get `nextCtx`.",
    },
    {
      title: "Key each outbox row on the machine name too",
      body: "The docs now key an intent on `[machine.name, key, token, intent.id]`, so two machines with different names that reach the same rule id at the same token never share a key. Give each machine that writes to one outbox its own stable name. An effect that a 0.2.x worker sent before the upgrade keeps its 0.2.x key `[key, token, intent.id]`: store which key form each receipt used, so a retry after the upgrade is not delivered twice.",
    },
    {
      title: "Bundle",
      body: "The core closure ceiling is `4,352` B gzipped. The flow entrypoint is not in it.",
    },
  ],
} satisfies ChangelogEntry;
