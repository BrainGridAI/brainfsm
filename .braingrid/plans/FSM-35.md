# A developer can explore a machine over sample inputs and get each defect with an event sequence that replays

**Type:** feature · **Size (predicted):** large (T3: over a T2 size limit (15 files of 12, ? lines of 600; 8 subsystems)) · **Parent:** FSM-35

## Goal

A developer who writes a `brainfsm` machine with guards and context updates, such as a payment
that retries after a decline, adds start contexts and payload samples to the `verifyMachine` call
they already have. One call in `@braingrid/brainfsm/testing` runs the real guards and updates over
every reachable configuration of that domain and names each defect: the order that gets stuck,
the rule that blocks it, and the shortest event sequence that `replay` reproduces. The graph check
of 0.3.0 cannot see these defects, because it reads edges and never runs a guard. This is step 1
of the verification direction (D1): the result holds for the supplied start points and payloads,
and for no others.

**Fails if:**

- a clean result comes back for a domain in which the explorer merged two configurations that
  behave differently.
- a search that stops at a limit drops a defect it already found.
- a reported event sequence, pasted into `replay`, does not reach the reported state or fault.
- on a generated machine, the core and an independent scan of the branch lists give different
  steps, or a deadlock that a brute-force search finds is not in the exploration.

**Prototype:** Open the prototype → https://app.radial.build/p/braingrid/FSM-35/6fa28707-16e9-44c0-9ec1-91d45e57acca · critic: none (a prototype of contracts only: no screen changes). It shows each contract, the worked example with its real output, the two toolkits (J3: how brainfsm tests itself, with a real fast-check failure), the issue kinds, the 4 weak points and their fixes, the error message, the docs that change and the changelog card.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | none (the npm package in a test) | J1 Explore a machine over sample inputs |
| Quality and Operations Engineer | none (a `verifyMachine` call in a test) | J2 Fail the build on an exploration defect |
| Maintainer | none (the repository's own check run) | J3 Check the core and the explorer against a reference on generated machines |

Starting state of every scenario: the machine `payment` of `docs/examples/payment-retry.ts`. Its
states are `PENDING` (initial), `AUTHORIZED`, `CAPTURED` and `FAILED` (`CAPTURED` and `FAILED`
are terminal). Its events are `AUTHORIZE` declared with `payload<{ amount: number }>()`,
`DECLINE`, `CAPTURE` and `TIMEOUT`. Its context is `{ attempts: number; amount: number }`. Its
edges: `PENDING` on `AUTHORIZE`, rule `PENDING:AUTHORIZE:authorize`, to `AUTHORIZED`, update
`{ ...ctx, amount: payload.amount }`; `PENDING` on `DECLINE`, rule `PENDING:DECLINE:retry`, guard
`ctx.attempts < 2`, update `attempts + 1`, then rule `PENDING:DECLINE:give-up` to `FAILED`;
`PENDING` on `TIMEOUT` to `FAILED`; `AUTHORIZED` on `CAPTURE` to `CAPTURED`.

The machine `guarded` is a copy of `payment` with the guard `ctx.attempts < 2` on `CAPTURE`. The
default domain is the start `{ attempts: 0, amount: 0 }` in `PENDING` and the `AUTHORIZE` samples
`{ amount: 1 }` and `{ amount: 4200 }`. A `Given` replaces the part it names.

## Surfaces

| Job | Core Engine | Persistence Runner | Graph Verifier and Mermaid |
|---|---|---|---|
| J1 Explore a machine over sample inputs | no change (AC16 keeps the core closure at its baseline size) | no change | `exploreMachine` in `@braingrid/brainfsm/testing` · AC1 |
| J2 Fail the build on an exploration defect | no change | no change | the `explore` option of `verifyMachine` · AC14 |
| J3 Check the core and the explorer against a reference on generated machines | no change: development-only tests · AC28 | no change | no change: development-only tests · AC31 |

The explorer reads no stored data and writes nothing. A start point is a value the caller passes,
so no tenant key reaches the library.

## Application Developer

### J1 Explore a machine over sample inputs

When I add a guard or an update to a machine, I want one test call that runs the real guards and
updates over every order my sample inputs can produce, so I learn which rule blocks an order and
how to reproduce it before a stored row gets stuck.

#### R1 Visit every reachable configuration of the domain

A configuration is a state and a context. When a developer calls `exploreMachine` with start
points and payload samples, the app must visit each configuration that a sequence of the domain's
inputs reaches from a start point, try each input on each visited configuration that is not
terminal, and return the number of configurations, the number of probes and the greatest trace
length of a visited configuration (`depth`). The app must return `coverage: "complete"` only when it left out no configuration that a
probe reached, and `exact: true` only when the developer passed no `abstract`. An input is an event with no payload, or an event
with one of its payload samples. The app must try the inputs in the order of `machine.events`,
and the samples of one event in the order the developer gave them.

```gherkin
@AC1 @unit @tooling
Scenario: The documented payment machine closes over 18 configurations with no defect
  Given the machine payment and the default domain
  When the developer calls exploreMachine
  Then the result is coverage "complete", exact true, 18 configurations, 45 probes and depth 4
  And the result has no issue
```

#### R2 Name each defect with the shortest trace

When a visited configuration that is not terminal accepts no input of the domain and no input
faults there, the app must report a `DEADLOCK` with its state, its context and the rules that
refused it, unless the developer lists its state in `allow.deadlocks`. The refused list holds
each rule one time, in the order the probes of that configuration first refused it.
When a guard or an update throws or returns a value the core refuses, the app must report a
`FAULT` with the reason, the rule, the cause and a trace that ends with that input, and go on
with the other inputs. A configuration where no input succeeds and one faults gets its `FAULT`
and no `DEADLOCK` or `CANNOT_FINISH`, so one defect gives one issue.
When a named invariant returns `false`, returns a value that is not a boolean, or throws, the
app must report an `INVARIANT` with its name, the state, the context and, for the last two, the
`cause`, and go on.
If the machine declares terminal states, coverage is complete and exact, and a visited
configuration has no sequence of the domain that reaches a terminal state or an allowed deadlock,
then the app must report `CANNOT_FINISH` one time per state, with the shortest such configuration
of that state, and not for a configuration it reported as a `DEADLOCK` or where an input faulted,
whose `FAULT` is the defect. A configuration in a state of `allow.deadlocks` that accepts no input
and has no fault counts as an end, because the developer said an order may stop there.
Each issue that has a trace must carry the shortest trace from a start point, and the app must
report an invariant at most one time per name and state, and a fault at most one time per rule.

**Scope:** each issue kind of the result: `DEADLOCK`, `CANNOT_FINISH`, `INVARIANT`, `FAULT`
(`GUARD_FAULT` and `UPDATE_FAULT`), `UNSTABLE` (R7), `CONTEXT_NOT_PLAIN` (R3),
`RULE_NEVER_FIRED` and `STATE_NEVER_REACHED` (R5). Out: the refusals `NO_TRANSITION` and
`GUARD_BLOCKED`, which feed `DEADLOCK` (D4) · `MISSING_PAYLOAD`, `UNKNOWN_STATE` and
`UNKNOWN_EVENT`, which a domain that passes its checks cannot produce (R8) · a machine with no
terminal state, which gets no `CANNOT_FINISH` because it declares no end (D4)

```gherkin
@AC2 @unit @tooling
Scenario Outline: Each defect comes back with its kind and its shortest trace
  Given the machine <machine> and the domain <domain>
  When the developer calls exploreMachine
  Then the issues hold <issue>
  And its trace is <trace>

  Examples:
    | machine                                                      | domain                                                   | issue                                                                                              | trace                                         |
    | guarded                                                      | the default domain                                       | DEADLOCK in AUTHORIZED with { attempts: 2, amount: 1 }, refused ["AUTHORIZED:CAPTURE:0"]           | DECLINE, DECLINE, AUTHORIZE { amount: 1 }      |
    | guarded                                                      | the default domain                                       | DEADLOCK in AUTHORIZED with { attempts: 2, amount: 4200 }, refused ["AUTHORIZED:CAPTURE:0"]        | DECLINE, DECLINE, AUTHORIZE { amount: 4200 }   |
    | door: LOCKED waits on WAIT, OPEN has the guard false, OPEN is terminal | start LOCKED with {}                                     | CANNOT_FINISH in LOCKED with {}                                                                    | no entry                                      |
    | lock: OPEN has a guard that throws Error("sensor")           | start LOCKED with {}                                     | FAULT GUARD_FAULT, rule "LOCKED:OPEN:0", cause Error("sensor")                                     | OPEN                                          |
    | payment                                                      | the default domain and the sample { amount: 0 }, the invariant "captured amount is positive" | INVARIANT "captured amount is positive" in CAPTURED with { attempts: 0, amount: 0 } | AUTHORIZE { amount: 0 }, CAPTURE              |
    | payment                                                      | the default domain, the invariant "reads a field" that throws Error("bad read") in FAILED | INVARIANT "reads a field" in FAILED with { attempts: 0, amount: 0 }, cause Error("bad read") | TIMEOUT                                        |
    | lock: OPEN has a guard that throws Error("sensor"), WAIT has no edge | start LOCKED with {}                               | only the FAULT: no DEADLOCK and no CANNOT_FINISH in LOCKED                                          | OPEN                                          |
    | lock: OPEN has a guard that returns "yes"                    | start LOCKED with {}                                     | FAULT GUARD_FAULT, rule "LOCKED:OPEN:0", cause a TypeError                                         | OPEN                                          |
    | lock: OPEN has an update that throws Error("motor")          | start LOCKED with {}                                     | FAULT UPDATE_FAULT, rule "LOCKED:OPEN:0", cause Error("motor")                                     | OPEN                                          |
    | lock: OPEN has an update that returns undefined              | start LOCKED with {}                                     | FAULT UPDATE_FAULT, rule "LOCKED:OPEN:0", cause a TypeError                                        | OPEN                                          |
    | payment                                                      | the default domain, the invariant "says yes" that returns "yes" | INVARIANT "says yes" in PENDING with { attempts: 0, amount: 0 }, cause a TypeError        | no entry                                      |
```

#### R3 Own the visit key, and mark a caller abstraction as not exact

The app must key each configuration on its state and its whole context in one canonical form of
plain data (K4): key order does not matter, `-0` and `0` are different, and two equal objects are
one value. A value that is not plain data must make a `CONTEXT_NOT_PLAIN` issue with the path of
that value and a trace, in place of a visit, and the search must then return `coverage:
"bounded"`, because it left that configuration out.
Where the developer passes `abstract`, the app must key on the state and the value `abstract`
returns, return `exact: false`, still check that each context is plain data, report a value of
`abstract` that is not plain data at its path under `abstract` (`abstract` itself, or
`abstract.note` for a nested value), and report no absence (`CANNOT_FINISH`, `RULE_NEVER_FIRED`, `STATE_NEVER_REACHED`), because a merged
configuration can hide one. If `abstract` throws, then the app must throw a `TypeError` with that
cause.

**Scope:** each context value: a string, a finite number, `-0`, a boolean, `null`, a dense array
with no other own key, a plain object (prototype `Object.prototype` or `null`), a value that two
fields share with no cycle, `NaN`, an infinite number, `undefined`, a function, a symbol, a
bigint, a class instance, a sparse array, an array with an extra key, an array index that is not
enumerable, a getter, a setter with no getter, a field that is not enumerable, a symbol key, a
cycle. Out: a guard, an update, an invariant or `abstract` that reads key order, object identity
or the prototype (`Object.prototype` or `null`), which the canonical key treats as equal, so
exact means equal plain data (D3) · a change to a value that is not plain data, which no
canonical form can compare (D3) · a proxy, whose traps run as the developer's code (R13)

```gherkin
@AC3 @unit @tooling
Scenario: A key on the state alone cannot hide the deadlock
  Given the machine guarded and the default domain
  When the developer calls exploreMachine once with no abstract and once with abstract returning the state alone
  Then the first result has exact true and 2 DEADLOCK issues
  And the second result has exact false and no CANNOT_FINISH, RULE_NEVER_FIRED or STATE_NEVER_REACHED issue
  And the second result has 4 configurations, one per reached state, fewer than the first

@AC22 @unit @tooling
Scenario: An abstraction does not let a context that is not plain data in
  Given a machine "meter" whose TICK update sets the field note of the context to new Date(0)
  When the developer calls exploreMachine from { note: "start" } with abstract returning 0
  Then the issues hold CONTEXT_NOT_PLAIN with the path ctx.note and the trace TICK
  And the result has exact false and coverage "bounded"

@AC34 @unit @tooling
Scenario Outline: An abstract that throws or returns a value that is not plain data
  Given the machine "meter" from { count: 0 }
  When the developer calls exploreMachine with an abstract that <abstract>
  Then <result>

  Examples:
    | abstract                                                         | result                                                                                                 |
    | throws Error("lossy")                                            | the call throws a TypeError that names abstract, whose cause is that error                             |
    | returns { note: "start" } at count 0 and { note: new Date(0) } after | the issues hold CONTEXT_NOT_PLAIN at abstract.note, exact is false, coverage is "bounded", and replay of its trace ends ok |

@AC4 @unit @tooling
Scenario Outline: A context value that is not plain data is reported, not keyed
  Given a machine "meter" whose TICK update sets the field note of the context to <value>
  When the developer calls exploreMachine from { note: "start" }
  Then the issues hold CONTEXT_NOT_PLAIN with the path <path> and the trace TICK
  And the result has coverage "bounded"

  Examples:
    | value                        | path          |
    | NaN                          | ctx.note      |
    | Infinity                     | ctx.note      |
    | undefined                    | ctx.note      |
    | new Date(0)                  | ctx.note      |
    | a function                   | ctx.note      |
    | 1n                           | ctx.note      |
    | [1, , 3]                     | ctx.note[1]   |
    | an object with a getter "at" | ctx.note.at   |
    | an object with a symbol key  | ctx.note      |
    | an object that holds itself  | ctx.note.self |
    | [1, 2] with the key "x"      | ctx.note      |
    | an object with a setter "at" | ctx.note.at   |
    | an object whose "at" is not enumerable | ctx.note.at |

@AC5 @unit @tooling
Scenario: Plain values with the same data are one configuration, and -0 is not 0
  Given a machine whose SET update copies the payload into the context
  When the developer calls exploreMachine with the samples { a: 1, b: 2 }, { b: 2, a: 1 }, { a: 0, b: 0 }, { a: -0, b: 0 } and { a: s, b: s } where s is one shared object { n: 1 }
  Then the result has 5 configurations: the start and four from the samples
```

#### R4 Keep every defect found before a limit

When a probe reaches a new configuration and the search already holds the maximum number of
configurations (K2, or the developer's `maxConfigurations`), or the new configuration's trace
would be longer than `maxDepth`, the app must leave it out, finish the probes of the
configurations it holds, return `coverage: "bounded"` and keep every issue it found. A search
that holds exactly the maximum and leaves out no configuration is complete. `maxDepth` is the
greatest trace length of a visited configuration; the app still probes a configuration at
`maxDepth`, so a `FAULT` there has a trace of `maxDepth + 1` entries.
While coverage is bounded, the app must not report `CANNOT_FINISH`, `RULE_NEVER_FIRED` or
`STATE_NEVER_REACHED`, because a bounded search cannot show an absence.

**Scope:** each way a search leaves a configuration out: the configuration limit, the depth
limit, a start beyond the configuration limit (R9), a context that is not plain data (R3), an
`UNSTABLE` probe (R7). Out: none

```gherkin
@AC6 @unit @tooling
Scenario Outline: An open counter stops at the limit and keeps the defect at step 1
  Given a machine "meter" whose TICK adds 1 to count and whose STOP goes to the terminal STOPPED
  And the invariant "count stays below 1"
  When the developer calls exploreMachine from { count: 0 } with <limit>
  Then the result is coverage "bounded" with <configurations> configurations
  And the issues are INVARIANT "count stays below 1" in RUNNING with { count: 1 } and the trace TICK, then in STOPPED with { count: 1 } and the trace TICK, STOP

  Examples:
    | limit                  | configurations |
    | maxConfigurations 50   | 50             |
    | maxDepth 3             | 7              |

@AC26 @unit @tooling
Scenario: A configuration at maxDepth is still probed, so its fault has maxDepth + 1 entries
  Given a machine "meter" whose TICK update throws Error("overflow") at count 3
  When the developer calls exploreMachine from { count: 0 } with maxDepth 3
  Then the issues hold FAULT UPDATE_FAULT on "RUNNING:TICK:0" with a trace of 4 TICK entries
  And the result has depth 3

@AC20 @unit @tooling
Scenario Outline: A search that holds exactly the limit and leaves nothing out is complete
  Given the machine payment and the default domain
  When the developer calls exploreMachine with maxConfigurations <limit>
  Then the result is coverage <coverage> with <configurations> configurations

  Examples:
    | limit | coverage   | configurations |
    | 18    | "complete" | 18             |
    | 17    | "bounded"  | 17             |
```

#### R5 Report rules that never fired and states never reached

While coverage is complete and exact, with or without terminal states, the app must report each
rule of a visited state that no probe took and that did not fault as
`RULE_NEVER_FIRED`, and each state that no configuration reached as `STATE_NEVER_REACHED`, unless
the developer lists that rule or state in `allow`. A rule of a state that was never reached is
covered by `STATE_NEVER_REACHED` and the app must not list it again.
If `allow` names a rule id or a state that the machine does not declare, then the app must throw
a `TypeError` that names it.

```gherkin
@AC7 @unit @tooling
Scenario Outline: A thin domain is shown, not passed clean
  Given the machine "order" whose AUTHORIZE has the rule "large" for amounts above 5000, which no CAPTURE accepts, and the rule "normal"
  When the developer calls exploreMachine with the AUTHORIZE samples <samples> and allow <allow>
  Then the issues are <issues>

  Examples:
    | samples             | allow                                       | issues                                                      |
    | 1, 4200             | none                                        | RULE_NEVER_FIRED "PENDING:AUTHORIZE:large"                  |
    | 1, 4200             | unfiredRules ["PENDING:AUTHORIZE:large"]    | none                                                        |
    | 1, 4200, 6000       | none                                        | DEADLOCK in AUTHORIZED with { amount: 6000, large: true }   |
    | 1, 4200, 6000       | deadlocks ["AUTHORIZED"]                    | none                                                        |
```

```gherkin
@AC35 @unit @tooling
Scenario Outline: An allowed deadlock is an end for the states before it
  Given the machine "gate": IDLE goes to WAITING on GO, WAITING goes to the terminal DONE on PASS whose guard is false
  When the developer calls exploreMachine from IDLE with {} and allow <allow>
  Then the issues are <issues>

  Examples:
    | allow                                                                         | issues                                                                          |
    | none                                                                          | DEADLOCK in WAITING, CANNOT_FINISH in IDLE, RULE_NEVER_FIRED "WAITING:PASS:0", STATE_NEVER_REACHED "DONE" |
    | deadlocks ["WAITING"], unfiredRules ["WAITING:PASS:0"], unreachedStates ["DONE"] | none                                                                            |

@AC25 @unit @tooling
Scenario Outline: A state never reached is reported once, and its rules are not listed again
  Given the machine "held": the states PENDING, AUTHORIZED, CAPTURED (terminal) and HELD, with one AUTHORIZE rule from PENDING to AUTHORIZED, CAPTURE from AUTHORIZED to CAPTURED, HOLD from PENDING to HELD whose guard is false, and FREE from HELD to PENDING
  When the developer calls exploreMachine with the AUTHORIZE samples 1 and 4200 and allow <allow>
  Then the issues are <issues>

  Examples:
    | allow                                                              | issues                                                                                |
    | none                                                               | RULE_NEVER_FIRED "PENDING:HOLD:0", STATE_NEVER_REACHED "HELD", and no RULE_NEVER_FIRED "HELD:FREE:0" |
    | unfiredRules ["PENDING:HOLD:0"] and unreachedStates ["HELD"]       | none                                                                                  |

@AC8 @unit @tooling
Scenario Outline: allow refuses a name the machine does not declare
  Given the machine payment and the default domain
  When the developer calls exploreMachine with allow <allow>
  Then the call <result>

  Examples:
    | allow                                      | result                                               |
    | unfiredRules ["PENDING:DECLINE:retry"]     | returns a result with no issue                        |
    | unfiredRules ["PENDING:DECLINE:retyr"]     | throws a TypeError that names "PENDING:DECLINE:retyr" |
    | unreachedStates ["REFUNDED"]               | throws a TypeError that names "REFUNDED"              |
```

#### R6 Cost grows with the configurations, not with their depth

The app must hold one parent link per configuration and rebuild a trace only for a reported
issue, so the memory and the time of a search grow with the number of configurations and probes,
and not with the square of the depth. Reading the domain adds one pass over the options, each
start, each sample and each `allow` list before the search, linear in their sizes.

**Scope:** the search itself: slots, parent links, probes and keys. Out: the size of each context,
which the key encodes once per probe that reaches it (D3) · the total length of the traces the
result returns, which grows with the number of issues the developer's machine has (D3) · the
size of each payload sample, which the stability check encodes (D3)

```gherkin
@AC9 @unit @tooling
Scenario: A chain of 200,000 configurations finishes
  Given the machine meter and the invariant "count stays below 1"
  When the developer calls exploreMachine from { count: 0 } with maxConfigurations 200000
  Then the call returns in the default test time limit with coverage "bounded", 200000 configurations and depth 100000
  And the 2 INVARIANT issues have traces of 1 and 2 entries
```

#### R7 Report a guard or an update that is not stable

On the first probe that a rule succeeds on, the first probe that a rule refuses on, and the first
probe that a rule faults on, the app must run that probe two times and compare the
outcome, the reason, the rule or the refused rules, the next context, and the context and the
payload it passed in before and after; a difference must make an `UNSTABLE` issue with the first
rule that probe reached and a trace that ends with that input. A probe reaches a rule when the
rule is its success, its fault, or one of its refused rules. A rule has four marks: its first
success, its first refusal, its first guard fault and its first update fault, and each mark
gets the second run one time. Two faults with the same reason and
rule are the same outcome, whatever their causes. After an `UNSTABLE`, the app must go on with the
outcome of the first run, or of a third run when a run changed the context or the payload, and the
search must return `coverage: "bounded"`, because a guard that changes its answer can hide a
configuration.

**Scope:** each difference: the outcome, the reason, the target state, the rule, the refused
rules, the next context, the context passed in, the payload passed in. Out: the cause of a fault,
which can be a new object on each call (D4) · which branch changed a context when a guard that
refused changed it, which the core does not name, so the issue names the first rule of the probe
(D3) · a change on a probe of a rule already checked, which no second run sees (D3) · a nested
exploration that a guard starts on the same values, which is the developer's code (D3)

```gherkin
@AC10 @unit @tooling
Scenario Outline: A guard that reads outside state or changes the context is unstable
  Given the machine "light" with RED, GREEN and YELLOW, whose NEXT on RED has <guard>
  When the developer calls exploreMachine from RED with { cycles: 0 }
  Then the issues hold UNSTABLE with the rule "RED:NEXT:0" and a trace whose last entry is NEXT

  Examples:
    | guard                                                 |
    | a guard that returns true on odd calls of a counter   |
    | a guard that adds 1 to ctx.cycles and returns true    |
    | a guard that returns false on its first call and true after, the one branch of NEXT |
    | a guard that throws on its first call and returns true after                        |
    | a guard that is true on { cycles: 0 } and, on { cycles: 1 }, throws on its first call only, where RED NEXT goes to GREEN, GREEN NEXT to YELLOW, YELLOW NEXT to RED and adds 1 to cycles, and RED NEXT refuses at cycles 2; the trace is NEXT, NEXT, NEXT, NEXT |
    | an update that returns { cycles: n } where n counts its calls, so two runs give two next contexts |
    | a guard that adds 1 to payload.step and returns true, where NEXT takes the one sample { step: 1 } |
    | a guard that throws at { cycles: 0 } and an update that throws on its first call only, from the starts { cycles: 0 } and { cycles: 1 }, so the rule has a guard FAULT and then an UNSTABLE update |
```

#### R8 Refuse a domain that cannot give a sound result

If the machine was not made by `defineMachine`, then the app must throw
`InvalidMachineDefinitionError`, as `analyzeMachine` does.
If the start list is empty, sparse, or holds a start with no own `ctx` or a state the machine does
not declare, a payload event has no own sample list or an empty or sparse one, a sample is
`undefined` or a getter, `payloads` names an event that takes no payload or that the machine does
not declare, an invariant is not a function, an option name or an `allow` key is unknown, an
option is a getter, or `maxConfigurations` or `maxDepth` is not a safe integer in its range, then
the app must throw before any guard runs: a `TypeError` that names the option, or a `RangeError`
for a limit. A known option that is `undefined` counts as absent; an unknown option name is
refused whatever its value. A list (`start`, a sample list, an `allow` list) must be a dense
array with the prototype `Array.prototype`, and its other own keys are not read. Each option container (`options`,
a start, `payloads`, `invariants`, `allow`) must be a plain object with string keys: an array, a
class instance or a symbol key is refused. An event named `constructor` or `__proto__` is read as
an own key only.
If a start context is not plain data, then the app must report `CONTEXT_NOT_PLAIN` with a trace of
no entry from that start, one issue for each such start, and explore the other starts. A
successor context that is not plain data is reported one time per path.

**Scope:** each option of `ExploreOptions`: `start`, `payloads`, `invariants`,
`maxConfigurations`, `maxDepth`, `abstract`, `allow`, and each item of `start`, `payloads` and
`allow`. Out: none

```gherkin
@AC11 @unit @tooling
Scenario Outline: A malformed domain throws before any guard runs
  Given the machine payment whose guards count their calls
  When the developer calls exploreMachine with <change> to the default domain
  Then the call throws <error> that names <name>
  And the guards ran 0 times

  Examples:
    | change                                                 | error                         | name                  |
    | no AUTHORIZE key in payloads                           | TypeError                     | AUTHORIZE             |
    | AUTHORIZE: []                                          | TypeError                     | AUTHORIZE             |
    | AUTHORIZE: [undefined]                                 | TypeError                     | AUTHORIZE             |
    | DECLINE: [{}] in payloads                              | TypeError                     | DECLINE               |
    | start: []                                              | TypeError                     | start                 |
    | a start in the state "LOST"                            | TypeError                     | LOST                  |
    | the option payload in place of payloads                | TypeError                     | payload               |
    | maxConfigurations: 0                                   | RangeError                    | maxConfigurations     |
    | maxDepth: -1                                           | RangeError                    | maxDepth              |
    | start: [, { ctx }] (a hole)                            | TypeError                     | start[0]              |
    | a start with no ctx                                    | TypeError                     | start[0]              |
    | AUTHORIZE: [, { amount: 1 }] (a hole)                  | TypeError                     | payloads.AUTHORIZE[0] |
    | AUTHORIZE with a getter at index 0                     | TypeError                     | payloads.AUTHORIZE[0] |
    | invariants: { positive: true }                         | TypeError                     | positive              |
    | allow: { deadlock: [] }                                | TypeError                     | deadlock              |
    | abstract: 1                                            | TypeError                     | abstract              |
    | start: { length: 1, 0: { ctx } }                       | TypeError                     | start                 |
    | allow: { deadlocks: [, "FAILED"] }                     | TypeError                     | allow.deadlocks[0]    |
    | a start with the key note                              | TypeError                     | note                  |
    | invariants: []                                         | TypeError                     | invariants            |
    | allow: new Date(0)                                     | TypeError                     | allow                 |
    | an invariant with a symbol key                         | TypeError                     | symbol                |
    | payloads that inherit AUTHORIZE from a prototype | TypeError | payloads must be a plain object |
    | payloads with the own key constructor                  | TypeError                     | constructor           |
    | payloads with the own key __proto__                    | TypeError                     | __proto__             |
    | options whose payloads is a getter, which runs 0 times | TypeError                     | payloads              |
    | a copy of the machine that is not defined              | InvalidMachineDefinitionError | defineMachine         |

@AC21 @unit @tooling
Scenario: A valid domain passes the checks and runs the guards
  Given the machine payment whose guards count their calls
  When the developer calls exploreMachine with the default domain
  Then the call returns a result and the guards ran at least 1 time
```

```gherkin
@AC33 @unit @tooling
Scenario Outline: An event named constructor or __proto__ is read as an own key
  Given the machine "keys" whose payload events are constructor and __proto__, from READY to the terminal DONE
  When the developer calls exploreMachine from READY with {} and the payloads <payloads>
  Then <result>

  Examples:
    | payloads                                                         | result                                                        |
    | own lists for constructor and __proto__                          | coverage "complete" with 2 configurations and no issue        |
    | an object that inherits constructor and has an own __proto__ list | the call throws a TypeError                                   |
    | an own __proto__ list and no constructor key                     | the call throws a TypeError that names constructor            |
```

#### R9 Explore from several start points, stored rows included

The app must accept several start points, each with an optional state (default
`machine.initial`) and a context, explore from all of them in one search, and give each trace the
start point it begins at. Starts enter the search in the developer's order; a start whose key
equals an earlier one is skipped, and a start beyond `maxConfigurations` is left out and makes the
search bounded (R4).

```gherkin
@AC12 @unit @tooling
Scenario: A stored row that is already stuck is reported from its own start
  Given the machine guarded
  When the developer calls exploreMachine with the starts PENDING { attempts: 0, amount: 0 } and AUTHORIZED { attempts: 2, amount: 50 }
  Then the issues hold a DEADLOCK in AUTHORIZED with { attempts: 2, amount: 50 } whose trace starts at that row with no entry
```

```gherkin
@AC27 @unit @tooling
Scenario Outline: A repeated start is skipped, and a start beyond the limit bounds the search
  Given the machine payment and the default domain
  When the developer calls exploreMachine with the starts <starts> and <limit>
  Then the result is coverage <coverage> with <configurations> configurations and <issue>

  Examples:
    | starts                                                                    | limit               | coverage   | configurations | issue                                                                          |
    | PENDING { attempts: 0, amount: 0 } two times                              | no limit            | "complete" | 18             | any issues                                                                     |
    | FAILED { attempts: 1, amount: 0 } two times                               | maxConfigurations 1 | "complete" | 1              | any issues                                                                     |
    | FAILED { attempts: 1, amount: 0 } and CAPTURED { attempts: 0, amount: 1 } | maxConfigurations 1 | "bounded"  | 1              | any issues                                                                     |
    | FAILED { attempts: 1, amount: 0 } and CAPTURED { attempts: 0, amount: 1 } | no limit            | "complete" | 2              | any issues                                                                     |
    | PENDING { attempts: 0, amount: 0 } and PENDING with ctx.amount a Date     | no limit            | "bounded"  | 18             | CONTEXT_NOT_PLAIN at ctx.amount with a trace of no entry from the second start |
```

#### R10 Every trace replays

Each issue that carries a trace must give a trace whose `start` and `entries` are the input of
`replay`. For `DEADLOCK`, `INVARIANT` and `CANNOT_FINISH`, `replay(machine, trace.start,
trace.entries)` must end ok in the issue's state and context. For `FAULT` it must stop at the last
entry with the issue's reason and rule. For `UNSTABLE` and `CONTEXT_NOT_PLAIN` the entries but the
last must replay ok, and the last entry is the input that gave two outcomes or a context that is
not plain data; a `CONTEXT_NOT_PLAIN` of a start has no entry. A `CONTEXT_NOT_PLAIN` at a path
under `abstract` replays ok in full, to the configuration whose `abstract` value is not plain data,
because `replay` never calls `abstract`. Each entry must be a frozen object
with no prototype, so a property on `Object.prototype` cannot reach `replay`. This holds while the
guards and updates are pure and change no value they get; an `UNSTABLE` issue says that one is
not, and a trace after such a change is outside this rule (D3).

```gherkin
@AC13 @unit @tooling
Scenario: Each trace of each defect of AC2 replays to its issue
  Given the issues of each line of AC2 and of AC12
  When the developer passes each trace to replay on its machine
  Then a DEADLOCK, INVARIANT or CANNOT_FINISH trace ends ok in the issue's state and context
  And a FAULT trace stops at its last entry with the issue's reason and rule
  And the entries of each UNSTABLE and CONTEXT_NOT_PLAIN trace of AC4 and AC10, but the last, replay ok
```

## Quality and Operations Engineer

### J2 Fail the build on an exploration defect

When the machines of my application run in CI, I want the `verifyMachine` call I already have to
fail on a stuck order, so a defect blocks the change that adds it.

#### R11 Throw on an exploration defect in verifyMachine

Where the developer passes `explore` to `verifyMachine`, the app must run the graph check and the
exploration, return the analysis with the exploration when neither has an issue, and otherwise
throw `MachineVerificationError` whose `violations` are the graph violations, whose `exploration`
is the full result, and whose message lists the graph violations, then each issue with its trace
as one line per entry. The message must write each payload in the canonical form of R3, or
`[not plain data]`, and run no code of the developer's to format it.
If the default configuration limit (K2) left out a configuration and the developer did not set
`maxConfigurations`, then the app must throw and name the limit, even when the developer set
`maxDepth`, because a domain larger than expected is not a pass.
Where only a limit the developer set left configurations out and there is no issue, the app must
return the result with `coverage: "bounded"`.
If the machine was not made by `defineMachine`, then `verifyMachine` must throw
`InvalidMachineDefinitionError` before it explores, as `exploreMachine` does (R8).
`verifyMachine` must read `explore` as an own data property and refuse a getter with a
`TypeError`. A configuration past `maxDepth` is left out by the depth limit and does not count
against the default limit, so a search that both limits stop at once returns a bounded result.
An event name or a state name that holds a control character prints as a JSON string, so one
entry is one line.
`analyzeMachine` must keep its options type, with no `explore` option.

**Scope:** each outcome: graph violations alone, issues alone, both, neither; a bound by the
default limit, by `maxConfigurations` the developer set, by `maxDepth` alone, by both; a payload
that is plain data, one that is not, one with a `toJSON` method; an event name with a line break;
an `explore` getter. Out: a proxy payload, whose traps run when the message formats it (D3)

```gherkin
@AC14 @unit @tooling
Scenario Outline: verifyMachine with explore passes a clean machine and fails a stuck one
  Given the machine <machine>
  When the developer calls verifyMachine with explore <domain>
  Then the call <result>

  Examples:
    | machine | domain                                   | result                                                                                                                   |
    | payment | the default domain                       | returns violations [] and exploration coverage "complete" with no issue                                                  |
    | guarded | the default domain                       | throws MachineVerificationError whose message has "DEADLOCK" and the lines "1. DECLINE", "2. DECLINE", "3. AUTHORIZE {\"amount\":1}" |
    | meter   | from { count: 0 }, no limit              | throws MachineVerificationError whose message names maxConfigurations 10000                                              |
    | meter   | from { count: 0 }, maxConfigurations 100 | returns exploration coverage "bounded" with no issue                                                                     |
    | meter   | from { count: 0 }, maxDepth 50000        | throws MachineVerificationError whose message names maxConfigurations 10000                                              |
    | meter   | from { count: 0 }, maxDepth 20           | returns exploration coverage "bounded" with no issue                                                                     |
    | guarded with a graph violation: an unused event REFUND | the default domain | throws MachineVerificationError whose violations hold UNUSED_EVENT and whose message lists it before "DEADLOCK" |
    | a SET machine whose payload sample has a toJSON method that throws | the sample | throws MachineVerificationError whose message has the line "CONTEXT_NOT_PLAIN at ctx.value.toJSON" and the line "1. SET [not plain data]", and the toJSON method ran 0 times |
    | lock with the event "OPEN\nCLOSE" whose guard throws | from LOCKED with {} | throws MachineVerificationError whose trace line is 1. "OPEN\nCLOSE" on one line |
    | payment | an options object whose explore is a getter | throws a TypeError that names explore, and the getter ran 0 times                                     |
    | guarded with REFUND and no DEADLOCK: payment with an unused event REFUND | the default domain | throws MachineVerificationError whose violations hold UNUSED_EVENT and whose exploration has no issue |
    | meter   | from { count: 0 }, maxDepth 4000 (8001 configurations, inside the default limit) | returns exploration coverage "bounded" with no issue                    |
    | tick: RUNNING with TICK (count + 1) to RUNNING and STOP to the terminal STOPPED whose guard is false, so one configuration per depth and no graph violation | from { count: 0 }, maxDepth 9999 (10000 configurations, the default limit, and the next one past maxDepth) | returns exploration coverage "bounded" with no issue, because the depth limit is read before the default limit |

@AC15 @integration @tooling
Scenario: The built package explores the guarded copy
  Given a build of this tree
  When a test imports exploreMachine and verifyMachine from dist/testing/index.mjs and dist/testing/index.cjs
  Then each exploreMachine of the guarded copy has 2 DEADLOCK issues
  And each verifyMachine with explore throws an error that is instanceof the MachineVerificationError of that build
```

## Always

#### R12 Add no byte to the core

The app must keep the gzip size of the core closure at its baseline size (K5) and below K1, keep
zero runtime dependencies, and keep the explorer out of the `brainfsm` and `brainfsm/flow`
closures. The explorer file must import nothing from Node.

**Scope:** the core closure, the flow closure, the four dependency lists of `package.json`, and
each static import, type import, re-export, dynamic import, `require` call and import-equals
declaration of `src/testing/explore.ts`. Out: none

```gherkin
@AC16 @unit @core
Scenario: The core closure keeps its size
  Given a build of this tree
  When the maintainer measures the dist/index.mjs closure
  Then it is 4318 bytes gzipped (K5), at or below 4352 (K1)
  And package.json has no runtime dependency
  And the module list of the dist/index.mjs and dist/flow/index.mjs closures, as the build walks every static import and re-export, holds no file under dist/testing
  And the import list of src/testing/explore.ts, as TypeScript parses it, holds no node: module and no Node builtin name
  And src/testing/explore.ts has no require call, no import-equals declaration, no dynamic import and no import type node
```

#### R13 Exploration is silent, reads no clock, and returns frozen data

`exploreMachine` must never log, never call `correlate`, and never read `Date.now`,
`performance.now` or `new Date()`; only the developer's guards, updates, invariants and
`abstract` run, and the traps of a proxy the developer passes, which are the developer's code.
When an invariant or `abstract` returns a native promise, the app must mark it handled, so a
rejection does not end the process, and report the `INVARIANT` or the `CONTEXT_NOT_PLAIN`.

The result, its issue list, each issue, each trace, each trace's entries and each start point
must be frozen. The app must not freeze or copy the developer's contexts and payloads.

**Scope:** each `console` method, `correlate`, `Date.now`, `performance.now` and `new Date()`, and
each value the result holds. Out: the developer's guards, updates, invariants, `abstract` and
proxy traps, which may log or read a clock as the developer's code (D3)

```gherkin
@AC17 @unit @tooling
Scenario: Exploration is silent, clock-free and frozen
  Given the machine guarded with a correlate spy, and Date.now, performance.now and Date throw when called
  And every console method is a spy
  When the developer calls exploreMachine with the default domain
  Then the correlate spy and the console spies ran 0 times and no clock was read
  And the result, the issues, each issue, each trace, each trace's start and entries, and each entry are frozen
  And each entry has no prototype
  And each trace start holds the caller's own ctx object, and each entry's payload is the caller's own sample object
  And the caller's start ctx and payload samples are not frozen

@AC24 @unit @tooling
Scenario Outline: A rejected promise from an invariant or abstract does not end the process
  Given the machine payment and the default domain with <callback> that returns a promise that rejects
  When the developer calls exploreMachine and the test waits for the next macrotask
  Then the result holds <issue> and no unhandled rejection was seen

  Examples:
    | callback                      | issue                                  |
    | the invariant "async check"   | INVARIANT "async check" with a cause   |
    | abstract                      | CONTEXT_NOT_PLAIN at the path abstract |
```

#### R14 Every new API has a worked example that runs

Each new public call must have a worked example under `docs/examples/` that a test runs, and each
docs code block of it must equal its example region word for word.

**Scope:** the new public calls `exploreMachine` and `verifyMachine` with `explore`, and the
regions "explore payment", "explore guarded" and "verify with explore" of
`docs/examples/payment-explore.ts`, each with one block in `docs/testing.md`. Out: README code,
which names the option in one line and holds no block of these regions (D4)

```gherkin
@AC18 @unit @tooling
Scenario: The explore example in the docs equals its source and gives the stated result
  Given docs/examples/payment-explore.ts and docs/testing.md
  When the test compares each example region with its docs block and runs the file
  Then each of the 3 regions has one block that equals it
  And the example finds 2 DEADLOCK issues on the guarded copy and none on the payment machine
  And the verify region throws a MachineVerificationError that names DEADLOCK
```

#### R15 The library stays general purpose and says "explore", not "prove"

The files this plan creates and changes must hold no host-domain word (K3) outside the guard's
reasoned allow list, and the copy this plan adds must say "explore" and "check", never claim a
proof.

**Scope:** for K3, each file this plan creates or changes, through the word guard, which reads
whole words in any case with any white space inside "check run"; the package name in the new
changelog entry and example file is the guard's existing package-name allow list. For the proof
claim, the whole text of each file this plan creates and of `README.md`, `docs/testing.md`,
`docs/api.md`, `docs/architecture.md`, `src/testing/analyze.ts`, `src/testing/index.ts`,
`src/testing/scanner-rules.ts`, `src/core/errors.ts`, `tests/unit/package-surface.test.ts` and
`tests/unit/docs-examples.test.ts`, none of which holds such a word today, matched in any case, across line
breaks, as the whole words "prove", "proves", "proven", "proof" and the phrase "formally
verified". Out: `CLAUDE.md` and `.braingrid/surfaces.md`, which are index files the word guard
does not read today, `tests/unit/general-purpose-words.test.ts`, which defines the words, and `package.json` and
`pnpm-lock.yaml`, package metadata the word guard does not read, whose only change is the
fast-check devDependency (D4)

```gherkin
@AC19 @unit @tooling
Scenario: The word guard covers the new files and the new copy never claims a proof
  Given the files this plan creates and changes
  When the word guard and the copy test run
  Then the word guard lists each new test file and reports no host-domain word
  And no file of the proof-claim scope holds "prove", "proves", "proven", "proof" or "formally verified"
```

#### R16 Ship step 1 only

The app must add no other verification surface in this change: no `compareMachines`, no
highlight option on the Mermaid export, no runtime dependency (fast-check is a devDependency
only, R17), no schedule enumeration of the runner, and no typed guard expressions (D1, D5).

```gherkin
@AC23 @unit @tooling
Scenario: The entrypoints gain exploreMachine and nothing else
  Given a build of this tree
  When the maintainer lists the runtime exports of each entrypoint and the option fields of each options type
  Then the testing entrypoint exports the 0.3.0 names plus exploreMachine, and every other entrypoint exports its 0.3.0 names
  And MermaidOptions has only "direction", package.json lists fast-check under devDependencies only, and package.json has no dependencies
```

## Maintainer

### J3 Check the core and the explorer against a reference on generated machines

When I change the compiler, the dispatch table or the explorer, I want the check run to generate
many small machines and event sequences and compare the library with a plain reference, so a
difference that no hand-written test names fails with a small counterexample I can reproduce.

#### R17 The core agrees with a reference scan of the branch lists

The check run must generate, with `fast-check` as a devDependency only, small machine definitions
as data and event sequences over them, build each machine with `defineMachine`, and compare each
`machine.transition` step with an independent reference. The reference reads the branch lists of
the definition in order (the own cells, then the `shared` blocks in the order the core reads
them) and never reads the compiled table. Each step compares: the outcome (`ok` with the winning
rule, or the failure reason with its rule and refused list), the next state, the next context and
the effect order. `replay` over each sequence must equal the steps one by one. A failure must
print the seed and the shrunk counterexample. The run count is fixed in the test file, so the
check run time stays small (K6).

**Scope:** each outcome the core gives on a declared state and event: a success, `NO_TRANSITION`,
`GUARD_BLOCKED` (all guards false), `GUARD_FAULT` (a guard that throws before an unguarded
fallback), `UPDATE_FAULT` and `MISSING_PAYLOAD`, on an own cell and on a shared cell. Guards and
updates come from a closed table of pure functions of the context and payload, plus one guard and
one update that throw. Out: the runner and the Mermaid export (D5)

```gherkin
@AC28 @unit @core
Scenario Outline: The core and the reference scan agree on each generated step
  Given the generated machines and event sequences of R17 at the fixed run count
  When the maintainer runs the differential test
  Then each step of the core equals the step of the reference
  And at least one generated step gives <outcome>

  Examples:
    | outcome                                    |
    | a success on an own cell                   |
    | a success on a shared cell                 |
    | NO_TRANSITION                              |
    | GUARD_BLOCKED with every guard false       |
    | GUARD_FAULT before an unguarded fallback   |
    | UPDATE_FAULT                               |
    | MISSING_PAYLOAD                            |
    | a success with two effects in order        |
    | GUARD_BLOCKED on a shared cell             |
    | GUARD_FAULT on a shared cell               |
    | UPDATE_FAULT on a shared cell              |
    | MISSING_PAYLOAD on a shared cell           |
```

```gherkin
@AC29 @unit @core
Scenario: replay over a generated sequence equals the steps one by one
  Given the generated machines and event sequences of R17
  When the maintainer runs replay over each sequence
  Then the steps of replay equal the event, the state left, the state reached and the rule of each ok step
  And replay ends ok with the state and context of the last step when every step is ok
  And replay stops at the first step that fails, with its index, reason and rule, and the state and context before it
```

```gherkin
@AC30 @unit @core
Scenario: A difference fails with the seed and the shrunk counterexample
  Given a reference that is wrong on purpose: it skips every guard
  When the maintainer runs the differential property against it with the fixed seed 30
  Then the property fails, and its report holds the seed and the counterexample
  And the counterexample has 2 states and 1 or 2 steps
```

#### R18 The explorer agrees with a brute-force search on generated machines

On the generated machines of R17 with small sample lists, the check run must call
`exploreMachine` and check that each trace of each issue replays as R10 says, and that each
configuration a brute-force search of every event sequence up to a fixed length finds stuck (not
terminal, every input refused, no fault) is a `DEADLOCK` of the exploration when its coverage is
complete. The brute-force search uses `machine.transition` only, never the explorer. It tries
the inputs of the domain (each event with no payload, and each payload event with each of its
samples) and follows successes only.

**Scope:** each issue kind with a trace (`DEADLOCK`, `CANNOT_FINISH`, `INVARIANT`, `FAULT`,
`UNSTABLE`, `CONTEXT_NOT_PLAIN`) that the generated machines give; the brute-force bound is the
sequence length of K6. Out: none

```gherkin
@AC31 @unit @tooling
Scenario: Each trace of each issue on a generated machine replays
  Given the generated machines of R17 and their sample lists at the fixed run count
  When the maintainer calls exploreMachine on each
  Then each trace of each issue replays to its issue as R10 says
```

```gherkin
@AC32 @unit @tooling
Scenario: Each deadlock the brute-force search finds is reported
  Given the generated machines of R17 and their sample lists at the fixed run count
  When the maintainer runs the brute-force search of every sequence up to the K6 length
  Then each exploration is complete and exact
  And each stuck configuration it finds is a DEADLOCK of the exploration with the same state and context
  And on at least one generated machine the brute-force search itself finds a stuck configuration
```

## Docs and changelog

**Changelog** (feature)

> **Explore a machine over sample inputs, and get each stuck order with an event sequence you can
> replay.** `exploreMachine` in `@braingrid/brainfsm/testing` runs your real guards and updates
> from start contexts you choose, with each event and each payload sample you list. It names each
> deadlock, each state where an order cannot finish, each guard or update fault, each invariant
> that breaks, each rule that never fired and each state never reached. Each stuck order and each
> fault comes with the shortest event sequence that `replay` reproduces. Pass the same domain as `explore` to `verifyMachine` to fail
> the build on any of them.
>
> - **The result holds for your samples only.** A clean result covers the start points and
>   payloads you supplied. Rule coverage shows when the samples never reach a branch.
> - **A limit keeps what it found.** A search that leaves a configuration out at
>   `maxConfigurations` (default `10,000`) or `maxDepth` returns `coverage: "bounded"` with every
>   defect it found.
> - **Bundle:** no byte added to the core closure.

**Docs**

- `docs/testing.md`: the page opens as the toolkit to battle-test your own machine (D6). New
  section "Explore a machine over sample inputs (`exploreMachine`)": the
  domain, the issue kinds, the trace and `replay`, the limits, `abstract` and `exact`, `allow`,
  the `explore` option of `verifyMachine`, and the honest limit in one sentence.
- `docs/api.md`: the exports table gains `exploreMachine` and its types under
  `@braingrid/brainfsm/testing`.
- `docs/architecture.md`: "Static Graph Verification" gains one paragraph on exploration: what the
  graph check cannot see and how the explorer keys and bounds its search. A new section "How
  brainfsm tests itself" (D6) tells a contributor what the fast-check differential tests compare,
  the run count, and how to rerun a failure from its seed.
- `README.md`: "Verify the machine in CI" gains the `explore` option, and the API summary gains
  `exploreMachine`.

## Constraints

- **K1 Core ceiling:** each gzip measurement of the core `<= 4,352` B. Source: CLAUDE.md, RB2.
- **K2 Default limit:** `maxConfigurations` defaults to `10,000`. Source: DIRECTION.md, the first
  step API sketch.
- **K3 Host-domain words:** kit, factory, stage, review, round, finding, shard, check run,
  approval, consent, merge, release, sandbox, task, braingrid. Source: CLAUDE.md, the
  general-purpose guard.
- **K4 Plain data:** a string, a finite number, a boolean, `null`, a dense array of plain data with
  the prototype `Array.prototype`, enumerable data indices and no own key but its indices and
  `length`, or an object with
  the prototype `Object.prototype` or `null` whose own keys are strings with enumerable data
  properties of plain data, with no cycle. A value two fields share is plain. Source: the `PlainData` type of
  `src/core/types.ts`, and DIRECTION.md rule 1.
- **K5 Core baseline:** the core closure is `4,318` B gzipped. Source: `pnpm build` on `31a39eb`.
- **K6 Generated test budget:** each property of R17 and R18 runs `200` times, a generated
  machine has at most `4` states, `3` events and `3` branches per cell, a sequence has at most
  `6` entries, the brute-force search reads sequences up to `5` entries, each payload event has
  the `2` samples `{ k: 1 }` and `{ k: 2 }` in R18, and every update keeps the context `n` in
  `0..2`, so a generated machine has at most `12` configurations and every search is complete. Source: the
  coordinator's brief: keep the run count so the full check run stays fast.

## Assumptions

- `analyzeMachine` reads edges and never calls a guard, so it reports no violation on the guarded
  copy. Checked: `src/testing/analyze.ts` and the research test on `595e582`.
- The internal bundle gives each edge's rule id and `hasPayload` for each event, so the explorer
  can list rules and inputs without a core change. Checked: `MachineInternal` in
  `src/core/types.ts` and `unwrapDefinedMachine` in `src/core/verify-internal.ts`.
- `replay` takes `{ state, ctx }` and a list of `{ event, payload? }`, so a trace of that shape
  replays as is. Checked: `src/flow/replay.ts`.
- A `declare` field on a class emits no JavaScript, so a typed `exploration` field on
  `MachineVerificationError` adds no core byte. Checked: the existing `declare readonly
  violations` in `src/core/errors.ts`; AC16 measures it.
- `docs/comparison.md` needs no change in this plan, because it makes no claim on exploration
  and DIRECTION.md asks that `xstate/graph` run before any comparison is added. Checked: `grep -n
  "explor" docs/comparison.md` returns no line, and DIRECTION.md, Open risks.

## Decisions

- **D1** (made): build step 1 of the verification direction only: `exploreMachine` and the
  `explore` option of `verifyMachine`, fixing the 4 weak points `challenge.test.ts` pins.
  `compareMachines`, the Mermaid highlight, schedule enumeration and typed guards are outside
  this goal; fast-check joined it by D5. Decided: Nico, through the coordinator's brief.
- **D2** (made): the plan stops go ahead with no wait. Decided: Nico, "Yes go once the plan is
  ready go ahead don't wait for me".
- **D3** (made): the limits of an exact result, stated in the docs and not checked: a guard, an
  update, an invariant or `abstract` that reads key order, object identity, the prototype, the
  internal slots (such as a `Date` whose prototype was changed), the
  property attributes or the extensibility of a value, or that changes a value it gets, is outside what `exact` means and what a replayed trace shows; a
  change to a value that is not plain data cannot be compared; a nested exploration on the same
  values, a proxy's traps and a promise with a hostile `constructor` getter are the developer's
  code, also when the error message formats a value; the cost bound leaves out context size
  (a context that shares objects can expand to a large canonical form), payload size, branch
  count, invariant count, the number of starts, the machine size, the `allow` list sizes and the
  length of the traces the result returns; a promise from another realm, or one whose
  `constructor` or species reads run code, is the developer's code; a variable whose static type
  hides `explore` from the overload is a cast by the caller; an `UNSTABLE` names the
  first rule of its probe, and a guard that the core runs without naming it in the result gets no
  second run. Decided: planner, on the plan
  review answers B1, B8, B9 and B11, recorded as DR2.
- **D4** (made): scope cuts that keep one defect as one issue: a refusal feeds `DEADLOCK` and is
  no issue of its own; a machine with no terminal state gets no `CANNOT_FINISH`; the cause of a
  fault is not compared for `UNSTABLE`; the README names the option and holds no example block;
  `CLAUDE.md` and `.braingrid/surfaces.md` stay outside the word guard, as today. Decided:
  planner, recorded as DR3.
- **D5** (made): the fast-check idea joins this goal as development-only tests: differential
  tests of the core against a reference scan of the branch lists, and generated tests of
  `exploreMachine` against `replay` and a brute-force search. fast-check is a devDependency
  only; the published package and its dependencies do not change. The runner schedule
  enumeration, `compareMachines`, the Mermaid highlight and typed guards stay out. Decided:
  Nico, "Maybe include the fast check idea?", through the coordinator, recorded as DR7.
- **D6** (made): the docs and the pull request frame two toolkits: tools for a developer to
  battle-test a machine of their own (`exploreMachine`, `verifyMachine` with `explore`) in the
  user docs, and how brainfsm tests itself (the fast-check differential tests) in the
  contributor docs. Decided: Nico, "tools to find bugs in fsm and tools for the state machine
  consumer and developer to battle test a specific state machine", recorded as DR8.

## Technical design

### Approach

1. **One new file, `src/testing/explore.ts`.** It checks the machine with `unwrapDefinedMachine`
   (an `InvalidMachineDefinitionError`, as `analyzeMachine`), reads every option and every nested
   item through own data descriptors and `Reflect.ownKeys`, keeps event names in a `Map`, and
   throws on a bad domain before the first probe (R8). It builds the input list from
   `machine.events` and `internal.hasPayload`: one frozen `{ event }` per event with no payload,
   one frozen `{ event, payload }` per sample.
2. **Search.** Breadth first from the starts in the developer's order. Each configuration is one
   slot in parallel arrays: state, context, parent slot, input index, depth, start index, and a
   list of predecessor slots. The visit key is `JSON.stringify(state)` plus a canonical encoding
   of the context (sorted keys, `-0` kept, the path of the first value that is not plain data),
   or of the `abstract` value. A probe is one direct `machine.transition` call. A success adds
   its rule to the fired set and the parent slot to the child's predecessor list.
3. **Leaving a configuration out.** A new configuration at `maxConfigurations`, past `maxDepth`,
   or with a context that is not plain data is not added, and the search records which of these
   left one out. The probes of the queued slots still run, so deadlocks, faults and invariants
   found there stay (R4). Coverage is complete only when nothing was left out.
4. **After the queue.** When coverage is complete and exact and the machine declares terminals,
   a reverse walk from the terminal slots and the allowed deadlocks marks the slots that can
   finish; the first slot per state that cannot, and that is not a deadlock and had no fault, is
   one `CANNOT_FINISH`. Then, with or without terminals, `RULE_NEVER_FIRED` for the rules of
   reached states that neither fired nor faulted, in edge order, then `STATE_NEVER_REACHED` in
   state order.
5. **Traces.** A trace walks the parent links of one slot to its start and reverses the inputs,
   only when an issue is reported (R6).
6. **Stability (R7).** A probe reaches the rules of its success, its fault or its `refused` list.
   The checked set holds a success mark, a refusal mark, a guard fault mark and an update fault
   mark per rule. When a mark is not yet set,
   the probe runs a second time; the explorer compares the
   two outcome strings (reason, target, rule, refused list, next context encoding; never the
   cause) and the encodings of the context and payload before and after.
7. **`verifyMachine` (`src/testing/analyze.ts`).** An overload with `explore` calls
   `analyzeMachine`, then the internal `explore` of `explore.ts`, which returns the public result
   and, apart from it, whether the default configuration limit left a configuration out; it throws one `MachineVerificationError` built from
   the graph violations, with the own field `exploration` and a message that adds each issue and
   its numbered trace lines. Payloads print through the canonical encoder, never
   `JSON.stringify` of a developer value.
8. **Correlation scanner.** `exploreMachine` joins `SAFE_DIRECT_BRAINFSM_NAMESPACE_MEMBERS` in
   `src/testing/scanner-rules.ts`, so `testing.exploreMachine` through a namespace import passes
   the scanner as `testing.verifyMachine` does.
9. **Generated tests (R17, R18).** `tests/unit/generated-machines.ts` holds the fast-check
   arbitraries: a machine as data (states, events with a payload flag, own cells and `shared`
   blocks of branches with a guard key, an update key and effect tags from closed tables), its
   `defineMachine` form, and event sequences. The same file holds the reference: a linear scan
   of the data's branch lists that gives the step the definition means. `core-differential.test.ts`
   compares the core and `replay` with it; `explore-generated.test.ts` compares
   `exploreMachine` with `replay` and a brute-force search over `machine.transition`. Each
   `fc.assert` sets `numRuns` to the K6 count and prints the seed and the counterexample on a
   failure, as fast-check does. The generator draws every index as a small integer and wraps
   it to the counts, so each field shrinks alone; it drops a cell that an earlier own cell or
   shared block holds, as `defineMachine` refuses a duplicate cell.

Planner's call: the issue kinds and the result shape are the ones of DIRECTION.md, with the type
names `ExplorePoint`, `ExploreTrace`, `ExploreIssue`, `ExploreOptions`, `ExploreAllow`,
`Exploration`, `PayloadDomain` and `VerifyAndExploreOptions`, so the testing entrypoint has no
generic name such as `Trace` or `Point`.

Planner's call: `allow` gains `unreachedStates` beside the sketch's `unfiredRules` and
`deadlocks`, as `analyzeMachine` has `allowUnreachable`.

Planner's call: a bad option throws `TypeError` or `RangeError`, as `replay` and `deadlines` do,
because the machine is sound and the domain is not; a machine that `defineMachine` did not make
throws `InvalidMachineDefinitionError` on both forms, as `analyzeMachine` does.

Planner's call: `MachineVerificationError` keeps one class. `exploration` is a `declare` field
typed as a structural record in `src/core/errors.ts`, so it adds no core byte; the typed issues
come from the return of `exploreMachine`, or a cast to `Exploration<typeof machine>`.

Planner's call: `verifyMachine` reads the limit that stopped a search from the internal `explore`
of `src/testing/explore.ts`, which returns it apart from the public result, so `Exploration` keeps
the shape of DIRECTION.md (P30).

Planner's call: the probe count counts each input tried on a configuration one time; the second
and third runs of R7 are not probes.

Planner's call: the explorer keeps the developer's contexts and payloads as they are, with no copy
and no freeze, so a guard sees what the machine sees in production; a change to one is an
`UNSTABLE` (R7).

Planner's call: AC30 runs on the fixed seed 30, so its failure and its shrunk size are the same
on each run; the arbitrary draws each field as a small integer that shrinks alone, and a
guard needs one state with one cell to differ, so fast-check shrinks to 2 states and 1 step.

Planner's call: the coverage counts of AC28 and AC32 read a fixed-seed sample of the same
arbitraries (`fc.sample` with a constant seed), and the properties run on a new seed each time,
so the counts never fail by chance and each run still tries new cases (B23).

Planner's call: the docs frame two toolkits (D6): `docs/testing.md` is for a developer who
battle-tests a machine of their own with `exploreMachine` and `verifyMachine` with `explore`,
and `docs/architecture.md` gains "How brainfsm tests itself" for a contributor, on the
fast-check differential tests. The repository has no `CONTRIBUTING.md`, and the architecture
page is where a contributor reads how the core works.

Planner's call: a context that is not plain data makes the search bounded (R3), so a dropped
successor can never give a false `CANNOT_FINISH` (P5) and a domain whose starts are all refused
reports no absence (P14).

### Data and state

No stored data. The search state lives in local arrays and maps for one call and is dropped when
the call returns.

### Contracts

```ts
// @braingrid/brainfsm/testing
export interface ExplorePoint<M extends AnyMachine> {
  readonly state: MachineState<M>;
  readonly ctx: MachineCtx<M>;
}
type PayloadEvent<M extends AnyMachine> = {
  [E in MachineEvent<M>]: [EventPayloadTag<MachineEventsMap<M>, E>] extends ["none"] ? never : E;
}[MachineEvent<M>];
/** One sample list per event declared with payload(). An event with no payload takes no key. */
export type PayloadDomain<M extends AnyMachine> = {
  readonly [E in PayloadEvent<M>]: readonly IntersectEventPayloads<MachineEventsMap<M>, E>[];
};
export interface ExploreAllow<M extends AnyMachine> {
  readonly unfiredRules?: readonly string[];
  readonly deadlocks?: readonly MachineState<M>[];
  readonly unreachedStates?: readonly MachineState<M>[];
}
export type ExploreOptions<M extends AnyMachine> = {
  readonly start: readonly { readonly state?: MachineState<M>; readonly ctx: MachineCtx<M> }[];
  readonly invariants?: Readonly<Record<string, (point: ExplorePoint<M>) => boolean>>;
  readonly maxConfigurations?: number;   // default 10,000 (K2), safe integer >= 1
  readonly maxDepth?: number;            // no default, safe integer >= 0
  readonly abstract?: (point: ExplorePoint<M>) => unknown;   // then exact: false
  readonly allow?: ExploreAllow<M>;
} & ([PayloadEvent<M>] extends [never]
  ? { readonly payloads?: Readonly<Record<string, never>> }
  : { readonly payloads: PayloadDomain<M> });

/** replay(machine, trace.start, trace.entries) reproduces the issue. */
export interface ExploreTrace<M extends AnyMachine> {
  readonly start: ExplorePoint<M>;
  readonly entries: readonly ReplayEntry<M>[];
}
export type ExploreIssue<M extends AnyMachine> =
  | { readonly kind: "DEADLOCK"; readonly state: MachineState<M>; readonly ctx: MachineCtx<M>; readonly refused: readonly string[]; readonly trace: ExploreTrace<M> }
  | { readonly kind: "CANNOT_FINISH"; readonly state: MachineState<M>; readonly ctx: MachineCtx<M>; readonly trace: ExploreTrace<M> }
  | { readonly kind: "INVARIANT"; readonly name: string; readonly state: MachineState<M>; readonly ctx: MachineCtx<M>; readonly cause?: unknown; readonly trace: ExploreTrace<M> }
  | { readonly kind: "FAULT"; readonly reason: "GUARD_FAULT" | "UPDATE_FAULT"; readonly rule: string; readonly cause: unknown; readonly trace: ExploreTrace<M> }
  | { readonly kind: "UNSTABLE"; readonly rule: string; readonly trace: ExploreTrace<M> }
  | { readonly kind: "CONTEXT_NOT_PLAIN"; readonly path: string; readonly trace: ExploreTrace<M> }
  | { readonly kind: "RULE_NEVER_FIRED"; readonly rule: string }
  | { readonly kind: "STATE_NEVER_REACHED"; readonly state: MachineState<M> };
export interface Exploration<M extends AnyMachine> {
  readonly coverage: "complete" | "bounded";
  readonly exact: boolean;
  readonly configurations: number;
  readonly probes: number;
  readonly depth: number;
  readonly issues: readonly ExploreIssue<M>[];
}
export function exploreMachine<M extends AnyMachine>(
  machine: M,
  options: ExploreOptions<NoInfer<M>>,
): Exploration<M>;

// verifyMachine gains one option and one overload; VerifyMachineOptions and analyzeMachine keep 0.3.0
export interface VerifyAndExploreOptions<M extends AnyMachine>
  extends VerifyMachineOptions<MachineState<M>> {
  readonly explore: ExploreOptions<M>;
}
export function verifyMachine<M extends AnyMachine>(
  machine: M,
  options: VerifyAndExploreOptions<NoInfer<M>>,
): MachineAnalysis<MachineState<M>, MachineEvent<M>> & { readonly exploration: Exploration<M> };
export function verifyMachine<M extends AnyMachine>(
  machine: M,
  options?: VerifyMachineOptions<MachineState<M>>,
): MachineAnalysis<MachineState<M>, MachineEvent<M>>;

// brainfsm (types only, no emitted code)
class MachineVerificationError {
  /** The exploration of verifyMachine with explore. Read it as Exploration<typeof machine>. */
  declare readonly exploration?: {
    readonly coverage: "complete" | "bounded"; readonly exact: boolean; readonly configurations: number;
    readonly probes: number; readonly depth: number; readonly issues: readonly { readonly kind: string }[];
  } | undefined;
}
```

### Service boundaries

The explorer runs in the developer's test process. It calls the machine's public `transition`,
the developer's invariants and `abstract`, and nothing else: no runner, no adapter, no logger.

### Replace or coexist

Coexist. `analyzeMachine` and `verifyMachine` without `explore` keep every result. The research
prototype on `research/formal-verification` stays a research file and is not shipped.

### UI library

no UI surface.

### Events

none: no new log record and no product analytics event.

### Proof needs

none: no live write. The plan depends on no unmerged pull request.

### Rollout

none in the build. The build lands in `dev` through one pull request. The npm publish is a later
version pull request with Nico's approval.

### Files

modify: `src/testing/analyze.ts`, `src/testing/index.ts`, `src/testing/scanner-rules.ts`,
`src/core/errors.ts`,
`docs/testing.md`, `docs/api.md`, `docs/architecture.md`, `README.md`,
`tests/unit/package-surface.test.ts`, `tests/unit/general-purpose-words.test.ts`,
`tests/unit/docs-examples.test.ts`, `.braingrid/surfaces.md`, `CLAUDE.md`, `package.json`,
`pnpm-lock.yaml`

create: `src/testing/explore.ts`, `docs/examples/payment-explore.ts`,
`tests/unit/testing-explore.test.ts`, `tests/unit/testing-explore-types.test.ts`,
`tests/integration/testing-explore-dist.test.ts`,
`changelog/entries/2026-12-24-01-explore-a-machine.ts`, `tests/unit/generated-machines.ts`,
`tests/unit/core-differential.test.ts`, `tests/unit/explore-generated.test.ts`

## Record

- Agent: Claude Code. Session ID: 1860b381-04b0-463b-87c7-c914a8c93ed5.
- Build agent: Claude Code (claude-opus-5-5).
- Build session: 1860b381-04b0-463b-87c7-c914a8c93ed5.
- Baseline: `origin/dev @ 31a39ebd322cff0a6af49938aa3018887e2243d2 fetched 2026-12-24T16:28Z`.
- Inputs checked: empty and malformed domains → AC11 · huge and open domains → AC6, AC9 · a
  context that is not plain data → AC4 · equal data in another key order → AC5 · a lossy caller
  key → AC3 · a thin sample list → AC7 · stale stored rows as starts → AC12 · a guard that reads
  outside state or mutates → AC10 · a throwing guard → AC2 · concurrent writes: none (no write) ·
  another tenant: none (no stored data; start points are caller values).
- Plan review: P1 → R3 · P2 → Planner's call · P3 → R2 · P4 → R2 · P5 → Planner's call · P6 → R2 · P7 → AC22 · P8 → R3 · P9 → R3 · P10 → AC6 · P11 → AC20 · P12 → R4 · P13 → R7 · P14 → Planner's call · P15 → AC9 · P16 → D3 · P17 → D3 · P18 → R7 · P19 → D3 · P20 → R7 · P21 → R10 · P22 → D3 · P23 → AC11 · P24 → not a problem (Contracts now use IntersectEventPayloads over MachineEventsMap and define PayloadEvent) · P25 → R8 · P26 → R9 · P27 → R10 · P28 → R10 · P29 → R10 · P30 → Planner's call · P31 → R11 · P32 → not a problem (Contracts now keep VerifyMachineOptions and analyzeMachine unchanged and add VerifyAndExploreOptions; the error field is a typed record) · P33 → R8 · P35 → R13 · P36 → R14 · P37 → not a problem (the changelog now says each state where an order cannot finish, and gives a sequence for each stuck order and fault only) · P38 → D4 · P39 → R15 · P40 → R15 · P41 → R4 · P42 → R6 · P43 → R7 · P44 → R11 · P45 → R14 · B1 → R3 · B2 → R7 · B3 → R2 · B4 → R2 · B5 → R4 · B6 → R9 · B7 → R11 · B8 → R10 · B9 → R7 · B10 → R3 · B11 → D3 · P46 → R1 · P47 → AC6 · P48 → R2 · P49 → R2 · P50 → R5 · P51 → R5 · P52 → R6 · P53 → AC10 · P54 → D3 · P55 → R7 · P56 → R13 · P57 → R10 · P58 → not a problem (the AC14 row now expects CONTEXT_NOT_PLAIN at ctx.value.toJSON and the line 1. SET [not plain data]) · P59 → not a problem (Contracts now declare ExploreAllow) · P60 → D3 · B12 → R2 · B13 → R7 · B14 → AC6 · P61 → D3 · P62 → D3 · P63 → R13 · P64 → R4 · P66 → D3 · P67 → R11 · P68 → R10 · P69 → R11 · P70 → D3 · P71 → R11 · P72 → AC16 · P73 → R13 · P74 → R16 · B15 → D3 · B16 → R7 · B17 → R11 · B18 → R10 · P75 → R2 · P76 → D3 · P77 → R8 · P78 → R3 · P79 → AC25 · P65 → R6 · P80 → not a problem (the refused list now uses a set, so each configuration costs its probes and refused rules once) · P81 → R7 · P82 → AC10 · P83 → R8 · P84 → R8 · P85 → D3 · P86 → not a problem (R11 formats the exploration lines; the graph messages of analyzeMachine are the 0.3.0 text, which this plan does not change) · P87 → AC14 · P34 → not a problem (no file under src/core changes but the declare field of errors.ts, so no loader alias can appear, and AC16 measures the built closure) · P88 → D3 · P89 → D3 · P90 → R15 · P91 → R15 · P92 → Planner's call · P93 → AC28 · P94 → Planner's call · P95 → Planner's call · P96 → AC29 · P97 → K6 · P98 → AC32 · P99 → R18 · B19 → R8 · B20 → R3 · B21 → R7 · B22 → R8 · B23 → Planner's call · B24 → K6

## Tree

| ID | Title | Needs | Proves |
|---|---|---|---|
| FSM-36 | A developer can explore a machine, and verifyMachine fails the build on each defect | none | AC1 to AC14, AC16, AC17, AC20 to AC27, AC33 to AC35 |
| FSM-37 | The check run compares the core and the explorer with a reference on generated machines | FSM-36 | AC28 to AC32 |
| FSM-38 | The docs, a worked example and the changelog show how to explore a machine | FSM-36, FSM-37 | AC15, AC18, AC19 |

Coverage: AC1 to AC35 covered, each on the Proves line of one child.
