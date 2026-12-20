import { InvalidMachineDefinitionError } from "../core/errors.js";
import type { AnyMachine, MachineEffect, MachineEvent, MachineState } from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";

const freeze = Object.freeze;

export interface GraphEdge<State extends string, Event extends string, Effect extends string> {
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly branchIndex: number;
  /** Rule id of this branch, equal to `rule` on the success result it produces. */
  readonly rule: string;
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

/** Supported `stateDiagram-v2` layout axes (`"TB"` top-to-bottom default, `"LR"` left-to-right). */
export type MermaidDirection = "TB" | "LR";

export interface MermaidOptions {
  readonly direction?: MermaidDirection | undefined;
}

const IDENT_LABEL_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u;

function sanitizeGuardLabel(guard: ((input: never) => boolean) | null): string | null {
  if (guard === null) return null;
  let trimmed = "";
  try {
    const rawName: unknown = guard.name;
    trimmed = typeof rawName === "string" ? rawName.trim() : "";
  } catch {
    return "guard";
  }
  if (trimmed.length === 0 || trimmed === "guard") {
    return "guard";
  }
  if (!IDENT_LABEL_RE.test(trimmed)) {
    return "guard";
  }
  return trimmed;
}

/**
 * Replaces the leading `D`/`d` of `direction TB|BT|RL|LR` with its Mermaid character entity
 * so generated diagram source contains no raw `direction <axis>` token while Mermaid's entity
 * decoder still renders the original display text inside quoted `state "..." as sN` and `: ...` labels.
 */
function escapeDirectionKeyword(text: string): string {
  return text.replace(
    /direction(?=\s+(?:tb|bt|rl|lr))/gi,
    (m) => `${m[0] === "D" ? "#68;" : "#100;"}${m.slice(1)}`,
  );
}

function escapeMermaidQuotedLabel(value: string): string {
  if (value.trim().length === 0) {
    return value.length === 0 ? "#32;" : Array.from(value, (c) => `#${c.charCodeAt(0)};`).join("");
  }
  // AC10.3 preserves readable `:` inside quoted state labels (`state "state: legacy-v1" as s2`),
  // escaping `:` to `#58;` when the label starts with `:` or contains `style` or `classDef`.
  const needsColonEntity = /^\s*:|style|classdef/i.test(value);
  const escaped = value.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional C0/DEL/C1 control-character stripping for Mermaid syntax safety
    /%%|[&"`#\\:;<>[\]{}\u00b6\ufb02]|[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]+/g,
    (match) => {
      if (match === "%%") return "#37;#37;";
      if (match === "&") return "#38;";
      if (match === "#") return "#35;";
      if (match === '"') return "#quot;";
      if (match === "`") return "#96;";
      if (match === "\\") return "#92;";
      if (match === ":") return needsColonEntity ? "#58;" : ":";
      if (match === ";") return "#59;";
      if (match === "<") return "#60;";
      if (match === ">") return "#62;";
      if (match === "[") return "#91;";
      if (match === "]") return "#93;";
      if (match === "{") return "#123;";
      if (match === "}") return "#125;";
      if (match === "\u00b6") return "#182;";
      if (match === "\ufb02") return "#64258;";
      return " ";
    },
  );
  return escapeDirectionKeyword(escaped);
}

function sanitizeInlineSegment(value: string): string {
  const escaped = value.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional C0/DEL/C1 control-character stripping for Mermaid syntax safety
    /%%|-->|[&"`#\\:;<>[\]{}/\u00b6\ufb02]|[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]+/g,
    (match) => {
      if (match === "%%") return "#37;#37;";
      if (match === "-->") return "--#62;";
      if (match === "&") return "#38;";
      if (match === "#") return "#35;";
      if (match === '"') return "#quot;";
      if (match === "`") return "#96;";
      if (match === "\\") return "#92;";
      if (match === "[") return "#91;";
      if (match === "]") return "#93;";
      if (match === "{") return "#123;";
      if (match === "}") return "#125;";
      if (match === "/") return "#47;";
      if (match === ":") return "#58;";
      if (match === ";") return "#59;";
      if (match === "<") return "#60;";
      if (match === ">") return "#62;";
      if (match === "\u00b6") return "#182;";
      if (match === "\ufb02") return "#64258;";
      return " ";
    },
  );
  const trimmed = escapeDirectionKeyword(escaped).trim();
  return trimmed.length === 0 ? "#32;" : trimmed;
}

export function inspectGraph<M extends AnyMachine>(
  machine: M,
): GraphSnapshot<MachineState<M>, MachineEvent<M>, MachineEffect<M>> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;
  type Effect = MachineEffect<M>;

  const verified = unwrapDefinedMachine(
    machine,
    (machineName) =>
      new InvalidMachineDefinitionError(
        machineName,
        "inspectGraph requires a machine created by defineMachine",
      ),
  );

  const edges: GraphEdge<State, Event, Effect>[] = verified.internal.edges.map((edge) =>
    freeze({
      from: edge.from as State,
      to: edge.to as State,
      event: edge.event as Event,
      branchIndex: edge.branchIndex,
      rule: edge.rule,
      guardName: sanitizeGuardLabel(edge.guard),
      effects: freeze([...(edge.effects as readonly Effect[])]),
      shared: edge.shared,
    }),
  );

  return freeze({
    name: verified.name,
    initial: verified.initial,
    states: verified.states,
    terminal: verified.terminal,
    events: verified.events,
    edges: freeze(edges),
  });
}

export function toMermaid<M extends AnyMachine>(machine: M, options?: MermaidOptions): string {
  const graph = inspectGraph(machine);
  let dir: "TB" | "LR" | undefined;
  if (options !== undefined) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new InvalidMachineDefinitionError(graph.name, "toMermaid options must be an object");
    }
    const rawDir: unknown = options.direction;
    if (rawDir !== undefined) {
      if (rawDir !== "TB" && rawDir !== "LR") {
        throw new InvalidMachineDefinitionError(
          graph.name,
          `toMermaid direction must be "TB" or "LR" (received "${String(rawDir)}")`,
        );
      }
      dir = rawDir;
    }
  }
  const lines: string[] = ["stateDiagram-v2"];

  if (dir !== undefined) {
    lines.push(`    direction ${dir}`);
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
