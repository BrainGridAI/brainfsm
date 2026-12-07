import { MAX_CORRELATION_KEYS, PROTECTED_KEYS } from "../core/correlate.js";
import {
  type CorrelationOffenceRecord,
  InvalidMachineDefinitionError,
  MachineCorrelationError,
} from "../core/errors.js";
import { isIdentPart, isIdentStart, lexTypeScriptNonCode, readCodePoint } from "./lex.js";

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

const FORBIDDEN_LOADER_MODULES = new Set([
  "module",
  "node:module",
  "vm",
  "node:vm",
  "repl",
  "node:repl",
  "worker_threads",
  "node:worker_threads",
  "inspector",
  "node:inspector",
  "v8",
  "node:v8",
]);

const ALWAYS_FORBIDDEN_RUNTIME_IDS = new Set([
  "eval",
  "AsyncFunction",
  "GeneratorFunction",
  "AsyncGeneratorFunction",
  "createRequire",
  "getBuiltinModule",
  "_load",
  "_compile",
  "dlopen",
  "_linkedBinding",
  "mainModule",
  "runInThisContext",
  "runInNewContext",
  "runInContext",
  "compileFunction",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getPrototypeOf",
  "setPrototypeOf",
  "__lookupGetter__",
  "__defineGetter__",
]);

const FORBIDDEN_REFLECTION_STRINGS = new Set([
  "eval",
  "Function",
  "AsyncFunction",
  "GeneratorFunction",
  "AsyncGeneratorFunction",
  "constructor",
  "__proto__",
  "createRequire",
  "getBuiltinModule",
  "_load",
  "_compile",
  "dlopen",
  "_linkedBinding",
  "mainModule",
  "runInThisContext",
  "runInNewContext",
  "runInContext",
  "compileFunction",
  "require",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getPrototypeOf",
  "setPrototypeOf",
  "__lookupGetter__",
  "__defineGetter__",
]);

const FORBIDDEN_PROCESS_PROPS = new Set([
  "binding",
  "dlopen",
  "_linkedBinding",
  "getBuiltinModule",
  "mainModule",
]);

const EXPRESSION_PREFIX_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "return",
  "throw",
  "yield",
  "await",
  "typeof",
  "void",
  "delete",
  "new",
  "in",
  "of",
  "case",
  "else",
  "do",
  "extends",
  "implements",
  "keyof",
  "readonly",
  "infer",
  "unique",
  "asserts",
  "is",
  "as",
  "satisfies",
  "type",
  "export",
  "import",
  "default",
]);

function isForbiddenUrlModuleSpecifier(spec: string): boolean {
  return /^(?:data|file|https?|blob):/i.test(spec);
}

function isForbiddenSourceImportSpecifier(spec: string): boolean {
  return (
    /(?:^|[\\/])__tests__(?:$|[\\/])/.test(spec) ||
    /\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/i.test(spec) ||
    /(?:^|[\\/])node_modules[\\/].*brainfsm/i.test(spec)
  );
}

function isDirectBrainfsmModuleSpecifier(spec: string): boolean {
  return (
    spec === "brainfsm" ||
    spec.startsWith("brainfsm/") ||
    /(?:^|[\\/])node_modules[\\/].*brainfsm/i.test(spec)
  );
}

