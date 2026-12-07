import { InvalidMachineDefinitionError } from "../core/errors.js";
import {
  type AnyMachine,
  INTERNAL_SYMBOL,
  type MachineCtx,
  type MachineEffect,
  type MachineEvent,
  type MachineInternal,
  type MachineState,
} from "../core/types.js";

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

export type MermaidDirection = "TB" | "LR";

export interface MermaidOptions {
  readonly direction?: MermaidDirection | undefined;
}

function sanitizeGuardLabel(guard: ((input: never) => boolean) | null): string | null {
  if (guard === null) return null;
  const trimmed = typeof guard.name === "string" ? guard.name.trim() : "";
  if (trimmed.length === 0 || trimmed === "guard") {
    return "guard";
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
    return "guard";
  }
  return trimmed;
}

function escapeMermaidQuotedLabel(value: string): string {
  if (value.length === 0) return "#32;";
  return value.replace(/%%|[#";<>]|[\r\n\u2028\u2029]+/g, (match) => {
    if (match === "%%") return "#37;#37;";
    if (match === "#") return "#35;";
    if (match === '"') return "#quot;";
    if (match === ";") return "#59;";
    if (match === "<") return "#60;";
    if (match === ">") return "#62;";
    return " ";
  });
}

function sanitizeInlineSegment(value: string): string {
  return value
    .replace(/%%|-->|[#":;<>[\]/]|[\r\n\u2028\u2029]+/g, (match) => {
      if (match === "%%") return "#37;#37;";
      if (match === "-->") return "--#62;";
      if (match === "#") return "#35;";
      if (match === '"') return "#quot;";
      if (match === "[") return "#91;";
      if (match === "]") return "#93;";
      if (match === "/") return "#47;";
      if (match === ":") return "#58;";
      if (match === ";") return "#59;";
      if (match === "<") return "#60;";
      if (match === ">") return "#62;";
      return " ";
    })
    .replace(
      /\bdirection(?=\s+(?:tb|bt|rl|lr)\b)/gi,
      (m) => `${m[0] === "D" ? "#68;" : "#100;"}${m.slice(1)}`,
    )
    .trim();
}

export function inspectGraph<M extends AnyMachine>(
  machine: M,
): GraphSnapshot<MachineState<M>, MachineEvent<M>, MachineEffect<M>> {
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
      "inspectGraph requires a machine created by defineMachine",
    );
  }

  const statesCopy = freeze([...machine.states]);
  const terminalCopy = freeze([...machine.terminal]);
  const eventsCopy = freeze([...machine.events]);
  if (
    !(statesCopy as readonly unknown[]).every((s) => typeof s === "string") ||
    !(eventsCopy as readonly unknown[]).every((e) => typeof e === "string")
  ) {
    throw new InvalidMachineDefinitionError(
      machine.name,
      "inspectGraph requires a machine created by defineMachine",
    );
  }
  const declaredStates = new Set<string>(statesCopy);
  const declaredEvents = new Set<string>(eventsCopy);
  if (
    !declaredStates.has(machine.initial) ||
    !terminalCopy.every((t) => typeof t === "string" && declaredStates.has(t))
  ) {
    throw new InvalidMachineDefinitionError(
      machine.name,
      "inspectGraph requires a machine created by defineMachine",
    );
  }

  const edges: GraphEdge<State, Event, Effect>[] = internal.edges.map((edge) => {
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
        "inspectGraph requires a machine created by defineMachine",
      );
    }
    return freeze({
      from: edge.from as State,
      to: edge.to as State,
      event: edge.event as Event,
      branchIndex: edge.branchIndex,
      guardName: sanitizeGuardLabel(edge.guard),
      effects: freeze([...(edge.effects as readonly Effect[])]),
      shared: edge.shared,
    });
  });

  return freeze({
    name: machine.name,
    initial: machine.initial as State,
    states: statesCopy as readonly State[],
    terminal: terminalCopy as readonly State[],
    events: eventsCopy as readonly Event[],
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

  const initialAlias = stateAlias.get(graph.initial);
  if (initialAlias === undefined) {
    throw new InvalidMachineDefinitionError(
      graph.name,
      `initial state "${graph.initial}" missing from states`,
    );
  }
  lines.push(`    [*] --> ${initialAlias}`);

  for (const edge of graph.edges) {
    const fromAlias = stateAlias.get(edge.from);
    const toAlias = stateAlias.get(edge.to);
    if (fromAlias === undefined || toAlias === undefined) {
      throw new InvalidMachineDefinitionError(
        graph.name,
        `edge "${edge.from}" -> "${edge.to}" references an undeclared state`,
      );
    }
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
