# A developer can battle-test a machine with fast-check in a few lines and get the shortest failing event sequence

**Type:** feature · **Size (predicted):** medium (T2: ≤12 files, lines unknown at plan time, 5 subsystems) · **Parent:** FSM-48

## Goal

A developer who tests a machine with fast-check passes the machine, the start row and one
fast-check arbitrary per payload event (or one arbitrary of whole events) to one call of
`@braingrid/brainfsm/testing`. The helper builds the event histories or the explorer domains, runs
`replay` or `exploreMachine` on each case, and on a failure returns the shortest event sequence
that `replay` reproduces. Today the developer writes this glue by hand (the recipe of
`docs/testing.md`), and a failure shows the whole shrunk history, with the events after the
failing one still in it. fast-check stays the developer's own package: brainfsm declares it as an
optional peer dependency, and the core does not change.

**Fails if:**

- a project that imports `@braingrid/brainfsm` or `@braingrid/brainfsm/testing` without
  fast-check installed fails to load or to type-check.
- a reported trace does not reach the point of its issue with `replay(machine, trace.start,
  trace.entries)` (for `UNSTABLE`, the probe that gave two results).
- the core closure (`dist/index.mjs`) grows by one byte.

**Prototype:** skipped. A library change with no screen: the contracts are in the Technical
design below, and no `new:` UI entry exists.

## Actors

| Actor | Test login | Jobs in this plan |
|---|---|---|
| Application Developer | none (the npm package in a test) | J1 Battle-test a machine with generated histories · J2 Battle-test a machine with generated explorer domains |

Starting state of every scenario: the machine `stock` of the worked example
`docs/examples/stock-generated.ts`. Its states are `OPEN` (initial) and `CLOSED` (terminal). Its
events are `RESTOCK` (payload `{ qty: number }`), `RESERVE` (payload `{ qty: number }`), `CANCEL`
and `CLOSE`. Its context is `{ onHand: number; reserved: number }`, with a capacity of 10.
`RESTOCK` adds `qty` to `onHand` when `onHand + qty <= 10`; `RESERVE` adds `qty` to `reserved`
when `reserved + qty <= onHand`; `CANCEL` sets `reserved` to 0; `CLOSE` goes to `CLOSED` when
`reserved` is 0. The invariant `reserved never exceeds onHand` holds on it. The faulty variant
`leakyStock` has a `RESERVE` guard that checks `qty <= onHand` instead. The payload arbitraries
draw `qty` from 1 to 5. A `Given` replaces the part it names.

## Surfaces

| Job | Core Engine | Persistence Runner | Graph Verifier and Mermaid |
|---|---|---|---|
| J1 Battle-test a machine with generated histories | `replay` called by the helper, no change in code · AC4 | no change | `replayGenerated` · AC1, AC2, AC3, AC4 |
| J2 Battle-test a machine with generated explorer domains | no change | no change | `exploreGenerated` · AC5, AC6 |

## Application Developer

### J1 Battle-test a machine with generated histories

When I test my own machine, I want to hand fast-check arbitraries for the payloads (or for whole
events) to one call that generates event histories and replays each one, so a broken invariant or
a faulting guard shows up as the shortest event sequence that replays to it.

#### R1 Generate and replay event histories

When the developer calls `replayGenerated(machine, options)` with fast-check, a start point (or an
arbitrary of start points), and either one arbitrary per payload event or one arbitrary of whole
entries, the helper must generate histories of 0 to `maxEvents` entries, replay them from the
start with `replay` (a start with no `state` starts at `machine.initial`), and check each invariant at the start and after each applied entry. Without
an `entry` arbitrary, the entries must be drawn over the machine's events, or the `events` the
developer lists; a machine with no events, or `events: []`, must give empty histories that still
check the invariants at the start. A history that the machine refuses part way (`NO_TRANSITION`,
`GUARD_BLOCKED`, `UNKNOWN_EVENT`, `MISSING_PAYLOAD`, `INVALID_ENTRY`) must end at the refused
entry and pass. A refusal `GUARD_FAULT` or `UPDATE_FAULT` must fail with an issue of kind
`FAULT`; an invariant that returns `false`, throws, or returns a value that is not a boolean must
fail with an issue of kind `INVARIANT`. When every case passes, the helper must resolve
`{ ok: true, runs, seed }`.

