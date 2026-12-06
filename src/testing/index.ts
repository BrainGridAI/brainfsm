import { MAX_CORRELATION_KEYS, PROTECTED_KEYS } from "../core/correlate.js";
import {
  type CorrelationOffenceRecord,
  type GraphViolationRecord,
  InvalidMachineDefinitionError,
  MachineCorrelationError,
  MachineVerificationError,
} from "../core/errors.js";
import type {
  AnyMachine,
  InternalEdgeDescriptor,
  MachineCtx,
  MachineEffect,
  MachineEvent,
  MachineInternal,
  MachineState,
} from "../core/types.js";

export {
  type CorrelationOffenceRecord,
  type GraphViolationRecord,
  MachineCorrelationError,
  MachineVerificationError,
} from "../core/errors.js";

const INTERNAL_KEY = Symbol.for("brainfsm.internal");
const freeze = Object.freeze;
const PROTECTED_SET: ReadonlySet<string> = new Set<string>(PROTECTED_KEYS);

export interface VerifyMachineOptions<State extends string> {
  readonly allowUnreachable?: readonly State[];
}

export type GraphViolation = GraphViolationRecord;

export interface MachineAnalysis<State extends string, Event extends string> {
  readonly machineName: string;
  readonly reachableStates: readonly State[];
  readonly allowedUnreachableStates: readonly State[];
  readonly violations: readonly GraphViolation[];
  readonly checkedEvents?: readonly Event[];
}

export interface CorrelatedMachinesOptions {
  readonly rootDir: string;
  readonly exclude?: readonly string[];
}

export interface CorrelatedMachinesSummary {
  readonly checkedFiles: number;
  readonly checkedMachines: number;
}

