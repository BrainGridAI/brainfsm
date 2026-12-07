import { GuardBlockedError, InvalidMachineDefinitionError, NoTransitionError } from "./errors.js";
import {
  type ContextMarker,
  type EventsRecord,
  INTERNAL_SYMBOL,
  type InternalEdgeDescriptor,
  type InternalEvaluation,
  type Machine,
  type MachineConfig,
  type MachineInternal,
  type PayloadMarker,
  type TransitionBranch,
  type TransitionFailure,
  type TransitionResult,
  type TransitionSuccess,
} from "./types.js";

const freeze = Object.freeze;
const EMPTY_FROZEN: readonly never[] = freeze([]);
const CONTEXT_MARKER = freeze({});
const PAYLOAD_MARKER = freeze({ __payload: true as const });

export function context<Ctx>(): ContextMarker<Ctx> {
  return CONTEXT_MARKER as ContextMarker<Ctx>;
}

export function payload<P>(): PayloadMarker<P> {
  return PAYLOAD_MARKER as PayloadMarker<P>;
}

interface CompiledBranch<State extends string, Event extends string, Ctx, Effect extends string> {
  readonly guard:
    | ((input: { readonly ctx: Ctx; readonly event: Event; readonly payload: unknown }) => boolean)
    | null;
  readonly result: TransitionSuccess<State, Event, Effect>;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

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

  const rawNameVal = isObj(config) ? config.name : undefined;
  const rawName = typeof rawNameVal === "string" ? rawNameVal : "";
  const trimmedName = rawName.trim();
  const fail = (d: string) =>
    new InvalidMachineDefinitionError(trimmedName ? rawName : "<unnamed>", d);
  const str = (v: unknown): string => {
    try {
      return String(v);
    } catch {
      return "[object]";
    }
  };
  const unknownState = (label: string, s: unknown) => fail(`${label} "${str(s)}" unknown`);

  if (!trimmedName) throw fail("blank name");
  const rawEvents = config.events;
  if (!isObj(rawEvents)) throw fail("invalid events");
  const eventList = Object.keys(rawEvents) as Event[];
  if (!eventList.length) throw fail("empty events");

  const rawTransitions = config.transitions;
  if (!isObj(rawTransitions)) throw fail("invalid transitions");
  const stateList = Object.keys(rawTransitions) as State[];
  if (!stateList.length) throw fail("empty transitions");

  const rawCorrelate = config.correlate;
  if (rawCorrelate !== undefined && typeof rawCorrelate !== "function") {
    throw fail("invalid correlate");
  }

  const stateLookup: Record<string, number | undefined> = Object.create(null);
  stateList.forEach((s, i) => {
    stateLookup[s] = i;
  });

  const eventLookup: Record<string, number | undefined> = Object.create(null);
  const eventRequiresPayload = eventList.map((ev, i) => {
    eventLookup[ev] = i;
    const m = rawEvents[ev];
    if (m !== null && (!isObj(m) || m.__payload !== true)) throw fail(`invalid event "${ev}"`);
    return m !== null;
  });

  const initialState = config.initial;
  if (typeof initialState !== "string" || stateLookup[initialState] === undefined) {
    throw unknownState("initial", initialState);
  }

  const terminalList: Terminal[] = [];
  const terminalLookup: Record<string, true | undefined> = Object.create(null);
  const rawTerminal = config.terminal;
  if (rawTerminal !== undefined) {
    if (!Array.isArray(rawTerminal)) throw fail("invalid terminal");
    for (const term of rawTerminal) {
      if (typeof term !== "string" || stateLookup[term] === undefined) {
        throw unknownState("terminal", term);
      }
      if (terminalLookup[term] === undefined) {
        terminalLookup[term] = true;
        terminalList.push(term as Terminal);
      }
    }
  }

