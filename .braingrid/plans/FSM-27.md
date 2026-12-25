# A developer can update context, replay events, check many subjects at once and fire state deadlines with brainfsm 0.3.0

**Type:** feature · **Size (predicted):** large (T3: over a T2 size limit (22 files of 12, ? lines of 600; 10 subsystems)) · **Parent:** FSM-27

## Goal

A developer who runs a workflow on `brainfsm`, such as a payment that retries after a decline, an
order that cancels with all its lines, or a document draft that expires after 30 days, gets four things in one minor release, `0.3.0`: a branch computes the next context as a
typed pure update, so a replay of the stored events recomputes the same context (FSM-11); one pure
call replays a stored list of events and names the first refusal and its position, with no effect
run (FSM-12); one pure call checks one event against several subjects and gives all of them or
none, with the subject that refused (FSM-13); and a state declares a deadline that names the event
to send, which the host fires from a time it observed, so no guard and no library code reads a
clock (FSM-14). `brainfsm` stays a general-purpose library with no knowledge of any one host (D1).
The release also fixes the deferred 0.2.0 gaps that this work touches (D2, Q3).

**Fails if:**

- a replay of the events a runner committed gives a context that differs from the stored one.
- a refusal of one subject leaves any subject of the same call written.
- any `brainfsm` code reads the clock to decide a deadline.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/FSM-27/f1571936-d9e4-4646-96ee-4b4cd96d6b02 · critic: none (a prototype of contracts only: no screen changes). It shows each API as its contract with a live model of the payment, order and deadline examples, the runner contract, the breaking changes, the core size against K1, the decisions Q1 to Q3, the docs that change and the changelog card.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | none (the npm package in a test) | J1 Compute the next context on a branch · J2 Replay stored events · J3 Check one event against several subjects · J4 Fire a state deadline |
| Quality and Operations Engineer | none (runner log records in a test) | J5 Trace an update fault in the logs |

Starting state of every scenario: the machine `payment`. Its states are `PENDING` (initial),
`AUTHORIZED`, `CAPTURED` and `FAILED` (`CAPTURED` and `FAILED` are terminal). Its events are
`AUTHORIZE` declared with `payload<{ amount: number }>()`, `DECLINE`, `CAPTURE` and `TIMEOUT`.
Its context is `{ attempts: number; amount: number }`, and a new payment has
`{ attempts: 0, amount: 0 }`. Its edges:

- `PENDING` on `AUTHORIZE`: one branch, id `authorize`, to `AUTHORIZED`, update
  `{ ...ctx, amount: payload.amount }`, effects `["NOTIFY"]`.
- `PENDING` on `DECLINE`: branch 0, id `retry`, to `PENDING`, guard `ctx.attempts < 2`, update
  `{ ...ctx, attempts: ctx.attempts + 1 }`; branch 1, id `give-up`, to `FAILED`, no guard.
- `PENDING` on `TIMEOUT`: one branch to `FAILED`.
- `AUTHORIZED` on `CAPTURE`: one branch to `CAPTURED`, effects `["RECEIPT"]`.

A `Given` replaces the part it names. Runner scenarios use the in-memory adapter of the tests, with
a version token that is a number and adds 1 on every commit, the row `kernos:pay-1`, and a second
row `rival:pay-1` for isolation. Order scenarios use the machines `order` (`OPEN`, `CANCELLED`)
and `orderLine` (`PICKING`, `SHIPPED`, `CANCELLED`), each with the event `CANCEL`, an edge on
`CANCEL` from `OPEN` and from `PICKING` to `CANCELLED`, and none from `SHIPPED`.

## Surfaces