export function analyzeMachine<M extends AnyMachine>(
  machine: M,
  options?: VerifyMachineOptions<MachineState<M>>,
): MachineAnalysis<MachineState<M>, MachineEvent<M>> {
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
      "analyzeMachine requires a machine created by defineMachine",
    );
  }

  const allowSet = new Set<string>(options?.allowUnreachable ?? []);
  const terminalSet = new Set<string>(machine.terminal);
  const outgoing = new Map<string, InternalEdgeDescriptor[]>();
  const reverse = new Map<string, string[]>();

  for (const s of machine.states) {
    outgoing.set(s, []);
    reverse.set(s, []);
  }

  for (const edge of internal.edges) {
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
      if (!terminalSet.has(state) && !allowSet.has(state) && !coReachable.has(state)) {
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
      if (allowSet.has(state)) continue;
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

  // 3. Shadowed branch check
  const groupedCells = new Map<string, InternalEdgeDescriptor[]>();
  for (const edge of internal.edges) {
    const key = `${edge.from}\u0000${edge.event}`;
    const list = groupedCells.get(key);
    if (list) {
      list.push(edge);
    } else {
      groupedCells.set(key, [edge]);
    }
  }

  for (const branches of groupedCells.values()) {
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

// ============================================================================
// Fail-closed TypeScript / TSX non-code lexer and correlation AST scanner
// ============================================================================

export interface LexedSpan {
  readonly kind: "line-comment" | "block-comment" | "string" | "template" | "regex" | "jsx-text";
  readonly start: number;
  readonly end: number;
}

export interface LexResult {
  readonly ok: boolean;
  readonly code: string;
  readonly spans: readonly LexedSpan[];
  readonly stringLiterals: ReadonlyMap<number, string>;
  readonly error?: string;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "of",
]);

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function canStartRegex(prevToken: string): boolean {
  if (prevToken === "") return true;
  if (REGEX_PRECEDING_KEYWORDS.has(prevToken)) return true;
  const lastChar = prevToken[prevToken.length - 1] ?? "";
  if (prevToken === "++" || prevToken === "--") return false;
  return "([{:;,=?!~&|^+-*%<>".includes(lastChar);
}

function findJsxOpeningTagEnd(
  source: string,
  ltIndex: number,
): { tagEnd: number; tagName: string } | null {
  const n = source.length;
  let i = ltIndex + 1;
  if (i >= n) return null;

  // Fragment <>
  if (source[i] === ">") {
    if (source.indexOf("</>", i + 1) !== -1) {
      return { tagEnd: i, tagName: "" };
    }
    return null;
  }

  if (!isIdentStart(source[i] ?? "")) return null;
  const nameStart = i;
  while (i < n && (isIdentPart(source[i] ?? "") || source[i] === "." || source[i] === "-")) {
    i++;
  }
  const tagName = source.slice(nameStart, i);

  // Scan attributes up to matching '>' (respecting quotes and '{...}')
  let braceDepth = 0;
  while (i < n) {
    const ch = source[i] ?? "";
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      i++;
      continue;
    }
    if (braceDepth === 0) {
      if (ch === "/" && source[i + 1] === ">") {
        // Self-closing JSX element has no JSX text body
        return null;
      }
      if (ch === ">") {
        if (source[i - 1] === "=") return null;
        // Distinguish JSX <Tag>...</Tag> from TS generic <T>() by verifying closing </Tag> exists
        const closeNeedle = `</${tagName}>`;
        if (source.indexOf(closeNeedle, i + 1) !== -1) {
          return { tagEnd: i, tagName };
        }
        return null;
      }
      if (ch === "<" || ch === ";" || ch === "\n") {
        // Multi-line JSX props can contain newlines if whitespace follows tagName
        if (ch !== "\n") return null;
      }
    }
    i++;
  }

  return null;
}

export function lexTypeScriptNonCode(source: string): LexResult {
  const n = source.length;
  const out = source.split("");
  const spans: LexedSpan[] = [];
  const stringLiterals = new Map<number, string>();

  const blankRange = (start: number, endExclusive: number): void => {
    for (let k = start; k < endExclusive; k++) {
      if (out[k] !== "\n" && out[k] !== "\r") {
        out[k] = " ";
      }
    }
  };

  let prevSigToken = "";
  const templateBraceStack: number[] = [];
  const jsxStack: Array<{ tagName: string; exprBraceDepth: number }> = [];

  let i = 0;
  while (i < n) {
    const activeJsx = jsxStack[jsxStack.length - 1];
    if (activeJsx && activeJsx.exprBraceDepth === 0) {
      // Inside JSX children text mode: apostrophes and quotes are text, NOT JS strings!
      const textStart = i;
      while (i < n && source[i] !== "<" && source[i] !== "{") {
        i++;
      }
      if (i > textStart) {
        spans.push({ kind: "jsx-text", start: textStart, end: i });
        blankRange(textStart, i);
      }
      if (i >= n) {
        return {
          ok: false,
          code: out.join(""),
          spans,
          stringLiterals,
          error: `unterminated JSX element <${activeJsx.tagName}>`,
        };
      }
      if (source[i] === "{") {
        activeJsx.exprBraceDepth = 1;
        out[i] = " ";
        prevSigToken = "{";
        i++;
        continue;
      }
      // source[i] === "<"
      if (source[i + 1] === "/") {
        const closeEnd = source.indexOf(">", i + 2);
        if (closeEnd === -1) {
          return {
            ok: false,
            code: out.join(""),
            spans,
            stringLiterals,
            error: "unterminated JSX closing tag",
          };
        }
        spans.push({ kind: "jsx-text", start: i, end: closeEnd + 1 });
        blankRange(i, closeEnd + 1);
        jsxStack.pop();
        prevSigToken = ")";
        i = closeEnd + 1;
        continue;
      }
      const nestedJsx = findJsxOpeningTagEnd(source, i);
      if (nestedJsx) {
        spans.push({ kind: "jsx-text", start: i, end: nestedJsx.tagEnd + 1 });
        blankRange(i, nestedJsx.tagEnd + 1);
        jsxStack.push({ tagName: nestedJsx.tagName, exprBraceDepth: 0 });
        i = nestedJsx.tagEnd + 1;
        continue;
      }
      // Self-closing child tag inside JSX <br />
      const selfClose = source.indexOf("/>", i + 1);
      if (selfClose !== -1) {
        spans.push({ kind: "jsx-text", start: i, end: selfClose + 2 });
        blankRange(i, selfClose + 2);
        i = selfClose + 2;
        continue;
      }
      return {
        ok: false,
        code: out.join(""),
        spans,
        stringLiterals,
        error: "malformed JSX child tag",
      };
    }

    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Line comment //
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < n && source[i] !== "\n") {
        i++;
      }
      spans.push({ kind: "line-comment", start, end: i });
      blankRange(start, i);
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      const start = i;
      const closeIdx = source.indexOf("*/", i + 2);
      if (closeIdx === -1) {
        return {
          ok: false,
          code: out.join(""),
          spans,
          stringLiterals,
          error: "unterminated block comment",
        };
      }
      spans.push({ kind: "block-comment", start, end: closeIdx + 2 });
      blankRange(start, closeIdx + 2);
      i = closeIdx + 2;
      continue;
    }

    // String literal '...' or "..."
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      let decoded = "";
      let closed = false;
      while (i < n) {
        const c = source[i] ?? "";
        if (c === "\\") {
          decoded += source[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (c === "\n" || c === "\r") {
          break;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        decoded += c;
        i++;
      }
      if (!closed) {
        return {
          ok: false,
          code: out.join(""),
          spans,
          stringLiterals,
          error: "unterminated string literal",
        };
      }
      stringLiterals.set(start, decoded);
      spans.push({ kind: "string", start, end: i });
      // Keep opening and closing quotes as a 2-char token placeholder, blank interior
      blankRange(start + 1, i - 1);
      prevSigToken = '""';
      continue;
    }

    // Template literal `...`
    if (ch === "`") {
      const start = i;
      i++;
      let closedOrExpr = false;
      while (i < n) {
        const c = source[i] ?? "";
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "`") {
          spans.push({ kind: "template", start, end: i + 1 });
          blankRange(start + 1, i);
          i++;
          prevSigToken = '""';
          closedOrExpr = true;
          break;
        }
        if (c === "$" && source[i + 1] === "{") {
          spans.push({ kind: "template", start, end: i + 2 });
          blankRange(start + 1, i + 2);
          out[start] = '"';
          out[start + 1] = '"';
          out[i] = "+";
          out[i + 1] = "(";
          templateBraceStack.push(0);
          i += 2;
          prevSigToken = "(";
          closedOrExpr = true;
          break;
        }
        i++;
      }
      if (!closedOrExpr) {
        return {
          ok: false,
          code: out.join(""),
          spans,
          stringLiterals,
          error: "unterminated template literal",
        };
      }
      continue;
    }

    // Closing '}' of ${...} template expression or JSX { ... } expression
    if (ch === "{") {
      if (activeJsx && activeJsx.exprBraceDepth > 0) {
        activeJsx.exprBraceDepth++;
      } else if (templateBraceStack.length > 0) {
        const idx = templateBraceStack.length - 1;
        templateBraceStack[idx] = (templateBraceStack[idx] ?? 0) + 1;
      }
      prevSigToken = "{";
      i++;
      continue;
    }

    if (ch === "}") {
      if (activeJsx && activeJsx.exprBraceDepth > 0) {
        activeJsx.exprBraceDepth--;
        if (activeJsx.exprBraceDepth === 0) {
          out[i] = " ";
          i++;
          continue;
        }
      } else if (templateBraceStack.length > 0) {
        const topDepth = templateBraceStack[templateBraceStack.length - 1] ?? 0;
        if (topDepth === 0) {
          templateBraceStack.pop();
          // Resume scanning tail of template literal
          const start = i;
          out[i] = ")";
          i++;
          let tailDone = false;
          while (i < n) {
            const c = source[i] ?? "";
            if (c === "\\") {
              i += 2;
              continue;
            }
            if (c === "`") {
              spans.push({ kind: "template", start: start + 1, end: i + 1 });
              blankRange(start + 1, i + 1);
              i++;
              prevSigToken = '""';
              tailDone = true;
              break;
            }
            if (c === "$" && source[i + 1] === "{") {
              spans.push({ kind: "template", start: start + 1, end: i + 2 });
              blankRange(start + 1, i + 2);
              out[i] = "+";
              out[i + 1] = "(";
              templateBraceStack.push(0);
              i += 2;
              prevSigToken = "(";
              tailDone = true;
              break;
            }
            i++;
          }
          if (!tailDone) {
            return {
              ok: false,
              code: out.join(""),
              spans,
              stringLiterals,
              error: "unterminated template literal tail",
            };
          }
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = topDepth - 1;
      }
      prevSigToken = "}";
      i++;
      continue;
    }

    // Regex literal /.../flags
    if (ch === "/" && canStartRegex(prevSigToken)) {
      const start = i;
      i++;
      let inClass = false;
      let closed = false;
      while (i < n) {
        const c = source[i] ?? "";
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "\n" || c === "\r") {
          break;
        }
        if (c === "[") {
          inClass = true;
          i++;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          i++;
          continue;
        }
        if (c === "/" && !inClass) {
          closed = true;
          i++;
          while (i < n && isIdentPart(source[i] ?? "")) {
            i++;
          }
          break;
        }
        i++;
      }
      if (!closed) {
        return {
          ok: false,
          code: out.join(""),
          spans,
          stringLiterals,
          error: "unterminated regular expression literal",
        };
      }
      spans.push({ kind: "regex", start, end: i });
      blankRange(start, i);
      out[start] = "0";
      prevSigToken = "0";
      continue;
    }

    // JSX opening tag <p>...</p> in expression context
    if (ch === "<" && canStartRegex(prevSigToken)) {
      const jsxOpen = findJsxOpeningTagEnd(source, i);
      if (jsxOpen) {
        spans.push({ kind: "jsx-text", start: i, end: jsxOpen.tagEnd + 1 });
        blankRange(i, jsxOpen.tagEnd + 1);
        out[i] = "0";
        jsxStack.push({ tagName: jsxOpen.tagName, exprBraceDepth: 0 });
        i = jsxOpen.tagEnd + 1;
        prevSigToken = "0";
        continue;
      }
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(source[i] ?? "")) {
        i++;
      }
      prevSigToken = source.slice(start, i);
      continue;
    }

    // Number
    if (ch >= "0" && ch <= "9") {
      const start = i;
      i++;
      while (i < n && (isIdentPart(source[i] ?? "") || source[i] === ".")) {
        i++;
      }
      prevSigToken = source.slice(start, i);
      continue;
    }

    // Multi-char operators => ++ -- ...
    if (ch === "=" && next === ">") {
      prevSigToken = "=>";
      i += 2;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      prevSigToken = ch + next;
      i += 2;
      continue;
    }
    if (ch === "." && next === "." && source[i + 2] === ".") {
      prevSigToken = "...";
      i += 3;
      continue;
    }

    prevSigToken = ch;
    i++;
  }

  if (templateBraceStack.length > 0) {
    return {
      ok: false,
      code: out.join(""),
      spans,
      stringLiterals,
      error: "unterminated template expression block",
    };
  }

  return {
    ok: true,
    code: out.join(""),
    spans,
    stringLiterals,
  };
}

