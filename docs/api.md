# API Reference

The [README](../README.md#api-summary) lists the functions most apps call. This page lists every export.

## Exports by Entrypoint

| Subpath | Runtime Exports & Key Types |
| --- | --- |
| `@braingrid/brainfsm` | `defineMachine`, `context`, `payload`, `PROTECTED_KEYS`, `MAX_CORRELATION_KEYS`, `safeCorrelate`, `BrainFsmError`, `InvalidMachineDefinitionError`, `InvalidRunnerConfigError`, `NoTransitionError`, `GuardBlockedError`, `GuardFaultError`, `UpdateFaultError`, `MissingPayloadError`, `UnknownStateError`, `UnknownEventError`, `RunnerAttemptError`, `EntityNotFoundError`, `TransitionConflictError`, `OwnershipLostError`, `EffectsFailedError`, `MachineVerificationError`, `MachineCorrelationError`; types `Machine`, `MachineBase`, `AnyMachine`, `MachineConfig`, `CorrelationObject`, `SharedTransitionBlock`, `TransitionBranch`, `EffectEntry`, `EffectIntent`, `PlainData`, `GuardInput`, `ContextMarker`, `PayloadMarker`, `EventsRecord`, `EventPayload`, `EventPayloadTag`, `IntersectEventPayloads`, `PayloadArgs`, `MachineState`, `MachineEvent`, `MachineCtx`, `MachineEffect`, `MachineTerminal`, `MachineEventsMap`, `TransitionResult`, `TransitionSuccess`, `TransitionFailure`, `TransitionFailureReason`, `CorrelationPrimitive`, `ProtectedCorrelationKey`, `BrainFsmErrorCode`, `EffectFailure`, `GraphViolation`, `CorrelationOffenceRecord` |
| `@braingrid/brainfsm/runner` | `createRunner`, `MAX_RUNNER_ATTEMPTS`, `BrainFsmError`, `RunnerAttemptError`, `EntityNotFoundError`, `TransitionConflictError`, `OwnershipLostError`, `EffectsFailedError`, `InvalidRunnerConfigError`, `NoTransitionError`, `GuardBlockedError`, `GuardFaultError`, `UpdateFaultError`, `MissingPayloadError`, `UnknownStateError`, `UnknownEventError`; types `AdapterFor`, `EffectsFor`, `BrainFsmAdapter`, `LoadedSnapshot`, `CasWriteResult`, `Runner`, `RunnerConfig`, `DispatchOptions`, `DispatchOptionArgs`, `NonPromiseDeferReturn`, `DispatchResult`, `DispatchSuccess`, `DispatchFailure`, `DispatchFailureReason`, `EffectHandler`, `EffectFailure`, `FsmLogger`, `BrainFsmErrorCode` |
| `@braingrid/brainfsm/testing` | `analyzeMachine`, `verifyMachine`, `exploreMachine`, `replayGenerated`, `exploreGenerated`, `lexTypeScriptNonCode`, `scanCorrelatedMachines`, `scanCorrelatedMachinesInSource`, `assertCorrelatedMachines`, `BrainFsmError`, `MachineVerificationError`, `MachineCorrelationError`; types `MachineAnalysis`, `VerifyMachineOptions`, `VerifyAndExploreOptions`, `ExploreOptions`, `ExplorePoint`, `PayloadDomain`, `ExploreAllow`, `ExploreTrace`, `ExploreIssue`, `Exploration`, `ReplayGeneratedOptions`, `ExploreGeneratedOptions`, `GeneratedReport`, `GeneratedIssue`, `StartPoint`, `PayloadArbitraries`, `ArbitraryLike`, `FastCheckLike`, `GraphViolation`, `CorrelatedMachinesOptions`, `CorrelatedMachinesSummary`, `CorrelatedMachinesScanReport`, `CorrelationOffenceRecord`, `LexResult`, `LexedSpan`, `BrainFsmErrorCode` |
| `@braingrid/brainfsm/mermaid` | `inspectGraph`, `toMermaid`; types `GraphSnapshot`, `GraphEdge`, `MermaidOptions`, `MermaidDirection` |
| `@braingrid/brainfsm/flow` | `replay`, `subject`, `transitionAll`, `deadlines`; types `ReplayEntry`, `ReplayFailure`, `ReplayResult`, `ReplayStep`, `Subject`, `TransitionAllResult`, `Deadline`, `DeadlineRecord`, `DeadlineTable` |

## Usage Notes

- **Error codes.** Every `BrainFsmError` subclass has a stable `err.code` string (`BrainFsmErrorCode`) next to `instanceof`. When a mixed ESM and CJS build loads two copies of the package, `instanceof` can fail, so check the code: `typeof err === "object" && err !== null && "code" in err`, then compare `err.code === "TRANSITION_CONFLICT"` or `err.code === "EFFECTS_FAILED"`.
- **Events that need a payload.** `machine.validEvents(state, ctx)` runs context-only guards and keeps events declared with `payload<T>()` in the list, because their payload is not known yet. Once you have the payload, call `machine.can(state, event, ctx, eventPayload)`. To throw the error class of the reason (see [Results, Reasons, and Rules](#results-reasons-and-rules)) instead of getting a result object, call `machine.assert(state, event, ctx, eventPayload)`.
- **Typing adapters and effects.** Type adapters with `AdapterFor<typeof machine, Key, Token, Row>` and effect handler maps with `EffectsFor<typeof machine, Key, Row, Token>`. An `EffectHandler` gets `payload: undefined` for events declared as `null`, and its own `intent` and the replaced `token`. Use `CorrelationObject` to annotate a `correlate` return type.
- **Host fields for one dispatch (`logContext`).** `runner.dispatch(key, event, { logContext })` adds the fields of `logContext` to each log line of that call: the warnings, the errors and `Transition committed`, inline or through `deferEffects`. Use it for what the caller knows and the context does not, such as `{ organizationId, requestId }`: protected keys are allowed here, because the host supplies them. The runner reads `logContext` one time, when the call starts, with the limits of `correlate`: at most 32 own data fields whose value is a string, a finite number, a boolean or `null`. A field named like a runner field (`from`, `event`, `to`, `machineName`, `attempts`, `effects`, `error`, `effect`, `rule`, `branch`) is dropped, so the runner's value always wins, and a `logContext` field wins over a `correlate` field of the same name. A `logContext` that is `null`, an array, not an object, an instance of a class, or an object of another realm throws `InvalidRunnerConfigError` before the row is read: pass an object literal or an `Object.create(null)` record. One runner serves every request: there is no need for a runner per request.
- **Declaration files.** Every entrypoint ships `.d.mts` (ESM) and `.d.cts` (CJS) declarations for `moduleResolution` `"bundler"`, `"nodenext"`, or `"node16"`.
- **Old database states.** `verifyMachine(machine, { allowUnreachable })` accepts historical states that no transition reaches from `initial`. It still flags any reachable state that cannot finish.
- **States that are valid ends (`settled`).** `verifyMachine(machine, { settled: ["CONFIRMED"] })` and `analyzeMachine` count each listed state as a valid end for the trap check, while the state keeps its outgoing edges: a confirmed order that can still be cancelled passes with no fake terminal step. With terminal states, a state that reaches a settled state is not a trap; with none, a settled state needs no edge to another state. The reachable states and the other checks stay the same. `settled` is checked as `allowUnreachable` is: a value that is not an array, or a state the machine does not declare, throws `InvalidMachineDefinitionError`. `exploreMachine` takes the same `settled` list for its `CANNOT_FINISH` check; with `verifyMachine` and `explore`, pass it at the top level only.

## Results, Reasons, and Rules

Each call to `transition` returns one result. A success names the branch rule that decided it. A
failure names one reason, so you can tell a refusal by your rules from a fault in your code or
data.

| `reason` | When | `assert` throws |
| --- | --- | --- |
| `UNKNOWN_STATE` | The state is not declared. Checked first. | `UnknownStateError` |
| `UNKNOWN_EVENT` | The state is declared and the event is not. | `UnknownEventError` |
| `NO_TRANSITION` | Both are declared and the cell has no edge. | `NoTransitionError` |
| `MISSING_PAYLOAD` | The event is declared with `payload()` and the payload is `undefined`. No guard runs. | `MissingPayloadError` |
| `GUARD_FAULT` | A guard threw, or returned a value that is not a boolean. No later branch runs. The result holds `cause`, `rule` and `branch`. | `GuardFaultError` |
| `UPDATE_FAULT` | The branch `update` threw, returned `undefined` or returned a promise. No later branch runs. The result holds `cause`, `rule` and `branch`. | `UpdateFaultError` |
| `GUARD_BLOCKED` | Each branch has a guard and each guard returned `false`. The result lists the `refused` rules. | `GuardBlockedError` |

The core checks in this order: state, event, edge, payload, guards, then the `update` of the branch that passed. A success of a branch with no `update` returns one frozen
object per branch (a success with `nextCtx` is built per call), and a `NO_TRANSITION`, `MISSING_PAYLOAD` or `GUARD_BLOCKED` result returns one
frozen object per cell, the same object on every call. An
`UNKNOWN_STATE`, `UNKNOWN_EVENT`, `GUARD_FAULT` or `UPDATE_FAULT` result is built per call and frozen at its top
level; its `cause` is the thrown value itself.

**Rule ids.** Each branch has the rule id `<from>:<event>:<id>` when it declares `id`, and
`<from>:<event>:<index>` when it does not. A `\` or `:` inside a state or event name is written as
`\\` or `\:`, so two branches never share a rule id. A branch `id` is 1 to 64 ASCII characters: a
letter or `_` first, then letters, digits, `_`, `.` or `-`. Name a branch with `id` to keep its
rule id when you reorder the branches. The same rule shows on successes, on `GUARD_FAULT`, in
`refused`, on `inspectGraph` edges, on `dispatch` results and in the `Transition committed` log.

**Effect intents.** List an effect as a tag, or as `{ type, data }` with plain data (strings,
finite numbers, booleans, `null`, dense arrays and plain objects of these, with no cycle).
`defineMachine` copies the data and freezes the copy. A success keeps `effects` as the list of tags and adds `intents`:
one `{ type, id, data? }` per entry, where `id` is `<rule>#<position>`. The runner passes
`intents` to `compareAndSet`, so the adapter can write an outbox in the same transaction, and
calls each handler once per intent with its `intent` and the `token` that the write replaced.

The examples below use one order and payment machine. They come from
[`examples/order-workflow.ts`](./examples/order-workflow.ts), which the test suite runs. Apps
import from `@braingrid/brainfsm` and `@braingrid/brainfsm/runner`.

<!-- example: order machine -->

```ts
export const orderMachine = defineMachine({
  name: "order",
  context: context<Order>(),
  events: { PAY: payload<Payment>(), CANCEL: null },
  initial: "PLACED",
  terminal: ["CANCELLED"],
  transitions: {
    PLACED: {
      PAY: [
        {
          id: "card",
          to: "PAID",
          guard: ({ payload: p }) => p.method === "card" && cardApproved(p),
          effects: [{ type: "SEND_RECEIPT", data: { template: "receipt" } }],
        },
        {
          id: "invoice",
          to: "PAID",
          guard: ({ ctx, payload: p }) => p.method === "invoice" && ctx.creditApproved,
          effects: [{ type: "SEND_RECEIPT", data: { template: "invoice" } }],
        },
      ],
      CANCEL: [{ to: "CANCELLED" }],
    },
    PAID: { CANCEL: [{ to: "CANCELLED", effects: ["REFUND"] }] },
    CANCELLED: {},
  },
});
```

### A success names its rule (`rule`)

<!-- example: rule on success -->

```ts
export const paid = orderMachine.transition("PLACED", "PAY", order, {
  method: "card",
  authorization: "approved",
});
// paid: { ok: true, to: "PAID", rule: "PLACED:PAY:card", ... }
```

### A refusal lists the rules it evaluated (`refused`)

<!-- example: refused -->

```ts
export const declined = orderMachine.transition("PLACED", "PAY", order, {
  method: "card",
  authorization: "declined",
});
// declined: { ok: false, reason: "GUARD_BLOCKED", refused: ["PLACED:PAY:card", "PLACED:PAY:invoice"] }
```

### A crashing guard is a fault, not a refusal (`GUARD_FAULT`)

<!-- example: GUARD_FAULT -->

```ts
export const fault = orderMachine.transition("PLACED", "PAY", order, {
  method: "card",
  authorization: "unavailable",
});
// fault: { ok: false, reason: "GUARD_FAULT", rule: "PLACED:PAY:card", branch: 0, cause: Error("card service down") }
// The invoice branch did not run: a fault is never a refusal.
```

### A payload event without its payload (`MISSING_PAYLOAD`)

<!-- example: MISSING_PAYLOAD -->

```ts
const body: { payment?: Payment } = JSON.parse("{}");
export const missing = orderMachine.transition("PLACED", "PAY", order, body.payment as Payment);
// missing: { ok: false, reason: "MISSING_PAYLOAD" }, and no guard ran
```

### A stored state the machine does not declare (`UNKNOWN_STATE`)

<!-- example: UNKNOWN_STATE -->

```ts
const storedRow = { status: "LOST" };
export const unknownState = orderMachine.transition(
  storedRow.status as OrderState,
  "CANCEL",
  order,
);
// unknownState: { ok: false, reason: "UNKNOWN_STATE", from: "LOST" }
```

### An event the machine does not declare (`UNKNOWN_EVENT`)

<!-- example: UNKNOWN_EVENT -->

```ts
const requested = "REFUND_ALL";
export const unknownEvent = orderMachine.transition("PLACED", requested as "CANCEL", order);
// unknownEvent: { ok: false, reason: "UNKNOWN_EVENT", event: "REFUND_ALL" }
```

### Effects as typed intents (`intents`)

<!-- example: intents -->

```ts
export const intents = paid.ok ? paid.intents : [];
// intents: [{ type: "SEND_RECEIPT", id: "PLACED:PAY:card#0", data: { template: "receipt" } }]
```

### The error classes of `assert`

`assert` throws one error class for each reason. `dispatchOrThrow` of the runner throws the same
class for the same reason.

<!-- example: error classes -->

```ts
const errorName = (call: () => unknown): string => {
  try {
    call();
    return "none";
  } catch (err) {
    return err instanceof Error ? err.name : "unknown";
  }
};
export const assertErrors = [
  errorName(() =>
    orderMachine.assert("PLACED", "PAY", order, { method: "card", authorization: "unavailable" }),
  ),
  errorName(() => orderMachine.assert("PLACED", "PAY", order, body.payment as Payment)),
  errorName(() => orderMachine.assert(storedRow.status as OrderState, "CANCEL", order)),
  errorName(() => orderMachine.assert("PLACED", requested as "CANCEL", order)),
];
// assertErrors: ["GuardFaultError", "MissingPayloadError", "UnknownStateError", "UnknownEventError"]
```

### The graph names the same rules (`inspectGraph`)

<!-- example: inspectGraph rule -->

```ts
export const paidByCard = inspectGraph(orderMachine).edges.find(
  (edge) => edge.from === "PLACED" && edge.to === "PAID" && edge.event === "PAY",
);
// paidByCard: { from: "PLACED", to: "PAID", event: "PAY", rule: "PLACED:PAY:card", ... }
```

### An outbox in the same write (`intents` in `compareAndSet`)

Key each outbox row on the machine name, the entity key, the replaced token and the intent id.
Encode the tuple injectively: for an entity key of several parts, put each part in the array, as
`JSON.stringify([machine.name, tenantId, orderId, token, intent.id])` does below. The machine name
keeps two machines apart that reach the same rule id at the same token. Each handler gets the same
`key`, `token` and `intent`, so it builds the same outbox key. The outbox key is the same for each
delivery of one commit and differs between commits, as long as the adapter never reuses a token
for an entity.

<!-- example: intents in compareAndSet -->

```ts
const adapter = {
  async load(key: OrderKey) {
    const row = db.orders.get(rowId(key));
    return row ? { state: row.status, ctx: row.order, token: String(row.version), row } : null;
  },
  async compareAndSet(input: {
    key: OrderKey;
    from: OrderState;
    to: OrderState;
    token: string | undefined;
    intents: readonly { type: string; id: string; data?: unknown }[];
  }) {
    // One transaction: the status write and the outbox rows commit together, or neither does.
    const row = db.orders.get(rowId(input.key));
    if (!row || row.status !== input.from || String(row.version) !== input.token) {
      return { applied: false as const };
    }
    const next = { ...row, status: input.to, version: row.version + 1 };
    db.orders.set(rowId(input.key), next);
    for (const intent of input.intents) {
      // The same key for each delivery of one commit: an injective encoding of the whole tuple,
      // machine name and tenant included.
      const { tenantId, orderId } = input.key;
      const outboxKey = [orderMachine.name, tenantId, orderId, input.token, intent.id];
      db.outbox.set(JSON.stringify(outboxKey), intent);
    }
    return { applied: true as const, row: next };
  },
};
// outbox key: ["order","kernos","order-17","3","PLACED:PAY:card#0"]
```

### Each handler gets its intent and the token (`intent`, `token`)

<!-- example: handler intent and token -->

```ts
export const receipts: { intentId: string; token: string | undefined }[] = [];
const runner = createRunner(orderMachine, {
  adapter,
  effects: {
    SEND_RECEIPT: ({ intent, token }) => {
      receipts.push({ intentId: intent.id, token });
    },
    REFUND: () => {},
  },
});
// After the dispatch below: receipts [{ intentId: "PLACED:PAY:card#0", token: "3" }]
```

### `dispatch` returns the rule and the intents

<!-- example: dispatch rule and intents -->

```ts
export const dispatched = await runner.dispatch(
  { tenantId: "kernos", orderId: "order-17" },
  "PAY",
  {
    payload: { method: "card", authorization: "approved" },
  },
);
// dispatched: { ok: true, to: "PAID", rule: "PLACED:PAY:card", intents: [{ type: "SEND_RECEIPT", ... }] }
```

### `dispatch` returns the refused rules

<!-- example: dispatch refused -->

```ts
export const dispatchDeclined = await runner.dispatch(
  { tenantId: "kernos", orderId: "order-18" },
  "PAY",
  {
    payload: { method: "card", authorization: "declined" },
  },
);
// dispatchDeclined: { ok: false, reason: "GUARD_BLOCKED", refused: ["PLACED:PAY:card", "PLACED:PAY:invoice"] }
```

## Context updates (`update` and `nextCtx`)

A branch can compute the next context with `update`. The core calls it one time, with the same
frozen input a guard gets (`ctx`, `event`, `payload`), after the guard of that branch returned
`true`, or at once when the branch has no guard. The success then carries the return value as
`nextCtx`. A branch with no `update` gives no `nextCtx` key, and the same frozen result as in
0.2.0. `can` runs the update as `transition` does. `validEvents(state, ctx)` does not list an
event with no payload whose update faults; it lists an event declared with `payload()` without
running its guard or its update, as in 0.2.0, because the payload is not known yet.

Write `update` as a pure, synchronous function of its input that returns a new object. The core
does not copy, freeze or check the value. An update that changes `ctx` in place changes the
caller's object, and a replay of the same events then gives another result. An `update` that is
neither `undefined` nor a function fails `defineMachine` with `InvalidMachineDefinitionError`.

The runner passes `nextCtx` to `compareAndSet`, to each `effects` handler and on
`DispatchSuccess`. There it is always present: the loaded `ctx` when the branch has no `update`.
On a retry after a lost write, the runner calls `update` again on the context it loaded again.

The examples below come from [`examples/payment-retry.ts`](./examples/payment-retry.ts), which the
test suite runs.

<!-- example: payment machine -->

```ts
export const paymentMachine = defineMachine({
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
          effects: ["NOTIFY"],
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
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
    CAPTURED: {},
    FAILED: {},
  },
});
```

### A branch returns the next context (`nextCtx`)

<!-- example: update and nextCtx -->

```ts
export const retried = paymentMachine.transition("PENDING", "DECLINE", fresh);
// retried: { ok: true, to: "PENDING", rule: "PENDING:DECLINE:retry", nextCtx: { attempts: 1, amount: 0 } }
// fresh is still { attempts: 0, amount: 0 }: the update returns a new object.

export const gaveUp = paymentMachine.transition("PENDING", "DECLINE", { attempts: 2, amount: 0 });
// gaveUp: { ok: true, to: "FAILED", rule: "PENDING:DECLINE:give-up" }, and no nextCtx key
```

### An update that crashes is a fault (`UPDATE_FAULT`)

An update that throws, returns `undefined` or returns a promise stops at its branch with
`UPDATE_FAULT`, as a guard fault does: no later branch runs and no effect is listed. `assert`
throws `UpdateFaultError` with the same `cause`, and `can` returns `false`. In the runner,
`dispatch` returns `UPDATE_FAULT`, writes nothing, runs no handler and logs one
`Transition update fault` record.

<!-- example: update faults -->

```ts
export const updateFault = brokenRates.transition("PENDING", "DECLINE", fresh);
// updateFault: { ok: false, reason: "UPDATE_FAULT", rule: "PENDING:DECLINE:retry", branch: 0, cause: Error("rate service down") }
// The give-up branch did not run: a fault is never a refusal.

let thrown: unknown;
try {
  brokenRates.assert("PENDING", "DECLINE", fresh);
} catch (err) {
  thrown = err;
}
export const assertThrew = thrown instanceof UpdateFaultError;
// assertThrew: true
```

### The adapter writes the next context (`nextCtx` in `compareAndSet`)

<!-- example: nextCtx in compareAndSet -->

```ts
const runner = createRunner(paymentMachine, {
  adapter: {
    async load(key: { tenantId: string; paymentId: string }) {
      const row = db.get(JSON.stringify([key.tenantId, key.paymentId]));
      return row ? { state: row.status, ctx: row.payment, token: row.version, row } : null;
    },
    async compareAndSet(input) {
      const id = JSON.stringify([input.key.tenantId, input.key.paymentId]);
      const row = db.get(id);
      if (!row || row.status !== input.from || row.version !== input.token) {
        return { applied: false as const };
      }
      // Write the next context the branch computed, with the new status, in one write.
      const next = { status: input.to, version: row.version + 1, payment: input.nextCtx };
      db.set(id, next);
      return { applied: true as const, row: next };
    },
  },
  effects: { NOTIFY: () => {}, RECEIPT: () => {} },
});

export const authorized = await runner.dispatch(
  { tenantId: "kernos", paymentId: "pay-1" },
  "AUTHORIZE",
  { payload: { amount: 4200 } },
);
// authorized: { ok: true, to: "AUTHORIZED", nextCtx: { attempts: 0, amount: 4200 }, ... }
// The row now holds { attempts: 0, amount: 4200 }.
```

## Replay stored events (`replay`)

`replay(machine, start, entries)` from `@braingrid/brainfsm/flow` folds a list of stored events
through a machine, in order, with the machine's own `transition`. Each entry is `{ event }`, plus
`payload` when the event takes one. The `nextCtx` of a step becomes the context of the next one.
The result is `ok` with the final `state`, `ctx` and `steps` (one `{ event, from, to, rule }` for
each entry), or `ok: false` with the position `at` of the first entry that did not apply, its
`failure`, and the last good `state`, `ctx` and `steps`. `replay` runs only guards and updates:
no effect handler, no `correlate`, no logger and no clock.

`replay` reads the list's `length` one time, then each entry when it gets to it, so it never reads
an entry after a refusal. An entry that is not a plain object with an own string `event`, or that
is a getter on the list, or has a getter for `event` or `payload`, gives the failure
`INVALID_ENTRY` at its position, and no getter runs. `replay` reads no other field of an entry. A start state
the machine does not declare gives `UNKNOWN_STATE` at `0`. A machine not made by `defineMachine`,
a start that is not a plain object with own `state` and `ctx`, or a list that is not an array,
throws `TypeError`.

<!-- example: replay -->

```ts
/** The events stored for pay-2, oldest first, as the host's event table returns them. */
const storedEvents: ReplayEntry<typeof paymentMachine>[] = [
  { event: "DECLINE" },
  { event: "AUTHORIZE", payload: { amount: 4200 } },
  { event: "CAPTURE" },
];
export const rebuilt = replay(paymentMachine, { state: "PENDING", ctx: fresh }, storedEvents);
// rebuilt: { ok: true, state: "CAPTURED", ctx: { attempts: 1, amount: 4200 }, steps: [3 steps] }

export const stopped = replay(paymentMachine, { state: "PENDING", ctx: fresh }, [
  { event: "DECLINE" },
  { event: "CAPTURE" },
]);
// stopped: { ok: false, at: 1, failure: { reason: "NO_TRANSITION", ... }, state: "PENDING", ctx: { attempts: 1, amount: 0 } }
// No effect ran: replay calls no handler, no correlate and no logger.
```

## Generated inputs (`replayGenerated`, `exploreGenerated`)

`replayGenerated` and `exploreGenerated` from `@braingrid/brainfsm/testing` take your fast-check
arbitraries, generate event histories or explorer domains, and run `replay` or `exploreMachine` on
each case. Pass the fast-check namespace as `fc`: fast-check is an optional peer dependency
(`^5.0.0`), and brainfsm never loads it. Each call returns a promise of a frozen report, and rejects
with a `TypeError` or a `RangeError` that names a malformed option before a case runs. The guide,
with a worked example, is [Battle-test with generated inputs](./testing.md#battle-test-with-generated-inputs-replaygenerated-exploregenerated).

```ts
function replayGenerated<M extends AnyMachine>(
  machine: M,
  options: ReplayGeneratedOptions<M>,
): Promise<GeneratedReport<M>>;

function exploreGenerated<M extends AnyMachine>(
  machine: M,
  options: ExploreGeneratedOptions<M>,
): Promise<GeneratedReport<M>>;

type ReplayGeneratedOptions<M> = {
  fc: FastCheckLike; // the fast-check namespace
  start: StartPoint<M> | ArbitraryLike<StartPoint<M>>; // state defaults to machine.initial
  maxEvents?: number; // 0 to 100, default 10
  invariants?: Record<string, (point: ExplorePoint<M>) => boolean>;
  numRuns?: number; // 1 or more, default 100
  seed?: number; // default: a random seed, given back in the report
} & (
  | { events?: MachineEvent<M>[]; payloads: PayloadArbitraries<M> } // payloads when the machine has a payload event
  | { entry: ArbitraryLike<ReplayEntry<M>> } // whole entries, in place of events and payloads
);

type ExploreGeneratedOptions<M> = {
  fc: FastCheckLike;
  start: StartPoint<M>[] | ArbitraryLike<StartPoint<M>[]>;
  payloads: PayloadArbitraries<M>; // when the machine has a payload event
  samples?: number; // payloads per event in one domain, 1 to 100, default 3
  numRuns?: number; // 1 or more, default 20
  seed?: number;
} & Pick<ExploreOptions<M>, "invariants" | "allow" | "settled" | "maxConfigurations" | "maxDepth">;

type GeneratedReport<M> =
  | { ok: true; runs: number; seed: number }
  | {
      ok: false;
      runs: number; // the cases that ran through the first failure
      seed: number;
      issue: GeneratedIssue<M>; // an ExploreIssue with a trace
      shortest?: boolean; // replayGenerated: the search for the shortest trace finished
      inputs?: ReplayEntry<M>[]; // replayGenerated, when shortest is true
      domain?: { start: StartPoint<M>[]; payloads: PayloadDomain<M> }; // exploreGenerated
      message: string; // the issue, the seed and each entry of the trace
    };
```

`ArbitraryLike<T>` and `FastCheckLike` read fast-check by shape, so a project with no fast-check
still type-checks: a `fc.Arbitrary<T>` is an `ArbitraryLike<T>`, and an arbitrary of the wrong
payload type does not compile. `PayloadArbitraries<M>` has one arbitrary for each event declared
with `payload()`, keyed like `PayloadDomain<M>`.

## One event, several records (`subject`, `transitionAll`)

`transitionAll(subjects, event, payload?)` from `@braingrid/brainfsm/flow` checks one event
against several records, such as an order and each of its lines. Make each record with
`subject(machine, state, ctx, key?)`. `transitionAll` checks the subjects in order, each through
its own machine, and returns `ok` with one success per subject, or stops at the first refusal and
returns `ok: false` with its position `at`, its `key` and the `failure`. A later subject is never
checked after a refusal. An empty list gives `ok` with no results.

`transitionAll` writes nothing. Write every success in one transaction of your own store, with a
version check on each row, so a row that changed after the check rolls the transaction back.
When a success has `nextCtx` (its branch has an `update`), write `success.nextCtx` as the new
context of that row, `null` included. A success with no `nextCtx` keeps the context you read:
unlike the runner's `input.nextCtx`, it is absent when the branch has no `update`.
A list that is not an array, an item not made by `subject`, a hole, a getter, or two subjects
with the same `key` throws `TypeError` before any guard runs. `subject` throws `TypeError` for a
machine not made by `defineMachine` or a `key` that is not a string. A subject whose machine does
not declare the event refuses with `UNKNOWN_EVENT`.

The examples below come from [`examples/order-cancel-all.ts`](./examples/order-cancel-all.ts),
which the test suite runs.

<!-- example: order and line machines -->

```ts
export const order = defineMachine({
  name: "order",
  events: { CANCEL: null },
  initial: "OPEN",
  terminal: ["CANCELLED"],
  transitions: { OPEN: { CANCEL: [{ to: "CANCELLED" }] }, CANCELLED: {} },
});

export const orderLine = defineMachine({
  name: "orderLine",
  events: { CANCEL: null },
  initial: "PICKING",
  terminal: ["SHIPPED", "CANCELLED"],
  transitions: {
    PICKING: { CANCEL: [{ to: "CANCELLED" }] },
    SHIPPED: {},
    CANCELLED: {},
  },
});
```

### Cancel all or none

<!-- example: cancel all or none -->

```ts
export function cancelOrder(
  store: Store,
  tenantId: string,
  orderId: string,
  hooks: CancelHooks = {},
) {
  const orderRow = store.read(tenantId, orderId);
  if (!orderRow) return undefined;
  // Copy each row as it was read: the check and the expected versions come from these copies,
  // so a writer that changes a stored row later cannot change what was checked.
  const read = [orderRow, ...store.linesOf(tenantId, orderId)].map((row) =>
    Object.freeze({ ...row }),
  );

  // 1. Check the event against the order and each line, with no write.
  const checked = transitionAll(
    read.map((row, i) =>
      i === 0
        ? subject(order, row.status as "OPEN", {}, row.id)
        : subject(orderLine, row.status as "PICKING", {}, row.id),
    ),
    "CANCEL",
  );
  if (!checked.ok) return checked; // { ok: false, at, key, failure }: nothing was written
  hooks.afterCheck?.();

  // 2. Queue every write with the version it was checked at, in one transaction. A row that
  //    changed since the read fails the commit, and the transaction writes nothing.
  store.transaction((write) => {
    checked.results.forEach((success, i) => {
      const row = read[i] as StoredRow;
      hooks.beforeWrite?.(row);
      // A branch with an `update` gives `nextCtx` (it may be null): write it as the new context.
      const ctx = Object.hasOwn(success, "nextCtx") ? { ctx: success.nextCtx } : {};
      write({ ...row, ...ctx, status: success.to, version: row.version + 1 }, row.version);
    });
  });
  return checked; // { ok: true, results: [one success per row] }
}
```

## A write-once machine (`events: {}`)

Some records never change state: an uploaded file is stored as processed in one insert, with no
step after it. Define such a machine with `events: {}` and one state that is both `initial` and
`terminal`. `defineMachine` accepts no events only in that shape: a machine with no events and a
second state, or whose initial state is not terminal, still throws
`InvalidMachineDefinitionError` "empty events".

`verifyMachine` and `analyzeMachine` pass it with no `UNUSED_EVENT` and no `TRAP_STATE`.
`validEvents` returns `[]`, `can` returns `false`, and `transition` refuses any event with
`UNKNOWN_EVENT`. A runner refuses every `dispatch` with `UnknownEventError` before it reads the
row, as it does for an event the machine does not declare. In TypeScript the event type is
`never`, so a `dispatch` call does not compile.

The example below comes from [`examples/upload-write-once.ts`](./examples/upload-write-once.ts),
which the test suite runs.

<!-- example: write-once upload -->

```ts
export const upload = defineMachine({
  name: "upload",
  context: context<{ readonly fileId: string; readonly bytes: number }>(),
  events: {},
  initial: "PROCESSED",
  terminal: ["PROCESSED"],
  transitions: { PROCESSED: {} },
});

// The verifier passes it: no unused event, and no trap state.
export const report = verifyMachine(upload);

// Nothing can move a processed upload.
export const nextEvents = upload.validEvents("PROCESSED"); // []
export const finished = upload.isTerminal("PROCESSED"); // true
```

## State deadlines (`deadlines`, `of`, `due`)

`deadlines(machine, { STATE: { after, send } })` from `@braingrid/brainfsm/flow` declares, per
state, the event to send after `after` milliseconds in that state. It checks each entry against the
machine and returns a frozen table: the state is declared and not terminal, `send` is declared,
takes no payload and has an edge from that state, and `after` is an integer from `1` to
`Number.MAX_SAFE_INTEGER`. A failed check, a getter, a key other than `after` and `send`, or a
record or entry that is not a plain object throws `InvalidMachineDefinitionError`.

`table.of(state)` returns a frozen copy of the state's deadline, or `undefined`.
`table.due(state, enteredAt, now)` returns the `send` event when `now - enteredAt >= after`, and
`undefined` before that, when `now` is before `enteredAt`, or when the state has no deadline. It
throws `RangeError` for a time that is not a finite number. The table never reads a clock: your
scheduler passes both times, and a test controls time with plain numbers.

When you dispatch the due event, pass `isOwned` that accepts only the token you observed with
`enteredAt`. A row that left the state, or left and came back, has a new token, so a stale
deadline does not move it.

The example below comes from [`examples/document-deadline.ts`](./examples/document-deadline.ts),
which the test suite runs.

<!-- example: document deadline -->

```ts
export const documentMachine = defineMachine({
  name: "document",
  events: { SUBMIT: null, EXPIRE: null },
  initial: "DRAFT",
  terminal: ["SUBMITTED", "EXPIRED"],
  transitions: {
    DRAFT: { SUBMIT: [{ to: "SUBMITTED" }], EXPIRE: [{ to: "EXPIRED" }] },
    SUBMITTED: {},
    EXPIRED: {},
  },
});

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
export const documentDeadlines = deadlines(documentMachine, {
  DRAFT: { after: SEVEN_DAYS, send: "EXPIRE" },
});

export const draftDeadline = documentDeadlines.of("DRAFT");
// draftDeadline: { after: 604800000, send: "EXPIRE" }
export const notYet = documentDeadlines.due("DRAFT", 0, SEVEN_DAYS - 1);
// notYet: undefined
export const expire = documentDeadlines.due("DRAFT", 0, SEVEN_DAYS);
// expire: "EXPIRE"
```

### Fire a due deadline

<!-- example: fire a due deadline -->

```ts
const runner = createRunner(documentMachine, {
  adapter: {
    async load(key: { tenantId: string; documentId: string }) {
      const row = rows.get(rowId(key));
      return row ? { state: row.status, ctx: {}, token: row.version, row } : null;
    },
    async compareAndSet(input) {
      const row = rows.get(rowId(input.key));
      if (!row || row.status !== input.from || row.version !== input.token) {
        return { applied: false as const };
      }
      // A new state starts its own deadline: keep enteredAt only when the state stays the same.
      const enteredAt = input.to === row.status ? row.enteredAt : Date.now();
      const next = { status: input.to, version: row.version + 1, enteredAt };
      rows.set(rowId(input.key), next);
      return { applied: true as const, row: next };
    },
  },
});

/** Fires the deadline of one row from the times and the token the host observed. */
export async function fireDeadline(
  key: { tenantId: string; documentId: string },
  observed: { status: "DRAFT" | "SUBMITTED" | "EXPIRED"; version: number; enteredAt: number },
  now: number,
) {
  // Copy the key and read the token once, with the times, so a later change to `key` or
  // `observed` by the caller changes nothing.
  const row = { tenantId: key.tenantId, documentId: key.documentId };
  const token = observed.version;
  const event = documentDeadlines.due(observed.status, observed.enteredAt, now);
  if (!event) return undefined;
  // Move the row only while it still holds the token the deadline was computed from: a row that
  // left the state, or left and came back, has a new token, and is not moved.
  return runner.dispatch(row, event, {
    isOwned: (snapshot) => snapshot.token !== undefined && snapshot.token === token,
  });
}

export const fired = await fireDeadline(
  { tenantId: "kernos", documentId: "doc-1" },
  { status: "DRAFT", version: 3, enteredAt: 0 },
  SEVEN_DAYS,
);
// fired: { ok: true, to: "EXPIRED", ... }
export const staleAgain = await fireDeadline(
  { tenantId: "kernos", documentId: "doc-1" },
  { status: "DRAFT", version: 3, enteredAt: 0 },
  SEVEN_DAYS,
);
// staleAgain: { ok: false, reason: "OWNERSHIP_LOST" }: the row is at token 4 now
```