| Job | Core Engine | Persistence Runner | Graph Verifier and Mermaid |
|---|---|---|---|
| J1 Compute the next context on a branch | branch `update`, `nextCtx` on a success, `UPDATE_FAULT` · AC1, AC2 | `nextCtx` in `compareAndSet`, the handlers and `DispatchSuccess` · AC4 | no change (AC16 keeps `toMermaid` and `inspectGraph` output) |
| J2 Replay stored events | `replay` in the flow subpath (Q2) · AC6 | no change (AC8 replays what the runner committed) | no change |
| J3 Check one event against several subjects | `subject` and `transitionAll` in the flow subpath · AC9 | no change (the host's transaction writes, AC10) | no change |
| J4 Fire a state deadline | `deadlines` and `due` in the flow subpath · AC11 | no change (the host dispatches the named event, AC13) | no change |
| J5 Trace an update fault in the logs | no change (pure calls never log, R8) | `Transition update fault` log record · AC5 | no change |

The flow subpath is a new isomorphic entrypoint of the Core Engine surface: pure functions over a
machine, with no storage, no clock and no logger.

## Application Developer

### J1 Compute the next context on a branch

When a transition changes a counter or a field of my context, I want the branch to compute the new
context, so the transition and any later replay give the same context with no host code.

#### R1 Return the context a branch computes

Where a branch declares `update`, the app must call it one time with the same frozen input a
guard gets (`ctx`, `event`, `payload`), after the guard of that branch returned `true`, or at once
when the branch has no guard, and the success must carry its return value as `nextCtx`.
`can` must run the update as `transition` does. `validEvents(state, ctx)` must keep its 0.2.0
discovery: with `ctx` `undefined` it returns the static list, and it lists an event that takes a
payload without evaluating it; for any other event it runs the guards and the update, so an event
whose update faults is not listed.
Where a branch has no `update`, the success must carry no `nextCtx`, and the app must return the
same frozen result object it returns today.
The app itself must not copy, freeze or change the value `update` returns or the caller's
`ctx`. An update must be a pure, synchronous function of its input; the docs must say so, and say
that an update which changes `ctx` in place breaks replay.
If a branch has an `update` that is neither `undefined` nor a function, then `defineMachine` must
throw `InvalidMachineDefinitionError`.

```gherkin
@AC1 @unit @core
Scenario Outline: A branch update gives the next context
  Given the payment context is <ctx>
  When the developer calls transition("PENDING", <event>, <ctx><payload>)
  Then the result is <result>
  And the caller's context is still <ctx>
  And the result is frozen

  Examples:
    | ctx                          | event       | payload            | result                                                                                     |
    | { attempts: 0, amount: 0 }   | "DECLINE"   |                    | ok, to "PENDING", rule "PENDING:DECLINE:retry", nextCtx { attempts: 1, amount: 0 }         |
    | { attempts: 2, amount: 0 }   | "DECLINE"   |                    | ok, to "FAILED", rule "PENDING:DECLINE:give-up", no nextCtx key                            |
    | { attempts: 0, amount: 0 }   | "AUTHORIZE" | , { amount: 4200 } | ok, to "AUTHORIZED", nextCtx { attempts: 0, amount: 4200 }, effects ["NOTIFY"]             |
    | { attempts: 0, amount: 0 }   | "TIMEOUT"   |                    | ok, to "FAILED", no nextCtx key, the same object as a second call returns                  |
```

```gherkin
@AC21 @unit @core
Scenario Outline: The next context has the machine's context type
  Given the payment machine with the context type { attempts: number; amount: number }
  When the developer type-checks <code>
  Then the type check <result>

  Examples:
    | code                                                                                   | result                                   |
    | const r = payment.transition("PENDING", "DECLINE", ctx); if (r.ok) r.nextCtx?.attempts | passes, nextCtx is the context type      |
    | an update that returns { attempts: "one" }                                              | fails with a type error on the update    |
    | replay(payment, start, entries).ctx.amount                                             | passes, ctx is the context type          |
    | payment.assert("PENDING", "DECLINE", ctx).nextCtx?.attempts                             | passes, nextCtx is the context type      |
    | (await runner.dispatch(key, "DECLINE")).ok and then .nextCtx.attempts                  | passes, nextCtx is the context type      |
```

```gherkin
@AC3 @unit @core
Scenario Outline: A branch update is checked at definition
  Given "PENDING" on "DECLINE" branch 0 has the update <update>
  When the developer calls defineMachine
  Then the result is <result>

  Examples:
    | update                | result                        |
    | 7                     | InvalidMachineDefinitionError |
    | "attempts + 1"        | InvalidMachineDefinitionError |
    | null                  | InvalidMachineDefinitionError |
    | undefined             | a machine, no nextCtx         |
    | ({ ctx }) => ctx      | a machine                     |
```

**Scope:** branches in `transitions` and in `shared` blocks; an `update` that is absent,
`undefined`, a function, or any other value; a function that returns a value, returns
`undefined`, returns a native promise, or throws. Out: the faults of an update (R2).

#### R2 Report an update fault apart from a refusal

If an `update` throws, returns `undefined`, or returns a native promise (a value for which
`instanceof Promise` is true in the realm of the library), or the value makes that test throw (a
revoked proxy), then the app must stop at
that branch and return `UPDATE_FAULT` with the thrown value or a `TypeError` as `cause`, the rule
of that branch and its index, run no later branch, and give zero effects.
When the update returns a native promise, the app must mark it handled as it does for a guard,
with the same limits that 0.2.0 records for a guard in `docs/architecture.md` (a promise whose
`constructor` or species lookup throws and whose `constructor` cannot be replaced cannot be marked
handled). The guarantee covers a genuine promise; a value that only inherits from
`Promise.prototype` has no rejection to handle, and is still an update fault.
When `assert` meets an update fault, it must throw `UpdateFaultError` with the same `cause`, and
`can` must return `false`.

```gherkin
@AC2 @unit @core
Scenario Outline: An update fault is not a refusal
  Given "PENDING" on "DECLINE" branch 0 has the update <update>, and the context is { attempts: 0, amount: 0 }
  When the developer calls transition("PENDING", "DECLINE", { attempts: 0, amount: 0 })
  Then the result is <result>
  And branch 1 was taken 0 times
  And assert on the same call throws UpdateFaultError whose cause is of the same type with the same message, and can returns false

  Examples:
    | update                      | result                                                                              |
    | throws Error("boom")        | UPDATE_FAULT, rule "PENDING:DECLINE:retry", branch 0, cause the same Error           |
    | throws the string "x"       | UPDATE_FAULT, rule "PENDING:DECLINE:retry", branch 0, cause "x"                      |
    | returns undefined           | UPDATE_FAULT, rule "PENDING:DECLINE:retry", branch 0, cause TypeError "invalid update" |
    | returns a rejected Promise  | UPDATE_FAULT, cause TypeError "invalid update", and no unhandled rejection           |
```

**Scope:** each value an update can produce: a thrown value of any type, `undefined`, a native
promise, and any other value (an object, `null`, a number, a string, and a thenable that is not a
native promise of this realm, such as a promise of another realm, which is returned as the next
context; the docs say an update is synchronous). Out: none

#### R3 Write and hand on the next context in the runner

When the runner commits a transition, it must pass `nextCtx` to `compareAndSet` beside the loaded
`ctx`: the update's value when the branch has `update`, and the loaded `ctx` itself when it has
none. Each handler, inline or through `deferEffects`, and the `DispatchSuccess` must carry the
same `nextCtx`.
When a compare-and-set write loses and the runner retries, it must call `update` again on the
context of the snapshot it retries from, the `current` snapshot of the lost write or a new load,
and never reuse a value computed from the lost read.
The runner must test for the key `nextCtx` on the core result, so a `null` next context is
written as `null`. `DispatchSuccess` must type `nextCtx` with the machine's context type through a
new last type parameter `Ctx`, so a 0.2.0 type reference still compiles.

```gherkin
@AC22 @integration @runner
Scenario Outline: Every handler path gets the next context
  Given the row "kernos:pay-1" is in "PENDING" with { attempts: 0, amount: 0 }
  When the developer calls dispatch("kernos:pay-1", "AUTHORIZE", { payload: { amount: 4200 } }) <how>
  Then the NOTIFY handler got nextCtx { attempts: 0, amount: 4200 } and ctx { attempts: 0, amount: 0 }
  And <result>

  Examples:
    | how                                         | result                                                                              |
    | with inline effects                         | the result is ok with nextCtx { attempts: 0, amount: 4200 }                         |
    | with deferEffects                           | the result is ok with nextCtx { attempts: 0, amount: 4200 }                         |
    | with inline effects and a NOTIFY that throws | the result is ok with nextCtx { attempts: 0, amount: 4200 } and effectErrors naming NOTIFY |
```

```gherkin
@AC4 @integration @runner
Scenario Outline: The runner writes the next context and keeps tenants apart
  Given the row "kernos:pay-1" is in "PENDING" with { attempts: 0, amount: 0 } and token 1
  And the row "rival:pay-1" is in "PENDING" with { attempts: 0, amount: 0 }
  And <race>
  When the developer calls dispatch("kernos:pay-1", "DECLINE") with maxAttempts 2
  Then the result is ok with nextCtx <next> and attempts <tries>
  And the applied compareAndSet got ctx <loaded> and nextCtx <next>
  And the row "kernos:pay-1" holds <next>
  And the row "rival:pay-1" still holds { attempts: 0, amount: 0 }

  Examples:
    | race                                                                                    | loaded                     | next                       | tries |
    | no other writer                                                                         | { attempts: 0, amount: 0 } | { attempts: 1, amount: 0 } | 1     |
    | a second writer commits "DECLINE" between the load and the first compareAndSet, and the lost write returns no current snapshot | { attempts: 1, amount: 0 } | { attempts: 2, amount: 0 } | 2     |
    | a second writer commits "DECLINE" between the load and the first compareAndSet, and the lost write returns the current snapshot | { attempts: 1, amount: 0 } | { attempts: 2, amount: 0 } | 2     |
    | the update of "retry" returns null                                                       | { attempts: 0, amount: 0 } | null                       | 1     |
```


**Scope:** every commit path of the runner: inline effects, `deferEffects`, a retry after a lost
write, a branch with and without `update`. Out: an update fault in the runner (R7).

### J2 Replay stored events

When I audit or rebuild an entity from its stored events, I want one pure call that folds them
through the machine, so I get the final state and context, each step's rule, and the first event
that the machine refuses, with no effect run.

#### R4 Replay a list of events with no effect

When the developer calls `replay` with a machine, a start (`state`, `ctx`) and a list of entries
(`event`, and `payload` when the event takes one), the app must apply each entry in order through
the machine's own transition, carry `nextCtx` forward when a step has the key, `null` included,
and return `ok`, the
final `state` and `ctx`, and `steps`: one frozen `{ event, from, to, rule }` for each applied
entry.
If an entry is refused for any reason of `transition`, then the app must stop there and return
`ok: false`, its position `at`, the `failure` that `transition` returned, the last good `state`
and `ctx`, and the steps before it.
The app must call no effect handler, no `correlate` and no logger, and run only guards and
updates.
The app must read `length` one time, then each entry by its index when it gets to it, and read
`event` and `payload` as own data properties of the entry, so no getter of the caller's runs and a
later entry is never read before an earlier refusal.
If the item at an index is a hole or an accessor, or is not a plain object (prototype
`Object.prototype` or `null`), or its `event` or `payload` is inherited or an accessor, or its
`event` is absent or not a string, or a proxy trap throws while the app reads the entry, then the
app must stop there with the replay failure `INVALID_ENTRY` at that position, and run no getter of
the caller's.
If the machine was not made by `defineMachine`, `start` is not a plain object whose `state` and
`ctx` are own data properties, or reading the list's `length` throws, then `replay` must throw a
`TypeError`, and run no getter of the caller's.
If the start state is not declared, then the app must return `UNKNOWN_STATE` at position 0, even
for an empty list, with `event` `undefined`. The type of a replay `failure` must be the machine's
`TransitionFailure`, or `{ ok: false, reason: "INVALID_ENTRY" | "UNKNOWN_STATE", event: undefined }`.
If the list is not an array, then the app must throw a `TypeError`.

```gherkin
@AC6 @unit @core
Scenario Outline: A replay folds the stored events
  Given a new payment in "PENDING" with { attempts: 0, amount: 0 }
  When the developer calls replay(payment, start, <entries>)
  Then the result is <result>

  Examples:
    | entries                                                                    | result                                                                                                                                                            |
    | []                                                                         | ok, state "PENDING", ctx { attempts: 0, amount: 0 }, steps []                                                                                                     |
    | DECLINE, DECLINE, AUTHORIZE { amount: 4200 }, CAPTURE                      | ok, state "CAPTURED", ctx { attempts: 2, amount: 4200 }, rules ["PENDING:DECLINE:retry", "PENDING:DECLINE:retry", "PENDING:AUTHORIZE:authorize", "AUTHORIZED:CAPTURE:0"] |
    | DECLINE, CAPTURE, AUTHORIZE { amount: 4200 }                               | ok false, at 1, failure NO_TRANSITION from "PENDING" on "CAPTURE", state "PENDING", ctx { attempts: 1, amount: 0 }, 1 step                                         |
    | AUTHORIZE with no payload                                                  | ok false, at 0, failure MISSING_PAYLOAD                                                                                                                           |
    | { event: "REFUND" }                                                        | ok false, at 0, failure UNKNOWN_EVENT                                                                                                                             |
    | the number 7 as an entry                                                   | ok false, at 0, failure INVALID_ENTRY, event undefined                                                                                                            |
    | null as an entry                                                           | ok false, at 0, failure INVALID_ENTRY, event undefined                                                                                                            |
    | a hole at index 0                                                          | ok false, at 0, failure INVALID_ENTRY                                                                                                                             |
    | { event: 7 }                                                               | ok false, at 0, failure INVALID_ENTRY                                                                                                                             |
    | a revoked proxy as an entry                                                | ok false, at 0, failure INVALID_ENTRY                                                                                                                             |
    | an entry whose event is a getter                                           | ok false, at 0, failure INVALID_ENTRY, the getter ran 0 times                                                                                                     |
    | AUTHORIZE whose payload is a getter                                        | ok false, at 0, failure INVALID_ENTRY, the getter ran 0 times                                                                                                     |
    | { event: "REFUND" }, then an index 1 that is a throwing getter             | ok false, at 0, failure UNKNOWN_EVENT, index 1 read 0 times                                                                                                       |
    | DECLINE, with the update of branch 0 throwing Error("boom")                | ok false, at 0, failure UPDATE_FAULT, state "PENDING", steps []                                                                                                   |
```

```gherkin
@AC7 @unit @core
Scenario Outline: A replay refuses a bad start or a bad list
  Given the start <start>
  When the developer calls replay(payment, start, <entries>)
  Then the result is <result>

  Examples:
    | start                                     | entries                    | result                                   |
    | state "ARCHIVED", ctx {}                  | []                         | ok false, at 0, failure UNKNOWN_STATE, event undefined |
    | state "PENDING", ctx { attempts: 0 }      | "DECLINE"                  | TypeError                                |
    | state "PENDING", with { transition() {} } as the machine | []          | TypeError                                |
    | a start whose ctx is a getter             | []                         | TypeError, the getter ran 0 times        |
    | state "PENDING", ctx { attempts: 0 }      | 100,000 DECLINE entries on a machine whose DECLINE always loops with attempts + 1 | ok, ctx { attempts: 100000 }, 100,000 steps, no stack overflow |
```

```gherkin
@AC8 @integration @runner
Scenario: A replay of what the runner committed gives the stored context
  Given the row "kernos:pay-1" is a new payment, and the adapter stores the state, nextCtx, the event and its payload in the same compareAndSet write
  And the developer dispatched "DECLINE", "AUTHORIZE" with { amount: 4200 } and "CAPTURE" on it
  When the developer calls replay(payment, the new payment, the stored events)
  Then the result is ok with state "CAPTURED"
  And its ctx deep-equals the ctx stored on "kernos:pay-1"
  And the NOTIFY and RECEIPT handlers ran only during the three dispatches, 1 time each
```

**Scope:** each entry kind: a declared event with and without its payload, an undeclared event, a
value that is not a plain object, `null`, a hole, an entry with an inherited or getter `event` or
`payload`, an array with a getter at an index; each refusal reason of `transition`; a start with a declared and an
undeclared state; a list that is empty, of any length, or not an array. Out: none

### J3 Check one event against several subjects

When one action must move several records together, such as an order and each of its lines, I want
one pure call that checks the event against each record, so I write all of them in my own
transaction, or none, and I know which record refused and why.

#### R5 Accept all subjects or name the one that refused

When the developer calls `transitionAll` with a list of subjects (each a defined machine, a
`state`, a `ctx` and an optional `key`, made by `subject`), one event and one payload, the app must
evaluate the subjects in order through each subject's own machine and, when every subject accepts,
return `ok` and one success per subject in the same order.
If a subject refuses for any reason of `transition`, then the app must stop at it, evaluate no
later subject, and return `ok: false`, its position `at`, its `key`, and the `failure`.
When the list is empty, the app must return `ok` with no results.
If a subject's machine was not made by `defineMachine`, then `subject` must throw a `TypeError`.
A `key` must be a string or absent: `subject` must throw a `TypeError` for any other key.
Several subjects may omit `key`. The list must be an array: `transitionAll` must throw a
`TypeError` for any other value. The app must read the list one time into its own copy, through
own data properties, and validate and evaluate that copy only.
If an item of the list was not made by `subject`, an index is a hole or an accessor, or two
subjects have the same `key` string, then `transitionAll` must throw a `TypeError` before it
evaluates any subject.
The app must write nothing: the host writes every success in one transaction of its own store.

```gherkin
@AC9 @unit @core
Scenario Outline: One event is checked against an order and its lines
  Given the order "o-1" is "OPEN" and the lines "l-1" and "l-2" are <lines>
  When the developer calls transitionAll([order o-1, line l-1, line l-2], "CANCEL")
  Then the result is <result>
  And the guards of later subjects ran <later> times

  Examples:
    | lines                                         | result                                                       | later |
    | both "PICKING"                                | ok, three successes to "CANCELLED", in the order o-1, l-1, l-2 | 0     |
    | "PICKING" and "SHIPPED"                       | ok false, at 2, key "l-2", failure NO_TRANSITION             | 0     |
    | "PICKING" with a guard that throws, and "PICKING" | ok false, at 1, key "l-1", failure GUARD_FAULT           | 0     |
    | no lines (only the order is listed)           | ok, one success to "CANCELLED"                               | 0     |
    | both "PICKING", with l-2 listed two times     | TypeError, no guard ran                                      | 0     |
    | both "PICKING", with { machine, state, ctx } for l-2 not made by subject | TypeError, no guard ran           | 0     |
    | an empty list [] instead of the three subjects | ok, results []                                             | 0     |
    | both "PICKING", with the key 7 for l-1 given to subject | subject throws TypeError                          | 0     |
```

```gherkin
@AC10 @integration @core
Scenario Outline: The host writes all subjects or none in one transaction
  Given the store holds "kernos:o-1" "OPEN", "kernos:l-1" "PICKING" and "kernos:l-2" <l2>
  And the store holds "rival:o-1" "OPEN"
  When the developer runs the order-cancel worked example for "kernos:o-1"
  And <event>
  Then the rows "kernos:o-1", "kernos:l-1" and "kernos:l-2" are <after>
  And the store committed <commits> transactions
  And the row "rival:o-1" is still "OPEN"

  Examples:
    | l2        | event                                                                    | after                                      | commits |
    | "PICKING" | nothing else happens                                                     | all "CANCELLED"                            | 1       |
    | "SHIPPED" | nothing else happens                                                     | "OPEN", "PICKING" and "SHIPPED", as before | 0       |
    | "PICKING" | another writer ships "kernos:l-2" after the check and before the write   | "OPEN", "PICKING" and "SHIPPED", as before | 0       |
    | "PICKING" | the write of the second row throws                                       | "OPEN", "PICKING" and "PICKING", as before | 0       |
    | "PICKING" | another writer adds the line "kernos:l-3" "PICKING" after the check, which changes the order's version | "OPEN", "PICKING" and "PICKING", as before | 0 |
```

**Scope:** subjects of one machine or of several machines; each refusal reason of `transition`;
an empty list; a subject whose machine is not a defined machine; an item not made by `subject`;
two subjects with one key; a row that changes between the check and the write; a write that fails
part way. Out: none

### J4 Fire a state deadline

When a record waits too long in one state, such as a payment that is never authorized, I want to
declare the deadline next to the machine and get the event to send from a time I observed, so no
guard reads a clock and a test controls time with plain numbers.

#### R6 Declare a deadline and say when it is due

When the developer calls `deadlines` with a defined machine and a record of states, each with
`after` (milliseconds) and `send` (an event name), the app must check each entry against the
machine and return a frozen table.
When the developer calls `due(state, enteredAt, now)` on the table, the app must return the
`send` event of that state when `now - enteredAt >= after`, and `undefined` when it is not yet
due, when `now` is before `enteredAt`, or when the state has no deadline.
If `enteredAt` or `now` is not a finite number, then `due` must throw a `RangeError`.
The app must read the record and each entry through own, enumerable, string-keyed data
properties (an accessor, a getter or a setter only, is refused), treat as plain an object whose
prototype is `Object.prototype` or `null`, turn a trap that throws into
`InvalidMachineDefinitionError`, run no getter of the caller's, keep a frozen copy of each entry, and return that copy
from `of`, so a later change to the input changes nothing.
When the host dispatches the due event, the worked example must use an adapter with a version
token and pass `isOwned` that accepts only a defined token equal to the one it observed with
`enteredAt`, so a row that left the state, or left and came back, or that another worker moved
first, is not moved by a stale deadline.
If an entry names a state that is not declared or is terminal, names an event that is not
declared, that has no edge from that state, or that is declared with `payload()`, has an `after`
that is not an integer from 1 to `Number.MAX_SAFE_INTEGER`, or has a field that is a getter or is
not `after` or `send`, or the record or an entry is not a plain object, has a symbol or a
non-enumerable key, or misses `after` or `send`, then `deadlines` must throw
`InvalidMachineDefinitionError`.
The app must never read a clock: the host passes every time.

```gherkin
@AC11 @unit @core
Scenario Outline: A deadline is due only from an observed time
  Given the table deadlines(payment, { PENDING: { after: 1800000, send: "TIMEOUT" } })
  And Date.now and performance.now throw when called
  When the developer calls due(<state>, <enteredAt>, <now>)
  Then the result is <result>

  Examples:
    | state        | enteredAt | now           | result      |
    | "PENDING"    | 0         | 1799999       | undefined   |
    | "PENDING"    | 0         | 1800000       | "TIMEOUT"   |
    | "PENDING"    | 1000      | 999           | undefined   |
    | "AUTHORIZED" | 0         | 9000000000000 | undefined   |
    | "PENDING"    | NaN       | 1800000       | RangeError  |
    | "PENDING"    | 0         | Infinity      | RangeError  |
```

```gherkin
@AC12 @unit @core
Scenario Outline: A deadline is checked against the machine
  Given the deadline entry <entry>
  When the developer calls deadlines(payment, entry)
  Then the result is <result>

  Examples:
    | entry                                                  | result                        |
    | { PENDING: { after: 1800000, send: "TIMEOUT" } }       | a frozen table                |
    | { ARCHIVED: { after: 1000, send: "TIMEOUT" } }         | InvalidMachineDefinitionError |
    | { CAPTURED: { after: 1000, send: "TIMEOUT" } }         | InvalidMachineDefinitionError |
    | { PENDING: { after: 1000, send: "REFUND" } }           | InvalidMachineDefinitionError |
    | { PENDING: { after: 1000, send: "CAPTURE" } }          | InvalidMachineDefinitionError |
    | { PENDING: { after: 1000, send: "AUTHORIZE" } }        | InvalidMachineDefinitionError |
    | { PENDING: { after: 0, send: "TIMEOUT" } }             | InvalidMachineDefinitionError |
    | { PENDING: { after: 1.5, send: "TIMEOUT" } }           | InvalidMachineDefinitionError |
    | { PENDING: { after: "30m", send: "TIMEOUT" } }         | InvalidMachineDefinitionError |
    | { PENDING: { after: 1000, send: "TIMEOUT", at: 5 } }   | InvalidMachineDefinitionError |
    | { PENDING: an entry whose after is a getter }          | InvalidMachineDefinitionError |
    | { PENDING: null }                                      | InvalidMachineDefinitionError |
    | { PENDING: { after: 1000 } }                           | InvalidMachineDefinitionError |
    | { PENDING: an entry whose send is inherited }          | InvalidMachineDefinitionError |
    | a record whose PENDING is a getter                     | InvalidMachineDefinitionError |
    | a record with a symbol key                             | InvalidMachineDefinitionError |
    | a record with a non-enumerable PENDING                 | InvalidMachineDefinitionError |
    | an object that is not a defined machine, as machine    | InvalidMachineDefinitionError |
```

```gherkin
@AC13 @integration @runner
Scenario Outline: The host fires the due event through the runner
  Given the host observed "kernos:pay-1" in "PENDING" at token 3, entered at 0
  And the row "kernos:pay-1" is now <now>
  And the row "rival:pay-1" is in "PENDING"
  When the host calls due("PENDING", 0, 1800000) and dispatches its event on "kernos:pay-1" with maxAttempts 2 and isOwned that wants token 3
  Then the result is <result>
  And the row "kernos:pay-1" is in <after>
  And the row "rival:pay-1" is still in "PENDING"

  Examples:
    | now                                         | result                          | after        |
    | in "PENDING" at token 3                     | ok, to "FAILED"                 | "FAILED"     |
    | in "AUTHORIZED" at token 4                  | ok false, reason OWNERSHIP_LOST | "AUTHORIZED" |
    | in "PENDING" at token 5 (left and came back) | ok false, reason OWNERSHIP_LOST | "PENDING"    |
    | in "PENDING" at token 3, and a second worker that observed token 3 passed isOwned too, and its compareAndSet at token 3 commits first | ok false (the lost write reloads token 4, isOwned refuses), reason OWNERSHIP_LOST, TIMEOUT applied 1 time | "FAILED" |
    | in "FAILED" at token 4, after this same observation committed and its answer was lost | ok false, reason OWNERSHIP_LOST, TIMEOUT applied 1 time | "FAILED" |
    | in "PENDING" with no token, observed with no token (an adapter with no version) | ok false, reason OWNERSHIP_LOST | "PENDING" |
```

**Scope:** each field of an entry (`after`, `send`, any other key, a getter, an inherited or a
missing field); each form of the record (a plain object, a getter, a symbol or non-enumerable
key, a `null` entry); each state kind
(declared, undeclared, terminal, with no deadline); each event kind (declared with an edge, with no
edge from that state, undeclared, a payload event); each time value (finite, `NaN`, infinite,
`now` before `enteredAt`); a stale observation (the row moved, or left and came back). Out: a
deadline in `toMermaid` or `inspectGraph` output (R10).

## Quality and Operations Engineer

### J5 Trace an update fault in the logs

When an update crashes in production, I want one log record with its rule, so I find the line of
the machine with no context field in the log except the correlation fields I chose.

#### R7 Write nothing and log once on an update fault

If an update faults in the runner, then `dispatch` must return `UPDATE_FAULT` with `rule`,
`branch` and `cause`, `dispatchOrThrow` must reject with `UpdateFaultError`, and the runner must
call `compareAndSet` zero times on the attempt that faults, run zero handlers, and log no
`Transition committed` record.
Where a logger is configured, the runner must log one `Transition update fault` record through it
with the rule, the branch and the correlation fields of `safeCorrelate`, add no field of its own
from the context, the next context or the payload, format the cause as it does for a guard fault,
and isolate a logger that throws, as it does for every record.

```gherkin
@AC5 @integration @runner
Scenario Outline: An update fault writes nothing on its attempt and logs one record
  Given the row "kernos:pay-1" is in "PENDING" and the update of "PENDING" on "DECLINE" branch 0 throws Error("boom") <when>
  When the developer calls dispatch("kernos:pay-1", "DECLINE") with maxAttempts 2
  Then the result is ok false, reason UPDATE_FAULT, rule "PENDING:DECLINE:retry", branch 0, cause the Error
  And no compareAndSet was applied, the faulting attempt called compareAndSet 0 times, and no handler ran
  And the logger got one "Transition update fault" record with rule "PENDING:DECLINE:retry" and branch 0, and no context field
  And dispatchOrThrow on the same row rejects with UpdateFaultError, cause message "boom"

  Examples:
    | when                                                                                                   |
    | always                                                                                                 |
    | only on a context with attempts 1, after a second writer commits DECLINE before the first compareAndSet |
```

**Scope:** an update fault on the first attempt and on a retry after a lost write. Out: none

## Always

#### R8 Pure calls stay silent, read no clock, and results stay frozen

The library code of `transition`, `assert`, `can`, `validEvents`, `replay`, `transitionAll`,
`subject`, `deadlines` and `due` must never log, never call `correlate`, and never read
`Date.now`, `performance.now` or `new Date()`; only the developer's guards and updates run, and
the getters of a promise they return that the 0.2.0 promise handling reads, and the traps of a
proxy the developer passes, and what that code does is the developer's. Each result, step list, step, success list and deadline table they return
must be frozen.

```gherkin
@AC14 @unit @core
Scenario: The new pure calls are silent, clock-free and frozen
  Given the payment machine has a correlate spy and clock-free guards and updates, and Date.now, performance.now and Date throw when called
  And every console method is a spy
  When the developer calls transition, assert, can and validEvents with an update, replay of four entries, subject and transitionAll of three subjects, deadlines, of and due
  Then the correlate spy and the console spies ran 0 times and no clock was read
  And each returned result, steps list, step, results list and table is frozen
```

#### R9 Stay inside the core ceiling

The app must keep each gzip measurement of the core at or below K1, and keep the flow subpath out
of the root closure, so a developer who imports only `brainfsm` pays nothing for it.

```gherkin
@AC15 @unit @core
Scenario: The core stays inside its ceiling and the flow subpath stays out of it
  Given a build of this tree
  When the maintainer measures the dist/index.mjs closure, the tree-shaken bundle and the package closure
  Then each is at or below K1 bytes gzipped
  And the module list of the dist/index.mjs closure, as the build walks every static import and re-export, holds no file under dist/flow
  And the README states the measured closure and K1
```

#### R10 A 0.2.0 machine with valid input keeps its results

Where a machine declares no `update`, no accessor (getter or setter) on a branch field (R11) and
no proxy branch, the core must give the
same results, reasons, rules and intents as `0.2.0` for every call with valid input, and the
runner must give the same results, logs and adapter input except the new `nextCtx` field (R3).
For every machine, `toMermaid` and `inspectGraph` must give the same text and edges as `0.2.0`
gives for the same machine with its updates removed.

```gherkin
@AC16 @unit @core
Scenario: A machine with no update gives the 0.2.0 results
  Given the fixture results-0.2.0.json, recorded from the 0.2.0 build at 274c737 for the machines of legacy-transitions-0.1.1.json, of the 0.2.0 worked example and the payment machine with its updates removed: each call's result, each thrown error as its class name, code, message and own fields, each runner result, log record, dispatchOrThrow error and compareAndSet input of the runner calls of tests/integration/runner-diagnostics.test.ts, toMermaid text and inspectGraph edges; an error is encoded as its class name, code, message and own enumerable fields except stack, and undefined as the marker {"$undefined": true}
  When the developer runs every call on this tree
  Then each core result and error deep-equals the recorded 0.2.0 value, with no nextCtx key
  And each runner success and compareAndSet input equals the recorded value plus nextCtx, each runner failure and dispatchOrThrow error equals the recorded value with no nextCtx, and each log record equals the recorded one
  And toMermaid and inspectGraph print the recorded text and edges, and the payment machine with its updates prints the text of the payment machine without them
```

**Scope:** every call of the recorded fixture: `transition`, `can`, `validEvents`, `assert`,
`toMermaid` and `inspectGraph` on each machine of `legacy-transitions-0.1.1.json`, of the 0.2.0
worked example and the payment machine with its updates removed; `dispatch`, `dispatchOrThrow`,
the log records and the `compareAndSet` input of the runner calls of
`tests/integration/runner-diagnostics.test.ts`. Out: a getter on a
branch field (R11) · the runner's new field (R3).

#### R11 A branch field that is a getter is refused

If a branch has `to`, `guard`, `effects` or `update` as an own accessor property, in `transitions`
or in a `shared` block, then `defineMachine` must throw `InvalidMachineDefinitionError` (Q3). An
inherited field is not read, as in 0.2.0.
When the fields are data properties, the app must read each one one time for each branch
declaration, as 0.2.0 does, through its property descriptor. A proxy branch sees one
`getOwnPropertyDescriptor` call per field where 0.2.0 made a `has` check and a `get`; the changelog
says so.

```gherkin
@AC17 @unit @core
Scenario Outline: A getter on a branch field is refused
  Given a branch in <where> whose <field> is <kind>
  When the developer calls defineMachine
  Then the result is <result>

  Examples:
    | where                                    | field   | kind                | result                                      |
    | "PENDING" on "TIMEOUT"                   | to      | a getter            | InvalidMachineDefinitionError               |
    | "PENDING" on "TIMEOUT"                   | guard   | a getter            | InvalidMachineDefinitionError               |
    | "PENDING" on "TIMEOUT"                   | effects | a getter            | InvalidMachineDefinitionError               |
    | "PENDING" on "TIMEOUT"                   | update  | a getter            | InvalidMachineDefinitionError               |
    | a shared block from "PENDING" and "AUTHORIZED" | to | a getter          | InvalidMachineDefinitionError               |
    | a shared block from "PENDING" and "AUTHORIZED" | to | a data property   | a machine; the proxy counted 1 read of to   |
```

#### R12 The library stays general purpose

The app must hold no host-domain word (K3) in code, types, docs, examples, tests or the changelog
entry that this plan adds or changes, outside the reasoned allow list of the word guard. The word
guard must read every file this plan creates, the changed `tests/unit/core-machine.test.ts`, and a
file of any extension in a guarded folder. Each new file that names the npm package must get its
own package-name allow entry, and any other host word in that file must still fail.

```gherkin
@AC18 @unit @tooling
Scenario Outline: The word guard covers the new files and every extension
  Given a guarded folder holds a file <file> with the text <text>
  When the maintainer runs the general-purpose word guard
  Then the guard <result>

  Examples:
    | file                                      | text                     | result                                    |
    | src/flow/index.ts (this tree)             | the shipped source       | passes                                    |
    | docs/examples/payment-retry.ts (this tree) | the shipped example     | passes                                    |
    | a temporary docs/notes.txt                | "each kit sends"         | fails and names docs/notes.txt and "kit"  |
    | a temporary docs/notes.weird-ext          | "a merge of rows"        | fails and names the file and "merge"      |
    | each test file this plan creates          | the shipped test         | passes, and the guard lists the file      |
    | docs/examples/order-cancel-all.ts plus "the kit" | the package name and "kit" | fails and names "kit"            |
```

**Scope:** the files this plan creates (under `src/flow/`, `docs/examples/`, `changelog/entries/`
and `tests/`), the files it changes that the guard reads, and every extension in a guarded folder.
The changed files the guard does not read are `tests/unit/package-and-docs.test.ts`, where this
plan changes only existing lines (the K1 number, the export list, and the operators of the two
FSM-26 assertions) and adds no assertion, and `tests/unit/general-purpose-words.test.ts`, which
holds the word list by design; every new assertion of this plan goes into a file the guard reads.
Out: the existing host words of `tests/unit/package-and-docs.test.ts`, which predate this plan
(D1) · `tests/fixtures/results-0.2.0.json`, generated data that repeats the state and event names
of `legacy-transitions-0.1.1.json`, whose words the guard already reads with reasoned allow
entries (D1).

#### R13 Every new API has a worked example and a test that runs it

Each of `update` and `nextCtx`, `UPDATE_FAULT` and `UpdateFaultError`, `replay`, `subject` and
`transitionAll`, and `deadlines`, `of` and `due` must have a worked example on a payment, an order or a document in `docs/examples/`, copied word
for word into `docs/api.md` with a link to its full file, which holds the imports and the setup,
and a test that runs the example and checks each value the docs
print.

```gherkin
@AC19 @unit @core
Scenario Outline: Each worked example runs and matches the docs
  Given the example file <file>
  When the maintainer runs the docs example test
  Then each region of <file> is in docs/api.md word for word
  And the regions the test runs call each of <apis>
  And each value the docs print equals the value the example returns

  Examples:
    | file                               | apis                                                         |
    | docs/examples/payment-retry.ts     | update, nextCtx, UPDATE_FAULT, UpdateFaultError, replay       |
    | docs/examples/order-cancel-all.ts  | subject, transitionAll                                       |
    | docs/examples/document-deadline.ts | deadlines, of, due                                           |
    | docs/examples/order-workflow.ts    | the intent key [machine.name, key, token, intent.id]         |
```

#### R14 No dependency or option exists for one host only

The app must declare zero runtime dependencies (K2), list no package of a K3 host in
`devDependencies`, `peerDependencies` or `optionalDependencies`, import no package outside this
repository in `src/` except the optional `typescript` peer that `brainfsm/testing` loads today, and
add no option, hook or default that only one host uses.

```gherkin
@AC20 @unit @core
Scenario: The package stays free of host-only code
  Given a build of this tree
  When the maintainer reads package.json and every import of src/
  Then dependencies is empty, and no dependency list names a package, as its key or as the target of an npm: alias value, whose name holds a K3 word
  And every static import, type import, re-export, dynamic import and require in src/ is a relative path that resolves inside src/, a node: module of the testing subpath, or the optional typescript peer that the testing subpath loads through its one require alias
  And the only call of require or createRequire in src/, under any name, is the existing one in src/testing/scanner-ts-erase.ts, and no module expression is built at run time except its "typescript"
  And the public API of each entrypoint, its exports and the option fields of its types, equals the list in Contracts plus the 0.2.0 API
  And the package exports are exactly ".", "./runner", "./testing", "./mermaid" and "./flow"
  And each new option of this plan (update, nextCtx, the flow functions) has a worked example that is not about one host (AC19)
```

**Scope:** the four dependency lists of `package.json`, keys and `npm:` alias values; static
imports, type imports, re-exports, dynamic imports and `require` calls in `src/`, and the one
existing require alias; the public API of each entrypoint. Out: none

## Docs and changelog

**Changelog** (feature)

> **A branch can update the context, and new pure helpers replay events, check several records
> at once and fire state deadlines.** A branch takes an `update` function that returns the next
> context; `transition` returns it as `nextCtx`, and the runner passes it to `compareAndSet` and to
> each handler. The new `@braingrid/brainfsm/flow` entrypoint adds `replay`, which folds stored
> events through a machine with no effect and names the first refusal; `transitionAll`, which
> checks one event against an order and its lines and gives all successes or the one record that
> refused; and `deadlines`, which turns "after 30 minutes in `PENDING`, send `TIMEOUT`" into an
> event your scheduler fires from a time it observed.
>
> - **Breaking for exhaustive `switch` statements.** `TransitionFailureReason`,
>   `DispatchFailureReason` and `BrainFsmErrorCode` have the new member `UPDATE_FAULT`, and
>   `assert` and `dispatchOrThrow` can throw the new `UpdateFaultError`.
> - **Breaking: a branch field that is a getter is refused.** `defineMachine` throws
>   `InvalidMachineDefinitionError` when `to`, `guard`, `effects` or `update` of a branch is a
>   getter. In 0.2.0 a shared block read such a getter one time for all its source states; write
>   the value as a plain property.
> - **Adapters must store `nextCtx`.** `compareAndSet` now gets `nextCtx` beside `ctx`. An adapter
>   that ignores it still commits the state, and loses the update.
> - **Bundle:** the core closure ceiling is `4,352` B gzipped. The flow entrypoint is not in it.

**Docs**

- `docs/api.md`: new sections "A branch computes the next context (`update`, `nextCtx`)",
  "Replay stored events (`replay`)", "One event, several records (`transitionAll`)",
  "State deadlines (`deadlines`, `due`)", "Update faults (`UPDATE_FAULT`,
  `UpdateFaultError`)"; the exports table gains `@braingrid/brainfsm/flow`.