  const E = eventList.length;
  const cells: Array<readonly CompiledBranch<State, Event, Ctx, Effect>[] | undefined> = [];
  const unconditionalCells: Array<TransitionSuccess<State, Event, Effect> | undefined> = [];
  const noTransitionSingletons: Array<TransitionFailure<State, Event> | undefined> = [];
  const guardBlockedSingletons: Array<TransitionFailure<State, Event> | undefined> = [];
  const failSingle = <Ev extends Event>(
    from: State,
    event: Ev,
    reason: "NO_TRANSITION" | "GUARD_BLOCKED",
  ): TransitionFailure<State, Ev> => freeze({ ok: false as const, from, event, reason });

  const rawEdges: InternalEdgeDescriptor[] = [];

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
    if (terminalLookup[fromState]) {
      throw fail(`terminal "${fromState}" has "${eventName}"`);
    }
    if (!Array.isArray(rawBranches) || !rawBranches.length) {
      throw fail(`empty "${fromState}"."${eventName}"`);
    }
    const cellIdx = sIdx * E + eIdx;
    if (cells[cellIdx] !== undefined) {
      throw fail(`duplicate "${fromState}"."${eventName}"`);
    }

    const compiledBranches = Array.from(rawBranches, (rawBranch, branchIndex) => {
      const loc = `"${fromState}"."${eventName}"[${branchIndex}]`;
      const b = rawBranch as TransitionBranch<State, Event, Ctx, unknown, Effect> | undefined;
      const toState = isObj(b) ? b.to : undefined;
      if (!isObj(b) || typeof toState !== "string" || stateLookup[toState] === undefined) {
        throw unknownState(`target on ${loc}`, toState);
      }
      const rawGuard = b.guard;
      if (rawGuard !== undefined && typeof rawGuard !== "function") {
        throw fail(`invalid guard on ${loc}`);
      }
      const rawEffects = b.effects;
      let effectsList: Effect[] = [];
      if (rawEffects !== undefined) {
        if (!Array.isArray(rawEffects)) throw fail(`invalid effects on ${loc}`);
        const snap = [...rawEffects];
        if (!snap.every((ef) => typeof ef === "string")) {
          throw fail(`invalid effects on ${loc}`);
        }
        effectsList = snap as Effect[];
      }

      const effects = freeze(effectsList);
      const result: TransitionSuccess<State, Event, Effect> = freeze({
        ok: true as const,
        from: fromState as State,
        event: eventName as Event,
        to: toState,
        effects,
      });
      const guard = rawGuard ?? null;
      rawEdges.push(
        freeze({
          from: fromState,
          to: toState,
          event: eventName,
          branchIndex,
          guard,
          effects,
          shared,
        }),
      );
      return freeze({ guard, result });
    });