If an option is malformed (an unknown key, a missing or extra `payloads` key, an `events` entry
the machine does not declare or that repeats, a payload event in `events` with no arbitrary, an
`entry` given with `payloads` or `events`, an arbitrary option that is not a fast-check arbitrary
(no `generate`, `shrink`, `canShrinkWithoutContext` and `map` functions, such as a plain array), `maxEvents` outside 0 to 100,
`numRuns` below 1, a `seed` or a number that is not a safe integer, a fixed start state the
machine does not declare), then the helper must reject with a `TypeError` or `RangeError` that
names the option, before it runs a case. The helper must run exactly the cases it generates: a
global fast-check setting that adds cases (`examples`) must not add a history or a start. If a
generated start names a state the machine does not
declare, then the helper must reject with a `TypeError` that names `start.state`.

```gherkin
@AC1 @unit @tooling
Scenario Outline: Generated histories find the defect of each machine
  Given fast-check and the arbitraries of the worked example, seed 42, 200 runs
  When the developer calls replayGenerated on <machine>
  Then the report is <report>

  Examples:
    | machine                                                     | report                                                              |
    | stock                                                       | ok: true, runs 200, seed 42                                         |
    | leakyStock                                                  | ok: false, issue kind INVARIANT, name reserved never exceeds onHand |
    | stock with a RESERVE guard that throws                       | ok: false, issue kind FAULT, reason GUARD_FAULT                     |
    | stock with a CANCEL update that throws                       | ok: false, issue kind FAULT, reason UPDATE_FAULT                    |
    | stock with an invariant that returns "yes"                   | ok: false, issue kind INVARIANT, cause a TypeError, 0 entries       |
    | stock with an entry arbitrary of CANCEL only                  | ok: true, every replayed history holds CANCEL only                  |
    | a machine with no events, maxEvents 5                        | ok: true, every history is empty                                    |
    | stock with events [] and a start that breaks the invariant   | ok: false, issue kind INVARIANT, 0 entries                          |
    | stock with a start state that is not declared                | the call rejects with a TypeError that names start.state            |
    | stock with events ["RESERVE", "RESERVE"]                      | the call rejects with a TypeError that names events                 |
    | stock with payloads missing RESTOCK                           | the call rejects with a TypeError that names payloads.RESTOCK       |
    | stock with maxEvents -1, or 101                              | the call rejects with a RangeError that names maxEvents             |
    | stock with numRuns 0                                         | the call rejects with a RangeError that names numRuns               |
    | stock with payloads.RESTOCK a plain array of payloads        | the call rejects with a TypeError that names payloads.RESTOCK       |
    | stock with a start arbitrary that gives state "LOST"         | the call rejects with a TypeError that names start.state            |
    | stock with a start of { ctx } only                           | the histories start at OPEN, ok: true                               |
    | stock with events [] after fc.configureGlobal with examples   | every history is empty, and every start is the fixed one            |
```

**Scope:** the issue kinds `INVARIANT` and `FAULT` (`GUARD_FAULT`, `UPDATE_FAULT`); each refusal
reason of `replay` as the end of a history; a start point and an arbitrary of start points; the
payload arbitraries and an `entry` arbitrary; `maxEvents` 0, 1 and the default; each malformed
option listed above; a fixed and a generated start with no `state`. Out: deadlock and cannot-finish checks on a history (D6) · async guards and
invariants (D3).

#### R2 Report the shortest event sequence that replays

If a generated case fails, then the helper must keep the identity of the first failure through
shrinking: the kind and the invariant name for `INVARIANT`, the kind, the reason and the rule for
`FAULT`. It must report it with a trace `{ start, entries }` that is the shortest sequence, over
the start and the distinct entries of the shrunk case, whose replay reaches a failure of that
identity and no other failure before it. Every entry before the last must apply; for `INVARIANT`
the last entry reaches the broken point, and for `FAULT` it is the entry that faults. The report
must say `shortest: true` when the search for that sequence finished, and `shortest: false` with
the shrunk history cut after its failing entry when the search stopped at its limit of 10,000
configurations, met a context or a payload that is not plain data, met a value too large for the
canonical form, or ended without the known failure. Two entries are one entry, and two contexts
one configuration, when their canonical forms are equal, as in `exploreMachine` (D11). When
`shortest` is true the report must hold `inputs`, the distinct entries the search used. The report must hold the seed and a
message that names the issue and lists the entries, so the developer can run the same case
again.

