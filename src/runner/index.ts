import {
  type CorrelationPrimitive,
  MAX_CORRELATION_KEYS,
  PROTECTED_KEYS,
  safeCorrelate,
} from "../core/correlate.js";
import {
  type EffectFailure,
  EffectsFailedError,
  EntityNotFoundError,
  GuardBlockedError,
  GuardFaultError,
  InvalidRunnerConfigError,
  MissingPayloadError,
  NoTransitionError,
  OwnershipLostError,
  TransitionConflictError,
  UnknownEventError,
  UnknownStateError,
  UpdateFaultError,
} from "../core/errors.js";
import { q as silencePromise } from "../core/machine.js";
import type {
  AnyMachine,
  EffectIntent,
  EventPayload,
  EventPayloadTag,
  IntersectEventPayloads,
  MachineCtx,
  MachineEffect,
  MachineEvent,
  MachineEventsMap,
  MachineState,
} from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";

export {
  BrainFsmError,
  type BrainFsmErrorCode,
  type EffectFailure,
  EffectsFailedError,
  EntityNotFoundError,
  GuardBlockedError,
  GuardFaultError,
  InvalidRunnerConfigError,
  MissingPayloadError,
  NoTransitionError,
  OwnershipLostError,
  RunnerAttemptError,
  TransitionConflictError,
  UnknownEventError,
  UnknownStateError,
  UpdateFaultError,
} from "../core/errors.js";

export const MAX_RUNNER_ATTEMPTS = 16;

const freeze = Object.freeze;
const EMPTY_FAILURES: readonly never[] = freeze([]);
const CONTROL_CHARS_RE = /[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]+/gu;
/**
 * Runtime runner log filter: the 21 `PROTECTED_KEYS` (K3) plus runner-emitted `error`, `effect`, `rule`
 * and `branch` fields. The static scanner (`RUNNER_RESERVED_KEY_SET` in `src/testing/scanner-rules.ts`)
 * checks the same runner fields, `__proto__`, and `Object.prototype` names alongside `PROTECTED_SET`; at runtime `safeCorrelate` already
 * strips `Object.prototype` names before `RESERVED_LOG_KEYS` runs (pinned in `correlate-isolation.test.ts`).
 */
const RESERVED_LOG_KEYS: ReadonlySet<string> = new Set<string>([
  ...PROTECTED_KEYS,
  "error",
  "effect",
  "rule",
  "branch",
  "__proto__",
  ...Object.getOwnPropertyNames(Object.prototype),
]);

export interface FsmLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface LoadedSnapshot<State extends string, Ctx, Token, Row> {
  readonly state: State;
  readonly ctx: Ctx;
  readonly token?: Token | undefined;
  readonly row: Row;
}

export type CasWriteResult<State extends string, Ctx, Token, Row> =
  | { readonly applied: true; readonly row: Row }
  | {
      readonly applied: false;
      readonly current?: LoadedSnapshot<State, Ctx, Token, Row> | null | undefined;
    };

export interface BrainFsmAdapter<
  State extends string,
  Event extends string,
  Ctx,
  Effect extends string,
  Key,
  Token,
  Row,
  EventsMap,
> {
  load(key: Key): Promise<LoadedSnapshot<State, Ctx, Token, Row> | null | undefined>;
  compareAndSet<E extends Event>(input: {
    readonly key: Key;
    readonly from: State;
    readonly to: State;
    readonly token: Token | undefined;
    readonly event: E;
    readonly effects: readonly Effect[];
    /**
     * The effects as typed intents, to write to an outbox in the same transaction. Key each on
     * the entity key, the replaced `token` and `intent.id`, with an injective encoding.
     */
    readonly intents: readonly EffectIntent<Effect>[];
    /** The context the runner loaded. */
    readonly ctx: Ctx;
    /**
     * The context to store: the value the branch's `update` returned, or `ctx` itself when the
     * branch has no `update`. An adapter that does not store it loses the update.
     */
    readonly nextCtx: Ctx;
    readonly payload: EventPayload<EventsMap, E>;
    readonly row: Row;
    readonly attempt: number;
  }): Promise<CasWriteResult<State, Ctx, Token, Row>>;
}

export type AdapterFor<
  M extends AnyMachine,
  Key,
  Token = undefined,
  Row = MachineCtx<M>,
> = BrainFsmAdapter<
  MachineState<M>,
  MachineEvent<M>,
  MachineCtx<M>,
  MachineEffect<M>,
  Key,
  Token,
  Row,
  MachineEventsMap<M>
>;

export type EffectsFor<M extends AnyMachine, Key, Row = MachineCtx<M>, Token = unknown> = [
  MachineEffect<M>,
] extends [never]
  ? undefined
  : {
      readonly [K in MachineEffect<M>]: EffectHandler<
        MachineState<M>,
        MachineEvent<M>,
        MachineCtx<M>,
        Key,
        Row,
        MachineEventsMap<M>,
        K,
        Token
      >;
    };

/**
 * Runs once per intent of a committed transition, in order. `intent` is the typed effect with its
 * stable id, and `token` is the token the write replaced: the same for each delivery of one
 * commit. When the adapter never reuses a token for an entity (a version that only goes up),
 * `[machine.name, key, token, intent.id]` keys an idempotent side effect; with no token it does
 * not. The machine name keeps two machines apart that reach one rule id at one token.
 */
export type EffectHandler<
  State extends string,
  Event extends string,
  Ctx,
  Key,
  Row,
  EventsMap,
  Effect extends string = string,
  Token = unknown,
> = (input: {
  readonly key: Key;
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly ctx: Ctx;
  /** The committed next context (see `compareAndSet`'s `nextCtx`). */
  readonly nextCtx: Ctx;
  readonly payload: EventPayload<EventsMap, Event>;
  readonly row: Row;
  readonly attempts: number;
  readonly intent: EffectIntent<Effect>;
  readonly token: Token | undefined;
}) => PromiseLike<unknown> | unknown;

export type RunnerConfig<M extends AnyMachine, Key, Token, Row> = {
  readonly adapter: BrainFsmAdapter<
    MachineState<M>,
    MachineEvent<M>,
    MachineCtx<M>,
    MachineEffect<M>,
    Key,
    Token,
    Row,
    MachineEventsMap<M>
  >;
  readonly maxAttempts?: number | undefined;
  readonly logger?: FsmLogger | undefined;
} & ([MachineEffect<M>] extends [never]
  ? { readonly effects?: undefined }
  : {
      readonly effects: EffectsFor<M, NoInfer<Key>, NoInfer<Row>, NoInfer<Token>>;
    });