- `docs/adapters.md`: `nextCtx` in `compareAndSet`; the all-or-none pattern with the host's
  transaction, a version check on each row and a rollback; a request id of the host's for a
  request sent again after a lost answer; the idempotency key of an intent names the machine:
  `[machine.name, key, token, intent.id]` (FSM-25 FND5).
- `docs/architecture.md`: the flow entrypoint, where `update` runs in the check order (state,
  event, edge, payload, guard, update), and the reserved log keys (FSM-25 FND11).
- `README.md`: a section "Context updates, replay, all-or-none and deadlines", "Moving from
  0.2.x", the API summary, and the bundle budget line.

## Constraints

- **K1 Core ceiling:** each gzip measurement of the core `<= 4,352` B. Source: Q1 (answered yes in D3; its
  default replaces RB2's `4,128` B in `CLAUDE.md`, `K1_MAX_GZIP_BYTES` in `scripts/build.mjs` and
  `tests/unit/package-and-docs.test.ts`).
- **K2 Runtime dependencies:** `0`. Source: CLAUDE.md, Isomorphic purity.
- **K3 Host-domain words:** kit, factory, stage, review, round, finding, shard, check run,
  approval, consent, merge, release, sandbox, task, braingrid. Source: D1.

## Assumptions

- The baseline core closure is `4,128` B of `4,128` B: no byte is free. Checked: `pnpm build` on
  `274c737` printed "core closure 4128 B gzipped (budget <= 4128 B)".
