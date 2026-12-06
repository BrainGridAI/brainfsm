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

interface CompiledCell<State extends string, Event extends string, Ctx, Effect extends string> {
  readonly unconditional: TransitionSuccess<State, Event, Effect> | undefined;
  readonly branches: readonly CompiledBranch<State, Event, Ctx, Effect>[];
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

  const rawName = isObj(config) && typeof config.name === "string" ? config.name : "";
  const fail = (d: string) =>
    new InvalidMachineDefinitionError(rawName.trim() ? rawName : "<unnamed>", d);
  const unknownState = (label: string, s: unknown) =>
    fail(`${label} state "${String(s)}" missing from transitions`);

  if (!rawName.trim()) throw fail("blank name");
  if (!isObj(config.events)) throw fail("invalid events");
  const eventList = Object.keys(config.events) as Event[];
  if (!eventList.length) throw fail("empty events");

  if (!isObj(config.transitions)) throw fail("invalid transitions");
  const stateList = Object.keys(config.transitions) as State[];
  if (!stateList.length) throw fail("empty transitions");

  const stateIndex = new Map<string, number>();
  stateList.forEach((s, i) => {
    stateIndex.set(s, i);
  });

  const eventIndex = new Map<string, number>();
  const eventRequiresPayload = eventList.map((ev, i) => {
    eventIndex.set(ev, i);
    const m = config.events[ev];
    if (m !== null && (!isObj(m) || m.__payload !== true)) throw fail(`invalid event "${ev}"`);
    return m !== null;
  });

  if (!stateIndex.has(config.initial)) throw unknownState("initial", config.initial);

  const terminalList: Terminal[] = [];
  const terminalSet = new Set<string>();
  if (config.terminal !== undefined) {
    if (!Array.isArray(config.terminal)) throw fail("invalid terminal");
    for (const term of config.terminal) {
      if (!stateIndex.has(term)) throw unknownState("terminal", term);
      if (!terminalSet.has(term)) {
        terminalSet.add(term);
        terminalList.push(term);
      }
    }
  }

  const S = stateList.length;
  const E = eventList.length;
  const cells = new Array<CompiledCell<State, Event, Ctx, Effect> | undefined>(S * E);
  const noTransitionSingletons = new Array<TransitionFailure<State, Event>>(S * E);
  const guardBlockedSingletons = new Array<TransitionFailure<State, Event>>(S * E);
  const failSingle = <Ev extends Event>(
    from: State,
    event: Ev,
    reason: "NO_TRANSITION" | "GUARD_BLOCKED",
  ): TransitionFailure<State, Ev> => freeze({ ok: false as const, from, event, reason });

  for (let s = 0; s < S; s++) {
    const sName = stateList[s];
    if (sName === undefined) continue;
    for (let e = 0; e < E; e++) {
      const eName = eventList[e];
      if (eName === undefined) continue;
      const idx = s * E + e;
      noTransitionSingletons[idx] = failSingle(sName, eName, "NO_TRANSITION");
      guardBlockedSingletons[idx] = failSingle(sName, eName, "GUARD_BLOCKED");
    }
  }

  const rawEdges: InternalEdgeDescriptor[] = [];