function isPotentialMachineModuleSpecifier(spec: string): boolean {
  return !spec.startsWith("node:") && !isForbiddenUrlModuleSpecifier(spec);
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
    const cpStr = readCodePoint(code, i);
    if (isIdentStart(cpStr)) {
      const start = i;
      i += cpStr.length;
      while (i < n) {
        const nextCp = readCodePoint(code, i);
        if (!isIdentPart(nextCp)) break;
        i += nextCp.length;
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

function validateSingleParamTypeAnnotation(rem: readonly CodeToken[]): string | null {
  let idx = 0;
  if (rem[idx]?.text === "?") idx++;
  if (idx >= rem.length) return null;
  if (rem[idx]?.text !== ":") {
    return "multiple parameters or default parameter values refused in correlation projection";
  }
  idx++;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  while (idx < rem.length) {
    const t = rem[idx]?.text ?? "";
    const prev = rem[idx - 1]?.text ?? "";
    const next = rem[idx + 1]?.text ?? "";
    if (t === "(") parenDepth++;
    else if (t === ")" && parenDepth > 0) parenDepth--;
    else if (t === "[") bracketDepth++;
    else if (t === "]" && bracketDepth > 0) bracketDepth--;
    else if (t === "{") braceDepth++;
    else if (t === "}" && braceDepth > 0) braceDepth--;
    else if (t === "<") angleDepth++;
    else if (t === ">" && prev !== "=" && angleDepth > 0) angleDepth--;
    else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      angleDepth === 0 &&
      (t === "," || (t === "=" && next !== ">"))
    ) {
      return "multiple parameters or default parameter values refused in correlation projection";
    }
    idx++;
  }
  return null;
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
    const remErr = validateSingleParamTypeAnnotation(inner.slice(1));
    if (remErr !== null) {
      return {
        ok: false,
        rootParam: null,
        destructuredVars: new Set(),
        reason: remErr,
      };
    }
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
    const remErr = validateSingleParamTypeAnnotation(inner.slice(closeBrace + 1));
    if (remErr !== null) {
      return {
        ok: false,
        rootParam: null,
        destructuredVars: new Set(),
        reason: remErr,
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
        const afterAlias = inner[k + 3];
        if (k + 3 !== closeBrace && afterAlias?.text !== ",") {
          return {
            ok: false,
            rootParam: null,
            destructuredVars: new Set(),
            reason: "default values refused in destructured correlation parameter",
          };
        }
        vars.add(alias.text);
        k += 3;
      } else {
        const afterProp = inner[k + 1];
        if (k + 1 !== closeBrace && afterProp?.text !== ",") {
          return {
            ok: false,
            rootParam: null,
            destructuredVars: new Set(),
            reason: "default values refused in destructured correlation parameter",
          };
        }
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

interface ExportedProjectionInfo {
  readonly declIdx: number;
  readonly valid: boolean;
  readonly reason?: string;
}

function parseExportedProjections(
  tokens: readonly CodeToken[],
): ReadonlyMap<string, ExportedProjectionInfo> {
  const projections = new Map<string, ExportedProjectionInfo>();
  let moduleBraceDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const curText = tokens[i]?.text;
    if (curText === "{") {
      moduleBraceDepth++;
      continue;
    }
    if (curText === "}") {
      if (moduleBraceDepth > 0) moduleBraceDepth--;
      continue;
    }
    if (moduleBraceDepth !== 0 || curText !== "export") continue;
    const next = tokens[i + 1];
    if (!next) continue;

    if (next.text === "function" && tokens[i + 2]?.kind === "id") {
      const declIdx = i + 2;
      const fnName = tokens[declIdx]?.text ?? "";
      let cursor = skipBalancedAngleBrackets(tokens, i + 3);
      if (tokens[cursor]?.text !== "(") continue;
      const closeParen = findMatchingIndex(tokens, cursor, "(", ")");
      if (closeParen === -1) continue;
      const paramSpec = parseProjectionParams(tokens, cursor, closeParen);
      if (!paramSpec.ok) {
        projections.set(fnName, { declIdx, valid: false, reason: paramSpec.reason });
        continue;
      }
      cursor = closeParen + 1;
      while (cursor < tokens.length && tokens[cursor]?.text !== "{") {
        cursor++;
      }
      const objRange = extractBlockReturnedObjectRange(tokens, cursor);
      if (!objRange) {
        projections.set(fnName, {
          declIdx,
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
      projections.set(
        fnName,
        objErr ? { declIdx, valid: false, reason: objErr } : { declIdx, valid: true },
      );
      continue;
    }

    if (next.text === "const" && tokens[i + 2]?.kind === "id") {
      const declIdx = i + 2;
      const varName = tokens[declIdx]?.text ?? "";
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
        projections.set(varName, { declIdx, valid: false, reason: paramSpec.reason });
        continue;
      }

      const objRange = extractArrowReturnedObjectRange(tokens, arrowIdx + 1);
      if (!objRange) {
        projections.set(varName, {
          declIdx,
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
      projections.set(
        varName,
        objErr ? { declIdx, valid: false, reason: objErr } : { declIdx, valid: true },
      );
    }
  }

  return projections;
}

const METHOD_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "readonly",
  "static",
  "async",
  "override",
  "abstract",
  "get",
  "set",
  "*",
]);

const NON_ASI_FIELD_END_TOKENS = new Set([
  "?",
  ":",
  "=",
  "return",
  "throw",
  "case",
  "&&",
  "||",
  "??",
  "(",
  "[",
  "+",
  "-",
  "*",
  "/",
  "%",
  "=>",
]);

function skipBackwardDecorator(tokens: readonly CodeToken[], endIdx: number): number {
  let k = endIdx;
  if (tokens[k]?.text === ")") {
    let pd = 1;
    k--;
    while (k >= 0 && pd > 0) {
      if (tokens[k]?.text === ")") pd++;
      else if (tokens[k]?.text === "(") pd--;
      k--;
    }
  }
  if (tokens[k]?.text === ">") {
    let ad = 1;
    k--;
    while (k >= 0 && ad > 0) {
      if (tokens[k]?.text === ">") ad++;
      else if (tokens[k]?.text === "<") ad--;
      k--;
    }
  }
  while (k >= 0 && tokens[k]?.kind === "id") {
    k--;
    if (tokens[k]?.text === ".") {
      k--;
      continue;
    }
    break;
  }
  return tokens[k]?.text === "@" ? k - 1 : endIdx;
}

function isClassOrObjectMethodHeader(
  tokens: readonly CodeToken[],
  code: string,
  openParenIdx: number,
  enclosingBraceDepth: number,
): boolean {
  if (enclosingBraceDepth < 1) return false;
  let k = openParenIdx - 1;
  // Optional `<TypeParams>` before `(`
  if (tokens[k]?.text === ">") {
    let ad = 1;
    k--;
    while (k >= 0 && ad > 0) {
      if (tokens[k]?.text === ">") ad++;
      else if (tokens[k]?.text === "<") ad--;
      k--;
    }
  }
  // Method name: identifier (optionally `#private`), string literal, or `[computed]`
  if (tokens[k]?.text === "]") {
    let kd = 1;
    k--;
    while (k >= 0 && kd > 0) {
      if (tokens[k]?.text === "]") kd++;
      else if (tokens[k]?.text === "[") kd--;
      k--;
    }
  } else if (tokens[k]?.kind === "id" || tokens[k]?.kind === "str") {
    const nameTok = tokens[k]?.text ?? "";
    if (
      nameTok === "if" ||
      nameTok === "for" ||
      nameTok === "while" ||
      nameTok === "switch" ||
      nameTok === "catch" ||
      nameTok === "with"
    ) {
      return false;
    }
    k--;
    if (tokens[k]?.text === "#") k--;
  } else {
    return false;
  }

  let memberStartIdx = k + 1;
  while (k >= 0) {
    if (METHOD_MODIFIERS.has(tokens[k]?.text ?? "")) {
      memberStartIdx = k;
      k--;
      continue;
    }
    const beforeDec = skipBackwardDecorator(tokens, k);
    if (beforeDec !== k) {
      memberStartIdx = beforeDec + 1;
      k = beforeDec;
      continue;
    }
    break;
  }

  const prevTok = tokens[k];
  const prev = prevTok?.text ?? "";
  if (prev === "{" || prev === ";" || prev === "}" || prev === ",") return true;

  // ASI semicolonless class field preceding a method on a new line (`x = 1\n make(corr) {}` or `x?: string\n make(corr) {}`)
  const memberStartTok = tokens[memberStartIdx];
  if (prevTok && memberStartTok && !NON_ASI_FIELD_END_TOKENS.has(prev)) {
    const between = code.slice(prevTok.pos, memberStartTok.pos);
    if (between.includes("\n") || between.includes("\r")) {
      return true;
    }
  }
  return false;
}

function collectParamListSpans(
  tokens: readonly CodeToken[],
  code: string,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let braceDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]?.text;
    if (t === "{") {
      braceDepth++;
      continue;
    }
    if (t === "}") {
      if (braceDepth > 0) braceDepth--;
      continue;
    }
    if (t === "function") {
      let cursor = i + 1;
      if (tokens[cursor]?.text === "*") cursor++;
      if (tokens[cursor]?.kind === "id") cursor++;
      cursor = skipBalancedAngleBrackets(tokens, cursor);
      if (tokens[cursor]?.text === "(") {
        const closeParen = findMatchingIndex(tokens, cursor, "(", ")");
        if (closeParen !== -1) spans.push([cursor, closeParen]);
      }
      continue;
    }
    if (t === "catch" && tokens[i + 1]?.text === "(") {
      const closeParen = findMatchingIndex(tokens, i + 1, "(", ")");
      if (closeParen !== -1) spans.push([i + 1, closeParen]);
      continue;
    }
    if (t === "(") {
      const closeParen = findMatchingIndex(tokens, i, "(", ")");
      if (closeParen !== -1) {
        const isMethod = isClassOrObjectMethodHeader(tokens, code, i, braceDepth);
        const afterClose = tokens[closeParen + 1]?.text ?? "";
        if (afterClose === "=>") {
          spans.push([i, closeParen]);
          continue;
        }
        if (afterClose === "{") {
          if (isMethod) spans.push([i, closeParen]);
          continue;
        }
        if (afterClose === ":") {
          // Verify that `: ...` is a genuine TypeScript return-type annotation ending at `=>` or method `{`
          const precededByQuestion = tokens[i - 1]?.text === "?";
          let scan = closeParen + 2;
          let ad = 0;
          let bd = 0;
          let pd = 0;
          let kd = 0;
          let seenExtends = false;
          while (scan < tokens.length) {
            const st = tokens[scan]?.text ?? "";
            if (ad === 0 && bd === 0 && pd === 0 && kd === 0) {
              if (st === "=>") {
                if (!precededByQuestion) {
                  spans.push([i, closeParen]);
                } else {
                  // If `(` followed `?`, ensure a matching `:` still follows the arrow body for the outer ternary
                  let td = 0;
                  let hasOuterColon = false;
                  for (let m = scan + 1; m < tokens.length; m++) {
                    const mt = tokens[m]?.text ?? "";
                    if (mt === "(" || mt === "{" || mt === "[") td++;
                    else if (mt === ")" || mt === "}" || mt === "]") {
                      if (td === 0) break;
                      td--;
                    } else if (td === 0 && mt === ";") break;
                    else if (td === 0 && mt === ":") {
                      hasOuterColon = true;
                      break;
                    }
                  }
                  if (hasOuterColon) spans.push([i, closeParen]);
                }
                break;
              }
              if (st === "{") {
                const prevRet = tokens[scan - 1]?.text ?? "";
                if (
                  isMethod &&
                  scan > closeParen + 2 &&
                  prevRet !== ":" &&
                  prevRet !== "|" &&
                  prevRet !== "&"
                ) {
                  spans.push([i, closeParen]);
                  break;
                }
              }
              if (st === "extends") {
                seenExtends = true;
              } else if (
                st === ";" ||
                st === "," ||
                st === "=" ||
                st === "+" ||
                st === "*" ||
                st === "/" ||
                st === "%" ||
                st === "!" ||
                (st === "|" && tokens[scan + 1]?.text === "|") ||
                (st === "&" && tokens[scan + 1]?.text === "&") ||
                ((st === "?" || st === ":") && !seenExtends)
              ) {
                break;
              }
            }
            if (st === "<") ad++;
            else if (st === ">" && ad > 0) ad--;
            else if (st === "{") bd++;
            else if (st === "}") {
              if (bd === 0) break;
              bd--;
            } else if (st === "(") pd++;
            else if (st === ")") {
              if (pd === 0) break;
              pd--;
            } else if (st === "[") kd++;
            else if (st === "]") {
              if (kd === 0) break;
              kd--;
            }
            scan++;
          }
        }
      }
    }
  }
  return spans;
}

function isProjectionNameShadowed(
  tokens: readonly CodeToken[],
  paramSpans: ReadonlyArray<[number, number]>,
  refName: string,
  exportedDeclIdx: number,
): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (i === exportedDeclIdx) continue;
    const tok = tokens[i];
    if (tok?.kind !== "id" || tok.text !== refName) continue;

    const prev = tokens[i - 1]?.text;
    const next = tokens[i + 1]?.text;

    if (prev === "." || prev === "?.") continue;

    // Direct declaration or import alias or single-arg arrow parameter or reassignment
    if (
      prev === "const" ||
      prev === "let" ||
      prev === "var" ||
      prev === "function" ||
      prev === "class" ||
      prev === "import" ||
      prev === "as" ||
      next === "=>" ||
      next === "="
    ) {
      return true;
    }

    // Parameter binding inside any function/arrow/catch parameter list
    for (const [openP, closeP] of paramSpans) {
      if (i > openP && i < closeP) {
        // Ignore type-name position (`x: RefType`) while catching `({ a: refName }: T)`
        if (prev === ":") {
          let braceDepth = 0;
          for (let k = openP + 1; k < i; k++) {
            if (tokens[k]?.text === "{") braceDepth++;
            else if (tokens[k]?.text === "}") braceDepth--;
          }
          if (braceDepth > 0) return true;
        } else if (next !== ":") {
          return true;
        } else {
          // `paramName: Type` at top of param list binds `paramName`
          let braceDepth = 0;
          for (let k = openP + 1; k < i; k++) {
            if (tokens[k]?.text === "{") braceDepth++;
            else if (tokens[k]?.text === "}") braceDepth--;
          }
          if (braceDepth === 0) return true;
        }
      }
    }
  }

  // Also check destructured `const/let/var { ... } =` and `[ ... ] =`
  for (let i = 0; i < tokens.length; i++) {
    const kw = tokens[i]?.text;
    if (kw !== "const" && kw !== "let" && kw !== "var") continue;
    const opener = tokens[i + 1]?.text;
    if (opener !== "{" && opener !== "[") continue;
    const closer = opener === "{" ? "}" : "]";
    const closeIdx = findMatchingIndex(tokens, i + 1, opener, closer);
    if (closeIdx === -1) continue;
    for (let k = i + 2; k < closeIdx; k++) {
      if (k === exportedDeclIdx) continue;
      const t = tokens[k];
      if (t?.kind !== "id" || t.text !== refName) continue;
      // In `{ corr: other }`, `corr` is source property key, not bound name; in `{ other: corr }` or `{ corr }`, `corr` is bound!
      if (opener === "{" && tokens[k + 1]?.text === ":" && tokens[k - 1]?.text !== ":") {
        continue;
      }
      return true;
    }
  }

  return false;
}

interface AliasCollection {
  readonly directNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
  readonly accountedTokenIndices: Set<number>;
  readonly accountedStringIndices: Set<number>;
  readonly moduleCallOffences: readonly string[];
  readonly relativeModuleSpecifiers: readonly string[];
  readonly bareModuleSpecifiers: readonly string[];
}

function collectDefineMachineAliases(
  tokens: readonly CodeToken[],
  typeIndices: ReadonlySet<number>,
): AliasCollection {
  const direct = new Set<string>(["defineMachine"]);
  const namespaces = new Set<string>();
  const accounted = new Set<number>();
  const accountedStrings = new Set<number>();
  const accountedModuleSpecStrings = new Set<number>();
  const moduleCallOffences: string[] = [];
  const relativeSpecs = new Set<string>();
  const bareSpecs = new Set<string>();

  const recordModuleSpec = (specIdx: number, spec: string): void => {
    accountedModuleSpecStrings.add(specIdx);
    if (isForbiddenUrlModuleSpecifier(spec)) {
      moduleCallOffences.push(
        `URL scheme module specifier "${spec}" refused by correlation scanner`,
      );
      return;
    }
    if (spec.startsWith(".") || spec.startsWith("/")) {
      relativeSpecs.add(spec);
    } else if (!spec.startsWith("node:") && spec !== "brainfsm" && !spec.startsWith("brainfsm/")) {
      bareSpecs.add(spec);
    }
    if (FORBIDDEN_LOADER_MODULES.has(spec)) {
      moduleCallOffences.push(
        `importing dynamic loader or VM module "${spec}" refused by correlation scanner`,
      );
    }
    if (isForbiddenSourceImportSpecifier(spec)) {
      moduleCallOffences.push(
        `importing from excluded test or internal module path "${spec}" refused by correlation scanner`,
      );
    }
  };

  const exportedAliasNames = new Set<string>();

  // Pass 1: ES imports (`import { defineMachine as dm }`, `import { "defineMachine" as dm }`, `import * as ns`, `import ns`, `import ns = require(...)`)
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "import") continue;
    const isExportedImport = tokens[i - 1]?.text === "export";
    const cursor = i + 1;

    if (tokens[cursor]?.text === "type") {
      if (tokens[cursor + 1]?.text === "{") {
        const closeBrace = findMatchingIndex(tokens, cursor + 1, "{", "}");
        if (closeBrace !== -1) {
          if (tokens[closeBrace + 1]?.text === "from" && tokens[closeBrace + 2]?.kind === "str") {
            accountedModuleSpecStrings.add(closeBrace + 2);
          }
          for (let k = cursor + 2; k < closeBrace; k++) {
            if (tokens[k]?.kind === "id" && direct.has(tokens[k]?.text ?? "")) {
              accounted.add(k);
            }
          }
        }
      }
      continue;
    }

    // Side-effect `import "<spec>"`
    if (tokens[cursor]?.kind === "str") {
      recordModuleSpec(cursor, tokens[cursor]?.text ?? "");
      continue;
    }

    // `import ns = require("<spec>")` and `export import ns = require("<spec>")`
    if (
      tokens[cursor]?.kind === "id" &&
      tokens[cursor + 1]?.text === "=" &&
      tokens[cursor + 2]?.text === "require" &&
      tokens[cursor + 3]?.text === "(" &&
      tokens[cursor + 4]?.kind === "str" &&
      tokens[cursor + 5]?.text === ")"
    ) {
      const spec = tokens[cursor + 4]?.text ?? "";
      recordModuleSpec(cursor + 4, spec);
      if (isPotentialMachineModuleSpecifier(spec)) {
        const nsName = tokens[cursor]?.text ?? "";
        namespaces.add(nsName);
        accounted.add(cursor);
        if (isExportedImport) exportedAliasNames.add(nsName);
      }
      continue;
    }

    // `import * as ns from "<spec>"`
    if (
      tokens[cursor]?.text === "*" &&
      tokens[cursor + 1]?.text === "as" &&
      tokens[cursor + 2]?.kind === "id" &&
      tokens[cursor + 3]?.text === "from" &&
      tokens[cursor + 4]?.kind === "str"
    ) {
      const spec = tokens[cursor + 4]?.text ?? "";
      recordModuleSpec(cursor + 4, spec);
      if (isPotentialMachineModuleSpecifier(spec)) {
        namespaces.add(tokens[cursor + 2]?.text ?? "");
        accounted.add(cursor + 2);
      }
      continue;
    }

    // `import defaultBinding from "<spec>"` or `import defaultBinding, { ... } from "<spec>"`
    let braceStart = cursor;
    let defaultIdx = -1;
    if (tokens[cursor]?.kind === "id") {
      defaultIdx = cursor;
      if (tokens[cursor + 1]?.text === "from" && tokens[cursor + 2]?.kind === "str") {
        const spec = tokens[cursor + 2]?.text ?? "";
        recordModuleSpec(cursor + 2, spec);
        if (isPotentialMachineModuleSpecifier(spec)) {
          namespaces.add(tokens[defaultIdx]?.text ?? "");
          accounted.add(defaultIdx);
        }
        continue;
      }
      if (tokens[cursor + 1]?.text === ",") {
        braceStart = cursor + 2;
      }
    }

    if (
      tokens[braceStart]?.text === "*" &&
      tokens[braceStart + 1]?.text === "as" &&
      tokens[braceStart + 2]?.kind === "id" &&
      tokens[braceStart + 3]?.text === "from" &&
      tokens[braceStart + 4]?.kind === "str"
    ) {
      const spec = tokens[braceStart + 4]?.text ?? "";
      recordModuleSpec(braceStart + 4, spec);
      if (isPotentialMachineModuleSpecifier(spec)) {
        if (defaultIdx !== -1) {
          namespaces.add(tokens[defaultIdx]?.text ?? "");
          accounted.add(defaultIdx);
        }
        namespaces.add(tokens[braceStart + 2]?.text ?? "");
        accounted.add(braceStart + 2);
      }
      continue;
    }

    if (tokens[braceStart]?.text === "{") {
      const closeBrace = findMatchingIndex(tokens, braceStart, "{", "}");
      if (closeBrace === -1) continue;
      if (tokens[closeBrace + 1]?.text !== "from" || tokens[closeBrace + 2]?.kind !== "str") {
        continue;
      }
      const spec = tokens[closeBrace + 2]?.text ?? "";
      recordModuleSpec(closeBrace + 2, spec);
      const isPotMachineSpec = isPotentialMachineModuleSpecifier(spec);
      if (defaultIdx !== -1 && isPotMachineSpec) {
        namespaces.add(tokens[defaultIdx]?.text ?? "");
        accounted.add(defaultIdx);
      }

      let k = braceStart + 1;
      while (k < closeBrace) {
        if (tokens[k]?.text === "type") {
          if (tokens[k + 1]?.kind === "id") accounted.add(k + 1);
          k += 2;
          continue;
        }
        const impTok = tokens[k];
        if (
          isPotMachineSpec &&
          (impTok?.kind === "id" || impTok?.kind === "str") &&
          impTok.text === "default" &&
          tokens[k + 1]?.text === "as" &&
          tokens[k + 2]?.kind === "id"
        ) {
          if (impTok.kind === "str") accountedStrings.add(k);
          accounted.add(k);
          namespaces.add(tokens[k + 2]?.text ?? "");
          accounted.add(k + 2);
          k += 3;
          continue;
        }
        if ((impTok?.kind === "id" || impTok?.kind === "str") && direct.has(impTok.text)) {
          accounted.add(k);
          if (impTok.kind === "str") accountedStrings.add(k);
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

  // Helper: check if RHS starting at `rhsIdx` is `require("<spec>")` or `(await)? import("<spec>")`
  const readDynamicModuleSpec = (
    rhsIdx: number,
  ): { spec: string; callOpenIdx: number; endIdx: number } | null => {
    let cur = rhsIdx;
    if (tokens[cur]?.text === "await") cur++;
    const callee = tokens[cur]?.text;
    if (
      (callee === "require" || callee === "import") &&
      tokens[cur + 1]?.text === "(" &&
      tokens[cur + 2]?.kind === "str" &&
      tokens[cur + 3]?.text === ")"
    ) {
      return {
        spec: tokens[cur + 2]?.text ?? "",
        callOpenIdx: cur,
        endIdx: cur + 3,
      };
    }
    return null;
  };

  const accountedModuleCalls = new Set<number>();

  // Pass 2: Variable aliases, `import X = Y(.Z)`, namespace copies, `.default`, `require(...)`/`await import(...)`, and destructuring
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]?.text;
      const isExported = tokens[i - 1]?.text === "export";

      // TypeScript `import alias = entity` / `export import alias = entity`
      if (
        t === "import" &&
        tokens[i + 1]?.kind === "id" &&
        tokens[i + 2]?.text === "=" &&
        tokens[i + 3]?.kind === "id" &&
        !(tokens[i + 3]?.text === "require" && tokens[i + 4]?.text === "(")
      ) {
        const lhsIdx = i + 1;
        const lhsName = tokens[lhsIdx]?.text ?? "";
        const rhsRoot = tokens[i + 3]?.text ?? "";
        if (direct.has(rhsRoot) && isArrowStatementEndToken(tokens[i + 4])) {
          accounted.add(lhsIdx);
          accounted.add(i + 3);
          if (isExported) exportedAliasNames.add(lhsName);
          if (!direct.has(lhsName)) {
            direct.add(lhsName);
            changed = true;
          }
          continue;
        }
        if (namespaces.has(rhsRoot)) {
          if (isArrowStatementEndToken(tokens[i + 4])) {
            accounted.add(lhsIdx);
            accounted.add(i + 3);
            if (isExported) exportedAliasNames.add(lhsName);
            if (!namespaces.has(lhsName)) {
              namespaces.add(lhsName);
              changed = true;
            }
            continue;
          }
          if (
            tokens[i + 4]?.text === "." &&
            tokens[i + 5]?.kind === "id" &&
            isArrowStatementEndToken(tokens[i + 6])
          ) {
            const memberName = tokens[i + 5]?.text ?? "";
            if (direct.has(memberName)) {
              accounted.add(lhsIdx);
              accounted.add(i + 3);
              accounted.add(i + 5);
              if (isExported) exportedAliasNames.add(lhsName);
              if (!direct.has(lhsName)) {
                direct.add(lhsName);
                changed = true;
              }
              continue;
            }
            if (memberName === "default") {
              accounted.add(lhsIdx);
              accounted.add(i + 3);
              if (isExported) exportedAliasNames.add(lhsName);
              if (!namespaces.has(lhsName)) {
                namespaces.add(lhsName);
                changed = true;
              }
              continue;
            }
          }
        }
        continue;
      }

      if (t !== "const" && t !== "let" && t !== "var") continue;

      if (tokens[i + 1]?.kind === "id" && tokens[i + 2]?.text === "=") {
        const lhsIdx = i + 1;
        const lhsName = tokens[lhsIdx]?.text ?? "";
        const rhs1 = tokens[i + 3];
        const rhs2 = tokens[i + 4];
        const rhs3 = tokens[i + 5];

        // `const ns = require("brainfsm")` or `const ns = await import("brainfsm")`
        const modCall = readDynamicModuleSpec(i + 3);
        if (modCall && isArrowStatementEndToken(tokens[modCall.endIdx + 1])) {
          accountedModuleCalls.add(modCall.callOpenIdx);
          if (isPotentialMachineModuleSpecifier(modCall.spec)) {
            accounted.add(lhsIdx);
            if (isExported) exportedAliasNames.add(lhsName);
            if (!namespaces.has(lhsName)) {
              namespaces.add(lhsName);
              changed = true;
            }
          }
          continue;
        }

        // `const ns2 = ns`
        if (rhs1?.kind === "id" && namespaces.has(rhs1.text) && isArrowStatementEndToken(rhs2)) {
          accounted.add(lhsIdx);
          accounted.add(i + 3);
          if (isExported) exportedAliasNames.add(lhsName);
          if (!namespaces.has(lhsName)) {
            namespaces.add(lhsName);
            changed = true;
          }
          continue;
        }

        // `const d = ns.default`
        if (
          rhs1?.kind === "id" &&
          namespaces.has(rhs1.text) &&
          rhs2?.text === "." &&
          rhs3?.text === "default" &&
          isArrowStatementEndToken(tokens[i + 6])
        ) {
          accounted.add(lhsIdx);
          accounted.add(i + 3);
          if (isExported) exportedAliasNames.add(lhsName);
          if (!namespaces.has(lhsName)) {
            namespaces.add(lhsName);
            changed = true;
          }
          continue;
        }

        // `const dm = defineMachine`
        if (rhs1?.kind === "id" && direct.has(rhs1.text) && isArrowStatementEndToken(rhs2)) {
          accounted.add(lhsIdx);
          accounted.add(i + 3);
          if (isExported) exportedAliasNames.add(lhsName);
          if (!direct.has(lhsName)) {
            direct.add(lhsName);
            changed = true;
          }
          continue;
        }

        // `const dm = ns.defineMachine`
        if (
          rhs1?.kind === "id" &&
          rhs2?.text === "." &&
          rhs3?.kind === "id" &&
          direct.has(rhs3.text) &&
          isArrowStatementEndToken(tokens[i + 6])
        ) {
          accounted.add(lhsIdx);
          accounted.add(i + 3);
          accounted.add(i + 5);
          if (isExported) exportedAliasNames.add(lhsName);
          if (!direct.has(lhsName)) {
            direct.add(lhsName);
            changed = true;
          }
          continue;
        }
      }

      // `const { defineMachine: dm } = ns` or `require(...)` or `await import(...)`
      if (tokens[i + 1]?.text === "{") {
        const closeBrace = findMatchingIndex(tokens, i + 1, "{", "}");
        if (closeBrace !== -1 && tokens[closeBrace + 1]?.text === "=") {
          const rhsStart = closeBrace + 2;
          const modCall = readDynamicModuleSpec(rhsStart);
          const isMachineNsRhs =
            (modCall !== null && isPotentialMachineModuleSpecifier(modCall.spec)) ||
            (tokens[rhsStart]?.kind === "id" && namespaces.has(tokens[rhsStart]?.text ?? ""));
          let hasRestOrComputed = false;
          for (let m = i + 2; m < closeBrace; m++) {
            if (tokens[m]?.text === "..." || tokens[m]?.text === "[") {
              hasRestOrComputed = true;
              break;
            }
          }
          if (isMachineNsRhs && hasRestOrComputed) {
            moduleCallOffences.push(
              "rest or computed-key destructuring of machine module namespace is unsupported (destructure static named exports)",
            );
          } else if (modCall) {
            accountedModuleCalls.add(modCall.callOpenIdx);
          } else if (
            tokens[rhsStart]?.kind === "id" &&
            namespaces.has(tokens[rhsStart]?.text ?? "")
          ) {
            accounted.add(rhsStart);
          }

          let k = i + 2;
          while (k < closeBrace) {
            const propTok = tokens[k];
            if (
              isMachineNsRhs &&
              (propTok?.kind === "id" || propTok?.kind === "str") &&
              propTok.text === "default" &&
              tokens[k + 1]?.text === ":" &&
              tokens[k + 2]?.kind === "id"
            ) {
              if (propTok.kind === "str") accountedStrings.add(k);
              const aliasName = tokens[k + 2]?.text ?? "";
              accounted.add(k);
              accounted.add(k + 2);
              if (isExported) exportedAliasNames.add(aliasName);
              if (!namespaces.has(aliasName)) {
                namespaces.add(aliasName);
                changed = true;
              }
              k += 3;
              continue;
            }
            if ((propTok?.kind === "id" || propTok?.kind === "str") && direct.has(propTok.text)) {
              if (propTok.kind === "str") accountedStrings.add(k);
              if (tokens[k + 1]?.text === ":" && tokens[k + 2]?.kind === "id") {
                const aliasName = tokens[k + 2]?.text ?? "";
                accounted.add(k);
                accounted.add(k + 2);
                if (isExported) exportedAliasNames.add(aliasName);
                if (!direct.has(aliasName)) {
                  direct.add(aliasName);
                  changed = true;
                }
                k += 3;
                continue;
              }
              if (tokens[k + 1]?.text === "," || k + 1 === closeBrace) {
                accounted.add(k);
                if (isExported && propTok.kind === "id") exportedAliasNames.add(propTok.text);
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

  // Refuse barrel re-exports (`export * from`, `export * as ns from`, `export { dm }`) of machine modules/aliases
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "export") continue;
    const c1 = tokens[i + 1];
    if (c1?.text === "type") continue;
    if (c1?.text === "*") {
      let fromIdx = i + 2;
      if (tokens[fromIdx]?.text === "as" && tokens[fromIdx + 1]?.kind === "id") {
        fromIdx += 2;
      }
      if (tokens[fromIdx]?.text === "from" && tokens[fromIdx + 1]?.kind === "str") {
        const spec = tokens[fromIdx + 1]?.text ?? "";
        recordModuleSpec(fromIdx + 1, spec);
        if (isPotentialMachineModuleSpecifier(spec)) {
          moduleCallOffences.push(
            `barrel re-export "export *" from "${spec}" refused (import defineMachine directly in each machine file)`,
          );
        }
      }
      continue;
    }
    if (c1?.text === "{") {
      const closeBrace = findMatchingIndex(tokens, i + 1, "{", "}");
      if (closeBrace === -1) continue;
      const isFrom =
        tokens[closeBrace + 1]?.text === "from" && tokens[closeBrace + 2]?.kind === "str";
      const fromSpec = isFrom ? (tokens[closeBrace + 2]?.text ?? "") : "";
      if (isFrom) {
        recordModuleSpec(closeBrace + 2, fromSpec);
        if (isDirectBrainfsmModuleSpecifier(fromSpec) || fromSpec.includes("brainfsm")) {
          moduleCallOffences.push(
            `barrel re-export from "${fromSpec}" refused (import defineMachine directly in each machine file)`,
          );
        }
      }
      let k = i + 2;
      while (k < closeBrace) {
        if (tokens[k]?.text === "type") {
          k += 2;
          continue;
        }
        const expTok = tokens[k];
        if (
          isFrom &&
          isPotentialMachineModuleSpecifier(fromSpec) &&
          (expTok?.kind === "id" || expTok?.kind === "str") &&
          expTok.text === "default"
        ) {
          moduleCallOffences.push(
            `barrel re-export of default from "${fromSpec}" refused by correlation scanner`,
          );
        }
        if (
          (expTok?.kind === "id" || expTok?.kind === "str") &&
          (direct.has(expTok.text) || (!isFrom && namespaces.has(expTok.text)))
        ) {
          exportedAliasNames.add(expTok.text);
        }
        if (tokens[k + 1]?.text === "as") {
          k += 3;
          continue;
        }
        k++;
      }
    }
  }

  for (const expName of exportedAliasNames) {
    moduleCallOffences.push(
      `exported defineMachine or module alias "${expName}" refused (import defineMachine directly in each machine file)`,
    );
  }

  // Flag dynamic code evaluation, reflection, CJS wrapper escapes, dynamic module specifiers, and unaccounted brainfsm strings
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const prev = tokens[i - 1]?.text;
    const next = tokens[i + 1]?.text;
    const isPlainObjPropKey = (prev === "{" || prev === ",") && next === ":";

    if (tok.kind === "id") {
      if (!isPlainObjPropKey && ALWAYS_FORBIDDEN_RUNTIME_IDS.has(tok.text)) {
        moduleCallOffences.push(
          `dynamic loader or code-execution identifier "${tok.text}" refused by correlation scanner`,
        );
        continue;
      }

      if (tok.text === "Function") {
        if (!typeIndices.has(i)) {
          moduleCallOffences.push(
            "runtime Function constructor reference refused by correlation scanner",
          );
          continue;
        }
      }

      if (tok.text === "constructor") {
        if (prev === "." || prev === "?.") {
          moduleCallOffences.push("runtime .constructor access refused by correlation scanner");
          continue;
        }
        if (
          (prev === "{" || prev === ",") &&
          (next === ":" || next === "," || next === "}" || next === "=")
        ) {
          moduleCallOffences.push(
            "destructuring or aliasing constructor refused by correlation scanner",
          );
          continue;
        }
      }

      if (
        !isPlainObjPropKey &&
        prev !== "." &&
        prev !== "?." &&
        (tok.text === "arguments" ||
          tok.text === "Reflect" ||
          tok.text === "Proxy" ||
          tok.text === "with")
      ) {
        moduleCallOffences.push(
          `dynamic reflection or CJS "${tok.text}" access refused by correlation scanner`,
        );
        continue;
      }

      if (
        tok.text === "module" &&
        !isPlainObjPropKey &&
        prev !== "." &&
        prev !== "?." &&
        prev !== "declare"
      ) {
        if (!(next === "." && tokens[i + 2]?.text === "exports")) {
          moduleCallOffences.push("direct CJS module object access refused by correlation scanner");
          continue;
        }
      }

      if (
        tok.text === "process" &&
        !isPlainObjPropKey &&
        prev !== "." &&
        prev !== "?." &&
        prev !== "typeof"
      ) {
        const propTok = tokens[i + 2];
        if (next !== "." || propTok?.kind !== "id" || FORBIDDEN_PROCESS_PROPS.has(propTok.text)) {
          moduleCallOffences.push(
            "dynamic or module-loader process access refused by correlation scanner",
          );
          continue;
        }
      }

      if (
        (tok.text === "globalThis" || tok.text === "global") &&
        !isPlainObjPropKey &&
        prev !== "." &&
        prev !== "?." &&
        prev !== "typeof"
      ) {
        if (!(next === "." && tokens[i + 2]?.kind === "id")) {
          moduleCallOffences.push(
            `computed or aliased "${tok.text}" access refused by correlation scanner`,
          );
          continue;
        }
      }

      if (tok.text === "require") {
        if ((prev === "." || prev === "?.") && next === "(") {
          moduleCallOffences.push("member .require() call refused by correlation scanner");
          continue;
        }
        const isImportRequire =
          prev === "=" && tokens[i - 3]?.text === "import" && tokens[i - 2]?.kind === "id";
        if (!isImportRequire && prev !== "." && prev !== "?." && next !== "(" && next !== ":") {
          moduleCallOffences.push(
            "aliasing or indirect use of require refused by correlation scanner",
          );
          continue;
        }
        if (isImportRequire) continue;
      }
    }

    const callee = tok.text;
    if ((callee === "require" || callee === "import") && next === "(") {
      if (callee === "import" && prev === ".") continue;
      const arg = tokens[i + 2];
      const closeP = tokens[i + 3];
      if (arg?.kind === "str" && closeP?.text === ")") {
        recordModuleSpec(i + 2, arg.text);
        if (!isPotentialMachineModuleSpecifier(arg.text)) continue;
        if (accountedModuleCalls.has(i)) continue;
        // Allow ONLY `require("brainfsm").defineMachine(...)` or `(await import("brainfsm")).defineMachine(...)`
        let afterIdx = i + 4;
        if (tokens[afterIdx]?.text === ")") {
          const wrappedDirect = prev === "(" || (prev === "await" && tokens[i - 2]?.text === "(");
          if (wrappedDirect) afterIdx++;
        }
        if (
          tokens[afterIdx]?.text === "." &&
          tokens[afterIdx + 1]?.kind === "id" &&
          tokens[afterIdx + 1]?.text === "defineMachine" &&
          tokens[skipBalancedAngleBrackets(tokens, afterIdx + 2)]?.text === "("
        ) {
          continue;
        }
        moduleCallOffences.push(
          `unsupported dynamic module access on "${arg.text}" (use static import or direct .defineMachine call)`,
        );
      } else {
        moduleCallOffences.push(`non-literal ${callee}() specifier refused by correlation scanner`);
      }
      continue;
    }

    if (tok.kind === "str") {
      if (!accountedModuleSpecStrings.has(i)) {
        if (isDirectBrainfsmModuleSpecifier(tok.text)) {
          moduleCallOffences.push(
            `unaccounted module specifier string "${tok.text}" refused by correlation scanner`,
          );
          continue;
        }
        if (FORBIDDEN_LOADER_MODULES.has(tok.text) && tok.text.startsWith("node:")) {
          moduleCallOffences.push(
            `unaccounted loader module string "${tok.text}" refused by correlation scanner`,
          );
          continue;
        }
      }
      if (FORBIDDEN_REFLECTION_STRINGS.has(tok.text)) {
        moduleCallOffences.push(
          `reflection or loader string literal "${tok.text}" refused by correlation scanner`,
        );
      }
    }
  }

  // Account for `function defineMachine(` in the library's own source definition
  for (let i = 1; i < tokens.length; i++) {
    if (
      tokens[i - 1]?.text === "function" &&
      tokens[i]?.kind === "id" &&
      tokens[i]?.text === "defineMachine"
    ) {
      accounted.add(i);
    }
  }

  return {
    directNames: direct,
    namespaceNames: namespaces,
    accountedTokenIndices: accounted,
    accountedStringIndices: accountedStrings,
    moduleCallOffences,
    relativeModuleSpecifiers: [...relativeSpecs],
    bareModuleSpecifiers: [...bareSpecs],
  };
}

function collectTypeTokenIndices(
  tokens: readonly CodeToken[],
  code: string,
  paramSpans: ReadonlyArray<[number, number]>,
): Set<number> {
  const typeIndices = new Set<number>();
  const n = tokens.length;

  const hasNewlineBetween = (a: CodeToken | undefined, b: CodeToken | undefined): boolean => {
    if (!a || !b) return false;
    const slice = code.slice(a.pos + a.text.length, b.pos);
    return slice.includes("\n") || slice.includes("\r");
  };

  const TYPE_MODIFIER_KEYWORDS = new Set([
    "typeof",
    "keyof",
    "readonly",
    "unique",
    "infer",
    "extends",
    "in",
    "out",
    "is",
    "asserts",
  ]);

  const isTypeContinuationToken = (txt: string | undefined): boolean =>
    txt === "|" || txt === "&" || txt === "?" || txt === ":" || txt === "extends" || txt === "<";

  const isExprEndingToken = (idx: number): boolean => {
    const tok = tokens[idx];
    if (!tok) return false;
    if (tok.kind === "str" || tok.kind === "num") return true;
    if (tok.text === ")" || tok.text === "]" || tok.text === "}") return true;
    if (tok.text === "!" && idx > 0) return isExprEndingToken(idx - 1);
    if (tok.kind === "id" && !EXPRESSION_PREFIX_KEYWORDS.has(tok.text)) return true;
    return false;
  };

  for (let i = 0; i < n; i++) {
    const t = tokens[i]?.text;
    const prev = tokens[i - 1]?.text;

    // `type Foo<...> = <TypeExpr>;` (must be on same line and not property access)
    if (
      t === "type" &&
      prev !== "." &&
      prev !== "?." &&
      tokens[i + 1]?.kind === "id" &&
      !hasNewlineBetween(tokens[i], tokens[i + 1])
    ) {
      const eqIdx = skipBalancedAngleBrackets(tokens, i + 2);
      if (tokens[eqIdx]?.text === "=") {
        for (let k = i; k <= eqIdx; k++) typeIndices.add(k);
        let bd = 0;
        let pd = 0;
        let kd = 0;
        let ad = 0;
        for (let k = eqIdx + 1; k < n; k++) {
          const kt = tokens[k]?.text ?? "";
          if (bd === 0 && pd === 0 && kd === 0 && ad === 0) {
            if (kt === ";") break;
            if (
              tokens[k]?.kind === "id" &&
              TOP_LEVEL_BOUNDARY_KEYWORDS.has(kt) &&
              !TYPE_MODIFIER_KEYWORDS.has(kt) &&
              tokens[k - 1]?.text !== "." &&
              tokens[k - 1]?.text !== ":" &&
              tokens[k - 1]?.text !== "|" &&
              tokens[k - 1]?.text !== "&"
            ) {
              break;
            }
            if (
              k > eqIdx + 1 &&
              hasNewlineBetween(tokens[k - 1], tokens[k]) &&
              !isTypeContinuationToken(tokens[k - 1]?.text) &&
              !isTypeContinuationToken(kt)
            ) {
              break;
            }
          }
          if (kt === "{") bd++;
          else if (kt === "}") bd = Math.max(0, bd - 1);
          else if (kt === "(") pd++;
          else if (kt === ")") pd = Math.max(0, pd - 1);
          else if (kt === "[") kd++;
          else if (kt === "]") kd = Math.max(0, kd - 1);
          else if (kt === "<") ad++;
          else if (kt === ">" && ad > 0) ad--;
          typeIndices.add(k);
        }
      }
      continue;
    }

    // `interface Foo { ... }` (must have `interface` and `Foo` on same line)
    if (
      t === "interface" &&
      prev !== "." &&
      prev !== "?." &&
      tokens[i + 1]?.kind === "id" &&
      !hasNewlineBetween(tokens[i], tokens[i + 1])
    ) {
      let openBrace = i + 2;
      while (openBrace < n && tokens[openBrace]?.text !== "{" && tokens[openBrace]?.text !== ";") {
        openBrace++;
      }
      if (openBrace < n && tokens[openBrace]?.text === "{") {
        const closeBrace = findMatchingIndex(tokens, openBrace, "{", "}");
        if (closeBrace !== -1) {
          for (let k = i; k <= closeBrace; k++) typeIndices.add(k);
          i = closeBrace;
          continue;
        }
      }
    }

    // `class Foo { field?: <Type> = ...; }` field type annotations at class-body depth 0
    if (t === "class" && prev !== "." && prev !== "?.") {
      let openClass = i + 1;
      while (openClass < n && tokens[openClass]?.text !== "{" && tokens[openClass]?.text !== ";") {
        if (tokens[openClass]?.text === "extends" || tokens[openClass]?.text === "implements") {
          const extStart = openClass + 1;
          let scanExt = extStart;
          while (
            scanExt < n &&
            tokens[scanExt]?.text !== "{" &&
            tokens[scanExt]?.text !== ";" &&
            tokens[scanExt]?.text !== "implements"
          ) {
            if (tokens[scanExt]?.text === "<") {
              const afterGen = skipBalancedAngleBrackets(tokens, scanExt);
              for (let g = scanExt; g < afterGen; g++) typeIndices.add(g);
              scanExt = afterGen;
              continue;
            }
            scanExt++;
          }
          openClass = scanExt;
          continue;
        }
        if (tokens[openClass]?.text === "<") {
          const afterGen = skipBalancedAngleBrackets(tokens, openClass);
          for (let g = openClass; g < afterGen; g++) typeIndices.add(g);
          openClass = afterGen;
          continue;
        }
        openClass++;
      }
      if (openClass < n && tokens[openClass]?.text === "{") {
        const closeClass = findMatchingIndex(tokens, openClass, "{", "}");
        if (closeClass !== -1) {
          let cbd = 0;
          let cpd = 0;
          let ckd = 0;
          for (let m = openClass + 1; m < closeClass; m++) {
            const mt = tokens[m]?.text ?? "";
            if (mt === "{") cbd++;
            else if (mt === "}") cbd = Math.max(0, cbd - 1);
            else if (mt === "(") cpd++;
            else if (mt === ")") cpd = Math.max(0, cpd - 1);
            else if (mt === "[") ckd++;
            else if (mt === "]") ckd = Math.max(0, ckd - 1);
            else if (cbd === 0 && cpd === 0 && ckd === 0 && mt === ":") {
              const beforeColon = tokens[m - 1]?.text;
              const fieldTok =
                beforeColon === "?" || beforeColon === "!" ? tokens[m - 2] : tokens[m - 1];
              if (fieldTok?.kind === "id" || fieldTok?.kind === "str" || beforeColon === "]") {
                let fbd = 0;
                let fpd = 0;
                let fkd = 0;
                let fad = 0;
                for (let fk = m + 1; fk < closeClass; fk++) {
                  const fkt = tokens[fk]?.text ?? "";
                  if (fbd === 0 && fpd === 0 && fkd === 0 && fad === 0) {
                    if (fkt === "=" || fkt === ";") break;
                    if (
                      fk > m + 1 &&
                      hasNewlineBetween(tokens[fk - 1], tokens[fk]) &&
                      !isTypeContinuationToken(tokens[fk - 1]?.text) &&
                      !isTypeContinuationToken(fkt)
                    ) {
                      break;
                    }
                  }
                  if (fkt === "{") fbd++;
                  else if (fkt === "}") fbd = Math.max(0, fbd - 1);
                  else if (fkt === "(") fpd++;
                  else if (fkt === ")") fpd = Math.max(0, fpd - 1);
                  else if (fkt === "[") fkd++;
                  else if (fkt === "]") fkd = Math.max(0, fkd - 1);
                  else if (fkt === "<") fad++;
                  else if (fkt === ">" && fad > 0) fad--;
                  typeIndices.add(fk);
                }
              }
            }
          }
        }
      }
    }

    // `const/let/var x: <Type> =`
    if (t === "const" || t === "let" || t === "var") {
      let colonIdx = -1;
      if (tokens[i + 1]?.kind === "id") {
        if (tokens[i + 2]?.text === ":") colonIdx = i + 2;
        else if (tokens[i + 2]?.text === "!" && tokens[i + 3]?.text === ":") colonIdx = i + 3;
      } else if (tokens[i + 1]?.text === "{" || tokens[i + 1]?.text === "[") {
        const closer = tokens[i + 1]?.text === "{" ? "}" : "]";
        const closePat = findMatchingIndex(tokens, i + 1, tokens[i + 1]?.text ?? "{", closer);
        if (closePat !== -1 && tokens[closePat + 1]?.text === ":") {
          colonIdx = closePat + 1;
        }
      }
      if (colonIdx !== -1) {
        let bd = 0;
        let pd = 0;
        let kd = 0;
        let ad = 0;
        for (let k = colonIdx + 1; k < n; k++) {
          const kt = tokens[k]?.text ?? "";
          if (bd === 0 && pd === 0 && kd === 0 && ad === 0) {
            if (
              kt === "=" ||
              kt === ";" ||
              kt === "," ||
              kt === ")" ||
              kt === "in" ||
              kt === "of" ||
              (kt === "|" && tokens[k + 1]?.text === "|") ||
              (kt === "&" && tokens[k + 1]?.text === "&")
            ) {
              break;
            }
            if (
              tokens[k]?.kind === "id" &&
              TOP_LEVEL_BOUNDARY_KEYWORDS.has(kt) &&
              !TYPE_MODIFIER_KEYWORDS.has(kt) &&
              tokens[k - 1]?.text !== "."
            ) {
              break;
            }
            if (
              k > colonIdx + 1 &&
              hasNewlineBetween(tokens[k - 1], tokens[k]) &&
              !isTypeContinuationToken(tokens[k - 1]?.text) &&
              !isTypeContinuationToken(kt)
            ) {
              break;
            }
          }
          if (kt === "{") bd++;
          else if (kt === "}") {
            if (bd === 0) break;
            bd--;
          } else if (kt === "(") pd++;
          else if (kt === ")") {
            if (pd === 0) break;
            pd--;
          } else if (kt === "[") kd++;
          else if (kt === "]") {
            if (kd === 0) break;
            kd--;
          } else if (kt === "<") ad++;
          else if (kt === ">" && ad > 0) ad--;
          typeIndices.add(k);
        }
      }
    }

    // `expr as <Type>` / `expr satisfies <Type>` (requires expression before `as`/`satisfies` on the same line)
    if (
      (t === "as" || t === "satisfies") &&
      prev !== "." &&
      prev !== "?." &&
      tokens[i + 1]?.text !== "const" &&
      i > 0 &&
      isExprEndingToken(i - 1) &&
      !hasNewlineBetween(tokens[i - 1], tokens[i])
    ) {
      let bd = 0;
      let pd = 0;
      let kd = 0;
      let ad = 0;
      for (let k = i + 1; k < n; k++) {
        const kt = tokens[k]?.text ?? "";
        if (bd === 0 && pd === 0 && kd === 0 && ad === 0) {
          if (
            kt === "," ||
            kt === ";" ||
            kt === ")" ||
            kt === "]" ||
            kt === "}" ||
            kt === "=" ||
            kt === "?" ||
            kt === ":" ||
            kt === "+" ||
            kt === "*" ||
            kt === "/" ||
            kt === "%" ||
            kt === "!" ||
            kt === "~" ||
            kt === "^" ||
            (kt === "|" && tokens[k + 1]?.text === "|") ||
            (kt === "&" && tokens[k + 1]?.text === "&")
          ) {
            break;
          }
          if (
            tokens[k]?.kind === "id" &&
            TOP_LEVEL_BOUNDARY_KEYWORDS.has(kt) &&
            !TYPE_MODIFIER_KEYWORDS.has(kt) &&
            tokens[k - 1]?.text !== "."
          ) {
            break;
          }
          if (
            k > i + 1 &&
            hasNewlineBetween(tokens[k - 1], tokens[k]) &&
            tokens[k - 1]?.text !== "|" &&
            tokens[k - 1]?.text !== "&" &&
            kt !== "|" &&
            kt !== "&"
          ) {
            break;
          }
        }
        if (kt === "{") bd++;
        else if (kt === "}") {
          if (bd === 0) break;
          bd--;
        } else if (kt === "(") pd++;
        else if (kt === ")") {
          if (pd === 0) break;
          pd--;
        } else if (kt === "[") kd++;
        else if (kt === "]") {
          if (kd === 0) break;
          kd--;
        } else if (kt === "<") ad++;
        else if (kt === ">" && ad > 0) ad--;
        typeIndices.add(k);
      }
    }

    // Generic `<...>` type arguments / declarations `Foo<Bar["id"]>`, `function f<T = Function>()`
    if (tokens[i]?.kind === "id" && tokens[i + 1]?.text === "<") {
      const afterAngle = skipBalancedAngleBrackets(tokens, i + 1);
      if (afterAngle > i + 1) {
        const followText = tokens[afterAngle]?.text ?? "";
        const isGenericDecl =
          prev === "function" ||
          (prev === "*" && tokens[i - 2]?.text === "function") ||
          prev === "class" ||
          prev === "interface" ||
          prev === "type";
        let validGeneric =
          followText === "(" ||
          followText === "[" ||
          followText === "," ||
          followText === ";" ||
          followText === ")" ||
          followText === ">" ||
          followText === "=" ||
          followText === "|" ||
          followText === "&" ||
          followText === "{";
        if (validGeneric) {
          let gbd = 0;
          let gpd = 0;
          let gkd = 0;
          for (let k = i + 2; k < afterAngle - 1; k++) {
            const kt = tokens[k]?.text ?? "";
            if (kt === "{") gbd++;
            else if (kt === "}") {
              if (gbd === 0) {
                validGeneric = false;
                break;
              }
              gbd--;
            } else if (kt === "(") {
              const prevGen = tokens[k - 1];
              const closeGenP = findMatchingIndex(tokens, k, "(", ")");
              const afterGenP = closeGenP !== -1 ? tokens[closeGenP + 1]?.text : undefined;
              const isFnTypeParens = afterGenP === "=>";
              const isMethodSigParens = gbd > 0 && afterGenP === ":";
              const isGroupingParens =
                prevGen?.kind !== "id" &&
                prevGen?.text !== ")" &&
                prevGen?.text !== "]" &&
                prevGen?.text !== "}";
              if (!isFnTypeParens && !isMethodSigParens && !isGroupingParens) {
                validGeneric = false;
                break;
              }
              gpd++;
            } else if (kt === ")") {
              if (gpd === 0) {
                validGeneric = false;
                break;
              }
              gpd--;
            } else if (kt === "[") gkd++;
            else if (kt === "]") {
              if (gkd === 0) {
                validGeneric = false;
                break;
              }
              gkd--;
            } else if (
              kt === ";" ||
              kt === "+" ||
              kt === "*" ||
              kt === "/" ||
              kt === "%" ||
              kt === "!" ||
              kt === "throw" ||
              kt === "yield" ||
              kt === "await" ||
              kt === "delete" ||
              (kt === "|" && tokens[k + 1]?.text === "|") ||
              (kt === "&" && tokens[k + 1]?.text === "&") ||
              (kt === "=" && (!isGenericDecl || gbd > 0 || gpd > 0 || gkd > 0))
            ) {
              validGeneric = false;
              break;
            }
          }
        }
        if (validGeneric) {
          for (let k = i + 1; k < afterAngle; k++) typeIndices.add(k);
        }
      }
    }
  }

  // Parameter, generic arrow `<T>(...)`, and return type annotations
  for (const [openP, closeP] of paramSpans) {
    // Generic arrow `<T extends Function>(x: T) => ...` immediately preceding `openP`
    if (tokens[openP - 1]?.text === ">") {
      let depth = 0;
      let openAngle = -1;
      for (let k = openP - 1; k >= 0; k--) {
        const kt = tokens[k]?.text;
        if (kt === ">") depth++;
        else if (kt === "<") {
          depth--;
          if (depth === 0) {
            openAngle = k;
            break;
          }
        }
      }
      if (openAngle !== -1) {
        let cleanGen = true;
        for (let k = openAngle + 1; k < openP - 1; k++) {
          const kt = tokens[k]?.text;
          if (
            kt === ";" ||
            (kt === "|" && tokens[k + 1]?.text === "|") ||
            (kt === "&" && tokens[k + 1]?.text === "&")
          ) {
            cleanGen = false;
            break;
          }
        }
        if (cleanGen) {
          for (let k = openAngle; k < openP; k++) typeIndices.add(k);
        }
      }
    }

    let bd = 0;
    let pd = 0;
    let kd = 0;
    let ad = 0;
    let inParamType = false;
    let inParamDefault = false;
    for (let k = openP + 1; k < closeP; k++) {
      const kt = tokens[k]?.text ?? "";
      if (bd === 0 && pd === 0 && kd === 0 && ad === 0) {
        if (kt === ",") {
          inParamType = false;
          inParamDefault = false;
          continue;
        }
        if (kt === "=") {
          inParamType = false;
          inParamDefault = true;
          continue;
        }
        if (!inParamType && !inParamDefault && kt === ":") {
          inParamType = true;
          continue;
        }
      }
      if (kt === "{") bd++;
      else if (kt === "}") bd = Math.max(0, bd - 1);
      else if (kt === "(") pd++;
      else if (kt === ")") pd = Math.max(0, pd - 1);
      else if (kt === "[") kd++;
      else if (kt === "]") kd = Math.max(0, kd - 1);
      else if (inParamType && kt === "<") ad++;
      else if (inParamType && kt === ">" && ad > 0) ad--;
      if (inParamType) typeIndices.add(k);
    }

    if (tokens[openP - 1]?.text !== "catch" && tokens[closeP + 1]?.text === ":") {
      let rbd = 0;
      let rpd = 0;
      let rkd = 0;
      let rad = 0;
      for (let k = closeP + 2; k < n; k++) {
        const kt = tokens[k]?.text ?? "";
        if (rbd === 0 && rpd === 0 && rkd === 0 && rad === 0) {
          if (
            kt === "=>" ||
            kt === ";" ||
            kt === "=" ||
            (kt === "|" && tokens[k + 1]?.text === "|") ||
            (kt === "&" && tokens[k + 1]?.text === "&")
          ) {
            break;
          }
          if (kt === "{" && k > closeP + 2) {
            const prevRet = tokens[k - 1]?.text;
            if (prevRet !== "|" && prevRet !== "&" && prevRet !== ":") break;
          }
          if (
            tokens[k]?.kind === "id" &&
            TOP_LEVEL_BOUNDARY_KEYWORDS.has(kt) &&
            !TYPE_MODIFIER_KEYWORDS.has(kt) &&
            tokens[k - 1]?.text !== "."
          ) {
            break;
          }
          if (
            k > closeP + 2 &&
            hasNewlineBetween(tokens[k - 1], tokens[k]) &&
            !isTypeContinuationToken(tokens[k - 1]?.text) &&
            !isTypeContinuationToken(kt) &&
            kt !== "{" &&
            kt !== "=>"
          ) {
            break;
          }
        }
        if (kt === "{") rbd++;
        else if (kt === "}") {
          if (rbd === 0) break;
          rbd--;
        } else if (kt === "(") rpd++;
        else if (kt === ")") {
          if (rpd === 0) break;
          rpd--;
        } else if (kt === "[") rkd++;
        else if (kt === "]") {
          if (rkd === 0) break;
          rkd--;
        } else if (kt === "<") rad++;
        else if (kt === ">" && rad > 0) rad--;
        typeIndices.add(k);
      }
    }
  }

  return typeIndices;
}

interface SourceScanInternalResult {
  readonly checkedMachines: number;
  readonly offences: readonly CorrelationOffenceRecord[];
  readonly relativeModuleSpecifiers: readonly string[];
  readonly bareModuleSpecifiers: readonly string[];
}

function scanCorrelatedMachinesInSourceInternal(
  file: string,
  source: string,
): SourceScanInternalResult {
  const lex = lexTypeScriptNonCode(source, {
    jsx: /\.[jt]sx$/i.test(file),
    htmlComments: /\.(?:cjs|js|jsx)$/i.test(file),
  });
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
      relativeModuleSpecifiers: [],
      bareModuleSpecifiers: [],
    };
  }

  const tokens = tokenizeCleanCode(lex.code, lex.stringLiterals);
  const paramSpans = collectParamListSpans(tokens, lex.code);
  const typeIndices = collectTypeTokenIndices(tokens, lex.code, paramSpans);
  const {
    directNames,
    namespaceNames,
    accountedTokenIndices,
    accountedStringIndices,
    moduleCallOffences,
    relativeModuleSpecifiers,
    bareModuleSpecifiers,
  } = collectDefineMachineAliases(tokens, typeIndices);

  // Fail-closed parity check across ALL non-comment spans (regex, jsx-text, string, template)
  const accountedSpanStarts = new Set<number>();
  for (const strIdx of accountedStringIndices) {
    const pos = tokens[strIdx]?.pos;
    if (pos !== undefined) accountedSpanStarts.add(pos);
  }
  const hasMachineImport =
    directNames.size > 1 || namespaceNames.size > 0 || accountedTokenIndices.size > 0;

  const compiledParityRegexes: Array<{
    readonly fnName: string;
    readonly callRe: RegExp;
    readonly accessRe: RegExp;
    readonly identRe: RegExp;
  }> = [];
  for (const fnName of directNames) {
    const escaped = escapeRegExp(fnName);
    compiledParityRegexes.push({
      fnName,
      callRe: new RegExp(
        `(?<![\\p{ID_Continue}$])${escaped}(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\n]*\\n)*(?:!\\s*|\\?\\.\\s*|<[^>]*>(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\n]*\\n)*)*\\((?!\\s*[a-z]{2,}\\s+(?!as\\b|in\\b|of\\b|is\\b|instanceof\\b|satisfies\\b)[a-z]{2,})`,
        "u",
      ),
      accessRe: new RegExp(
        `(?:=\\s*|\\{[^{}]*:\\s*|\\[\\s*(?:[^\\]]*,\\s*)?|\\b(?:return|yield|await|void)\\s+)${escaped}(?![\\p{ID_Continue}$])|(?<![\\p{ID_Continue}$])${escaped}(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\n]*\\n)*(?:\\[|\\.(?:\\s*(?:call|apply|bind)\\b|[\\p{ID_Start}$_])|!|\\?\\.|as\\b|satisfies\\b)`,
        "u",
      ),
      identRe: new RegExp(`(?<![\\p{ID_Continue}$])${escaped}(?![\\p{ID_Continue}$])`, "u"),
    });
  }
  const indirectInvocationRe = /(?:\)|\]\s*)\(\s*(?:\{|[A-Za-z_$]|["'`(/0-9\])}])/u;
  const compiledNamespaceRegexes: Array<{
    readonly nsName: string;
    readonly useRe: RegExp;
  }> = [];
  for (const nsName of namespaceNames) {
    const escaped = escapeRegExp(nsName);
    compiledNamespaceRegexes.push({
      nsName,
      useRe: new RegExp(
        `(?:=\\s*|\\[\\s*)${escaped}\\s*(?:\\]|;|,|$)|(?<![\\p{ID_Continue}$])${escaped}(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\n]*\\n)*(?:\\[|\\.\\s*[\\p{ID_Start}$_]|as\\b|satisfies\\b)`,
        "u",
      ),
    });
  }
  const hiddenAliasRe =
    /(?:=\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?defineMachine\b|\[\s*defineMachine\s*\]|\.\s*defineMachine\b)/u;
  const hiddenModuleImportRe =
    /(?:\bimport\b[\s\S]*?\bdefineMachine\b[\s\S]*?\bfrom\b\s*["'`][^"'`\n]+["'`][\s\S]*?(?:\(|\[\s*["'`])|(?:import|require)\s*\([\s\S]*?(?:brainfsm|["'`]brain["'`]\s*\+\s*["'`]fsm["'`]))/u;

  for (const span of lex.spans) {
    if (accountedSpanStarts.has(span.start)) continue;
    if (
      span.kind === "regex" ||
      span.kind === "jsx-text" ||
      span.kind === "string" ||
      span.kind === "template"
    ) {
      const rawSlice = source.slice(span.start, span.end);
      const decodedSlice = lex.stringLiterals.get(span.start) ?? "";
      const hasIndirectCall =
        indirectInvocationRe.test(rawSlice) ||
        (decodedSlice.length > 0 && indirectInvocationRe.test(decodedSlice));
      for (const { fnName, callRe, accessRe, identRe } of compiledParityRegexes) {
        if (callRe.test(rawSlice) || (decodedSlice.length > 0 && callRe.test(decodedSlice))) {
          return {
            checkedMachines: 0,
            offences: [
              freeze({
                file,
                machineName: "<lexer-parity>",
                reason: `fail-closed token parity mismatch: "${fnName}(" detected inside ${span.kind} span`,
              }),
            ],
            relativeModuleSpecifiers,
            bareModuleSpecifiers,
          };
        }
        if (
          hasMachineImport &&
          (span.kind === "string" || span.kind === "template" || span.kind === "regex") &&
          (accessRe.test(rawSlice) ||
            (decodedSlice.length > 0 && accessRe.test(decodedSlice)) ||
            (hasIndirectCall &&
              (identRe.test(rawSlice) || (decodedSlice.length > 0 && identRe.test(decodedSlice)))))
        ) {
          return {
            checkedMachines: 0,
            offences: [
              freeze({
                file,
                machineName: "<lexer-parity>",
                reason: `fail-closed token parity mismatch: "${fnName}" reference detected inside ${span.kind} span`,
              }),
            ],
            relativeModuleSpecifiers,
            bareModuleSpecifiers,
          };
        }
      }
      if (
        hasMachineImport &&
        (span.kind === "string" || span.kind === "template" || span.kind === "regex")
      ) {
        for (const { nsName, useRe } of compiledNamespaceRegexes) {
          if (useRe.test(rawSlice) || (decodedSlice.length > 0 && useRe.test(decodedSlice))) {
            return {
              checkedMachines: 0,
              offences: [
                freeze({
                  file,
                  machineName: "<lexer-parity>",
                  reason: `fail-closed token parity mismatch: namespace "${nsName}" access detected inside ${span.kind} span`,
                }),
              ],
              relativeModuleSpecifiers,
              bareModuleSpecifiers,
            };
          }
        }
      }
      if (
        hiddenAliasRe.test(rawSlice) ||
        (decodedSlice.length > 0 && hiddenAliasRe.test(decodedSlice)) ||
        ((span.kind === "string" || span.kind === "template" || span.kind === "regex") &&
          (hiddenModuleImportRe.test(rawSlice) ||
            (decodedSlice.length > 0 && hiddenModuleImportRe.test(decodedSlice))))
      ) {
        return {
          checkedMachines: 0,
          offences: [
            freeze({
              file,
              machineName: "<lexer-parity>",
              reason: `fail-closed token parity mismatch: defineMachine or brainfsm import detected inside ${span.kind} span`,
            }),
          ],
          relativeModuleSpecifiers,
          bareModuleSpecifiers,
        };
      }
    }
  }

  const projections = parseExportedProjections(tokens);
  const offences: CorrelationOffenceRecord[] = [];
  let checkedMachines = 0;
  const accountedMachineConfigBraces = new Set<number>();

  for (const msg of moduleCallOffences) {
    offences.push(
      freeze({
        file,
        machineName: "<module-evasion>",
        reason: msg,
      }),
    );
  }

  // Reject any string/template literal whose exact decoded text names `defineMachine` or a known alias
  for (let i = 0; i < tokens.length; i++) {
    if (accountedStringIndices.has(i)) continue;
    const tok = tokens[i];
    if (tok?.kind === "str" && directNames.has(tok.text)) {
      offences.push(
        freeze({
          file,
          machineName: "<computed-callee>",
          reason: `string or template literal "${tok.text}" naming defineMachine refused`,
        }),
      );
    }
  }

  // Reject any non-dot usage of a `brainfsm` / local namespace binding (`fsm[...]`, `Reflect.get(fsm, ...)`, `Object.values(fsm)`, `({ defineMachine: dm } = fsm)`)
  for (let i = 0; i < tokens.length; i++) {
    if (accountedTokenIndices.has(i)) continue;
    const tok = tokens[i];
    if (tok?.kind !== "id" || !namespaceNames.has(tok.text)) continue;
    const prev = tokens[i - 1]?.text;
    if (prev === "." || prev === "?.") continue;
    if (tokens[i + 1]?.text === "." && tokens[i + 2]?.kind === "id") {
      if (tokens[i + 2]?.text === "default") {
        if (!(tokens[i + 3]?.text === "." && tokens[i + 4]?.kind === "id")) {
          offences.push(
            freeze({
              file,
              machineName: "<namespace-evasion>",
              reason: `unsupported .default access on module namespace "${tok.text}"`,
            }),
          );
        }
      }
      continue;
    }
    offences.push(
      freeze({
        file,
        machineName: "<namespace-evasion>",
        reason: `unsupported dynamic or computed use of module namespace "${tok.text}" (use direct ${tok.text}.defineMachine(...) or const destructuring)`,
      }),
    );
  }

  for (let i = 0; i < tokens.length; i++) {
    if (accountedTokenIndices.has(i)) continue;
    const tok = tokens[i];
    if (tok?.kind !== "id") continue;
    if (!directNames.has(tok.text)) continue;

    const prev = tokens[i - 1]?.text;

    // Unrelated method call that happens to share a local alias name (`otherObj.dm()`)
    if ((prev === "." || prev === "?.") && tok.text !== "defineMachine") {
      continue;
    }
    // Optional chaining `ns?.defineMachine(...)` is refused fail-closed below
    if (prev === "?.") {
      offences.push(
        freeze({
          file,
          machineName: "<unaccounted-reference>",
          reason: `optional-chained "${tok.text}" call refused`,
        }),
      );
      accountedTokenIndices.add(i);
      continue;
    }

    const openParenIdx = skipBalancedAngleBrackets(tokens, i + 1);
    if (tokens[openParenIdx]?.text !== "(") {
      offences.push(
        freeze({
          file,
          machineName: "<unaccounted-reference>",
          reason: `fail-closed unaccounted "${tok.text}" reference (indirect call, destructuring evasion, re-export, or dynamic alias refused)`,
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
    accountedMachineConfigBraces.add(configOpenBrace);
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
    let configStructuralError: string | null = null;
    let correlateCount = 0;
    let correlateEntry: CodeToken[] | null = null;

    for (const entry of topEntries) {
      const first = entry[0];
      if (!first) continue;
      if (first.text === "...") {
        configStructuralError ??= "config spread refused in defineMachine";
        continue;
      }
      if (first.text === "[") {
        configStructuralError ??= "computed property key refused in defineMachine config";
        continue;
      }
      const isPlainPair = (first.kind === "id" || first.kind === "str") && entry[1]?.text === ":";
      const isPlainShorthand = first.kind === "id" && entry.length === 1;
      if (!isPlainPair && !isPlainShorthand) {
        configStructuralError ??=
          "getter, setter, or method property refused in defineMachine config";
        continue;
      }
      if (isPlainPair && first.text === "name") {
        if (entry[2]?.kind === "str" && entry[2].text.length > 0) {
          machineName = entry[2].text;
        }
      }
      if (first.text === "correlate") {
        correlateCount++;
        correlateEntry = entry;
      }
    }

    if (configStructuralError) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: configStructuralError,
        }),
      );
      continue;
    }

    if (correlateCount > 1) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: "duplicate correlate property refused in defineMachine config",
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

    if (isProjectionNameShadowed(tokens, paramSpans, refName, exportedProj.declIdx)) {
      offences.push(
        freeze({
          file,
          machineName,
          reason: `correlate "${refName}" is shadowed or reassigned in the same file`,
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

  // Reject any unaccounted machine-shaped object literal `{ name, events, initial, transitions }` passed to an untracked callee or stored in a variable
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "{" || accountedMachineConfigBraces.has(i)) continue;
    const prev = tokens[i - 1]?.text;
    if (
      prev !== "(" &&
      prev !== "=" &&
      prev !== "," &&
      prev !== "[" &&
      prev !== "return" &&
      prev !== "?" &&
      prev !== "||" &&
      prev !== "&&" &&
      prev !== "??" &&
      prev !== ":"
    ) {
      continue;
    }
    if (prev === "=") {
      let m = i - 2;
      let isTypeAlias = false;
      while (
        m >= 0 &&
        tokens[m]?.text !== ";" &&
        tokens[m]?.text !== "}" &&
        tokens[m]?.text !== "{"
      ) {
        if (tokens[m]?.text === "type") {
          isTypeAlias = true;
          break;
        }
        m--;
      }
      if (isTypeAlias) continue;
    }
    const closeBrace = findMatchingIndex(tokens, i, "{", "}");
    if (closeBrace === -1) continue;
    if (prev === ":") {
      if (tokens[closeBrace + 1]?.text === "=") continue;
      let insideParam = false;
      for (const [openP, closeP] of paramSpans) {
        if (i > openP && i < closeP) {
          insideParam = true;
          break;
        }
      }
      if (insideParam) continue;
    }

    let hasTopLevelSemicolon = false;
    const objEntries: CodeToken[][] = [];
    let entryCur: CodeToken[] = [];
    let bd = 0;
    let pd = 0;
    let kd = 0;
    for (let k = i + 1; k < closeBrace; k++) {
      const t = tokens[k];
      if (!t) continue;
      if (t.text === "{") bd++;
      else if (t.text === "}") bd--;
      else if (t.text === "(") pd++;
      else if (t.text === ")") pd--;
      else if (t.text === "[") kd++;
      else if (t.text === "]") kd--;

      if (bd === 0 && pd === 0 && kd === 0) {
        if (t.text === ";") {
          hasTopLevelSemicolon = true;
          break;
        }
        if (t.text === ",") {
          if (entryCur.length > 0) objEntries.push(entryCur);
          entryCur = [];
          continue;
        }
      }
      entryCur.push(t);
    }
    if (hasTopLevelSemicolon) continue;
    if (entryCur.length > 0) objEntries.push(entryCur);

    let hasName = false;
    let hasEvents = false;
    let hasInitial = false;
    let hasTransitions = false;
    for (const entry of objEntries) {
      const keyTok = entry[0];
      if ((keyTok?.kind === "id" || keyTok?.kind === "str") && entry[1]?.text === ":") {
        if (keyTok.text === "name") hasName = true;
        else if (keyTok.text === "events") hasEvents = true;
        else if (keyTok.text === "initial") hasInitial = true;
        else if (keyTok.text === "transitions") hasTransitions = true;
      }
    }
    if (hasName && hasEvents && hasInitial && hasTransitions) {
      offences.push(
        freeze({
          file,
          machineName: "<unaccounted-machine-config>",
          reason:
            "machine-shaped config object literal outside direct defineMachine(...) call refused",
        }),
      );
    }
  }

  // Reject non-numeric runtime computed property indexing `expr[...]` / `expr?.[...]` and computed destructuring `{ [k]: ... }`
  const findMatchingOpenBackward = (closeIdx: number, openCh: string, closeCh: string): number => {
    let depth = 0;
    for (let k = closeIdx; k >= 0; k--) {
      const t = tokens[k]?.text;
      if (t === closeCh) depth++;
      else if (t === openCh) {
        depth--;
        if (depth === 0) return k;
      }
    }
    return -1;
  };

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.text !== "[" || typeIndices.has(i)) continue;

    // Empty `[]` is always a TypeScript array type `T[]`
    if (tokens[i + 1]?.text === "]") continue;

    // Single numeric literal index `arr[0]` or `Symbol.<ident>` index
    const isNumericIndex = tokens[i + 1]?.kind === "num" && tokens[i + 2]?.text === "]";
    const isSymbolIndex =
      tokens[i + 1]?.text === "Symbol" &&
      tokens[i + 2]?.text === "." &&
      tokens[i + 3]?.kind === "id" &&
      tokens[i + 4]?.text === "]";

    const prevTok = tokens[i - 1];
    if (prevTok?.text === "?.") {
      if (!isNumericIndex && !isSymbolIndex) {
        offences.push(
          freeze({
            file,
            machineName: "<computed-callee>",
            reason:
              "dynamic optional-chained computed property access refused by correlation scanner",
          }),
        );
      }
      continue;
    }

    let isIndexingExpr = false;
    if (prevTok?.kind === "str" || prevTok?.kind === "num" || prevTok?.text === "]") {
      isIndexingExpr = true;
    } else if (prevTok?.text === "!") {
      const beforeBang = tokens[i - 2];
      if (
        beforeBang?.kind === "str" ||
        beforeBang?.kind === "num" ||
        beforeBang?.text === ")" ||
        beforeBang?.text === "]" ||
        beforeBang?.text === "}" ||
        (beforeBang?.kind === "id" && !EXPRESSION_PREFIX_KEYWORDS.has(beforeBang.text))
      ) {
        isIndexingExpr = true;
      }
    } else if (prevTok?.kind === "id" && !EXPRESSION_PREFIX_KEYWORDS.has(prevTok.text)) {
      isIndexingExpr = true;
    } else if (prevTok?.text === ")") {
      const openP = findMatchingOpenBackward(i - 1, "(", ")");
      const beforeOpenP = openP > 0 ? tokens[openP - 1]?.text : undefined;
      if (
        beforeOpenP !== "if" &&
        beforeOpenP !== "for" &&
        beforeOpenP !== "while" &&
        beforeOpenP !== "with" &&
        beforeOpenP !== "catch"
      ) {
        isIndexingExpr = true;
      }
    } else if (prevTok?.text === "}") {
      const openB = findMatchingOpenBackward(i - 1, "{", "}");
      const beforeOpenB = openB > 0 ? tokens[openB - 1]?.text : undefined;
      if (
        beforeOpenB === "(" ||
        beforeOpenB === "=" ||
        beforeOpenB === "," ||
        beforeOpenB === "[" ||
        beforeOpenB === "return" ||
        beforeOpenB === "throw" ||
        beforeOpenB === "yield" ||
        beforeOpenB === "await" ||
        beforeOpenB === "void" ||
        beforeOpenB === "typeof" ||
        beforeOpenB === "?" ||
        beforeOpenB === ":" ||
        beforeOpenB === "|" ||
        beforeOpenB === "&" ||
        beforeOpenB === "+" ||
        beforeOpenB === "-" ||
        beforeOpenB === "!" ||
        beforeOpenB === "~" ||
        beforeOpenB === "=>"
      ) {
        isIndexingExpr = true;
      }
    }

    if (isIndexingExpr && !isNumericIndex && !isSymbolIndex) {
      offences.push(
        freeze({
          file,
          machineName: "<computed-callee>",
          reason:
            "dynamic computed property access refused by correlation scanner (use static dot access)",
        }),
      );
      continue;
    }

    // Computed destructuring `{ [k]: x } = ...` or parameter `function f({ [k]: x })`
    if (prevTok?.text === "{" || prevTok?.text === ",") {
      let bd = 0;
      let enclosingBrace = -1;
      for (let k = i - 1; k >= 0; k--) {
        const t = tokens[k]?.text;
        if (t === "}") bd++;
        else if (t === "{") {
          if (bd === 0) {
            enclosingBrace = k;
            break;
          }
          bd--;
        }
      }
      if (enclosingBrace !== -1) {
        const closeEnclosing = findMatchingIndex(tokens, enclosingBrace, "{", "}");
        const isDestructAssign =
          closeEnclosing !== -1 &&
          (tokens[closeEnclosing + 1]?.text === "=" || tokens[closeEnclosing + 1]?.text === ":");
        let inParamDestruct = false;
        for (const [openP, closeP] of paramSpans) {
          if (enclosingBrace > openP && enclosingBrace < closeP) {
            inParamDestruct = true;
            break;
          }
        }
        if (isDestructAssign || inParamDestruct) {
          offences.push(
            freeze({
              file,
              machineName: "<computed-callee>",
              reason: "computed destructuring key refused by correlation scanner",
            }),
          );
        }
      }
    }
  }

  return {
    checkedMachines,
    offences: freeze(offences),
    relativeModuleSpecifiers,
    bareModuleSpecifiers,
  };
}

export function scanCorrelatedMachinesInSource(
  file: string,
  source: string,
): { readonly checkedMachines: number; readonly offences: readonly CorrelationOffenceRecord[] } {
  const { checkedMachines, offences } = scanCorrelatedMachinesInSourceInternal(file, source);
  return { checkedMachines, offences };
}

function isExcludedDirPath(
  relPosix: string,
  dirName: string,
  extraExclude: readonly string[],
): boolean {
  if (
    dirName === "node_modules" ||
    dirName === ".git" ||
    dirName === "__tests__" ||
    relPosix === "dist" ||
    relPosix.startsWith("dist/")
  ) {
    return true;
  }
  const segments = relPosix.split("/");
  for (const pattern of extraExclude) {
    if (relPosix === pattern || relPosix.startsWith(`${pattern}/`) || segments.includes(pattern)) {
      return true;
    }
  }
  return false;
}

function isExcludedFilePath(
  relPosix: string,
  fileName: string,
  extraExclude: readonly string[],
): boolean {
  if (fileName.endsWith(".d.ts") || fileName.endsWith(".d.mts") || fileName.endsWith(".d.cts")) {
    return true;
  }
  if (/\.test\.[cm]?[jt]sx?$/i.test(fileName) || /\.spec\.[cm]?[jt]sx?$/i.test(fileName)) {
    return true;
  }
  return isExcludedDirPath(relPosix, fileName, extraExclude);
}

const RESOLVE_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.mts",
  "/index.cts",
  "/index.js",
  "/index.mjs",
  "/index.cjs",
] as const;

export async function scanCorrelatedMachines(
  options: CorrelatedMachinesOptions,
): Promise<CorrelatedMachinesScanReport> {
  const { readdir, readFile, realpath, stat } = await import("node:fs/promises");
  const { dirname, join, relative, resolve, sep } = await import("node:path");

  const rootDir = options?.rootDir;
  if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
    throw new InvalidMachineDefinitionError(
      "<correlate-scanner>",
      "rootDir must be a non-empty path string",
    );
  }
  const extraExclude = options.exclude ?? [];
  for (const pattern of extraExclude) {
    if (typeof pattern !== "string" || pattern.trim().length === 0) {
      throw new InvalidMachineDefinitionError(
        "<correlate-scanner>",
        "exclude patterns must be non-empty strings",
      );
    }
  }

  const rootReal = await realpath(rootDir);
  const candidateFiles: string[] = [];
  const symlinkOffences: CorrelationOffenceRecord[] = [];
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
        if (
          isExcludedDirPath(relPosix, entry.name, extraExclude) ||
          isExcludedFilePath(relPosix, entry.name, extraExclude)
        ) {
          continue;
        }
        try {
          const targetReal = await realpath(fullPath);
          const targetStat = await stat(targetReal);
          isDir = targetStat.isDirectory();
          isFile = targetStat.isFile();
          if (isFile && !/\.[cm]?[jt]sx?$/i.test(entry.name)) {
            continue;
          }
          if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
            symlinkOffences.push(
              freeze({
                file: relPosix,
                machineName: "<symlink>",
                reason: "fail-closed: symbolic link target escapes rootDir boundary",
              }),
            );
            continue;
          }
        } catch {
          // Ignore broken symlinks for obvious non-source static assets that have a file extension
          if (/\.[^./\\]+$/.test(entry.name) && !/\.[cm]?[jt]sx?$/i.test(entry.name)) {
            continue;
          }
          symlinkOffences.push(
            freeze({
              file: relPosix,
              machineName: "<symlink>",
              reason: "fail-closed: broken or unreadable symbolic link inside scanned tree",
            }),
          );
          continue;
        }
      }

      if (isDir) {
        if (isExcludedDirPath(relPosix, entry.name, extraExclude)) {
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (!isFile) continue;
      if (!/\.[cm]?[jt]sx?$/i.test(entry.name)) continue;
      if (isExcludedFilePath(relPosix, entry.name, extraExclude)) continue;
      candidateFiles.push(fullPath);
    }
  }

  await walk(rootDir);

  let checkedMachines = 0;
  const allOffences: CorrelationOffenceRecord[] = [...symlinkOffences];
  const scannedRealPaths = new Set<string>();
  const externalSpecQueue: Array<{ readonly fromFile: string; readonly spec: string }> = [];
  const barePackageQueue = new Set<string>();

  const isOwnBrainfsmLibraryFile = async (realFile: string): Promise<boolean> => {
    let dir = dirname(realFile);
    for (let depth = 0; depth < 4; depth++) {
      try {
        const pkgRaw = await readFile(join(dir, "package.json"), "utf8");
        const pkg = JSON.parse(pkgRaw) as { readonly name?: unknown };
        if (pkg.name === "brainfsm") {
          let hasOwnScanner = false;
          try {
            const stDist = await stat(join(dir, "dist", "testing", "correlate-scanner.mjs"));
            hasOwnScanner = stDist.isFile();
          } catch {
            try {
              const stSrc = await stat(join(dir, "src", "testing", "correlate-scanner.ts"));
              hasOwnScanner = stSrc.isFile();
            } catch {
              hasOwnScanner = false;
            }
          }
          if (!hasOwnScanner) return false;
          const relToPkg = relative(dir, realFile).split(sep).join("/");
          return relToPkg.startsWith("src/") || relToPkg.startsWith("dist/");
        }
        return false;
      } catch {
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return false;
  };

  const collectMapLeafStrings = (val: unknown, out: Set<string>): void => {
    if (typeof val === "string") {
      out.add(val);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) collectMapLeafStrings(item, out);
      return;
    }
    if (val !== null && typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) {
        collectMapLeafStrings(v, out);
      }
    }
  };

  for (const filePath of candidateFiles) {
    scannedRealPaths.add(await realpath(filePath));
  }

  for (const filePath of candidateFiles) {
    const relPosix = relative(rootDir, filePath).split(sep).join("/");
    const content = await readFile(filePath, "utf8");
    const {
      checkedMachines: count,
      offences,
      relativeModuleSpecifiers,
      bareModuleSpecifiers,
    } = scanCorrelatedMachinesInSourceInternal(relPosix, content);
    checkedMachines += count;
    for (const offence of offences) {
      allOffences.push(offence);
    }
    for (const spec of relativeModuleSpecifiers) {
      externalSpecQueue.push({ fromFile: filePath, spec });
    }
    for (const bareSpec of bareModuleSpecifiers) {
      barePackageQueue.add(bareSpec);
    }
  }

  // Resolve Node `#...` package.json subpath imports first
  for (const bareSpec of Array.from(barePackageQueue)) {
    if (!bareSpec.startsWith("#")) continue;
    barePackageQueue.delete(bareSpec);
    let searchDir = rootReal;
    for (let up = 0; up < 8; up++) {
      try {
        const pkgJsonRaw = await readFile(join(searchDir, "package.json"), "utf8");
        const pkgJson = JSON.parse(pkgJsonRaw) as {
          readonly imports?: Record<string, unknown>;
        };
        if (pkgJson.imports && typeof pkgJson.imports === "object") {
          const targets = new Set<string>();
          if (bareSpec in pkgJson.imports) {
            collectMapLeafStrings(pkgJson.imports[bareSpec], targets);
          } else {
            for (const [pat, targetVal] of Object.entries(pkgJson.imports)) {
              const starIdx = pat.indexOf("*");
              if (starIdx !== -1) {
                const prefix = pat.slice(0, starIdx);
                const suffix = pat.slice(starIdx + 1);
                if (bareSpec.startsWith(prefix) && bareSpec.endsWith(suffix)) {
                  const mid = bareSpec.slice(prefix.length, bareSpec.length - suffix.length);
                  const rawLeaves = new Set<string>();
                  collectMapLeafStrings(targetVal, rawLeaves);
                  for (const leaf of rawLeaves) {
                    targets.add(leaf.replaceAll("*", mid));
                  }
                }
              }
            }
          }
          for (const target of targets) {
            if (target.startsWith(".") || target.startsWith("/")) {
              externalSpecQueue.push({
                fromFile: join(searchDir, "__imports__.js"),
                spec: target,
              });
            } else if (!target.startsWith("node:")) {
              barePackageQueue.add(target);
            }
          }
        }
        break;
      } catch {
        const parent = dirname(searchDir);
        if (parent === searchDir) break;
        searchDir = parent;
      }
    }
  }

  // Inspect bare package imports in node_modules for wrapper shims re-exporting brainfsm
  for (const bareSpec of barePackageQueue) {
    const parts = bareSpec.split("/");
    const pkgName = bareSpec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
    const subpath = bareSpec.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
    if (!pkgName) continue;
    let searchDir = rootReal;
    for (let up = 0; up < 8; up++) {
      const nmPkgDir = join(searchDir, "node_modules", pkgName);
      try {
        const st = await stat(nmPkgDir);
        if (st.isDirectory()) {
          const realNmPkg = await realpath(nmPkgDir);
          if (
            (await isOwnBrainfsmLibraryFile(join(realNmPkg, "dist", "index.mjs"))) ||
            (await isOwnBrainfsmLibraryFile(join(realNmPkg, "src", "index.ts")))
          ) {
            break;
          }
          const entrySpecs = new Set<string>();
          if (subpath) {
            entrySpecs.add(`./${subpath}`);
          }
          try {
            const pkgJsonRaw = await readFile(join(realNmPkg, "package.json"), "utf8");
            const pkgJson = JSON.parse(pkgJsonRaw) as {
              readonly main?: unknown;
              readonly module?: unknown;
              readonly exports?: unknown;
            };
            if (pkgJson.exports !== undefined) {
              if (
                subpath &&
                typeof pkgJson.exports === "object" &&
                pkgJson.exports !== null &&
                `./${subpath}` in (pkgJson.exports as Record<string, unknown>)
              ) {
                collectMapLeafStrings(
                  (pkgJson.exports as Record<string, unknown>)[`./${subpath}`],
                  entrySpecs,
                );
              } else if (!subpath) {
                if (
                  typeof pkgJson.exports === "object" &&
                  pkgJson.exports !== null &&
                  "." in (pkgJson.exports as Record<string, unknown>)
                ) {
                  collectMapLeafStrings(
                    (pkgJson.exports as Record<string, unknown>)["."],
                    entrySpecs,
                  );
                } else {
                  collectMapLeafStrings(pkgJson.exports, entrySpecs);
                }
              }
            }
            if (!subpath) {
              if (typeof pkgJson.module === "string") entrySpecs.add(pkgJson.module);
              if (typeof pkgJson.main === "string") entrySpecs.add(pkgJson.main);
            }
          } catch {
            // Ad-hoc node_modules/<pkg> folder without package.json
          }
          if (entrySpecs.size === 0) {
            entrySpecs.add("./index");
          }

          const pkgProbeQueue: Array<{ readonly fromFile: string; readonly spec: string }> = [];
          for (const entryRel of entrySpecs) {
            if (entryRel.startsWith(".") || !entryRel.includes(":")) {
              pkgProbeQueue.push({
                fromFile: join(realNmPkg, "__probe__.js"),
                spec: entryRel.startsWith(".") ? entryRel : `./${entryRel}`,
              });
            }
          }
          const visitedNmFiles = new Set<string>();
          while (pkgProbeQueue.length > 0 && visitedNmFiles.size < 16) {
            const probeItem = pkgProbeQueue.shift();
            if (!probeItem) break;
            const probeStem = resolve(dirname(probeItem.fromFile), probeItem.spec);
            for (const ext of RESOLVE_EXTENSIONS) {
              const cand = `${probeStem}${ext}`;
              if (!/\.[cm]?[jt]sx?$/i.test(cand) || /\.d\.[cm]?ts$/i.test(cand)) continue;
              try {
                const cst = await stat(cand);
                if (!cst.isFile()) continue;
                const realCand = await realpath(cand);
                if (visitedNmFiles.has(realCand) || (await isOwnBrainfsmLibraryFile(realCand))) {
                  break;
                }
                visitedNmFiles.add(realCand);
                const candSrc = await readFile(cand, "utf8");
                if (/\b(?:brainfsm|defineMachine)\b/.test(candSrc)) {
                  const relLabel = relative(rootDir, cand).split(sep).join("/");
                  const extScan = scanCorrelatedMachinesInSourceInternal(relLabel, candSrc);
                  for (const offence of extScan.offences) {
                    allOffences.push(offence);
                  }
                }
                for (const m of candSrc.matchAll(
                  /(?:from|import|require)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g,
                )) {
                  if (m[1]) {
                    pkgProbeQueue.push({ fromFile: cand, spec: m[1] });
                  }
                }
                break;
              } catch {
                // Continue extension search
              }
            }
          }
          break;
        }
      } catch {
        // Walk up
      }
      const parent = dirname(searchDir);
      if (parent === searchDir) break;
      searchDir = parent;
    }
  }

  // Also scan any reachable relative-imported JS/TS files outside candidateFiles (excluding brainfsm's own src/dist)
  while (externalSpecQueue.length > 0) {
    const item = externalSpecQueue.shift();
    if (!item) break;
    const baseResolved = resolve(dirname(item.fromFile), item.spec);
    const stemVariants = [baseResolved];
    if (/\.[cm]?js$/i.test(baseResolved)) {
      stemVariants.push(baseResolved.replace(/\.([cm])?js$/i, ".$1ts"));
      if (baseResolved.endsWith(".js")) {
        stemVariants.push(baseResolved.replace(/\.js$/i, ".tsx"));
      }
    }
    for (const stem of stemVariants) {
      let matched = false;
      for (const ext of RESOLVE_EXTENSIONS) {
        const candidate = `${stem}${ext}`;
        if (!/\.[cm]?[jt]sx?$/i.test(candidate) || /\.d\.[cm]?ts$/i.test(candidate)) continue;
        try {
          const st = await stat(candidate);
          if (!st.isFile()) continue;
          const realCandidate = await realpath(candidate);
          matched = true;
          if (
            !scannedRealPaths.has(realCandidate) &&
            !(await isOwnBrainfsmLibraryFile(realCandidate))
          ) {
            scannedRealPaths.add(realCandidate);
            const relLabel = relative(rootDir, candidate).split(sep).join("/");
            const extContent = await readFile(candidate, "utf8");
            const extScan = scanCorrelatedMachinesInSourceInternal(relLabel, extContent);
            for (const offence of extScan.offences) {
              allOffences.push(offence);
            }
            for (const nextSpec of extScan.relativeModuleSpecifiers) {
              externalSpecQueue.push({ fromFile: candidate, spec: nextSpec });
            }
          }
          break;
        } catch {
          // Candidate extension does not exist
        }
      }
      if (matched) break;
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
