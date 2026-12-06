import { MAX_CORRELATION_KEYS, PROTECTED_KEYS } from "../core/correlate.js";
import {
  type CorrelationOffenceRecord,
  InvalidMachineDefinitionError,
  MachineCorrelationError,
} from "../core/errors.js";
import { isIdentPart, isIdentStart, lexTypeScriptNonCode } from "./lex.js";

const freeze = Object.freeze;
const PROTECTED_SET: ReadonlySet<string> = new Set<string>(PROTECTED_KEYS);

export interface CorrelatedMachinesOptions {
  readonly rootDir: string;
  readonly exclude?: readonly string[];
}

export interface CorrelatedMachinesSummary {
  readonly checkedFiles: number;
  readonly checkedMachines: number;
}

export interface CorrelatedMachinesScanReport extends CorrelatedMachinesSummary {
  readonly offences: readonly CorrelationOffenceRecord[];
}

interface CodeToken {
  readonly kind: "id" | "str" | "num" | "punc";
  readonly text: string;
  readonly pos: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

  if (first.kind === "id") {
    return { ok: true, rootParam: first.text, destructuredVars: new Set() };
  }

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

const TOP_LEVEL_BOUNDARY_KEYWORDS = new Set([
  "export",
  "import",
  "const",
  "let",
  "var",
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "if",
  "for",
  "while",
  "switch",
  "try",
  "return",
  "throw",
]);

function isArrowStatementEndToken(tok: CodeToken | undefined): boolean {
  if (tok === undefined) return true;
  if (tok.text === ";") return true;
  return tok.kind === "id" && TOP_LEVEL_BOUNDARY_KEYWORDS.has(tok.text);
}

function unwrapStrictObjectSpan(
  tokens: readonly CodeToken[],
  startIdx: number,
  endIdxExclusive: number,
): { openBrace: number; closeBrace: number } | null {
  let left = startIdx;
  let right = endIdxExclusive - 1;
  if (left > right) return null;

  while (tokens[left]?.text === "(") {
    const matchingClose = findMatchingIndex(tokens, left, "(", ")");
    if (matchingClose !== right) return null;
    left++;
    right--;
    if (left > right) return null;
  }

  if (tokens[left]?.text !== "{" || tokens[right]?.text !== "}") {
    return null;
  }
  const matchingBrace = findMatchingIndex(tokens, left, "{", "}");
  if (matchingBrace !== right) {
    return null;
  }
  return { openBrace: left, closeBrace: right };
}

function extractBlockReturnedObjectRange(
  tokens: readonly CodeToken[],
  blockOpenBraceIdx: number,
): { openBrace: number; closeBrace: number; afterBodyIdx: number } | null {
  if (tokens[blockOpenBraceIdx]?.text !== "{") return null;
  const blockEnd = findMatchingIndex(tokens, blockOpenBraceIdx, "{", "}");
  if (blockEnd === -1) return null;

  const returnIdx = blockOpenBraceIdx + 1;
  if (tokens[returnIdx]?.text !== "return") return null;

  let exprEnd = blockEnd;
  if (tokens[blockEnd - 1]?.text === ";") {
    exprEnd = blockEnd - 1;
  }

  const unwrapped = unwrapStrictObjectSpan(tokens, returnIdx + 1, exprEnd);
  if (!unwrapped) return null;

  return {
    openBrace: unwrapped.openBrace,
    closeBrace: unwrapped.closeBrace,
    afterBodyIdx: blockEnd + 1,
  };
}

function extractArrowReturnedObjectRange(
  tokens: readonly CodeToken[],
  bodyStartIdx: number,
): { openBrace: number; closeBrace: number } | null {
  const first = tokens[bodyStartIdx];
  if (!first) return null;

  if (first.text === "{") {
    const blockRange = extractBlockReturnedObjectRange(tokens, bodyStartIdx);
    if (!blockRange) return null;
    if (!isArrowStatementEndToken(tokens[blockRange.afterBodyIdx])) {
      return null;
    }
    return { openBrace: blockRange.openBrace, closeBrace: blockRange.closeBrace };
  }

  if (first.text === "(") {
    const closeParen = findMatchingIndex(tokens, bodyStartIdx, "(", ")");
    if (closeParen === -1) return null;
    if (!isArrowStatementEndToken(tokens[closeParen + 1])) {
      return null;
    }
    return unwrapStrictObjectSpan(tokens, bodyStartIdx, closeParen + 1);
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
      cursor = closeParen + 1;
      while (cursor < tokens.length && tokens[cursor]?.text !== "{") {
        cursor++;
      }
      const objRange = extractBlockReturnedObjectRange(tokens, cursor);
      if (!objRange) {
        projections.set(fnName, {
          valid: false,
          reason: `exported projection "${fnName}" must return a plain object literal with no trailing expressions`,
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

    if (next.text === "const" && tokens[i + 2]?.kind === "id") {
      const varName = tokens[i + 2]?.text ?? "";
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

      const objRange = extractArrowReturnedObjectRange(tokens, arrowIdx + 1);
      if (!objRange) {
        projections.set(varName, {
          valid: false,
          reason: `exported projection "${varName}" must return a plain object literal with no trailing expressions`,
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

interface AliasCollection {
  readonly directNames: ReadonlySet<string>;
  readonly accountedTokenIndices: Set<number>;
}

function collectDefineMachineAliases(tokens: readonly CodeToken[]): AliasCollection {
  const direct = new Set<string>(["defineMachine"]);
  const accounted = new Set<number>();

  // Pass 1: ES `import { defineMachine as dm } from "<any>"` and `import type ...`
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "import") continue;
    const cursor = i + 1;

    if (tokens[cursor]?.text === "type") {
      if (tokens[cursor + 1]?.text === "{") {
        const closeBrace = findMatchingIndex(tokens, cursor + 1, "{", "}");
        if (closeBrace !== -1) {
          for (let k = cursor + 2; k < closeBrace; k++) {
            if (tokens[k]?.kind === "id" && direct.has(tokens[k]?.text ?? "")) {
              accounted.add(k);
            }
          }
        }
      }
      continue;
    }

    if (tokens[cursor]?.text === "{") {
      const closeBrace = findMatchingIndex(tokens, cursor, "{", "}");
      if (closeBrace === -1) continue;
      if (tokens[closeBrace + 1]?.text !== "from" || tokens[closeBrace + 2]?.kind !== "str") {
        continue;
      }

      let k = cursor + 1;
      while (k < closeBrace) {
        if (tokens[k]?.text === "type") {
          if (tokens[k + 1]?.kind === "id") accounted.add(k + 1);
          k += 2;
          continue;
        }
        if (tokens[k]?.kind === "id" && direct.has(tokens[k]?.text ?? "")) {
          accounted.add(k);
          if (tokens[k + 1]?.text === "as" && tokens[k + 2]?.kind === "id") {
            const alias = tokens[k + 2]?.text ?? "";
            direct.add(alias);
            accounted.add(k + 2);
            k += 3;
          } else {
            k += 1;
          }
          continue;
        }
        k++;
      }
    }
  }

  // Pass 2: Variable aliases `const dm = defineMachine` and destructuring `const { defineMachine: dm } = ...`
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]?.text;
      if (t !== "const" && t !== "let" && t !== "var") continue;

      // `const dm = defineMachine` or `const dm = ns.defineMachine`
      if (tokens[i + 1]?.kind === "id" && tokens[i + 2]?.text === "=") {
        const lhsIdx = i + 1;
        const lhsName = tokens[lhsIdx]?.text ?? "";
        const rhs1 = tokens[i + 3];
        const rhs2 = tokens[i + 4];
        const rhs3 = tokens[i + 5];
        const afterSimpleRhs = tokens[i + 4];
        const afterMemberRhs = tokens[i + 6];

        if (
          rhs1?.kind === "id" &&
          direct.has(rhs1.text) &&
          isArrowStatementEndToken(afterSimpleRhs)
        ) {
          accounted.add(lhsIdx);
          accounted.add(i + 3);
          if (!direct.has(lhsName)) {
            direct.add(lhsName);
            changed = true;
          }
          continue;
        }

        if (
          rhs2?.text === "." &&
          rhs3?.kind === "id" &&
          direct.has(rhs3.text) &&
          isArrowStatementEndToken(afterMemberRhs)
        ) {
          accounted.add(lhsIdx);
          accounted.add(i + 5);
          if (!direct.has(lhsName)) {
            direct.add(lhsName);
            changed = true;
          }
          continue;
        }
      }

      // `const { defineMachine: dm } = require("brainfsm")` or `await import("brainfsm")`
      if (tokens[i + 1]?.text === "{") {
        const closeBrace = findMatchingIndex(tokens, i + 1, "{", "}");
        if (closeBrace !== -1 && tokens[closeBrace + 1]?.text === "=") {
          let k = i + 2;
          while (k < closeBrace) {
            const propTok = tokens[k];
            if (propTok?.kind === "id" && direct.has(propTok.text)) {
              if (tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id") {
                const aliasName = tokens[k + 2]?.text ?? "";
                accounted.add(k);
                accounted.add(k + 2);
                if (!direct.has(aliasName)) {
                  direct.add(aliasName);
                  changed = true;
                }
                k += 3;
                continue;
              }
              if (tokens[k + 1]?.text === "," || k + 1 === closeBrace) {
                accounted.add(k);
                k += 1;
                continue;
              }
            }
            k++;
          }
        }
      }
    }
  }

  // Also account for `function defineMachine(` in the library's own source definition
  for (let i = 1; i < tokens.length; i++) {
    if (
      tokens[i - 1]?.text === "function" &&
      tokens[i]?.kind === "id" &&
      tokens[i]?.text === "defineMachine"
    ) {
      accounted.add(i);
    }
  }

  return { directNames: direct, accountedTokenIndices: accounted };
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
  const { directNames, accountedTokenIndices } = collectDefineMachineAliases(tokens);

  // Fail-closed parity check against suspicious regex/JSX spans hiding a defineMachine call
  for (const span of lex.spans) {
    if (span.kind === "regex" || span.kind === "jsx-text") {
      const rawSlice = source.slice(span.start, span.end);
      for (const fnName of directNames) {
        const escaped = escapeRegExp(fnName);
        const callRe = new RegExp(`(?<![A-Za-z0-9_$])${escaped}\\s*(?:<[^>]*>)?\\s*\\(`);
        if (callRe.test(rawSlice)) {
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

  // Reject computed property access `obj["defineMachine"]`
  for (let i = 0; i < tokens.length; i++) {
    if (
      tokens[i]?.text === "[" &&
      tokens[i + 1]?.kind === "str" &&
      direct.hasName(directNames, tokens[i + 1]?.text ?? "") &&
      tokens[i + 2]?.text === "]"
    ) {
      offences.push(
        freeze({
          file,
          machineName: "<computed-callee>",
          reason: `computed member access ["${tokens[i + 1]?.text}"] to defineMachine refused`,
        }),
      );
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    if (accountedTokenIndices.has(i)) continue;
    const tok = tokens[i];
    if (tok?.kind !== "id") continue;
    if (!directNames.has(tok.text)) continue;

    // Skip object property key `{ defineMachine: ... }` unless destructuring (handled above)
    const prev = tokens[i - 1]?.text;
    const next = tokens[i + 1]?.text;
    if (next === ":" && (prev === "{" || prev === ",")) {
      continue;
    }

    // Both `dm(...)` and `<anyExpr>.defineMachine(...)` are direct call candidates!
    if (prev === "." && tok.text !== "defineMachine") {
      // Unrelated method call that happens to share a local alias name (`otherObj.dm()`)
      continue;
    }

    const openParenIdx = skipBalancedAngleBrackets(tokens, i + 1);
    if (tokens[openParenIdx]?.text !== "(") {
      // Unaccounted reference (`export { defineMachine as dm }`, `(0, defineMachine)(...)`, `defineMachine?.(...)`, `defineMachine.call(...)`, `[defineMachine]`)
      offences.push(
        freeze({
          file,
          machineName: "<unaccounted-reference>",
          reason: `fail-closed unaccounted "${tok.text}" reference (indirect call, re-export, or dynamic alias refused)`,
        }),
      );
      accountedTokenIndices.add(i);
      continue;
    }

    accountedTokenIndices.add(i);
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
    if (configCloseBrace === -1 || configCloseBrace !== closeParenIdx - 1) {
      offences.push(
        freeze({
          file,
          machineName: "<malformed>",
          reason: "malformed defineMachine object literal",
        }),
      );
      continue;
    }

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

const direct = {
  hasName(set: ReadonlySet<string>, name: string): boolean {
    return set.has(name);
  },
};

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
  if (relPosix === "dist" || relPosix.startsWith("dist/")) {
    return true;
  }
  const segments = relPosix.split("/");
  if (
    segments.includes("node_modules") ||
    segments.includes(".git") ||
    segments.includes("__tests__")
  ) {
    return true;
  }
  for (const pattern of extraExclude) {
    if (relPosix === pattern || relPosix.startsWith(`${pattern}/`) || segments.includes(pattern)) {
      return true;
    }
  }
  return false;
}

export async function scanCorrelatedMachines(
  options: CorrelatedMachinesOptions,
): Promise<CorrelatedMachinesScanReport> {
  const { readdir, readFile, stat } = await import("node:fs/promises");
  const { join, relative, sep } = await import("node:path");

  const rootDir = options.rootDir;
  const extraExclude = options.exclude ?? [];
  for (const pattern of extraExclude) {
    if (typeof pattern !== "string" || pattern.trim().length === 0) {
      throw new InvalidMachineDefinitionError(
        "<correlate-scanner>",
        "exclude patterns must be non-empty strings",
      );
    }
  }

  const candidateFiles: string[] = [];
  const visitedDirs = new Set<string>();

  async function walk(currentDir: string): Promise<void> {
    const dirStat = await stat(currentDir);
    const dirKey = `${dirStat.dev}:${dirStat.ino}`;
    if (visitedDirs.has(dirKey)) return;
    visitedDirs.add(dirKey);

    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const relPosix = relative(rootDir, fullPath).split(sep).join("/");

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const targetStat = await stat(fullPath);
          isDir = targetStat.isDirectory();
          isFile = targetStat.isFile();
        } catch {
          continue;
        }
      }

      if (isDir) {
        if (
          entry.name === "node_modules" ||
          entry.name === ".git" ||
          entry.name === "__tests__" ||
          relPosix === "dist"
        ) {
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (!isFile) continue;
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

  return freeze({
    checkedFiles: candidateFiles.length,
    checkedMachines,
    offences: freeze(allOffences),
  });
}

export async function assertCorrelatedMachines(
  options: CorrelatedMachinesOptions,
): Promise<CorrelatedMachinesSummary> {
  const report = await scanCorrelatedMachines(options);
  if (report.offences.length > 0) {
    throw new MachineCorrelationError(report.offences);
  }
  return freeze({
    checkedFiles: report.checkedFiles,
    checkedMachines: report.checkedMachines,
  });
}
