import type {
  AnyMachine,
  EventPayloadTag,
  IntersectEventPayloads,
  MachineCtx,
  MachineEvent,
  MachineEventsMap,
  MachineState,
  TransitionFailure,
  TransitionResult,
} from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";

const freeze = Object.freeze;
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const gpd = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};
const getProto = Object.getPrototypeOf;
const OBJECT_PROTO = Object.prototype;

/** The `payload` field of an entry: required when the event takes one, absent when it does not. */
type PayloadField<EventsMap, E> = [EventPayloadTag<EventsMap, E>] extends ["none"]
  ? { readonly payload?: undefined }
  : [EventPayloadTag<EventsMap, E>] extends ["payload"]
    ? { readonly payload: IntersectEventPayloads<EventsMap, E> }
    : { readonly payload: never };

/** One stored event of a machine: its name, and its payload when the event takes one. */
export type ReplayEntry<M extends AnyMachine> = {
  [E in MachineEvent<M>]: { readonly event: E } & PayloadField<MachineEventsMap<M>, E>;
}[MachineEvent<M>];

/** One applied entry: the event, the state it left, the state it reached and the rule it took. */
export interface ReplayStep {
  readonly event: string;
  readonly from: string;
  readonly to: string;
  readonly rule: string;
}

/**
 * Why a replay stopped: the refusal `transition` returned for the entry, `INVALID_ENTRY` for an
 * entry that is not a plain object with an own string `event`, or `UNKNOWN_STATE` for a start
 * state the machine does not declare.
 */
export type ReplayFailure<M extends AnyMachine> =
  | TransitionFailure<MachineState<M>, MachineEvent<M>>
  | {
      readonly ok: false;
      readonly reason: "INVALID_ENTRY" | "UNKNOWN_STATE";
      readonly event: undefined;
    };

/** The end of a replay: the final state and context, or the first refusal and where it was. */
export type ReplayResult<M extends AnyMachine> =
  | {
      readonly ok: true;
      readonly state: MachineState<M>;
      readonly ctx: MachineCtx<M>;
      readonly steps: readonly ReplayStep[];
    }
  | {
      readonly ok: false;
      /** The position of the entry that stopped the replay. */
      readonly at: number;
      readonly failure: ReplayFailure<M>;
      /** The last good state and context, before the entry at `at`. */
      readonly state: MachineState<M>;
      readonly ctx: MachineCtx<M>;
      readonly steps: readonly ReplayStep[];
    };

const ownData = (obj: object, key: string): PropertyDescriptor | undefined => {
  const d = gpd(obj, key);
  if (d && !("value" in d)) throw 0;
  return d;
};

const isPlain = (v: unknown): v is object => {
  if (v === null || typeof v !== "object") return false;
  const proto: unknown = getProto(v);
  return proto === OBJECT_PROTO || proto === null;
};

/**
 * Folds stored events through a machine with no effect: each entry goes through the machine's own
 * `transition`, in order, and the `nextCtx` of a step becomes the context of the next one.
 * Runs only guards and updates: no effect handler, no `correlate`, no logger and no clock.
 *
 * @throws TypeError when the machine was not made by `defineMachine`, `start` is not a plain
 * object with own data `state` and `ctx`, or `entries` is not an array with an own data `length`.
 */
export function replay<M extends AnyMachine>(
  machine: M,
  start: { readonly state: MachineState<M>; readonly ctx: MachineCtx<M> },
  entries: readonly ReplayEntry<M>[],
): ReplayResult<M> {
  type State = MachineState<M>;
  type Ctx = MachineCtx<M>;
  const bundle = unwrapDefinedMachine(
    machine,
    (name) => new TypeError(`replay needs a machine made by defineMachine, got "${name}"`),
  );
  let state: State;
  let ctx: Ctx;
  let length: number;
  try {
    if (!isPlain(start)) throw 0;
    const s = ownData(start, "state");
    const c = ownData(start, "ctx");
    if (!s || !c) throw 0;
    state = s.value as State;
    ctx = c.value as Ctx;
  } catch {
    throw new TypeError("replay needs a start with own data properties state and ctx");
  }
  try {
    if (!Array.isArray(entries)) throw 0;
    // The own length, read as data: a `length` get through a proxy can run caller code.
    const n = ownData(entries, "length")?.value;
    if (!Number.isSafeInteger(n) || n < 0) throw 0;
    length = n;
  } catch {
    throw new TypeError("replay needs an array of entries");
  }
  const steps: ReplayStep[] = [];
  const stop = (at: number, failure: ReplayFailure<M>): ReplayResult<M> =>
    freeze({ ok: false as const, at, failure, state, ctx, steps: freeze(steps) });
  const invalid = (reason: "INVALID_ENTRY" | "UNKNOWN_STATE") =>
    freeze({ ok: false as const, reason, event: undefined });

  if (typeof state !== "string" || !bundle.declaredStates.has(state)) {
    return stop(0, invalid("UNKNOWN_STATE"));
  }
  const transition = machine.transition as (
    s: State,
    e: string,
    c: Ctx,
    p: unknown,
  ) => TransitionResult<State, string, string, unknown>;

  for (let at = 0; at < length; at++) {
    let event: string;
    let payload: unknown;
    try {
      const item = ownData(entries, String(at));
      const entry: unknown = item?.value;
      if (!item || !isPlain(entry)) throw 0;
      const e = ownData(entry, "event");
      const p = ownData(entry, "payload");
      if (!e || typeof e.value !== "string") throw 0;
      if (!p && "payload" in entry) throw 0;
      event = e.value;
      payload = p?.value;
    } catch {
      return stop(at, invalid("INVALID_ENTRY"));
    }
    const res = transition(state, event, ctx, payload);
    if (!res.ok) return stop(at, res as ReplayFailure<M>);
    steps.push(freeze({ event, from: state, to: res.to, rule: res.rule }));
    state = res.to as State;
    if (Object.hasOwn(res, "nextCtx")) ctx = res.nextCtx as Ctx;
  }
  return freeze({ ok: true as const, state, ctx, steps: freeze(steps) });
}
