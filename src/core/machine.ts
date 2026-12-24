import {
  GuardBlockedError,
  GuardFaultError,
  InvalidMachineDefinitionError,
  MissingPayloadError,
  NoTransitionError,
  UnknownEventError,
  UnknownStateError,
  UpdateFaultError,
} from "./errors.js";
import type {
  ContextMarker,
  EffectIntent,
  EventsRecord,
  InternalEdgeDescriptor,
  Machine,
  MachineConfig,
  MachineInternal,
  PayloadMarker,
  TransitionFailure,
  TransitionResult,
  TransitionSuccess,
} from "./types.js";

const freeze = Object.freeze;
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const gpd = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};
const proto = Object.getPrototypeOf;
const INTERNAL_SYMBOL = Symbol.for("brainfsm.internal");
const defSym = <T extends object>(o: T, value: unknown): T =>
  Object.defineProperty(o, INTERNAL_SYMBOL, { value });
const EMPTY_FROZEN: readonly never[] = freeze([]);
const CONTEXT_MARKER = freeze({});
const PAYLOAD_MARKER = freeze({ __payload: true as const });
const pThen = Promise.prototype.then;
const wsAdd = WeakSet.prototype.add;
let REGISTRY: unknown;
try {
  const gDesc = Object.getOwnPropertyDescriptor(globalThis, INTERNAL_SYMBOL);
  // Only an own data value counts: an accessor never reads an inherited `value`.
  REGISTRY =
    gDesc && Object.hasOwn(gDesc, "value") && !(gDesc.writable || gDesc.configurable)
      ? gDesc.value
      : 0;
} catch {}
if (!(REGISTRY instanceof WeakSet) || proto(REGISTRY) !== WeakSet.prototype) {
  REGISTRY = new WeakSet();
  try {
    defSym(globalThis, REGISTRY);
  } catch {}
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const snapArr = <T = unknown>(v: unknown): T[] | null => (Array.isArray(v) ? [...v] : null);
const own = <T = unknown>(o: unknown, k: string): T | undefined =>
  isObj(o) && Object.hasOwn(o, k) ? (o[k] as T) : undefined;

const ID_RE = /^[A-Za-z_][\w.-]{0,63}$/;
/** A plain object has the prototype Object.prototype or null. */
const plainProto = (o: object) => [Object.prototype, null].includes(proto(o));

/**
 * Returns a deep-frozen copy of plain data, or throws `bad`. Each property is read one time, as
 * an own data property; an accessor, a symbol key, a hole, an extra array key, a cycle, a value
 * that is not finite, a non-enumerable object property, or an object that is not plain is
 * refused. An array may have any prototype: its copy is a plain array. A value may repeat (no
 * cycle): it is copied one time. The walk keeps its own stack, so any depth of data is copied.
 */
const plainCopy = (root: unknown, bad: () => Error): unknown => {
  // 0 marks an object on the open path (seen again, it is a cycle); a frozen copy marks a done one.
  const seen = new Map<unknown, unknown>();
  // A frame with entries closes its object; a frame of one value opens it.
  const stack: [unknown, [PropertyKey, unknown][]?][] = [[root]];
  while (stack.length) {
    const [v, entries] = stack.pop() as [unknown, [PropertyKey, unknown][]?];
    if (entries) {
      const copied = entries.map(([k, x]) => [k, seen.get(x) ?? x] as const);
      seen.set(v, freeze(Array.isArray(v) ? copied.map((e) => e[1]) : Object.fromEntries(copied)));
      continue;
    }
    const done = v === null || typeof v === "string" || typeof v === "boolean";
    if (done || Number.isFinite(v) || seen.get(v)) continue;
    if (typeof v !== "object" || seen.has(v)) throw bad();
    const isArr = Array.isArray(v);
    const names = Reflect.ownKeys(v);
    // An array's keys must be exactly its indices, then `length`, checked against the own
    // length descriptor and not a `length` read that a proxy can change. An array may have any
    // prototype, so only an object's prototype is read.
    if (
      isArr
        ? names.length !== gpd(v, "length")?.value + 1 || names.pop() !== "length"
        : !plainProto(v)
    ) {
      throw bad();
    }
    const fields = names.map((k, i): [PropertyKey, unknown] => {
      const d = gpd(v, k);
      if (
        typeof k === "symbol" ||
        !d ||
        !("value" in d) ||
        (isArr ? k !== `${i}` : !d.enumerable)
      ) {
        throw bad();
      }
      return [k, d.value];
    });
    seen.set(v, 0);
    stack.push([v, fields]);
    for (const [, x] of fields) stack.push([x]);
  }
  return seen.get(root) ?? root;
};
const esc = (n: string) => n.replace(/[\\:]/g, "\\$&");

/**
 * Marks a promise handled. `then` reads `constructor` and its species first, so an own
 * `constructor` of Promise stands in while `then` attaches, and the old property comes back at
 * once. A value that is no promise only gets its property back. If the stand-in cannot be set,
 * `then` runs on the value as it is when its `constructor` is data, or when `getters` allows a
 * getter (a guard's promise, R1); correlate and isOwned run no getter of the caller's.
 */
export const q = (v: unknown, getters?: 1): void => {
  try {
    const d = gpd(v as object, "constructor");
    let set: unknown;
    try {
      set = Object.defineProperty(v, "constructor", {
        value: Promise,
        configurable: !d || !!d.configurable,
      });
    } catch {
      // `then` reads the first `constructor` on the prototype chain: skip it when that is a getter.
      for (let o = v as object | null, n = 16; !getters && o; o = proto(o)) {
        const c = gpd(o, "constructor");
        if (!n-- || c?.get) return;
        if (c) break;
      }
    }
    try {
      pThen.call(v, 0 as never, () => {});
    } finally {
      set &&
        (d
          ? Object.defineProperty(v, "constructor", d)
          : delete (v as { constructor?: unknown }).constructor);
    }
  } catch {}
};

export const context = <Ctx>(): ContextMarker<Ctx> => CONTEXT_MARKER as ContextMarker<Ctx>;

export const payload = <P>(): PayloadMarker<P> => PAYLOAD_MARKER as PayloadMarker<P>;

interface CompiledBranch<State extends string, Event extends string, Ctx, Effect extends string> {
  readonly guard:
    | ((input: { readonly ctx: Ctx; readonly event: Event; readonly payload: unknown }) => boolean)
    | null;
  readonly result: TransitionSuccess<State, Event, Effect>;
  /** The branch's update, or null: it runs after a true guard, or at once with no guard. */
  readonly update: CompiledBranch<State, Event, Ctx, Effect>["guard"];
}

export function defineMachine<
  Ctx = Record<string, never>,
  const EventsMap extends EventsRecord = Record<string, null>,
  State extends string = never,
  const Effect extends string = never,
  const Terminal extends State = never,
>(
  config: MachineConfig<Ctx, EventsMap, State, Effect, Terminal>,
): Machine<State, Extract<keyof EventsMap, string>, Ctx, Effect, Terminal, EventsMap> {
  type Event = Extract<keyof EventsMap, string>;

  let name = "";
  const fail = (d: string) => new InvalidMachineDefinitionError(name || "<unnamed>", d);
  const inv = (w: string) => fail(`invalid ${w}`);
  try {
    const rawNameVal = own(config, "name");
    name = typeof rawNameVal === "string" ? rawNameVal.trim() : "";
    if (!name) throw fail("blank name");

    const reqMap = <K extends string>(k: string): [Record<string, unknown>, K[]] => {
      const m = own(config, k);
      if (!isObj(m)) throw inv(k);
      return [m, Object.keys(m) as K[]];
    };
    // An empty events map is allowed only for a write-once machine (checked next).
    const [rawEvents, eventList] = reqMap<Event>("events");
    const [rawTransitions, stateList] = reqMap<State>("transitions");
    // A write-once machine: no events and one state, which is the initial one and the one terminal
    // state. Checked first, so every other machine with no events throws empty events. The loose
    // compare turns a terminal list into its string: ["S"] matches "S", ["S", "X"] does not.
    if (
      !eventList.length &&
      (stateList.length !== 1 ||
        own(config, "initial") !== stateList[0] ||
        // biome-ignore lint/suspicious/noDoubleEquals: the loose compare is the cheap list check
        own(config, "terminal") != stateList[0])
    ) {
      throw fail("empty events");
    }
    if (!stateList.length) throw fail("empty transitions");

    const rawCorrelate = own<MachineConfig<Ctx, EventsMap, State, Effect, Terminal>["correlate"]>(
      config,
      "correlate",
    );
    if (rawCorrelate !== undefined && typeof rawCorrelate !== "function") {
      throw inv("correlate");
    }

    const stateLookup: Record<string, number | undefined> = Object.create(null);
    stateList.forEach((st, i) => {
      stateLookup[st] = i;
    });

    const reqState = (st: unknown, at: string): State => {
      if (typeof st !== "string") throw inv(at);
      if (stateLookup[st] === undefined) throw fail(`unknown state "${st}"`);
      return st as State;
    };

    const eventLookup: Record<string, number | undefined> = Object.create(null);
    const eventRequiresPayload = eventList.map((ev, i) => {
      eventLookup[ev] = i;
      const m = rawEvents[ev];
      if (m !== null && own(m, "__payload") !== true) {
        throw inv(`event "${ev}"`);
      }
      return m !== null;
    });

    const initialState = reqState(own(config, "initial"), "initial");

    const optArr = (k: string) => {
      const v = own(config, k);
      const a = v === undefined ? [] : snapArr(v);
      if (!a) throw inv(k);
      return a;
    };
    const terminalSet = new Set<string>();
    for (const term of optArr("terminal")) terminalSet.add(reqState(term, "terminal"));

    const E = eventList.length;
    const cells: Array<readonly CompiledBranch<State, Event, Ctx, Effect>[] | undefined> = [];
    const unconditionalCells: Array<TransitionSuccess<State, Event, Effect> | undefined> = [];
    const failCells: Array<TransitionFailure<State, Event> | undefined> = [];
    const missCells: Array<TransitionFailure<State, Event> | undefined> = [];
    /** A frozen failure result; each call site's result type names its exact shape. */
    const failure = (
      from: unknown,
      event: unknown,
      reason: TransitionFailure<State, Event>["reason"],
      more?: object,
    ): never => freeze({ ok: false, from, event, reason, ...more }) as never;
    const rawEdges: InternalEdgeDescriptor[] = [];

    /** A branch read one time: its target, its id, its guard, and each effect as [type, data]. */
    type ParsedBranch = readonly [
      toState: State,
      id: string | undefined,
      guard: CompiledBranch<State, Event, Ctx, Effect>["guard"],
      entries: readonly (readonly [type: Effect, data: unknown])[],
      update: CompiledBranch<State, Event, Ctx, Effect>["update"],
    ];
    const parseBranches = (
      rawBranches: unknown,
      fromState: string,
      eventName: string,
    ): readonly ParsedBranch[] => {
      const branchSnap = snapArr(rawBranches);
      if (!branchSnap?.length) {
        throw fail(`empty "${fromState}"."${eventName}"`);
      }
      const ids = new Set<string>();
      return branchSnap.map((rawBranch, branchIndex) => {
        const loc = `"${fromState}"."${eventName}"[${branchIndex}]`;
        // A branch field is read one time, as an own data property: an own accessor is refused.
        const field = (k: string): unknown => {
          const d = gpd(rawBranch, k);
          if (d && !("value" in d)) throw inv(`${k} on ${loc}`);
          return d?.value;
        };
        const fn = (k: string) => {
          const f = field(k);
          if (f !== undefined && typeof f !== "function") throw inv(`${k} on ${loc}`);
          return (f ?? null) as CompiledBranch<State, Event, Ctx, Effect>["guard"];
        };
        const toState = reqState(field("to"), loc);
        const id = field("id");
        if (id !== undefined && (typeof id !== "string" || !ID_RE.test(id) || ids.has(id))) {
          throw inv(`id on ${loc}`);
        }
        if (id) ids.add(id);
        const rawGuard = fn("guard");
        const rawEffects = field("effects");
        const snap = rawEffects === undefined ? [] : snapArr(rawEffects);
        const badEffect = () => inv(`effects on ${loc}`);
        if (!snap) throw badEffect();
        // A string entry is `{ type }`. An object entry is read through its own data properties
        // `type` and `data`, one time each, and its data is copied and deeply frozen.
        const entries = snap.map((entry) => {
          let type = entry;
          let data: unknown;
          if (typeof entry !== "string") {
            if (!isObj(entry) || !plainProto(entry)) throw badEffect();
            const t = gpd(entry, "type");
            const d = gpd(entry, "data");
            if (
              typeof t?.value !== "string" ||
              (d && !("value" in d)) ||
              (!d && "data" in (entry as object))
            ) {
              throw badEffect();
            }
            type = t.value;
            data = d?.value === undefined ? undefined : plainCopy(d.value, badEffect);
          }
          return [type as Effect, data] as const;
        });
        return [toState, id as string | undefined, rawGuard, entries, fn("update")] as const;
      });
    };

    const install = (
      fromState: string,
      sIdx: number,
      eventName: string,
      rawBranches: unknown,
      cache?: Map<string, readonly ParsedBranch[]>,
    ) => {
      const eIdx = eventLookup[eventName];
      if (eIdx === undefined) throw fail(`unknown event "${eventName}"`);
      if (rawBranches === undefined) return;
      if (terminalSet.has(fromState)) {
        throw fail(`terminal "${fromState}" has "${eventName}"`);
      }
      // A shared block reads each event's branch list one time for all its source states.
      // An own cell reads its list itself, in the 0.1.x order.
      let parsed = cache?.get(eventName);
      if (!parsed) {
        parsed = parseBranches(rawBranches, fromState, eventName);
        cache?.set(eventName, parsed);
      }
      const cellIdx = sIdx * E + eIdx;
      if (cells[cellIdx] !== undefined) {
        throw fail(`duplicate "${fromState}"."${eventName}"`);
      }

      const compiledBranches = parsed.map(([toState, id, guard, entries, update], branchIndex) => {
        const rule = `${esc(fromState)}:${esc(eventName)}:${id ?? branchIndex}`;
        const intents = entries.map(([type, data], pos) => {
          const intentId = `${rule}#${pos}`;
          return freeze(
            data === undefined ? { type, id: intentId } : { type, id: intentId, data },
          ) as EffectIntent<Effect>;
        });
        const effects = freeze(intents.map((i) => i.type));
        const result: TransitionSuccess<State, Event, Effect> = freeze({
          ok: true as const,
          from: fromState as State,
          event: eventName as Event,
          to: toState,
          effects,
          rule,
          intents: freeze(intents),
        });
        rawEdges.push(
          freeze({
            from: fromState,
            to: toState,
            event: eventName,
            branchIndex,
            rule,
            guard,
            effects,
            shared: !!cache,
          }),
        );
        return freeze({ guard, result, update });
      });

      const firstBranch = compiledBranches[0];
      unconditionalCells[cellIdx] =
        compiledBranches.length === 1 && firstBranch?.guard === null && !firstBranch.update
          ? firstBranch.result
          : undefined;
      failCells[cellIdx] = failure(fromState, eventName, "GUARD_BLOCKED", {
        refused: freeze(compiledBranches.map((b) => b.result.rule)),
      });
      if (eventRequiresPayload[eIdx]) {
        missCells[cellIdx] = failure(fromState, eventName, "MISSING_PAYLOAD");
      }
      cells[cellIdx] = freeze(compiledBranches);
    };

    const installMap = (
      sName: string,
      rawMap: unknown,
      cache?: Map<string, readonly ParsedBranch[]>,
    ) => {
      if (!isObj(rawMap)) throw inv(cache ? "shared" : `state "${sName}"`);
      const sIdx = stateLookup[sName] as number;
      // A shared block reads an event's list for its first source state, in the 0.1.x order,
      // and every later source state reuses that parse.
      for (const evName of Object.keys(rawMap))
        install(sName, sIdx, evName, cache?.has(evName) ? 0 : own(rawMap, evName), cache);
    };

    for (const sName of stateList) installMap(sName, own(rawTransitions, sName));

    for (const block of optArr("shared")) {
      const fromSnap = snapArr(own(block, "from"));
      const rawOn = own(block, "on");
      if (!fromSnap?.length || !isObj(rawOn)) throw inv("shared");
      const cache = new Map<string, readonly ParsedBranch[]>();
      for (const f of fromSnap) installMap(reqState(f, "shared"), rawOn, cache);
    }

    const staticValidEvents = stateList.map((sName, s) =>
      freeze(
        eventList.filter((evName, e) => {
          const idx = s * E + e;
          if (cells[idx] !== undefined) return true;
          failCells[idx] = failure(sName, evName, "NO_TRANSITION");
          return false;
        }),
      ),
    );

    const transitionFast = <Ev extends Event>(
      state: State,
      event: Ev,
      ctx: Ctx,
      payloadVal: unknown,
    ): TransitionResult<State, Ev, Effect, Ctx> => {
      const sIdx = typeof state === "string" ? stateLookup[state] : undefined;
      const eIdx = typeof event === "string" ? eventLookup[event] : undefined;
      if (sIdx === undefined || eIdx === undefined) {
        // State first, then event. Built per call: the bad value is in it.
        return failure(state, event, sIdx === undefined ? "UNKNOWN_STATE" : "UNKNOWN_EVENT");
      }
      const cellIdx = sIdx * E + eIdx;
      // A payload event called without its payload stops before any guard (edge, payload, guards).
      if (payloadVal === undefined && missCells[cellIdx]) {
        return missCells[cellIdx] as TransitionFailure<State, Ev>;
      }
      const direct = unconditionalCells[cellIdx];
      if (direct !== undefined) return direct as TransitionSuccess<State, Ev, Effect, Ctx>;
      const branches = cells[cellIdx];
      if (branches) {
        let input: { readonly ctx: Ctx; readonly event: Ev; readonly payload: unknown } | undefined;
        for (let branch = 0; branch < branches.length; branch++) {
          const b = branches[branch] as CompiledBranch<State, Event, Ctx, Effect>;
          const guardFn = b.guard;
          const update = b.update;
          if (guardFn === null && !update)
            return b.result as TransitionSuccess<State, Ev, Effect, Ctx>;
          // 0 while the guard runs, 1 while the update runs: a throw names the one that faulted.
          let inUpdate = 0;
          try {
            input ??= freeze({ ctx, event, payload: payloadVal });
            const ok: unknown = guardFn ? guardFn(input) : true;
            if (ok === true) {
              if (!update) return b.result as TransitionSuccess<State, Ev, Effect, Ctx>;
              inUpdate = 1;
              const next: unknown = update(input);
              if (next === undefined || next instanceof Promise) {
                // R2: a returned promise is marked handled, as a guard's is.
                q(next, 1);
                throw new TypeError("invalid update");
              }
              return freeze({ ...b.result, nextCtx: next }) as TransitionSuccess<
                State,
                Ev,
                Effect,
                Ctx
              >;
            }
            if (ok !== false) {
              // R1: a returned promise is always marked handled, even when that runs a getter.
              q(ok, 1);
              throw new TypeError("non-boolean guard");
            }
          } catch (cause) {
            // Stop at the first fault: a later branch, guarded or not, never runs.
            return failure(state, event, inUpdate ? "UPDATE_FAULT" : "GUARD_FAULT", {
              rule: b.result.rule,
              branch,
              cause,
            });
          }
        }
      }
      return failCells[cellIdx] as TransitionFailure<State, Ev>;
    };

    const validEvents = (state: State, ctx?: Ctx): readonly Event[] => {
      const sIdx = typeof state === "string" ? stateLookup[state] : undefined;
      if (sIdx === undefined) return EMPTY_FROZEN;
      if (ctx === undefined) return staticValidEvents[sIdx] as readonly Event[];
      return freeze(
        eventList.filter(
          (ev, e) =>
            cells[sIdx * E + e] !== undefined &&
            (eventRequiresPayload[e] || transitionFast(state, ev, ctx, undefined).ok),
        ),
      );
    };

    const internal: MachineInternal<State, Event, Ctx, Effect> = freeze({
      correlate: rawCorrelate,
      edges: freeze(rawEdges),
      hasPayload: (ev: Event) =>
        typeof ev === "string" && Boolean(eventRequiresPayload[eventLookup[ev] as number]),
      evaluate: transitionFast,
    });

    const machine: Machine<State, Event, Ctx, Effect, Terminal, EventsMap> = {
      name,
      initial: initialState,
      states: freeze(stateList),
      terminal: freeze([...terminalSet] as Terminal[]),
      events: freeze(eventList),
      transition: ((s: State, e: Event, ctx: Ctx, p?: unknown) =>
        transitionFast(s, e, ctx, p)) as Machine<
        State,
        Event,
        Ctx,
        Effect,
        Terminal,
        EventsMap
      >["transition"],
      assert: ((s: State, e: Event, ctx: Ctx, p?: unknown) => {
        const result = transitionFast(s, e, ctx, p);
        if (result.ok) return result;
        const r = result.reason;
        throw r === "NO_TRANSITION"
          ? new NoTransitionError(name, s, e, validEvents(s))
          : r === "UNKNOWN_STATE"
            ? new UnknownStateError(name, s, e)
            : r === "UNKNOWN_EVENT"
              ? new UnknownEventError(name, e, s)
              : r === "MISSING_PAYLOAD"
                ? new MissingPayloadError(name, e, s)
                : r === "GUARD_FAULT"
                  ? new GuardFaultError(name, s, e, result.rule, result.branch, result.cause)
                  : r === "UPDATE_FAULT"
                    ? new UpdateFaultError(name, s, e, result.rule, result.branch, result.cause)
                    : new GuardBlockedError(name, s, e);
      }) as Machine<State, Event, Ctx, Effect, Terminal, EventsMap>["assert"],
      can: ((s: State, e: Event, ctx: Ctx, p?: unknown) =>
        transitionFast(s, e, ctx, p).ok) as Machine<
        State,
        Event,
        Ctx,
        Effect,
        Terminal,
        EventsMap
      >["can"],
      validEvents,
      isTerminal: (s): s is Terminal => terminalSet.has(s),
    };

    wsAdd.call(REGISTRY as WeakSet<object>, freeze(defSym(machine, internal)));
    return machine;
  } catch (e) {
    throw e instanceof InvalidMachineDefinitionError ? e : inv("config");
  }
}
defSym(defineMachine, REGISTRY);