  const install = (fromState: string, eventName: string, rawBranches: unknown, shared: boolean) => {
    const sIdx = stateIndex.get(fromState);
    if (sIdx === undefined) throw unknownState("source", fromState);
    if (terminalSet.has(fromState)) {
      throw fail(`terminal state "${fromState}" has outgoing "${eventName}"`);
    }
    const eIdx = eventIndex.get(eventName);
    if (eIdx === undefined) throw fail(`undeclared event "${eventName}" on "${fromState}"`);
    if (!Array.isArray(rawBranches) || !rawBranches.length) {
      throw fail(`empty branches for "${eventName}" on "${fromState}"`);
    }
    const cellIdx = sIdx * E + eIdx;
    if (cells[cellIdx] !== undefined) {
      throw fail(`duplicate ("${fromState}", "${eventName}")`);
    }

    const compiledBranches = rawBranches.map((rawBranch, branchIndex) => {
      const b = rawBranch as TransitionBranch<State, Event, Ctx, unknown, Effect> | undefined;
      if (!isObj(b) || typeof b.to !== "string" || !stateIndex.has(b.to)) {
        throw unknownState("target", b?.to);
      }
      if (b.guard !== undefined && typeof b.guard !== "function") throw fail("invalid guard");
      if (b.effects !== undefined && !Array.isArray(b.effects)) throw fail("invalid effects");

      const effects = freeze(b.effects ? ([...b.effects] as Effect[]) : ([] as Effect[]));
      const result: TransitionSuccess<State, Event, Effect> = freeze({
        ok: true as const,
        from: fromState as State,
        event: eventName as Event,
        to: b.to,
        effects,
      });
      const guard = b.guard ?? null;
      rawEdges.push(
        freeze({
          from: fromState,
          to: b.to,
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
    cells[cellIdx] = freeze({
      unconditional:
        compiledBranches.length === 1 && firstBranch?.guard === null
          ? firstBranch.result
          : undefined,
      branches: freeze(compiledBranches),
    });
  };

  for (const sName of stateList) {
    const stateMap = config.transitions[sName];
    if (!isObj(stateMap)) throw fail(`invalid state "${sName}"`);
    for (const evName of Object.keys(stateMap)) {
      const entry = (stateMap as Record<string, unknown>)[evName];
      if (entry !== undefined) install(sName, evName, entry, false);
    }
  }

  if (config.shared !== undefined) {
    if (!Array.isArray(config.shared)) throw fail("invalid shared");
    for (const block of config.shared) {
      if (!isObj(block) || !Array.isArray(block.from) || !block.from.length || !isObj(block.on)) {
        throw fail("invalid shared block");
      }
      const sharedEvents = Object.keys(block.on);
      for (const f of block.from) {
        const fromState = String(f);
        if (!stateIndex.has(fromState)) throw unknownState("shared", fromState);
        for (const evName of sharedEvents) {
          const entry = (block.on as Record<string, unknown>)[evName];
          if (entry !== undefined) install(fromState, evName, entry, true);
        }
      }
    }
  }

  const staticValidEvents = stateList.map((_, s) =>
    freeze(eventList.filter((__, e) => cells[s * E + e] !== undefined)),
  );
  const frozenStates = freeze([...stateList]);
  const frozenTerminal = freeze([...terminalList]);
  const frozenEvents = freeze([...eventList]);
  const frozenEdges = freeze(rawEdges);

  let lastGuardError: unknown;

  const transitionFast = <Ev extends Event>(
    state: State,
    event: Ev,
    ctx: Ctx,
    payloadVal: unknown,
  ): TransitionResult<State, Ev, Effect> => {
    const sIdx = stateIndex.get(state);
    const eIdx = eventIndex.get(event);
    if (sIdx === undefined || eIdx === undefined) {
      return failSingle(state, event, "NO_TRANSITION");
    }
    const cellIdx = sIdx * E + eIdx;
    const cell = cells[cellIdx];
    if (cell === undefined) return noTransitionSingletons[cellIdx] as TransitionFailure<State, Ev>;
    if (cell.unconditional !== undefined) {
      return cell.unconditional as TransitionSuccess<State, Ev, Effect>;
    }
    const branches = cell.branches;
    const input = { ctx, event, payload: payloadVal };
    for (let i = 0; i < branches.length; i++) {
      const b = branches[i];
      if (!b) continue;
      if (b.guard === null) return b.result as TransitionSuccess<State, Ev, Effect>;
      try {
        if (b.guard(input)) return b.result as TransitionSuccess<State, Ev, Effect>;
      } catch (err) {
        lastGuardError = err;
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
    lastGuardError = undefined;
    const result = transitionFast(state, event, ctx, payloadVal);
    if (lastGuardError !== undefined) {
      const err = lastGuardError;
      lastGuardError = undefined;
      return { result, guardError: err };
    }
    return { result };
  };

  const validEvents = (state: State, ctx?: Ctx): readonly Event[] => {
    const sIdx = stateIndex.get(state);
    if (sIdx === undefined) return EMPTY_FROZEN;
    if (ctx === undefined) return staticValidEvents[sIdx] ?? EMPTY_FROZEN;
    const matched: Event[] = [];
    for (let e = 0; e < E; e++) {
      if (cells[sIdx * E + e] === undefined) continue;
      const ev = eventList[e];
      if (ev === undefined) continue;
      if (eventRequiresPayload[e] || transitionFast(state, ev, ctx, undefined).ok) {
        matched.push(ev);
      }
    }
    return freeze(matched);
  };

  const internal: MachineInternal<State, Event, Ctx, Effect> = freeze({
    correlate: config.correlate,
    edges: frozenEdges,
    evaluate: evaluateDetailed,
  });

  const machine: Machine<State, Event, Ctx, Effect, Terminal, EventsMap> = {
    name: rawName,
    initial: config.initial,
    states: frozenStates,
    terminal: frozenTerminal,
    events: frozenEvents,
    transition: (s, e, ctx, ...p) => transitionFast(s, e, ctx, p[0]),
    assert(s, e, ctx, ...p) {
      const { result, guardError } = evaluateDetailed(s, e, ctx, p[0]);
      if (result.ok) return result;
      if (result.reason === "NO_TRANSITION") {
        throw new NoTransitionError(rawName, s, e, validEvents(s));
      }
      throw new GuardBlockedError(rawName, s, e, guardError);
    },
    can: (s, e, ctx, ...p) => transitionFast(s, e, ctx, p[0]).ok,
    validEvents,
    isTerminal: (s): s is Terminal => terminalSet.has(s),
  };

  Object.defineProperty(machine, INTERNAL_SYMBOL, { value: internal });
  return freeze(machine);
}
