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
import {
  type Exploration,
  type ExploreIssue,
  type ExploreOptions,
  type ExploreTrace,
  explore,
  formatPayload,
  settledList,
} from "./explore.js";

const freeze = Object.freeze;

export type { GraphViolation } from "../core/errors.js";

/** A list entry for an error message, with no call of caller code: an object or a function by type. */
/** The length of a list option, read one time: a length no real array can have is refused. */
const listLength = (list: readonly unknown[], name: string, machine: string): number => {
  const n: unknown = list.length;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new InvalidMachineDefinitionError(machine, `${name} must be an array`);
  }
  return n;
};

const entryName = (v: unknown): string =>
  typeof v === "object" || typeof v === "function" || typeof v === "symbol"
    ? `a value of type ${v === null ? "null" : typeof v}`
    : String(v);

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
    const count = listLength(rawAllowUnreachable, "allowUnreachable", nameVal);
    for (let i = 0; i < count; i++) {
      const allowed = rawAllowUnreachable[i] as string;
      if (!declaredStates.has(allowed)) {
        throw new InvalidMachineDefinitionError(
          nameVal,
          `allowUnreachable state "${entryName(allowed)}" missing from transitions`,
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
    const count = listLength(rawSettled, "settled", nameVal);
    for (let i = 0; i < count; i++) {
      const settled = rawSettled[i] as string;
      if (!declaredStates.has(settled)) {
        throw new InvalidMachineDefinitionError(
          nameVal,
          `settled state "${entryName(settled)}" missing from transitions`,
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

/** The options of `verifyMachine` with an exploration of sample inputs. */
export interface VerifyAndExploreOptions<M extends AnyMachine>
  extends VerifyMachineOptions<MachineState<M>> {
  /** Pass `settled` at the top level: the exploration uses that list. */
  readonly explore: ExploreOptions<M> & { readonly settled?: never };
}

/** A control character, a C1 control or a line or paragraph separator: each can break a line. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it finds
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it finds
const HAS_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** The text with each character of `BREAKS` written as its `\u` escape, so it stays on one line. */
const oneLine = (text: string): string =>
  text.replace(BREAKS, (c) => {
    // JSON's short escape (\n, \t) when it has one, else the \u form.
    const short = JSON.stringify(c).slice(1, -1);
    return short.length > 1 ? short : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });

/** The longest message `verifyMachine` builds, and the longest line in it. */
const MAX_MESSAGE = 1_000_000;
const MAX_LINE = 10_000;

/** A line cut to `MAX_LINE` characters, with a note of how much was cut. */
const clip = (line: string): string =>
  line.length <= MAX_LINE
    ? line
    : `${line.slice(0, MAX_LINE)}... (${line.length - MAX_LINE} more characters)`;

/**
 * One line of the message: the text cut to `MAX_LINE` before it is escaped, so the escapes of a
 * text of the longest length a string can hold cannot pass that length, then cut again.
 */
const lineOf = (raw: string): string =>
  raw.length <= MAX_LINE
    ? clip(oneLine(raw))
    : `${clip(oneLine(raw.slice(0, MAX_LINE)))}... (${raw.length - MAX_LINE} more characters)`;

/** A name in double quotes, with any control character escaped. */
const q = (name: unknown): string => {
  // Cut before the escape, so a name of the longest length a string can hold still fits.
  const text = String(name);
  const head = text.length > MAX_LINE ? text.slice(0, MAX_LINE) : text;
  const rest = text.length > MAX_LINE ? `... (${text.length - MAX_LINE} more characters)` : "";
  return `"${oneLine(JSON.stringify(head).slice(1, -1))}"${rest}`;
};

/** A name as it is, or as a JSON string when it holds a control character, so it stays on one line. */
const nameOf = (name: unknown): string => {
  const text = String(name);
  if (HAS_BREAK.test(text)) return q(text);
  // Cut here too, so a name of the longest length a string can hold fits in its line.
  return text.length > MAX_LINE
    ? `${text.slice(0, MAX_LINE)}... (${text.length - MAX_LINE} more characters)`
    : text;
};

const quote = q;
const formatValue = formatPayload;

/** One line per entry of a trace, numbered from 1, under the start point, built as it is read. */
function* traceLines(trace: ExploreTrace<AnyMachine>): Generator<string> {
  yield `   start: ${nameOf(trace.start.state)} ${formatPayload(trace.start.ctx)}`;
  for (let i = 0; i < trace.entries.length; i++) {
    const e = trace.entries[i] as { readonly event: string; readonly payload?: unknown };
    yield `   ${i + 1}. ${nameOf(e.event)}${Object.hasOwn(e, "payload") ? ` ${formatPayload(e.payload)}` : ""}`;
  }
}

/**
 * The refused rules of a deadlock, joined until the list passes `MAX_LINE`, then a count of the
 * rest, so a long list of long names cannot pass what a string can hold.
 */
const refusedText = (refused: readonly unknown[]): string => {
  let out = "";
  for (let i = 0; i < refused.length; i++) {
    const name = clip(nameOf(refused[i]));
    if (i > 0 && out.length + name.length + 2 > MAX_LINE) {
      return `${out}, ... (${refused.length - i} more rules)`;
    }
    out += (i > 0 ? ", " : "") + name;
  }
  return out || "none";
};

/** The message line of one issue. Each part is cut first, so the line cannot pass a string. */
const issueHead = (issue: ExploreIssue<AnyMachine>): string => {
  const q = (name: unknown): string => clip(quote(name));
  const formatPayload = (v: unknown): string => clip(formatValue(v));
  switch (issue.kind) {
    case "DEADLOCK":
      return `DEADLOCK in ${q(issue.state)} with ${formatPayload(issue.ctx)}: no input of the domain is accepted (refused: ${refusedText(issue.refused)})`;
    case "CANNOT_FINISH":
      return `CANNOT_FINISH in ${q(issue.state)} with ${formatPayload(issue.ctx)}: no sequence of the domain reaches a terminal state`;
    case "INVARIANT":
      return `INVARIANT ${q(issue.name)} does not hold in ${q(issue.state)} with ${formatPayload(issue.ctx)}`;
    case "FAULT":
      return `FAULT ${issue.reason} on rule ${q(issue.rule)}`;
    case "UNSTABLE":
      return `UNSTABLE rule ${q(issue.rule)}: the same input gave two different results`;
    case "CONTEXT_NOT_PLAIN":
      return `CONTEXT_NOT_PLAIN at ${clip(issue.path)}`;
    case "RULE_NEVER_FIRED":
      return `RULE_NEVER_FIRED ${q(issue.rule)}: no sample input takes this rule`;
    case "STATE_NEVER_REACHED":
      return `STATE_NEVER_REACHED ${q(issue.state)}: no sample input reaches this state`;
  }
};

/** The message line of one issue, then its trace lines, built as they are read. */
function* issueLines(issue: ExploreIssue<AnyMachine>): Generator<string> {
  yield issueHead(issue);
  // Own only: an inherited `trace` is no part of the issue.
  if (Object.hasOwn(issue, "trace"))
    yield* traceLines((issue as { trace: ExploreTrace<AnyMachine> }).trace);
}

/**
 * Runs `analyzeMachine` and throws `MachineVerificationError` on a graph violation. With
 * `explore`, it then runs `exploreMachine` over that domain and also throws on each issue, and on
 * a search that the default `maxConfigurations` stopped.
 */
export function verifyMachine<M extends AnyMachine>(
  machine: M,
  options: VerifyAndExploreOptions<NoInfer<M>>,
): MachineAnalysis<MachineState<M>, MachineEvent<M>> & { readonly exploration: Exploration<M> };
export function verifyMachine<M extends AnyMachine>(
  machine: M,
  // No explore here: a value with explore must match the overload above, nested settled too.
  options?: VerifyMachineOptions<MachineState<M>> & { readonly explore?: undefined },
): MachineAnalysis<MachineState<M>, MachineEvent<M>>;
export function verifyMachine<M extends AnyMachine>(
  machine: M,
  options?: VerifyMachineOptions<MachineState<M>> & {
    readonly explore?: ExploreOptions<NoInfer<M>> | undefined;
  },
): MachineAnalysis<MachineState<M>, MachineEvent<M>> {
  // Read explore first, so a getter is refused before any other code runs.
  let domain: ExploreOptions<NoInfer<M>> | undefined;
  // Options that are not an object are left to analyzeMachine, which refuses them.
  if (typeof options === "object" && options !== null) {
    const d = Object.getOwnPropertyDescriptor(options, "explore");
    if (d && !Object.hasOwn(d, "value")) {
      throw new TypeError("verifyMachine: explore must be a data property, not a getter");
    }
    domain = d?.value as ExploreOptions<NoInfer<M>> | undefined;
  }
  if (domain === undefined) {
    const analysis = analyzeMachine(machine, options);

    if (analysis.violations.length > 0) {
      throw new MachineVerificationError(analysis.machineName, analysis.violations);
    }
    return analysis;
  }
  // With explore, settled is read as explore is: an own data property only, with the list check
  // of the explorer first. Both checks get that one checked copy, and no other list.
  let topSettled: readonly unknown[] | undefined;
  let graphOptions = options;
  if (typeof options === "object" && options !== null && !Array.isArray(options)) {
    const d = Object.getOwnPropertyDescriptor(options, "settled");
    if (d && !Object.hasOwn(d, "value")) {
      throw new TypeError("verifyMachine: settled must be a data property, not a getter");
    }
    if (d?.value !== undefined) topSettled = settledList(d.value);
    graphOptions = {
      allowUnreachable: options.allowUnreachable,
      settled: topSettled as readonly MachineState<M>[] | undefined,
    };
  }
  const analysis = analyzeMachine(machine, graphOptions);
  if (typeof domain === "object" && domain !== null && Object.hasOwn(domain, "settled")) {
    throw new InvalidMachineDefinitionError(analysis.machineName, "pass settled at the top level");
  }
  const { exploration, bounds } = explore(machine, domain, topSettled ?? []);
  const limitLine =
    bounds.defaultLimit === undefined
      ? undefined
      : `the search stopped at the default maxConfigurations ${bounds.defaultLimit}: set maxConfigurations or narrow the domain`;
  if (analysis.violations.length > 0 || exploration.issues.length > 0 || limitLine !== undefined) {
    // The error is made with no violations, so its constructor joins no message: the violations
    // go on after, and the message below is the capped one.
    // An empty name too: the constructor puts the name in its message, and a name of the longest
    // length a string can hold would not fit. The real name goes on after.
    const err = new MachineVerificationError("", []);
    Object.defineProperty(err, "machineName", {
      value: analysis.machineName,
      configurable: true,
      enumerable: true,
      writable: true,
    });
    Object.defineProperty(err, "violations", {
      value: analysis.violations,
      configurable: true,
      enumerable: true,
      writable: true,
    });
    function* allLines(): Generator<string> {
      for (const v of analysis.violations) yield v.message;
      for (const issue of exploration.issues) yield* issueLines(issue as ExploreIssue<AnyMachine>);
      if (limitLine !== undefined) yield limitLine;
    }
    // Lines are built as they are read and the message stops at MAX_MESSAGE, so a long trace or
    // name cannot pass what a string can hold. The whole result is on error.exploration. Each line
    // prints a character that can break a line as its escape, so it stays one line.
    let text = `[${lineOf(String(analysis.machineName))}] `;
    let first = true;
    for (const raw of allLines()) {
      const next = lineOf(raw);
      if (text.length + next.length + 1 > MAX_MESSAGE) {
        text += "\n(more lines: read error.exploration)";
        if (limitLine !== undefined) text += `\n${limitLine}`;
        break;
      }
      text += (first ? "" : "\n") + next;
      first = false;
    }
    Object.defineProperty(err, "message", {
      value: text,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(err, "exploration", { value: exploration, enumerable: true });
    throw err;
  }
  return freeze({ ...analysis, exploration });
}
