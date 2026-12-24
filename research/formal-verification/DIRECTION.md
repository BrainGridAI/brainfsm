# Direction: what BrainFSM builds for verification

A second opinion on [the research](README.md), written on 24 December 2026 against `e5acc77`.

1. **Build the explorer first, but ship verdicts, not a search.** One call in `/testing` returns named defects, each with the shortest trace that `replay` reproduces. Size M.
2. **Then use the same search for two things no other FSM library has:** a comparison of two versions of one machine over stored snapshots, and a trace drawn on the Mermaid diagram. Sizes M and S.
3. **Never ship a solver, a proof assistant, a model exporter or a command-line tool.** Test the runner by enumerating schedules against the real code, not with a TLA+ model.

## What I checked

| Claim in the research | Result |
| --- | --- |
| The prototype compiles and its 6 tests pass | Confirmed on Node 22.23.4: 6 pass, 0 fail |
| `analyzeMachine` reports 0 violations on the payment copy with `ctx.attempts < 2` on `CAPTURE` | Confirmed. [analyze.ts](../../src/testing/analyze.ts) reads edges only and never calls a guard |
| The explorer finds the deadlock at `DECLINE, DECLINE, AUTHORIZE(4200)` | Confirmed: 2 deadlocks, one per amount, and `replay` returns `GUARD_BLOCKED` at entry 3 |
| The original machine closes over 18 configurations and 45 probes | Confirmed |

I added [challenge.test.ts](challenge.test.ts). It has 4 tests, and each one pins a weakness below. Run it the same way as the prototype tests:

```sh
pnpm exec tsc -p research/formal-verification
node --test --test-reporter=spec .context/formal-verification/research/formal-verification/challenge.test.js
```

## Where the research is right

- The explorer is the correct first step. It runs the real guards and updates, so the model cannot drift from the code. That is the main cost the article names.
- Solvers and proof assistants stay out of the package. Guards are closures. No tool can read them without a second definition.
- Property tests with fast-check stay a development dependency.

## Where I disagree

**1. The prototype reports `complete` on a search that is wrong.** The caller writes the `key` function. A key that drops one context field merges configurations that behave differently. On the payment copy, a key of `state` alone returns `status: "complete"`, `deadlocks: []` and `cannotFinish: []`. The deadlock is still there. The research says this in prose. The API must make it impossible by default: the library encodes the state and the full context itself, and a caller who supplies an abstraction gets a result marked as not exact.

**2. A search that hits its limit returns nothing.** A machine with an open counter is the usual case, not the rare one. A counter that breaks its rule after 1 step returns `{ status: "incomplete", visited: 50 }`. The violation at depth 1 is dropped. A defect found before the limit is real and has a real trace. The result must keep it and say that the absence of other defects is not shown.

**3. The domain check gives false comfort.** The prototype refuses a domain that lacks an event name. It accepts a domain that never fires a rule. In the test, a branch for amounts above 5,000 leads to a deadlock. With amounts 1 and 4,200 the prototype reports no unreachable state, no deadlock and no trap. Each success already carries its `rule`. A list of rules that never fired costs about 12 lines and exposes the gap at once. This is the cheapest strong addition, and the research does not propose it. It also answers the article's point on vacuous specifications: a clean result on a thin domain is vacuous, and rule coverage shows it.

**4. The cost is quadratic in depth, and I measured it.** The prototype copies the trace on each visit. A chain of 2,000 configurations takes 18 ms. A chain of 16,000 takes 512 ms: 8 times the size, 28 times the time. A chain of 60,000 ends in a heap fault at the default 4 GB. The research names parent pointers as a later improvement. They are a requirement for the first version.

**5. The effort is M, not "Low, 1 to 3 days".** The prototype is 85 lines. A public function needs a sound default encoding, a bounded mode, typed payload domains, several start points, a stable result type, docs and tests. That is 1 to 2 weeks.

**6. The research does not compare with XState, and XState already explores.** `xstate/graph` has `getShortestPaths` with `events`, `serializeState`, `limit`, `fromState` and `toState` (docs read on 24 December 2026). It returns paths for test generation. The page documents no deadlock, trap, invariant or coverage verdict. So "BrainFSM explores guarded paths" is not a differentiator. "BrainFSM tells you which rule blocks, in one call, with a trace you can replay" is one.

**7. No TLA+ for the runner, even if the write protocol changes.** A hand-written model of [runner/index.ts](../../src/runner/index.ts) (1,376 lines) is a second description that drifts. The runner awaits only the adapter and the handlers. A test adapter that holds each promise can enumerate every order of 2 or 3 concurrent dispatches against the real code, and assert the same rules: no effect on a lost write, the correct tenant key, the correct token. That is exhaustive for the same small scope a TLC model would cover, with no JVM and no drift.

