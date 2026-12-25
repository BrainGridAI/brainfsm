import { defineMachine } from "./machine.js";
import type {
  AnyMachine,
  MachineCtx,
  MachineEffect,
  MachineEvent,
  MachineInternal,
  MachineState,
} from "./types.js";

const freeze = Object.freeze;
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const gpd = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};
const INTERNAL_SYMBOL = Symbol.for("brainfsm.internal");
const wsHas = WeakSet.prototype.has;
const MACHINE_REGISTRY = gpd(defineMachine, INTERNAL_SYMBOL)?.value as WeakSet<object>;

const safeFallbackName = (machine: unknown): string => {
  try {
    if (machine !== null && typeof machine === "object" && Object.hasOwn(machine, "name")) {
      const desc = gpd(machine, "name");
      if (desc && "value" in desc && typeof desc.value === "string" && desc.value.trim()) {
        return desc.value;
      }
    }
  } catch {
    // Ignore revoked Proxy traps or hostile descriptor hooks on untrusted inputs.
  }
  return "<invalid>";
};

export interface VerifiedMachineBundle<
  State extends string,
  Event extends string,
  Ctx,
  Effect extends string,
> {
  readonly name: string;
  readonly initial: State;
  readonly states: readonly State[];
  readonly terminal: readonly State[];
  readonly events: readonly Event[];
  readonly declaredStates: ReadonlySet<string>;
  readonly declaredEvents: ReadonlySet<string>;
  readonly internal: MachineInternal<State, Event, Ctx, Effect>;
}

/**
 * Verifies the cross-module `defineMachine` brand and structural metadata invariants,
 * returning frozen metadata snapshots.
 */
export function unwrapDefinedMachine<M extends AnyMachine>(
  machine: M,
  createError: (machineName: string) => Error,
): VerifiedMachineBundle<MachineState<M>, MachineEvent<M>, MachineCtx<M>, MachineEffect<M>> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;
  type Ctx = MachineCtx<M>;
  type Effect = MachineEffect<M>;

  let isBranded = false;
  let internalDesc: PropertyDescriptor | undefined;
  try {
    isBranded =
      machine !== null && typeof machine === "object" && wsHas.call(MACHINE_REGISTRY, machine);
    if (isBranded) {
      internalDesc = gpd(machine, INTERNAL_SYMBOL);
    }
  } catch {
    isBranded = false;
  }
  if (
    !isBranded ||
    !internalDesc ||
    internalDesc.configurable ||
    internalDesc.writable ||
    internalDesc.enumerable ||
    !("value" in internalDesc)
  ) {
    throw createError(safeFallbackName(machine));
  }

  const fallbackName = safeFallbackName(machine);

  const attached = internalDesc.value as MachineInternal<State, Event, Ctx, Effect> | undefined;
  if (
    !attached ||
    !Object.isFrozen(machine) ||
    typeof machine.name !== "string" ||
    machine.name.trim().length === 0 ||
    machine.name.trim() !== machine.name ||
    typeof machine.initial !== "string" ||
    !Array.isArray(machine.states) ||
    !Array.isArray(machine.terminal) ||
    !Array.isArray(machine.events) ||
    !Object.isFrozen(machine.states) ||
    !Object.isFrozen(machine.terminal) ||
    !Object.isFrozen(machine.events) ||
    typeof machine.transition !== "function" ||
    typeof machine.assert !== "function" ||
    typeof machine.can !== "function" ||
    typeof machine.validEvents !== "function" ||
    typeof machine.isTerminal !== "function" ||
    (attached.correlate !== undefined && typeof attached.correlate !== "function") ||
    typeof attached.evaluate !== "function" ||
    typeof attached.hasPayload !== "function" ||
    !Array.isArray(attached.edges) ||
    !Object.isFrozen(attached.edges)
  ) {
    throw createError(fallbackName);
  }

  const states = freeze([...machine.states]) as readonly State[];
  const terminal = freeze([...machine.terminal]) as readonly State[];
  const events = freeze([...machine.events]) as readonly Event[];
  if (
    states.length === 0 ||
    // No events only for a write-once machine: one state, the initial one, declared terminal.
    (events.length === 0 &&
      (states.length !== 1 || terminal.length !== 1 || terminal[0] !== machine.initial)) ||
    !(states as readonly unknown[]).every((st) => typeof st === "string") ||
    !(events as readonly unknown[]).every((ev) => typeof ev === "string")
  ) {
    throw createError(machine.name);
  }

  const declaredStates = new Set<string>(states);
  const declaredEvents = new Set<string>(events);
  const terminalSet = new Set<string>();
  for (const t of terminal as readonly unknown[]) {
    if (typeof t !== "string" || !declaredStates.has(t) || terminalSet.has(t)) {
      throw createError(machine.name);
    }
    terminalSet.add(t);
  }
  if (
    declaredStates.size !== states.length ||
    declaredEvents.size !== events.length ||
    !declaredStates.has(machine.initial)
  ) {
    throw createError(machine.name);
  }

  const cellBranchState = new Map<string, { nextBranchIdx: number; shared: boolean }>();
  for (const edge of attached.edges) {
    if (
      !edge ||
      !Object.isFrozen(edge) ||
      typeof edge.from !== "string" ||
      typeof edge.to !== "string" ||
      typeof edge.event !== "string" ||
      typeof edge.rule !== "string" ||
      !declaredStates.has(edge.from) ||
      !declaredStates.has(edge.to) ||
      !declaredEvents.has(edge.event) ||
      terminalSet.has(edge.from) ||
      typeof edge.branchIndex !== "number" ||
      !Number.isInteger(edge.branchIndex) ||
      edge.branchIndex < 0 ||
      (edge.guard !== null && typeof edge.guard !== "function") ||
      typeof edge.shared !== "boolean" ||
      !Array.isArray(edge.effects) ||
      !Object.isFrozen(edge.effects) ||
      !edge.effects.every((ef: unknown) => typeof ef === "string")
    ) {
      throw createError(machine.name);
    }
    const cellKey = `${edge.from.length}:${edge.from}:${edge.event}`;
    const existingCell = cellBranchState.get(cellKey);
    if (!existingCell) {
      if (edge.branchIndex !== 0) {
        throw createError(machine.name);
      }
      cellBranchState.set(cellKey, { nextBranchIdx: 1, shared: edge.shared });
    } else {
      if (edge.branchIndex !== existingCell.nextBranchIdx || edge.shared !== existingCell.shared) {
        throw createError(machine.name);
      }
      existingCell.nextBranchIdx++;
    }
  }

  return {
    name: machine.name,
    initial: machine.initial as State,
    states,
    terminal,
    events,
    declaredStates,
    declaredEvents,
    internal: attached,
  };
}