- A branch `update` with its own `UPDATE_FAULT` reason and `UpdateFaultError` class costs about
  `138` B in the core. Checked: a spike on `274c737` measured `4,266` B, then was reverted.
- The core ignores an unknown branch key today, so `update` on a 0.2.0 machine is silently
  ignored; 0.3.0 reads it. Checked: `parseBranches` in `src/core/machine.ts` reads only `to`,
  `id`, `guard` and `effects`.
- The runner already passes the loaded `ctx` to `compareAndSet` and to each handler, and has no
  field for a next context. Checked: `src/runner/index.ts` lines 101 to 117 and 159 to 179.
- Sibling entrypoints reach the compiled machine through `unwrapDefinedMachine` and the
  `brainfsm.internal` registry, so the flow entrypoint can check that a machine is defined without
  a root export. Checked: `src/core/verify-internal.ts`.
- No source file reads a clock today. Checked: `grep -rn "Date.now\|performance.now\|new Date" src`
  returned nothing.
- `0.2.0` is on npm, published `2026-12-21T00:37:08Z`, and tagged `v0.2.0` at
  `2026-12-21T00:33:18Z`, both on the date the changelog prints. Checked: `npm view
  @braingrid/brainfsm time` and `git tag` (closes FSM-26 FND2).
- `0.x` semver lets a minor release break the API. Checked: the semver spec, item 4.