**8. Smaller points.** `cannotFinish` lists every configuration in a trapped region, which can be thousands of lines for one defect: report the shortest entry per state. One fault ends the search and hides all other results: record it and continue. One `initialCtx` cannot cover rows that are already stored: accept several start points. The title "What can BrainFSM prove?" overclaims: an exploration proves nothing outside its domain, and product copy must say "explore" and "check", never "prove" or "formally verified".

## Options the research missed or underweighted

| Option | Verdict | Reason |
| --- | --- | --- |
| Rule coverage inside the explorer | Build, in step 1 | See point 3. No new input from the author |
| Comparison of two machine versions | Build second | The search already visits each configuration. Step both versions from the same point and report the shortest trace where they differ in refusal, state, context, rule or intents. It answers "can rows in flight continue after this deploy?", which is the reason BrainFSM exists. It is the article's equivalence pattern: the product is a safe change, and the check is the means |
| Trace on the Mermaid diagram | Build second | `toMermaid` exists. A highlighted path is the counterexample display the article calls underrated. No competitor can do it without both parts |
| Typed guard expressions (`lt(field("attempts"), 2)`) | Later, on demand only | It is the only path to claims over unbounded data and to automatic boundary inputs. It also needs typed updates to be useful, it changes how every machine is written, and the core is at 3,525 of its 4,352 gzipped bytes ([comparison.md](../../docs/comparison.md)). Size L. Wait for evidence that bounded results block real users |
| Export to TLA+ or Quint from concrete probes | Never | The exported relation is finite and closed. The explorer has already searched it. A second tool adds only temporal rules under fairness, which few authors can state, at the cost of a JVM or a solver |
| Property checks in CI through a command-line tool | Never | Machines are TypeScript. A binary needs a loader and a config format. `verifyMachine` in a test file already runs in CI, and the new function goes in the same place |
| Structured results for coding agents | Build, in step 1 | The result is plain frozen data with rule ids and a replayable trace. An agent that edits a machine gets a deterministic failing sequence, not prose |

## The plan

Sizes: S is up to 3 days, M is 1 to 2 weeks, L is 3 weeks or more, for one engineer who knows the code.

| When | What | Size |
| --- | --- | --- |
| **First** | `exploreMachine` in `/testing`, and an `explore` option on `verifyMachine` | M |
| Next | `compareMachines(before, after, domain)`: shortest diverging trace from shared start points | M |
| Next | `toMermaid(machine, { highlight: trace })` | S |
| Next, maintainers only | fast-check: generated definitions against a linear scan of the branch lists, never against the compiled table | S |
| Next, maintainers only | Exhaustive schedule enumeration of 2 and 3 dispatches on the real runner with a held-promise adapter | M |
| Later, on demand | Typed guard and update expressions in a separate entrypoint | L |
| Never | Z3 or any solver in the package. Lean, Rocq, Isabelle or Dafny proofs of the core. A TLA+, Quint, Alloy or SMV exporter. A command-line binary. Specifications written by a language model inside the library |

## The first step: public API sketch

It goes in `@braingrid/brainfsm/testing`, next to `analyzeMachine`. It adds no entrypoint and no bytes to the core. The file itself imports nothing from Node, so it can move to a pure entrypoint later if a browser tool needs it.

```ts
import { exploreMachine, verifyMachine } from "@braingrid/brainfsm/testing";

const report = exploreMachine(paymentMachine, {
  // One or more start points. `state` defaults to `machine.initial`. Add stored snapshots here.
  start: [{ ctx: { attempts: 0, amount: 0 } }],
  // One key per event declared with payload(). TypeScript refuses a missing key.
  // Events without a payload need no entry: the explorer tries each of them.
  payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }, { amount: 0 }] },
  // Optional named rules. Five checks run with no rule at all.
  invariants: {
    capturedAmountIsPositive: ({ state, ctx }) => state !== "CAPTURED" || ctx.amount > 0,
  },
});
```

