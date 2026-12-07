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

  const statesCopy = [...machine.states];
  const terminalCopy = [...machine.terminal];
  const eventsCopy = [...machine.events];
  const initialVal = machine.initial;
  const nameVal = machine.name;
  if (
    !(statesCopy as readonly unknown[]).every((s) => typeof s === "string") ||
    !(eventsCopy as readonly unknown[]).every((e) => typeof e === "string")
  ) {
    throw new InvalidMachineDefinitionError(
      nameVal,
      "analyzeMachine requires a machine created by defineMachine",
    );
  }
  const declaredStates = new Set<string>(statesCopy);
  const declaredEvents = new Set<string>(eventsCopy);
  if (
    !declaredStates.has(initialVal) ||
    !terminalCopy.every((t) => typeof t === "string" && declaredStates.has(t))
  ) {
    throw new InvalidMachineDefinitionError(
      nameVal,
      "analyzeMachine requires a machine created by defineMachine",
    );
  }
  const allowSet = new Set<string>();
  if (options?.allowUnreachable !== undefined) {
    if (!Array.isArray(options.allowUnreachable)) {
      throw new InvalidMachineDefinitionError(nameVal, "allowUnreachable must be an array");
    }
    for (const allowed of options.allowUnreachable) {
      if (!declaredStates.has(allowed)) {
        throw new InvalidMachineDefinitionError(
          nameVal,
          `allowUnreachable state "${String(allowed)}" missing from transitions`,
        );
      }
      allowSet.add(allowed);
    }
  }

  const terminalSet = new Set<string>(terminalCopy);
  const outgoing = new Map<string, InternalEdgeDescriptor[]>();
  const reverse = new Map<string, string[]>();

  for (const s of statesCopy) {
    outgoing.set(s, []);
    reverse.set(s, []);
  }

  const edgesCopy = [...internal.edges];
  for (const edge of edgesCopy) {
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
        nameVal,
        "analyzeMachine requires a machine created by defineMachine",
      );
    }
    outgoing.get(edge.from)?.push(edge);
    reverse.get(edge.to)?.push(edge.from);
  }

  // 1. Forward BFS from initial
  const reachableSet = new Set<string>([initialVal]);
  const forwardQueue: string[] = [initialVal];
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

  for (const state of statesCopy) {
    if (!reachableSet.has(state) && !allowSet.has(state)) {
      violations.push(
        freeze({
          kind: "UNREACHABLE_STATE",
          state,
          message: `State "${state}" is unreachable from initial state "${initialVal}"`,
        }),
      );
    }
  }

  // 2. Trap-state check (reverse co-reachability to terminal, or non-self exit when terminal is empty)
  if (terminalCopy.length > 0) {
    const coReachable = new Set<string>(terminalCopy);
    const revQueue: string[] = [...terminalCopy];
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

    for (const state of statesCopy) {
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
    for (const state of statesCopy) {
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
  for (const edge of edgesCopy) {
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
  const usedEvents = new Set<string>(edgesCopy.map((e) => e.event));
  for (const event of eventsCopy) {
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

  const reachableStates = freeze(statesCopy.filter((s): s is State => reachableSet.has(s)));
  const allowedUnreachableStates = freeze(
    statesCopy.filter((s): s is State => !reachableSet.has(s) && allowSet.has(s)),
  );

  return freeze({
    machineName: nameVal,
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
    throw new MachineVerificationError(analysis.machineName, analysis.violations);
  }
  return analysis;
}
