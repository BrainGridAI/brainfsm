# FSM-10: A workflow engine can tell why a transition did not happen and which rule decided it

**Type:** feature · **Size (predicted):** large (T3: over a T2 size limit (16 files of 12, ? lines of 600; 9 subsystems)) · **Parent:** FSM-10

## Goal

A developer who runs a workflow on `brainfsm`, such as an order that moves from placed to paid to
shipped, gets one exact answer from every transition: which rule decided it, or the one reason it
did not happen. Today a guard that crashes, a missing
payload and a corrupt state all look like an ordinary refusal, and a missing payload can even
succeed. The developer also gets typed effect intents with an id that a handler or an outbox can
dedupe on. These five changes (gaps L1, L2, L3, L5 and L6 of the kit FSM audit, SKL-949) ship
together in one release, `0.2.0`. The audit names where each request came from; each
requirement below stands on a general use case (orders, payments, documents), and `brainfsm`
stays a general-purpose library with no knowledge of any one host (D4). Gaps L4, L7, L8 and L9 are separate issues
for a later minor release (D1).

**Fails if:**

- a guard that throws, or returns a value that is not a boolean, gives `GUARD_BLOCKED`, or any
  effect runs after it.
- an event declared with `payload()` succeeds when the caller sends no payload.
- a `0.1.x` caller upgrades and the changelog does not name each change that breaks them.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/FSM-10/660b57be-4a21-421c-beca-161fa7cbd3d9 · critic: none (a prototype of contracts only: no screen changes). It shows each gap before and after, the check order, the core and runner contracts, the breaks for 0.1.x callers, the README section and the changelog card.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | none (the npm package in a test) | J1 Tell a refusal from a fault · J2 Name the rule behind a result · J3 Hand effects to the host as typed intents |
| Quality and Operations Engineer | none (runner log records in a test) | J4 Trace a fault in the logs |

Starting state of every scenario: the machine `probe` from the gap report. It has the states
`A` and `B` (`B` is terminal), the event `GO` declared with `payload()`, and one edge
`A` to `B` on `GO` with the effect `SAVE`. A `Given` replaces the part it names. Runner scenarios
use the in-memory adapter of the tests, with a version token that is a number and adds 1 on every commit, the
row `kernos:row-1`, and a second row `rival:row-1` for isolation.

## Surfaces

| Job | Core Engine | Persistence Runner | Graph Verifier and Mermaid |
|---|---|---|---|
| J1 Tell a refusal from a fault | `transition`, `assert`, `can` reasons · AC1, AC3, AC5 | `dispatch`, `dispatchOrThrow` reasons and errors · AC2, AC4, AC6 | no change |
| J2 Name the rule behind a result | `rule` and `refused` on results · AC7 | `rule` on `DispatchSuccess` and the commit log · AC10 | `inspectGraph` edge `rule` · AC11 |
| J3 Hand effects to the host as typed intents | effect entry objects, `intents` on success · AC12 | `intents` in `compareAndSet`, handler `intent` and `token` · AC14, AC19 | no change |
| J4 Trace a fault in the logs | no change (pure calls never log, R7) | `Transition guard fault` log record · AC18 | scanner reserves `rule` and `branch` · AC21 |

## Application Developer

### J1 Tell a refusal from a fault

When a transition does not happen, I want one reason that says whether my rules refused it or my
code or data is wrong, so I fix the right thing and never retry a crash as a refusal.

#### R1 Report a guard fault apart from a refusal

If a guard throws, or returns a value that is not `true` or `false`, then the app must stop the
evaluation of that cell at that branch and return `GUARD_FAULT` with the thrown value or a
`TypeError` as `cause`, the rule of that branch and its index, run no later branch, and give zero
effects.
When no branch of a cell is taken because each branch has a guard and each guard returned
`false`, the app must return `GUARD_BLOCKED`.
When `assert` or `dispatchOrThrow` meets a guard fault, the app must throw `GuardFaultError`
with the same `cause`.
If a guard returns a promise, then the app must attach a rejection handler to it, as it does
today, so a later rejection is never an unhandled rejection.

```gherkin
@AC1 @unit @core
Scenario Outline: A guard result maps to one reason
  Given "A" on "GO" has branch 0 to "B" with the guard <guard>, and branch 1 to "A" with no guard
  When the developer calls transition("A", "GO", {}, {})
  Then the result is <result>
  And branch 1 was taken <fallback> times

  Examples:
    | guard                  | result                                                                    | fallback |
    | throws Error("boom")   | GUARD_FAULT, cause the same Error, rule "A:GO:0", branch 0                 | 0        |
    | throws the string "x"  | GUARD_FAULT, cause "x", rule "A:GO:0", branch 0                            | 0        |
    | returns 42             | GUARD_FAULT, cause TypeError "non-boolean guard", rule "A:GO:0", branch 0  | 0        |
    | returns undefined      | GUARD_FAULT, cause TypeError "non-boolean guard", rule "A:GO:0", branch 0  | 0        |
    | returns a Promise      | GUARD_FAULT, cause TypeError "non-boolean guard", rule "A:GO:0", branch 0  | 0        |
    | returns false          | ok, to "A", rule "A:GO:1"                                                  | 1        |
    | returns true           | ok, to "B", rule "A:GO:0", effects ["SAVE"]                                | 0        |
```

AC1.1 is gap L1 with a fallback added: on the baseline it gives `GUARD_BLOCKED` (pinned today by
FSM-1 AC2.3).

```gherkin
@AC2 @integration @runner
Scenario Outline: The runner tells a guard fault from a guard refusal
  Given the row "kernos:row-1" is in "A" and the only guard of "A" on "GO" <guard>
  When the developer calls dispatch("kernos:row-1", "GO", { payload: {} })
  Then the result is <result>
  And compareAndSet ran 0 times and the SAVE handler ran 0 times
  And dispatchOrThrow on the same row rejects with <error>

  Examples:
    | guard                   | result                                                                    | error                                  |
    | throws Error("boom")    | ok false, reason GUARD_FAULT, rule "A:GO:0", branch 0, cause the Error     | GuardFaultError, cause message "boom"  |
    | returns false           | ok false, reason GUARD_BLOCKED, refused ["A:GO:0"]                         | GuardBlockedError                      |
```

**Scope:** each value a guard can produce: `true`, `false`, a thrown value of any type, and any
other returned value (a number, `undefined`, `null`, a string, an object, a promise). Out: a
guard that never returns (Q4).

#### R2 Refuse a missing payload before any guard

If an event is declared with `payload()` and the caller sends `undefined` as its payload, or sends
none, then `transition` must return `MISSING_PAYLOAD` before it runs any guard, `can` must
return `false`, `assert` must throw `MissingPayloadError`, and `dispatch` and `dispatchOrThrow`
must reject with `MissingPayloadError` before they read the row.
When the caller sends a payload, `null` included, the app must evaluate the cell as before.
If the `dispatch` options are not an object, or hold an invalid `isOwned` or `deferEffects`, then
the runner must keep its `InvalidRunnerConfigError`. The runner must check in this order: the
options, then the event (R3), then the payload. The runner
must read `payload` from the options one time, as today (an inherited `payload` counts), and use
that one value for the check and the transition.

```gherkin
@AC3 @unit @core
Scenario Outline: A payload event without a payload is refused before the guards
  Given the guard of "A" on "GO" is <guard>
  When the developer calls transition("A", "GO", {}<payload>)
  Then the result is <result>
  And the guard ran <runs> times

  Examples:
    | guard                     | payload      | result          | runs |
    | () => true                |              | MISSING_PAYLOAD | 0    |
    | ({payload}) => payload.ok |              | MISSING_PAYLOAD | 0    |
    | none (unguarded)          |              | MISSING_PAYLOAD | 0    |
    | () => true                | , undefined  | MISSING_PAYLOAD | 0    |
    | () => true                | , {}         | ok, to "B"      | 1    |
    | () => true                | , null       | ok, to "B"      | 1    |
```