interface CodeToken {
  readonly kind: "id" | "str" | "num" | "punc";
  readonly text: string;
  readonly pos: number;
}

function tokenizeCleanCode(code: string, stringLiterals: ReadonlyMap<number, string>): CodeToken[] {
  const tokens: CodeToken[] = [];
  const n = code.length;
  let i = 0;

  while (i < n) {
    const ch = code[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i++;
      while (i < n && code[i] !== quote) {
        i++;
      }
      i++;
      tokens.push({
        kind: "str",
        text: stringLiterals.get(start) ?? "",
        pos: start,
      });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(code[i] ?? "")) {
        i++;
      }
      tokens.push({ kind: "id", text: code.slice(start, i), pos: start });
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      const start = i;
      i++;
      while (i < n && (isIdentPart(code[i] ?? "") || code[i] === ".")) {
        i++;
      }
      tokens.push({ kind: "num", text: code.slice(start, i), pos: start });
      continue;
    }
    if (ch === "." && code[i + 1] === "." && code[i + 2] === ".") {
      tokens.push({ kind: "punc", text: "...", pos: i });
      i += 3;
      continue;
    }
    if (ch === "=" && code[i + 1] === ">") {
      tokens.push({ kind: "punc", text: "=>", pos: i });
      i += 2;
      continue;
    }
    if (ch === "?" && code[i + 1] === ".") {
      tokens.push({ kind: "punc", text: "?.", pos: i });
      i += 2;
      continue;
    }
    tokens.push({ kind: "punc", text: ch, pos: i });
    i++;
  }

  return tokens;
}