type DispatchPayloadField<EventsMap, E> = [EventPayloadTag<EventsMap, E>] extends ["none"]
  ? { readonly payload?: undefined }
  : [EventPayloadTag<EventsMap, E>] extends ["payload"]
    ? { readonly payload: IntersectEventPayloads<EventsMap, E> }
    : { readonly payload: never };

type ForbiddenDeferReturn = PromiseLike<unknown> | { readonly next: (...args: never[]) => unknown };

export type NonPromiseDeferReturn<R> = 0 extends 1 & R
  ? R
  : [R] extends [never]
    ? R
    : [Extract<R, ForbiddenDeferReturn>] extends [never]
      ? R
      : never;

export type DispatchOptions<
  State extends string,
  Ctx,
  Token,
  Row,
  EventsMap,
  E,
  DeferRet = void,
> = {
  readonly isOwned?: ((snapshot: LoadedSnapshot<State, Ctx, Token, Row>) => boolean) | undefined;
  /**
   * Host fields for each log line of this dispatch, such as a tenant or a request id. Read one
   * time when the dispatch starts, with the limits of `correlate` (at most 32 primitive fields).
   * Protected keys are kept; a field named like a runner field (`from`, `event`, `to`,
   * `machineName`, `attempts`, `effects`, `error`, `effect`, `rule`, `branch`) is dropped, and a
   * field wins over a `correlate` field of the same name.
   */
  readonly logContext?: Readonly<Record<string, CorrelationPrimitive>> | undefined;
  /**
   * Stages the `"Transition committed"` log and post-commit effect handlers behind `runPostCommit`.
   * Must register synchronously (`void` / non-thenable return); if registration throws or returns a
   * `Promise`/generator, `dispatch` rejects and any later call to the disarmed `runPostCommit` thunk
   * resolves `undefined` as a no-op.
   */
  readonly deferEffects?:
    | ((runPostCommit: () => Promise<void>) => NonPromiseDeferReturn<DeferRet>)
    | undefined;
} & DispatchPayloadField<EventsMap, E>;

export type DispatchSuccess<
  State extends string,
  Event extends string,
  Effect extends string,
  Row,
  Ctx = unknown,
> = {
  readonly ok: true;
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly effects: readonly Effect[];
  /** Rule id of the branch that was committed (see `TransitionSuccess.rule`). */
  readonly rule: string;
  /** The committed effects as typed intents (see `TransitionSuccess.intents`). */
  readonly intents: readonly EffectIntent<Effect>[];
  readonly row: Row;
  readonly attempts: number;
  readonly effectErrors: readonly EffectFailure<Effect>[];
  /** The committed next context: the update's value, or the loaded context with no update. */
  readonly nextCtx: Ctx;
};

export type DispatchFailureReason =
  | "NOT_FOUND"
  | "CONFLICT"
  | "OWNERSHIP_LOST"
  | "NO_TRANSITION"
  | "GUARD_BLOCKED"
  | "GUARD_FAULT"
  | "UPDATE_FAULT";

export type DispatchFailure<State extends string, Event extends string> =
  | {
      readonly ok: false;
      readonly reason: "NOT_FOUND" | "CONFLICT" | "OWNERSHIP_LOST";
      readonly event: Event;
      readonly attempts: number;
    }
  | {
      readonly ok: false;
      readonly reason: "NO_TRANSITION";
      readonly from: State;
      readonly event: Event;
      readonly attempts: number;
    }
  | {
      readonly ok: false;
      readonly reason: "GUARD_BLOCKED";
      readonly from: State;
      readonly event: Event;
      readonly attempts: number;
      /** Rule ids of the branches evaluated, in order. */
      readonly refused: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "GUARD_FAULT" | "UPDATE_FAULT";
      readonly from: State;
      readonly event: Event;
      readonly attempts: number;
      /** Rule id of the faulting branch. */
      readonly rule: string;
      readonly branch: number;
      /** The thrown value, or a `TypeError` for a non-boolean guard result or an invalid update. */
      readonly cause: unknown;
    };

export type DispatchResult<
  State extends string,
  Event extends string,
  Effect extends string,
  Row,
  Ctx = unknown,
> = DispatchSuccess<State, Event, Effect, Row, Ctx> | DispatchFailure<State, Event>;

export type DispatchOptionArgs<
  M extends AnyMachine,
  Token,
  Row,
  E extends MachineEvent<M>,
  DeferRet = void,
> = [EventPayloadTag<MachineEventsMap<M>, E>] extends ["none"]
  ? [
      options?:
        | DispatchOptions<
            MachineState<M>,
            MachineCtx<M>,
            Token,
            Row,
            MachineEventsMap<M>,
            E,
            DeferRet
          >
        | undefined,
    ]
  : [
      options: DispatchOptions<
        MachineState<M>,
        MachineCtx<M>,
        Token,
        Row,
        MachineEventsMap<M>,
        E,
        DeferRet
      >,
    ];

export interface Runner<M extends AnyMachine, Key, Token, Row> {
  dispatch<E extends MachineEvent<M>, DeferRet = void>(
    key: Key,
    event: E,
    ...options: DispatchOptionArgs<M, Token, Row, E, DeferRet>
  ): Promise<DispatchResult<MachineState<M>, E, MachineEffect<M>, Row, MachineCtx<M>>>;
  /**
   * Dispatches `event` and throws a typed `BrainFsmError` on failure or inline effect error.
   * When `deferEffects` is passed in `options`, `dispatchOrThrow` resolves with `effectErrors: []` once staged,
   * and post-commit effect failures reject the deferred `runPostCommit()` thunk with `EffectsFailedError`.
   */
  dispatchOrThrow<E extends MachineEvent<M>, DeferRet = void>(
    key: Key,
    event: E,
    ...options: DispatchOptionArgs<M, Token, Row, E, DeferRet>
  ): Promise<DispatchSuccess<MachineState<M>, E, MachineEffect<M>, Row, MachineCtx<M>>>;
}

const toStr = Object.prototype.toString;