AC3.1 is gap L2: on the baseline it succeeds with `SAVE`. AC3.2 is the dereference case: on the
baseline it gives `GUARD_BLOCKED`.

```gherkin
@AC4 @integration @runner
Scenario Outline: The runner refuses a missing payload before it reads the row
  Given the row "kernos:row-1" is in <state>
  When the developer calls dispatch("kernos:row-1", "GO"<options>)
  Then dispatch rejects with MissingPayloadError
  And load ran 0 times, compareAndSet ran 0 times and the SAVE handler ran 0 times

  Examples:
    | state | options                  |
    | "A"   |                          |
    | "A"   | , { payload: undefined } |
    | "B"   |                          |
```

**Scope:** every cell of an event declared with `payload()`, guarded, unguarded and shared, and
every payload type, `payload<undefined>()` included. Out: a payload that is present but has the
wrong shape (Q5).

#### R3 Name an unknown state and an unknown event

If the state is not a declared state of the machine, then `transition` must return
`UNKNOWN_STATE`. If the state is declared and the event is not, then it must return
`UNKNOWN_EVENT`. When both are declared and the cell has no edge, it must return
`NO_TRANSITION`. `assert` must throw `UnknownStateError`, `UnknownEventError` or
`NoTransitionError` to match.
The core must check in this order: state, event, edge, payload, guards.
When the runner loads a row, or gets a current row back from a lost write, whose state is not
declared, it must reject with `UnknownStateError` (today a `TypeError`), write nothing and run no
effect. This check stays where it is today, before the ownership check and the attempt count. A
snapshot whose state is not a string, or that lacks `state`, `ctx` or `row`, keeps today's
malformed-snapshot `TypeError`, and this shape check comes first: a snapshot with the state "Z"
and no `ctx` gives the `TypeError`.
If a caller dispatches an event the machine does not declare, then `dispatch` and
`dispatchOrThrow` must reject with `UnknownEventError` before they read the row.

```gherkin
@AC5 @unit @core
Scenario Outline: Each bad input has its own reason
  Given the machine "probe"
  When the developer calls transition(<state>, <event>, {}, {})
  Then the result reason is <reason>

  Examples:
    | state       | event         | reason          |
    | "Z"         | "GO"          | UNKNOWN_STATE   |
    | "__proto__" | "GO"          | UNKNOWN_STATE   |
    | 42          | "GO"          | UNKNOWN_STATE   |
    | "A"         | "NOPE"        | UNKNOWN_EVENT   |
    | "A"         | "constructor" | UNKNOWN_EVENT   |
    | "Z"         | "NOPE"        | UNKNOWN_STATE   |
    | "B"         | "GO"          | NO_TRANSITION   |
    | "B"         | "NOPE"        | UNKNOWN_EVENT   |
```

AC5.1 is gap L3: on the baseline it gives `NO_TRANSITION`.

```gherkin
@AC6 @integration @runner
Scenario Outline: A corrupt stored state is a typed error, not a retry
  Given the row "kernos:row-1" <how> the status "Z"
  And the row "rival:row-1" is in "A"
  When the developer calls dispatch("kernos:row-1", "GO", { payload: {} }) with maxAttempts 2
  Then dispatch rejects with UnknownStateError naming "Z"
  And the SAVE handler ran 0 times
  And the row "rival:row-1" is still in "A"

  Examples:
    | how                                                                  |
    | is stored with                                                       |
    | is in "A", and the first compareAndSet loses to a writer that stores |
```

**Scope:** any value passed to the core as a state or an event (a declared name, an undeclared
string, a prototype key such as `__proto__`, `constructor` or `toString`, and a value that is not
a string), any snapshot the adapter returns from `load` or as `current` (a declared string
state, an undeclared string state, a state that is not a string, a missing `state`, `ctx` or
`row`), and any event passed to `dispatch`. Out: the declared type of `from` and `event` on these
results (Q7).

### J2 Name the rule behind a result

When I replay or audit a transition, I want the id of the rule that decided it, so I can tie each
stored step to one line of my machine.

#### R4 Give every decision and every guard refusal a stable rule id

The app must give each branch a rule id that no other branch of the machine has:
`<from>:<event>:<id>` when the branch declares `id`, and `<from>:<event>:<index>` when it does not,
with each `\` and `:` inside a state or event name written as `\\` and `\:`.
When a transition succeeds, the result must carry the `rule` of the branch taken. When the guards
refuse, the result must carry `refused`: the rule ids of every branch evaluated, in order. A
`GUARD_FAULT` must carry the `rule` of the faulting branch.
If a branch has an own `id` that is not `undefined` and is not a string of 1 to 64 ASCII
characters that starts with `A` to `Z`, `a` to `z` or `_` and holds only those, the digits `0` to
`9`, `_`, `.` and `-`, or two branches of one cell declare the
same `id`, then `defineMachine` must throw `InvalidMachineDefinitionError`.
When the branches of a cell are reordered, a branch with a declared `id` must keep its rule id.
The app must read `id` one time; if `id` is an accessor, then `defineMachine` must throw
`InvalidMachineDefinitionError`.
A result must hold the exact rule id; a log record may show it with control characters replaced,
as the runner does for every logged string today.

```gherkin
@AC7 @unit @core
Scenario Outline: Each result names its rule
  Given "A" on "GO" has branch 0 with id "approve" and guard <g0>, and branch 1 with no id and guard <g1>
  When the developer calls transition("A", "GO", {}, {})
  Then the result is <result>

  Examples:
    | g0      | g1      | result                                              |
    | true    | true    | ok, rule "A:GO:approve"                             |
    | false   | true    | ok, rule "A:GO:1"                                   |
    | false   | false   | GUARD_BLOCKED, refused ["A:GO:approve", "A:GO:1"]   |
    | false   | throws  | GUARD_FAULT, rule "A:GO:1", branch 1                |
```

```gherkin
@AC8 @unit @core
Scenario Outline: Rule ids stay stable and distinct
  Given <machine>
  When the developer takes <branch>
  Then the result carries the rule <rule>

  Examples:
    | machine                                                                    | branch                   | rule           |
    | "A" on "GO" has [approve, reject] with ids "approve" and "reject"           | approve                  | "A:GO:approve" |
    | the same machine with the order [reject, approve]                          | approve                  | "A:GO:approve" |
    | states "A:B" and "A", events "C" and "B:C", edges "A:B" on "C" and "A" on "B:C" | the edge of "A:B" on "C" | "A\:B:C:0"     |
    | the same machine                                                           | the edge of "A" on "B:C" | "A:B\:C:0"     |
```

```gherkin
@AC9 @unit @core
Scenario Outline: A bad branch id is refused at definition
  Given "A" on "GO" has two branches with the ids <ids>
  When the developer calls defineMachine
  Then the result is <result>

  Examples:
    | ids                     | result                                  |
    | "x" and "x"             | InvalidMachineDefinitionError           |
    | "" and "y"              | InvalidMachineDefinitionError           |
    | "   " and "y"           | InvalidMachineDefinitionError           |
    | "1" and "y"             | InvalidMachineDefinitionError           |
    | "a:b" and "y"           | InvalidMachineDefinitionError           |
    | 7 and "y"               | InvalidMachineDefinitionError           |
    | "équipe" and "y"        | InvalidMachineDefinitionError           |
    | a getter and "y"        | InvalidMachineDefinitionError           |
    | undefined and "y"       | a machine, rules "A:GO:0" and "A:GO:y"  |
    | "x" and "y"             | a machine                               |
```

```gherkin
@AC10 @integration @runner
Scenario: The runner reports the rule it committed
  Given the row "kernos:row-1" is in "A" and "A" on "GO" has one branch with id "approve"
  When the developer calls dispatch("kernos:row-1", "GO", { payload: {} })
  Then the result is ok with rule "A:GO:approve"
  And the "Transition committed" log record carries rule "A:GO:approve"
```

```gherkin
@AC11 @unit @tooling
Scenario: The graph names the same rule ids
  Given "A" on "GO" has one branch with id "approve"
  When the operator calls inspectGraph on the machine
  Then the edge "A" to "B" on "GO" carries rule "A:GO:approve"
  And toMermaid prints the same text as before the change
