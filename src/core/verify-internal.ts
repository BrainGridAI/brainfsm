import type {
  AnyMachine,
  MachineCtx,
  MachineEffect,
  MachineEvent,
  MachineInternal,
  MachineState,
} from "./types.js";

const freeze = Object.freeze;
const INTERNAL_SYMBOL = Symbol.for("brainfsm.internal");
const wsHas = WeakSet.prototype.has;
const gReg = globalThis as unknown as Record<symbol, unknown>;
let MACHINE_REGISTRY = gReg[INTERNAL_SYMBOL] as WeakSet<object> | null;
try {
  if (!MACHINE_REGISTRY || Object.getPrototypeOf(MACHINE_REGISTRY) !== WeakSet.prototype) throw 0;
  wsHas.call(MACHINE_REGISTRY, WeakSet);
} catch {
  const fresh = new WeakSet();
  try {
    Object.defineProperty(gReg, INTERNAL_SYMBOL, { value: fresh });
  } catch {}
  MACHINE_REGISTRY = gReg[INTERNAL_SYMBOL] === fresh ? fresh : null;
}

const safeFallbackName = (machine: unknown): string => {
  try {
    if (machine !== null && typeof machine === "object" && Object.hasOwn(machine, "name")) {
      const desc = Object.getOwnPropertyDescriptor(machine, "name");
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
  try {
    isBranded =
      machine !== null &&
      typeof machine === "object" &&
      MACHINE_REGISTRY !== null &&
      wsHas.call(MACHINE_REGISTRY, machine);
  } catch {
    isBranded = false;
  }
  if (!isBranded) {
    throw createError(safeFallbackName(machine));
  }

  const fallbackName = safeFallbackName(machine);

  const attached = (machine as unknown as Record<symbol, unknown>)[INTERNAL_SYMBOL] as
    | MachineInternal<State, Event, Ctx, Effect>
    | undefined;
  if (
    !attached ||
    typeof machine.name !== "string" ||
    typeof machine.initial !== "string" ||
    !Array.isArray(machine.states) ||
    !Array.isArray(machine.terminal) ||
    !Array.isArray(machine.events) ||
    typeof attached.evaluate !== "function" ||
    typeof attached.hasPayload !== "function" ||
    !Array.isArray(attached.edges)
  ) {
    throw createError(fallbackName);
  }

  const states = freeze([...machine.states]) as readonly State[];
  const terminal = freeze([...machine.terminal]) as readonly State[];
  const events = freeze([...machine.events]) as readonly Event[];
  if (
    !(states as readonly unknown[]).every((st) => typeof st === "string") ||
    !(events as readonly unknown[]).every((ev) => typeof ev === "string")
  ) {
    throw createError(machine.name);
  }

  const declaredStates = new Set<string>(states);
  const declaredEvents = new Set<string>(events);
  if (
    !declaredStates.has(machine.initial) ||
    !(terminal as readonly unknown[]).every((t) => typeof t === "string" && declaredStates.has(t))
  ) {
    throw createError(machine.name);
  }

  for (const edge of attached.edges) {
    if (
      !edge ||
      typeof edge.from !== "string" ||
      typeof edge.to !== "string" ||
      typeof edge.event !== "string" ||
      !declaredStates.has(edge.from) ||
      !declaredStates.has(edge.to) ||
      !declaredEvents.has(edge.event) ||
      typeof edge.branchIndex !== "number" ||
      !Number.isInteger(edge.branchIndex) ||
      edge.branchIndex < 0 ||
      (edge.guard !== null && typeof edge.guard !== "function") ||
      typeof edge.shared !== "boolean" ||
      !Array.isArray(edge.effects) ||
      !edge.effects.every((ef: unknown) => typeof ef === "string")
    ) {
      throw createError(machine.name);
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
