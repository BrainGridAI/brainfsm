# A developer can tag the logs of one dispatch, move many rows in one write, mark settled states and classify a lost write in brainfsm 0.4.0

**Type:** feature · **Size (predicted):** medium (T2: ≤12 files, lines unknown at plan time, 6 subsystems) · **Parent:** FSM-39

## Goal

A developer who runs `brainfsm` in a multi-tenant service gets four things in `0.4.0`, asked by
one user and answered by the owner: one `dispatch` call adds host fields, such as the tenant and
the request id, to each log line it writes (J1); the docs show how to move many rows in one SQL
write with `transitionAll`, with effects and logs only for the rows that moved (J2);
`analyzeMachine`, `verifyMachine` and `exploreMachine` accept states that are valid places to stop
while they keep their outgoing edges (J3); and a lost write with no `current` snapshot reports
`NOT_FOUND`, `OWNERSHIP_LOST` or `CONFLICT` from one reload, also at `maxAttempts: 1` (J4).
Added mid-run: a machine with no events for a write-once status (J5), and a docs recipe that
generates the inputs of the developer's own tests with fast-check (J6).
`brainfsm` stays a general-purpose library with no knowledge of any one host. The code lands in
`dev`; the npm release of `0.4.0` waits for the owner.

**Fails if:**

- a field of `logContext` replaces a runner field (`from`, `event`, `to`, `machineName`,
  `attempts`, `error`, `effect`, `rule`, `branch`) in any log line.
- a lost write with no `current` writes a second time at `maxAttempts: 1`.
- a settled state changes the trap result of a state that reaches no terminal and no settled
  state.

**Prototype:** skipped. A library change with no screen: the contracts are in the Technical
design below, and no `new:` UI entry exists.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | none (the npm package in a test) | J2 Move many rows in one write · J3 Mark settled states · J4 Classify a lost write · J5 Store a write-once status · J6 Battle-test a machine with generated inputs |
| Quality and Operations Engineer | none (runner log records in a test) | J1 Tag the logs of one dispatch |

Starting state of every scenario: the machine `order`. Its states are `PENDING` (initial),
`CONFIRMED`, `EXPIRED` and `CANCELLED` (`EXPIRED` and `CANCELLED` are terminal). Its events are
`CONFIRM`, `EXPIRE` and `CANCEL`. Its context is `{ tenantId: string; orderId: string }`, and its
`correlate` returns `{ tenantId, orderId }`. Its edges: `PENDING` on `CONFIRM` to `CONFIRMED`;
`PENDING` on `EXPIRE` to `EXPIRED` with effects `["NOTIFY_EXPIRED"]`; `PENDING` and `CONFIRMED`
on `CANCEL` to `CANCELLED`. Runner scenarios use the in-memory adapter of the tests with a version
token that adds 1 on each commit, the row `kernos:order-1`, and the row `rival:order-1` for
isolation. A `Given` replaces the part it names.

## Surfaces