    const firstBranch = compiledBranches[0];
    const unconditional =
      compiledBranches.length === 1 && firstBranch?.guard === null ? firstBranch.result : undefined;
    unconditionalCells[cellIdx] = unconditional;
    if (unconditional === undefined) {
      guardBlockedSingletons[cellIdx] = failSingle(
        fromState as State,
        eventName as Event,
        "GUARD_BLOCKED",
      );
    }
    cells[cellIdx] = freeze(compiledBranches);
  };

  stateList.forEach((sName, sIdx) => {
    const stateMap = rawTransitions[sName];
    if (!isObj(stateMap)) throw fail(`invalid state "${sName}"`);
    for (const evName of Object.keys(stateMap)) {
      install(sName, sIdx, evName, (stateMap as Record<string, unknown>)[evName], false);
    }
  });

  const rawShared = config.shared;
  if (rawShared !== undefined) {
    if (!Array.isArray(rawShared)) throw fail("invalid shared");
    for (const block of rawShared) {
      const rawFrom = isObj(block) ? block.from : undefined;
      const rawOn = isObj(block) ? block.on : undefined;
      if (!isObj(block) || !Array.isArray(rawFrom) || !rawFrom.length || !isObj(rawOn)) {
        throw fail("invalid shared");
      }
      const sharedEvents = Object.keys(rawOn);
      for (const f of rawFrom) {
        if (typeof f !== "string" || stateLookup[f] === undefined) throw unknownState("shared", f);
        for (const evName of sharedEvents) {
          install(
            f,
            stateLookup[f] as number,
            evName,
            (rawOn as Record<string, unknown>)[evName],
            true,
          );
        }
      }
    }
  }

  const staticValidEvents = stateList.map((sName, s) =>
    freeze(
      eventList.filter((evName, e) => {
        const idx = s * E + e;
        if (cells[idx] !== undefined) return true;
        noTransitionSingletons[idx] = failSingle(sName, evName, "NO_TRANSITION");
        return false;
      }),
    ),
  );

  freeze(stateLookup);
  freeze(eventLookup);
  freeze(terminalLookup);

  const transitionFast = <Ev extends Event>(
    state: State,
    event: Ev,
    ctx: Ctx,
    payloadVal: unknown,
    onGuardErr?: (err: unknown) => void,
  ): TransitionResult<State, Ev, Effect> => {
    const sIdx = typeof state === "string" ? stateLookup[state] : undefined;
    const eIdx = typeof event === "string" ? eventLookup[event] : undefined;
    if (sIdx === undefined || eIdx === undefined) {
      return failSingle(state, event, "NO_TRANSITION");
    }
    const cellIdx = sIdx * E + eIdx;
    const direct = unconditionalCells[cellIdx];
    if (direct !== undefined) return direct as TransitionSuccess<State, Ev, Effect>;
    const branches = cells[cellIdx];
    if (branches === undefined) {
      return noTransitionSingletons[cellIdx] as TransitionFailure<State, Ev>;
    }
    const input = freeze({ ctx, event, payload: payloadVal });
    for (let i = 0; i < branches.length; i++) {
      const b = branches[i];
      if (!b) continue;
      if (b.guard === null) return b.result as TransitionSuccess<State, Ev, Effect>;
      try {
        const ok: unknown = b.guard(input);
        if (ok === true) return b.result as TransitionSuccess<State, Ev, Effect>;
        if (ok !== false) {
          if (Object.prototype.toString.call(ok) === "[object Promise]") {
            (ok as Promise<unknown>).catch(() => {});
          }
          throw new TypeError("non-boolean guard");
        }
      } catch (err) {
        if (onGuardErr) onGuardErr(err);
        return guardBlockedSingletons[cellIdx] as TransitionFailure<State, Ev>;
      }
    }
    return guardBlockedSingletons[cellIdx] as TransitionFailure<State, Ev>;
  };

  const evaluateDetailed = <Ev extends Event>(
    state: State,
    event: Ev,
    ctx: Ctx,
    payloadVal: unknown,
  ): InternalEvaluation<State, Ev, Effect> => {
    let hasErr = false;
    let guardError: unknown;
    const result = transitionFast(state, event, ctx, payloadVal, (err) => {
      hasErr = true;
      guardError = err;
    });
    return hasErr ? { result, guardError } : { result };
  };

  const validEvents = (state: State, ctx?: Ctx): readonly Event[] => {
    const sIdx = typeof state === "string" ? stateLookup[state] : undefined;
    if (sIdx === undefined) return EMPTY_FROZEN;
    if (ctx === undefined) return staticValidEvents[sIdx] ?? EMPTY_FROZEN;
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
    evaluate: evaluateDetailed,
  });

  const machine: Machine<State, Event, Ctx, Effect, Terminal, EventsMap> = {
    name: rawName,
    initial: initialState,
    states: freeze(stateList),
    terminal: freeze(terminalList),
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
    assert(s, e, ctx, ...p) {
      const { result, guardError } = evaluateDetailed(s, e, ctx, p[0]);
      if (result.ok) return result;
      if (result.reason === "NO_TRANSITION") {
        throw new NoTransitionError(rawName, s, e, validEvents(s));
      }
      throw new GuardBlockedError(rawName, s, e, guardError);
    },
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
    isTerminal: (s): s is Terminal => typeof s === "string" && terminalLookup[s] === true,
  };

  Object.defineProperty(machine, INTERNAL_SYMBOL, { value: internal });
  return freeze(machine);
}