```gherkin
@AC2 @unit @tooling
Scenario: The leaky stock fails on the three events that break it
  Given the machine leakyStock, a start at onHand 0 and reserved 0, seed 42, 200 runs
  When the developer calls replayGenerated
  Then the report trace has 3 entries: RESTOCK, RESERVE, RESERVE, and shortest is true
  And replay(leakyStock, trace.start, trace.entries) ends with ok true at a point where reserved exceeds onHand
  And a brute-force search of every sequence of 0 to 2 entries over report.inputs finds no failure of that identity
```

```gherkin
@AC3 @unit @tooling
Scenario Outline: Each failure gives the shortest trace that replays to it
  Given 100 generated machines of tests/unit/generated-machines.ts, with payload arbitraries over their sample lists and an invariant that fails on one state
  When the developer calls replayGenerated on <machine>
  Then <result>

  Examples:
    | machine                                                                                  | result                                                                                                                                   |
    | each machine whose report is ok: false                                                    | the trace replays to an issue of the reported identity; when shortest is true, a brute-force search over report.inputs finds no shorter sequence that fails with it and no earlier failure |
    | each machine where exploreMachine over the same samples finds no INVARIANT and no FAULT   | the report is ok: true                                                                                                                   |
    | each failure whose first identity differs from that of a smaller case                     | the report keeps the first identity                                                                                                      |
    | each failure whose trace passes another broken invariant in a longer history               | the reported trace reaches no other failure before its last entry                                                                         |
    | a CANCEL-only history whose CANCEL update throws                                          | a 1-entry FAULT trace, with no RESTOCK or RESERVE sample needed, shortest true                                                            |
    | a case with a context too large for the canonical form, or a payload with a cycle          | shortest false, and no RangeError reaches the caller                                                                                     |
    | a case whose search passes 10,000 configurations                                          | shortest false, and the trace is the cut shrunk history that replays to the issue                                                        |
```

**Scope:** traces of `INVARIANT` failures at the start (0 entries), after the first entry and
after the last; traces of `FAULT` failures; shrunk histories with entries after the failing one
(cut); a smaller case that fails with another identity (kept out of the shrink); a failure of
another identity on the way (the search stops there); a search at its limit and a context that is
not plain, a value too large for the canonical form, and a payload with a cycle (`shortest: false`). Out: the globally shortest trace over every possible history (D4).

#### R3 Keep fast-check the developer's package

The helper must take fast-check from the caller (`options.fc`) and must not load it. Where a
project imports `@braingrid/brainfsm`, `/flow`, `/runner`, `/mermaid` or `/testing` with no
fast-check installed (proven from a folder outside the repository where fast-check does not
resolve), the import and its type check must succeed. `package.json` must list
fast-check `^5.0.0` in `peerDependencies` with `peerDependenciesMeta` optional, and still no
runtime `dependencies`. If `options.fc` is missing, or lacks `assert`, `property`, `array`,
`oneof`, `constant` or `record` as functions, then the helper must reject with a `TypeError` that
says to pass fast-check as `fc`.

```gherkin
@AC4 @unit @core @tooling
Scenario Outline: brainfsm loads and type-checks with and without fast-check
  Given the built package copied to a folder under the system temporary folder, outside the repository, with no node_modules
  And require.resolve("fast-check") from that folder fails
  When <check>
  Then <result>

  Examples:
    | check                                                                                  | result                                                                |
    | node imports and requires each entry point of the copy                                 | every import succeeds                                                 |
    | tsc type-checks a file that imports each entry of the copy, skipLibCheck false         | 0 errors                                                              |
    | each .mjs, .cjs, .d.mts and .d.cts file of dist is read for the module name in quotes  | no file holds "fast-check", 'fast-check' or `fast-check` in backticks  |
    | package.json is read                                                                   | fast-check ^5.0.0 is an optional peer, and dependencies is empty      |
    | replayGenerated and exploreGenerated are called with no fc, or an fc with no record    | each call rejects with a TypeError that says to pass fast-check as fc |
    | the core build runs                                                                    | the core closure is 4,341 B gzipped, as on the baseline               |
```

**Scope:** each package entry point in dist, ESM and CommonJS, with its declaration files; a
module name in double quotes, single quotes or backticks in any import, require, re-export,
dynamic import or type reference; the six
fast-check functions the helper calls. Out: fast-check 3 and 4 (D2) · a module name built at run time from parts (D9).

### J2 Battle-test a machine with generated explorer domains

When I explore my machine, I want fast-check to generate the payload samples and the start rows of
each search, so a defect that my listed samples miss shows up with a small domain and the
breadth-first shortest trace.

#### R4 Generate and explore domains