| Job | Core Engine | Persistence Runner | Graph Verifier and Mermaid |
|---|---|---|---|
| J1 Tag the logs of one dispatch | no change (pure calls never log) | `dispatch(key, event, { logContext })` · AC1, AC2, AC3 | no change |
| J2 Move many rows in one write | `transitionAll` in a docs recipe · AC4 | no change (the host's SQL write, AC4) | no change |
| J3 Mark settled states | no change | no change | `settled` on `analyzeMachine`, `verifyMachine`, `exploreMachine` · AC5, AC6, AC7 |
| J4 Classify a lost write | no change | one reload after a lost write with no `current` · AC8 | no change |
| J5 Store a write-once status | `defineMachine` with `events: {}` · AC10 | every `dispatch` refused · AC10 | `verifyMachine`, `analyzeMachine`, `exploreMachine` pass it · AC10 |
| J6 Battle-test a machine with generated inputs | `replay` in a docs recipe · AC11 | no change | `exploreMachine` in a docs recipe · AC11 |

## Quality and Operations Engineer

### J1 Tag the logs of one dispatch

When one runner serves many requests, I want each log line of a dispatch to carry the tenant and
the request id that the host knows, so I can find every line of one request without a runner per
request.

#### R1 Merge host fields into each log line of the dispatch

Where `dispatch` or `dispatchOrThrow` gets `logContext`, the runner must add its fields to every
log line that dispatch writes (each warn, each error and `Transition committed`, inline or through
`deferEffects`), after the protected-key filter, so a protected key such as `organizationId`,
`userId` or `requestId` is kept. A field named like a runner field (`from`, `event`, `to`,
`machineName`, `attempts`, `effects`, `error`, `effect`, `rule`, `branch`) must never appear from
`logContext`: the runner's value wins, or the field is dropped when the line has no such value.
The runner must test each key after it strips control characters and trims it, as it does for
`correlate` keys, so `from\n` is dropped as `from` is, and an empty or whitespace-only key is
dropped. A `logContext` field must win over a `correlate` field of the same cleaned name: the emitted key
with that name carries the host value. The runner drops a `correlate` field whose name equals a
kept `logContext` name, and places the host fields before the `correlate` fields, so the log
key cleaner gives each host field its cleaned name and a `correlate` field that cleans to a taken
name gets the `#<n>` suffix. The runner must read
`logContext` one time, when `dispatch` starts, so a later change of the caller's object changes no
line.
The runner must apply the limits of `correlate` (K1): at most 32 keys, own data properties only,
values that are a string, a finite number, a boolean or `null`, `__proto__` and `Object.prototype`
names dropped, keys with non-ASCII characters dropped, non-enumerable properties skipped, and a
throwing getter isolated. A proxy whose traps throw gives no fields, and the dispatch goes on. A
`logContext` that is `null`, an array, not an object, or an object whose prototype is neither
`Object.prototype` nor `null` (a class instance, a `Map`) must throw `InvalidRunnerConfigError`
before the row is read.
With no logger, the runner must not read `logContext` past the type check.

```gherkin
@AC1 @integration @runner
Scenario Outline: A dispatch adds host fields to its log lines
  Given the row "kernos:order-1" is in "PENDING" and the runner has a recording logger
  When the developer calls dispatch("kernos:order-1", <event>, { logContext: <logContext> })
  Then each log line of that dispatch has <fields>
  And no log line of that dispatch has <absent>

  Examples:
    | event    | logContext                                           | fields                                                                 | absent                    |
    | "EXPIRE" | { organizationId: "kernos", requestId: "r-1" }       | organizationId "kernos", requestId "r-1", tenantId "kernos", from "PENDING", to "EXPIRED" | none            |
    | "EXPIRE" | { from: "X", event: "Y", to: "Z", machineName: "m", attempts: 9, rule: "r", effects: "e" } | from "PENDING", event "EXPIRE", to "EXPIRED", machineName "order", attempts 1 | the logContext values |
    | "EXPIRE" | { error: "x", effect: "y", branch: 7 }               | no error, effect or branch from logContext                              | error "x", effect "y", branch 7 |
    | "EXPIRE" | { tenantId: "override" }                             | tenantId "override"                                                     | tenantId "kernos"         |
    | "CONFIRM" with a guard that throws | { organizationId: "kernos" } | organizationId "kernos" on the guard fault line, error and rule from the runner | none |
    | "EXPIRE" with a deferEffects registration that throws | { organizationId: "kernos" } | organizationId "kernos" on the registration failure line | none |
    | "EXPIRE" with a NOTIFY_EXPIRED handler that throws | { organizationId: "kernos" } | organizationId "kernos" on the effect failure line, effect from the runner | none |
```

```gherkin
@AC2 @unit @runner
Scenario Outline: logContext keeps the limits of correlate
  Given the runner has a recording logger
  When the developer calls dispatch("kernos:order-1", "EXPIRE", { logContext: <logContext> })
  Then <result>

  Examples:
    | logContext                                     | result                                                     |
    | an object of 40 string keys                    | the committed line has the first 32 of them                 |
    | { nested: { a: 1 }, fn: () => 1, n: NaN, big: 1n } | the committed line has none of them                    |
    | { ok: "a", get bad() { throw new Error() } }   | the committed line has ok "a", and the dispatch commits     |
    | { "__proto__": "x", "toString": "y", "tenаnt": "cyrillic a" } | the committed line has none of them        |
    | null                                           | InvalidRunnerConfigError, and load ran 0 times              |
    | ["a"]                                          | InvalidRunnerConfigError, and load ran 0 times              |
    | "tenant"                                       | InvalidRunnerConfigError, and load ran 0 times              |
    | an object the caller changes after dispatch starts | the lines carry the values at the start               |
    | { requestId: "line\nbreak" }                   | requestId has no control character                          |
    | { "from\n": "x", " rule": "y" }                | the committed line has from "PENDING", rule from the runner, and no "x" or "y" |
    | { "": "x", "  ": "y" }                         | the committed line has no "x" or "y"                        |
    | { "request id": "host" } with correlate { "request\nid": "ctx" } | "request id" is "host", and "request id#2" is "ctx" |
    | { "a b#2": "host" } with correlate { "a\nb": "c1", "a b": "c2" } | "a b#2" is "host", and neither correlate value takes it |
    | new Map([["a", 1]])                            | InvalidRunnerConfigError, and load ran 0 times              |
    | a proxy whose ownKeys trap throws              | the committed line has no logContext field, and the dispatch commits |
```

```gherkin
@AC3 @integration @runner
Scenario Outline: Two concurrent dispatches keep their own fields
  Given the rows "kernos:order-1" and "rival:order-1" are in "PENDING" on one runner
  When the developer starts dispatch(<a>) and dispatch(<b>) at the same time, and the adapter interleaves them
  Then every line of each dispatch carries only its own organizationId

  Examples:
    | a                                                                  | b                                                                 |
    | "kernos:order-1", "EXPIRE", { logContext: { organizationId: "kernos" } } | "rival:order-1", "EXPIRE", { logContext: { organizationId: "rival" } } |
    | the same with a lost write and a retry at maxAttempts 2            | the same with deferEffects                                        |
```

**Scope:** each log line the runner writes in one dispatch: the guard, update and ownership
lines, `NoTransition`, `Guard blocked`, `Retryable CAS contention`, `Transition conflict
exhausted`, `Ownership lost`, `Adapter failed` (with and without a loaded row), each effect
failure line, `deferEffects registration failed after CAS write`, and `Transition committed`,
inline and deferred. Each value type a field can have.
Out: none.

## Application Developer

### J2 Move many rows in one write

When a sweep moves many rows with one event, such as expiring every overdue order, I want one SQL
write for all of them, with effects and logs only for the rows that moved, so the sweep does not
make one round trip per row.

#### R2 Document the set-based move and test its pure part

The docs must give a recipe with a worked example (expire overdue orders), in four steps: (a)
load the rows of one tenant that are due (the host's own cutoff, such as `due_at <= $now`), in
any state; (b) check them with `transitionAll`, and when a
row refuses at `at`, keep its refusal, drop it, and check the rest again, until the check passes;
(c) one SQL update per pair of source and destination state, `WHERE id = ANY($ids) AND state =
$from` (plus the tenant column, and the version column matched per id with `unnest($ids,
$versions)`, which the update adds 1 to) `RETURNING id`; (d) after the commit, run the
effects and write the log lines only for the returned ids. A row that the update does not return
lost a race and needs nothing. The worked example uses a version column. The docs must say: a
store with no version column must repeat each guard condition in the `WHERE` (such as `due_at <=
$now`), and must not use the recipe for a self-transition or a branch with an `update`, since
two sweeps can then both match one row (Pattern 1 of the adapters guide); a check after a refusal runs the guards of the
rows before it again (guards are pure, so the result is the same); a branch with an `update`
gives a per-row `nextCtx`, which the write must set per row; the effects and the log records after the commit
are best effort, as the runner's are, so a crash after the commit or a lost answer of the update
loses them (D6), and a host that needs them durable writes the intents to an outbox in the same
transaction (Pattern 3 of the adapters guide). The example source must be a file the test suite runs, and each
region of it must be copied word for word into the docs: the test must fail when a region of the
source is missing from the docs, or a docs block names no region of the source. A docs marker not followed by a fenced `ts`
block must fail the test.

```gherkin
@AC4 @unit @core
Scenario Outline: The sweep moves, skips and reports the right rows
  Given the store holds <rows> for the tenant "kernos", each due, one "PENDING" row of "kernos" due tomorrow, and one due "PENDING" row of the tenant "rival"
  When the developer runs the expire sweep for "kernos" at now and <race>
  Then the returned ids are <moved>, the NOTIFY_EXPIRED handler ran for <moved> only
  And the sweep's log records name <moved> only, each written after the commit
  And the refused rows are <refused>, and the row due tomorrow and the "rival" row are still "PENDING"

  Examples:
    | rows                                         | race                                     | moved   | refused |
    | o1 PENDING, o2 PENDING                       | no other writer                          | o1, o2  | none    |
    | o1 PENDING, o2 CONFIRMED, o3 PENDING         | no other writer                          | o1, o3  | o2      |
    | o1 PENDING, o2 PENDING                       | another writer moves o2 to CONFIRMED before the update | o1 | none |
    | none                                         | no other writer                          | none    | none    |
    | 500 PENDING rows                             | no other writer                          | all 500, one update | none |
    | o1 CANCELLED, o2 CONFIRMED                   | no other writer                          | none, no update | o1, o2 |
    | o1 PENDING version 1, o2 PENDING version 1   | another writer changes the context of o2 and adds 1 to its version | o1 | none |
    | o1 PENDING, o2 PENDING                       | the transaction rolls back after the update | none, and no log record | none |
```

**Scope:** rows in the start state, in a state with no edge on the event, rows another writer
moves or changes between the check and the write, an empty set, a large set, a rolled-back
transaction, rows not yet due, rows of another tenant, the source markers `// #region <name>` and
`// #endregion`, and each docs marker `<!-- example: <name> -->`. Out: a runner batch method (D2),
durable delivery of the effects after a crash (D6).

### J3 Mark settled states

When a state is a valid place to stop but has edges out, such as a confirmed order that can still
be cancelled, I want the verifier to accept it as an end, so I do not add a fake terminal step.

#### R3 Count settled states as ends for the trap check

Where `analyzeMachine` or `verifyMachine` gets `settled: [states]`, the trap check must count each
settled state as a valid end: with terminal states declared, a settled state seeds the reverse
search beside the terminal states, so a state that reaches a settled state is not a trap; with no
terminal states declared, a settled state needs no edge to another state. A settled state must
keep its outgoing edges, so the reachable states and every other check stay the same.
`settled` must be validated as `allowUnreachable` is: not an array throws
`InvalidMachineDefinitionError` "settled must be an array", and an undeclared state throws
`InvalidMachineDefinitionError` `settled state "<s>" missing from transitions`. A terminal state
in `settled` changes nothing. An empty array changes nothing.

```gherkin
@AC5 @unit @tooling
Scenario Outline: A settled state is a valid end
  Given <machine>
  When the developer calls analyzeMachine(machine, <options>)
  Then the trap violations are <traps>, and the reachable states are the same as with no options

  Examples:
    | machine                                                                 | options                          | traps                  |
    | plan: TRIAL (initial) on END to ENDED (terminal), TRIAL on START to ACTIVE, ACTIVE on PAUSE to PAUSED, PAUSED on RESUME to ACTIVE | {} | ACTIVE, PAUSED |
    | the same                                                                | { settled: ["ACTIVE"] }          | none                   |
    | the same                                                                | { settled: ["PAUSED"] }          | none                   |
    | the same plus a state LOCKED, ACTIVE on LOCK to LOCKED, LOCKED with only a self edge | { settled: ["ACTIVE"] } | LOCKED            |
    | a machine with no terminals, states A and B, B with only a self edge    | { settled: ["B"] }               | none                   |
    | the same                                                                | {}                               | B                      |
    | order                                                                   | { settled: [] }                  | the same as {}         |
    | order                                                                   | { settled: ["EXPIRED"] }         | the same as {}         |
```

```gherkin
@AC6 @unit @tooling
Scenario Outline: settled is validated as allowUnreachable is
  When the developer calls <call>
  Then it throws InvalidMachineDefinitionError with <message>

  Examples:
    | call                                                    | message                                         |
    | analyzeMachine(order, { settled: "CONFIRMED" })         | settled must be an array                         |
    | verifyMachine(order, { settled: ["NOPE"] })             | settled state "NOPE" missing from transitions    |
    | analyzeMachine(order, { settled: [42] })                | settled state "42" missing from transitions      |
```

#### R4 Give exploreMachine the same option

Where `exploreMachine` gets `settled: [states]`, its cannot-finish check must count a
configuration in a settled state as one that can finish (it seeds the backward search beside the
terminal configurations), with the same validation as R3, and the explorer must keep following
the edges out of a settled state. `settled` joins the option keys the explorer accepts. It
changes no other issue: a settled state whose guards all refuse is still a `DEADLOCK`, which
`allow.deadlocks` exempts. Where `verifyMachine` gets both `settled` and `explore`, the
exploration must use the top-level `settled` list; an `explore` domain that also has `settled`
must throw `InvalidMachineDefinitionError` "pass settled at the top level", with or without a
top-level list. With no terminal state declared, the explorer runs no cannot-finish check, as in
0.3.0, and `settled` changes nothing there. The explorer must check the shape of `settled` with
its own list check (a hole, an accessor entry or a non-array throws `TypeError`, as its other lists
do), then each name as R3 does. `verifyMachine` with `explore` must run that list check on the
top-level `settled` before the graph check, and use the checked copy for both checks. The type of
the `explore` field of `verifyMachine` must refuse a nested `settled` at compile time
(`settled?: never`). This rule waits for the
`exploreMachine` pull request (#37) to merge into `dev`.

```gherkin
@AC7 @unit @tooling
Scenario Outline: exploreMachine accepts settled states
  Given the plan machine of AC5, explored from TRIAL with one context, a complete and exact search
  When the developer calls <call>
  Then <result>

  Examples:
    | call                                                                   | result                                                             |
    | exploreMachine(plan, { start, settled: ["ACTIVE"] })                   | no CANNOT_FINISH issue, and PAUSED is reached                      |
    | exploreMachine(plan, { start })                                        | a CANNOT_FINISH issue for ACTIVE and one for PAUSED                |
    | exploreMachine(plan, { start, settled: ["NOPE"] })                     | InvalidMachineDefinitionError settled state "NOPE" missing from transitions |
    | verifyMachine(plan, { settled: ["ACTIVE"], explore: { start } })      | returns, no violation and no issue                                  |
    | verifyMachine(plan, { settled: ["ACTIVE"], explore: { start, settled: ["ACTIVE"] } }) | InvalidMachineDefinitionError pass settled at the top level |
    | verifyMachine(plan, { explore: { start, settled: ["ACTIVE"] } })      | InvalidMachineDefinitionError pass settled at the top level |
    | exploreMachine(plan with no terminal state, { start, settled: ["ACTIVE"] }) | the same issues as with no settled                     |
    | exploreMachine(plan, { start, settled: an array with a getter entry }) | TypeError, as the other lists of the explorer                   |
```

**Scope:** machines with terminal states and with none; a settled state that is reachable, not
reachable, terminal, or allowed unreachable; empty, malformed and undeclared `settled` values; the
three calls, and `verifyMachine` with an `explore` domain. Out: a settled list on the machine
definition (D3), a deadlock exemption from `settled` (D7).

### J4 Classify a lost write

When a write loses and the adapter cannot return the current row, I want the runner to tell a
deleted row, a lost lease and a conflict apart, so my handler acts on the right reason without a
retry.

#### R5 Reload once after a lost write with no current snapshot

When `compareAndSet` returns `{ applied: false }` with `current` absent (`undefined`) on the last
attempt (`attempt` equals `maxAttempts`), the runner must load the row one time and return `NOT_FOUND` when the load gives no row,
`OWNERSHIP_LOST` when `isOwned` is set and refuses the loaded row, and `CONFLICT` with the loaded
row's state in the log line otherwise. This must hold at `maxAttempts: 1` and with no `isOwned`.
The runner must not write again after that load. `attempts` must be the number of the last
attempt, which the load does not change, as the 0.3.0 path with `isOwned` reports it. Before the
last attempt, a miss with no `current` reloads and retries as in 0.3.0. When that load throws or gives a snapshot with an undeclared state or a bad shape, `dispatch`
must reject with that error (`UnknownStateError` or `TypeError` for a bad snapshot) and log
`Adapter failed`, as every other load does. When `isOwned` throws on the loaded row, `dispatch`
must reject with that error and log `Ownership check threw`, as in 0.3.0. `current: null` must still give `NOT_FOUND` with no load, and a `current`
snapshot must still need no load.

```gherkin
@AC8 @integration @runner
Scenario Outline: A lost write with no current reloads one time
  Given the row "kernos:order-1" is in "PENDING", the runner has maxAttempts <max> and <owned>
  And compareAndSet returns { applied: false } with no current, and before it returns <race>
  When the developer calls dispatch("kernos:order-1", "EXPIRE")
  Then the result is <reason> with attempts <max>, load ran <loads> times, compareAndSet ran <max> times

  Examples:
    | max | owned                   | race                                  | reason          | loads |
    | 1   | no isOwned              | another writer moves the row to CONFIRMED | CONFLICT    | 2     |
    | 1   | no isOwned              | another writer deletes the row        | NOT_FOUND       | 2     |
    | 1   | isOwned refuses the new row | another writer takes the lease    | OWNERSHIP_LOST  | 2     |
    | 2   | no isOwned              | every write loses                     | CONFLICT        | 3     |
    | 1   | no isOwned              | the reload throws                     | rejects with the load's error | 2 |
    | 1   | no isOwned, current null | another writer deletes the row       | NOT_FOUND       | 1     |
    | 1   | no isOwned              | the reload gives the state "GONE"     | rejects with UnknownStateError | 2 |
    | 1   | isOwned throws on the new row | another writer takes the lease  | rejects with the isOwned error | 2 |
```

**Scope:** each outcome of the reload (a row, no row, a refused owner, a throw), `maxAttempts` 1
and above, with and without `isOwned`, `current` absent, `null` or a snapshot, and the
`rival` row untouched. Out: a write after the classification load (D4).

### J5 Store a write-once status

Added mid-run: bypassed plan review (D8). When a record is stored once in its final state, such
as an uploaded file inserted as processed with no step after it, I want a machine with no events,
so the record still has a verified machine and no event can move it.

#### R7 Accept a write-once machine with no events

Where `events` is `{}`, `defineMachine` must accept the machine only when `transitions` holds
exactly one state, which is `initial` and in `terminal`; every other machine with no events must
still throw `InvalidMachineDefinitionError` with the first problem `defineMachine` finds, in its
existing check order. When the states, `initial` and `terminal` are otherwise valid, a second state or
an initial state that is not terminal gives "empty events"; an earlier problem (such as "empty
transitions" or an unknown state) gives its own error. `verifyMachine` and `analyzeMachine`
must pass it with no `UNUSED_EVENT` and no `TRAP_STATE`; `can` must return `false`;
`validEvents` must return `[]`; a runner must refuse every `dispatch` with `UnknownEventError`
before the row is read, as for an undeclared event; `exploreMachine` must report one
configuration and no issue. The types must accept it, with the event type `never`. The docs must
give a short worked example (an uploaded file stored as processed) that the test suite runs, and
the changelog must name it. The core must stay at or below K2.

```gherkin
@AC10 @unit @core @runner @tooling
Scenario Outline: A write-once machine with no events
  Given the machine upload with events {}, initial "PROCESSED", terminal ["PROCESSED"] and transitions { PROCESSED: {} }
  When the developer calls <call>
  Then <result>

  Examples:
    | call                                                        | result                                                  |
    | defineMachine(upload)                                       | a machine with events [] and states ["PROCESSED"]       |
    | defineMachine with events {} and a second state, or a non-terminal initial | InvalidMachineDefinitionError "empty events" |
    | verifyMachine(upload) and analyzeMachine(upload)            | no violation                                            |
    | can, validEvents and transition with any event              | false, [], and UNKNOWN_EVENT                            |
    | runner.dispatch("kernos:f-1", any event)                    | UnknownEventError, and load ran 0 times                 |
    | runner.dispatch(key, "SHIP") in TypeScript                  | a type error                                            |
    | exploreMachine(upload, { start: [{ ctx }] })                | one configuration and no issue                          |
```

**Scope:** a machine with no events and one state that is initial and terminal; a machine with no
events and any other shape; each pure call, the runner, the three verifier calls, the types, the
docs example and the changelog. Out: none.

### J6 Battle-test a machine with generated inputs

Added mid-run: bypassed plan review (D9). When I test my own machine, I want fast-check to
generate the events, the payloads and the start rows, and `replay` or `exploreMachine` to run
each case, so a defect that my listed samples miss shows up as a small counterexample.

#### R8 Document generated inputs with fast-check

`docs/testing.md` must hold a recipe with a worked example that the test suite runs: generated
histories of events and payloads replayed through `replay`; a failing property that fast-check
shrinks, with a fixed seed, to the counterexample the docs print; and generated `exploreMachine`
domains (payload samples and start rows) that must explore complete, exact and clean. Each docs
block must equal its region of the example. The docs must say that a generated case is still a
sample. brainfsm must add no API, no runtime or peer dependency and no core bytes; fast-check
stays a development dependency, and no file of `src/` names it. The example is in a general
domain (a payment).

```gherkin
@AC11 @unit @core @tooling
Scenario Outline: The fast-check recipe runs as the docs show
  Given the worked example docs/examples/payment-generated.ts and the section of docs/testing.md
  When the test suite runs <part>
  Then <result>

  Examples:
    | part                                              | result                                                                 |
    | the three docs blocks                             | each equals its region, and the docs link the file                     |
    | the property on the guarded payment, seed 42       | fast-check shrinks it to DECLINE, DECLINE, AUTHORIZE with amount 1      |
    | the generated histories and explorer domains      | each property passes, each search complete and exact with no issue     |
    | package.json and src/                             | no runtime or peer dependency on fast-check, and no src file names it  |
```

**Scope:** the recipe section, its worked example, its three blocks, the changelog item and the
package rules. Out: a helper in `@braingrid/brainfsm/testing` that turns arbitraries into
explorer inputs (its own plan, after this pull request lands) (D9).

## Always

#### R6 Keep the package rules

The core must stay at or below K2, `package.json` must keep zero runtime `dependencies`, and no
host-domain word of the general-purpose guard may enter code, types, docs, examples, tests or the
changelog. Effects and `Transition committed` must still fire 0 times on a lost write (RB3).

```gherkin
@AC9 @unit @core
Scenario: The package rules hold
  When the developer runs the check run on the built tree
  Then gzipped dist/index.mjs is at most 4,352 bytes, dependencies is empty, and the general-purpose words test passes
  And on each lost write of AC8 the effect handlers and the Transition committed line ran 0 times
```

**Scope:** the built core, `package.json`, each file this plan creates or changes (each test file
it creates joins the guarded list of `tests/unit/general-purpose-words.test.ts`; a changed test
file keeps its current guard status, since the guard test and the scanner fixtures hold the
words on purpose), and each lost write of
AC8. Out: none.

## Docs and changelog

**Changelog** (feature), the text a reader sees:

> **Tag the logs of one dispatch, move many rows in one write, and mark settled states.** Pass
> `logContext` to `dispatch` to add fields such as a tenant or a request id to each log line of
> that call. The docs show how to move many rows with `transitionAll` and one SQL update.
> `analyzeMachine`, `verifyMachine` and `exploreMachine` take `settled` states that are valid ends
> and keep their edges.

A second entry (improvement, behavior change):

> **A lost write with no current row now says why.** When `compareAndSet` returns
> `{ applied: false }` with no `current` on the last attempt, the runner loads the row one time
> and returns `NOT_FOUND`, `OWNERSHIP_LOST` or `CONFLICT`, also at `maxAttempts: 1`. A runner
> with no `isOwned` makes one more `load` call on that path than in 0.3.0, and a throw from that
> load rejects the dispatch. The runner never writes again after that load.

**Docs**

- `docs/api.md`: `logContext` in the runner section; `settled` in the verifier section.
- `docs/adapters.md`: the set-based move recipe and its worked example; the reload of R5 under
  Pattern 1.
- `docs/testing.md`: `settled` beside `allowUnreachable`, and on `exploreMachine`.
- `docs/architecture.md`: the log merge order (correlate, then logContext, then runner fields).
- `README.md`: one line each for `logContext` and `settled` where the options are listed.
- `docs/testing.md`: the fast-check recipe of R8 and its worked example
  `docs/examples/payment-generated.ts`; the feature entry gains one item for it.

## Constraints

- **K1 Correlation limits:** at most 32 keys (`MAX_CORRELATION_KEYS`), own data properties,
  primitives (string, finite number, boolean, `null`), no `JSON.stringify`. Source:
  `src/core/correlate.ts`, RB4.
- **K2 Core ceiling:** gzipped `dist/index.mjs` at most 4,352 bytes. Source: RB2.

## Assumptions

- Every runner log line goes through `logWithCorrelation` or `safeLog` inside `createRunner`.
  Checked: `src/runner/index.ts`.
- The trap check of `analyzeMachine` is one reverse search from the terminal states, or one exit
  test with no terminals. Checked: `src/testing/analyze.ts`.
- `exploreMachine` lands through #37 with a cannot-finish check from the terminal states.
  Checked: `src/testing/explore.ts` on `acossta/explore-machine`.

## Decisions

- **D1** (made): `logContext` is merged after the protected-key filter, so protected keys are
  allowed, and the runner's own fields win. Decided: the owner, "Protected keys such as
  organizationId are allowed there; the runner's own fields ... still win".
- **D2** (made): no `dispatchMany` in 0.4.0; the set-based move is a docs recipe. Decided: the
  owner, "no dispatchMany for now; your workaround is the recipe, and 0.4.0 documents it".
- **D3** (made): `settled` is an option of the three verifier calls, not a machine field, and no
  fake terminal step. Decided: the owner, "an option settled: [states] on analyzeMachine and
  verifyMachine (and the new exploreMachine)".
- **D4** (made): the reload of R5 runs even at `maxAttempts: 1`, and no write follows that final
  load; a miss before the last attempt retries as in 0.3.0.
  Decided: the owner, "will always reload once to classify ... even at maxAttempts 1, and it will
  not retry the write".
- **D6** (made): the set-based move runs its effects and writes its logs best effort after the
  commit, as the runner does; durable delivery is the host's outbox. Decided: the planner, from
  the owner's step (d) "run effects and write logs only for the returned ids, after the commit".
- **D7** (made): `settled` exempts a state from the trap and cannot-finish checks only, not from
  `DEADLOCK`. Decided: the planner, from the ask "for its cannot-finish check".
- **D8** (made): add the write-once machine (J5, R7, AC10) to this pull request: `events: {}`
  only with one state that is initial and terminal. Decided: the owner, through the coordinator,
  "One more small general feature for this 0.4.0 PR, within Nico's go"; plan change DR16 with
  the Codex advisor.
- **D9** (made): add the fast-check recipe (J6, R8, AC11) to this pull request as docs only:
  no new API, no runtime dependency and no core bytes. Decided: the owner, through the
  coordinator, "Let's add both"; the helper in `/testing` is its own plan after this pull
  request lands. Codex: sound and within scope.
- **D5** (made): no release and no npm publish in this work. Decided: the owner, "the npm release
  of 0.4.0 waits for Nico".

## Technical design

### Approach

J1: `dispatchCore` reads `opts.logContext` one time and builds a frozen, null-prototype record
with a runner-local `pickLogContext` that applies K1 with its own skip set (the runner field names,
`__proto__`, `Object.prototype` names), not `PROTECTED_KEYS`. The record is passed down to each
log helper (`logCorrelated`, `logWithCorrelation`, `loadSafe`, `checkOwnedStrict`, the fail
helpers, `executeCommittedTransition`) as one argument, so two concurrent dispatches never share
it. `logWithCorrelation` builds `{ ...logCtx, ...filteredCorr (minus host names), machineName, ...fields }`,
so host keys come first and keep their names; `safeLog` then strips control characters and
disambiguates keys as today. The `loadSafe` line with no loaded row, which calls `safeLog`
directly, gets the host fields the same way.

Planner's call: keep `pickLogContext` in the runner, not a parameter of `safeCorrelate`, so the
core closure does not grow (K2).

J2: a new example `docs/examples/order-expire-many.ts` with an in-memory store whose `updateMany`
models `UPDATE ... WHERE id = ANY($ids) AND state = $from RETURNING id`, the sweep function, and
regions copied into `docs/adapters.md`, checked by `tests/unit/docs-examples.test.ts`.

The regions are checked against `docs/adapters.md`: the docs examples test gains a second pair
of example file and docs file.

Planner's call: on a refusal at `at`, the sweep drops that subject and calls `transitionAll` again
on the rest (B1). `transitionAll` returns no successes with a refusal, so the rows before `at` are
checked again; guards are pure, so the result is the same, and the owner's step (b) names
`transitionAll`. The docs say a sweep that wants one check per row can call `machine.transition`
per row.

Planner's call: one update per pair of source and destination state, each row matched to its
own token (B2), and best-effort effects after the commit with the outbox pattern named for a host
that needs durable effects (B3), as the runner does.

J3: `analyzeMachine` validates `settled` beside `allowUnreachable`, seeds the reverse search with
terminal and settled states, and skips settled states in both trap branches. `verifyMachine`
passes the option through. After #37 merges, `exploreMachine` adds settled states to its end set
for the cannot-finish check only, keeps expanding them, and adds `settled` to `OPTION_KEYS`.

Planner's call: `settled` exempts from `CANNOT_FINISH` only, not `DEADLOCK` (B5): the ask names the
cannot-finish check, and `allow.deadlocks` already exempts a deadlock. `verifyMachine` with
`explore` passes its top-level `settled` to the exploration and refuses a nested list (B4, B8).
Planner's call: `verifyMachine` with `explore` runs the
explorer's own-data list check on `settled` before the graph check (P33, B12), so a getter entry
never runs.
With no terminals the explorer keeps its 0.3.0 rule of no cannot-finish check (B9), and checks
the shape of `settled` with its own list check (B10).

J4: in `dispatchCore`, the final branch for `normalizedCasCurrent === undefined` loads the row with
`loadSafe` in every case (today only with `isOwned`), then returns `NOT_FOUND`, `OWNERSHIP_LOST`
or `CONFLICT`. A miss before the last attempt keeps the 0.3.0 reload and retry (B6).

```mermaid
sequenceDiagram
    participant Host
    participant Runner
    participant Adapter
    Host->>Runner: dispatch(key, event, { logContext })
    Runner->>Adapter: load(key)
    Runner->>Adapter: compareAndSet(...)
    Adapter-->>Runner: { applied: false } with no current
    Runner->>Adapter: load(key) one time (R5)
    Runner-->>Host: NOT_FOUND, OWNERSHIP_LOST or CONFLICT, each log line with logContext
```

### Data and state

No stored data in `brainfsm`. No machine graph changes.

### Contracts

```ts
// brainfsm/runner
type DispatchOptions<...> = {
  readonly isOwned?: ...;
  readonly deferEffects?: ...;
  /** Host fields for each log line of this dispatch: primitives, at most 32 keys. */
  readonly logContext?: Readonly<Record<string, string | number | boolean | null>> | undefined; // new
} & DispatchPayloadField<EventsMap, E>;

// brainfsm/testing
interface VerifyMachineOptions<State extends string> {
  readonly allowUnreachable?: readonly NoInfer<State>[] | undefined;
  readonly settled?: readonly NoInfer<State>[] | undefined; // new
}
// ExploreOptions<M> gains: readonly settled?: readonly MachineState<M>[] | undefined
```

### Service boundaries

`brainfsm` evaluates and logs through the host's `FsmLogger`; the host stores. The set-based
write is the host's SQL, outside the runner.

### Replace or coexist

Coexist. A 0.3.0 caller with no `logContext` and no `settled` keeps every result. The one behavior
change is R5: a runner with no `isOwned` makes one more `load` on a lost write with no `current`
at the last attempt (with `isOwned` it already did).

### UI library

no UI surface.

### Events

No new log record and no new product event; R1 adds fields to the existing log lines.

### Proof needs

none: no live write. R4 depends on #37 (`exploreMachine`), not merged: the build does R1, R2, R3
and R5 first, and R4 after #37 merges into `dev` (merge `dev` into this branch).

### Rollout

none in the build. The build lands in `dev` through one pull request. The npm publish of `0.4.0`
is a later version pull request with the owner's approval.

### Files

modify: `docs/examples/payment-explore.ts`, `src/runner/index.ts`, `src/testing/analyze.ts`, `src/testing/explore.ts`,
`docs/api.md`, `docs/adapters.md`, `docs/testing.md`, `docs/architecture.md`, `README.md`,
`tests/unit/docs-examples.test.ts`, `tests/unit/testing-and-mermaid.test.ts`,
`tests/unit/package-surface.test.ts`, `tests/unit/general-purpose-words.test.ts`

create: `docs/examples/payment-generated.ts`, `docs/examples/upload-write-once.ts`, `tests/unit/write-once-machine.test.ts`,
`docs/examples/order-expire-many.ts`, `tests/unit/runner-log-context.test.ts`,
`tests/integration/runner-log-context.test.ts`, `tests/integration/runner-lost-write-reload.test.ts`,
`tests/unit/flow-expire-many.test.ts`, `tests/unit/testing-settled.test.ts`,
`changelog/entries/2026-12-24-01-log-context-set-move-settled-states.ts`,
`changelog/entries/2026-12-24-02-lost-write-reloads-once.ts`

## Record

- Agent: Claude Code. Session ID: 604a8698-38a0-4ebd-a71e-0c0557422eca.
- Baseline: `origin/dev @ 31a39ebd322cff0a6af49938aa3018887e2243d2 fetched 2026-12-24T17:44Z`.
- Inputs checked: empty and huge logContext → AC2 · malformed logContext → AC2 · concurrent
  dispatches → AC3 · stale write and race → AC4, AC8 · partial failure of a set move → AC4 · empty
  set → AC4 · malformed settled → AC6 · reload throws → AC8 · other tenant → AC3, AC4.
- Plan review: P36 → R1 · P37 → R2 · P38 → R2 · P39 → R2 · P40 → R4 · P41 → R6 · P42 → R6 · B11 → R2 · B12 → R4 · B13 → R4 · P26 → AC2 · P27 → R1 · P28 → R2 · P29 → AC4 · P6 → AC4 · P8 → D6 · P30 → R2 · P31 → R4 · P32 → R4 · P33 → Planner's call · P34 → R5 · P35 → R5 · P23 → R6 · B7 → R2 · B8 → R4 · B9 → R4 · B10 → R4 · P1 → R1 · P2 → R1 · P3 → AC2 · P4 → R1 · P5 → Planner's call · P7 → R2 · P9 → AC4 · P10 → AC4 · P11 → Planner's call · P12 → R3 · P13 → AC5 · P14 → R3 · P15 → AC7 · P16 → R4 · P17 → R4 · P18 → R4 · P19 → R4 · P20 → not a problem (Replace or coexist now says only a runner with no isOwned makes the extra load) · P21 → R5 · P22 → D4 · P24 → AC5 · P25 → R6 · B1 → Planner's call · B2 → Planner's call · B3 → Planner's call · B4 → Planner's call · B5 → Planner's call · B6 → R5
- Children: FSM-40, FSM-41, FSM-42, FSM-43, FSM-45, FSM-47 (see Tree).
- Approval: "Go for all this build non stop" (Nico, through the coordinator).

## Tree

| Child | Title | Proves | Needs |
|---|---|---|---|
| FSM-40 | Each log line of one dispatch carries the host fields the caller passed | AC1, AC2, AC3 | none |
| FSM-41 | A lost write with no current row reports why after one reload | AC8 | FSM-40 |
| FSM-42 | A developer can move many rows in one SQL write by a tested recipe | AC4 | FSM-41 |
| FSM-43 | A developer can mark states as valid ends that keep their edges | AC5, AC6, AC7, AC9 | FSM-40, FSM-42, and #37 merged into `dev` for AC7 |
| FSM-45 | A developer can store a write-once status with a machine that has no events (added mid-run: bypassed plan review) | AC10 | #37 merged into `dev` for its explore case |
| FSM-47 | A developer can battle-test a machine with inputs that fast-check generates (added mid-run: bypassed plan review) | AC11 | none |

Scenario → child: AC1 to AC3 → FSM-40 · AC8 → FSM-41 · AC4 → FSM-42 · AC5 to AC7, AC9 → FSM-43 · AC10 → FSM-45 · AC11 → FSM-47.
The improvement changelog entry lands on FSM-41, the feature entry on FSM-43. Bodies:
`.context/bodies/c1.md` to `c4.md`, tree `.context/tree-FSM-39.json`.