```

**Scope:** branches in `transitions` and in `shared` blocks (a shared branch gets one rule id per
source state); a declared `id` as an own property: absent or `undefined` (the index), a string,
or any other value. Out: a rule id on a refusal that reaches no branch: `UNKNOWN_STATE`,
`UNKNOWN_EVENT`, `NO_TRANSITION` (R3) · `MISSING_PAYLOAD` (R2).

### J3 Hand effects to the host as typed intents

When a transition commits, I want each effect as a typed intent with its data and an id, so my
handler or my outbox can run it one time per commit.

#### R5 Accept typed effect intents with idempotency fields

Where a branch lists an effect as an object `{ type, data }`, the app must accept it with `type`
as the effect tag and a frozen copy of `data`. A string entry must keep working as `{ type }`.
When a transition succeeds, the result must keep `effects` as the list of tags and add `intents`,
each with `type`, `id` (`<rule>#<position>`) and `data` when declared.
When the runner commits, it must pass `intents` to `compareAndSet`, and give each handler, inline
or through `deferEffects`, its own `intent` and the `token` that the write replaced. A key built
from the entity key, that token and the intent id must be the same for each delivery of one
commit, and different for two commits, when the adapter never reuses a token for an entity.
The app must read `type` and `data` only as own data properties of the entry, one time each; an
inherited or accessor `type` or `data` must make `defineMachine` throw
`InvalidMachineDefinitionError`.
If an entry is neither a string nor a plain object (prototype `Object.prototype` or `null`; an
array, a function or a class instance is not), has no string `type`, or `data` holds a value
outside plain data, then `defineMachine` must throw `InvalidMachineDefinitionError`.

```gherkin
@AC12 @unit @core
Scenario: An object effect becomes a typed intent
  Given "A" on "GO" lists the effects ["AUDIT", { type: "SAVE", data: { table: "orders" } }, "AUDIT"]
  When the developer calls transition("A", "GO", {}, {})
  Then the result has effects ["AUDIT", "SAVE", "AUDIT"]
  And intents [{ type: "AUDIT", id: "A:GO:0#0" }, { type: "SAVE", id: "A:GO:0#1", data: { table: "orders" } }, { type: "AUDIT", id: "A:GO:0#2" }]
  And the intents, their data and the effects are frozen
  And the caller's data object is still not frozen
```

AC12 is gap L6 in the proposed form: on the baseline an object entry throws
`InvalidMachineDefinitionError`.

```gherkin
@AC13 @unit @core
Scenario Outline: An effect entry is checked at definition
  Given "A" on "GO" lists the effect <entry>
  When the developer calls defineMachine
  Then the result is <result>

  Examples:
    | entry                                               | result                         |
    | { data: {} }                                        | InvalidMachineDefinitionError  |
    | { type: 7 }                                         | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: () => 1 }                     | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: new Date() }                  | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: a cycle }                     | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: { n: NaN } }                  | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: [1, , 3] }                    | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: an object with a getter }     | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: an object with a symbol key } | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: an array with a getter at 0 } | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: an array with an extra key }  | InvalidMachineDefinitionError  |
    | an entry whose type is inherited, not own           | InvalidMachineDefinitionError  |
    | an entry whose type is a getter                     | InvalidMachineDefinitionError  |
    | an entry whose data is a getter                     | InvalidMachineDefinitionError  |
    | an entry whose data is inherited, not own           | InvalidMachineDefinitionError  |
    | { type: "SAVE", data: { a: shared, b: shared } }    | a machine                      |
    | { type: "SAVE", data: Object.create(null) }         | a machine                      |
    | { type: "SAVE", data: undefined }                   | a machine, intent with no data |
    | "SAVE"                                              | a machine                      |
```

```gherkin
@AC14 @integration @runner
Scenario: One commit gives one key, and a lost write gives none
  Given the row "kernos:row-1" is in "A" with token 7, and "A" on "GO" lists { type: "SAVE", data: { table: "orders" } }
  And a second dispatcher loads "kernos:row-1" at token 7 at the same time, and its compareAndSet commits first, so the first compareAndSet is lost
  When the developer calls dispatch("kernos:row-1", "GO", { payload: {} }) with maxAttempts 1
  Then the result reason is CONFLICT and its SAVE handler ran 0 times
  And the winning compareAndSet got intents [{ type: "SAVE", id: "A:GO:0#0", data: { table: "orders" } }]
  And the winning SAVE handler ran 1 time with intent id "A:GO:0#0", token 7 and key "kernos:row-1"
  And no handler ran for "rival:row-1"
```

```gherkin
@AC19 @integration @runner
Scenario Outline: Deferred and retried commits hand over the right intent and token
  Given the row "kernos:row-1" is in "A" with token 7, and "A" on "GO" loops to "A" with the effects ["SAVE", "SAVE"]
  When <act>, each dispatch with the options { payload: {} }
  Then the SAVE handler calls are <calls>

  Examples:
    | act                                                                                          | calls                                          |
    | the developer dispatches with deferEffects and runs runPostCommit                             | 2: ids "A:GO:0#0" and "A:GO:0#1", both token 7  |
    | the developer dispatches with deferEffects and the host transaction rolls back               | 0                                              |
    | the developer dispatches with maxAttempts 2 and the first write loses to a commit of the same A to A loop that sets token 8 | 2 on the retrying runner: ids "A:GO:0#0" and "A:GO:0#1", both token 8 (the competing runner has its own handler spy) |
    | the developer dispatches two times, one after the other                                      | 4: two with token 7, two with token 8          |
```

**Scope:** effect entries in `transitions` and `shared` blocks. Plain data is a string, a finite
number, a boolean, `null`, a dense array of plain data, or an object whose prototype is
`Object.prototype` or `null` with only own enumerable string-keyed data properties holding plain
data; an array must have only its index data properties and `length`, with no accessor, extra
property or symbol key; a value may appear more than once if it holds no cycle, and `data: undefined` means no data.
Out: data computed per call from `ctx` or `payload` (Q3) · data typed per effect tag (Q3) ·
one run per logical dispatch when a caller resends a dispatch after a lost response, or the
adapter reuses a token for an entity (Q6).

## Quality and Operations Engineer

### J4 Trace a fault in the logs

When a guard crashes in production, I want one error record with the rule and the error, so I
find the broken guard without a reproduction.

#### R6 Log a guard fault once, with its rule

When the runner meets a guard fault and a logger is configured, it must call the logger's `error`
one time with `Transition guard fault` and the `from`, the `event`, the `rule`, the `branch`, the
attempt and the error as a safe string, after it strips the `PROTECTED_KEYS` from the
correlation fields, and must log no `Transition committed` record for that attempt.
The static correlation scanner must refuse `rule` and `branch` as correlation keys in each form in
which it refuses `error` and `effect` today, and must accept the 4 new error classes as members
of a `brainfsm` namespace import.

```gherkin
@AC18 @integration @runner
Scenario Outline: A guard fault leaves one clean error record
  Given the row "kernos:row-1" is in "A" and correlate returns { organizationId: "kernos", runId: "r1", rule: "x" }
  And the guard of "A" on "GO" throws <thrown>
  When the developer calls dispatch("kernos:row-1", "GO", { payload: {} })
  Then the logger got 1 error record "Transition guard fault" with from "A", event "GO", rule "A:GO:0", branch 0, runId "r1" and error <text>
  And the record has no organizationId key, and its rule is "A:GO:0"
  And the logger got 0 "Transition committed" records

  Examples:
    | thrown                                 | text                    |
    | Error("boom")                          | "boom"                  |
    | the string "x"                         | "x"                     |
    | an object with a cycle                 | "[object Object]"       |
    | an Error whose message getter throws   | a string, and no throw  |
```