function findMatchingIndex(
  tokens: readonly CodeToken[],
  openIdx: number,
  openText: string,
  closeText: string,
): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]?.text;
    if (t === openText) depth++;
    else if (t === closeText) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipBalancedAngleBrackets(tokens: readonly CodeToken[], startIdx: number): number {
  if (tokens[startIdx]?.text !== "<") return startIdx;
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i++) {
    const t = tokens[i]?.text;
    if (t === "<") depth++;
    else if (t === ">") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return startIdx;
}

interface ParsedParamSpec {
  readonly ok: boolean;
  readonly rootParam: string | null;
  readonly destructuredVars: ReadonlySet<string>;
  readonly reason?: string;
}

function parseProjectionParams(
  tokens: readonly CodeToken[],
  openParenIdx: number,
  closeParenIdx: number,
): ParsedParamSpec {
  const inner = tokens.slice(openParenIdx + 1, closeParenIdx);
  if (inner.length === 0) {
    return { ok: true, rootParam: null, destructuredVars: new Set() };
  }

  const first = inner[0];
  if (!first) {
    return { ok: true, rootParam: null, destructuredVars: new Set() };
  }

  // Case 1: Identifier parameter `(ctx)` or `(ctx: Ctx)`
  if (first.kind === "id") {
    return { ok: true, rootParam: first.text, destructuredVars: new Set() };
  }

  // Case 2: Destructured object parameter `({ id, meta: m }: Ctx)`
  if (first.text === "{") {
    const closeBrace = findMatchingIndex(inner, 0, "{", "}");
    if (closeBrace === -1) {
      return {
        ok: false,
        rootParam: null,
        destructuredVars: new Set(),
        reason: "malformed destructured parameter",
      };
    }
    const vars = new Set<string>();
    let k = 1;
    while (k < closeBrace) {
      const tok = inner[k];
      if (!tok || tok.text === ",") {
        k++;
        continue;
      }
      if (tok.text === "...") {
        return {
          ok: false,
          rootParam: null,
          destructuredVars: new Set(),
          reason: "rest spread in destructured correlation parameter refused",
        };
      }
      if (tok.kind !== "id") {
        return {
          ok: false,
          rootParam: null,
          destructuredVars: new Set(),
          reason: "unsupported destructured parameter pattern",
        };
      }
      if (inner[k + 1]?.text === ":") {
        const alias = inner[k + 2];
        if (alias?.kind !== "id") {
          return {
            ok: false,
            rootParam: null,
            destructuredVars: new Set(),
            reason: "nested destructuring refused in correlation parameter",
          };
        }
        vars.add(alias.text);
        k += 3;
      } else {
        vars.add(tok.text);
        k += 1;
      }
    }
    return { ok: true, rootParam: null, destructuredVars: vars };
  }

  return {
    ok: false,
    rootParam: null,
    destructuredVars: new Set(),
    reason: "unsupported correlation parameter pattern",
  };
}

