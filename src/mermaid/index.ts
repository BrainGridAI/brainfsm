import { InvalidMachineDefinitionError } from "../core/errors.js";
import type {
  AnyMachine,
  MachineCtx,
  MachineEffect,
  MachineEvent,
  MachineInternal,
  MachineState,
} from "../core/types.js";

const INTERNAL_KEY = Symbol.for("brainfsm.internal");
const freeze = Object.freeze;

export interface GraphEdge<State extends string, Event extends string, Effect extends string> {
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly branchIndex: number;
  readonly guardName: string | null;
  readonly effects: readonly Effect[];
  readonly shared: boolean;
}

export interface GraphSnapshot<State extends string, Event extends string, Effect extends string> {
  readonly name: string;
  readonly initial: State;
  readonly states: readonly State[];
  readonly terminal: readonly State[];
  readonly events: readonly Event[];
  readonly edges: readonly GraphEdge<State, Event, Effect>[];
}

export interface MermaidOptions {
  readonly direction?: "TB" | "LR";
}

// biome-ignore lint/complexity/noBannedTypes: internal guard function reference
function sanitizeGuardLabel(guard: Function | null): string | null {
  if (guard === null) return null;
  const rawName = typeof guard.name === "string" ? guard.name : "";
  if (rawName.length === 0 || rawName === "guard" || /[\r\n[\]]/.test(rawName)) {
    return "guard";
  }
  const source = Function.prototype.toString.call(guard);
  // Inline arrow or anonymous function assigned to property has no standalone declaration name
  const trimmed = rawName.trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
    return "guard";
  }
  // If someone wrote an inline function whose body contains ']' or newline and V8 inferred property name
  if (trimmed === "guard" || (source.startsWith("(") && trimmed === "")) {
    return "guard";
  }
  return trimmed;
}

function escapeMermaidQuotedLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " ");
}

function sanitizeInlineSegment(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function inspectGraph<M extends AnyMachine>(
  machine: M,
): GraphSnapshot<MachineState<M>, MachineEvent<M>, MachineEffect<M>> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;
  type Ctx = MachineCtx<M>;
  type Effect = MachineEffect<M>;

  const internal = (machine as unknown as Record<symbol, unknown> | null)?.[INTERNAL_KEY] as
    | MachineInternal<State, Event, Ctx, Effect>
    | undefined;
  if (!internal || !Array.isArray(internal.edges)) {
    throw new InvalidMachineDefinitionError(
      String(machine?.name ?? "<invalid>"),
      "inspectGraph requires a machine created by defineMachine",
    );
  }

  const edges: GraphEdge<State, Event, Effect>[] = internal.edges.map((edge) =>
    freeze({
      from: edge.from as State,
      to: edge.to as State,
      event: edge.event as Event,
      branchIndex: edge.branchIndex,
      guardName: sanitizeGuardLabel(edge.guard),
      effects: freeze([...(edge.effects as readonly Effect[])]),
      shared: edge.shared,
    }),
  );

  return freeze({
    name: machine.name,
    initial: machine.initial as State,
    states: machine.states as readonly State[],
    terminal: machine.terminal as readonly State[],
    events: machine.events as readonly Event[],
    edges: freeze(edges),
  });
}

export function toMermaid<M extends AnyMachine>(machine: M, options?: MermaidOptions): string {
  const graph = inspectGraph(machine);
  const lines: string[] = ["stateDiagram-v2"];

  if (options?.direction === "TB" || options?.direction === "LR") {
    lines.push(`    direction ${options.direction}`);
  }

  const stateAlias = new Map<string, string>();
  for (let i = 0; i < graph.states.length; i++) {
    const stateName = graph.states[i];
    if (stateName === undefined) continue;
    const alias = `s${i}`;
    stateAlias.set(stateName, alias);
    lines.push(`    state "${escapeMermaidQuotedLabel(stateName)}" as ${alias}`);
  }

  const initialAlias = stateAlias.get(graph.initial) ?? "s0";
  lines.push(`    [*] --> ${initialAlias}`);

  for (const edge of graph.edges) {
    const fromAlias = stateAlias.get(edge.from) ?? "s0";
    const toAlias = stateAlias.get(edge.to) ?? "s0";
    let label = sanitizeInlineSegment(edge.event);
    if (edge.guardName !== null) {
      label += ` [${edge.guardName}]`;
    }
    if (edge.effects.length > 0) {
      const effectText = edge.effects.map((ef) => sanitizeInlineSegment(ef)).join(", ");
      label += ` / ${effectText}`;
    }
    lines.push(`    ${fromAlias} --> ${toAlias}: ${label}`);
  }

  for (const termState of graph.terminal) {
    const termAlias = stateAlias.get(termState);
    if (termAlias !== undefined) {
      lines.push(`    ${termAlias} --> [*]`);
    }
  }

  return `${lines.join("\n")}\n`;
}