```gherkin
@AC21 @unit @tooling
Scenario Outline: The scanner refuses a correlation key the runner owns
  Given a machine file whose exported correlate returns { runId: run.id, <key>: run.x }
  When the operator runs assertCorrelatedMachines over it
  Then the result is <result>

  Examples:
    | key    | result                                     |
    | rule   | a MachineCorrelationError naming "rule"    |
    | branch | a MachineCorrelationError naming "branch"  |
    | runId2 | no error                                   |
    | the computed key ["rule"] | a MachineCorrelationError (the existing computed-key refusal) |
```

**Scope:** a configured logger, whatever it returns or throws (a throwing sink is isolated as
today), every thrown value form of R1, and each correlate form the scanner reads today: its
recognition forms do not change, only its reserved names gain `rule` and `branch`, and a namespace
import that reads a new error class. Out: a runner with no logger, which logs nothing (R7).

## Always

#### R7 Pure calls stay silent and the shared results stay frozen

The app must keep `transition`, `assert`, `can`, `validEvents` and `isTerminal` free of logs and
free of `correlate` calls. In the core, each success result must be one frozen object per branch, and each `NO_TRANSITION`,
`GUARD_BLOCKED` and `MISSING_PAYLOAD` result one frozen object per cell, returned on every call, with frozen
`effects`, `intents`, `refused` and intent data. An `UNKNOWN_STATE`, `UNKNOWN_EVENT` or
`GUARD_FAULT` result is built per call and frozen at its top level; its `cause` and the caller's
input stay the caller's own objects, not frozen and not copied.
Logs come only from the runner, and only through a configured `FsmLogger`.

```gherkin
@AC15 @unit @core
Scenario Outline: Shared results are frozen and reused
  Given the machine "probe" with a guard <guard>
  When the developer calls transition twice with <input>
  Then <identity>
  And the result is frozen
  And no console method and no correlate function ran

  Examples:
    | guard                       | input                 | identity                                   |
    | returning true              | ("A", "GO", {}, {})   | both calls return the same object          |
    | returning false             | ("A", "GO", {}, {})   | both calls return the same object          |
    | returning true              | ("A", "GO", {})       | both calls return the same object          |
    | returning true              | ("B", "GO", {}, {})   | both calls return the same object          |
    | returning true              | ("Z", "GO", {}, {})   | the calls return two objects               |
    | throwing a mutable object e | ("A", "GO", {}, {})   | the cause is e itself, and e is not frozen |
```

```gherkin
@AC20 @unit @core
Scenario: The other pure methods stay silent
  Given the machine "probe" with a correlate function and a guard that throws
  When the developer calls assert, can, validEvents and isTerminal on "A" and "GO" with the payload {}
  Then no console method and no correlate function ran
```

**Scope:** the pure methods `transition`, `assert`, `can`, `validEvents` and `isTerminal`, each
core result kind of R1 to R5 (runner results are built per dispatch), and the runner's log path. Out: the records the runner logs on purpose
(R6).

#### R8 Stay inside the bundle ceiling

The app must keep zero runtime dependencies (K2), and each of the three gzip measurements of the
core (the `dist/` closure, the tree-shaken bundle and the bundled package closure) must stay at
or below the core ceiling (K1).

```gherkin
@AC16 @unit
Scenario: The build stays inside the ceiling
  Given the build of this plan
  When the maintainer runs pnpm build and the package checks
  Then the dist closure, the tree-shaken bundle and the package closure are each at or below K1 gzipped
  And package.json has no dependencies
  And README.md and docs/comparison.md state the measured numbers
```

**Scope:** the three gzip measurements that `tests/unit/package-and-docs.test.ts` takes, and the
runtime dependencies of `package.json`. Out: the size of `brainfsm/runner`, `brainfsm/testing`
and `brainfsm/mermaid`, which have no ceiling today (D3).

#### R9 A 0.1.x machine with valid input keeps its results

When a `0.1.x` machine definition gets a declared state, a declared event, a payload that is not
`undefined` for each `payload()` event, and guards that return booleans, the app must return the
same `ok`, `from`, `event`, `to`, `effects` and `reason` as `0.1.1`.

```gherkin
@AC17 @unit @core
Scenario: The 0.1.1 conformance machines keep their legacy fields
  Given the 20 machines of tests/unit/conformance-and-perf.test.ts and the machines of tests/unit/core-machine.test.ts and tests/unit/testing-and-mermaid.test.ts
  And a table of transitions on them, recorded on the baseline build, that takes each branch of each cell with a true guard at least one time, and covers each NO_TRANSITION and GUARD_BLOCKED cell
  When the developer runs the same transitions on this build
  Then each result has the same ok, from, event, to, effects and reason as the recorded one
```

**Scope:** `0.1.x` machine definitions whose branches have no own `id`, or an own `id` that R4
accepts (it changes only `rule`), and calls with the inputs named above. Out: a branch with an own `id` that R4 refuses (R4) · a
`payload<undefined>()` event called with `undefined` (R2) · a guard that throws or returns a
value that is not a boolean (R1) · tests that compare whole result objects, which see the new
fields (D3).

#### R10 The library stays general purpose

The app must hold no host-domain word (K3) in `src/`, `docs/`, `README.md`,
`changelog/entries/` or the test files this plan creates, except where an allow-list entry of the
guard test names the file, the word and the general meaning that makes it fit.
If a host-domain word appears in one of those places with no allow-list entry, or an allow-list
entry has no reason, then the check run must fail and name the file, the line and the word.

```gherkin
@AC22 @unit
Scenario Outline: The general-purpose guard refuses host-domain words
  Given the repository tree of this plan <change>
  When the maintainer runs the general-purpose guard test
  Then the test <result>

  Examples:
    | change                                                                   | result                                                  |
    | with no change                                                           | passes                                                  |
    | with "// run the next kit stage" added to src/core/machine.ts            | fails, naming src/core/machine.ts, the line and "kit"    |
    | with "a sandbox for each check run" added to docs/api.md                 | fails, naming docs/api.md, "sandbox" and "check run"     |
    | with "Approval and consent flow" added to README.md                      | fails, naming README.md, "approval" and "consent"        |
    | with an allow-list entry that has an empty reason                        | fails, naming the entry                                  |
    | with "import { defineMachine } from \"@braingrid/brainfsm\"" in docs/api.md | passes (the package name is on the allow list)     |
```

**Scope:** the K3 words in any letter case, where a word counts when no letter or digit touches it
on either side (so `kit_stage`, `kit-stage` and `Kit.` count, and `kitchen` does not), and "check
run" with any white space, a line break included, between the two words; in `src/`, `docs/`
(generated `docs/changelog.md` included), `README.md`, `changelog/entries/` and the test files
this plan creates, which the guard names in a fixed list. An allow-list entry names a file, a
word, the exact text of the allowed occurrence (for example `@braingrid/brainfsm`) and a
reason, and it allows only that text, so another use of the word in the same file still fails. Out: `CLAUDE.md`, `AGENTS.md`, `.kit/`, `.braingrid/`, the
repository's own tooling (`vitest.config.ts`, `tests/unit/kit-test-workers.test.ts`, `scripts/`)
test files that exist at the baseline, and the guard test file itself, which must hold the words
to test them (D4).

#### R11 Every new API has a general worked example and a test that runs it

Where this plan adds a public API (the `rule`, `refused` and `intents` fields, the branch `id`, the
`{ type, data }` effect entry, the four reasons `GUARD_FAULT`, `MISSING_PAYLOAD`,
`UNKNOWN_STATE` and `UNKNOWN_EVENT`, the four error classes, the handler `intent` and `token`, and
`intents` in `compareAndSet`), `docs/api.md` must show it in a worked example on an order or a
payment machine, and a test must run that same example code and check the result the docs state.