function isValidMemberValueExpr(
  exprTokens: readonly CodeToken[],
  paramSpec: ParsedParamSpec,
): boolean {
  if (exprTokens.length === 0) return false;
  const first = exprTokens[0];
  if (first?.kind !== "id") return false;

  const isDestructured = paramSpec.destructuredVars.has(first.text);
  const isRootParam = paramSpec.rootParam !== null && first.text === paramSpec.rootParam;
  if (!isDestructured && !isRootParam) {
    return false;
  }

  // Bare root param `rowId: ctx` dumps an entire object unless destructured; require at least `.prop` on rootParam
  if (isRootParam && exprTokens.length === 1) {
    return false;
  }

  let idx = 1;
  while (idx < exprTokens.length) {
    const op = exprTokens[idx];
    const prop = exprTokens[idx + 1];
    if (!op || (op.text !== "." && op.text !== "?.")) return false;
    if (prop?.kind !== "id") return false;
    idx += 2;
  }
  return true;
}

function validateProjectionObjectTokens(
  tokens: readonly CodeToken[],
  openBraceIdx: number,
  closeBraceIdx: number,
  paramSpec: ParsedParamSpec,
): string | null {
  const entries: CodeToken[][] = [];
  let current: CodeToken[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = openBraceIdx + 1; i < closeBraceIdx; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.text === "{") braceDepth++;
    else if (tok.text === "}") braceDepth--;
    else if (tok.text === "(") parenDepth++;
    else if (tok.text === ")") parenDepth--;
    else if (tok.text === "[") bracketDepth++;
    else if (tok.text === "]") bracketDepth--;

    if (tok.text === "," && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (current.length > 0) entries.push(current);
      current = [];
      continue;
    }
    current.push(tok);
  }
  if (current.length > 0) entries.push(current);

  if (entries.length === 0) {
    return "empty correlation projection object ({}) refused";
  }
  if (entries.length > MAX_CORRELATION_KEYS) {
    return `correlation projection exceeds K4=${MAX_CORRELATION_KEYS} keys`;
  }

  const seenKeys = new Set<string>();
  for (const entry of entries) {
    const first = entry[0];
    if (!first) continue;

    if (first.text === "...") {
      return "spread property refused in correlation projection";
    }
    if (first.text === "[") {
      return "computed property key refused in correlation projection";
    }
    if (
      (first.text === "get" || first.text === "set" || first.text === "async") &&
      entry[1] !== undefined &&
      entry[1].text !== ":"
    ) {
      return "getter/method refused in correlation projection";
    }
    if (entry[1]?.text === "(" || entry[1]?.text === "<") {
      return "getter/method refused in correlation projection";
    }

    if (first.kind !== "id" && first.kind !== "str") {
      return "projection property key must be a static identifier or string literal";
    }

    const keyName = first.text;
    if (PROTECTED_SET.has(keyName)) {
      return `protected key "${keyName}" is reserved (K3)`;
    }
    if (seenKeys.has(keyName)) {
      return `duplicate key "${keyName}" in correlation projection`;
    }
    seenKeys.add(keyName);

    // Shorthand `{ id }`
    if (entry.length === 1) {
      if (first.kind !== "id" || !paramSpec.destructuredVars.has(first.text)) {
        return `non-member value expression on key "${keyName}"`;
      }
      continue;
    }

    if (entry[1]?.text !== ":") {
      return `getter/method or invalid syntax on key "${keyName}"`;
    }

    const valueTokens = entry.slice(2);
    if (!isValidMemberValueExpr(valueTokens, paramSpec)) {
      return `non-member value expression on key "${keyName}"`;
    }
  }

  return null;
}

function extractReturnedObjectRange(
  tokens: readonly CodeToken[],
  bodyStartIdx: number,
): { openBrace: number; closeBrace: number } | null {
  let idx = bodyStartIdx;
  // Unwrap `( { ... } )`
  if (tokens[idx]?.text === "(") {
    const closeParen = findMatchingIndex(tokens, idx, "(", ")");
    if (closeParen === -1) return null;
    idx += 1;
    if (tokens[idx]?.text === "{") {
      const closeBrace = findMatchingIndex(tokens, idx, "{", "}");
      if (closeBrace !== -1) return { openBrace: idx, closeBrace };
    }
    return null;
  }

  // Block body `{ return { ... }; }`
  if (tokens[idx]?.text === "{") {
    const blockEnd = findMatchingIndex(tokens, idx, "{", "}");
    if (blockEnd === -1) return null;
    // Check single top-level return statement
    let cursor = idx + 1;
    if (tokens[cursor]?.text !== "return") return null;
    cursor += 1;
    if (tokens[cursor]?.text === "(") {
      cursor += 1;
    }
    if (tokens[cursor]?.text !== "{") return null;
    const objEnd = findMatchingIndex(tokens, cursor, "{", "}");
    if (objEnd === -1 || objEnd >= blockEnd) return null;
    return { openBrace: cursor, closeBrace: objEnd };
  }

  return null;
}