## Decisions

- **D1** (made): `brainfsm` stays a general-purpose FSM library with no knowledge of one host. No
  host-domain word (K3) in code, types, docs, examples, tests or changelog; the word guard test
  stays green; each new API gets a worked example on orders, payments or documents with a test;
  no kit dependency and no kit-only option. Decided: Nico, through the coordinator's 0.3.0 brief.
- **D2** (made): plan 0.3.0 from FSM-11, FSM-12, FSM-13 and FSM-14 on `dev` (0.2.0 on npm), and
  name the deferred findings of FSM-25 and FSM-26 that 0.3.0 should fix, the high shared-branch
  getter behaviour change included. Decided: Nico, through the coordinator's 0.3.0 brief.
- **D3** (made): Q1 is answered yes: K1 is `4,352` B gzipped. Decided: Nico, "Go with defaults on FSM-27 (brainfsm 0.3.0). DR3 yes: raise K1 to 4,352 B gzipped. DR4: entrypoint @braingrid/brainfsm/flow. DR5 yes: refuse getters on branch fields. DR7 plan and DR8 tree approved."
- **D4** (made): Q2 is answered: the entrypoint is `@braingrid/brainfsm/flow`. Decided: Nico, same words.
- **D5** (made): Q3 is answered yes: a getter on a branch field is refused (R11). Decided: Nico, same words.
- **D6** (made): the plan and the tree are approved (kit questions DR7 and DR8). Decided: Nico, same words.
- **D7** (made): FSM-11 to FSM-14 stay open as the source asks, each marked duplicate-of its child (FSM-28 to FSM-31), because the tracker sets a parent only when it files a child. Decided: planner, recorded as DR9.
- **Q1** (answered in D3): raise K1 from `4,128` B to `4,352` B gzipped so the branch `update` (about
  `138` B) and the getter refusal of R11 fit in the core. Saved as kit question DR3. Default: yes. Without it, `update` must
  move out of `defineMachine` into the flow entrypoint as a table keyed by rule id, which loses the
  type link between a branch and its update.