When the developer calls `exploreGenerated(machine, options)` with fast-check, the start rows (or
an arbitrary of a list of them), one arbitrary per payload event and the explorer options
`invariants`, `allow`, `settled`, `maxConfigurations` and `maxDepth`, the helper must generate for
each payload event a list of 1 to `samples` payloads, run `exploreMachine` on each generated
domain, and fail a case when its exploration has a defect: `DEADLOCK`, `CANNOT_FINISH`,
`INVARIANT`, `FAULT`, `UNSTABLE` or `CONTEXT_NOT_PLAIN`. It must keep the identity of the first
defect through shrinking: the kind and the state for `DEADLOCK` and `CANNOT_FINISH`, the kind
and the rule for `UNSTABLE`, the kind alone for `CONTEXT_NOT_PLAIN`, and the identity of R2 for
`INVARIANT` and `FAULT`. The report of a failure must hold the shrunk domain (`start` and
`payloads`), that defect with its trace, and the seed. The entries of the trace before the last
must apply; for `UNSTABLE` the last entry is the probe that gave two results, so a replay of it
may give either. If a key is unknown, an arbitrary option is not a fast-check arbitrary, `samples`
is not a safe integer from 1 to 100, `numRuns` is not a safe integer of 1 or more, or `seed` is not
a safe integer, then the helper must
reject before it runs a case with a `TypeError` or `RangeError` that names the option; for
`maxConfigurations` and `maxDepth` out of range, with the error `exploreMachine` throws. If `exploreMachine` throws for a generated
case (a malformed `allow` or `settled` list, or a generated start list that is empty), then the
helper must reject with that same error object, not a wrapper.

```gherkin
@AC5 @unit @tooling
Scenario Outline: Generated domains find the defect of each machine
  Given fast-check and the arbitraries of the worked example, seed 42, 30 runs, samples 3
  When the developer calls exploreGenerated on <machine>
  Then the report is <report>

  Examples:
    | machine                                       | report                                                                                  |
    | stock                                         | ok: true, runs 30, seed 42                                                              |
    | leakyStock                                    | ok: false, issue kind INVARIANT, a domain of one RESTOCK sample and one RESERVE sample  |
    | stock with CANCEL removed                     | ok: false, issue kind DEADLOCK or CANNOT_FINISH                                         |
    | stock with an option maxDepht                 | the call rejects with a TypeError that names maxDepht, before any case runs             |
    | stock with maxConfigurations 0                | the call rejects with the RangeError of exploreMachine, before any case runs            |
    | stock with samples 0, samples 1.5, or numRuns 0 | the call rejects with a RangeError that names samples or numRuns, before any case runs |
    | stock with a start arbitrary fc.constant([])  | the call rejects with the same TypeError exploreMachine throws for an empty start list  |
    | stock with an alternating RESERVE guard       | ok: false, issue kind UNSTABLE, rule of RESERVE                                         |
```

**Scope:** each defect kind of `exploreMachine`; a start list and an arbitrary of start lists;
`samples` 1 and the default 3; an unknown key and each number out of range; an error thrown
inside a case; the identity of each defect kind. Out: a failure on `coverage: "bounded"` (D5) · `RULE_NEVER_FIRED` and
`STATE_NEVER_REACHED` as failures (D7) · the `abstract` option (D8) · a paraphrase of the three phrases (D10).

```gherkin
@AC6 @unit @tooling
Scenario Outline: The trace of a generated domain replays to its issue
  Given the failure report of exploreGenerated on <machine>
  When the developer replays report.issue.trace
  Then <result>

  Examples:
    | machine                   | result                                                   |
    | leakyStock                | replay ends ok at a point where reserved exceeds onHand  |
    | stock with CANCEL removed | replay ends ok at the state and ctx of the reported issue |
```

## Always

#### R5 Document the helper and keep the package rules

`docs/testing.md` must hold a section on `replayGenerated` and `exploreGenerated` whose code blocks
equal the regions of the worked example `docs/examples/stock-generated.ts`, which the test suite
runs; the fast-check recipe section, the header of `docs/examples/payment-generated.ts`, the
contributor note of `docs/architecture.md` and the unreleased changelog entry that says brainfsm
adds no API for fast-check must say that the helper does this work and that the package calls
fast-check only through the `fc` the developer passes. `README.md` must hold one row for the helper, and `docs/api.md` its signatures.
The general-purpose words test must pass, with each test and example file this plan creates in its
guarded list.