function parseExportedProjections(
  tokens: readonly CodeToken[],
): ReadonlyMap<string, { readonly valid: boolean; readonly reason?: string }> {
  const projections = new Map<string, { readonly valid: boolean; readonly reason?: string }>();

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "export") continue;
    const next = tokens[i + 1];
    if (!next) continue;

    // `export function corr(ctx: Ctx) { return { ... }; }`
    if (next.text === "function" && tokens[i + 2]?.kind === "id") {
      const fnName = tokens[i + 2]?.text ?? "";
      let cursor = skipBalancedAngleBrackets(tokens, i + 3);
      if (tokens[cursor]?.text !== "(") continue;
      const closeParen = findMatchingIndex(tokens, cursor, "(", ")");
      if (closeParen === -1) continue;
      const paramSpec = parseProjectionParams(tokens, cursor, closeParen);
      if (!paramSpec.ok) {
        projections.set(fnName, { valid: false, reason: paramSpec.reason });
        continue;
      }
      // Advance past optional `: ReturnType` to `{`
      cursor = closeParen + 1;
      while (cursor < tokens.length && tokens[cursor]?.text !== "{") {
        cursor++;
      }
      const objRange = extractReturnedObjectRange(tokens, cursor);
      if (!objRange) {
        projections.set(fnName, {
          valid: false,
          reason: `exported projection "${fnName}" must return a plain object literal`,
        });
        continue;
      }
      const objErr = validateProjectionObjectTokens(
        tokens,
        objRange.openBrace,
        objRange.closeBrace,
        paramSpec,
      );
      projections.set(fnName, objErr ? { valid: false, reason: objErr } : { valid: true });
      continue;
    }

    // `export const corr = (ctx: Ctx) => ({ ... })`
    if (next.text === "const" && tokens[i + 2]?.kind === "id") {
      const varName = tokens[i + 2]?.text ?? "";
      // Find `=` at depth 0 before `;`
      let eqIdx = -1;
      let angleDepth = 0;
      let parenDepth = 0;
      let braceDepth = 0;
      for (let k = i + 3; k < tokens.length; k++) {
        const t = tokens[k]?.text ?? "";
        if (t === ";" && angleDepth === 0 && parenDepth === 0 && braceDepth === 0) break;
        if (t === "<") angleDepth++;
        else if (t === ">" && angleDepth > 0) angleDepth--;
        else if (t === "(") parenDepth++;
        else if (t === ")") parenDepth--;
        else if (t === "{") braceDepth++;
        else if (t === "}") braceDepth--;
        else if (t === "=" && angleDepth === 0 && parenDepth === 0 && braceDepth === 0) {
          eqIdx = k;
          break;
        }
      }
      if (eqIdx === -1) continue;

      const rhs = skipBalancedAngleBrackets(tokens, eqIdx + 1);
      let paramSpec: ParsedParamSpec | null = null;
      let arrowIdx = -1;

      if (tokens[rhs]?.kind === "id" && tokens[rhs + 1]?.text === "=>") {
        paramSpec = {
          ok: true,
          rootParam: tokens[rhs]?.text ?? null,
          destructuredVars: new Set(),
        };
        arrowIdx = rhs + 1;
      } else if (tokens[rhs]?.text === "(") {
        const closeParen = findMatchingIndex(tokens, rhs, "(", ")");
        if (closeParen !== -1) {
          // Find `=>` after optional return type annotation
          let scanArrow = closeParen + 1;
          let ad = 0;
          let bd = 0;
          let pd = 0;
          while (scanArrow < tokens.length) {
            const st = tokens[scanArrow]?.text ?? "";
            if (st === "=>" && ad === 0 && bd === 0 && pd === 0) {
              arrowIdx = scanArrow;
              break;
            }
            if ((st === ";" || st === ",") && ad === 0 && bd === 0 && pd === 0) break;
            if (st === "<") ad++;
            else if (st === ">" && ad > 0) ad--;
            else if (st === "{") bd++;
            else if (st === "}") bd--;
            else if (st === "(") pd++;
            else if (st === ")") pd--;
            scanArrow++;
          }
          if (arrowIdx !== -1) {
            paramSpec = parseProjectionParams(tokens, rhs, closeParen);
          }
        }
      }

      if (!paramSpec || arrowIdx === -1) {
        continue;
      }
      if (!paramSpec.ok) {
        projections.set(varName, { valid: false, reason: paramSpec.reason });
        continue;
      }

      const objRange = extractReturnedObjectRange(tokens, arrowIdx + 1);
      if (!objRange) {
        projections.set(varName, {
          valid: false,
          reason: `exported projection "${varName}" must return a plain object literal`,
        });
        continue;
      }
      const objErr = validateProjectionObjectTokens(
        tokens,
        objRange.openBrace,
        objRange.closeBrace,
        paramSpec,
      );
      projections.set(varName, objErr ? { valid: false, reason: objErr } : { valid: true });
    }
  }

  return projections;
}

