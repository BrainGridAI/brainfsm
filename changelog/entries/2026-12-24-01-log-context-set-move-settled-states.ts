import type { ChangelogEntry } from "../changelog-data.js";

export default {
  slug: "log-context-set-move-settled-states",
  kind: "feature",
  title: "Tag the logs of one dispatch, move many rows in one write, and mark settled states",
  date: "2026-12-24",
  summary:
    "Pass `logContext` to `dispatch` to add fields such as a tenant or a request id to each log line of that call. The docs show how to move many rows with `transitionAll` and one SQL update. `analyzeMachine`, `verifyMachine` and `exploreMachine` take `settled` states that are valid ends and keep their edges.",
  items: [
    {
      title: "One runner for every request",
      body: "`runner.dispatch(key, event, { logContext: { organizationId, requestId } })` adds those fields to each warning, error and `Transition committed` line of that call, inline or through `deferEffects`. Protected keys are allowed here, because you supply them. The runner reads `logContext` one time with the limits of `correlate` (at most 32 primitive fields), drops a field named like one of its own (`from`, `event`, `to`, `machineName`, `attempts`, `effects`, `error`, `effect`, `rule`, `branch`), and keeps a `logContext` field over a `correlate` field of the same name.",
    },
    {
      title: "A set-based move in the adapters guide",
      body: "A sweep such as expiring every overdue order loads the due rows, checks them with `transitionAll`, writes one `UPDATE ... RETURNING id` per pair of states with each row matched to its version, and runs effects and writes logs only for the returned ids after the commit. The worked example runs in the test suite.",
    },
    {
      title: "Settled states with no fake terminal step",
      body: '`verifyMachine(machine, { settled: ["CONFIRMED"] })` counts `CONFIRMED` as a valid end for the trap check while it keeps its outgoing edges. Names are checked as `allowUnreachable` checks them. `exploreMachine(machine, { start, settled })` counts a settled state as one that can finish, so it gives no `CANNOT_FINISH`; with `verifyMachine` and `explore`, pass `settled` at the top level.',
    },
    {
      title: "A write-once machine with no events",
      body: "`defineMachine` accepts `events: {}` when the machine has one state that is both `initial` and `terminal`, such as an uploaded file stored as processed. The verifier passes it, `exploreMachine` reports one configuration and no issue, `validEvents` returns `[]`, `can` returns `false`, and a runner refuses every `dispatch` as for an undeclared event. Any other machine with no events is still refused: a second state, or an initial state that is not terminal, throws `empty events`.",
    },
    {
      title: "Generate the inputs of your own tests with fast-check",
      body: "The testing guide shows how to generate events, payloads and start rows with fast-check in the tests of your app, and run each case through `replay` or `exploreMachine`. When a property fails, fast-check shrinks it to a smaller counterexample, such as the three events that leave a payment unable to capture. `replayGenerated` and `exploreGenerated` now do this work for you, and brainfsm calls fast-check only through the `fc` you pass to them. The worked example runs in the test suite.",
    },
  ],
} satisfies ChangelogEntry;