```gherkin
@AC7 @unit @tooling
Scenario Outline: The docs show what the example does
  Given docs/testing.md, docs/api.md, README.md and docs/examples/stock-generated.ts
  When the test suite runs <part>
  Then <result>

  Examples:
    | part                                 | result                                                             |
    | each docs block of the new section   | it equals its region, and the docs link the example                |
    | the example                          | each printed result equals the value the docs print                |
    | README.md and docs/api.md            | each names replayGenerated and exploreGenerated                    |
    | docs, examples and changelog entries | no file holds "adds no API", "does not depend on fast-check" or "the published package does not use" |
    | the general-purpose words test       | passes, and the new test and example files are in its guarded list |
```

**Scope:** the new docs section, its worked example, the README row, the api entry, the
changelog entries, the recipe section, its example header and the contributor note; the three
phrases of AC7 in `docs/`, `docs/examples/` and `changelog/entries/`. Out: `package.json` and `pnpm-lock.yaml`, which the words guard does not read (R3).

## Docs and changelog

**Changelog** (feature), the text a reader sees:

> **Battle-test a machine with fast-check in a few lines.** `replayGenerated` and
> `exploreGenerated` in `@braingrid/brainfsm/testing` take your fast-check arbitraries for the
> payloads, generate event histories or explorer domains, and run `replay` or `exploreMachine` on
> each case. On a failure you get the shortest event sequence that leads to it: `replayGenerated`
> marks it `shortest: true`, or gives the shrunk one when the search hits its limit. Pass fast-check
> as `fc`: it is an optional peer dependency, and brainfsm still has no runtime dependency.

**Docs**

- `docs/testing.md`: a new section "Battle-test with generated inputs" with the helper and its
  worked example; the recipe section "Generate the inputs with fast-check" says the helper does
  this work and keeps the manual recipe for a property of your own.
- `docs/api.md`: the `replayGenerated` and `exploreGenerated` signatures and the report type.
- `README.md`: one row for the helper in the testing table.

## Constraints

- **K1 Core ceiling:** gzipped `dist/index.mjs` closure at most 4,352 bytes, and this plan adds
  0 bytes to it (4,341 B at the baseline). Source: RB2, build output.
- **K2 No runtime dependency:** `dependencies` stays empty. Source: RB2.

## Assumptions

- fast-check 5 has `assert` (returns a promise), `property`, `array`, `oneof`, `constant` and
  `record`, and has no `check`. Checked: `node_modules/fast-check/lib/fast-check.d.ts` 5.0.1 and a
  probe script.
- During shrinking fast-check calls the predicate with each smaller candidate, so the last failing
  call holds the shrunk counterexample. Checked: probe script, `[0,0,0]` after 5 shrinks.
- A real `fc.Arbitrary<T>` is assignable to `ArbitraryLike<T>`, and one of another payload type is
  not. Checked: a tsc probe with `@ts-expect-error` on a wrong and a missing key.
- The machine bundle gives the event list and `hasPayload(event)` at runtime, and the explorer
  builds one flat input list. Checked: `src/core/verify-internal.ts`, `src/testing/explore.ts:611`
  and `:696`.

## Decisions

- **D1** (made): add the helper to `@braingrid/brainfsm/testing`, with fast-check an optional peer
  dependency and no change to the core. Decided: Nico, "Let's add both" (2026-12-24, through the
  coordinator). This replaces FSM-39 R8's "no API, no peer dependency" line and the tests that pin
  it (FSM-39 AC11.4, FSM-35 AC23).
- **D2** (made): the peer range is `^5.0.0`, the version the tests run. Planner's call (fast-check 4
  `assert` returns `void` for a sync property; an untested range is not declared).
- **D3** (made): guards, updates and invariants stay synchronous, as in the core. Planner's call
  (the core has no async guard, so the helper needs no `fc.asyncProperty`).
- **D4** (made): "shortest" means shortest over the start and the distinct entries of the shrunk
  case, found by a breadth-first search; not over every possible history. Planner's call (a global
  minimum needs every payload value, which is the job of `exploreMachine` over listed samples).
- **D5** (made): `exploreGenerated` does not fail a case on `coverage: "bounded"`. Planner's call
  (a bounded search with no defect is still evidence; the developer raises `maxConfigurations` or
  reads `coverage` in a test of its own).
- **D6** (made): `replayGenerated` checks invariants and faults only. Planner's call (a deadlock is
  a property of a configuration, not of a history; `exploreGenerated` reports it, and a developer
  can write it as an invariant with `machine.validEvents`).