function formatEdgeTripleKey(from: string, event: string, to: string): string {
  return `${from.length}:${from}|${event.length}:${event}|${to}`;
}

function safeStr(v: unknown): string {
  try {
    return String(v);
  } catch {
    return "[object]";
  }
}

function sanitizeControlChars(text: string): string {
  return text.replace(CONTROL_CHARS_RE, " ");
}

function formatErr(err: unknown): string {
  try {
    const raw = err instanceof Error ? String(err.message) : String(err);
    return sanitizeControlChars(raw);
  } catch {
    return "[unprintable thrown value]";
  }
}

/** Silences rejections on arbitrary Promises or custom thenables returned by external `FsmLogger` sinks. */
function silenceThenable(value: unknown): void {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return;
  }
  // A native promise is marked handled without a read of its own `then`, which may throw. As on the
  // guard path, a `constructor` getter the runner cannot replace may run, so the handler attaches.
  silencePromise(value, 1);
  try {
    const thenFn = (value as { then?: unknown }).then;
    if (typeof thenFn === "function") {
      // An own `then` may return a second promise that rejects: handle that one too.
      silencePromise(
        thenFn.call(value, undefined, () => {}),
        1,
      );
    }
  } catch {
    // Ignore hostile .then getters; caller fails closed.
  }
}

type NormalizedSnapshotResult<State extends string, Ctx, Token, Row> =
  | { readonly ok: true; readonly snapshot: LoadedSnapshot<State, Ctx, Token, Row> }
  | { readonly ok: false; readonly undeclaredState: string | null };

function normalizeSnapshot<State extends string, Ctx, Token, Row>(
  value: unknown,
  declaredStates: ReadonlySet<string>,
): NormalizedSnapshotResult<State, Ctx, Token, Row> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Object.hasOwn(value, "state") ||
    !Object.hasOwn(value, "ctx") ||
    !Object.hasOwn(value, "row")
  ) {
    return { ok: false, undeclaredState: null };
  }
  const raw = value as Record<string, unknown>;
  const snapState = raw.state;
  if (typeof snapState !== "string") {
    return { ok: false, undeclaredState: null };
  }
  if (!declaredStates.has(snapState)) {
    return { ok: false, undeclaredState: snapState };
  }
  const snapCtx = raw.ctx as Ctx;
  const snapRow = raw.row as Row;
  if (Object.hasOwn(raw, "token")) {
    const snapToken = raw.token as Token;
    return {
      ok: true,
      snapshot: freeze({
        state: snapState as State,
        ctx: snapCtx,
        token: snapToken,
        row: snapRow,
      }),
    };
  }
  return {
    ok: true,
    snapshot: freeze({
      state: snapState as State,
      ctx: snapCtx,
      row: snapRow,
    }),
  };
}

/**
 * Resolves effect handlers from plain records or class-instance prototypes (binding `this`)
 * without walking onto `Object.prototype` / `Function.prototype` or invoking accessor getters.
 */
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const ownDesc = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};

function isRealmRootObjectPrototype(proto: object): boolean {
  return (
    proto === Object.prototype ||
    (Object.getPrototypeOf(proto) === null && ownDesc(proto, "__proto__")?.get !== undefined)
  );
}

/** The fields a runner log line names itself: a `logContext` field never takes one of them. */
const RUNNER_FIELD_KEYS: ReadonlySet<string> = new Set<string>([
  "from",
  "event",
  "to",
  "machineName",
  "attempts",
  "effects",
  "error",
  "effect",
  "rule",
  "branch",
  "__proto__",
  ...Object.getOwnPropertyNames(Object.prototype),
]);

/** The host fields of one dispatch, read one time when it starts. */
type HostFields = Readonly<Record<string, CorrelationPrimitive>>;
const NO_HOST_FIELDS: HostFields = freeze(
  Object.create(null) as Record<string, CorrelationPrimitive>,
);

/**
 * Reads `logContext` one time, with the limits of `correlate`: at most 32 own enumerable data
 * properties whose value is a string, a finite number, a boolean or `null`. A key that is empty,
 * holds a non-ASCII character, or names a runner field once cleaned and trimmed is dropped. A
 * proxy whose traps throw gives no fields. With `read` false (no logger), only the type is checked.
 *
 * @throws InvalidRunnerConfigError when the value is `null`, an array, not an object, or an object
 * whose prototype is neither `Object.prototype` nor `null`.
 */
function readLogContext(raw: unknown, machineName: string, read: boolean): HostFields {
  if (raw === undefined) return NO_HOST_FIELDS;
  const refuse = (): never => {
    throw new InvalidRunnerConfigError(
      `[${machineName}] logContext must be a plain object of primitive fields when provided`,
    );
  };
  if (raw === null || typeof raw !== "object") return refuse();
  let plain: boolean;
  // A proxy trap that throws, here or on any later read, gives no host field at all, whatever
  // it throws. The refusal is thrown only after this block.
  try {
    plain = !Array.isArray(raw);
    if (plain) {
      const proto = Object.getPrototypeOf(raw) as object | null;
      plain = proto === null || isRealmRootObjectPrototype(proto);
      if (plain && proto !== null && proto !== Object.prototype) {
        const ctor: unknown = ownDesc(proto, "constructor")?.value;
        plain =
          typeof ctor === "function" &&
          ownDesc(ctor, "prototype")?.value === proto &&
          ownDesc(ctor, "name")?.value === "Object";
      }
    }
  } catch {
    return NO_HOST_FIELDS;
  }
  if (!plain) return refuse();
  if (!read) return NO_HOST_FIELDS;
  const out: Record<string, CorrelationPrimitive> = Object.create(null);
  try {
    let kept = 0;
    for (const k of Object.keys(raw)) {
      if (kept >= MAX_CORRELATION_KEYS) break;
      const clean = sanitizeControlChars(k).trim();
      if (clean.length === 0 || RUNNER_FIELD_KEYS.has(clean)) continue;
      let ascii = true;
      for (let i = 0; ascii && i < k.length; i++) {
        if (k.charCodeAt(i) > 0x7f) ascii = false;
      }
      if (!ascii) continue;
      const d = ownDesc(raw, k);
      if (d && "value" in d) {
        const v: unknown = d.value;
        if (
          v === null ||
          typeof v === "string" ||
          typeof v === "boolean" ||
          (typeof v === "number" && Number.isFinite(v))
        ) {
          out[k] = v;
          kept++;
        }
      }
    }
  } catch {
    return NO_HOST_FIELDS;
  }
  return freeze(out);
}

