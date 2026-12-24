import { type ReplayEntry, replay } from "../../src/flow/index.js";
import type { AnyMachine, MachineCtx, MachineState } from "../../src/index.js";

type Point<M extends AnyMachine> = {
  state: MachineState<M>;
  ctx: MachineCtx<M>;
};

type Visit<M extends AnyMachine> = Point<M> & {
  trace: readonly ReplayEntry<M>[];
};

type Domain<M extends AnyMachine> = {
  initialCtx: MachineCtx<M>;
  inputs: readonly ReplayEntry<M>[];
  // Equal keys must imply equal behavior and invariant values for every future input.
  key: (point: Point<M>) => string;
  invariant: (point: Point<M>) => boolean;
  limit: number;
};

/** Explore one finite input domain. Each first visit carries a shortest successful trace. */
export function explore<M extends AnyMachine>(machine: M, domain: Domain<NoInfer<M>>) {
  const { initialCtx, inputs, key, invariant, limit } = domain;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid limit");
  for (const event of machine.events) {
    if (!inputs.some((input) => input.event === event)) throw new Error(`Missing input: ${event}`);
  }

  const start: Visit<M> = { state: machine.initial, ctx: initialCtx, trace: [] };
  const seen = new Set([key(start)]);
  const predecessors = new Map<string, Set<string>>();
  const canFinish = new Set<string>();
  const queue = [start];
  const reached = new Set<MachineState<M>>();
  const deadlocks: Visit<M>[] = [];
  const violations: Visit<M>[] = [];
  let probes = 0;

  for (const point of queue) {
    reached.add(point.state);
    if (!invariant(point)) violations.push(point);
    const from = key(point);
    if (machine.isTerminal(point.state)) {
      canFinish.add(from);
      continue;
    }

    let enabled = false;
    for (const input of inputs) {
      probes++;
      const step = replay(machine, point, [input]);
      if (!step.ok) {
        const { reason } = step.failure;
        if (reason === "NO_TRANSITION" || reason === "GUARD_BLOCKED") continue;
        return { status: "fault", failure: step.failure, trace: [...point.trace, input] } as const;
      }
      enabled = true;
      const id = key(step);
      const incoming = predecessors.get(id) ?? new Set<string>();
      incoming.add(from);
      predecessors.set(id, incoming);
      if (seen.has(id)) continue;
      if (seen.size === limit) return { status: "incomplete", visited: seen.size } as const;
      seen.add(id);
      queue.push({ state: step.state, ctx: step.ctx, trace: [...point.trace, input] });
    }
    if (!enabled) deadlocks.push(point);
  }

  // The Set iterator also visits newly added predecessors.
  for (const id of canFinish) {
    for (const from of predecessors.get(id) ?? []) canFinish.add(from);
  }
  const states: readonly MachineState<M>[] = machine.states;
  return {
    status: "complete",
    visited: seen.size,
    probes,
    unreachable: states.filter((state) => !reached.has(state)),
    deadlocks,
    cannotFinish: machine.terminal.length ? queue.filter((p) => !canFinish.has(key(p))) : undefined,
    violations,
  } as const;
}