- **Q2** (answered in D4): the name of the new entrypoint, `@braingrid/brainfsm/flow`, which holds
  `replay`, `subject`, `transitionAll` and `deadlines`. Saved as kit question DR4. Default: `flow`.
- **Q3** (answered in D5): FSM-25 FND95, FND108, FND114, FND129, FND144, FND151 and FND154 (a shared block
  reads a getter on a branch one time for all its source states, where 0.1.x read it once per
  source state). Saved as kit question DR5. Default: refuse a getter on `to`, `guard`, `effects` and `update` (R11), a loud
  break for a rare pattern. The other choice is to read again per source state, which undoes the
  one-read rule of FSM-10 R4.

## Technical design

### Approach

1. **Core (`src/core/machine.ts`, `types.ts`, `errors.ts`).** `parseBranches` reads `update` as an
   own data property next to `guard`, and refuses an accessor on `to`, `guard`, `effects` and
   `update` (R11) with one descriptor helper that replaces `own` for branch fields. A
   `CompiledBranch` gains `update`. A cell is unconditional only when its one branch has neither a
   guard nor an update, so the zero-allocation path of 0.2.0 stays for every machine without
   `update`. In the branch loop the guard result `true`, or a branch with no guard, leads to the update; a throw or a bad
   return there gives `UPDATE_FAULT` through the same `failure` helper, with the promise marked
   handled by `q`. A success with an update is a new frozen object `{ ...result, nextCtx }`.
   `UpdateFaultError` follows `GuardFaultError`. The check order becomes state, event, edge,
   payload, guard, update.
