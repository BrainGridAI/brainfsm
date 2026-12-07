import {
  type GraphViolationRecord,
  InvalidMachineDefinitionError,
  MachineVerificationError,
} from "../core/errors.js";
import {
  type AnyMachine,
  INTERNAL_SYMBOL,
  type InternalEdgeDescriptor,
  type MachineCtx,
  type MachineEffect,
  type MachineEvent,
  type MachineInternal,
  type MachineState,
} from "../core/types.js";

const freeze = Object.freeze;

export interface VerifyMachineOptions<State extends string> {
  readonly allowUnreachable?: readonly State[] | undefined;
}

export type GraphViolation = GraphViolationRecord;

export interface MachineAnalysis<State extends string, _Event extends string = string> {
  readonly machineName: string;
  readonly reachableStates: readonly State[];
  readonly allowedUnreachableStates: readonly State[];
  readonly violations: readonly GraphViolation[];
}

export function analyzeMachine<M extends AnyMachine>(
  machine: M,
  options?: VerifyMachineOptions<MachineState<M>>,
): MachineAnalysis<MachineState<M>, MachineEvent<M>> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;
  type Ctx = MachineCtx<M>;
  type Effect = MachineEffect<M>;

  const internal = (machine as unknown as Record<symbol, unknown> | null)?.[INTERNAL_SYMBOL] as
    | MachineInternal<State, Event, Ctx, Effect>
    | undefined;
  if (
    !machine ||
    typeof machine.name !== "string" ||
    typeof machine.initial !== "string" ||
    !Array.isArray(machine.states) ||
    !Array.isArray(machine.terminal) ||
    !Array.isArray(machine.events) ||
    !internal ||
    typeof internal.evaluate !== "function" ||
    typeof internal.hasPayload !== "function" ||
    !Array.isArray(internal.edges)
  ) {
    throw new InvalidMachineDefinitionError(
      String(machine?.name ?? "<invalid>"),
      "analyzeMachine requires a machine created by defineMachine",
    );
  }

  if (
    !(machine.states as readonly unknown[]).every((s) => typeof s === "string") ||
    !(machine.events as readonly unknown[]).every((e) => typeof e === "string")
  ) {
    throw new InvalidMachineDefinitionError(
      machine.name,
      "analyzeMachine requires a machine created by defineMachine",
    );
  }
  const declaredStates = new Set<string>(machine.states);
  const declaredEvents = new Set<string>(machine.events);
  if (
    !declaredStates.has(machine.initial) ||
    !machine.terminal.every((t) => typeof t === "string" && declaredStates.has(t))
  ) {
    throw new InvalidMachineDefinitionError(
      machine.name,
      "analyzeMachine requires a machine created by defineMachine",
    );
  }
  const allowSet = new Set<string>();
  if (options?.allowUnreachable !== undefined) {
    if (!Array.isArray(options.allowUnreachable)) {
      throw new InvalidMachineDefinitionError(machine.name, "allowUnreachable must be an array");
    }
    for (const allowed of options.allowUnreachable) {
      if (!declaredStates.has(allowed)) {
        throw new InvalidMachineDefinitionError(
          machine.name,
          `allowUnreachable state "${String(allowed)}" missing from transitions`,
        );
      }
      allowSet.add(allowed);
    }
  }

  const terminalSet = new Set<string>(machine.terminal);
  const outgoing = new Map<string, InternalEdgeDescriptor[]>();
  const reverse = new Map<string, string[]>();

  for (const s of machine.states) {
    outgoing.set(s, []);
    reverse.set(s, []);
  }

  for (const edge of internal.edges) {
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
      typeof edge.shared !== "boolean" ||
      !Array.isArray(edge.effects) ||
      !edge.effects.every((ef: unknown) => typeof ef === "string")
    ) {
      throw new InvalidMachineDefinitionError(
        machine.name,
        "analyzeMachine requires a machine created by defineMachine",
      );
    }
    outgoing.get(edge.from)?.push(edge);
    reverse.get(edge.to)?.push(edge.from);
  }

  // 1. Forward BFS from initial
  const reachableSet = new Set<string>([machine.initial]);
  const forwardQueue: string[] = [machine.initial];
  while (forwardQueue.length > 0) {
    const current = forwardQueue.shift();
    if (current === undefined) continue;
    const edges = outgoing.get(current) ?? [];
    for (const edge of edges) {
      if (!reachableSet.has(edge.to)) {
        reachableSet.add(edge.to);
        forwardQueue.push(edge.to);
      }
    }
  }

  const violations: GraphViolation[] = [];

  for (const state of machine.states) {
    if (!reachableSet.has(state) && !allowSet.has(state)) {
      violations.push(
        freeze({
          kind: "UNREACHABLE_STATE",
          state,
          message: `State "${state}" is unreachable from initial state "${machine.initial}"`,
        }),
      );
    }
  }

  // 2. Trap-state check (reverse co-reachability to terminal, or non-self exit when terminal is empty)
  if (machine.terminal.length > 0) {
    const coReachable = new Set<string>(machine.terminal);
    const revQueue: string[] = [...machine.terminal];
    while (revQueue.length > 0) {
      const target = revQueue.shift();
      if (target === undefined) continue;
      const preds = reverse.get(target) ?? [];
      for (const pred of preds) {
        if (!coReachable.has(pred)) {
          coReachable.add(pred);
          revQueue.push(pred);
        }
      }
    }

    for (const state of machine.states) {
      const isAllowedUnreachable = allowSet.has(state) && !reachableSet.has(state);
      if (!terminalSet.has(state) && !isAllowedUnreachable && !coReachable.has(state)) {
        violations.push(
          freeze({
            kind: "TRAP_STATE",
            state,
            message: `Non-terminal trap state "${state}" has no path to any terminal state`,
          }),
        );
      }
    }
  } else {
    for (const state of machine.states) {
      if (allowSet.has(state) && !reachableSet.has(state)) continue;
      const edges = outgoing.get(state) ?? [];
      const hasExternalExit = edges.some((e) => e.to !== state);
      if (!hasExternalExit) {
        violations.push(
          freeze({
            kind: "TRAP_STATE",
            state,
            message: `Trap state "${state}" has no outgoing edge to another state`,
          }),
        );
      }
    }
  }

  // 3. Shadowed branch check (nested Map avoids delimiter collisions on state/event names containing NUL)
  const groupedByState = new Map<string, Map<string, InternalEdgeDescriptor[]>>();
  for (const edge of internal.edges) {
    let byEvent = groupedByState.get(edge.from);
    if (!byEvent) {
      byEvent = new Map<string, InternalEdgeDescriptor[]>();
      groupedByState.set(edge.from, byEvent);
    }
    const list = byEvent.get(edge.event);
    if (list) {
      list.push(edge);
    } else {
      byEvent.set(edge.event, [edge]);
    }
  }

  for (const byEvent of groupedByState.values()) {
    for (const branches of byEvent.values()) {
      let unguardedIdx = -1;
      for (const b of branches) {
        if (unguardedIdx !== -1) {
          violations.push(
            freeze({
              kind: "SHADOWED_BRANCH",
              state: b.from,
              event: b.event,
              branchIndex: b.branchIndex,
              message: `Shadowed branch index ${b.branchIndex} on ("${b.from}", "${b.event}") after unguarded branch ${unguardedIdx}`,
            }),
          );
        } else if (b.guard === null) {
          unguardedIdx = b.branchIndex;
        }
      }
    }
  }

  // 4. Unused declared events
  const usedEvents = new Set<string>(internal.edges.map((e) => e.event));
  for (const event of machine.events) {
    if (!usedEvents.has(event)) {
      violations.push(
        freeze({
          kind: "UNUSED_EVENT",
          event,
          message: `Unused event "${event}" has 0 declared transitions`,
        }),
      );
    }
  }

  const reachableStates = freeze(machine.states.filter((s): s is State => reachableSet.has(s)));
  const allowedUnreachableStates = freeze(
    machine.states.filter((s): s is State => !reachableSet.has(s) && allowSet.has(s)),
  );

  return freeze({
    machineName: machine.name,
    reachableStates,
    allowedUnreachableStates,
    violations: freeze(violations),
  });
}

export function verifyMachine<M extends AnyMachine>(
  machine: M,
  options?: VerifyMachineOptions<MachineState<M>>,
): MachineAnalysis<MachineState<M>, MachineEvent<M>> {
  const analysis = analyzeMachine(machine, options);
  if (analysis.violations.length > 0) {
    throw new MachineVerificationError(machine.name, analysis.violations);
  }
  return analysis;
}