```gherkin
@AC23 @unit
Scenario Outline: Each docs example runs and gives the result the docs state
  Given the worked example for <api> in docs/api.md, taken from docs/examples/order-workflow.ts
  When the maintainer runs the docs example test
  Then the example runs, and its result equals <result>, the value the docs print

  Examples:
    | api                       | result                                                                   |
    | rule on success           | ok, to "PAID", rule "PLACED:PAY:card"                                     |
    | refused                   | GUARD_BLOCKED, refused ["PLACED:PAY:card", "PLACED:PAY:invoice"]          |
    | GUARD_FAULT               | GUARD_FAULT, rule "PLACED:PAY:card", branch 0, cause "card service down"  |
    | MISSING_PAYLOAD           | MISSING_PAYLOAD for PAY with no payment                                   |
    | UNKNOWN_STATE             | UNKNOWN_STATE for the stored status "LOST"                                |
    | UNKNOWN_EVENT             | UNKNOWN_EVENT for "REFUND_ALL"                                            |
    | intents                   | intents [{ type: "SEND_RECEIPT", id: "PLACED:PAY:card#0", data: { template: "receipt" } }] |
    | handler intent and token  | the SEND_RECEIPT handler gets intent id "PLACED:PAY:card#0" and token "3" |
    | intents in compareAndSet  | the outbox row key `["kernos","order-17","3","PLACED:PAY:card#0"]`, the JSON array of the tuple with the tenant first (0.3.0, FSM-27, puts the machine name before it: `["order","kernos","order-17","3","PLACED:PAY:card#0"]`) |
    | error classes             | assert throws GuardFaultError, MissingPayloadError, UnknownStateError and UnknownEventError |
    | inspectGraph rule         | the edge PLACED to PAID on PAY carries rule "PLACED:PAY:card"           |
    | dispatch rule and intents | dispatch of PAY on order-17 is ok with rule "PLACED:PAY:card" and its intents |
    | dispatch refused          | dispatch of PAY with a declined card gives GUARD_BLOCKED with refused ["PLACED:PAY:card", "PLACED:PAY:invoice"] |
```

```gherkin
@AC24 @unit
Scenario Outline: Each docs code block of a new API equals its example source
  Given docs/api.md marks a code block with `<!-- example: <name> -->` and docs/examples/order-workflow.ts marks a region with `// #region <name>` and `// #endregion`
  When <change> and the maintainer runs the docs example test
  Then the test <result>

  Examples:
    | change                                                  | result                                        |
    | nothing changes                                         | passes: each of the 13 names of AC23 has one block equal to its one region |
    | both markers of "refused" are deleted                   | fails, naming "refused" as missing            |
    | a second region "intents" is added                      | fails, naming "intents" as duplicated         |
    | a region "rule on success" has no `// #endregion`       | fails, naming "rule on success" as unpaired   |
    | one line of the "GUARD_FAULT" block in docs/api.md changes | fails, naming "GUARD_FAULT" as different   |
```

**Scope:** each public API in the list above. Out: none.

#### R12 No dependency or option exists for one host only

The app must keep `dependencies` empty (K2), must keep `devDependencies` free of any package of
one host's workflow tooling, and must add no option, hook or default that only one host uses:
each new option and field of this plan must serve the general use cases of R11.

```gherkin
@AC25 @unit
Scenario: The package depends on no host tooling
  Given package.json of this plan
  When the maintainer runs the package checks
  Then dependencies is empty
  And no name and no npm alias target in dependencies, devDependencies, peerDependencies or optionalDependencies contains "kit", "skills" or "braingrid"
