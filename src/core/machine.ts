import {
  GuardBlockedError,
  GuardFaultError,
  InvalidMachineDefinitionError,
  MissingPayloadError,
  NoTransitionError,
  UnknownEventError,
  UnknownStateError,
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
  REGISTRY = gDesc && !(gDesc.writable || gDesc.configurable) ? gDesc.value : 0;
} catch {}
if (!(REGISTRY instanceof WeakSet) || Object.getPrototypeOf(REGISTRY) !== WeakSet.prototype) {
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

const ID_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const gpd = Object.getOwnPropertyDescriptor;
const proto = Object.getPrototypeOf;
const OBJ_PROTO = Object.prototype;

/**
 * Returns a deep-frozen copy of plain data, or throws `bad`. Each property is read one time, as
 * an own data property; an accessor, a symbol key, a hole, an extra array key, a cycle, nesting
 * deeper than `MAX_DATA_DEPTH`, a value that is not finite, a non-enumerable object property, or
 * an object that is not plain is refused. An array may have any prototype: its copy is a plain
 * array. A value may repeat (no cycle): it is copied one time.
 */
const MAX_DATA_DEPTH = 64;
const plainCopy = (
  v: unknown,
  bad: () => Error,
  path: unknown[] = [],
  done = new Map<unknown, unknown>(),
): unknown => {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (done.has(v)) return done.get(v);
  if (!v || typeof v !== "object" || path.includes(v) || path.length >= MAX_DATA_DEPTH) {
    throw bad();
  }
  const isArr = Array.isArray(v);
  const keys = Reflect.ownKeys(v);
  const p = proto(v);
  if (isArr ? keys.length !== v.length + 1 : p !== OBJ_PROTO && p !== null) {
    throw bad();
  }
  path.push(v);
  const entries = (isArr ? keys.slice(0, -1) : keys).map((k, i) => {
    const d = gpd(v, isArr ? i : k);
    if (typeof k === "symbol" || !d || !("value" in d) || (!isArr && !d.enumerable)) throw bad();
    return [k, plainCopy(d.value, bad, path, done)] as const;
  });
  path.pop();
  const copy = freeze(isArr ? entries.map((e) => e[1]) : Object.fromEntries(entries));
  done.set(v, copy);
  return copy;
};
const esc = (n: string) => n.replace(/[\\:]/g, "\\$&");

export const q = (v: unknown): void => {
  try {
    for (let o = v as object | null, n = 16; o; o = Object.getPrototypeOf(o)) {
      if (!n--) return;
      const d = Object.getOwnPropertyDescriptor(o, "constructor");
      if (d) {
        if (d.get) return;
        break;
      }
    }
    pThen.call(v, 0 as never, () => {});
  } catch {}
};

export const context = <Ctx>(): ContextMarker<Ctx> => CONTEXT_MARKER as ContextMarker<Ctx>;

export const payload = <P>(): PayloadMarker<P> => PAYLOAD_MARKER as PayloadMarker<P>;

interface CompiledBranch<State extends string, Event extends string, Ctx, Effect extends string> {
  readonly guard:
    | ((input: { readonly ctx: Ctx; readonly event: Event; readonly payload: unknown }) => boolean)
    | null;
  readonly result: TransitionSuccess<State, Event, Effect>;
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
      const list = Object.keys(m) as K[];
      if (!list.length) throw fail(`empty ${k}`);
      return [m, list];
    };
    const [rawEvents, eventList] = reqMap<Event>("events");
    const [rawTransitions, stateList] = reqMap<State>("transitions");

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
    const failSingle = <Ev extends Event>(from: State, event: Ev): TransitionFailure<State, Ev> =>
      freeze({ ok: false as const, from, event, reason: "NO_TRANSITION" as const });
    const rawEdges: InternalEdgeDescriptor[] = [];

    interface ParsedBranch {
      readonly toState: State;
      readonly id: string | undefined;
      readonly guard: CompiledBranch<State, Event, Ctx, Effect>["guard"];
      readonly entries: readonly { readonly type: Effect; readonly data: unknown }[];
    }
    const parsedLists = new Map<unknown, readonly ParsedBranch[]>();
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
        const toState = reqState(own(rawBranch, "to"), loc);
        const idDesc = gpd(rawBranch, "id");
        const id: unknown = idDesc?.value;
        if (
          (idDesc && !("value" in idDesc)) ||
          (id !== undefined && (typeof id !== "string" || !ID_RE.test(id) || ids.has(id)))
        ) {
          throw inv(`id on ${loc}`);
        }
        if (id) ids.add(id);
        const rawGuard = own<CompiledBranch<State, Event, Ctx, Effect>["guard"]>(
          rawBranch,
          "guard",
        );
        if (rawGuard !== undefined && typeof rawGuard !== "function") {
          throw inv(`guard on ${loc}`);
        }
        const rawEffects = own(rawBranch, "effects");
        const snap = rawEffects === undefined ? [] : snapArr(rawEffects);
        const badEffect = () => inv(`effects on ${loc}`);
        if (!snap) throw badEffect();
        // A string entry is `{ type }`. An object entry is read through its own data properties
        // `type` and `data`, one time each, and its data is copied and deeply frozen.
        const entries = snap.map((entry) => {
          let type = entry;
          let data: unknown;
          if (typeof entry !== "string") {
            const p = isObj(entry) ? proto(entry) : 0;
            if (p !== OBJ_PROTO && p !== null) throw badEffect();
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
          return { type: type as Effect, data };
        });
        return { toState, id: id as string | undefined, guard: rawGuard ?? null, entries };
      });
    };

    const install = (
      fromState: string,
      sIdx: number,
      eventName: string,
      rawBranches: unknown,
      shared: boolean,
    ) => {
      const eIdx = eventLookup[eventName];
      if (eIdx === undefined) throw fail(`unknown event "${eventName}"`);
      if (rawBranches === undefined) return;
      if (terminalSet.has(fromState)) {
        throw fail(`terminal "${fromState}" has "${eventName}"`);
      }
      // A declaration is read one time: a shared block reuses it for each source state.
      let parsed = parsedLists.get(rawBranches);
      if (!parsed) {
        parsed = parseBranches(rawBranches, fromState, eventName);
        parsedLists.set(rawBranches, parsed);
      }
      const cellIdx = sIdx * E + eIdx;
      if (cells[cellIdx] !== undefined) {
        throw fail(`duplicate "${fromState}"."${eventName}"`);
      }

      const compiledBranches = parsed.map(({ toState, id, guard, entries }, branchIndex) => {
        const rule = `${esc(fromState)}:${esc(eventName)}:${id ?? branchIndex}`;
        const intents = entries.map(({ type, data }, pos) => {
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
            shared,
          }),
        );
        return freeze({ guard, result });
      });

      const firstBranch = compiledBranches[0];
      unconditionalCells[cellIdx] =
        compiledBranches.length === 1 && firstBranch?.guard === null
          ? firstBranch.result
          : undefined;
      failCells[cellIdx] = freeze({
        ok: false as const,
        from: fromState as State,
        event: eventName as Event,
        reason: "GUARD_BLOCKED" as const,
        refused: freeze(compiledBranches.map((b) => b.result.rule)),
      });
      if (eventRequiresPayload[eIdx]) {
        missCells[cellIdx] = freeze({
          ok: false as const,
          from: fromState as State,
          event: eventName as Event,
          reason: "MISSING_PAYLOAD" as const,
        });
      }
      cells[cellIdx] = freeze(compiledBranches);
    };

    const readMap = (rawMap: unknown, at: string) => {
      if (!isObj(rawMap)) throw inv(at);
      return Object.keys(rawMap).map((evName) => [evName, own(rawMap, evName)] as const);
    };
    const installMap = (
      sName: string,
      entries: (readonly [string, unknown])[],
      shared: boolean,
    ) => {
      const sIdx = stateLookup[sName] as number;
      for (const [evName, rawBranches] of entries)
        install(sName, sIdx, evName, rawBranches, shared);
    };

    for (const sName of stateList) {
      installMap(sName, readMap(own(rawTransitions, sName), `state "${sName}"`), false);
    }

    for (const block of optArr("shared")) {
      const fromSnap = snapArr(own(block, "from"));
      const rawOn = own(block, "on");
      if (!fromSnap?.length || !isObj(rawOn)) throw inv("shared");
      const onEntries = readMap(rawOn, "shared");
      for (const f of fromSnap) installMap(reqState(f, "shared"), onEntries, true);
    }

    const staticValidEvents = stateList.map((sName, s) =>
      freeze(
        eventList.filter((evName, e) => {
          const idx = s * E + e;
          if (cells[idx] !== undefined) return true;
          failCells[idx] = failSingle(sName, evName);
          return false;
        }),
      ),
    );

    const transitionFast = <Ev extends Event>(
      state: State,
      event: Ev,
      ctx: Ctx,
      payloadVal: unknown,
    ): TransitionResult<State, Ev, Effect> => {
      const sIdx = typeof state === "string" ? stateLookup[state] : undefined;
      const eIdx = typeof event === "string" ? eventLookup[event] : undefined;
      if (sIdx === undefined || eIdx === undefined) {
        // State first, then event. Built per call: the bad value is in it.
        return freeze({
          ok: false as const,
          from: state,
          event,
          reason: sIdx === undefined ? ("UNKNOWN_STATE" as const) : ("UNKNOWN_EVENT" as const),
        });
      }
      const cellIdx = sIdx * E + eIdx;
      // A payload event called without its payload stops before any guard (edge, payload, guards).
      if (payloadVal === undefined && missCells[cellIdx]) {
        return missCells[cellIdx] as TransitionFailure<State, Ev>;
      }
      const direct = unconditionalCells[cellIdx];
      if (direct !== undefined) return direct as TransitionSuccess<State, Ev, Effect>;
      const branches = cells[cellIdx];
      if (branches) {
        let input: { readonly ctx: Ctx; readonly event: Ev; readonly payload: unknown } | undefined;
        for (let branch = 0; branch < branches.length; branch++) {
          const b = branches[branch] as CompiledBranch<State, Event, Ctx, Effect>;
          const guardFn = b.guard;
          if (guardFn === null) return b.result as TransitionSuccess<State, Ev, Effect>;
          try {
            input ??= freeze({ ctx, event, payload: payloadVal });
            const ok: unknown = guardFn(input);
            if (ok === true) return b.result as TransitionSuccess<State, Ev, Effect>;
            if (ok !== false) {
              q(ok);
              throw new TypeError("non-boolean guard");
            }
          } catch (cause) {
            // Stop at the first fault: a later branch, guarded or not, never runs.
            return freeze({
              ok: false as const,
              from: state,
              event,
              reason: "GUARD_FAULT" as const,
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