2. **Runner (`src/runner/index.ts`).** It reads `nextCtx` from the core result, or uses the loaded
   `ctx`, and passes it to `compareAndSet`, to each handler input and to `DispatchSuccess`. It maps
   `UPDATE_FAULT` like `GUARD_FAULT`: no write, `Transition update fault` log record, and
   `UpdateFaultError` in `dispatchOrThrow`. A retry reloads and evaluates again, so the update runs
   on the fresh context (no change to the retry loop).
3. **Flow entrypoint (`src/flow/`).** `replay.ts`, `all.ts` and `deadlines.ts`, re-exported from
   `src/flow/index.ts`. Each uses the public `transition` of a machine that `unwrapDefinedMachine`
   accepts. `replay` reads `length` one time and then each index when it gets to it, through its
   descriptor, so no later entry is read before an earlier refusal. `transitionAll` stops at the
   first refusal. `deadlines` reads each entry through own data descriptors, checks it with
   `machine.states`, `machine.terminal`, `validEvents(state)` and the internal `hasPayload`, and
   keeps frozen copies of the entries in a private `Map` that only `of` and `due` read. Nothing in `src/flow/` reads a clock or logs.
4. **Fixture first.** Before any source change, a script run on the baseline build records
   `tests/fixtures/results-0.2.0.json` (R10).
5. **Packaging.** `package.json` `exports` and `typesVersions` gain `./flow`;
   `tsconfig.build.json` adds `src/flow/**/*.ts` to the isomorphic set; `scripts/build.mjs` raises
   `K1_MAX_GZIP_BYTES` per Q1.