function lookupEffectHandler(
  rawEffects: unknown,
  effectName: string,
): ((...args: never[]) => unknown) | undefined {
  if (rawEffects === null || typeof rawEffects !== "object") return undefined;
  let proto: object | null = rawEffects;
  while (proto !== null && typeof proto !== "function" && !isRealmRootObjectPrototype(proto)) {
    const desc = ownDesc(proto, effectName);
    if (desc !== undefined) {
      if (effectName === "constructor" && proto !== rawEffects) return undefined;
      const fn = "value" in desc ? desc.value : undefined;
      return typeof fn === "function" ? fn.bind(rawEffects) : undefined;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

export function createRunner<M extends AnyMachine, Key, Token = undefined, Row = unknown>(
  machine: M,
  config: RunnerConfig<M, Key, Token, Row>,
): Runner<M, Key, Token, Row> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;
  type Ctx = MachineCtx<M>;
  type Effect = MachineEffect<M>;
  type EventsMap = MachineEventsMap<M>;

  const verified = unwrapDefinedMachine(
    machine,
    () => new InvalidRunnerConfigError("machine must be created with defineMachine"),
  );
  const { name: machineName, declaredStates, declaredEvents, internal } = verified;

  if (!config || typeof config !== "object") {
    throw new InvalidRunnerConfigError(
      `[${machineName}] adapter must provide load and compareAndSet functions`,
    );
  }
  if (Object.hasOwn(config, "isOwned") || Object.hasOwn(config, "deferEffects")) {
    throw new InvalidRunnerConfigError(
      `[${machineName}] isOwned and deferEffects are per-dispatch options; pass them to runner.dispatch(key, event, options)`,
    );
  }
  const adapter = config.adapter;
  const adapterLoad = adapter?.load;
  const adapterCas = adapter?.compareAndSet;
  if (typeof adapterLoad !== "function" || typeof adapterCas !== "function") {
    throw new InvalidRunnerConfigError(
      `[${machineName}] adapter must provide load and compareAndSet functions`,
    );
  }

  const rawMaxAttempts = config.maxAttempts;
  const maxAttempts = rawMaxAttempts === undefined ? 1 : rawMaxAttempts;
  if (
    typeof maxAttempts !== "number" ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > MAX_RUNNER_ATTEMPTS
  ) {
    throw new InvalidRunnerConfigError(
      `[${machineName}] maxAttempts must be an integer between 1 and ${MAX_RUNNER_ATTEMPTS} (got ${formatErr(rawMaxAttempts)})`,
    );
  }

  const rawEffects = (config as { readonly effects?: unknown }).effects;
  const handlerTable: Record<
    string,
    EffectHandler<State, Event, Ctx, Key, Row, EventsMap> | undefined
  > = Object.create(null);
  const validEdgeTriples = new Set<string>();

  const seenEffects = new Set<string>();
  for (const edge of internal.edges) {
    validEdgeTriples.add(formatEdgeTripleKey(edge.from, edge.event, edge.to));
    for (const ef of edge.effects) {
      if (seenEffects.has(ef)) continue;
      seenEffects.add(ef);
      let candidate: unknown;
      try {
        candidate = lookupEffectHandler(rawEffects, ef);
      } catch (cause) {
        throw new InvalidRunnerConfigError(
          `[${machineName}] failed to read effect handler "${ef}": ${formatErr(cause)}`,
        );
      }
      if (typeof candidate !== "function") {
        throw new InvalidRunnerConfigError(`[${machineName}] missing effect handler for "${ef}"`);
      }
      handlerTable[ef] = candidate as EffectHandler<State, Event, Ctx, Key, Row, EventsMap>;
    }
  }
  freeze(handlerTable);

  const logger = config.logger;

  const safeLog = (
    level: "info" | "warn" | "error",
    message: string,
    meta: Record<string, unknown>,
  ): void => {
    if (!logger) return;
    const cleanMessage = sanitizeControlChars(message);
    const cleanMeta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) {
      const baseKey = sanitizeControlChars(k);
      let targetKey = baseKey;
      let suffix = 2;
      while (Object.hasOwn(cleanMeta, targetKey)) {
        targetKey = `${baseKey}#${suffix}`;
        suffix += 1;
      }
      // Use defineProperty so a key named "__proto__" defines an own data property without mutating prototype.
      Object.defineProperty(cleanMeta, targetKey, {
        value: typeof v === "string" ? sanitizeControlChars(v) : v,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    try {
      const maybePromise = logger[level](cleanMessage, cleanMeta) as unknown;
      silenceThenable(maybePromise);
    } catch {
      // Never allow a throwing or async-rejecting log sink to abort CAS retries or committed effects.
    }
  };

  const checkOwnedStrict = <Ev extends Event>(
    ownedFn: ((snapshot: LoadedSnapshot<State, Ctx, Token, Row>) => boolean) | undefined,
    snap: LoadedSnapshot<State, Ctx, Token, Row>,
    event: Ev,
    attempt: number,
    host: HostFields,
  ): boolean => {
    if (!ownedFn) return true;
    try {
      const ownedRes = ownedFn(snap) as unknown;
      silencePromise(ownedRes);
      return ownedRes === true;
    } catch (err) {
      logCorrelated(
        "warn",
        `[${machineName}] Ownership check threw on "${safeStr(event)}"`,
        snap.ctx,
        {
          from: snap.state,
          event,
          attempts: attempt,
          error: formatErr(err),
        },
        host,
      );
      throw err;
    }
  };

  // `safeCorrelate` strips K3 + `Object.prototype` keys; this pass also strips runner-emitted keys
  // (`error`, `effect`, `rule`, `branch`), control-char-padded reserved keys, and non-ASCII homoglyphs while preserving
  // original ASCII keys for `safeLog`'s `#2` collision-disambiguating sanitization.
  const logWithCorrelation = (
    level: "info" | "warn" | "error",
    message: string,
    corr: Record<string, CorrelationPrimitive>,
    fields: Record<string, unknown>,
    host: HostFields,
  ): void => {
    if (!logger) return;
    // The host fields come first, so `safeLog` gives each its cleaned name; a correlate field
    // of the same name is dropped, and one that cleans to a taken name gets a `#<n>` suffix.
    const filteredCorr: Record<string, CorrelationPrimitive> = Object.create(null);
    for (const k of Object.keys(host)) filteredCorr[k] = host[k] as CorrelationPrimitive;
    for (const k of Object.keys(corr)) {
      if (Object.hasOwn(host, k)) continue;
      const cleanTrimmed = sanitizeControlChars(k).trim();
      let asciiOnly = cleanTrimmed.length > 0 && !RESERVED_LOG_KEYS.has(cleanTrimmed);
      for (let idx = 0; asciiOnly && idx < k.length; idx++) {
        if (k.charCodeAt(idx) > 0x7f) asciiOnly = false;
      }
      if (asciiOnly) {
        filteredCorr[k] = corr[k] as CorrelationPrimitive;
      }
    }
    safeLog(level, message, {
      ...filteredCorr,
      machineName,
      ...fields,
    });
  };

  const logCorrelated = (
    level: "info" | "warn" | "error",
    message: string,
    ctx: Ctx,
    fields: Record<string, unknown>,
    host: HostFields,
  ): void => {
    if (!logger) return;
    logWithCorrelation(level, message, safeCorrelate(internal.correlate, ctx), fields, host);
  };

  const failSimple = <Ev extends Event>(
    reason: "NOT_FOUND" | "CONFLICT" | "OWNERSHIP_LOST",
    event: Ev,
    attempts: number,
  ): DispatchFailure<State, Ev> =>
    freeze({
      ok: false as const,
      reason,
      event,
      attempts,
    });

  const failOwnershipLost = <Ev extends Event>(
    ctx: Ctx,
    from: State,
    event: Ev,
    attempts: number,
    host: HostFields,
  ): DispatchFailure<State, Ev> => {
    logCorrelated(
      "warn",
      `[${machineName}] Ownership lost on "${safeStr(event)}"`,
      ctx,
      { from, event, attempts },
      host,
    );
    return failSimple("OWNERSHIP_LOST", event, attempts);
  };

  const failConflictExhausted = <Ev extends Event>(
    ctx: Ctx,
    from: State,
    event: Ev,
    attempts: number,
    host: HostFields,
  ): DispatchFailure<State, Ev> => {
    logCorrelated(
      "warn",
      `[${machineName}] Transition conflict exhausted`,
      ctx,
      { from, event, attempts },
      host,
    );
    return failSimple("CONFLICT", event, attempts);
  };

  const loadSafe = async <Ev extends Event>(
    key: Key,
    event: Ev,
    attempt: number,
    host: HostFields,
    priorSnap?: LoadedSnapshot<State, Ctx, Token, Row>,
  ): Promise<LoadedSnapshot<State, Ctx, Token, Row> | null> => {
    try {
      const loaded = await adapterLoad.call(adapter, key);
      if (loaded === null || loaded === undefined) {
        return null;
      }
      const normalized = normalizeSnapshot<State, Ctx, Token, Row>(loaded, declaredStates);
      if (!normalized.ok) {
        // A stored state the machine does not declare is corrupt data, not a retry: keep legacy
        // states in transitions during a migration.
        throw normalized.undeclaredState !== null
          ? new UnknownStateError(
              machineName,
              sanitizeControlChars(normalized.undeclaredState),
              event,
            )
          : new TypeError(
              "adapter.load must return an object snapshot with own properties state, ctx, and row, null, or undefined",
            );
      }
      return normalized.snapshot;
    } catch (err) {
      if (priorSnap !== undefined) {
        logCorrelated(
          "error",
          `[${machineName}] Adapter failed`,
          priorSnap.ctx,
          { from: priorSnap.state, event, attempts: attempt, error: formatErr(err) },
          host,
        );
      } else {
        safeLog("error", `[${machineName}] Adapter failed`, {
          ...host,
          machineName,
          event,
          attempts: attempt,
          error: formatErr(err),
        });
      }
      throw err;
    }
  };

  const executeCommittedTransition = async <Ev extends Event>(params: {
    readonly key: Key;
    readonly event: Ev;
    readonly payloadVal: EventPayload<EventsMap, Ev>;
    readonly committedCtx: Ctx;
    readonly committedNextCtx: Ctx;
    readonly committedRow: Row;
    readonly committedFrom: State;
    readonly committedTo: State;
    readonly committedEffects: readonly Effect[];
    readonly committedRule: string;
    readonly committedIntents: readonly EffectIntent<Effect>[];
    readonly committedToken: Token | undefined;
    readonly committedAttempts: number;
    readonly deferEffects: ((runPostCommit: () => Promise<void>) => void) | undefined;
    readonly host: HostFields;
  }): Promise<DispatchSuccess<State, Ev, Effect, Row, Ctx>> => {
    const {
      key,
      event,
      payloadVal,
      committedCtx,
      committedNextCtx,
      committedRow,
      committedFrom,
      committedTo,
      committedEffects,
      committedRule,
      committedIntents,
      committedToken,
      committedAttempts,
      deferEffects,
      host,
    } = params;

    // Snapshot correlation fields immediately at commit time so later ctx mutations cannot spoof logs
    const committedCorr = logger ? safeCorrelate(internal.correlate, committedCtx) : {};

    const emitCommittedLog = (): void => {
      logWithCorrelation(
        "info",
        `[${machineName}] Transition committed: ${committedFrom} ->(${safeStr(event)})-> ${committedTo}`,
        committedCorr,
        {
          from: committedFrom,
          to: committedTo,
          event,
          effects: committedEffects,
          rule: committedRule,
          attempts: committedAttempts,
        },
        host,
      );
    };

    const runHandlers = async (): Promise<EffectFailure<Effect>[]> => {
      const failures: EffectFailure<Effect>[] = [];
      for (const intent of committedIntents) {
        const effectTag = intent.type;
        const handler = handlerTable[effectTag] as EffectHandler<
          State,
          Event,
          Ctx,
          Key,
          Row,
          EventsMap,
          Effect,
          Token
        >;
        try {
          await handler({
            key,
            from: committedFrom,
            to: committedTo,
            event,
            ctx: committedCtx,
            nextCtx: committedNextCtx,
            payload: payloadVal as EventPayload<EventsMap, Event>,
            row: committedRow,
            attempts: committedAttempts,
            intent,
            token: committedToken,
          });
        } catch (err) {
          logWithCorrelation(
            "error",
            `[${machineName}] Effect failed: ${effectTag}`,
            committedCorr,
            {
              from: committedFrom,
              to: committedTo,
              event,
              effect: effectTag,
              attempts: committedAttempts,
              error: formatErr(err),
            },
            host,
          );
          failures.push(freeze({ effect: effectTag, error: err }));
        }
      }
      return failures;
    };

    if (deferEffects) {
      const immediateResult: DispatchSuccess<State, Ev, Effect, Row, Ctx> = freeze({
        ok: true as const,
        from: committedFrom,
        to: committedTo,
        event,
        effects: committedEffects,
        rule: committedRule,
        intents: committedIntents,
        row: committedRow,
        attempts: committedAttempts,
        effectErrors: EMPTY_FAILURES,
        nextCtx: committedNextCtx,
      });

      // Explicit 4-phase lifecycle for synchronous deferEffects(runPostCommit) registration:
      // stateDiagram-v2:
      //   [*] --> registering
      //   registering --> staged : deferEffects() returns non-thenable synchronously
      //   registering --> aborted : deferEffects() throws or returns any Promise/thenable
      //   staged --> executed : first runPostCommit() call starts commit log + effect handlers
      //   executed --> executed : subsequent runPostCommit() calls return cached executionPromise
      type DeferPhase = "registering" | "staged" | "executed" | "aborted";
      let phase: DeferPhase = "registering";
      const readPhase = (): DeferPhase => phase;
      let executionPromise: Promise<void> | null = null;

      const startExecution = (): Promise<void> => {
        if (executionPromise !== null) return executionPromise;
        phase = "executed";
        const p = (async () => {
          emitCommittedLog();
          const failures = await runHandlers();
          if (failures.length > 0) {
            const failedResult: DispatchSuccess<State, Ev, Effect, Row, Ctx> = freeze({
              ...immediateResult,
              effectErrors: freeze(failures),
            });
            throw new EffectsFailedError(machineName, failedResult, failures);
          }
        })();
        p.catch(() => {});
        executionPromise = p;
        return p;
      };

      const onDeferRegFailure = (deferErr: unknown): void => {
        if (phase === "aborted") return;
        phase = "aborted";
        if (deferErr !== null && typeof deferErr === "object") {
          try {
            Object.defineProperty(deferErr, "committedResult", {
              value: immediateResult,
              enumerable: false,
              configurable: false,
              writable: false,
            });
          } catch {
            // Frozen or proxy error objects still propagate unchanged.
          }
        }
        logWithCorrelation(
          "warn",
          `[${machineName}] deferEffects registration failed after CAS write`,
          committedCorr,
          {
            from: committedFrom,
            to: committedTo,
            event,
            attempts: committedAttempts,
            error: formatErr(deferErr),
          },
          host,
        );
      };

      try {
        const regResult: unknown = deferEffects(() => {
          if (executionPromise !== null) return executionPromise;
          if (readPhase() === "staged") {
            return startExecution();
          }
          const deferredPromise = (async () => {
            if (readPhase() === "registering") {
              await Promise.resolve();
            }
            if (executionPromise !== null) return executionPromise;
            if (readPhase() !== "staged") return;
            return startExecution();
          })();
          deferredPromise.catch(() => {});
          return deferredPromise;
        });
        if (
          regResult !== null &&
          (typeof regResult === "object" || typeof regResult === "function")
        ) {
          let thenFn: unknown;
          let isGeneratorOrIterator = false;
          try {
            const retTag = toStr.call(regResult);
            thenFn = (regResult as { then?: unknown }).then;
            if (
              retTag === "[object Generator]" ||
              retTag === "[object AsyncGenerator]" ||
              typeof (regResult as { next?: unknown }).next === "function"
            ) {
              isGeneratorOrIterator = true;
            }
          } catch (getterErr) {
            onDeferRegFailure(getterErr);
            throw getterErr;
          }
          if (typeof thenFn === "function" || isGeneratorOrIterator) {
            if (typeof thenFn === "function") {
              try {
                (
                  thenFn as (
                    onFulfilled: undefined,
                    onRejected: (reason: unknown) => void,
                  ) => unknown
                ).call(regResult, undefined, () => {});
              } catch {
                // Ignore hostile .then invocation errors and reject synchronously below.
              }
            }
            const asyncDeferErr = new InvalidRunnerConfigError(
              `[${machineName}] deferEffects must register synchronously and must not return a Promise or generator`,
            );
            onDeferRegFailure(asyncDeferErr);
            throw asyncDeferErr;
          }
        }
        phase = "staged";
      } catch (deferErr) {
        onDeferRegFailure(deferErr);
        throw deferErr;
      }

      return immediateResult;
    }

    emitCommittedLog();
    const failures = await runHandlers();
    return freeze({
      ok: true as const,
      from: committedFrom,
      to: committedTo,
      event,
      effects: committedEffects,
      rule: committedRule,
      intents: committedIntents,
      row: committedRow,
      attempts: committedAttempts,
      effectErrors: failures.length > 0 ? freeze(failures) : EMPTY_FAILURES,
      nextCtx: committedNextCtx,
    });
  };

  const dispatchCore = async <Ev extends Event, DeferRet = void>(
    key: Key,
    event: Ev,
    optionArgs: DispatchOptionArgs<M, Token, Row, Ev, DeferRet>,
  ): Promise<{
    readonly outcome: DispatchSuccess<State, Ev, Effect, Row, Ctx> | DispatchFailure<State, Ev>;
    readonly hasDeferEffects: boolean;
  }> => {
    const opts = optionArgs[0];
    if (opts !== undefined && (opts === null || typeof opts !== "object" || Array.isArray(opts))) {
      throw new InvalidRunnerConfigError(
        `[${machineName}] dispatch options must be an object when provided`,
      );
    }
    const isOwned = opts?.isOwned;
    // Read one time, before the row: a later change of the caller's object changes no line.
    const host = readLogContext(opts?.logContext, machineName, logger !== undefined);
    const deferEffects = opts?.deferEffects as
      | ((runPostCommit: () => Promise<void>) => void)
      | undefined;
    const hasDeferEffects = deferEffects !== undefined;
    if (isOwned !== undefined && typeof isOwned !== "function") {
      throw new InvalidRunnerConfigError(
        `[${machineName}] isOwned must be a function when provided`,
      );
    }
    if (hasDeferEffects) {
      if (typeof deferEffects !== "function") {
        throw new InvalidRunnerConfigError(
          `[${machineName}] deferEffects must be a function when provided`,
        );
      }
      let deferTag = "";
      try {
        deferTag = toStr.call(deferEffects);
      } catch {}
      if (
        deferTag === "[object AsyncFunction]" ||
        deferTag === "[object AsyncGeneratorFunction]" ||
        deferTag === "[object GeneratorFunction]"
      ) {
        throw new InvalidRunnerConfigError(
          `[${machineName}] deferEffects must register synchronously and must not be an async or generator function`,
        );
      }
    }
    // An undeclared event is a caller error on every row: refuse it before the row is read.
    if (typeof event !== "string" || !declaredEvents.has(event)) {
      throw new UnknownEventError(machineName, event);
    }
    // Read `payload` one time (an inherited one counts) and use that value for the check and the
    // transition. A payload event without a payload is a caller error on every row: refuse it
    // before the row is read.
    const requiresPayload = internal.hasPayload(event);
    const payloadVal = (requiresPayload ? opts?.payload : undefined) as EventPayload<EventsMap, Ev>;
    if (requiresPayload && payloadVal === undefined) {
      throw new MissingPayloadError(machineName, event);
    }

    let attempt = 1;
    const initialSnapshot = await loadSafe(key, event, attempt, host);
    if (initialSnapshot === null) {
      return {
        outcome: failSimple("NOT_FOUND", event, 1),
        hasDeferEffects,
      };
    }
    let snapshot: LoadedSnapshot<State, Ctx, Token, Row> = initialSnapshot;
    let alreadyCheckedOwned = false;

    while (true) {
      if (
        isOwned &&
        !alreadyCheckedOwned &&
        !checkOwnedStrict(isOwned, snapshot, event, attempt, host)
      ) {
        return {
          outcome: failOwnershipLost(snapshot.ctx, snapshot.state, event, attempt, host),
          hasDeferEffects,
        };
      }
      alreadyCheckedOwned = false;

      const evalRes = internal.evaluate(snapshot.state, event, snapshot.ctx, payloadVal);

      if (!evalRes.ok) {
        const base = { ok: false as const, from: snapshot.state, event, attempts: attempt };
        if (evalRes.reason === "NO_TRANSITION") {
          logCorrelated(
            attempt > 1 ? "info" : "warn",
            `[${machineName}] NoTransition from "${snapshot.state}" on "${safeStr(event)}"`,
            snapshot.ctx,
            { from: snapshot.state, event, attempts: attempt },
            host,
          );
          return { outcome: freeze({ ...base, reason: evalRes.reason }), hasDeferEffects };
        }
        // The checks before load and the snapshot check make these unreachable; fail closed.
        if (evalRes.reason === "MISSING_PAYLOAD") throw new MissingPayloadError(machineName, event);
        if (evalRes.reason === "UNKNOWN_EVENT") throw new UnknownEventError(machineName, event);
        if (evalRes.reason === "UNKNOWN_STATE") {
          throw new UnknownStateError(machineName, snapshot.state, event);
        }
        if (evalRes.reason === "GUARD_FAULT" || evalRes.reason === "UPDATE_FAULT") {
          const { rule, branch, cause } = evalRes;
          const what = evalRes.reason === "GUARD_FAULT" ? "guard" : "update";
          logCorrelated(
            "error",
            `[${machineName}] Transition ${what} fault`,
            snapshot.ctx,
            {
              from: snapshot.state,
              event,
              rule,
              branch,
              attempts: attempt,
              error: formatErr(cause),
            },
            host,
          );
          return {
            outcome: freeze({ ...base, reason: evalRes.reason, rule, branch, cause }),
            hasDeferEffects,
          };
        }
        logCorrelated(
          "warn",
          `[${machineName}] Guard blocked from "${snapshot.state}" on "${safeStr(event)}"`,
          snapshot.ctx,
          { from: snapshot.state, event, attempts: attempt },
          host,
        );
        return {
          outcome: freeze({ ...base, reason: evalRes.reason, refused: evalRes.refused }),
          hasDeferEffects,
        };
      }

      if (
        evalRes.from !== snapshot.state ||
        !declaredStates.has(evalRes.to) ||
        !validEdgeTriples.has(formatEdgeTripleKey(evalRes.from, event, evalRes.to)) ||
        !Array.isArray(evalRes.effects) ||
        !evalRes.effects.every((ef) => typeof ef === "string" && handlerTable[ef] !== undefined)
      ) {
        throw new InvalidRunnerConfigError("machine must be created with defineMachine");
      }

      // R3: the key test keeps a `null` next context; no update means the loaded context.
      // Only an own nextCtx is an update: a key inherited from a prototype is never read.
      const nextCtx = (Object.hasOwn(evalRes, "nextCtx") ? evalRes.nextCtx : snapshot.ctx) as Ctx;
      let casApplied = false;
      let casRow: Row = undefined as Row;
      let normalizedCasCurrent: LoadedSnapshot<State, Ctx, Token, Row> | null | undefined;
      try {
        const casRes = await adapterCas.call(adapter, {
          key,
          from: evalRes.from,
          to: evalRes.to,
          token: snapshot.token,
          event,
          effects: evalRes.effects,
          intents: evalRes.intents,
          ctx: snapshot.ctx,
          nextCtx,
          payload: payloadVal,
          row: snapshot.row,
          attempt,
        });
        const appliedVal = casRes !== null && typeof casRes === "object" ? casRes.applied : null;
        const validBaseCas = typeof appliedVal === "boolean";
        if (validBaseCas && appliedVal === true) {
          if (!Object.hasOwn(casRes, "row")) {
            throw new TypeError(
              "adapter.compareAndSet must return { applied: true, row } when applied is true",
            );
          }
          casApplied = true;
          casRow = (casRes as { readonly row: Row }).row;
        } else if (validBaseCas && appliedVal === false) {
          const rawCurrent = (casRes as { readonly current?: unknown }).current;
          if (rawCurrent === undefined || rawCurrent === null) {
            normalizedCasCurrent = rawCurrent;
          } else {
            const curNorm = normalizeSnapshot<State, Ctx, Token, Row>(rawCurrent, declaredStates);
            if (!curNorm.ok) {
              throw curNorm.undeclaredState !== null
                ? new UnknownStateError(
                    machineName,
                    sanitizeControlChars(curNorm.undeclaredState),
                    event,
                  )
                : new TypeError(
                    "adapter.compareAndSet must return { applied: boolean } with a valid current snapshot when provided",
                  );
            }
            normalizedCasCurrent = curNorm.snapshot;
          }
        }
        if (!validBaseCas) {
          throw new TypeError(
            "adapter.compareAndSet must return { applied: boolean } with a valid current snapshot when provided",
          );
        }
      } catch (err) {
        logCorrelated(
          "error",
          `[${machineName}] Adapter failed`,
          snapshot.ctx,
          {
            from: evalRes.from,
            to: evalRes.to,
            event,
            attempts: attempt,
            error: formatErr(err),
          },
          host,
        );
        throw err;
      }

      if (casApplied) {
        const outcome = await executeCommittedTransition({
          key,
          event,
          payloadVal,
          committedCtx: snapshot.ctx,
          committedNextCtx: nextCtx,
          committedRow: casRow,
          committedFrom: evalRes.from,
          committedTo: evalRes.to,
          committedEffects: evalRes.effects,
          committedRule: evalRes.rule,
          committedIntents: evalRes.intents,
          committedToken: snapshot.token,
          committedAttempts: attempt,
          deferEffects,
          host,
        });
        return { outcome, hasDeferEffects };
      }

      if (normalizedCasCurrent === null) {
        return {
          outcome: failSimple("NOT_FOUND", event, attempt),
          hasDeferEffects,
        };
      }

      if (normalizedCasCurrent !== undefined) {
        if (isOwned && !checkOwnedStrict(isOwned, normalizedCasCurrent, event, attempt, host)) {
          return {
            outcome: failOwnershipLost(
              normalizedCasCurrent.ctx,
              normalizedCasCurrent.state,
              event,
              attempt,
              host,
            ),
            hasDeferEffects,
          };
        }
        if (attempt >= maxAttempts) {
          return {
            outcome: failConflictExhausted(
              normalizedCasCurrent.ctx,
              normalizedCasCurrent.state,
              event,
              attempt,
              host,
            ),
            hasDeferEffects,
          };
        }
        logCorrelated(
          "warn",
          `[${machineName}] Retryable CAS contention on "${safeStr(event)}"`,
          normalizedCasCurrent.ctx,
          { from: normalizedCasCurrent.state, event, attempts: attempt },
          host,
        );
        snapshot = normalizedCasCurrent;
        alreadyCheckedOwned = Boolean(isOwned);
        attempt += 1;
        continue;
      }

      if (attempt < maxAttempts) {
        logCorrelated(
          "warn",
          `[${machineName}] Retryable CAS contention on "${safeStr(event)}"`,
          snapshot.ctx,
          { from: snapshot.state, event, attempts: attempt },
          host,
        );
        attempt += 1;
        const reloaded = await loadSafe(key, event, attempt, host, snapshot);
        if (reloaded === null) {
          return {
            outcome: failSimple("NOT_FOUND", event, attempt),
            hasDeferEffects,
          };
        }
        snapshot = reloaded;
        continue;
      }

      // The last write lost and the adapter gave no current row: load it one time to tell a
      // deleted row, a lost lease and a conflict apart. No write follows this load.
      const terminalSnap = await loadSafe(key, event, attempt, host, snapshot);
      if (terminalSnap === null) {
        return {
          outcome: failSimple("NOT_FOUND", event, attempt),
          hasDeferEffects,
        };
      }
      if (isOwned && !checkOwnedStrict(isOwned, terminalSnap, event, attempt, host)) {
        return {
          outcome: failOwnershipLost(terminalSnap.ctx, terminalSnap.state, event, attempt, host),
          hasDeferEffects,
        };
      }
      return {
        outcome: failConflictExhausted(terminalSnap.ctx, terminalSnap.state, event, attempt, host),
        hasDeferEffects,
      };
    }
  };

  const dispatch = async <Ev extends Event, DeferRet = void>(
    key: Key,
    event: Ev,
    ...optionArgs: DispatchOptionArgs<M, Token, Row, Ev, DeferRet>
  ): Promise<DispatchSuccess<State, Ev, Effect, Row, Ctx> | DispatchFailure<State, Ev>> => {
    const { outcome } = await dispatchCore(key, event, optionArgs);
    return outcome;
  };

  const dispatchOrThrow = async <Ev extends Event, DeferRet = void>(
    key: Key,
    event: Ev,
    ...optionArgs: DispatchOptionArgs<M, Token, Row, Ev, DeferRet>
  ): Promise<DispatchSuccess<State, Ev, Effect, Row, Ctx>> => {
    const { outcome: res, hasDeferEffects } = await dispatchCore(key, event, optionArgs);
    if (res.ok) {
      if (!hasDeferEffects && res.effectErrors.length > 0) {
        throw new EffectsFailedError(machineName, res, res.effectErrors);
      }
      return res;
    }

    switch (res.reason) {
      case "NOT_FOUND":
        throw new EntityNotFoundError(machineName, event, res.attempts);
      case "CONFLICT":
        throw new TransitionConflictError(machineName, event, res.attempts);
      case "OWNERSHIP_LOST":
        throw new OwnershipLostError(machineName, event, res.attempts);
      case "NO_TRANSITION":
        throw new NoTransitionError(machineName, res.from, event, machine.validEvents(res.from));
      case "GUARD_BLOCKED":
        throw new GuardBlockedError(machineName, res.from, event);
      case "GUARD_FAULT":
        throw new GuardFaultError(machineName, res.from, event, res.rule, res.branch, res.cause);
      case "UPDATE_FAULT":
        throw new UpdateFaultError(machineName, res.from, event, res.rule, res.branch, res.cause);
      default:
        throw new InvalidRunnerConfigError("machine must be created with defineMachine");
    }
  };

  return freeze({
    dispatch,
    dispatchOrThrow,
  });
}