- **D7** (made): `exploreGenerated` does not fail on `RULE_NEVER_FIRED` or `STATE_NEVER_REACHED`.
  Planner's call (a small random domain leaves rules unused by design, and these issues have no
  trace; coverage stays the job of `exploreMachine` over listed samples).
- **D8** (made): `exploreGenerated` does not take `abstract`. Planner's call (an abstract search
  merges contexts, so its trace is not the shortest one and its result is not exact).

- **D9** (made): the dist search reads quoted module names only. Planner's call (a name built
  at run time cannot be found by a text search; the load of each entry from a copy with no
  node_modules proves that nothing loads fast-check).

- **D10** (made): the stale-text check of AC7 matches three exact phrases. Planner's call (the
  sentences that say it today are known; a paraphrase check would need a reader, and the copy
  reviewer of the check run reads the changed docs).

- **D11** (made): the shortest search treats equal plain data as one, as `exploreMachine` does:
  key order and object identity are not kept. Planner's call (the explorer rests on the same rule,
  `docs/testing.md` "What a result means"; a guard that reads key order can make the search miss
  a shorter trace, and then the report says `shortest: false` or gives a valid longer one).
- **D13** (made): `shortest: true` means shortest under the equality of D11: the search treats
  contexts and entries with equal canonical forms as one. A guard that reads key order or object
  identity can make a finished search miss a shorter trace; the docs say so. Planner's call
  (breakdown gap G1; the same rule as `exploreMachine`).
- **D14** (made): `shortest` and `inputs` are fields of a `replayGenerated` report only; the trace
  of `exploreGenerated` is the breadth-first shortest in its shrunk domain and has no flag. The
  changelog names `replayGenerated` for the flag. Planner's call (breakdown gap G2).
- **D15** (made): `runs` counts the generated cases that ran, through the first failure, and not
  the shrink attempts; on `ok: true` it equals `numRuns`. Planner's call (breakdown gap G3; the
  count fast-check prints as "failed after N tests").
- **D12** (made): the helper passes `examples: []` to `fc.assert`, and passes `seed` and `numRuns`
  itself, so a global setting cannot add cases. Planner's call (the helper's contract is the cases
  it generates; a developer who wants fixed cases puts them in `start` or an `entry` arbitrary).

## Technical design

### Approach

