# What can BrainFSM prove?

1. **For machine authors, keep the graph checks and add optional TypeScript exploration.** Return the shortest event sequence that breaks a stated rule, with the exact input domain.
2. **For maintainers, compare the interpreter and runner with independent models using fast-check.** Keep it in development. Use a small TLA+ model for concurrent writes if the protocol changes.
3. **Keep solvers out of the runtime.** Offer Z3 only for declarative guards. Defer proof assistants until the core has a stable mathematical specification and a way to connect it to the shipped code.

## The difference one guard makes

The [documented payment machine](../../docs/examples/payment-retry.ts) lets an order reach `AUTHORIZED` after two declines. In a test copy, I added `ctx.attempts < 2` to `CAPTURE`. The graph still has an edge to `CAPTURED`. Every state remains reachable, even when the guards run. Yet the order can get stuck.

| Step | Event | State after step | Attempts | Amount |
| --- | --- | --- | ---: | ---: |
| 0 | Start | PENDING | 0 | 0 |
| 1 | DECLINE | PENDING | 1 | 0 |
| 2 | DECLINE | PENDING | 2 | 0 |
| 3 | AUTHORIZE(4200) | AUTHORIZED | 2 | 4200 |
| 4 | CAPTURE | Original reaches CAPTURED. Copy returns GUARD_BLOCKED. | 2 | 4200 |

`analyzeMachine` reports zero violations on the copy. The [explorer](explore.ts) finds two deadlocks, one per allowed amount. The [tests](explore.test.ts) replay the same sequence on both machines. This is a seeded defect. The original example has no such guard.

### Reproduce it

From the repository root with Node 22 and the repository dependencies installed, run both commands in order. The separate TypeScript configuration writes only under `.context/`.

```sh
pnpm exec tsc -p research/formal-verification
node --test --test-reporter=spec .context/formal-verification/research/formal-verification/explore.test.js
```

Result on Node 22.23.4, with TypeScript 5.9.3.