```

**Scope:** `dependencies`, `devDependencies`, `peerDependencies` and `optionalDependencies` of
`package.json` with their npm alias targets, and each public option and field this plan adds.
Out: a host-only behaviour inside existing code with no new option, which the review checks
against D4 (D4).

## Docs and changelog

**Changelog** (feature), the text a customer reads:

> **Every transition says which rule decided it, or exactly why it did not happen.**
> `transition`, `assert` and `dispatch` now tell a refusal from a fault: `GUARD_FAULT` (a guard
> threw or returned a value that is not a boolean, with the error as `cause`), `MISSING_PAYLOAD`,
> `UNKNOWN_STATE` and `UNKNOWN_EVENT` join `NO_TRANSITION` and `GUARD_BLOCKED`. Each success
> carries the `rule` it took, and each guard refusal lists the rules it `refused`. Effects can be
> typed intents with data and an id for idempotent handlers.
>
> - **Breaking: a guard that throws or returns a value that is not a boolean now gives
>   `GUARD_FAULT`**, and `assert` and `dispatchOrThrow` throw `GuardFaultError`, not
>   `GuardBlockedError`.
> - **Breaking: an event declared with `payload()` and called with no payload, or with
>   `undefined`, now fails with `MISSING_PAYLOAD`.** In `0.1.x` `transition` could succeed, and
>   `dispatch` threw `InvalidRunnerConfigError` for a missing option but accepted `undefined`;
>   now `dispatch` rejects with `MissingPayloadError` in both cases. A `payload<undefined>()`
>   event must become `payload<null>()`, and its callers send `null`.
> - **Breaking: an unknown state or event now gives `UNKNOWN_STATE` or `UNKNOWN_EVENT`**, not
>   `NO_TRANSITION`, and `assert` throws `UnknownStateError` or `UnknownEventError`. A stored row
>   with an undeclared state makes `dispatch` reject with `UnknownStateError`, not `TypeError`.
>   `dispatch` with an undeclared event rejects with `UnknownEventError` before it reads the row,
>   so it no longer gives `NOT_FOUND`, `OWNERSHIP_LOST` or `NO_TRANSITION` for it.
> - **Breaking for exhaustive `switch` statements and fixtures:** `TransitionFailureReason`,
>   `DispatchFailureReason` and `BrainFsmErrorCode` have new members, results and `inspectGraph` edges have new fields, and
>   `TransitionBranch.effects` accepts objects.
> - **Breaking for branches that already carry an `id` property:** `defineMachine` now checks it.
> - **Breaking for a `correlate` that returns `rule` or `branch`:** the scanner refuses those keys,
>   and the runner drops them from its log records, as it does for `error` and `effect`.
> - **Name a branch with `id`** to keep its rule id when you reorder branches.
> - **List an effect as `{ type, data }`**: the result adds `intents`, the adapter gets them in
>   `compareAndSet` to write an outbox in the same transaction, and each handler gets its
>   `intent` and the replaced `token`.

**Docs**

- `README.md`: the result shapes, the reason table, rule ids, effect intents, the measured sizes,
  and a "Moving from 0.1.x" section with each break above.
- `docs/api.md`: the new reasons, errors, `rule`, `refused`, `id`, `intents` and handler fields.
- `docs/architecture.md`: the check order (R3), the guard fault path, the rule id encoding, and
  the frozen rule and intent tables.
- `docs/adapters.md`: `intents` in `compareAndSet`, an outbox example keyed on the entity key, the
  token and the intent id, why the token must never be reused for an entity, an injective
  encoding of that tuple, and `UnknownStateError` for a corrupt row. The existing idempotency
  recipes (`README.md` line 264, `docs/adapters.md` lines 127 and 641) change to key on the intent
  id, since two intents of one tag share a destination and a version.
- `CLAUDE.md`: the "Guard failure safety" line names `GUARD_FAULT`, RB2 states the K1 value, and
  the guards table gains the general-purpose guard (R10).
- `docs/api.md`: one worked order and payment example per new API, taken from
  `docs/examples/order-workflow.ts` (R11).
- `README.md`: the CI badge that names the repository's merge status is removed (R10).

## Constraints

- **K1 Core ceiling:** each gzip measurement of the core `<= 4,128` B (D6, which replaced D5's
  `4,096` B and D3's `3,584` B; it was `3,072` B, and
  the baseline is `3,067` B). Source: D6, which replaces RB2's value in `CLAUDE.md`,
  `K1_MAX_GZIP_BYTES` in `scripts/build.mjs` and `tests/unit/package-and-docs.test.ts`.
- **K2 Runtime dependencies:** `0`. Source: CLAUDE.md, Isomorphic purity.
- **K3 Host-domain words:** kit, factory, stage, review, round, finding, shard, check run,
  approval, consent, merge, release, sandbox, task, braingrid. Source: Nico's general-purpose rule
  (D4).

## Assumptions

- The baseline core closure is `3,067` B of `3,072` B, so the five changes cannot fit without a
  higher ceiling or a move of code out of the core. Checked: `pnpm build` on `f2717ab`.
- `assert` already keeps a guard's error as `cause` through the internal `evaluate`, so the fault
  path exists and only the public result loses it. Checked: `src/core/machine.ts`
  (`evaluateDetailed`).
- The runner reads `guardError` from `internal.evaluate`, logs `NoTransition` and
  `Guard blocked`, builds its own failure objects, checks the destination and the effect tags of a
  success, and maps reasons to errors in one `switch`. Checked: `src/runner/index.ts` lines 995 to
  1035 and 1218.
- The runner rejects an undeclared stored state with a `TypeError` in `normalizeSnapshot`, on
  `load` and on a lost write's `current`, before `evaluate`. Checked: `src/runner/index.ts`
  `loadSafe`.
- The runner throws `InvalidRunnerConfigError` when a payload event has no `payload` option, and
  accepts `{ payload: undefined }`. Checked: `src/runner/index.ts` lines 961 to 970.
- Tests that pin today's behaviour and change with this plan: FSM-1 AC2.3 and the non-boolean
  guard cases in `tests/unit/core-machine.test.ts`, `tests/unit/correlate-isolation.test.ts` lines
  334, 364 and 417, and `tests/integration/runner-cas-concurrency.test.ts` lines 1237 and 1448.
  Checked: `grep GUARD_BLOCKED tests`.
- Every gap reproduces on `dev` at `f2717ab` with the script of the gap report: the output
  matches the report line for line. Checked: `.context/repro-dev.log`.
- `0.x` semver lets a minor release break the API. Checked: the semver spec, item 4.

## Decisions

- **D1** (made): L1, L2, L3, L5 and L6 ship first, in one release the kit pins; L4, L7, L8 and L9
  come later as their own issues. Decided: Nico, through the kit FSM audit brief.
- **D2** (made): this plan changes neither the kit nor the skills repository. Decided: Nico.
- **D3** (made): Q1 is answered yes: K1 becomes `3,584` B for all three gzip measurements, and
  the plan ships as `0.2.0` (Q2 yes), built as one pull request into `dev` with no npm release in
  it. Decided: Nico, "go on FSM-10. The plan default stands: raise the core size ceiling to
  3,584 gzipped bytes (Q1 yes)."
- **D4** (made): `brainfsm` stays a general-purpose FSM library with no knowledge of one host.
  No host-domain word (K3) in code, types, docs, examples, new tests or the changelog, pinned by a
  guard test with a reasoned allow list; each new API has a general worked example and a test;
  no host-only dependency, option, hook or default. A host need that is not general stays out of
  the library and goes back to its owner. The plan may name the audit gap a change came from.
  The guard reads `src/`, `docs/`, `README.md`, `changelog/entries/` and the new test files, and
  leaves out repository tooling and the tests that exist at the baseline. Decided: Nico, passed on
  by the coordinator, "brainfsm stays a general-purpose FSM library with no kit domain knowledge."
- **D5** (made): K1 becomes `4,096` B for all three gzip measurements, in place of D3's
  `3,584` B: with L1, L2, L3 and L5 built the core was `3,534` B, and L6 adds `400` B (`3,934` B
  measured). Decided: Nico, "yes, raise K1 to 4,096 B for all three measurements. Go on with C5
  and finish FSM-10."
- **D6** (made): K1 becomes `4,128` B for all three gzip measurements, in place of D5's
  `4,096` B, so the core can mark every guard promise handled (review finding FND48). Decided:
  Nico, "Nico chose A: fix FND48 now. Raise the core ceiling K1 from 4,096 B to 4,128 B gzipped.
  Record that frozen promises stay unfixable and that the core mutates the returned value, in the
  PR and in the changelog in general-purpose words."
- **Q1** (answered by D3): raise K1 from `3,072` B to `3,584` B for all three gzip measurements? The five
  changes add four reasons, two result fields, rule id encoding, intent compilation and four
  error classes to a core that has `5` B left. Recommendation: yes, `3,584` B, because the other
  way (a separate diagnostics entrypoint) leaves the default `transition` with the L2 and L3
  faults the kit asked to remove. Default: `3,584` B, and the build reports the real numbers.
- **Q2** (answered by D3): ship as `0.2.0`, with L4, L7, L8 and L9 in `0.3.0`, and the breaks listed in the
  changelog and the README? Recommendation: yes, because `0.x` allows a breaking minor and
  `1.0.0` should wait for L4 and L7, which change the result again. Default: `0.2.0`.
- **Q3** (open): data computed per call, or typed per effect tag in the machine generics?
  Recommendation: not in `0.2.0`, because per-call data needs a pure function that can fault, and
  typed data per tag changes every machine generic. `data` is typed as `PlainData`, and the
  handler already gets `ctx` and `payload`. Default: not in `0.2.0`.
- **Q4** (open): bound the run time of a guard? Recommendation: no, because the core is
  synchronous and a bound needs a clock; a guard that never returns is a host bug. Default: no
  bound.
- **Q5** (open): check the shape of a payload that is present? Recommendation: no, because the
  TypeScript type and the guard own the shape, and a schema check needs a validator the core does
  not ship. Default: presence only.
- **Q7** (open): type `from` and `event` as `unknown` on `UNKNOWN_STATE` and `UNKNOWN_EVENT`?
  Recommendation: no, keep the declared types and echo the caller's value, because a TypeScript
  caller cannot pass an undeclared value without a cast, and `unknown` would widen `from` on
  every failure for every caller. Default: declared types.
- **Q8** (open): one issue per gap? Recommendation: L1, L2, L3, L5 and L6 become one child each
  at `/kit-materialize`, and L4, L7, L8 and L9 are filed now in Backlog with this parent as their
  source, so the first five ship in one pull request and one release (D1). Default: that split.
- **Q6** (open): give one effect run per logical dispatch when a caller resends after a lost
  response, or when the adapter has no changing token? Recommendation: no, because only the host
  knows its operation id and how to encode its own key and token; the docs show an operation id
  in the payload, an injective encoding of the whole tuple (entity key, token, intent id), for
  example `JSON.stringify([key, token, intent.id])` where the key and the token are each a string (an
  adapter with any other key or token maps it to a string that it never reuses for another value,
  or gets no per-commit key), and an outbox keyed on it.
  Default: per commit only.

## Technical design

### Approach

All five changes live in the compiled cell table of `src/core/machine.ts`, so the hot path stays
two lookups and one array read. Each branch compiles once to a frozen success result that also
holds `rule` and `intents`. Each guarded cell compiles a frozen `GUARD_BLOCKED` result with its
`refused` list, and each cell of a payload event compiles a frozen `MISSING_PAYLOAD` result, so
the payload check is one flag read before the guard loop and the unconditional fast path. An
unknown state or event returns a result built per call, since the bad value is in it. A guard
fault builds one result per call that holds `cause`, `rule` and `branch`.

`assert` maps each reason to its error class. The runner keeps its pre-load payload check and
turns it into `MissingPayloadError` for a missing option and for `undefined`; turns the
`normalizeSnapshot` `TypeError` for an undeclared state into `UnknownStateError` on both paths;
maps `GUARD_FAULT` to its own log record and failure; passes `intents` to `compareAndSet`; and
calls each handler once per intent with `intent` and `token`, inline or through `runPostCommit`.
Handler lookup stays by tag.

Planner's call: a missing payload is `undefined`, not an absent argument, because the method
wrappers always pass a fourth argument and `null` is a value a caller chose (R2).
Planner's call: the core order is state, event, edge, payload, guards (R3), so a payload event on
a state with no edge says `NO_TRANSITION`; the runner checks the event and the payload first, before any read,
because a call without its payload is a caller error on every row (AC4).
Planner's call: the rule id escapes `\` and `:` in names, and a declared `id` cannot start with a
digit or hold `:`, so two branches never share a rule id (R4).
Planner's call: intent `data` is copied and deeply frozen at definition, with each property read
one time (R5), so a success stays allocation free and pure, and the caller's object stays its
own.
Planner's call: `EffectHandler` gains the effect tag and `Token` as type parameters with
defaults, so a 0.1.x explicit handler type still compiles.
Planner's call: R9 holds by design for every 0.1.x machine in its scope, and AC17 checks it on
every machine the test suites define; no generator of random machines is added.
Planner's call: the docs examples live in `docs/examples/order-workflow.ts`, typechecked through
`tsconfig.json`, and `docs/api.md` holds marked copies of its regions, so one test both runs
the examples and checks the docs text (R11).
Planner's call: the guard keeps general technical terms on its allow list with a reason (the
package name `@braingrid/brainfsm`, the repository `BrainGridAI/brainfsm`, "JSX factory",
"round trip", an array `merge` helper, a Node release, a `task` callback parameter) and rewords
the two comments that use "adversarial review" and "CI release gate" (R10).
Planner's call: the runner logs the fault error through its existing `formatErr`, never the raw
value (R6).
Planner's call: the rollout check runs the gap report's script with the L6 descriptor written in
the `0.2.0` form and a call to `transition` that prints the result, since the report's
`{ kind, key }` form is not the contract and a machine object has no intent list.

```mermaid
flowchart LR
  call["transition(state, event, ctx, payload)"] --> s{state declared?}
  s -- no --> US[UNKNOWN_STATE]
  s -- yes --> e{event declared?}
  e -- no --> UE[UNKNOWN_EVENT]
  e -- yes --> c{cell has edges?}
  c -- no --> NT[NO_TRANSITION]
  c -- yes --> p{payload event and payload undefined?}
  p -- yes --> MP[MISSING_PAYLOAD]
  p -- no --> g[guards in order]
  g -- "true" --> OK["ok + rule + intents"]
  g -- "all false" --> GB["GUARD_BLOCKED + refused"]
  g -- "throw or non-boolean" --> GF["GUARD_FAULT + rule + branch + cause"]