One new file `src/testing/generated.ts`, exported from `src/testing/index.ts`. It never imports
fast-check: the caller passes the namespace as `options.fc`, typed by a structural interface
(`FastCheckLike`) and arbitraries typed by `ArbitraryLike<T>` (a `map` member). So no `.d.mts`
file names the `fast-check` module, and a project with no fast-check type-checks. Inside, the
helper casts `fc` to a private typed view of the six functions it calls, and the tests run it with
real fast-check 5 (Planner's call: the cast stays private; the public types stay structural).

Validation first: each option is read as an own data property, as `exploreMachine` does, and the
keys, numbers and fixed starts reject before `fc.assert` runs. A check that needs a generated
value (an `allow` name, an empty generated start list) comes from `exploreMachine` inside the
first case and is rethrown as the same object.

`replayGenerated`: read the machine bundle (`unwrapDefinedMachine`) for the event list and
`hasPayload`; build the entry arbitrary with `fc.oneof` of `fc.constant({ event })` per event
without a payload and `payloads[E].map((payload) => ({ event: E, payload }))` per payload event,
or take `options.entry`; with no event, the history arbitrary is `fc.constant([])`. Then
`fc.array(entry, { maxLength: maxEvents })`, and a property over `(start, history)` that calls
`replay` one entry at a time from the last point and checks the invariants at each point. The
first failure fixes the identity; a later candidate with another identity counts as a pass, so
fast-check shrinks toward the same defect. `await fc.assert(...)` with `seed` (drawn with
`Math.random` when absent, so the report always holds it) and `numRuns`. An error thrown inside a
case is kept and rethrown as is after the rejection. The shortest trace: a breadth-first search
in `generated.ts` from the failing start over the distinct entries of the shrunk history, one
`replay` step per edge, with the same checker. It stops each branch at any failure, so a trace
never passes another failure; it keys configurations with the canonical form of `explore.ts`
(exported inside the package), stops at 10,000 configurations or at a context that is not plain
data, and then reports `shortest: false` with the cut shrunk history. It needs no payload sample
for an event that the history does not hold.

`exploreGenerated`: per payload event `fc.array(payloads[E], { minLength: 1, maxLength: samples })`
in `fc.record`, the start as given or generated, a property that calls `exploreMachine` and fails
on the first defect of the fixed identity. Its trace comes from the breadth-first search, so it is
the shortest in that domain.

Planner's call: return a report, not throw, so a test asserts `report.ok` and prints
`report.message`; the report and its trace are frozen like `Exploration`.
Planner's call: inject `fc` instead of a dynamic `import("fast-check")`, so bundlers, browsers and
two copies of fast-check never break the helper.
Planner's call: names `replayGenerated` and `exploreGenerated`, next to `replay` and
`exploreMachine`. Nico can rename them at the plan stop.

### Data and state

No stored data. No machine graph changes.

### Contracts

```ts
// @braingrid/brainfsm/testing (new)
/** A fast-check arbitrary, read by shape: `generate`, `shrink` and a typed `map`. */
export interface ArbitraryLike<T> {
  readonly generate: (...args: never[]) => unknown;
  readonly shrink: (...args: never[]) => unknown;
  readonly canShrinkWithoutContext: (...args: never[]) => unknown;
  readonly map: <U>(mapper: (value: T) => U) => ArbitraryLike<U>;
}
/** The fast-check namespace: `import * as fc from "fast-check"`. */
export interface FastCheckLike {
  readonly assert: (...args: never[]) => unknown;
  readonly property: (...args: never[]) => unknown;
  readonly array: (...args: never[]) => unknown;
  readonly oneof: (...args: never[]) => unknown;
  readonly constant: (...args: never[]) => unknown;
  readonly record: (...args: never[]) => unknown;
}
export type StartPoint<M extends AnyMachine> = { readonly state?: MachineState<M>; readonly ctx: MachineCtx<M> };
/** One arbitrary per event declared with `payload()`, keyed like `PayloadDomain<M>`. */
export type PayloadArbitraries<M extends AnyMachine> = {
  readonly [E in keyof PayloadDomain<M>]: ArbitraryLike<PayloadDomain<M>[E][number]>;
};
/** `payloads` is required when the machine has a payload event, as in `ExploreOptions`. */
type PayloadsField<M extends AnyMachine> = [keyof PayloadDomain<M>] extends [never]
  ? { readonly payloads?: Readonly<Record<string, never>> | undefined }
  : { readonly payloads: PayloadArbitraries<M> };

export type ReplayGeneratedOptions<M extends AnyMachine> = {
  readonly fc: FastCheckLike;
  readonly start: StartPoint<M> | ArbitraryLike<StartPoint<M>>;
  readonly maxEvents?: number;                            // default 10
  readonly invariants?: Readonly<Record<string, (point: ExplorePoint<M>) => boolean>>;
  readonly numRuns?: number;                              // default 100
  readonly seed?: number;
} & (
  | ({ readonly entry?: undefined; readonly events?: readonly MachineEvent<M>[] } & PayloadsField<M>)
  | { readonly entry: ArbitraryLike<ReplayEntry<M>>; readonly events?: undefined; readonly payloads?: undefined }
);

export type ExploreGeneratedOptions<M extends AnyMachine> = {
  readonly fc: FastCheckLike;
  readonly start: readonly StartPoint<M>[] | ArbitraryLike<readonly StartPoint<M>[]>;
  readonly samples?: number;                              // payloads per event, default 3
  readonly numRuns?: number;                              // default 20
  readonly seed?: number;
} & Pick<ExploreOptions<M>, "invariants" | "allow" | "settled" | "maxConfigurations" | "maxDepth">
  & PayloadsField<M>;

export type GeneratedIssue<M extends AnyMachine> = Exclude<ExploreIssue<M>, { kind: "RULE_NEVER_FIRED" | "STATE_NEVER_REACHED" }>;

export type GeneratedReport<M extends AnyMachine> =
  | { readonly ok: true; readonly runs: number; readonly seed: number }
  | {
      readonly ok: false;
      readonly runs: number;
      readonly seed: number;
      readonly issue: GeneratedIssue<M>;              // each kind carries its trace
      /** replayGenerated: true when the breadth-first search for the trace finished. */
      readonly shortest?: boolean;
      /** replayGenerated, when shortest is true: the distinct entries the search used. */
      readonly inputs?: readonly ReplayEntry<M>[];
      /** exploreGenerated only: the shrunk domain. */
      readonly domain?: { readonly start: readonly StartPoint<M>[]; readonly payloads: PayloadDomain<M> };
      readonly message: string;
    };

export function replayGenerated<M extends AnyMachine>(machine: M, options: ReplayGeneratedOptions<NoInfer<M>>): Promise<GeneratedReport<M>>;
export function exploreGenerated<M extends AnyMachine>(machine: M, options: ExploreGeneratedOptions<NoInfer<M>>): Promise<GeneratedReport<M>>;
```

`package.json`: `peerDependencies["fast-check"] = "^5.0.0"`, `peerDependenciesMeta["fast-check"].optional = true`.
Internal only: `explore.ts` exports its canonical-form key function to `generated.ts`; the public
`exploreMachine` does not change.

### Service boundaries

The helper runs in the developer's test process. It calls fast-check through the namespace the
developer passes, and the pure `replay` and `exploreMachine`. No log, no clock, no storage.

### Replace or coexist

Coexist. The manual recipe of `docs/testing.md` and its example `payment-generated.ts` stay, for a
property of the developer's own; the recipe section points to the helper first. No 0.4.0 result
changes; `exploreMachine` keeps its public options.

### UI library

no UI surface.

### Events

No new log record and no new product event.

### Proof needs

none: no live write, and no unmerged pull request (#37 and #38 are in `dev`).

### Rollout

none in the build. The build lands in `dev` through one pull request; no release and no npm
publish.

### Files

modify: `src/testing/index.ts`, `src/testing/explore.ts`, `package.json`, `pnpm-lock.yaml`,
`docs/testing.md`, `docs/api.md`, `README.md`, `docs/examples/payment-generated.ts`,
`docs/architecture.md`, `changelog/entries/2026-12-24-01-log-context-set-move-settled-states.ts`,
`tests/unit/docs-examples.test.ts`, `tests/unit/package-surface.test.ts`,
`tests/unit/general-purpose-words.test.ts`

create: `src/testing/generated.ts`, `docs/examples/stock-generated.ts`,
`tests/unit/testing-generated.test.ts`, `tests/unit/testing-generated-types.test.ts`,
`tests/unit/testing-generated-no-peer.test.ts`,
`changelog/entries/2026-12-24-03-battle-test-with-fast-check.ts`

## Record

- Agent: Claude Code. Session ID: ca7c320b-f94d-477e-9982-e8b9489003bc.
- Baseline: `origin/dev @ 9cb45b975276d2010441b1355b8aa1d5c8186af1 fetched 2026-12-24T22:50Z`.
- Build agent: Claude Code (Opus 5.5).
- Build session: ca7c320b-f94d-477e-9982-e8b9489003bc.
- Inputs checked: empty history (maxEvents 0, no events) → AC1 · huge history → AC3 · malformed
  options and missing fc → AC1, AC4, AC5 · invariant that throws or returns a non-boolean → AC1 ·
  partial failure (entries after the failing one, an error inside a case) → AC3, AC5 · stale or
  concurrent → none (pure, no storage) · no fast-check installed → AC4.
- Plan review: P1 → AC1 · P2 → AC1 · P3 → AC1 · P4 → AC3 · P5 → D6 · P6 → R2 · P7 → AC2 · P8 → AC3 · P9 → R2 · P10 → D4 · P11 → Planner's call · P12 → R3 · P13 → D7 · P14 → R2 · P15 → R4 · P16 → R4 · P17 → R4 · P18 → AC5 · P19 → D8 · P20 → AC5 · P21 → R5 · P22 → R5 · P23 → R1 · P24 → R1 · P25 → R2 · P26 → R2 · P27 → Planner's call · P28 → R4 · P29 → AC5 · P30 → R5 · P31 → D10 · B1 → D4 · B2 → R1 · B3 → R2 · B4 → D7 · B5 → R4 · B6 → D5 · B7 → R2 · B8 → R4 · B9 → R2 · B10 → R1 · P32 → D12 · P33 → R1 · P34 → R2 · P35 → D11 · P36 → R2 · P37 → AC3 · P38 → AC4 · P39 → R4 · P40 → R2 · B11 → D11 · B12 → R2 · B13 → D12

## Tree

| ID | Title | Needs | Proves |
|---|---|---|---|
| FSM-49 | A developer can run generated histories and explorer domains against a machine and get the shortest event sequence that breaks it, without brainfsm loading fast-check | none | AC1, AC2, AC3, AC4, AC5, AC6 |
| FSM-50 | A developer can learn the fast-check helper from a tested worked example, the API reference and the changelog | FSM-49 | AC7 |

Coverage: AC1 to AC7 covered, each on the Proves line of one child. Bodies:
`.context/bodies-48/c1.md` and `c2.md`, tree `.context/tree-FSM-48.json`.