```text
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

The original closes over **18 configurations**. There are 3 pending, 3 failed, 6 authorized and 6 captured. For each of the 9 nonterminal configurations the explorer tries 5 inputs, or **45 probes**. The inputs are decline, timeout, capture and authorization for 1 or 4200. It checks that attempts stay in [0, 2] and captured amounts are positive. It finds no unreachable state, deadlock, trap or invariant violation in that domain.

Adding 0 as a third amount produces `AUTHORIZE(0), CAPTURE` on the original. The example copies a number supplied by the host. A positive amount is a policy we chose for the experiment. An application that needs it must enforce it. A door lock test also shows why a successful self-loop can hide a trap. Waiting works forever, opening never works. The other tests exercise resource limits, missing inputs and guard faults.

### What a complete result means

Breadth-first search starts at `machine.initial` with one supplied context. Each probe calls [`replay`](../../src/flow/replay.ts) with one entry, so it uses the real transition and context update. The search ignores absent edges and blocked guards. All other failures stop it with a trace. A reverse search from reachable terminals marks configurations with a path to completion. Without declared terminals `cannotFinish` is undefined.

For a finite, closed domain with pure, terminating, deterministic callbacks, induction on trace length gives the guarantee. The search visits the start. For every visited configuration it tries every input and records every successful successor. Once it exhausts the queue, every reachable configuration has a representative. Equal keys must imply equal state, invariant value and future behavior. Here the key includes the state and both context fields, all finite strings or small integers. A state-only key would lose the retries. JSON encoding is unsafe in general for values such as `NaN`, `undefined` and signed zero.

`complete` means the search finished. Inspect the result arrays for defects. A limit returns `incomplete` without claims of absence. The explorer rejects missing event names but cannot detect missing payload values. It assumes callbacks return and cannot interrupt one that loops. The result covers successful event sequences of **any length within this domain**. It excludes other host data, rejected events that change the environment, schedules, effect delivery and time. It does not establish the correctness of `replay` itself.

## What the library already guarantees

I read version 0.3.0 at `31a39eb`. The [public API](../../docs/api.md) has five entrypoints. The table separates three parts of the core.

| Surface | Contract and boundary |
| --- | --- |
| [Core](../../src/core/machine.ts) | `defineMachine` takes a name, initial state, optional terminal list, `events` (null or `payload<T>()`), optional `context<T>()`, and a transition map keyed by state and event. The context marker supplies a type. Callers supply actual values. `shared` expands rules across states. Duplicate cells and outgoing terminal edges are invalid. The table is flat, with no nested states, parent fallback, parallel regions or actor scheduling. |
| [Branches](../../src/core/types.ts) | Each ordered branch has a destination and optional ID, guard, update and effects. First true wins. An unguarded branch always wins if reached. All false gives `GUARD_BLOCKED`. A thrown or nonboolean guard gives `GUARD_FAULT`. A thrown update, undefined result or native promise gives `UPDATE_FAULT`. Faults stop selection. An update returns the next context. With no update, keep the old one. Effects describe intents with stable IDs and optional data. |
| [Probes](../../docs/architecture.md) | `transition` returns data, `assert` throws on failure, `can` returns success as a boolean, and `isTerminal` tests membership. `validEvents(state)` lists declared edges. Adding context filters events without payloads, but payload events still need a concrete probe. Keep guards and updates synchronous and pure. The core runs no handlers or logging. `safeCorrelate` limits metadata. |
| [Testing](../../src/testing/analyze.ts) | `analyzeMachine` reports unreachable states, traps, branches after an unconditional branch and unused events. `verifyMachine` throws on violations. With terminals, reverse reachability detects closed cycles. Without terminals, each state needs an edge to a different state. These checks ignore guard feasibility. The [source scanner](../../docs/testing.md) checks correlation conventions. |
| [Mermaid](../../src/mermaid/index.ts) | `inspectGraph` exposes branch order, rule IDs, guard labels, effect names and topology. `toMermaid` draws it. Guard labels contain no predicates or update logic. |
| [Flow](../../src/flow/index.ts) | `replay` stops at the first failure. `subject` and `transitionAll` check several records without writing them. `deadlines` uses host times. The host supplies the clock, event delivery and atomic writes. |
| [Runner](../../src/runner/index.ts) | `createRunner` offers async `dispatch` and `dispatchOrThrow`. An adapter loads state, context, row and optional token. Check `isOwned` when supplied. On a lost compare-and-set (CAS), reevaluate on fresh data within the attempt limit. Run commit logs and handlers only after success. With `deferEffects` the host registers synchronously and calls back only after the outer commit. A crash still needs a durable outbox and idempotent delivery. |

The [graph tests](../../tests/unit/testing-and-mermaid.test.ts), [context tests](../../tests/unit/context-update.test.ts) and [replay tests](../../tests/unit/flow-replay.test.ts) exercise real code. [SQLite races](../../tests/integration/runner-cas-concurrency.test.ts) cover competing dispatches, key isolation and rollback. [Conformance tests](../../tests/unit/conformance-and-perf.test.ts) compare 20 machines with older results. [Runner comparisons](../../tests/integration/runner-context-update.test.ts) check earlier behavior plus context changes. These examples do not cover all callback inputs, schedules or stored rows.

## Properties to ask for

| Question | Precise test or proof obligation |
| --- | --- |
| Can the order reach each intended state? | Supply a witness from the initial configuration. Also start at allowed historical snapshots. An unreachable result needs complete search or a sound abstraction. |
| Can it get stuck? | A deadlock has no enabled input outside a terminal. A trap has no path to a terminal, even if it can move. Check both on configurations. For a traffic light with no terminal, specify return to green instead. |
| Is it deterministic? | The same state, context, event and payload must give the same observable result and next context. Priority resolves overlap. Pairwise exclusion is a separate, optional rule. Time, randomness and mutable closures defeat this reasoning. |
| Are guards exhaustive? | For inputs the application promises to accept, require a winning branch. Allow intended refusals elsewhere. Require at least one witness per intended winning branch, including fallback. Flag faults separately. |
| Does context stay valid? | Check the initial predicate and preservation by every enabled update, including retries. A guard proof alone cannot establish this. |
| Is every sequence safe? | Capture requires an earlier authorization. Track a history bit alongside state when the current state loses that history. For the runner, a failed write produces no effect, and a successful write uses the correct tenant, row and token. |
| Does it make progress? | A path from every point to completion (`AG EF done`) is weaker than eventual completion on every permitted path (`AF done`) for absorbing terminals. Define whether the host eventually sends capture, retries get CPU time and contention ceases. Check cycles under those assumptions. A machine cannot force an external event. |
| Can old data resume? | Establish a versioned snapshot relation and compare old and new continuations, including refusals, context, intents, IDs and token semantics. A type declaration cannot validate stored data. |

## Which method to use

Effort is my estimate for a first useful experiment by one engineer familiar with BrainFSM. Low means 1 to 3 days, medium 1 to 2 weeks, high several weeks, and very high months. I did not benchmark external tools. Every option below can add **zero application runtime work and zero core dependencies** if used offline. The last column gives the cost during analysis and where to put the tooling. Only the TypeScript explorer was implemented here.

| Method | Library claim | Machine author claim | Effort, analysis cost and delivery |
| --- | --- | --- | --- |
| Existing graph analysis | Compare against an independent graph oracle on small generated definitions | Structural reachability, traps, obvious shadowing and unused events | Already present in `/testing`. Linear graph traversal after extraction |
| **Exhaustive TypeScript search** | Compare all transitions of each finite fixture with a simple interpreter. Check replay consistency | Exact reachable states, deadlocks, traps and invariants for the chosen domain | Low. Optional dependency-free helper. One probe per nonterminal configuration and concrete input. State count grows as a product |
| **[fast-check](https://fast-check.dev/docs/guides/model-based-testing/)** properties and model runs | Compare generated definitions and command sequences with an independent oracle. Exercise faults, retries and asynchronous races | Shrunk counterexamples for broad payloads, sequences and migrations. Passing samples give no universal proof | Low for properties, medium for runner model. Development dependency or optional companion. Cost follows runs × commands, plus shrinking |
| [TLA+ with TLC](https://docs.tlapl.us/using:tlc:start) | Check two writers, CAS retries, ownership and deferred effects under explicit interleavings | Safety, deadlock and temporal progress for a finite model under stated fairness | Medium for one protocol, high for a reusable exporter. Optional JVM tool. Explicit states consume memory, liveness adds cycle analysis |
| [Quint](https://quint.sh/docs/getting-started) | Simulate the runner protocol and check short concurrent histories with a symbolic backend | Explore traces, then verify invariants to the stated depth with Apalache | Medium. Optional CLI and solver. Simulation samples. Bounded verification cost grows with depth and formula size |
| [Alloy 6](https://alloytools.org/alloy6.html) | Check row, tenant, version and intent relationships | Look for migration collisions and illegal transitions within chosen object and time scopes | Medium. Optional relational exporter and Analyzer. SAT search grows with scope. Complete temporal analysis still needs a finite universe and suitable backend |
| [P](https://p-org.github.io/P/) and [PEx](https://p-org.github.io/P/advanced/pex/) | Model adapter, callers and handlers as communicating state machines. Monitor commit ordering | Test message schedules, retries and duplicate deliveries. Exhaustive claims require a completed finite search | High. Optional external project. Queue bounds and actor count dominate. A sampled schedule search can miss behavior |
| [NuSMV](https://nusmv.fbk.eu/userman/v21/nusmv_2.html) | Check an abstract finite dispatcher or writer protocol | Compare possible and inevitable completion in CTL. Check sequence safety in LTL | Medium. Optional SMV exporter and CLI. Decision diagrams may grow exponentially. SAT at depth k covers only that bound |
| [FizzBee](https://fizzbee.io/design/tutorials/liveness/) | Write a readable protocol model of lost writes | Explore safety and progress with explicit fairness for delivery | Medium. Optional external model. Interleavings multiply states |
| [Z3](https://microsoft.github.io/z3guide/) via SMT | Prove branch-selection formulas or bounded arithmetic updates in an encoded fragment | Prove guard coverage and exclusion or obtain a witness. No automatic proof for arbitrary callbacks | Medium for one fragment, high for a faithful translator. Optional solver package or process. Query cost varies. Timeouts are inconclusive |
| [Lean](https://lean-lang.org/theorem_proving_in_lean4/), [Rocq (Coq)](https://rocq-prover.org/) or [Isabelle](https://isabelle.in.tum.de/) | Prove table compilation agrees with a list interpreter by induction for all well-formed inputs of a formal model | Prove preservation or progress from explicit guard and update hypotheses | Very high. Separate proof project. Proof authoring and maintenance dominate. Recheck proofs offline |
| [Dafny](https://dafny.org/latest/OnlineTutorial/guide) | Verify preconditions, postconditions and loop invariants for table construction and dispatch | Verify a restricted transition function against an invariant | High. Separate verifier with SMT. Solver time can be unstable. Both this and Lean need a bridge to TypeScript |
| [Verus](https://verus-lang.github.io/verus/guide/) or Bend2 | Explore specification and executable code in one language. Verus targets Rust | Only helps a machine re-expressed in that language | Very high. External rewrite, compile and proof costs. No direct TypeScript add-on |
| Restricted language such as Datalog | Derive reachability by a fixed point over edge facts | Enforce a finite rule vocabulary by construction. Opaque callbacks still need a model | Medium. Optional fact exporter. Cost follows relation sizes and joins. Little gain over graph traversal here |
| [Ephyra](https://www.datadoghq.com/blog/ai/agentic-property-based-testing-with-ephyra/) or [Antithesis](https://antithesis.com/) | Generate property tests or simulate real storage faults reproducibly | Concrete failing inputs or schedules for a host application. No proof of absence | Medium to high. External test harness or service. Cost follows generated cases or simulated time |

### Implementation details that change the choice

**For maintainers.** Generate small definitions from data, with a separate linear scan of the original branch lists as oracle. Never derive expected answers from the compiled table. Include shared cells, missing payloads, all-false guards, an early throwing guard before a fallback and a failing update. Compare the exact reason or winning rule, next context and intent order. Check equivalent histories through `replay`. Use `fc.commands` and `fc.modelRun` for the pure model. For the runner, use `asyncModelRun` or `scheduledModelRun` with controlled adapter promises. Model a competing writer, token rotation, deletion, rollback and commit. Compare persisted values, ownership and observed handler calls. Keep the seed, replay path and minimized trace. Do not silently skip invalid commands when refusal behavior is the property.

**For authors.** Start with the existing graph checks. Add the domain, key, predicates and resource limit as test inputs. Report event payloads and a shortest witness, with a way to redact sensitive values. The prototype copies traces, so for V configurations, E distinct edges and maximum witness length D it uses up to O(V × D + E) storage. Each probe includes the cost of `replay` validating the machine. A larger tool should use parent pointers, one validation and direct `transition` probes. A new input factor of size 100 can multiply the search by 100. Switch to generated tests when a sound finite partition is unavailable.

**For external models.** Export a closed relation of (state, context, input, outcome, successor, rule, intents) from concrete probes, or generate code and formulas from one restricted definition. `inspectGraph` alone gives only possible edges. Treating every guard as true can invent paths and hide deadlocks. Keep first-match order, fault exits and refusal behavior. Model terminal stuttering for infinite traces, while checking unintended dead ends before adding loops. Generate TLA+ actions, Quint actions, Alloy relations, P handlers or SMV next-state cases from the same relation. Validate each encoded step against the real interpreter and replay counterexamples. A hand-written concurrency model must also specify queues, external writes, crashes, retry limits and fairness. The checker proves only what the model contains.

**For guards.** For total Boolean predicates `gᵢ` on an accepted domain `D`, ask Z3 whether `D ∧ ¬(g₁ ∨ … ∨ gₙ)` has a model. A model exposes a gap. Ask `D ∧ gᵢ ∧ gⱼ` for overlap and `D ∧ gᵢ ∧ ¬(g₁ ∨ … ∨ gᵢ₋₁)` for a winning witness. Include an unconditional fallback as true. Check D itself is satisfiable. Unsatisfiable means no witness in that encoding. Distinguish unreachable inputs from reachable ones. Restrict arithmetic to a faithful range, or model floating-point behavior, exceptions and missing values. A formula over mathematical integers does not capture all JavaScript numbers. Refuse unsupported inputs and report unknown separately.

**For interpreter proofs.** First model guards as true, false or fault and updates as success or fault. Prove table lookup selects the same first match or fault as a reference scan. Then prove replay by induction on the input list. This leaves JavaScript object access, promises, the adapter and actual callback contracts outside the theorem. Differential tests can expose drift. Only a justified translation, checked refinement or execution of the proved implementation closes that gap.

### A test for persisted versions

Use the [adapter evolution guidance](../../docs/adapters.md#pattern-6-schema-evolution-and-rolling-deploys). The host owns schema versions. A CAS token identifies a write, not a data format.

1. Keep synthetic fixtures for each readable version, including historical states unreachable from the new initial state, old payload shapes and conflicting CAS snapshots. Decode and validate the state, context, key and token. Test both `load` and returned `current` values.
2. Define a migration M and any event conversion F. For every supported old snapshot x and input e, compare migrating the old successor with stepping from M(x) on F(e). Compare both failures and successes, including rule IDs and intent deduplication keys. Record deliberate differences explicitly. Test the migration twice if it promises idempotence.
3. Check the relation for every related successor pair to cover longer traces on a closed finite domain. Else generate sequences and compare after each prefix. Also test mixed old and new readers during overlap, or fence old writers first. Replaying only the final state misses changed effects.
4. Keep legacy keys with `allowUnreachable` during backfill. Remove a key only once no stored row or active writer needs it. The exception only affects graph analysis. It cannot validate a context, convert data or make a legacy row live.

## What the article contributes

[Davis Treybig, *Commercializing and productizing formal verification*, 7 December 2026](https://davistreybig.substack.com/p/commercializing-and-productizing) argues that deciding what matters and keeping the specification aligned with the code are often harder than checking it. His estimate of less than 0.01% adoption is conjecture. The 5% and 10% figures are hypothetical. He gives no general price or return on investment. His Blue Bottle anecdote compares months of optimization modeling with days of solving.

Existing expertise and costly failures favor aircraft, chips, blockchains, cryptography, distributed services and permissions. Payments offer clear conservation rules. For broader adoption he favors narrow problems, concrete counterexamples and useful outcomes such as faster code. For BrainFSM that means showing the shortest blocked checkout and the responsible rule.

The adoption cost includes teaching engineers to state and read proofs, paying specialists to write helper lemmas, and maintaining a second description as code changes. AI can reduce transcription work. It cannot decide which outcomes an application permits. The article's [Azure Storage example](https://zfhuang99.github.io/github%20copilot/formal%20verification/tla+/2025/05/24/ai-revolution-in-distributed-systems.html) illustrates why a rare race in a widely used protocol can justify that expense. For a simple traffic light, ordinary graph checks and a few concrete tests may suffice.

**Specification quality matters.** Inferring the requirement, translating it into logic and proving it are three separate jobs. Requiring only that coin values sum correctly misses minimum coin count. [Amazon's BenchProofer account](https://www.amazon.science/blog/benchproofer-formally-verified-coding-benchmarks-on-demand) reports that 61.4% of generated Lean specifications passed its automated audit. This measures acceptance of specifications, not a program correctness rate. The early [autoformalization study](https://arxiv.org/abs/2205.12615) concerned competition mathematics. Neither result predicts coverage for TypeScript. Require a positive witness and a mutation that fails before trusting a proposed property.

### Named methods, products and examples

The inventory below groups names from [the article](https://davistreybig.substack.com/p/commercializing-and-productizing) by role. The right column is my assessment. The author also describes combining methods, directing simulations toward behavior left outside proofs, and making the proved specification executable. The other candidate tools in the comparison above are additional options for BrainFSM.

| Role | Names and techniques | Relevance here |
| --- | --- | --- |
| Mathematical proof | Lean, Mathlib, Coq/Rocq, Isabelle, theorem proving by induction and helper lemmas, computer-checked proofs, LLM autoformalization, proof synthesis and autonomous theorem search. Fable 5, Math Inc, Axiom Math (also called Axiom), Logical Intelligence and Harmonic | Useful for a reference semantics. A proof checker cannot judge whether the requirement captures intent |
| Specification and audit | User-defined, inferred or predefined properties, generated annotations, agent harnesses and adversarial auditing. [Aretta](https://aretta.ai/) with `#aristo`, Schematic's [Quill](https://schematic.tech/quill/), Colimit, AWS BenchProofer, SWE-Bench and [Verified but Vacuous](https://arxiv.org/abs/2611.05590) | Offer named predicates and executable examples. An English description alone does not settle ambiguous behavior |
| Industrial cases | Microsoft, GitHub Copilot and Azure Storage, Datadog, Antithesis, Mergify, Tursom, Anthropic and AWS. Linked examples include NASA, Certora and Synopsys VC Formal | Transfer the properties rather than the platforms. Check agreement, validity, integrity, termination, delivery count, ordering, acknowledgment, mutual exclusion, lost updates, duplicate execution, durability, log prefixes and recovery idempotence where applicable |
| Logic and models | Exhaustive enumeration, model checking, TLA+, Alloy, FizzBee, satisfiability modulo theories (SMT), Z3, Dafny, Verus, restricted languages and Datalog | Use the least complex method that covers the property. The table above separates finite exploration from symbolic proof |
| Equivalence and translation | AI optimization plus equivalence checking, dual compilation from a domain language, [Lanyon](https://lanyon.ai/) (simulation to C and Lean), [Espresso](https://espresso.ai/how-it-works) (Snowflake SQL), [Xcelsa](https://xcelsa.ai/technology/) (RTL), Berkeley [Metalift](https://metalift.pages.dev/docs/overview/) and verified lifting through program synthesis | Compare an optimized dispatcher with a reference. These are examples of an approach, not ready-made TypeScript verifiers |
| Languages and execution | Compilers, type systems, linters, Python examples, Rust versus C and C++ at Google and Android, [Bend2](https://bend2.dev/notes/what-is-bend2/), [Lean Client](https://leanclient.app/) for Solana | One executable definition reduces drift. Replacing the runtime brings language, library and performance costs |
| Complementary tests | Assertions, example-based unit tests, agent-generated property tests with Datadog Ephyra and deterministic simulation with Antithesis | Target gaps in the finite model with real callbacks and host schedules |
| Adjacent optimization | Operations research, constrained optimization, routing, matching, packing and scheduling. Gurobi, IBM CPLEX, [FICO Xpress](https://www.fico.com/en/products/fico-xpress) (written as “FICO Express” in the article), Stanford [OptiMUS](https://arxiv.org/abs/2402.10172) and [NL4Opt](https://arxiv.org/abs/2303.08233) | These solve or formulate optimization problems. Optimizing a schedule alone gives no temporal guarantee for an FSM |

**Decision threshold.** Keep the search local while the domain closes within the chosen budget. Add a protocol model when the question depends on interleavings or fairness. Add a solver only when authors can state executable predicates in a supported fragment. Each added layer should reproduce a failure that the cheaper layer misses.