```ts
export interface ExploreOptions<M extends AnyMachine> {
  readonly start: readonly { readonly state?: MachineState<M>; readonly ctx: MachineCtx<M> }[];
  readonly payloads: PayloadDomain<M>; // required keys: exactly the payload events of M
  readonly invariants?: Record<string, (point: Point<M>) => boolean>;
  /** Stop after this number of configurations. Default 10,000. */
  readonly maxConfigurations?: number;
  /** Stop at this trace length. No default. */
  readonly maxDepth?: number;
  /** Replaces the context in the visit key. The report then has `exact: false`. */
  readonly abstract?: (point: Point<M>) => PlainData;
  /** Rule ids and states that are expected to stay unused in this domain. */
  readonly allow?: { readonly unfiredRules?: readonly string[]; readonly deadlocks?: readonly MachineState<M>[] };
}

export interface Exploration<M extends AnyMachine> {
  /** "complete": every reachable configuration of this domain was visited. "bounded": a limit stopped the search. */
  readonly coverage: "complete" | "bounded";
  /** False when `abstract` was supplied. */
  readonly exact: boolean;
  readonly configurations: number;
  readonly probes: number;
  readonly depth: number;
  /** Real in both coverage modes. An empty list shows absence only when coverage is complete. */
  readonly issues: readonly ExploreIssue<M>[];
}

export type ExploreIssue<M extends AnyMachine> =
  | { kind: "DEADLOCK"; state: MachineState<M>; ctx: MachineCtx<M>; refused: readonly string[]; trace: Trace<M> }
  | { kind: "CANNOT_FINISH"; state: MachineState<M>; ctx: MachineCtx<M>; trace: Trace<M> }
  | { kind: "INVARIANT"; name: string; state: MachineState<M>; ctx: MachineCtx<M>; trace: Trace<M> }
  | { kind: "FAULT"; reason: "GUARD_FAULT" | "UPDATE_FAULT"; rule: string; cause: unknown; trace: Trace<M> }
  | { kind: "UNSTABLE"; rule: string; trace: Trace<M> } // one input gave two different results
  | { kind: "CONTEXT_NOT_PLAIN"; path: string; trace: Trace<M> }
  | { kind: "RULE_NEVER_FIRED"; rule: string }
  | { kind: "STATE_NEVER_REACHED"; state: MachineState<M> };

/** A start point and the entries from it. `replay(machine, trace.start, trace.entries)` reproduces the issue. */
export interface Trace<M extends AnyMachine> {
  readonly start: Point<M>;
  readonly entries: readonly ReplayEntry<M>[];
}

// The throwing form, in the call authors already have:
verifyMachine(paymentMachine, { explore: { start, payloads, invariants } });
// throws MachineVerificationError: the graph violations, then each issue with its trace as a table.
```

Rules of the design:

1. **The library owns the visit key.** It encodes the state and the context in a canonical form (sorted keys, the `PlainData` shape that effect data already uses). A context with `NaN`, `undefined`, a class instance or a cycle is a `CONTEXT_NOT_PLAIN` issue, not a silent collision.
2. **A limit never discards evidence.** `coverage: "bounded"` keeps every issue found. `RULE_NEVER_FIRED`, `STATE_NEVER_REACHED` and `CANNOT_FINISH` are reported only when coverage is complete, because a bounded search cannot show them.
3. **Five checks need no specification:** deadlock, cannot finish, fault, rule never fired, state never reached. The author supplies only start contexts and payload samples. Invariants are an addition, not the entry fee.
4. **Each trace replays.** The trace type is the input type of `replay`. A failing trace pastes into a unit test and becomes a permanent fixture.
5. **Search with parent pointers and direct `transition` probes.** Rebuild a trace only for a reported issue. Report at most one `CANNOT_FINISH` per state, the shortest.
6. **Each guard and update runs twice on the first visit of a rule.** Two different results make an `UNSTABLE` issue. This catches clocks, random values and mutation, which break every other claim.

## What makes it a differentiator

The claim must be narrow and true: **"Add your payload samples to the `verifyMachine` call you already have. BrainFSM names the rule that blocks an order, and gives you the shortest event sequence that gets there."**

- XState returns paths and leaves the verdict to the caller. Its hierarchy, parallel regions and actors make the configuration space large and the result hard to read. BrainFSM has a flat table, pure guards, pure updates and stable rule ids, so each issue is one rule and one short trace.
- The same search then compares two versions over stored snapshots. That is the daily question for a database-backed machine during a rolling deploy, and no general FSM library answers it.
- The honest limit goes in the docs, in one sentence: the result holds for the supplied start points and payloads, and for no others.

## Open risks

- Payload samples are the real specification. An author who supplies one amount gets a weak result. Rule coverage reduces this risk and does not remove it.
- Contexts with large numeric ranges will be `bounded` most of the time. If users report that as the main obstacle, that is the evidence that justifies typed guard expressions.
- I read the XState documentation and did not run `xstate/graph`. Check its behavior on a guarded machine before any comparison goes into [comparison.md](../../docs/comparison.md).