function collectDefineMachineAliases(tokens: readonly CodeToken[]): {
  readonly directNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
} {
  const direct = new Set<string>(["defineMachine"]);
  const namespaces = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "import") continue;
    const cursor = i + 1;
    if (tokens[cursor]?.text === "type") continue;

    // `import * as ns from "brainfsm"`
    if (
      tokens[cursor]?.text === "*" &&
      tokens[cursor + 1]?.text === "as" &&
      tokens[cursor + 2]?.kind === "id"
    ) {
      const ns = tokens[cursor + 2]?.text ?? "";
      if (tokens[cursor + 3]?.text === "from" && tokens[cursor + 4]?.kind === "str") {
        const modSpec = tokens[cursor + 4]?.text ?? "";
        if (
          modSpec === "brainfsm" ||
          modSpec.endsWith("/index.js") ||
          modSpec.endsWith("/machine.js")
        ) {
          namespaces.add(ns);
        }
      }
      continue;
    }

    // `import { defineMachine as dm } from "brainfsm"`
    if (tokens[cursor]?.text === "{") {
      const closeBrace = findMatchingIndex(tokens, cursor, "{", "}");
      if (closeBrace === -1) continue;
      if (tokens[closeBrace + 1]?.text !== "from" || tokens[closeBrace + 2]?.kind !== "str") {
        continue;
      }
      const modSpec = tokens[closeBrace + 2]?.text ?? "";
      const isBrainFsm =
        modSpec === "brainfsm" || modSpec.includes("src/index") || modSpec.includes("core/machine");
      if (!isBrainFsm) continue;

      let k = cursor + 1;
      while (k < closeBrace) {
        if (tokens[k]?.text === "type") {
          k += 2;
          continue;
        }
        if (tokens[k]?.text === "defineMachine") {
          if (tokens[k + 1]?.text === "as" && tokens[k + 2]?.kind === "id") {
            direct.add(tokens[k + 2]?.text ?? "defineMachine");
            k += 3;
          } else {
            direct.add("defineMachine");
            k += 1;
          }
          continue;
        }
        k++;
      }
    }
  }

  return { directNames: direct, namespaceNames: namespaces };
}

export function scanCorrelatedMachinesInSource(
  file: string,
  source: string,
): { readonly checkedMachines: number; readonly offences: readonly CorrelationOffenceRecord[] } {
  const lex = lexTypeScriptNonCode(source);
  if (!lex.ok) {
    return {
      checkedMachines: 0,
      offences: [
        freeze({
          file,
          machineName: "<lexer>",
          reason: `fail-closed lexer error: ${lex.error ?? "invalid syntax"}`,
        }),
      ],
    };
  }

  const tokens = tokenizeCleanCode(lex.code, lex.stringLiterals);
  const { directNames, namespaceNames } = collectDefineMachineAliases(tokens);

  // Fail-closed parity check against suspicious regex/JSX spans hiding a defineMachine call
  for (const span of lex.spans) {
    if (span.kind === "regex" || span.kind === "jsx-text") {
      const rawSlice = source.slice(span.start, span.end);
      for (const fnName of directNames) {
        if (new RegExp(`\\b${fnName}\\s*(?:<[^>]*>)?\\s*\\(`).test(rawSlice)) {
          return {
            checkedMachines: 0,
            offences: [
              freeze({
                file,
                machineName: "<lexer-parity>",
                reason: `fail-closed token parity mismatch: "${fnName}(" detected inside ${span.kind} span`,
              }),
            ],
          };
        }
      }
    }
  }

  const projections = parseExportedProjections(tokens);
  const offences: CorrelationOffenceRecord[] = [];
  let checkedMachines = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "id") continue;

    // Skip `function defineMachine` declarations and `import { defineMachine }` specifiers
    const prev = tokens[i - 1]?.text;
    if (prev === "function") continue;

    let afterCallee = -1;
    if (directNames.has(tok.text) && prev !== ".") {
      afterCallee = i + 1;
    } else if (
      namespaceNames.has(tok.text) &&
      tokens[i + 1]?.text === "." &&
      tokens[i + 2]?.text === "defineMachine"
    ) {
      afterCallee = i + 3;
    }
    if (afterCallee === -1) continue;

    const openParenIdx = skipBalancedAngleBrackets(tokens, afterCallee);
    if (tokens[openParenIdx]?.text !== "(") continue;

    checkedMachines++;
    const closeParenIdx = findMatchingIndex(tokens, openParenIdx, "(", ")");
    if (closeParenIdx === -1 || tokens[openParenIdx + 1]?.text !== "{") {
      offences.push(
        freeze({
          file,
          machineName: "<dynamic>",
          reason: "defineMachine config must be an inline object literal",
        }),
      );
      continue;
    }

    const configOpenBrace = openParenIdx + 1;
    const configCloseBrace = findMatchingIndex(tokens, configOpenBrace, "{", "}");
    if (configCloseBrace === -1 || configCloseBrace > closeParenIdx) {
      offences.push(
        freeze({
          file,
          machineName: "<malformed>",
          reason: "malformed defineMachine object literal",
        }),
      );
      continue;
    }

    // Split top-level entries inside defineMachine({ ... })
    const topEntries: CodeToken[][] = [];
    let cur: CodeToken[] = [];
    let bd = 0;
    let pd = 0;
    let kd = 0;
    for (let k = configOpenBrace + 1; k < configCloseBrace; k++) {
      const t = tokens[k];
      if (!t) continue;
      if (t.text === "{") bd++;
      else if (t.text === "}") bd--;
      else if (t.text === "(") pd++;
      else if (t.text === ")") pd--;
      else if (t.text === "[") kd++;
      else if (t.text === "]") kd--;

      if (t.text === "," && bd === 0 && pd === 0 && kd === 0) {
        if (cur.length > 0) topEntries.push(cur);
        cur = [];
        continue;
      }
      cur.push(t);
    }
    if (cur.length > 0) topEntries.push(cur);

    let machineName = "<anonymous>";
    let hasSpread = false;
    let correlateEntry: CodeToken[] | null = null;

    for (const entry of topEntries) {
      const first = entry[0];
      if (!first) continue;
      if (first.text === "...") {
        hasSpread = true;
        continue;
      }
      if (
        (first.text === "name" || (first.kind === "str" && first.text === "name")) &&
        entry[1]?.text === ":"
      ) {
        if (entry[2]?.kind === "str" && entry[2].text.length > 0) {
          machineName = entry[2].text;
        }
      }
      if (first.text === "correlate" || (first.kind === "str" && first.text === "correlate")) {
        correlateEntry = entry;
      }
    }

    if (hasSpread) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: "config spread refused in defineMachine",
        }),
      );
      continue;
    }

    if (!correlateEntry) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: "passes no correlate projection",
        }),
      );
      continue;
    }

    // Must be `correlate: <identifier>` or shorthand `correlate` referencing an in-file exported projection
    let refName: string | null = null;
    if (correlateEntry.length === 1 && correlateEntry[0]?.kind === "id") {
      refName = correlateEntry[0].text;
    } else if (
      correlateEntry.length === 3 &&
      correlateEntry[1]?.text === ":" &&
      correlateEntry[2]?.kind === "id"
    ) {
      refName = correlateEntry[2].text;
    }

    if (!refName) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: "must be in-file exported projection identifier (inline correlate refused)",
        }),
      );
      continue;
    }

    const exportedProj = projections.get(refName);
    if (!exportedProj) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: `correlate "${refName}" must be in-file exported projection`,
        }),
      );
      continue;
    }

    if (!exportedProj.valid) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: exportedProj.reason ?? `invalid projection "${refName}"`,
        }),
      );
    }
  }

  return {
    checkedMachines,
    offences: freeze(offences),
  };
}