```

### Data and state

No stored data. Compiled per machine at definition: a rule id per branch, a frozen intent list per
branch, a frozen `refused` result per guarded cell, a frozen `MISSING_PAYLOAD` result per cell of
a payload event, and a payload flag per event. This plan adds no machine state.

### Contracts

`brainfsm` (core):

```ts
type PlainData = string | number | boolean | null | readonly PlainData[] | { readonly [k: string]: PlainData };
type EffectEntry<Effect extends string> = Effect | { readonly type: Effect; readonly data?: PlainData | undefined };
interface TransitionBranch<State extends string, Event extends string, Ctx, Payload, Effect extends string> {
  readonly to: State;
  readonly id?: string | undefined;                      // new
  readonly guard?: ((input: GuardInput<Event, Ctx, Payload>) => boolean) | undefined;
  readonly effects?: readonly EffectEntry<Effect>[] | undefined;   // was readonly Effect[]
}
interface EffectIntent<Effect extends string> {
  readonly type: Effect; readonly id: string; readonly data?: PlainData | undefined;
}
type TransitionSuccess<State extends string, Event extends string, Effect extends string> = {
  readonly ok: true; readonly from: State; readonly event: Event; readonly to: State;
  readonly effects: readonly Effect[];
  readonly rule: string;                                 // new
  readonly intents: readonly EffectIntent<Effect>[];     // new
};
type TransitionFailureReason =
  | "NO_TRANSITION" | "GUARD_BLOCKED"
  | "GUARD_FAULT" | "MISSING_PAYLOAD" | "UNKNOWN_STATE" | "UNKNOWN_EVENT";   // 4 new
type TransitionFailure<State extends string, Event extends string> =
  | { readonly ok: false; readonly from: State; readonly event: Event;
      readonly reason: "NO_TRANSITION" | "MISSING_PAYLOAD" | "UNKNOWN_STATE" | "UNKNOWN_EVENT" }
  | { readonly ok: false; readonly from: State; readonly event: Event;
      readonly reason: "GUARD_BLOCKED"; readonly refused: readonly string[] }
  | { readonly ok: false; readonly from: State; readonly event: Event;
      readonly reason: "GUARD_FAULT"; readonly rule: string; readonly branch: number; readonly cause: unknown };
// BrainFsmErrorCode gains GUARD_FAULT, MISSING_PAYLOAD, UNKNOWN_STATE, UNKNOWN_EVENT.
// New classes: GuardFaultError (cause, rule, branch) · MissingPayloadError · UnknownStateError · UnknownEventError
```

`brainfsm/runner`:

```ts
type DispatchFailureReason = "NOT_FOUND" | "CONFLICT" | "OWNERSHIP_LOST" | "NO_TRANSITION" | "GUARD_BLOCKED" | "GUARD_FAULT";
// MissingPayloadError and UnknownEventError reject before load; UnknownStateError on an undeclared string state.
type DispatchSuccess = { /* 0.1.x fields */ readonly rule: string; readonly intents: readonly EffectIntent<Effect>[] };
// The GUARD_FAULT failure adds rule, branch and cause; GUARD_BLOCKED adds refused.
// dispatch and dispatchOrThrow reject with MissingPayloadError (before load) and UnknownStateError (undeclared stored state).
compareAndSet(input: { /* 0.1.x fields */ readonly intents: readonly EffectIntent<Effect>[] })
EffectHandler<State, Event, Ctx, Key, Row, EventsMap, Effect extends string = string, Token = unknown>
  input: { /* 0.1.x fields */ readonly intent: EffectIntent<Effect>; readonly token: Token | undefined }
