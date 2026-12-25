# Testing and CI Checks

`@braingrid/brainfsm/testing` is the toolkit to battle-test a machine of your own, in Node CI. It has three checks: `verifyMachine` for graph defects (see [Static Graph Verification](./architecture.md#static-graph-verification)), `exploreMachine` for the defects that only the guards and updates show, and `assertCorrelatedMachines` for log correlation. This page holds the rules of the explorer and of the correlation scanner. How brainfsm tests its own core is a different toolkit, for contributors: see [How brainfsm tests itself](./architecture.md#how-brainfsm-tests-itself).

## Explore a machine over sample inputs (`exploreMachine`)

The graph check reads edges and never runs a guard. A machine can pass it and still leave an order stuck: an edge to `CAPTURED` exists, but its guard refuses every order that reached it. `exploreMachine` runs your real guards and updates. It starts from the contexts you give, tries each event with each payload sample you list, and visits every configuration (a state and a context) that these inputs reach, breadth first. It names each defect, with the shortest event sequence that gets there.

The result holds for the supplied start points and payloads, and for no others. The blocks below come from the worked example [docs/examples/payment-explore.ts](./examples/payment-explore.ts), which runs in the test suite.

<!-- example: explore payment -->

```ts
const domain = {
  // Where an order can start: a new payment. Add stored rows here.
  start: [{ ctx: { attempts: 0, amount: 0 } }],
  // One list per event declared with payload(). DECLINE, CAPTURE and TIMEOUT need none.
  payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }] },
  invariants: {
    "attempts stay in 0 to 2": ({ ctx }: { ctx: Payment }) =>
      ctx.attempts >= 0 && ctx.attempts <= 2,
  },
};

export const clean = exploreMachine(paymentMachine, domain);
// clean: { coverage: "complete", exact: true, configurations: 18, probes: 45, depth: 4, issues: [] }
```

- **`start`**: one or more start points. `state` defaults to `machine.initial`. Add stored rows here, so the search also starts from orders that are already in flight.
- **`payloads`**: one sample list per event declared with `payload()`. TypeScript refuses a missing list, and the call throws a `TypeError` on a missing or an empty list. An event with no payload needs no entry: the explorer tries each one.
- **`invariants`**: optional named rules that each visited configuration must keep.
- **`maxConfigurations`** (default `10,000`) and **`maxDepth`** (no default) bound the search. `depth` is the greatest trace length of a visited configuration.
- **`abstract`**: replaces the context in the visit key. The result then has `exact: false` and reports no absence.
- **`allow`**: `unfiredRules`, `deadlocks` and `unreachedStates` that this domain is expected to leave unused or stuck. A name the machine does not declare throws a `TypeError`.
- **`settled`**: states that are valid places to stop although they have edges out, as in `analyzeMachine`. A configuration in a settled state counts as one that can finish, so it gives no `CANNOT_FINISH`, and the search still follows its edges. A settled state with no enabled input is still a `DEADLOCK` (list it in `allow.deadlocks`). With no terminal state, `settled` changes nothing. A list that is not an array, a hole or an accessor entry throws a `TypeError`; a state the machine does not declare throws `InvalidMachineDefinitionError`.

### The issue kinds

| Kind | When | Trace |
| --- | --- | --- |
| `DEADLOCK` | A configuration that is not terminal accepts no input and no input faults there. `refused` lists the rules whose guards refused. | Yes |
| `CANNOT_FINISH` | No sequence of the domain reaches a terminal or a `settled` state. One per state, the shortest. Only for a machine with terminal states. | Yes |
| `FAULT` | A guard or an update threw or returned a value the core refuses (`GUARD_FAULT`, `UPDATE_FAULT`). One per rule. | Yes, it ends with that input |
| `INVARIANT` | A named invariant returned `false`, returned a value that is not a boolean, or threw (`cause`). One per name and state. | Yes |
| `UNSTABLE` | The same input gave two different results, or a guard or an update changed the context or the payload it got. | Yes, it ends with that input |
| `CONTEXT_NOT_PLAIN` | A context holds a value that is not plain data (`path` names it; a key longer than 1,000 characters is cut, with a count of the rest). | Yes |
| `RULE_NEVER_FIRED` | No probe took this rule of a reached state. | No |
| `STATE_NEVER_REACHED` | No configuration reached this state. | No |

A configuration that only faults gets its `FAULT`, and no `DEADLOCK` or `CANNOT_FINISH`: one defect gives one issue.

### A guard that blocks an order, and the trace that shows it

<!-- example: explore guarded -->

```ts
/** The payment machine with one more guard: a capture needs fewer than 2 declines. */
export const guardedPayment = defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [
        {
          id: "authorize",
          to: "AUTHORIZED",
          update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }),
        },
      ],
      DECLINE: [
        {
          id: "retry",
          to: "PENDING",
          guard: ({ ctx }) => ctx.attempts < 2,
          update: ({ ctx }) => ({ ...ctx, attempts: ctx.attempts + 1 }),
        },
        { id: "give-up", to: "FAILED" },
      ],
      TIMEOUT: [{ to: "FAILED" }],
    },
    AUTHORIZED: {
      CAPTURE: [{ id: "capture", to: "CAPTURED", guard: ({ ctx }) => ctx.attempts < 2 }],
    },
    CAPTURED: {},
    FAILED: {},
  },
});

export const stuck = exploreMachine(guardedPayment, domain);
// stuck.issues[0]: {
//   kind: "DEADLOCK", state: "AUTHORIZED", ctx: { attempts: 2, amount: 1 },
//   refused: ["AUTHORIZED:CAPTURE:capture"],
//   trace: { start: { state: "PENDING", ctx: { attempts: 0, amount: 0 } },
//            entries: [{ event: "DECLINE" }, { event: "DECLINE" }, { event: "AUTHORIZE", payload: { amount: 1 } }] },
// }
// stuck.issues[1] is the same DEADLOCK with amount 4200.

const [first] = stuck.issues;
export const replayed =
  first?.kind === "DEADLOCK"
    ? replay(guardedPayment, first.trace.start, [...first.trace.entries, { event: "CAPTURE" }])
    : undefined;
// replayed: { ok: false, at: 3, failure: { reason: "GUARD_BLOCKED", refused: ["AUTHORIZED:CAPTURE:capture"] }, ... }
```

Each trace is the input of `replay` from `@braingrid/brainfsm/flow`: paste `trace.start` and `trace.entries` into a unit test, and it becomes a fixture that fails until you fix the machine.

### Fail the build: the `explore` option of `verifyMachine`

<!-- example: verify with explore -->

```ts
// In CI, call it at the top level: a thrown MachineVerificationError fails the run.
// The payment machine passes, so this line throws nothing:
verifyMachine(paymentMachine, { explore: domain });
// The guarded machine throws, with this message:
export const verifyPayment = () => verifyMachine(guardedPayment, { explore: domain });
// [payment] DEADLOCK in "AUTHORIZED" with {"amount":1,"attempts":2}: no input of the domain is accepted (refused: AUTHORIZED:CAPTURE:capture)
//    start: PENDING {"amount":0,"attempts":0}
//    1. DECLINE
//    2. DECLINE
//    3. AUTHORIZE {"amount":1}
// DEADLOCK in "AUTHORIZED" with {"amount":4200,"attempts":2}: ...
```

`verifyMachine` with `explore` runs the graph check, then the exploration. Pass `settled` at the top level: both checks use that one list, and a `settled` inside `explore` throws `InvalidMachineDefinitionError` "pass settled at the top level" (TypeScript refuses it too). Pass `explore` in an options value whose type shows it: a variable typed as `VerifyMachineOptions` hides `explore` from TypeScript, and the result type then has no `exploration`. It throws one `MachineVerificationError`: `violations` holds the graph violations, `exploration` holds the whole result, and the message lists the violations, then each issue with its trace, one line per entry. It also throws when the default `maxConfigurations` stopped the search, because a domain larger than you expect is not a pass. Set `maxConfigurations` to choose the bound: when that limit stops the search and no issue is found, the call returns a result with `coverage: "bounded"`. When you set only `maxDepth`, the default `maxConfigurations` still applies: the call returns a bounded result when the depth stops the search first, and throws when the default limit stops it first.

### What a result means

- **`coverage: "complete"`** means the search left out no configuration that a probe reached. Only with `coverage: "complete"` and `exact: true` does an empty issue list show that this domain has no such defect, and only then does the explorer report `CANNOT_FINISH`, `RULE_NEVER_FIRED` and `STATE_NEVER_REACHED`. With `abstract`, two configurations can share a key, so a complete search can still miss a defect.
- **`coverage: "bounded"`** means a limit, a context that is not plain data, or an `UNSTABLE` guard left a configuration out. Every `DEADLOCK`, `INVARIANT`, `CANNOT_FINISH` and `FAULT` in the list is still real, and its trace replays to it. An `UNSTABLE` trace leads to the input that gave two outcomes, but a replay of it can give one outcome, because the guard or the update is not pure.
- **The library owns the visit key.** It encodes the state and the whole context in one canonical form: key order does not matter, `-0` and `0` are different, and two equal objects are one value. So `exact` means equal plain data. A guard, an update, an invariant or `abstract` that reads key order, object identity, the prototype, the internal slots (such as a `Date` whose prototype was changed), the property attributes or the extensibility of a value, or that changes a value it gets, is outside what `exact` means and what a replayed trace shows. A change to a value that is not plain data cannot be compared. A proxy's traps, a nested exploration on the same values, and a promise from another realm or with a `constructor` getter are your own code, also when an error message formats the value.
- **Plain data** is a string, a finite number, a boolean, `null`, a dense array of plain data, or an object with the prototype `Object.prototype` or `null` whose own enumerable data properties are plain data, with no cycle. `NaN`, `undefined`, a class instance, a getter and a cycle are `CONTEXT_NOT_PLAIN`. An object whose own `constructor` is locked (neither writable nor configurable) to a value that is not an object is not plain data either: it can be a native promise. If a guard, an update, an invariant or `abstract` returns a rejected promise whose own `constructor` is locked to a value that is not an object, no code can attach a handler to it. The explorer reports the promise, and Node still raises the unhandled rejection. The same holds when that `constructor` is an object whose `Symbol.species` is locked to a value that is not a constructor; when that species can take a stand-in, the explorer handles the promise.
- **Stability.** The explorer samples purity; it does not check every run. On the first success, the first refusal, the first guard fault and the first update fault of each rule, the probe runs two times; other probes run once. Keep guards and updates pure: a clock, a random value or a change to the context breaks every result. When the two runs differ, the explorer reports `UNSTABLE` with the first rule of the probe, and a guard that runs only on a later probe can change with no report. A guard that the core runs but does not name in the result (an earlier branch that returned `false`) gets no second run of its own.
- **Rule coverage shows a thin domain.** A clean result with a `RULE_NEVER_FIRED` says that your samples never reach that branch. Add a sample that does, or list the rule in `allow.unfiredRules`.
- **Cost.** The search keeps one parent link per configuration and builds a trace only for a reported issue, so its time and memory grow with the number of configurations and probes. The limits do not bound the size of each context and payload (a context that shares objects can expand to a large canonical form), the number of branches, invariants and starts, the size of the machine, the size of the `allow` lists, or the length of the traces the result returns. One canonical form stops at 10,000,000 steps with a `RangeError`, so a context that shares objects cannot hang the search.
- **Traces.** Each issue that has a trace holds the whole event sequence from its start, so the total size of the returned traces grows with the number of issues and their depth. Set `maxDepth` to keep traces short.
- `exploreMachine` never logs, never calls `correlate` and reads no clock. Its result, each issue and each trace are frozen. It does not copy or freeze your contexts and payloads. One exception: after a probe that runs two times, the search goes on with a copy of the next context of the first run, because the second run can change the object the first returned. The copy keeps the prototypes, the attributes of each key, the sharing of objects and the frozen, sealed or non-extensible state of the value, so a guard that reads that state sees the same. An issue past that point can hold the copy.

## Battle-test with generated inputs (`replayGenerated`, `exploreGenerated`)

`replayGenerated` and `exploreGenerated` take fast-check arbitraries for the payloads of your machine, generate the cases, and run `replay` or `exploreMachine` on each one. On a failure they give the event sequence that leads to it, as a trace that `replay` reproduces. fast-check is your own package: add it to the development dependencies of your app (`pnpm add -D fast-check`) and pass its namespace as `fc`. brainfsm lists it as an optional peer dependency and never loads it. The blocks below come from the worked example [docs/examples/stock-generated.ts](./examples/stock-generated.ts), which runs in the test suite.

The stock of the example holds up to 10 items. `RESERVE` takes items that are on hand, `CANCEL` frees them, and the invariant says that the stock never reserves more than it holds. Give one arbitrary for each event that takes a payload:

<!-- example: stock machine -->

```ts
/** The most items the stock holds. */
const CAPACITY = 10;

export const stock = defineMachine({
  name: "stock",
  context: context<Stock>(),
  events: {
    RESTOCK: payload<{ qty: number }>(),
    RESERVE: payload<{ qty: number }>(),
    CANCEL: null,
    CLOSE: null,
  },
  initial: "OPEN",
  terminal: ["CLOSED"],
  transitions: {
    OPEN: {
      RESTOCK: [
        {
          id: "restock",
          to: "OPEN",
          guard: ({ ctx, payload: p }) => ctx.onHand + p.qty <= CAPACITY,
          update: ({ ctx, payload: p }) => ({ ...ctx, onHand: ctx.onHand + p.qty }),
        },
      ],
      RESERVE: [
        {
          id: "reserve",
          to: "OPEN",
          guard: ({ ctx, payload: p }) => ctx.reserved + p.qty <= ctx.onHand,
          update: ({ ctx, payload: p }) => ({ ...ctx, reserved: ctx.reserved + p.qty }),
        },
      ],
      CANCEL: [{ id: "cancel", to: "OPEN", update: ({ ctx }) => ({ ...ctx, reserved: 0 }) }],
      CLOSE: [{ id: "close", to: "CLOSED", guard: ({ ctx }) => ctx.reserved === 0 }],
    },
    CLOSED: {},
  },
});

/** The rule the stock keeps at every point. */
export const invariants = {
  "reserved never exceeds onHand": ({ ctx }: { ctx: Stock }) => ctx.reserved <= ctx.onHand,
};

/** Any quantity from 1 to 5, for each event that takes one. */
export const payloads = {
  RESTOCK: fc.record({ qty: fc.integer({ min: 1, max: 5 }) }),
  RESERVE: fc.record({ qty: fc.integer({ min: 1, max: 5 }) }),
};

/** The start of each history: an open stock with nothing on hand. */
const empty = { state: "OPEN" as const, ctx: { onHand: 0, reserved: 0 } };
```

### Replay generated histories

`replayGenerated` generates histories of 0 to `maxEvents` entries (default 10, at most 100) over the events of the machine, or over the `events` you list, and replays each one from `start`. It checks each invariant at the start and after each entry that applies. A history that the machine refuses part way (`NO_TRANSITION`, `GUARD_BLOCKED`, `MISSING_PAYLOAD`, `UNKNOWN_EVENT`, `INVALID_ENTRY`) ends at the refused entry and passes. A broken invariant fails the case as `INVARIANT`, and a guard or an update that throws fails it as `FAULT`:

<!-- example: replay generated histories -->

```ts
// 200 histories of up to 10 events each, from an empty stock. Each one stops at its first
// refused event, and the invariant holds at every point.
export const passed = await replayGenerated(stock, {
  fc,
  start: empty,
  payloads,
  invariants,
  numRuns: 200,
  seed: 42,
});
// passed: { ok: true, runs: 200, seed: 42 }
```

### The shortest failing history

On a failure, fast-check shrinks the case. The helper keeps the kind of the first failure, and its invariant name or its reason and rule, through the shrink, so a smaller case that fails another way does not replace it. Then it searches breadth first, from the start of the shrunk case and over its distinct entries, for the shortest sequence that fails the same way and passes no other failure on its way. `shortest: true` says that this search finished, and `inputs` lists the entries it used:

<!-- example: the shortest failing history -->

```ts
// leakyStock is the same stock with the RESERVE guard `p.qty <= ctx.onHand`: it forgets what is
// already reserved, so a second RESERVE can take an item that a first one holds.
export const leaked = await replayGenerated(leakyStock, {
  fc,
  start: empty,
  payloads,
  invariants,
  numRuns: 200,
  seed: 42,
});
// leaked.ok: false, leaked.shortest: true
// leaked.issue.kind: "INVARIANT", leaked.issue.name: "reserved never exceeds onHand"
// leaked.issue.trace.entries: RESTOCK { qty: 1 }, RESERVE { qty: 1 }, RESERVE { qty: 1 }
// In a test: expect(leaked.ok, leaked.ok ? "" : leaked.message).toBe(true)
```

- **Shortest in the shrunk case.** The search tries the start and the distinct entries of the shrunk case, not every possible payload. Two entries, or two contexts, with equal plain data are one, as in the visit key of `exploreMachine` ([What a result means](#what-a-result-means)). So `shortest: true` holds under equal plain data: a guard that reads key order or object identity can make the search miss a shorter trace.
- **`shortest: false`** means the search stopped: at 10,000 configurations, at a context or an entry that is not plain data, at a value too large for the canonical form, or with no failure of the same kind. The trace is then the shrunk history, cut after its failing entry, and it still replays to the issue.
- **`entry`.** Pass an arbitrary of whole entries in place of `events` and `payloads` to choose the mix of events yourself.
- **`start`.** Pass one start point, or an arbitrary of start points, for example to generate the rows that your app stores. A start with no `state` starts at `machine.initial`.
- **Invariants and faults only.** A deadlock belongs to a configuration, not to a history: `exploreGenerated` reports it, or you write it as an invariant with `machine.validEvents`.

### Explore generated domains

`exploreGenerated` generates, for each payload event, a list of 1 to `samples` payloads (default 3, at most 100), and runs `exploreMachine` on each domain with your `start` list, or an arbitrary of start lists, and the explorer options `invariants`, `allow`, `settled`, `maxConfigurations` and `maxDepth`. A domain fails on a defect: `DEADLOCK`, `CANNOT_FINISH`, `INVARIANT`, `FAULT`, `UNSTABLE` or `CONTEXT_NOT_PLAIN`. A coverage gap (`RULE_NEVER_FIRED`, `STATE_NEVER_REACHED`) and `coverage: "bounded"` do not fail a domain, because a small random domain leaves rules unused by design. The report holds the shrunk domain and its defect, and the trace is the breadth-first shortest in that domain:

<!-- example: explore generated domains -->

```ts
// 30 domains: each holds 1 to 3 quantities per event and the empty stock as its start point.
export const explored = await exploreGenerated(stock, {
  fc,
  start: [empty],
  payloads,
  invariants,
  numRuns: 30,
  seed: 42,
});
// explored: { ok: true, runs: 30, seed: 42 }

export const leakyDomain = await exploreGenerated(leakyStock, {
  fc,
  start: [empty],
  payloads,
  invariants,
  numRuns: 30,
  seed: 42,
});
// leakyDomain.issue.kind: "INVARIANT", with the shortest trace in its shrunk domain
// leakyDomain.domain.payloads: one RESTOCK quantity and one RESERVE quantity
```

### The report

- `{ ok: true, runs, seed }` when every case passed. `runs` equals `numRuns`: default 100 for `replayGenerated` and 20 for `exploreGenerated`.
- `{ ok: false, runs, seed, issue, message }` on a failure. `runs` counts the cases that ran through the first failure, not the shrink attempts. `issue` is an issue of `exploreMachine`, with its trace. `replayGenerated` adds `shortest` and, when it is true, `inputs`; `exploreGenerated` adds `domain`. `message` names the issue, the seed and each entry of the trace, so a test can print it.
- **Fix the seed in CI** (`seed`). Without one, the helper picks a seed and returns it in the report, so you can run the same cases again.
- **Exactly your cases.** The helper passes `seed`, `numRuns` and an empty `examples` list to `fc.assert`, so a global fast-check setting adds no case.
- **Errors.** A malformed option rejects the call with a `TypeError` or a `RangeError` that names it, before a case runs. An error that `exploreMachine` throws for a generated domain, such as an empty generated start list, rejects the call as the same object.
- Guards, updates and invariants stay synchronous, as in the core.

## Generate the inputs with fast-check

`exploreMachine` checks the samples you list, and no others. `replayGenerated` and `exploreGenerated` ([above](#battle-test-with-generated-inputs-replaygenerated-exploregenerated)) generate the events, the payloads and the start points for you and give the shortest failing trace. For a property of your own, generate the cases in your own tests with [fast-check](https://fast-check.dev), and run each case through `replay` or `exploreMachine`, as below. brainfsm calls fast-check only through the `fc` you pass to the helpers: add it to the development dependencies of your app (`pnpm add -D fast-check`). The blocks below come from the worked example [docs/examples/payment-generated.ts](./examples/payment-generated.ts), which runs in the test suite.

Generate histories of stored events, in any order, and replay each one. `replay` stops at the first event the machine refuses, so a history that is not valid still tests the state it reaches:

<!-- example: generate events -->

```ts
/** Any one stored event of a payment, with any amount from 1 to 1,000,000. */
const entry: fc.Arbitrary<ReplayEntry<typeof paymentMachine>> = fc.oneof(
  fc.constant({ event: "DECLINE" as const }),
  fc.constant({ event: "CAPTURE" as const }),
  fc.constant({ event: "TIMEOUT" as const }),
  fc.record({
    event: fc.constant("AUTHORIZE" as const),
    payload: fc.record({ amount: fc.integer({ min: 1, max: 1_000_000 }) }),
  }),
);
/** A history of up to 8 events, in any order, valid or not. */
const history = fc.array(entry, { maxLength: 8 });
const fresh = { state: "PENDING" as const, ctx: { attempts: 0, amount: 0 } };

// Each history stops at its first refused event, and the payment it leaves keeps the rule.
await fc.assert(
  fc.property(history, (events) => {
    const end = replay(paymentMachine, fresh, events);
    return end.ctx.attempts >= 0 && end.ctx.attempts <= 2;
  }),
  { numRuns: 500, seed: 42 },
);
// passes: 500 generated histories, no counterexample
```

When a property fails, fast-check shrinks the case to a short one before it reports it. Here the property says that a payment that reaches `AUTHORIZED` can still be captured, and the guarded machine of [A guard that blocks an order](#a-guard-that-blocks-an-order-and-the-trace-that-shows-it) breaks it:

<!-- example: shrink a stuck payment -->

```ts
/** The property: a payment that reaches AUTHORIZED can still be captured. */
const canCapture = fc.property(history, (events) => {
  const end = replay(guardedPayment, fresh, events);
  return !end.ok || end.state !== "AUTHORIZED" || guardedPayment.can(end.state, "CAPTURE", end.ctx);
});

// In a test, await fc.assert(canCapture): the test fails with the shrunk counterexample. Here the
// file catches the error, so it can show the message.
let report = "";
try {
  await fc.assert(canCapture, { numRuns: 1000, seed: 42 });
} catch (err) {
  report = err instanceof Error ? err.message : String(err);
}
export const shrunk = report;
// shrunk: Property failed after 720 tests (seed 42), shrunk to the three events that strand it:
// Counterexample: [[{"event":"DECLINE"},{"event":"DECLINE"},{"event":"AUTHORIZE","payload":{"amount":1}}]]
```

Generate the domain of `exploreMachine`: the payload samples and the start rows. Each generated case is one full search, so keep each list short and the run count low:

<!-- example: generate the explorer's inputs -->

```ts
/** Up to 4 amounts, and a start row at 0 or 1 attempts (a start at 2 leaves the retry rule unused). */
const domainInputs = fc.record({
  amounts: fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 1, maxLength: 4 }),
  attempts: fc.integer({ min: 0, max: 1 }),
});

// Each generated domain explores complete and clean: no deadlock, no fault, no broken invariant.
await fc.assert(
  fc.property(domainInputs, ({ amounts, attempts }) => {
    const result = exploreMachine(paymentMachine, {
      start: [{ ctx: { attempts, amount: 0 } }],
      payloads: { AUTHORIZE: amounts.map((amount) => ({ amount })) },
      invariants: {
        "attempts stay in 0 to 2": ({ ctx }: { ctx: Payment }) =>
          ctx.attempts >= 0 && ctx.attempts <= 2,
      },
    });
    return result.coverage === "complete" && result.exact && result.issues.length === 0;
  }),
  { numRuns: 50, seed: 42 },
);
// passes: 50 generated domains, each complete and exact with no issue
```

- **Fix the seed in CI** (`seed`), so a failure gives the same counterexample on each run, or leave it out and read the seed from the failure message. To run one failing case again, pass its `seed` and `path` to `fc.assert`.
- **Await `fc.assert`.** In fast-check 5 it returns a promise, and a failure rejects it.
- **Keep the samples in range.** A generated start row that no real row can hold gives issues that are not defects of the machine. In the example a start at 2 attempts leaves the retry rule unused, so the generator stops at 1.
- **A generated case is still a sample.** A passing property shows that the property held for every generated case, not that no case breaks it.

## Correlation Scanner Rules

- **Machine module root**: point `assertCorrelatedMachines({ rootDir, include, exclude })` at your dedicated machine directory (such as `src/machines`, scanning `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and `.cjs` by default; non-glob file paths in `exclude` include the file extension, such as `"lib/i18n.ts"` or `"**/i18n.ts"`) so static reflection and dynamic-import anti-evasion checks audit first-party machine modules, reachable local/workspace helpers, and direct `brainfsm` wrapper exports without flagging unrelated UI components (third-party `node_modules` internals are outside static source-scan scope; pass `exclude` to skip custom dynamic plugins).
- **TypeScript and JSX sources need `typescript`**: the scanner audits the JavaScript that runtimes execute, so it compiles `.ts`, `.tsx`, `.mts`, `.cts`, and `.jsx` files (and `.js` files that contain JSX) with the optional `typescript` peer (`>= 5.4`) resolvable from the working directory, auditing the classic, automatic, and development JSX transforms plus every `jsxFactory`, `jsxFragmentFactory`, and `jsxImportSource` in every `tsconfig.json` or `jsconfig.json` chain in or above the scanned tree and above the file (package `extends` reads every `exports` and `tsconfig` target, and targets that disagree on `paths` or `baseUrl` fail closed). Only an exact `.json` import is treated as data; every other asset import (`.txt`, `.css`, `.md`, and others) is audited as source, because a CommonJS build runs it as JavaScript. A file with JSX and a `@jsx` pragma in any comment, a `.js` file that parses neither as plain JavaScript nor as JSX, a file reached through a name (specifier, alias, `imports`, `exports`, or `main`) or realpath whose extension disagrees with the file on disk, and an unresolved, circular, or over-deep (`> 32`) `extends` chain fail closed. Without it, or when TypeScript reports a syntax error, each TypeScript or `.jsx` file fails closed with a `<typescript>` offence. The core `brainfsm` and `@braingrid/brainfsm/runner` entrypoints keep `0` runtime dependencies.
- **Scanner scope**: the scanner reads the configs that TypeScript reads. It does not read build-tool JSX or loader settings outside them (Vite, webpack, Babel, or esbuild options in code), configs with other names passed by flag (`tsc -p tsconfig.build.json`), configs outside the scanned tree that include files inside it, or third-party `node_modules` packages. Keep correlation-audited machines in a tree whose build uses `tsconfig.json` or `jsconfig.json` for JSX settings.
- **Projection exports**: author projections as top-level exports (`export const correlateX = (ctx: Ctx) => ({ ... })`, `export function correlateX(ctx: Ctx) { return { ... }; }`, or `export const correlateX = function (ctx: Ctx) { return { ... }; }` in ESM/TypeScript, and `const correlateX = ...; export = { correlateX, ... }` in `.cts` under `verbatimModuleSyntax`).