function isExcludedPath(
  relPosix: string,
  fileName: string,
  extraExclude: readonly string[],
): boolean {
  if (fileName.endsWith(".d.ts") || fileName.endsWith(".d.mts") || fileName.endsWith(".d.cts")) {
    return true;
  }
  if (/\.test\.[cm]?tsx?$/.test(fileName) || /\.spec\.[cm]?tsx?$/.test(fileName)) {
    return true;
  }
  const segments = relPosix.split("/");
  if (
    segments.includes("node_modules") ||
    segments.includes(".git") ||
    segments.includes("dist") ||
    segments.includes("__tests__")
  ) {
    return true;
  }
  for (const pattern of extraExclude) {
    if (relPosix.includes(pattern)) {
      return true;
    }
  }
  return false;
}

export async function assertCorrelatedMachines(
  options: CorrelatedMachinesOptions,
): Promise<CorrelatedMachinesSummary> {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join, relative, sep } = await import("node:path");

  const rootDir = options.rootDir;
  const extraExclude = options.exclude ?? [];
  const candidateFiles: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const relPosix = relative(rootDir, fullPath).split(sep).join("/");

      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules" ||
          entry.name === ".git" ||
          entry.name === "dist" ||
          entry.name === "__tests__"
        ) {
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (!/\.[cm]?tsx?$/.test(entry.name)) continue;
      if (isExcludedPath(relPosix, entry.name, extraExclude)) continue;
      candidateFiles.push(fullPath);
    }
  }

  await walk(rootDir);

  let checkedMachines = 0;
  const allOffences: CorrelationOffenceRecord[] = [];

  for (const filePath of candidateFiles) {
    const relPosix = relative(rootDir, filePath).split(sep).join("/");
    const content = await readFile(filePath, "utf8");
    const { checkedMachines: count, offences } = scanCorrelatedMachinesInSource(relPosix, content);
    checkedMachines += count;
    for (const offence of offences) {
      allOffences.push(offence);
    }
  }

  if (allOffences.length > 0) {
    throw new MachineCorrelationError(allOffences);
  }

  return freeze({
    checkedFiles: candidateFiles.length,
    checkedMachines,
  });
}