6. **Deferred gaps folded in (D2).** FSM-25: FND95, FND108, FND114, FND129, FND144, FND151 and
   FND154 by R11 (Q3); FND30 by AC18 (a test of the guard's own file walk); FND5 by the adapters
   doc key; FND11 by the architecture doc. FSM-26: FND2 is closed by the Assumptions check; FND7
   and FND8 by tighter assertions in `tests/unit/package-and-docs.test.ts`, which this plan
   changes for K1 and the new export. Left in FSM-25 for later: the promise-probe findings FND48,
   FND64, FND77, FND109, FND110, FND130 and FND152 (Nico recorded these limits in DR32 and DR34),
   and the array key-order findings FND96, FND107, FND115, FND128, FND145, FND153 and FND155 (only a
   reordering proxy is refused, loudly).

Planner's call: the next context is the field `nextCtx` on every surface, present on a core
success only when the branch has `update` (so 0.2.0 results keep their shape and their zero
allocation), and always present in the runner, where `ctx` already names the loaded context.

Planner's call: FSM-13 ships as a pure check (`subject`, `transitionAll`) plus a worked example
of a host transaction, and no runner method that loads and writes several rows. The issue says the
adapter owns store atomicity; a runner method needs a new adapter contract, which a later issue can
add on evidence.

Planner's call: a deadline is a table built from a machine in the flow entrypoint, not a field of
`defineMachine`, so it costs the core nothing; `deadlines` checks it against the machine at
definition time, as the issue asks.

Planner's call: `due` returns the event name, or `undefined`; a time that is not finite throws a
`RangeError`, because a silent `undefined` would make a deadline never fire.

Planner's call: `toMermaid` and `inspectGraph` do not show updates or deadlines in 0.3.0; their
output stays byte-identical (R10).

Planner's call: `can` runs the update as `transition` does (B1). `validEvents(state, ctx)` keeps
its 0.2.0 discovery (R1): the static list for an `undefined` context, payload events listed
without evaluation, and guards plus the update for the other events.

Planner's call: `transitionAll` takes the event as a string and one payload for all subjects (B7);
a subject whose machine does not declare the event refuses with `UNKNOWN_EVENT`, and a machine
whose event takes a different payload shape is the caller's to avoid. A typed overload for
subjects of one machine can come later.

Planner's call: a request sent again after a lost answer is the host's to dedupe (P8, B6); the
runner's token stops a second write of the same read, and `docs/adapters.md` says that a host that
retries a request keeps its own request id. The deadline example passes the observed token to
`isOwned` (R6).

Planner's call: `DispatchSuccess` gains a last type parameter `Ctx` with a default, so `nextCtx`
is typed and a 0.2.0 reference to `DispatchSuccess<S, E, Ef, Row>` still compiles (P50).

Planner's call: the changelog says an adapter must store `nextCtx` (P10); `brainfsm` cannot see the
host's store, and AC8 proves the worked adapter does.

### Data and state

No stored data in `brainfsm`. The host stores `nextCtx` through its adapter, and the time a row
entered its state for `due`. The machine graph is unchanged: `update` adds no state and no edge.

### Contracts

```ts
// brainfsm (core)
interface TransitionBranch<State, Event, Ctx, Payload, Effect> {
  readonly to: State;
  readonly id?: string;
  readonly guard?: (input: GuardInput<Event, Ctx, Payload>) => boolean;
  readonly update?: ((input: GuardInput<Event, Ctx, Payload>) => Ctx) | undefined;   // new
  readonly effects?: readonly EffectEntry<Effect>[];
}
type TransitionSuccess<State, Event, Effect, Ctx = unknown> = {
  /* 0.2.0 fields */
  readonly nextCtx?: Ctx;                                              // new: only with update
};
// TransitionResult, Machine.transition, Machine.assert and MachineInternal.evaluate gain the
// machine's Ctx as the last type argument of TransitionSuccess, so nextCtx keeps its type.
type TransitionFailureReason = /* 0.2.0 members */ | "UPDATE_FAULT";  // new
// failure: { ok: false, from, event, reason: "UPDATE_FAULT", rule: string, branch: number, cause: unknown }
class UpdateFaultError extends BrainFsmError<"UPDATE_FAULT"> {        // new
  readonly from: string; readonly event: string; readonly rule: string; readonly branch: number;
}

// brainfsm/runner
compareAndSet(input: { /* 0.2.0 fields */ readonly nextCtx: Ctx })    // new field
EffectHandler input: { /* 0.2.0 fields */ readonly nextCtx: Ctx }     // new field
DispatchSuccess: { /* 0.2.0 fields */ readonly nextCtx: Ctx }         // new field
DispatchFailureReason: /* 0.2.0 members */ | "UPDATE_FAULT"           // new

// brainfsm/flow (Q2)
type ReplayEntry<M> = {                      // one member per event of M
  [E in MachineEvent<M>]: { readonly event: E } & PayloadField<MachineEventsMap<M>, E>;
}[MachineEvent<M>];                          // PayloadField: { payload } when E takes one
function replay<M extends AnyMachine>(
  machine: M,                                // not a defined machine: TypeError
  start: { readonly state: MachineState<M>; readonly ctx: MachineCtx<M> },
  entries: readonly ReplayEntry<M>[],        // not an array: TypeError
): ReplayResult<M>;
type ReplayFailure<M> =
  | TransitionFailure<MachineState<M>, MachineEvent<M>>
  | { readonly ok: false; readonly reason: "INVALID_ENTRY" | "UNKNOWN_STATE"; readonly event: undefined };
type ReplayResult<M> =
  | { readonly ok: true; readonly state: MachineState<M>; readonly ctx: MachineCtx<M>; readonly steps: readonly ReplayStep[] }
  | { readonly ok: false; readonly at: number; readonly failure: ReplayFailure<M>;
      readonly state: MachineState<M>; readonly ctx: MachineCtx<M>; readonly steps: readonly ReplayStep[] };
type ReplayStep = { readonly event: string; readonly from: string; readonly to: string; readonly rule: string };

interface Subject<M extends AnyMachine> {   // frozen, branded; made only by subject()
  readonly machine: M; readonly state: MachineState<M>; readonly ctx: MachineCtx<M>; readonly key?: string;
}
function subject<M extends AnyMachine>(
  machine: M, state: MachineState<M>, ctx: MachineCtx<M>, key?: string,  // other key: TypeError
): Subject<M>;
function transitionAll(
  subjects: readonly Subject<AnyMachine>[], event: string, payload?: unknown,  // not an array: TypeError
): | { readonly ok: true; readonly results: readonly TransitionSuccess<string, string, string>[] }
   | { readonly ok: false; readonly at: number; readonly key: string | undefined;
       readonly failure: TransitionFailure<string, string> };

function deadlines<M extends AnyMachine>(
  machine: M,
  table: { readonly [S in MachineState<M>]?: { readonly after: number; readonly send: MachineEvent<M> } },
): DeadlineTable<M>;
interface DeadlineTable<M> {
  of(state: MachineState<M>): { readonly after: number; readonly send: MachineEvent<M> } | undefined;
  due(state: MachineState<M>, enteredAt: number, now: number): MachineEvent<M> | undefined;
}
```

### Service boundaries

`brainfsm` evaluates; the host stores. The runner writes one row through `compareAndSet`. An
all-or-none write of several rows is the host's transaction around `transitionAll`. A deadline is
scheduled by the host, which passes `enteredAt` and `now` and dispatches the event.

### Replace or coexist

Coexist. A 0.2.0 machine with no `update` keeps every result (R10). The only paths that change for
a 0.2.0 caller are a getter on a branch field (R11, refused) and an exhaustive `switch` on a
reason or an error code (one new member).

### UI library

no UI surface.

### Events

One new log record: `Transition update fault` (R7). No new user action, so no product analytics
event.

### Proof needs

none: no live write. The plan depends on no unmerged pull request.

### Rollout

none in the build. The build lands in `dev` through one pull request. The npm publish of `0.3.0`
is a later version pull request (`pnpm changelog release 0.3.0`) through the release skill, with
Nico's approval.

### Files

modify: `src/core/machine.ts`, `src/core/types.ts`, `src/core/errors.ts`, `src/index.ts`,
`src/runner/index.ts`, `package.json`, `tsconfig.build.json`, `scripts/build.mjs`, `CLAUDE.md`,
`.braingrid/surfaces.md`, `README.md`, `docs/api.md`, `docs/adapters.md`,
`docs/architecture.md`, `docs/comparison.md`, `tests/unit/package-and-docs.test.ts`,
`tests/unit/general-purpose-words.test.ts`, `tests/unit/docs-examples.test.ts`,
`tests/unit/core-machine.test.ts`, `tests/unit/transition-diagnostics.test.ts`,
`docs/examples/order-workflow.ts`

create: `src/flow/index.ts`, `src/flow/replay.ts`, `src/flow/all.ts`, `src/flow/deadlines.ts`,
`tests/unit/context-update.test.ts`, `tests/unit/flow-replay.test.ts`,
`tests/unit/flow-all.test.ts`, `tests/unit/flow-deadlines.test.ts`, `tests/unit/package-surface.test.ts`,
`tests/integration/runner-context-update.test.ts`, `tests/unit/context-update-types.test.ts`,
`tests/fixtures/results-0.2.0.json`, `docs/examples/payment-retry.ts`,
`docs/examples/order-cancel-all.ts`, `docs/examples/document-deadline.ts`,
`changelog/entries/2026-12-21-01-context-updates-replay-all-or-none-deadlines.ts`

## Record

- Agent: Claude Code. Session ID: 911f859d-de74-4eae-b5a7-3cc5d1d0995a.
- Build agent: Claude Code (claude-opus-5-5). Build session: 911f859d-de74-4eae-b5a7-3cc5d1d0995a.
- Baseline: `origin/dev @ 274c73746b6125adf38d3a967157ec271e08edc7 fetched 2026-12-21T05:12:47Z`.
- Inputs checked: update returns a value, `null`, `undefined`, a promise, or throws → AC1, AC2 ·
  bad update at definition → AC3 · lost write and retry → AC4 · other tenant → AC4, AC10, AC13 ·
  empty, long, malformed and refused replay lists → AC6, AC7 · replay against committed rows → AC8 ·
  empty, mixed-machine and refusing subject lists → AC9 · partial failure of an all-or-none write →
  AC10 · finite, `NaN`, infinite and skewed times → AC11 · bad deadline entries → AC12 · stale
  deadline after the row moved → AC13 · a getter on a branch field → AC17 · a host word in a file of
  any extension → AC18.
- Plan review: P1 → R1 · P2 → R1 · P3 → Planner's call · P4 → R1 · P5 → R2 · P6 → R2 · P7 → AC4 · P8 → Planner's call · P9 → AC8 · P10 → Planner's call · P11 → R3 · P12 → R4 · P13 → R4 · P14 → not a problem (Contracts now declare ReplayFailure with INVALID_ENTRY and UNKNOWN_STATE, event undefined) · P15 → AC10 · P16 → AC10 · P17 → AC9 · P18 → R5 · P19 → AC13 · P20 → AC13 · P21 → AC12 · P22 → R6 · P23 → R10 · P24 → R7 · P25 → R7 · P26 → R7 · P27 → R8 · P28 → not a problem (the ceiling is Nico's open Q1; the build measures update and the getter refusal together and stops at K1 when over) · P29 → AC15 · P30 → R10 · P31 → R10 · P32 → R10 · P33 → R11 · P34 → R10 · P35 → R12 · P36 → R12 · P37 → R12 · P38 → R13 · P39 → R13 · P40 → R14 · P41 → AC20 · P42 → R14 · P43 → AC16 · P44 → not a problem (R12 now says the package and docs test gets no new assertion; the FSM-26 fixes change operators of existing lines) · P45 → not a problem (this plan changes no default of an existing option; its new options are the Contracts list that AC20 compares, and the completion check holds the diff to R14) · B1 → Planner's call · B2 → R1 · B3 → R2 · B4 → R4 · B5 → R10 · B6 → Planner's call · B7 → Planner's call · B8 → Q1 · B9 → R14 · P46 → R1 · P47 → R1 · P48 → R2 · P49 → AC2 · P50 → Planner's call · P51 → AC22 · P52 → AC19 · P53 → AC8 · P54 → R5 · P55 → AC10 · P56 → AC13 · P57 → R8 · P58 → R11 · P59 → not a problem (R12 Out now leaves the generated results fixture out of the guard, D1) · P60 → R14 · B10 → R1 · B11 → R4 · B12 → R5 · B13 → R7 · B14 → R11 · P61 → R1 · P62 → Planner's call · P63 → not a problem (a value that only inherits from Promise.prototype has no rejection to handle; q's catch absorbs the TypeError of then, and the update still faults, R2) · P64 → AC2 · P65 → AC22 · P66 → R4 · P67 → R4 · P68 → R4 · P69 → R5 · P70 → AC9 · P71 → AC5 · P72 → R8 · P73 → AC14 · P74 → R10 · P75 → R11 · P76 → Planner's call · B15 → R4 · B16 → R5 · B17 → R2

## Tree

| Child | Title | Proves | Needs |
|---|---|---|---|
| FSM-28 | A transition can return typed context updates that a replay recomputes | AC1, AC2, AC3, AC4, AC5, AC16, AC17, AC22 | none |
| FSM-29 | A developer can replay stored events through a machine without running effects | AC6, AC7, AC8, AC21 | FSM-28 |
| FSM-30 | One event can be checked against several subjects, all or none | AC9, AC10 | FSM-29 |
| FSM-31 | A state can declare a deadline that fires a named event without a clock in a guard | AC11, AC12, AC13, AC14, AC15, AC18, AC19, AC20 | FSM-29, FSM-30 |

Scenario → child: AC1 to AC5, AC16, AC17, AC22 → FSM-28 · AC6 to AC8, AC21 → FSM-29 · AC9, AC10 →
FSM-30 · AC11 to AC15, AC18 to AC20 → FSM-31. Each plan file, the changelog entry and each Surfaces
cell lands on one child's `Files:` or plan field (`.context/plan-brainfsm-0-3-0-bodies.md`).