// The 2 new type parameters have defaults, so an explicit 0.1.x EffectHandler<...> type still compiles;
// EffectsFor and RunnerConfig pass the mapped tag and Token.
// New log record: error "[<name>] Transition guard fault" { from, event, rule, branch, attempts, error: string }
// "Transition committed" gains rule. RESERVED_LOG_KEYS and RUNNER_RESERVED_KEY_SET gain rule and branch.
```

`brainfsm/mermaid`: `inspectGraph` edges gain `rule`. `toMermaid` output does not change.

### Service boundaries

The core decides and describes; the runner commits and runs handlers; the host adapter owns
storage, the outbox and idempotency storage. An intent id is stable per rule and position; the
host forms the full key from its own entity key and the replaced token, because the core never
sees the key and only the host knows its operation id (Q6).

### Replace or coexist

Replace. `GUARD_BLOCKED` for a guard fault, `NO_TRANSITION` for an unknown state or event, a
success or `InvalidRunnerConfigError` for a missing payload, and the `TypeError` for an
undeclared stored state are removed, not kept behind an option: the kit asked for the distinct
results by default, and `0.x` allows the break (Q2). A string effect entry coexists with the
object form.

### UI library

No UI surface.

### Events

None. The library sends no analytics; the one new log record is in Contracts.

### Proof needs

None. Every scenario runs in the repository with the in-memory adapter of the tests; no live
write and no credential.

### Rollout

1. After the merge to `main`, `/kit-cut-release` publishes `0.2.0` to npm. Check:
   `npm view @braingrid/brainfsm@0.2.0 version` prints `0.2.0`, and the gap report's script, with
   the L6 descriptor written as `{ type: "SAVE", data: { key: "k" } }` and passed to
   `transition("A", "GO", {}, {})`, prints the new reasons and an intent against the published
   package. Stop: the publish fails, or a result differs from the
   plan; then deprecate `0.2.0` and fix forward.
2. Tell Kit Dev the version to pin. Check: Kit Dev confirms the pin. Stop: none.

### Files

modify:

- `src/core/types.ts`: branch `id`, effect entries, intents, result and reason types.
- `src/core/machine.ts`: rule ids, intent compilation, payload results, check order, fault result.
- `src/core/errors.ts`: the 4 error codes and classes.
- `src/index.ts`: the new exports.
- `src/runner/index.ts`: errors, payload and stored-state checks, fault log, intents, handlers.
- `src/testing/scanner-rules.ts`: `rule` and `branch` as reserved keys, and the 4 error classes in
  `SAFE_DIRECT_BRAINFSM_NAMESPACE_MEMBERS`.
- `src/mermaid/index.ts`: `rule` on `inspectGraph` edges.
- `src/core/verify-internal.ts`: check that each internal edge has a string `rule`.
- `scripts/build.mjs`: `K1_MAX_GZIP_BYTES` to the Q1 value.
- `tests/unit/core-machine.test.ts`: the cases that pin `GUARD_BLOCKED` for a fault, and the
  symbol state and event cases of lines 805 to 811 (now `UNKNOWN_STATE`).
- `tests/unit/correlate-isolation.test.ts`: the same, lines 334, 364 and 417.
- `tests/unit/conformance-and-perf.test.ts`: AC17, legacy-field comparison.
- `tests/unit/testing-and-mermaid.test.ts`: AC11, AC21, and the exact-shape results of lines 3446
  to 3457.
- `tests/unit/package-and-docs.test.ts`: AC16, AC25, the three limits and the README numbers.
- `tests/unit/changelog.test.ts`: the ceiling text of the unreleased entry, if Q1 changes it;
  the released 0.1.0 and 0.1.1 entries stay byte for byte.
- `tests/integration/runner-cas-concurrency.test.ts`: the fault cases, the payload and stored
  state errors, and intents in the in-memory adapter.
- `tsconfig.json`: include `docs/examples/**/*.ts`.
- `src/testing/correlate-scanner.ts`, `src/testing/scanner-ts-erase.ts`: reword two comments (R10).
- `README.md`, `docs/api.md`, `docs/architecture.md`, `docs/adapters.md`, `docs/comparison.md`
  (the measured sizes), `CLAUDE.md`.

create:

- `tests/unit/transition-diagnostics.test.ts`: AC1, AC3, AC5, AC7, AC8, AC9, AC12, AC13, AC15,
  AC20.
- `tests/integration/runner-diagnostics.test.ts`: AC2, AC4, AC6, AC10, AC14, AC18, AC19.
- `changelog/entries/2026-12-20-01-transition-diagnostics-and-intents.ts`: the entry above.
- `tests/unit/general-purpose-words.test.ts`: AC22, with the allow list and its reasons.
- `docs/examples/order-workflow.ts`: the worked examples of R11.
- `tests/unit/docs-examples.test.ts`: AC23, AC24.

## Record

- Agent: Claude Code. Session ID: 893ac6d3-1bb1-4667-b795-bb1b6b328258.
- Build agent: Claude Code (claude-opus-5-5). Build session: 893ac6d3-1bb1-4667-b795-bb1b6b328258.
- Baseline: `origin/dev @ f2717abfd3fdf695c2045567947f4356606f2d06 fetched 2026-12-20T18:38:39Z`.
- Inputs checked: thrown and non-boolean guard → AC1 · missing, undefined and null payload → AC3,
  AC4 · unknown, prototype-key and non-string state and event → AC5 · corrupt stored row and
  corrupt current row → AC6 · lost CAS write → AC14 · deferred, rolled back and retried commit →
  AC19 · reordered branches and colon names → AC8 · bad ids → AC9 · bad effect data → AC13 ·
  hostile thrown values in the log → AC18 · other tenant → AC6, AC14 · a host-domain word and an
  allow entry with no reason → AC22 · a docs example that drifts from its source → AC24.
- Plan review: P8 → not a problem (Q7 keeps the declared types for TypeScript callers and is Nico's to change) · P71 → R2 · P72 → R5 · P66 → not a problem (Q6 and the adapters doc now require an injective encoding of the whole tuple) · P73 → R5 · P52 → R6 · P74 → AC21 · P75 → R7 · P28 → K1 · P41 → AC17 · P76 → R9 · P77 → R10 · P78 → R10 · P79 → R10 · P80 → R10 · P81 → AC24 · P82 → AC23 · P83 → AC25 · P84 → AC25 · P85 → R12 · P34 → not a problem (D1, Nico's made decision, defers L4; FSM-11 holds it) · P35 → not a problem (D1 defers L7; FSM-12 holds it) · P36 → not a problem (D1 defers L8; FSM-13 holds it) · P37 → not a problem (D1 defers L9; FSM-14 holds it) · P86 → not a problem (D3 fixes 0.2.0, and Docs and changelog lists each break) · B20 → R2 · B21 → R5 · B19 → Q6 · B22 → AC21 · B23 → R10 · B24 → AC24 · B25 → AC25 · P59 → R2 · P60 → R3 · P61 → D3 · P62 → AC9 · P63 → R4 · P64 → AC13 · P65 → Planner's call · P67 → R6 · P68 → R6 · P69 → R8 · P70 → R9 · B15 → R2 · B16 → R4 · B17 → R4 · B18 → R5 · P42 → R1 · P43 → R2 · P44 → D3 · P45 → R3 · P46 → R4 · P47 → AC9 · P48 → R4 · P49 → not a problem (the adapters doc now says a token must never be reused for an entity, as R5 does) · P50 → AC13 · P51 → AC18 · P53 → R7 · P54 → AC16 · P55 → AC16 · P56 → R9 · P57 → D3 · P58 → R9 · B11 → R3 · B12 → R4 · B13 → R5 · B14 → R5 · P1 → AC1 · P2 → AC2 · P3 → Planner's call · P4 → Q5 · P5 → R2 · P6 → R3 · P7 → R3 · P9 → R3 · P10 → AC9 · P11 → AC8 · P12 → AC9 · P13 → Q6 · P14 → R5 · P15 → Q6 · P16 → AC19 · P17 → Q3 · P18 → R5 · P19 → AC19 · P20 → not a problem (Rollout step 1 now calls transition with the descriptor and prints the result) · P21 → R6 · P22 → AC18 · P23 → R6 · P24 → AC18 · P25 → AC15 · P26 → R7 · P27 → AC20 · P29 → AC16 · P30 → R2 · P31 → AC17 · P32 → R9 · P33 → R9 · P38 → Q8 · P39 → R6 · P40 → R7 · B1 → Planner's call · B2 → R3 · B3 → R4 · B4 → Q6 · B5 → R5 · B6 → Q3 · B7 → R6 · B8 → R7 · B9 → R8 · B10 → R2

## Tree

| ID | Title | Gap | Proves | Blocked by |
|---|---|---|---|---|
| FSM-20 | Each transition result names the branch rule that decided it, and the library stays general purpose | L5 | AC8, AC9, AC10, AC11, AC17, AC21, AC22, AC25 | none |
| FSM-21 | A crashing guard is reported as a fault with its cause and rule, never as a refusal | L1 | AC1, AC2, AC7, AC18, AC20 | FSM-20 |
| FSM-22 | A payload event called without its payload is refused before any guard runs | L2 | AC3, AC4 | FSM-21 |
| FSM-23 | An unknown state or event gets its own reason, apart from a missing edge | L3 | AC5, AC6 | FSM-22 |
| FSM-24 | Effects reach the host as typed intents with idempotency fields, and 0.2.0 is documented | L6 | AC12, AC13, AC14, AC15, AC16, AC19, AC23, AC24 | FSM-23 |

Scenario → child: AC1 FSM-21 · AC2 FSM-21 · AC3 FSM-22 · AC4 FSM-22 · AC5 FSM-23 · AC6 FSM-23 ·
AC7 FSM-21 · AC8 FSM-20 · AC9 FSM-20 · AC10 FSM-20 · AC11 FSM-20 · AC12 FSM-24 · AC13 FSM-24 ·
AC14 FSM-24 · AC15 FSM-24 · AC16 FSM-24 · AC17 FSM-20 · AC18 FSM-21 · AC19 FSM-24 · AC20 FSM-21 ·
AC21 FSM-20 · AC22 FSM-20 · AC23 FSM-24 · AC24 FSM-24 · AC25 FSM-20.

Later gaps, not in this tree: FSM-11 (L4), FSM-12 (L7), FSM-13 (L8), FSM-14 (L9), each blocked by
FSM-10 and each carrying the general-purpose rules for its planning.
