import {
  type GraphViolation,
  InvalidMachineDefinitionError,
  MachineVerificationError,
} from "../core/errors.js";
import type {
  AnyMachine,
  InternalEdgeDescriptor,
  MachineEvent,
  MachineState,
} from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";

const freeze = Object.freeze;

export type { GraphViolation } from "../core/errors.js";

export interface VerifyMachineOptions<State extends string> {
  readonly allowUnreachable?: readonly NoInfer<State>[] | undefined;
  /**
   * States that are valid places to stop although they have edges out, such as a confirmed order
   * that can still be cancelled. The trap check counts each as an end; it keeps its edges, so the
   * reachable states and every other check stay the same.
   */
  readonly settled?: readonly NoInfer<State>[] | undefined;
}

export interface MachineAnalysis<State extends string, Event extends string = string> {
  readonly machineName: string;
  readonly reachableStates: readonly State[];
  readonly allowedUnreachableStates: readonly State[];
  readonly violations: readonly GraphViolation<State, Event>[];
}

export function analyzeMachine<M extends AnyMachine>(
  machine: M,
  options?: VerifyMachineOptions<MachineState<M>>,
): MachineAnalysis<MachineState<M>, MachineEvent<M>> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;

  const verified = unwrapDefinedMachine(
    machine,
    (machineName) =>
      new InvalidMachineDefinitionError(
        machineName,
        "analyzeMachine requires a machine created by defineMachine",
      ),
  );
  const statesCopy = verified.states;
  const terminalCopy = verified.terminal;
  const eventsCopy = verified.events;
  const initialVal = verified.initial;
  const nameVal = verified.name;
  const { declaredStates, internal } = verified;
  if (
    options !== undefined &&
    (options === null || typeof options !== "object" || Array.isArray(options))
  ) {
    throw new InvalidMachineDefinitionError(nameVal, "analyzeMachine options must be an object");
  }
  const allowSet = new Set<string>();
  const rawAllowUnreachable = options?.allowUnreachable;
  if (rawAllowUnreachable !== undefined) {
    if (!Array.isArray(rawAllowUnreachable)) {
      throw new InvalidMachineDefinitionError(nameVal, "allowUnreachable must be an array");
    }
    for (const allowed of rawAllowUnreachable) {
      if (!declaredStates.has(allowed)) {
        throw new InvalidMachineDefinitionError(
          nameVal,
          `allowUnreachable state "${String(allowed)}" missing from transitions`,
        );
      }
      allowSet.add(allowed);
    }
  }
  const settledSet = new Set<string>();
  const rawSettled = options?.settled;
  if (rawSettled !== undefined) {
    if (!Array.isArray(rawSettled)) {
      throw new InvalidMachineDefinitionError(nameVal, "settled must be an array");
    }
    for (const settled of rawSettled) {
      if (!declaredStates.has(settled)) {
        throw new InvalidMachineDefinitionError(
          nameVal,
          `settled state "${String(settled)}" missing from transitions`,
        );
      }
      settledSet.add(settled);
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
    outgoing.get(edge.from)?.push(edge);
    reverse.get(edge.to)?.push(edge.from);
  }

  // 1. Forward BFS from initial
  const reachableSet = new Set<string>([initialVal]);
  const forwardQueue: string[] = [initialVal];
  for (let qHead = 0; qHead < forwardQueue.length; qHead++) {
    const current = forwardQueue[qHead];
    if (current === undefined) continue;
    const edges = outgoing.get(current) ?? [];
    for (const edge of edges) {
      if (!reachableSet.has(edge.to)) {
        reachableSet.add(edge.to);
        forwardQueue.push(edge.to);
      }
    }
  }

  const violations: GraphViolation<State, Event>[] = [];

  for (const state of statesCopy) {
    if (!reachableSet.has(state) && !allowSet.has(state)) {
      violations.push(
        freeze({
          kind: "UNREACHABLE_STATE",
          state: state as State,
          message: `State "${state}" is unreachable from initial state "${initialVal}"`,
        }),
      );
    }
  }

  // 2. Trap-state check (reverse co-reachability to terminal and settled states, or non-self exit
  //    when terminal is empty). A settled state is a valid end that keeps its edges.
  if (terminalCopy.length > 0) {
    const ends = [...terminalCopy, ...[...settledSet].filter((st) => !terminalSet.has(st))];
    const coReachable = new Set<string>(ends);
    const revQueue: string[] = [...ends];
    for (let rHead = 0; rHead < revQueue.length; rHead++) {
      const target = revQueue[rHead];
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
            state: state as State,
            message: `Non-terminal trap state "${state}" has no path to any terminal state`,
          }),
        );
      }
    }
  } else {
    for (const state of statesCopy) {
      if (allowSet.has(state) && !reachableSet.has(state)) continue;
      if (settledSet.has(state)) continue;
      const edges = outgoing.get(state) ?? [];
      const hasExternalExit = edges.some((e) => e.to !== state);
      if (!hasExternalExit) {
        violations.push(
          freeze({
            kind: "TRAP_STATE",
            state: state as State,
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
              state: b.from as State,
              event: b.event as Event,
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
          event: event as Event,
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
