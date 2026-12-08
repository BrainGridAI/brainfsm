import {
  BUILTIN_PROTOTYPE_OWNERS,
  GLOBAL_CONTAINER_ROOTS,
  isSelfModuleSpecifier,
  MAX_CORRELATION_KEYS,
  PROTECTED_SET,
  RUNNER_RESERVED_KEY_SET,
} from "./scanner-rules.js";
import {
  type CodeToken,
  closesBalancedAngleBrackets,
  closesGenericTypeParameters,
  findMatchingIndex,
  isArrowStatementEndToken,
  skipBalancedAngleBrackets,
  tokenStringValue,
} from "./scanner-tokens.js";

const OBJECT_PROTO_KEY_SET: ReadonlySet<string> = new Set(
  Object.getOwnPropertyNames(Object.prototype),
);

const TYPE_ASSERTION_CONTINUATION_PREV: ReadonlySet<string> = new Set([
  "as",
  "satisfies",
  "|",
  "&",
  "extends",
  "?",
  ":",
  "=>",
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "unique",
  "new",
  ".",
]);

interface ParsedParamSpec {
  readonly ok: boolean;
  readonly rootParam: string | null;
  readonly destructuredVars: ReadonlySet<string>;
  readonly reason?: string | undefined;
}

export interface ExportedProjectionInfo {
  readonly declIdx: number;
  readonly bodySpan: readonly [number, number] | null;
  readonly valid: boolean;
  readonly reason?: string | undefined;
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
    if (first.text === "this") {
      return {
        ok: false,
        rootParam: null,
        destructuredVars: new Set(),
        reason:
          'TypeScript "this" parameter is erased at runtime and cannot be used in correlation projections',
      };
    }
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

const FORBIDDEN_TYPE_EXPR_KEYWORDS: ReadonlySet<string> = new Set([
  "in",
  "instanceof",
  "new",
  "delete",
  "void",
  "typeof",
  "await",
  "yield",
  "return",
  "throw",
  "function",
  "class",
  "this",
  "super",
  "import",
  "debugger",
  "do",
  "while",
  "for",
  "if",
  "else",
  "switch",
  "case",
  "try",
  "catch",
  "finally",
  "with",
]);

function findMatchingTypeAngleClose(
  tokens: readonly CodeToken[],
  openAngleIdx: number,
  endIdxInclusive: number,
): number {
  if (tokens[openAngleIdx]?.text !== "<") return -1;
  // Reject `<<` bitshift immediately
  if (tokens[openAngleIdx + 1]?.text === "<") return -1;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = openAngleIdx; i <= endIdxInclusive; i++) {
    const t = tokens[i]?.text;
    if (t === "(") parenDepth++;
    else if (t === ")") {
      if (parenDepth === 0) return -1;
      parenDepth--;
    } else if (t === "[") bracketDepth++;
    else if (t === "]") {
      if (bracketDepth === 0) return -1;
      bracketDepth--;
    } else if (t === "{") braceDepth++;
    else if (t === "}") {
      if (braceDepth === 0) return -1;
      braceDepth--;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (t === "<") angleDepth++;
      else if (t === ">") {
        angleDepth--;
        if (angleDepth === 0) return i;
      }
    }
  }
  return -1;
}

function validateCommaSeparatedTypeArgs(
  tokens: readonly CodeToken[],
  startIdx: number,
  endIdxInclusive: number,
  allowTrailingComma: boolean,
  depth: number,
): boolean {
  if (startIdx > endIdxInclusive) return false;
  let segStart = startIdx;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = startIdx; i <= endIdxInclusive; i++) {
    const t = tokens[i]?.text;
    if (t === "(") parenDepth++;
    else if (t === ")") parenDepth--;
    else if (t === "[") bracketDepth++;
    else if (t === "]") bracketDepth--;
    else if (t === "{") braceDepth++;
    else if (t === "}") braceDepth--;
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (t === "<") angleDepth++;
      else if (t === ">") angleDepth--;
      else if (t === "," && angleDepth === 0) {
        if (i === segStart) return false;
        if (!isStrictTypeAnnotationSpan(tokens, segStart, i - 1, depth + 1)) return false;
        segStart = i + 1;
      }
    }
  }
  if (segStart > endIdxInclusive) {
    return allowTrailingComma;
  }
  return isStrictTypeAnnotationSpan(tokens, segStart, endIdxInclusive, depth + 1);
}

function validateObjectTypeLiteralMembers(
  tokens: readonly CodeToken[],
  startIdx: number,
  endIdxInclusive: number,
  depth: number,
): boolean {
  let i = startIdx;
  while (i <= endIdxInclusive) {
    if (tokens[i]?.kind === "id" && tokens[i]?.text === "readonly") {
      i++;
    }
    const keyTok = tokens[i];
    if (!keyTok) return false;
    if (keyTok.text === "[") {
      // Index signature `[k: string]: ValueType`
      const closeIdx = findMatchingIndex(tokens, i, "[", "]");
      if (closeIdx !== i + 4) return false;
      if (tokens[i + 1]?.kind !== "id" || tokens[i + 2]?.text !== ":") return false;
      if (!isStrictTypeAnnotationSpan(tokens, i + 3, i + 3, depth + 1)) return false;
      i = closeIdx + 1;
    } else if (keyTok.kind === "id" || keyTok.kind === "str" || keyTok.kind === "num") {
      i++;
      if (tokens[i]?.text === "?") i++;
    } else {
      return false;
    }
    if (tokens[i]?.text !== ":") return false;
    i++;
    const typeStart = i;
    let angleDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    while (i <= endIdxInclusive) {
      const t = tokens[i]?.text;
      if (t === "(") parenDepth++;
      else if (t === ")") parenDepth--;
      else if (t === "[") bracketDepth++;
      else if (t === "]") bracketDepth--;
      else if (t === "{") braceDepth++;
      else if (t === "}") braceDepth--;
      else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (t === "<") angleDepth++;
        else if (t === ">") angleDepth--;
        else if ((t === ";" || t === ",") && angleDepth === 0) break;
      }
      i++;
    }
    if (i === typeStart) return false;
    if (!isStrictTypeAnnotationSpan(tokens, typeStart, i - 1, depth + 1)) return false;
    if (i <= endIdxInclusive && (tokens[i]?.text === ";" || tokens[i]?.text === ",")) {
      i++;
    }
  }
  return true;
}

function validateFunctionTypeParams(
  tokens: readonly CodeToken[],
  startIdx: number,
  endIdxInclusive: number,
  depth: number,
): boolean {
  if (startIdx > endIdxInclusive) return true;
  let i = startIdx;
  while (i <= endIdxInclusive) {
    if (tokens[i]?.text === "." && tokens[i + 1]?.text === "." && tokens[i + 2]?.text === ".") {
      i += 3;
    }
    const paramTok = tokens[i];
    if (paramTok?.kind !== "id" || FORBIDDEN_TYPE_EXPR_KEYWORDS.has(paramTok.text)) {
      return false;
    }
    i++;
    if (tokens[i]?.text === "?") i++;
    if (tokens[i]?.text !== ":") return false;
    i++;
    const typeStart = i;
    let angleDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    while (i <= endIdxInclusive) {
      const t = tokens[i]?.text;
      if (t === "(") parenDepth++;
      else if (t === ")") parenDepth--;
      else if (t === "[") bracketDepth++;
      else if (t === "]") bracketDepth--;
      else if (t === "{") braceDepth++;
      else if (t === "}") braceDepth--;
      else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (t === "<") angleDepth++;
        else if (t === ">") angleDepth--;
        else if (t === "," && angleDepth === 0) break;
      }
      i++;
    }
    if (i === typeStart) return false;
    if (!isStrictTypeAnnotationSpan(tokens, typeStart, i - 1, depth + 1)) return false;
    if (i <= endIdxInclusive && tokens[i]?.text === ",") {
      i++;
    }
  }
  return true;
}

function isStrictTypeAnnotationSpan(
  tokens: readonly CodeToken[],
  startIdx: number,
  endIdxInclusive: number,
  depth = 0,
): boolean {
  if (depth > 8 || startIdx > endIdxInclusive || endIdxInclusive >= tokens.length) {
    return false;
  }
  let i = startIdx;
  // Allow optional single leading `|` or `&` at the start of a union/intersection type
  const firstText = tokens[i]?.text;
  if (
    (firstText === "|" || firstText === "&") &&
    i < endIdxInclusive &&
    tokens[i + 1]?.text !== firstText &&
    tokens[i + 1]?.text !== "="
  ) {
    i++;
  }

  let expectOperand = true;
  while (i <= endIdxInclusive) {
    const tok = tokens[i];
    if (!tok) return false;
    const t = tok.text;

    if (expectOperand) {
      if (tok.kind === "id" && t === "readonly") {
        i++;
        if (i > endIdxInclusive) return false;
        continue;
      }
      if (tok.kind === "str" || tok.kind === "num") {
        expectOperand = false;
        i++;
        continue;
      }
      if (t === "-" && tokens[i + 1]?.kind === "num" && i + 1 <= endIdxInclusive) {
        expectOperand = false;
        i += 2;
        continue;
      }
      if (t === "(") {
        const closeParen = findMatchingIndex(tokens, i, "(", ")");
        if (closeParen === -1 || closeParen > endIdxInclusive) return false;
        if (closeParen + 1 < endIdxInclusive && tokens[closeParen + 1]?.text === "=>") {
          if (!validateFunctionTypeParams(tokens, i + 1, closeParen - 1, depth)) {
            return false;
          }
          if (!isStrictTypeAnnotationSpan(tokens, closeParen + 2, endIdxInclusive, depth + 1)) {
            return false;
          }
          return true;
        }
        if (!isStrictTypeAnnotationSpan(tokens, i + 1, closeParen - 1, depth + 1)) return false;
        expectOperand = false;
        i = closeParen + 1;
        continue;
      }
      if (t === "[") {
        const closeBracket = findMatchingIndex(tokens, i, "[", "]");
        if (closeBracket === -1 || closeBracket > endIdxInclusive) return false;
        if (
          closeBracket > i + 1 &&
          !validateCommaSeparatedTypeArgs(tokens, i + 1, closeBracket - 1, true, depth)
        ) {
          return false;
        }
        expectOperand = false;
        i = closeBracket + 1;
        continue;
      }
      if (t === "{") {
        const closeBrace = findMatchingIndex(tokens, i, "{", "}");
        if (closeBrace === -1 || closeBrace > endIdxInclusive) return false;
        if (
          closeBrace > i + 1 &&
          !validateObjectTypeLiteralMembers(tokens, i + 1, closeBrace - 1, depth)
        ) {
          return false;
        }
        expectOperand = false;
        i = closeBrace + 1;
        continue;
      }
      if (tok.kind === "id" && t === "const") {
        if (tokens[i - 1]?.text !== "as") return false;
        expectOperand = false;
        i++;
        continue;
      }
      if (tok.kind === "id" && !FORBIDDEN_TYPE_EXPR_KEYWORDS.has(t)) {
        while (i + 1 <= endIdxInclusive && tokens[i + 1]?.text === ".") {
          const member = tokens[i + 2];
          if (
            i + 2 > endIdxInclusive ||
            member?.kind !== "id" ||
            FORBIDDEN_TYPE_EXPR_KEYWORDS.has(member.text)
          ) {
            return false;
          }
          i += 2;
        }
        if (i + 1 <= endIdxInclusive && tokens[i + 1]?.text === "<") {
          const closeAngle = findMatchingTypeAngleClose(tokens, i + 1, endIdxInclusive);
          if (closeAngle === -1 || closeAngle <= i + 2) return false;
          if (!validateCommaSeparatedTypeArgs(tokens, i + 2, closeAngle - 1, true, depth)) {
            return false;
          }
          i = closeAngle;
        }
        expectOperand = false;
        i++;
        continue;
      }
      return false;
    }

    // `expectOperand === false`: only array/indexed suffix `[...]`, single `|`/`&`, or chained `as`/`satisfies` allowed
    if (t === "[") {
      const closeBracket = findMatchingIndex(tokens, i, "[", "]");
      if (closeBracket === -1 || closeBracket > endIdxInclusive) return false;
      if (
        closeBracket > i + 1 &&
        !isStrictTypeAnnotationSpan(tokens, i + 1, closeBracket - 1, depth + 1)
      ) {
        return false;
      }
      i = closeBracket + 1;
      continue;
    }
    if (t === "|" || t === "&") {
      const nextT = tokens[i + 1]?.text;
      if (i + 1 > endIdxInclusive || nextT === "|" || nextT === "&" || nextT === "=") {
        return false;
      }
      expectOperand = true;
      i++;
      continue;
    }
    if (tok.kind === "id" && (t === "as" || t === "satisfies")) {
      if (i + 1 > endIdxInclusive) return false;
      expectOperand = true;
      i++;
      continue;
    }
    return false;
  }

  return !expectOperand;
}

function isSimpleTypeCastTokens(tokens: readonly CodeToken[], startIdx: number): boolean {
  return isStrictTypeAnnotationSpan(tokens, startIdx, tokens.length - 1, 0);
}

function isValidMemberValueExpr(
  rawExprTokens: readonly CodeToken[],
  paramSpec: ParsedParamSpec,
): boolean {
  let left = 0;
  let right = rawExprTokens.length - 1;
  while (left <= right && rawExprTokens[left]?.text === "(") {
    const closeIdx = findMatchingIndex(rawExprTokens, left, "(", ")");
    if (closeIdx !== right) break;
    left++;
    right--;
  }
  const exprTokens = rawExprTokens.slice(left, right + 1);
  if (exprTokens.length === 0) return false;
  const first = exprTokens[0];
  if (first?.kind !== "id") return false;

  const isDestructured = paramSpec.destructuredVars.has(first.text);
  const isRootParam = paramSpec.rootParam !== null && first.text === paramSpec.rootParam;
  if (!isDestructured && !isRootParam) {
    return false;
  }

  let propDepth = isDestructured ? 1 : 0;
  let idx = 1;
  while (idx < exprTokens.length) {
    const op = exprTokens[idx];
    if (!op) return false;
    if (op.text === "!" && propDepth >= 1) {
      idx += 1;
      continue;
    }
    if ((op.text === "as" || op.text === "satisfies") && propDepth >= 1) {
      if (!isSimpleTypeCastTokens(exprTokens, idx + 1)) return false;
      return true;
    }
    const prop = exprTokens[idx + 1];
    if (op.text !== "." && op.text !== "?.") return false;
    if (prop?.kind !== "id") return false;
    if (prop.text === "prototype" || prop.text === "constructor" || prop.text === "__proto__") {
      return false;
    }
    propDepth += 1;
    idx += 2;
  }
  return propDepth >= 1;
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
    if (
      tok.text === "<" &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      tokens[i - 1]?.kind === "id"
    ) {
      const closeAngle = findMatchingTypeAngleClose(tokens, i, closeBraceIdx - 1);
      if (closeAngle !== -1) {
        for (let k = i; k <= closeAngle; k++) {
          const inner = tokens[k];
          if (inner) current.push(inner);
        }
        i = closeAngle;
        continue;
      }
    }
    if (tok.kind === "punc") {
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
    }
    current.push(tok);
  }
  if (current.length > 0) entries.push(current);

  if (entries.length === 0) {
    return "empty correlation projection object ({}) refused";
  }
  if (entries.length > MAX_CORRELATION_KEYS) {
    return `correlation projection exceeds maximum of ${MAX_CORRELATION_KEYS} keys`;
  }

  const seenKeys = new Set<string>();
  for (const entry of entries) {
    const first = entry[0];
    if (!first) continue;

    if (first.kind === "punc" && first.text === "...") {
      return "spread property refused in correlation projection";
    }
    if (first.kind === "punc" && first.text === "[") {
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

    const keyName = tokenStringValue(first);
    if (keyName.length === 0 || /[^\x20-\x7e]/.test(keyName) || keyName.trim() !== keyName) {
      return `non-ASCII, control-character, or whitespace-padded key "${keyName}" is refused in correlation projection`;
    }
    if (keyName === "__proto__") {
      return 'prototype-mutating key "__proto__" is refused in correlation projection';
    }
    if (OBJECT_PROTO_KEY_SET.has(keyName)) {
      return `Object.prototype key "${keyName}" is refused in correlation projection`;
    }
    if (PROTECTED_SET.has(keyName) || RUNNER_RESERVED_KEY_SET.has(keyName)) {
      return `protected key "${keyName}" is reserved for engine and request telemetry`;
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

export function isPureTypeAssertionTail(
  tokens: readonly CodeToken[],
  startIdx: number,
  endIdxInclusive: number,
): boolean {
  const leadTok = tokens[startIdx];
  const lead = leadTok?.text;
  if (
    leadTok?.lineBreakBefore ||
    (lead !== "as" && lead !== "satisfies") ||
    startIdx >= endIdxInclusive
  ) {
    return false;
  }
  return isStrictTypeAnnotationSpan(tokens, startIdx + 1, endIdxInclusive, 0);
}

function unwrapStrictObjectSpan(
  tokens: readonly CodeToken[],
  startIdx: number,
  endIdxExclusive: number,
): { openBrace: number; closeBrace: number } | null {
  let left = startIdx;
  let right = endIdxExclusive - 1;
  if (left > right) return null;

  let progressed = true;
  while (progressed && left <= right) {
    progressed = false;
    while (tokens[left]?.text === "(") {
      const matchingClose = findMatchingIndex(tokens, left, "(", ")");
      if (matchingClose === right) {
        left++;
        right--;
        progressed = true;
        if (left > right) return null;
        continue;
      }
      if (
        matchingClose !== -1 &&
        matchingClose < right &&
        isPureTypeAssertionTail(tokens, matchingClose + 1, right)
      ) {
        right = matchingClose;
        progressed = true;
        continue;
      }
      break;
    }
    if (tokens[left]?.text === "{") {
      const braceClose = findMatchingIndex(tokens, left, "{", "}");
      if (
        braceClose !== -1 &&
        braceClose < right &&
        isPureTypeAssertionTail(tokens, braceClose + 1, right)
      ) {
        right = braceClose;
        progressed = true;
      }
    }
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
  if (tokens[returnIdx + 1]?.lineBreakBefore) return null;

  let exprEnd = blockEnd;
  if (tokens[blockEnd - 1]?.kind === "punc" && tokens[blockEnd - 1]?.text === ";") {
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
    if (!isArrowStatementEndToken(tokens, blockRange.afterBodyIdx)) {
      return null;
    }
    return { openBrace: blockRange.openBrace, closeBrace: blockRange.closeBrace };
  }

  if (first.text === "(") {
    const closeParen = findMatchingIndex(tokens, bodyStartIdx, "(", ")");
    if (closeParen === -1) return null;
    let endIdx = closeParen + 1;
    const afterParen = tokens[endIdx]?.text;
    if (afterParen === "as" || afterParen === "satisfies") {
      let scan = endIdx + 1;
      let ad = 0;
      while (scan < tokens.length) {
        const scanTok = tokens[scan];
        const st = scanTok?.kind === "punc" ? scanTok.text : "";
        if (st === "{" || st === "(" || st === "[") {
          const closer = st === "{" ? "}" : st === "(" ? ")" : "]";
          const close = findMatchingIndex(tokens, scan, st, closer);
          if (close === -1) return null;
          scan = close + 1;
          continue;
        }
        if (st === "<") {
          ad++;
          scan++;
          continue;
        }
        if (st === ">" && ad > 0) {
          ad--;
          scan++;
          continue;
        }
        if (
          ad === 0 &&
          !(
            tokens[scan - 1]?.kind !== "str" &&
            doesPrevContinueTypeAssertionAcrossNewline(tokens, scan - 1, scan, false)
          ) &&
          isArrowStatementEndToken(tokens, scan)
        ) {
          break;
        }
        scan++;
      }
      if (!isPureTypeAssertionTail(tokens, endIdx, scan - 1)) {
        return null;
      }
      endIdx = scan;
    }
    if (!isArrowStatementEndToken(tokens, endIdx)) {
      return null;
    }
    return unwrapStrictObjectSpan(tokens, bodyStartIdx, endIdx);
  }

  return null;
}

function isVoidZeroPreambleRhs(tokens: readonly CodeToken[], startIdx: number): boolean {
  let cur = startIdx;
  while (
    tokens[cur]?.text === "exports" &&
    tokens[cur + 1]?.text === "." &&
    tokens[cur + 2]?.kind === "id" &&
    tokens[cur + 3]?.text === "=" &&
    tokens[cur + 4]?.text !== "="
  ) {
    cur += 4;
  }
  return tokens[cur]?.text === "void" && tokens[cur + 1]?.text === "0";
}

export function isUnconditionalTopLevelStatementStart(
  tokens: readonly CodeToken[],
  stmtStartIdx: number,
  typeIndices?: ReadonlySet<number>,
): boolean {
  if (stmtStartIdx <= 0) return true;
  const prevIdx = stmtStartIdx - 1;
  const prev = tokens[prevIdx]?.text;
  if (prev === ";" || prev === "}") return true;
  if (!tokens[stmtStartIdx]?.lineBreakBefore) return false;
  if (prev === ")") {
    let pd = 1;
    let openP = prevIdx - 1;
    while (openP >= 0 && pd > 0) {
      if (tokens[openP]?.text === ")") pd++;
      else if (tokens[openP]?.text === "(") {
        pd--;
        if (pd === 0) break;
      }
      openP--;
    }
    const kwBeforeParen = tokens[openP - 1]?.text;
    const kwBeforeAwait = kwBeforeParen === "await" ? tokens[openP - 2]?.text : undefined;
    if (
      kwBeforeParen === "if" ||
      kwBeforeParen === "while" ||
      kwBeforeParen === "for" ||
      kwBeforeParen === "with" ||
      kwBeforeParen === "switch" ||
      kwBeforeAwait === "for"
    ) {
      return false;
    }
    return true;
  }
  if (prev === ">" && !typeIndices?.has(prevIdx)) {
    return false;
  }
  if (
    prev === "=>" ||
    prev === "?" ||
    prev === ":" ||
    prev === "<" ||
    prev === "&" ||
    prev === "|" ||
    prev === "^" ||
    prev === "=" ||
    prev === "," ||
    prev === "." ||
    prev === "?." ||
    prev === "+" ||
    prev === "-" ||
    prev === "*" ||
    prev === "/" ||
    prev === "%" ||
    prev === "~" ||
    prev === "else" ||
    prev === "do" ||
    prev === "return" ||
    prev === "throw" ||
    prev === "yield" ||
    prev === "await" ||
    prev === "typeof" ||
    prev === "void" ||
    prev === "delete" ||
    prev === "new" ||
    prev === "in" ||
    prev === "instanceof" ||
    prev === "as" ||
    prev === "satisfies"
  ) {
    if (prev === "+" || prev === "-") {
      const prev1Tok = tokens[prevIdx];
      const prev2Tok = tokens[prevIdx - 1];
      if (prev1Tok && prev2Tok?.text === prev && prev2Tok.pos + 1 === prev1Tok.pos) {
        return true;
      }
    }
    return false;
  }
  if (prev === "!") {
    const beforeBang = tokens[prevIdx - 1];
    return Boolean(
      beforeBang &&
        (beforeBang.kind === "id" ||
          beforeBang.kind === "str" ||
          beforeBang.kind === "num" ||
          beforeBang.text === ")" ||
          beforeBang.text === "]" ||
          beforeBang.text === "}"),
    );
  }
  return true;
}

export function collectSingleAssignedCjsExports(
  tokens: readonly CodeToken[],
  filePath = "",
  skipLexicalSelfRequire = false,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const validCjsAssignIdx = new Map<string, number>();
  let hasDynamicExportsWrite = false;

  const destructTargetTokens = new Set<number>();
  const destructKeyTokens = new Set<number>();
  const forInOfTargetTokens = new Set<number>();

  const walkPattern = (openIdx: number, closeIdx: number): void => {
    const isObj = tokens[openIdx]?.text === "{";
    let k = openIdx + 1;
    while (k < closeIdx) {
      const tk = tokens[k]?.text;
      if (!tk || tk === ",") {
        k++;
        continue;
      }
      if (tk === "...") {
        k++;
      }
      if (isObj) {
        if (tk === "[") {
          const cb = findMatchingIndex(tokens, k, "[", "]");
          if (cb === -1 || cb > closeIdx) break;
          k = cb + 1;
          if (tokens[k]?.text === ":") k++;
        } else if (
          (tokens[k]?.kind === "id" || tokens[k]?.kind === "str" || tokens[k]?.kind === "num") &&
          tokens[k + 1]?.text === ":"
        ) {
          destructKeyTokens.add(k);
          k += 2;
        } else if (tokens[k]?.kind === "id") {
          destructKeyTokens.add(k);
          destructTargetTokens.add(k);
          k++;
          if (tokens[k]?.text === "=" && tokens[k + 1]?.text !== "=") {
            let d = 0;
            k++;
            while (k < closeIdx) {
              const dt = tokens[k]?.text;
              if (dt === "(" || dt === "[" || dt === "{") d++;
              else if (dt === ")" || dt === "]" || dt === "}") {
                if (d === 0) break;
                d--;
              } else if (dt === "," && d === 0) break;
              k++;
            }
          }
          continue;
        }
      }
      while (k < closeIdx && tokens[k]?.text === "(") k++;
      if (tokens[k]?.text === "{" || tokens[k]?.text === "[") {
        const subOpen = tokens[k]?.text ?? "{";
        const subClose = findMatchingIndex(tokens, k, subOpen, subOpen === "{" ? "}" : "]");
        if (subClose === -1 || subClose > closeIdx) break;
        walkPattern(k, subClose);
        k = subClose + 1;
        while (k < closeIdx && tokens[k]?.text === ")") k++;
      } else {
        let d = 0;
        while (k < closeIdx) {
          const dt = tokens[k]?.text;
          if (dt === "(" || dt === "[" || dt === "{") d++;
          else if (dt === ")" || dt === "]" || dt === "}") {
            if (d === 0) break;
            d--;
          } else if ((dt === "," || (dt === "=" && tokens[k + 1]?.text !== "=")) && d === 0) {
            break;
          }
          destructTargetTokens.add(k);
          k++;
        }
      }
      if (tokens[k]?.text === "=" && tokens[k + 1]?.text !== "=") {
        let d = 0;
        k++;
        while (k < closeIdx) {
          const dt = tokens[k]?.text;
          if (dt === "(" || dt === "[" || dt === "{") d++;
          else if (dt === ")" || dt === "]" || dt === "}") {
            if (d === 0) break;
            d--;
          } else if (dt === "," && d === 0) break;
          k++;
        }
      } else if (tokens[k]?.text !== ",") {
        k++;
      }
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]?.text;
    if (tk === "{" || tk === "[") {
      const closeIdx = findMatchingIndex(tokens, i, tk, tk === "{" ? "}" : "]");
      if (closeIdx !== -1) {
        let afterClose = closeIdx + 1;
        while (tokens[afterClose]?.text === ")") afterClose++;
        if (tokens[afterClose]?.text === "=" && tokens[afterClose + 1]?.text !== "=") {
          walkPattern(i, closeIdx);
        }
      }
    }
    if (tk === "for" && tokens[i - 1]?.text !== "." && tokens[i - 1]?.text !== "?.") {
      let openP = i + 1;
      if (tokens[openP]?.text === "await") openP++;
      if (tokens[openP]?.text === "(") {
        const closeP = findMatchingIndex(tokens, openP, "(", ")");
        if (closeP !== -1) {
          let d = 0;
          let kwIdx = -1;
          for (let k = openP + 1; k < closeP; k++) {
            const kt = tokens[k]?.text;
            if (kt === ";" && d === 0) break;
            if (kt === "(" || kt === "[" || kt === "{") d++;
            else if (kt === ")" || kt === "]" || kt === "}") d = Math.max(0, d - 1);
            else if (d === 0 && (kt === "in" || kt === "of")) {
              kwIdx = k;
              break;
            }
          }
          if (kwIdx !== -1) {
            let lhsStart = openP + 1;
            if (
              tokens[lhsStart]?.text === "const" ||
              tokens[lhsStart]?.text === "let" ||
              tokens[lhsStart]?.text === "var"
            ) {
              lhsStart++;
            }
            while (lhsStart < kwIdx && tokens[lhsStart]?.text === "(") lhsStart++;
            let lhsEnd = kwIdx - 1;
            while (lhsEnd > lhsStart && tokens[lhsEnd]?.text === ")") lhsEnd--;
            const lhsOpen = tokens[lhsStart]?.text;
            if (
              (lhsOpen === "{" || lhsOpen === "[") &&
              findMatchingIndex(tokens, lhsStart, lhsOpen, lhsOpen === "{" ? "}" : "]") === lhsEnd
            ) {
              walkPattern(lhsStart, lhsEnd);
            } else {
              for (let tIdx = lhsStart; tIdx <= lhsEnd; tIdx++) {
                forInOfTargetTokens.add(tIdx);
              }
            }
          }
        }
      }
    }
  }

  const cjsParamSpans = collectParamListSpans(tokens, "", true);
  for (const [openP, closeP] of cjsParamSpans) {
    for (let k = openP + 1; k < closeP; k++) {
      const tk = tokens[k]?.text;
      if ((tk === "{" || tk === "[") && tokens[k - 1]?.text !== ":") {
        const subClose = findMatchingIndex(tokens, k, tk, tk === "{" ? "}" : "]");
        if (subClose !== -1 && subClose < closeP) {
          walkPattern(k, subClose);
          k = subClose;
        }
      }
    }
  }
  const { bodySpans: cjsNonArrowBodySpans, classOrObjBraces: cjsClassOrObjBraces } =
    collectNonArrowFunctionBodiesAndBraces(tokens, "", true);
  const isInsideCjsNonArrowBody = (tokIdx: number): boolean =>
    cjsNonArrowBodySpans.some(([bOpen, bClose]) => tokIdx > bOpen && tokIdx < bClose);
  const isCjsObjectShadowedAt = buildObjectShadowChecker(
    tokens,
    cjsParamSpans,
    cjsNonArrowBodySpans,
    cjsClassOrObjBraces,
  );
  const cjsSafeErrorCtors = collectSafeErrorConstructorRanges(
    tokens,
    cjsParamSpans,
    cjsNonArrowBodySpans,
  );

  const isStrPropertyOrDestructKey = (idx: number): boolean =>
    tokens[idx]?.kind === "str" &&
    ((tokens[idx - 1]?.text === "[" && tokens[idx + 1]?.text === "]") ||
      destructKeyTokens.has(idx));

  const isPlainObjPropKey = (idx: number): boolean =>
    isRealObjectOrPatternPropertyKey(tokens, idx) && !destructKeyTokens.has(idx);

  const isMethodShorthand = (idx: number): boolean => {
    if (tokens[idx]?.text === "with") return false;
    if (tokens[idx + 1]?.text !== "(") return false;
    const prev = tokens[idx - 1]?.text;
    if (
      prev !== "{" &&
      prev !== "," &&
      prev !== "}" &&
      prev !== ";" &&
      prev !== "async" &&
      prev !== "*" &&
      prev !== "get" &&
      prev !== "set" &&
      prev !== "static"
    ) {
      return false;
    }
    const closeParen = findMatchingIndex(tokens, idx + 1, "(", ")");
    if (closeParen === -1 || tokens[closeParen + 1]?.text !== "{") return false;
    for (let p = idx + 2; p < closeParen; p++) {
      if (tokens[p]?.text === "." || tokens[p]?.text === "?.") return false;
    }
    return true;
  };

  const isMemberWriteTarget = (propIdx: number): boolean => {
    if (
      isAssignmentOrUpdateAfter(tokens, propIdx) ||
      destructTargetTokens.has(propIdx) ||
      forInOfTargetTokens.has(propIdx)
    ) {
      return true;
    }
    return isPrefixUpdateBefore(tokens, findMemberChainStart(tokens, propIdx));
  };

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const t = tok?.text;
    const sv = tokenStringValue(tok);
    const isId = tok?.kind === "id";
    const isStrKey = isStrPropertyOrDestructKey(i);
    if (t === "{") braceDepth++;
    else if (t === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (t === "(") parenDepth++;
    else if (t === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (t === "[") bracketDepth++;
    else if (t === "]") bracketDepth = Math.max(0, bracketDepth - 1);

    // Refuse trusting `exports.<id>` if module-scope `arguments`, `__proto__`, `caller`, `Reflect`, `with`, unary `delete`, or `require.cache` appears
    if (
      ((isId && !isPlainObjPropKey(i) && !isMethodShorthand(i)) || isStrKey) &&
      ((sv === "arguments" && (isStrKey || !isInsideCjsNonArrowBody(i))) ||
        sv === "__proto__" ||
        sv === "__defineGetter__" ||
        sv === "__defineSetter__")
    ) {
      hasDynamicExportsWrite = true;
    }
    if (
      sv === "caller" &&
      (isStrKey ||
        (isId &&
          (tokens[i - 1]?.text === "." ||
            tokens[i - 1]?.text === "?." ||
            destructKeyTokens.has(i))))
    ) {
      hasDynamicExportsWrite = true;
    }
    if (
      (isId && !isPlainObjPropKey(i) && !isMethodShorthand(i) && t === "Reflect") ||
      (isId &&
        t === "with" &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        !isPlainObjPropKey(i) &&
        !isMethodShorthand(i)) ||
      (isId &&
        t === "delete" &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        !isPlainObjPropKey(i) &&
        !isMethodShorthand(i)) ||
      (isId &&
        t === "require" &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        !isPlainObjPropKey(i) &&
        !isMethodShorthand(i) &&
        tokens[i + 1]?.text !== "(")
    ) {
      hasDynamicExportsWrite = true;
    }
    // Refuse trusting `exports.<id>` on self-`require` or non-literal `require(...)` / `module.require(...)`
    if (
      isId &&
      t === "require" &&
      tokens[i + 1]?.text === "(" &&
      (tokens[i - 1]?.text !== "." || tokens[i - 2]?.text === "module") &&
      tokens[i - 1]?.text !== "?."
    ) {
      const closeReq = findMatchingIndex(tokens, i + 1, "(", ")");
      if (closeReq !== i + 3 || tokens[i + 2]?.kind !== "str") {
        hasDynamicExportsWrite = true;
      } else if (
        !skipLexicalSelfRequire &&
        isSelfModuleSpecifier(tokenStringValue(tokens[i + 2]), filePath)
      ) {
        hasDynamicExportsWrite = true;
      }
    }
    // Refuse trusting `exports.<id>` if `assign`, `_extend`, `defineProperties`, `deleteProperty`, or `setPrototypeOf` can mutate exports dynamically
    if (
      sv === "assign" ||
      sv === "_extend" ||
      sv === "defineProperties" ||
      sv === "deleteProperty" ||
      sv === "setPrototypeOf"
    ) {
      const isExemptErrorSetProto =
        sv === "setPrototypeOf" &&
        isId &&
        isSafeErrorSubclassSetPrototypeOfCall(
          tokens,
          i,
          cjsSafeErrorCtors,
          cjsNonArrowBodySpans,
          isCjsObjectShadowedAt,
        );
      if (
        !isExemptErrorSetProto &&
        (isStrKey ||
          (isId &&
            !isPlainObjPropKey(i) &&
            !isMethodShorthand(i) &&
            (tokens[i - 1]?.text === "." ||
              tokens[i - 1]?.text === "?." ||
              tokens[i + 1]?.text === "(" ||
              destructKeyTokens.has(i))))
      ) {
        hasDynamicExportsWrite = true;
      }
    }
    // Refuse trusting `exports.<id>` if `module` is aliased or accessed outside `module.exports.<id>` / `module.require(...)`
    if (sv === "module") {
      if (isStrKey) {
        hasDynamicExportsWrite = true;
      } else if (
        isId &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        !isPlainObjPropKey(i) &&
        !isMethodShorthand(i)
      ) {
        const isModuleExportsDotId =
          tokens[i + 1]?.text === "." &&
          tokens[i + 2]?.kind === "id" &&
          tokens[i + 2]?.text === "exports" &&
          tokens[i + 3]?.text === "." &&
          tokens[i + 4]?.kind === "id";
        const isModuleRequireCall =
          tokens[i + 1]?.text === "." &&
          tokens[i + 2]?.kind === "id" &&
          tokens[i + 2]?.text === "require" &&
          tokens[i + 3]?.text === "(";
        if (!isModuleExportsDotId && !isModuleRequireCall) {
          hasDynamicExportsWrite = true;
        }
      }
    }
    // Refuse trusting `exports.<id>` if any computed bracket property write (`obj[k] = ...`, `[obj[k]] = ...`, `for (obj[k] of ...)`) appears
    if (t === "[") {
      const prevTok = tokens[i - 1];
      const isMemberBracket =
        prevTok !== undefined &&
        ((prevTok.kind === "id" &&
          prevTok.text !== "const" &&
          prevTok.text !== "let" &&
          prevTok.text !== "var" &&
          prevTok.text !== "return" &&
          prevTok.text !== "case" &&
          prevTok.text !== "of" &&
          prevTok.text !== "in") ||
          prevTok.text === ")" ||
          prevTok.text === "]" ||
          prevTok.text === "?." ||
          prevTok.text === "!");
      if (isMemberBracket) {
        const closeB = findMatchingIndex(tokens, i, "[", "]");
        if (
          closeB !== -1 &&
          (isAssignmentOrUpdateAfter(tokens, closeB) ||
            isPrefixUpdateBefore(tokens, findMemberChainStart(tokens, closeB)) ||
            destructTargetTokens.has(closeB) ||
            forInOfTargetTokens.has(closeB))
        ) {
          hasDynamicExportsWrite = true;
        }
      }
    }
    // Refuse trusting `exports.<id>` if `this` is aliased, passed, or mutated (`const ex = this`, `this.<id> = ...`, `for (this.<id> of ...)`, `({ a: this.<id> } = ...)`)
    if (
      isId &&
      t === "this" &&
      tokens[i - 1]?.text !== "." &&
      tokens[i - 1]?.text !== "?." &&
      !isPlainObjPropKey(i)
    ) {
      const inSafeErrorCtor = getEnclosingSafeErrorConstructor(
        cjsSafeErrorCtors,
        cjsNonArrowBodySpans,
        i,
      ).ok;
      const isErrorCaptureStackTraceThis =
        tokens[i - 1]?.text === "(" &&
        ((tokens[i - 2]?.text === "captureStackTrace" &&
          tokens[i - 3]?.text === "." &&
          tokens[i - 4]?.text === "Error" &&
          tokens[i - 5]?.text !== "." &&
          tokens[i - 5]?.text !== "?." &&
          tokens[i - 5]?.text !== "#") ||
          (tokens[i - 2]?.text === "?." &&
            tokens[i - 3]?.text === "captureStackTrace" &&
            (tokens[i - 4]?.text === "." || tokens[i - 4]?.text === "?.") &&
            tokens[i - 5]?.text === "Error" &&
            tokens[i - 6]?.text !== "." &&
            tokens[i - 6]?.text !== "?." &&
            tokens[i - 6]?.text !== "#"));
      const isExemptErrorCtorThis =
        inSafeErrorCtor &&
        ((tokens[i + 1]?.text === "." && tokens[i + 2]?.kind === "id") ||
          (tokens[i - 1]?.text === "(" &&
            isSafeErrorSubclassSetPrototypeOfCall(
              tokens,
              i - 2,
              cjsSafeErrorCtors,
              cjsNonArrowBodySpans,
              isCjsObjectShadowedAt,
            )) ||
          isErrorCaptureStackTraceThis);
      const isPlainMethodOrPropRead =
        tokens[i + 1]?.text === "." && tokens[i + 2]?.kind === "id" && !isMemberWriteTarget(i + 2);
      if (!isExemptErrorCtorThis && !isPlainMethodOrPropRead) {
        hasDynamicExportsWrite = true;
      }
    }
    // Inspect every occurrence of `exports` (identifier or destructured/bracket string key, not preceded by non-`module` `.`)
    if (
      sv === "exports" &&
      (isStrKey ||
        (isId &&
          !isPlainObjPropKey(i) &&
          !isMethodShorthand(i) &&
          tokens[i - 1]?.text !== "?." &&
          (tokens[i - 1]?.text !== "." || tokens[i - 2]?.text === "module")))
    ) {
      const isDotIdAccess = isId && tokens[i + 1]?.text === "." && tokens[i + 2]?.kind === "id";
      const isEsModuleDefineProp =
        isId &&
        tokens[i - 1]?.text === "(" &&
        tokens[i - 2]?.text === "defineProperty" &&
        tokens[i - 3]?.text === "." &&
        tokens[i - 4]?.text === "Object" &&
        tokens[i + 1]?.text === "," &&
        tokens[i + 2]?.kind === "str";
      let afterDotId = i + 3;
      while (tokens[afterDotId]?.text === ")") afterDotId++;
      const hasParenWrite =
        isDotIdAccess && afterDotId > i + 3 && isDirectAssignmentOrUpdateAt(tokens, afterDotId);
      if (!isDotIdAccess && !isEsModuleDefineProp) {
        hasDynamicExportsWrite = true;
      } else if (
        isDotIdAccess &&
        (destructTargetTokens.has(i + 2) || forInOfTargetTokens.has(i + 2) || hasParenWrite)
      ) {
        hasDynamicExportsWrite = true;
      }
    }
    // `Object.defineProperty(target, "<id>", ...)` (except `Object.defineProperty(exports, "__esModule", ...)`) counts as a dynamic/getter definition
    if (sv === "defineProperty") {
      if (
        isId &&
        tokens[i - 1]?.text === "." &&
        tokens[i - 2]?.text === "Object" &&
        tokens[i + 1]?.text === "("
      ) {
        const targetTok = tokens[i + 2];
        const commaTok = tokens[i + 3];
        const keyTok = tokens[i + 4];
        if (
          targetTok?.kind === "id" &&
          targetTok.text === "exports" &&
          commaTok?.text === "," &&
          keyTok?.kind === "str"
        ) {
          const propName = tokenStringValue(keyTok);
          if (propName !== "__esModule") {
            counts.set(propName, (counts.get(propName) ?? 0) + 2);
          }
        } else {
          hasDynamicExportsWrite = true;
        }
      } else if (
        isStrKey ||
        (isId &&
          !isPlainObjPropKey(i) &&
          !isMethodShorthand(i) &&
          (tokens[i - 1]?.text === "." ||
            tokens[i - 1]?.text === "?." ||
            tokens[i + 1]?.text === "(" ||
            destructKeyTokens.has(i)))
      ) {
        hasDynamicExportsWrite = true;
      }
    }
    // Count EVERY `.<id>` / `?.<id>` write target (assignment, update, destructuring target, or for-in/of target) across all receivers
    if (
      isId &&
      (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") &&
      isMemberWriteTarget(i)
    ) {
      const propName = t ?? "";
      const isExportsReceiver =
        tokens[i - 1]?.text === "." &&
        tokens[i - 2]?.text === "exports" &&
        (tokens[i - 3]?.text !== "." || tokens[i - 4]?.text === "module");
      if (
        isExportsReceiver &&
        tokens[i + 1]?.text === "=" &&
        tokens[i + 2]?.text !== "=" &&
        isVoidZeroPreambleRhs(tokens, i + 2)
      ) {
        continue;
      }
      counts.set(propName, (counts.get(propName) ?? 0) + 1);
      if (
        isExportsReceiver &&
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        tokens[i + 1]?.text === "=" &&
        tokens[i + 2]?.text !== "="
      ) {
        const chainStart =
          tokens[i - 3]?.text === "." && tokens[i - 4]?.text === "module" ? i - 4 : i - 2;
        if (isUnconditionalTopLevelStatementStart(tokens, chainStart)) {
          validCjsAssignIdx.set(propName, i);
        }
      }
    }
  }

  if (hasDynamicExportsWrite) return new Map();
  const single = new Map<string, number>();
  for (const [name, count] of counts) {
    const assignIdx = validCjsAssignIdx.get(name);
    if (count === 1 && assignIdx !== undefined) single.set(name, assignIdx);
  }
  return single;
}

function collectShorthandExportObjectNames(
  tokens: readonly CodeToken[],
  openBraceIdx: number,
  closeBraceIdx: number,
  allowArrowGetterToSameName: boolean,
  out: Set<string>,
): void {
  let k = openBraceIdx + 1;
  while (k < closeBraceIdx) {
    const item = tokens[k];
    if (!item || item.text === ",") {
      k++;
      continue;
    }
    if (item.text === "{" || item.text === "(" || item.text === "[") {
      const closer = item.text === "{" ? "}" : item.text === "(" ? ")" : "]";
      const subClose = findMatchingIndex(tokens, k, item.text, closer);
      if (subClose === -1) break;
      k = subClose + 1;
      continue;
    }
    if (item.kind === "id") {
      const next = tokens[k + 1]?.text;
      if (next === "," || k + 1 === closeBraceIdx) {
        out.add(item.text);
        k += 2;
        continue;
      }
      if (next === ":") {
        if (
          tokens[k + 2]?.kind === "id" &&
          tokens[k + 2]?.text === item.text &&
          (tokens[k + 3]?.text === "," || k + 3 === closeBraceIdx)
        ) {
          out.add(item.text);
          k += 4;
          continue;
        }
        if (
          allowArrowGetterToSameName &&
          tokens[k + 2]?.text === "(" &&
          tokens[k + 3]?.text === ")" &&
          tokens[k + 4]?.text === "=>" &&
          tokens[k + 5]?.kind === "id" &&
          tokens[k + 5]?.text === item.text &&
          (tokens[k + 6]?.text === "," || k + 6 === closeBraceIdx)
        ) {
          out.add(item.text);
          k += 7;
          continue;
        }
      }
    }
    // Advance to next top-level comma inside `{ ... }`
    while (k < closeBraceIdx && tokens[k]?.text !== ",") {
      const st = tokens[k]?.text;
      if (st === "{" || st === "(" || st === "[") {
        const closer = st === "{" ? "}" : st === "(" ? ")" : "]";
        const subClose = findMatchingIndex(tokens, k, st, closer);
        if (subClose === -1) return;
        k = subClose + 1;
        continue;
      }
      k++;
    }
    k++;
  }
}

function scanFunctionReturnTypeEnd(tokens: readonly CodeToken[], colonIdx: number): number {
  let cursor = colonIdx + 1;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (cursor < tokens.length) {
    const tok = tokens[cursor];
    const t = tok?.kind === "punc" ? tok.text : "";
    if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (t === ";") {
        break;
      }
      if (t === "{") {
        const typeBraceClose = findMatchingIndex(tokens, cursor, "{", "}");
        const prevTok = tokens[cursor - 1];
        const prevPunc = prevTok?.kind === "punc" ? prevTok.text : "";
        const prevId = prevTok?.kind === "id" ? prevTok.text : "";
        const isTypeBrace =
          prevPunc === ":" ||
          prevPunc === "|" ||
          prevPunc === "&" ||
          prevPunc === "?" ||
          prevPunc === "=>" ||
          prevId === "extends" ||
          prevId === "keyof";
        if (isTypeBrace && typeBraceClose !== -1) {
          cursor = typeBraceClose + 1;
          continue;
        }
        break;
      }
    }
    if (t === "<") angleDepth++;
    else if (t === ">" && angleDepth > 0) angleDepth--;
    else if (t === "(") parenDepth++;
    else if (t === ")" && parenDepth > 0) parenDepth--;
    else if (t === "[") bracketDepth++;
    else if (t === "]" && bracketDepth > 0) bracketDepth--;
    cursor++;
  }
  return cursor;
}

function parseFunctionExprProjectionFromRhs(
  tokens: readonly CodeToken[],
  varName: string,
  declIdx: number,
  rhsStartIdx: number,
): ExportedProjectionInfo | null {
  if (tokens[rhsStartIdx]?.text !== "function") return null;
  if (tokens[rhsStartIdx + 1]?.text === "*") return null;

  let cursor = rhsStartIdx + 1;
  if (tokens[cursor]?.kind === "id") {
    cursor++;
  }
  cursor = skipBalancedAngleBrackets(tokens, cursor);
  if (tokens[cursor]?.text !== "(") return null;
  const closeParen = findMatchingIndex(tokens, cursor, "(", ")");
  if (closeParen === -1) return null;

  const paramSpec = parseProjectionParams(tokens, cursor, closeParen);
  if (!paramSpec.ok) {
    return {
      declIdx,
      bodySpan: null,
      valid: false,
      reason: paramSpec.reason,
    };
  }

  cursor = closeParen + 1;
  if (tokens[cursor]?.text === ":") {
    cursor = scanFunctionReturnTypeEnd(tokens, cursor);
  }

  if (tokens[cursor]?.text !== "{") {
    return {
      declIdx,
      bodySpan: null,
      valid: false,
      reason: `exported projection "${varName}" must return a plain object literal with no trailing expressions`,
    };
  }

  const blockClose = findMatchingIndex(tokens, cursor, "{", "}");
  const bodySpan: readonly [number, number] | null =
    blockClose !== -1 ? [cursor, blockClose] : null;
  const objRange = extractBlockReturnedObjectRange(tokens, cursor);
  if (!objRange) {
    return {
      declIdx,
      bodySpan,
      valid: false,
      reason: `exported projection "${varName}" must return a plain object literal with no trailing expressions`,
    };
  }

  let endIdx = objRange.afterBodyIdx;
  const afterBlock = tokens[endIdx]?.text;
  if (afterBlock === "as" || afterBlock === "satisfies") {
    let scan = endIdx + 1;
    let ad = 0;
    while (scan < tokens.length) {
      const scanTok = tokens[scan];
      const st = scanTok?.kind === "punc" ? scanTok.text : "";
      if (st === "{" || st === "(" || st === "[") {
        const closer = st === "{" ? "}" : st === "(" ? ")" : "]";
        const close = findMatchingIndex(tokens, scan, st, closer);
        if (close === -1) {
          return {
            declIdx,
            bodySpan,
            valid: false,
            reason: `exported projection "${varName}" must return a plain object literal with no trailing expressions`,
          };
        }
        scan = close + 1;
        continue;
      }
      if (st === "<") {
        ad++;
        scan++;
        continue;
      }
      if (st === ">" && ad > 0) {
        ad--;
        scan++;
        continue;
      }
      if (
        ad === 0 &&
        !(
          tokens[scan - 1]?.kind !== "str" &&
          doesPrevContinueTypeAssertionAcrossNewline(tokens, scan - 1, scan, false)
        ) &&
        isArrowStatementEndToken(tokens, scan)
      ) {
        break;
      }
      scan++;
    }
    if (!isPureTypeAssertionTail(tokens, endIdx, scan - 1)) {
      return {
        declIdx,
        bodySpan,
        valid: false,
        reason: `exported projection "${varName}" must return a plain object literal with no trailing expressions`,
      };
    }
    endIdx = scan;
  }

  if (!isArrowStatementEndToken(tokens, endIdx)) {
    return {
      declIdx,
      bodySpan,
      valid: false,
      reason: `exported projection "${varName}" must return a plain object literal with no trailing expressions`,
    };
  }

  const objErr = validateProjectionObjectTokens(
    tokens,
    objRange.openBrace,
    objRange.closeBrace,
    paramSpec,
  );
  return objErr
    ? { declIdx, bodySpan, valid: false, reason: objErr }
    : { declIdx, bodySpan: [objRange.openBrace, objRange.closeBrace], valid: true };
}

function parseArrowProjectionFromRhs(
  tokens: readonly CodeToken[],
  varName: string,
  declIdx: number,
  rhsStartIdx: number,
): ExportedProjectionInfo | null {
  const rhs = skipBalancedAngleBrackets(tokens, rhsStartIdx);
  let paramSpec: ParsedParamSpec | null = null;
  let arrowIdx = -1;

  if (
    tokens[rhs]?.kind === "id" &&
    tokens[rhs]?.text !== "this" &&
    tokens[rhs + 1]?.text === "=>" &&
    !tokens[rhs + 1]?.lineBreakBefore
  ) {
    paramSpec = {
      ok: true,
      rootParam: tokens[rhs]?.text ?? null,
      destructuredVars: new Set(),
    };
    arrowIdx = rhs + 1;
  } else if (tokens[rhs]?.text === "(") {
    const closeParen = findMatchingIndex(tokens, rhs, "(", ")");
    if (closeParen !== -1) {
      const afterClose = tokens[closeParen + 1];
      if (afterClose?.text === "=>" && !afterClose.lineBreakBefore) {
        arrowIdx = closeParen + 1;
      } else if (afterClose?.text === ":") {
        let scanArrow = closeParen + 2;
        let ad = 0;
        let bd = 0;
        let pd = 0;
        let brd = 0;
        while (scanArrow < tokens.length) {
          const st = tokens[scanArrow]?.text ?? "";
          if (st === "=>" && ad === 0 && bd === 0 && pd === 0 && brd === 0) {
            if (
              scanArrow > closeParen + 2 &&
              !tokens[scanArrow]?.lineBreakBefore &&
              isStrictTypeAnnotationSpan(tokens, closeParen + 2, scanArrow - 1, 0)
            ) {
              arrowIdx = scanArrow;
            }
            break;
          }
          if ((st === ";" || st === ",") && ad === 0 && bd === 0 && pd === 0 && brd === 0) {
            break;
          }
          if (st === "<") ad++;
          else if (st === ">" && ad > 0) ad--;
          else if (st === "{") bd++;
          else if (st === "}") bd--;
          else if (st === "(") pd++;
          else if (st === ")") pd--;
          else if (st === "[") brd++;
          else if (st === "]") brd--;
          scanArrow++;
        }
      }
      if (arrowIdx !== -1) {
        paramSpec = parseProjectionParams(tokens, rhs, closeParen);
      }
    }
  }

  if (!paramSpec || arrowIdx === -1) {
    return null;
  }
  if (!paramSpec.ok) {
    return {
      declIdx,
      bodySpan: null,
      valid: false,
      reason: paramSpec.reason,
    };
  }

  const objRange = extractArrowReturnedObjectRange(tokens, arrowIdx + 1);
  if (!objRange) {
    return {
      declIdx,
      bodySpan: null,
      valid: false,
      reason: `exported projection "${varName}" must return a plain object literal with no trailing expressions`,
    };
  }
  const objErr = validateProjectionObjectTokens(
    tokens,
    objRange.openBrace,
    objRange.closeBrace,
    paramSpec,
  );
  return objErr
    ? { declIdx, bodySpan: null, valid: false, reason: objErr }
    : { declIdx, bodySpan: [objRange.openBrace, objRange.closeBrace], valid: true };
}

export function parseExportedProjections(
  tokens: readonly CodeToken[],
  allowCompiledModuleExports = false,
  precomputedCjsSingleExports?: ReadonlyMap<string, number>,
): ReadonlyMap<string, ExportedProjectionInfo> {
  const projections = new Map<string, ExportedProjectionInfo>();
  const locallyExportedNames = new Set<string>();
  const importedBindingNames = new Set<string>();
  const cjsSingleExports = allowCompiledModuleExports
    ? (precomputedCjsSingleExports ?? collectSingleAssignedCjsExports(tokens))
    : new Map<string, number>();

  let moduleExportsWriteCount = 0;
  if (allowCompiledModuleExports) {
    for (let i = 0; i < tokens.length; i++) {
      if (
        tokens[i]?.text === "module" &&
        tokens[i + 1]?.text === "." &&
        tokens[i + 2]?.text === "exports" &&
        isDirectAssignmentOrUpdateAt(tokens, i + 3)
      ) {
        moduleExportsWriteCount++;
      }
    }
  }

  // Pre-pass: collect imported binding names (so `import { corr } from "./x"; export { corr }` stays refused)
  // and local `export { corr }` / `export = { corr }` / compiled CJS export lists without `from "..."`.
  {
    let preBraceDepth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]?.kind !== "str" ? tokens[i]?.text : "";
      if (t === "{") {
        preBraceDepth++;
        continue;
      }
      if (t === "}") {
        if (preBraceDepth > 0) preBraceDepth--;
        continue;
      }
      if (preBraceDepth !== 0) continue;

      if (t === "import" && tokens[i + 1]?.text !== "(" && tokens[i + 1]?.text !== ".") {
        let k = i + 1;
        while (k < tokens.length && tokens[k]?.text !== ";" && tokens[k]?.kind !== "str") {
          if (tokens[k]?.text === "{") {
            const closeImp = findMatchingIndex(tokens, k, "{", "}");
            if (closeImp === -1) break;
            for (let m = k + 1; m < closeImp; m++) {
              const mt = tokens[m];
              if (!mt || mt.text === "," || mt.text === "type") continue;
              if (tokens[m + 1]?.text === "as" && tokens[m + 2]?.kind === "id") {
                importedBindingNames.add(tokens[m + 2]?.text ?? "");
                m += 2;
              } else if (mt.kind === "id") {
                importedBindingNames.add(mt.text);
              }
            }
            k = closeImp + 1;
            continue;
          }
          if (
            tokens[k]?.kind === "id" &&
            tokens[k]?.text !== "type" &&
            tokens[k]?.text !== "from"
          ) {
            importedBindingNames.add(tokens[k]?.text ?? "");
          }
          k++;
        }
        continue;
      }

      if (t === "export" && tokens[i + 1]?.text === "{") {
        const closeExp = findMatchingIndex(tokens, i + 1, "{", "}");
        if (closeExp !== -1 && tokens[closeExp + 1]?.text !== "from") {
          let m = i + 2;
          while (m < closeExp) {
            const item = tokens[m];
            if (!item || item.text === ",") {
              m++;
              continue;
            }
            if (item.text === "type" && tokens[m + 1]?.kind === "id") {
              m += 2;
              if (tokens[m]?.text === "as") m += 2;
              continue;
            }
            if (item.kind === "id") {
              if (tokens[m + 1]?.text === "as") {
                const aliasTok = tokens[m + 2];
                if (
                  (aliasTok?.kind === "id" || aliasTok?.kind === "str") &&
                  tokenStringValue(aliasTok) === item.text
                ) {
                  locallyExportedNames.add(item.text);
                }
                m += 3;
                continue;
              }
              locallyExportedNames.add(item.text);
            }
            m++;
          }
        }
      }

      // TypeScript `.cts`: `export = { correlateRun, runMachine }`
      if (t === "export" && tokens[i + 1]?.text === "=" && tokens[i + 2]?.text === "{") {
        const closeEqBrace = findMatchingIndex(tokens, i + 2, "{", "}");
        if (closeEqBrace !== -1) {
          collectShorthandExportObjectNames(
            tokens,
            i + 2,
            closeEqBrace,
            false,
            locallyExportedNames,
          );
          i = closeEqBrace;
          continue;
        }
      }

      if (allowCompiledModuleExports) {
        // `tsc --module commonjs`: `exports.correlateRun = correlateRun` / `module.exports.correlateRun = correlateRun`
        if (
          t === "exports" &&
          tokens[i + 1]?.text === "." &&
          tokens[i + 2]?.kind === "id" &&
          (tokens[i - 1]?.text !== "." || tokens[i - 2]?.text === "module") &&
          tokens[i + 3]?.text === "=" &&
          tokens[i + 4]?.text !== "=" &&
          moduleExportsWriteCount === 0
        ) {
          const propName = tokens[i + 2]?.text ?? "";
          if (
            cjsSingleExports.has(propName) &&
            tokens[i + 4]?.kind === "id" &&
            tokens[i + 4]?.text === propName &&
            isArrowStatementEndToken(tokens, i + 5)
          ) {
            locallyExportedNames.add(propName);
          }
        }
        // `module.exports = { correlateRun, ... }` (including esbuild `0 && (module.exports = { ... })`)
        if (
          t === "module" &&
          tokens[i + 1]?.text === "." &&
          tokens[i + 2]?.text === "exports" &&
          tokens[i + 3]?.text === "=" &&
          tokens[i + 4]?.text === "{" &&
          moduleExportsWriteCount === 1
        ) {
          const closeModBrace = findMatchingIndex(tokens, i + 4, "{", "}");
          if (closeModBrace !== -1) {
            collectShorthandExportObjectNames(
              tokens,
              i + 4,
              closeModBrace,
              true,
              locallyExportedNames,
            );
            i = closeModBrace;
            continue;
          }
        }
        // esbuild / tsup CJS export table: `__export(src_exports, { correlateRun: () => correlateRun, ... })`
        if (
          t === "__export" &&
          tokens[i + 1]?.text === "(" &&
          tokens[i + 2]?.kind === "id" &&
          tokens[i + 3]?.text === "," &&
          tokens[i + 4]?.text === "{"
        ) {
          const closeHelperBrace = findMatchingIndex(tokens, i + 4, "{", "}");
          if (closeHelperBrace !== -1 && tokens[closeHelperBrace + 1]?.text === ")") {
            collectShorthandExportObjectNames(
              tokens,
              i + 4,
              closeHelperBrace,
              true,
              locallyExportedNames,
            );
            i = closeHelperBrace + 1;
          }
        }
      }
    }
  }

  let moduleBraceDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const curText = tokens[i]?.kind !== "str" ? tokens[i]?.text : "";
    if (curText === "{") {
      moduleBraceDepth++;
      continue;
    }
    if (curText === "}") {
      if (moduleBraceDepth > 0) moduleBraceDepth--;
      continue;
    }
    if (moduleBraceDepth !== 0) continue;

    // Inline compiled CJS export: `exports.correlateRun = (c) => ({ ... })`
    if (
      allowCompiledModuleExports &&
      moduleExportsWriteCount === 0 &&
      curText === "exports" &&
      tokens[i + 1]?.text === "." &&
      tokens[i + 2]?.kind === "id" &&
      (tokens[i - 1]?.text !== "." || tokens[i - 2]?.text === "module") &&
      tokens[i + 3]?.text === "=" &&
      tokens[i + 4]?.text !== "="
    ) {
      const propName = tokens[i + 2]?.text ?? "";
      if (
        cjsSingleExports.has(propName) &&
        !importedBindingNames.has(propName) &&
        !projections.has(propName)
      ) {
        const parsedInline =
          parseArrowProjectionFromRhs(tokens, propName, i + 2, i + 4) ??
          parseFunctionExprProjectionFromRhs(tokens, propName, i + 2, i + 4);
        if (parsedInline !== null) {
          projections.set(propName, parsedInline);
          continue;
        }
      }
    }

    let kwTok: CodeToken | undefined;
    let kwIdx = -1;
    if (curText === "export") {
      kwTok = tokens[i + 1];
      kwIdx = i + 1;
    } else if (
      (curText === "function" ||
        curText === "const" ||
        (allowCompiledModuleExports && curText === "var")) &&
      tokens[i - 1]?.text !== "export" &&
      tokens[i + 1]?.kind === "id" &&
      locallyExportedNames.has(tokens[i + 1]?.text ?? "") &&
      !importedBindingNames.has(tokens[i + 1]?.text ?? "")
    ) {
      kwTok = tokens[i];
      kwIdx = i;
    }
    if (!kwTok) continue;

    if (
      kwTok.text === "function" &&
      tokens[kwIdx + 1]?.text === "*" &&
      tokens[kwIdx + 2]?.kind === "id"
    ) {
      const declIdx = kwIdx + 2;
      const fnName = tokens[declIdx]?.text ?? "";
      projections.set(fnName, {
        declIdx,
        bodySpan: null,
        valid: false,
        reason: `generator function "${fnName}" refused as correlation projection`,
      });
      continue;
    }

    if (kwTok.text === "function" && tokens[kwIdx + 1]?.kind === "id") {
      const declIdx = kwIdx + 1;
      const fnName = tokens[declIdx]?.text ?? "";
      let cursor = skipBalancedAngleBrackets(tokens, kwIdx + 2);
      if (tokens[cursor]?.text !== "(") continue;
      const closeParen = findMatchingIndex(tokens, cursor, "(", ")");
      if (closeParen === -1) continue;
      const paramSpec = parseProjectionParams(tokens, cursor, closeParen);
      if (!paramSpec.ok) {
        projections.set(fnName, {
          declIdx,
          bodySpan: null,
          valid: false,
          reason: paramSpec.reason,
        });
        continue;
      }
      cursor = closeParen + 1;
      if (tokens[cursor]?.text === ":") {
        cursor = scanFunctionReturnTypeEnd(tokens, cursor);
      }
      if (tokens[cursor]?.text === ";") {
        continue;
      }
      if (tokens[cursor]?.text === "{") {
        // Direct implementation body
      } else {
        projections.set(fnName, {
          declIdx,
          bodySpan: null,
          valid: false,
          reason: `exported projection "${fnName}" must return a plain object literal with no trailing expressions`,
        });
        continue;
      }
      const blockClose = findMatchingIndex(tokens, cursor, "{", "}");
      const bodySpan: readonly [number, number] | null =
        blockClose !== -1 ? [cursor, blockClose] : null;
      const objRange = extractBlockReturnedObjectRange(tokens, cursor);
      if (!objRange) {
        projections.set(fnName, {
          declIdx,
          bodySpan,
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
        objErr
          ? { declIdx, bodySpan, valid: false, reason: objErr }
          : { declIdx, bodySpan: [objRange.openBrace, objRange.closeBrace], valid: true },
      );
      continue;
    }

    if (
      (kwTok.text === "const" || (allowCompiledModuleExports && kwTok.text === "var")) &&
      tokens[kwIdx + 1]?.kind === "id"
    ) {
      const declIdx = kwIdx + 1;
      const varName = tokens[declIdx]?.text ?? "";
      let eqIdx = -1;
      let angleDepth = 0;
      let parenDepth = 0;
      let braceDepth = 0;
      for (let k = kwIdx + 2; k < tokens.length; k++) {
        const t = tokens[k]?.kind === "punc" ? (tokens[k]?.text ?? "") : "";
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
      const parsedRhs =
        parseArrowProjectionFromRhs(tokens, varName, declIdx, eqIdx + 1) ??
        parseFunctionExprProjectionFromRhs(tokens, varName, declIdx, eqIdx + 1);
      if (parsedRhs !== null) {
        projections.set(varName, parsedRhs);
      }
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
  "<",
  "&",
  "|",
  "^",
  ",",
  ".",
  "?.",
  "return",
  "throw",
  "case",
  "function",
  "class",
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
  "~",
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

const OBJECT_LITERAL_PRECEDING_TOKENS = new Set([
  "=",
  "(",
  "[",
  ",",
  "?",
  "return",
  "throw",
  "yield",
  "await",
  "&",
  "|",
  "^",
  "*",
  "&&",
  "||",
  "??",
  "+",
  "-",
  "!",
  "~",
  "void",
  "typeof",
  "delete",
  "in",
  "of",
]);

export function isRealObjectOrPatternPropertyKey(
  tokens: readonly CodeToken[],
  idx: number,
): boolean {
  if (tokens[idx + 1]?.text !== ":") return false;
  const prev = tokens[idx - 1]?.text;
  if (prev === "{") return true;
  if (prev !== ",") return false;
  let pd = 0;
  let bd = 0;
  let kd = 0;
  for (let k = idx - 2; k >= 0; k--) {
    const kt = tokens[k]?.text ?? "";
    if (kt === ")") pd++;
    else if (kt === "(") {
      if (pd === 0) return false;
      pd--;
    } else if (kt === "}") bd++;
    else if (kt === "{") {
      if (bd === 0) return true;
      bd--;
    } else if (kt === "]") kd++;
    else if (kt === "[") {
      if (kd === 0) return false;
      kd--;
    } else if (pd === 0 && bd === 0 && kd === 0) {
      if (kt === "case" || kt === ";") return false;
    }
  }
  return false;
}

function isTernaryColonBeforeBrace(tokens: readonly CodeToken[], braceIdx: number): boolean {
  if (tokens[braceIdx - 1]?.text !== ":") return false;
  let pd = 0;
  let bd = 0;
  let kd = 0;
  let colonDepth = 1;
  for (let k = braceIdx - 2; k >= 0; k--) {
    const kt = tokens[k]?.text ?? "";
    if (kt === ")") pd++;
    else if (kt === "(") {
      if (pd === 0) return false;
      pd--;
    } else if (kt === "}") bd++;
    else if (kt === "{") {
      if (bd === 0) return false;
      bd--;
    } else if (kt === "]") kd++;
    else if (kt === "[") {
      if (kd === 0) return false;
      kd--;
    } else if (pd === 0 && bd === 0 && kd === 0) {
      if (kt === ":") {
        colonDepth++;
      } else if (kt === "?") {
        const curTok = tokens[k];
        const prevQTok = tokens[k - 1];
        if (curTok && prevQTok?.text === "?" && prevQTok.pos + 1 === curTok.pos) {
          k--;
          continue;
        }
        colonDepth--;
        if (colonDepth === 0) return true;
      } else if (
        kt === ";" ||
        kt === "case" ||
        kt === "default" ||
        kt === "function" ||
        kt === "=>"
      ) {
        return false;
      }
    }
  }
  return false;
}

function isObjectLiteralOpenBrace(
  tokens: readonly CodeToken[],
  braceIdx: number,
  enclosing: "classOrObj" | "block" | undefined,
): boolean {
  const prevTok = tokens[braceIdx - 1];
  const prev = prevTok?.text ?? "";
  if (prev === ":") {
    return enclosing === "classOrObj" || isTernaryColonBeforeBrace(tokens, braceIdx);
  }
  if (prev === "default" && tokens[braceIdx - 2]?.text === "export") {
    return true;
  }
  if (!OBJECT_LITERAL_PRECEDING_TOKENS.has(prev)) {
    return false;
  }
  if (tokens[braceIdx]?.lineBreakBefore) {
    if (prev === "return" || prev === "throw" || prev === "yield") {
      return false;
    }
    const prev2Tok = tokens[braceIdx - 2];
    if (
      (prev === "+" || prev === "-") &&
      prevTok &&
      prev2Tok?.text === prev &&
      prev2Tok.pos + 1 === prevTok.pos
    ) {
      return false;
    }
    if (
      prev === "!" &&
      prev2Tok &&
      (prev2Tok.kind === "id" ||
        prev2Tok.kind === "str" ||
        prev2Tok.kind === "num" ||
        prev2Tok.text === ")" ||
        prev2Tok.text === "]" ||
        prev2Tok.text === "}")
    ) {
      return false;
    }
  }
  return true;
}

function isClassOrObjectMethodHeader(
  tokens: readonly CodeToken[],
  code: string,
  openParenIdx: number,
  enclosingBraceKind: "classOrObj" | "block" | undefined,
  atUninitClassMember = false,
): boolean {
  if (enclosingBraceKind !== "classOrObj") return false;
  let k = openParenIdx - 1;
  // Optional method marker `build?(...)` or `build?<T>(...)`
  if (tokens[k]?.text === "?") k--;
  if (tokens[k]?.text === ">") {
    let ad = 1;
    k--;
    while (k >= 0 && ad > 0) {
      if (tokens[k]?.text === ">") ad++;
      else if (tokens[k]?.text === "<") ad--;
      k--;
    }
    if (tokens[k]?.text === "?") k--;
  }
  if (tokens[k]?.text === "]") {
    let kd = 1;
    k--;
    while (k >= 0 && kd > 0) {
      if (tokens[k]?.text === "]") kd++;
      else if (tokens[k]?.text === "[") kd--;
      k--;
    }
  } else if (tokens[k]?.kind === "id" || tokens[k]?.kind === "str" || tokens[k]?.kind === "num") {
    const nameTok = tokens[k]?.kind === "id" ? (tokens[k]?.text ?? "") : "";
    const isPrivateHash = tokens[k - 1]?.text === "#";
    if (
      !isPrivateHash &&
      enclosingBraceKind !== "classOrObj" &&
      (nameTok === "if" ||
        nameTok === "for" ||
        nameTok === "while" ||
        nameTok === "switch" ||
        nameTok === "catch" ||
        nameTok === "with")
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
    const beforeMod = tokens[k - 1]?.text ?? "";
    if (
      METHOD_MODIFIERS.has(tokens[k]?.text ?? "") &&
      beforeMod !== "." &&
      beforeMod !== "?." &&
      beforeMod !== "#" &&
      !(tokens[memberStartIdx]?.lineBreakBefore && beforeMod === "=")
    ) {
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

  const memberStartTok = tokens[memberStartIdx];
  const prevIsMemberProp =
    prevTok?.kind === "id" &&
    (tokens[k - 1]?.text === "." || tokens[k - 1]?.text === "?." || tokens[k - 1]?.text === "#");
  const isPostfixIncDecFieldEnd =
    (prev === "+" || prev === "-") &&
    prevTok !== undefined &&
    tokens[k - 1]?.text === prev &&
    tokens[k - 1]?.pos !== undefined &&
    (tokens[k - 1]?.pos ?? -2) + 1 === prevTok.pos;
  const isBareClassFieldKeyword =
    atUninitClassMember && prevTok?.kind === "id" && prevTok.text !== "";
  if (
    prevTok &&
    memberStartTok &&
    (prevIsMemberProp ||
      isBareClassFieldKeyword ||
      !NON_ASI_FIELD_END_TOKENS.has(prev) ||
      isPostfixIncDecFieldEnd)
  ) {
    if (memberStartTok.lineBreakBefore) return true;
    const between = code.slice(prevTok.pos, memberStartTok.pos);
    if (between.includes("\n") || between.includes("\r")) {
      return true;
    }
  }
  return false;
}

const STRICT_DISALLOWED_CLASS_NAMES = new Set([
  "extends",
  "implements",
  "static",
  "let",
  "const",
  "var",
  "function",
  "class",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "try",
  "catch",
  "finally",
  "throw",
  "new",
  "delete",
  "typeof",
  "void",
  "in",
  "instanceof",
  "this",
  "super",
  "import",
  "export",
  "yield",
  "await",
  "with",
  "debugger",
  "enum",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "null",
  "true",
  "false",
]);

const FIELD_INIT_LINE_START_CONTINUATIONS = new Set([
  ".",
  "?.",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "?",
  ":",
  "<",
  ">",
  "in",
  "instanceof",
]);

const NON_EXPR_ENDING_KEYWORDS_FOR_TYPE_ASSERT = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "await",
  "yield",
  "new",
  "in",
  "instanceof",
  "else",
  "do",
  "extends",
  "implements",
  "as",
  "satisfies",
  "function",
  "class",
]);

function canEndExprBeforeTypeAssertion(tokens: readonly CodeToken[], idx: number): boolean {
  const tok = tokens[idx];
  if (!tok) return false;
  if (tok.kind === "str" || tok.kind === "num") return true;
  if (tok.text === ")" || tok.text === "]" || tok.text === "}") return true;
  if (tok.text === ">") return closesBalancedAngleBrackets(tokens, idx);
  if (tok.text === "!" && idx > 0) return canEndExprBeforeTypeAssertion(tokens, idx - 1);
  if (tok.kind === "id") {
    const prev = tokens[idx - 1]?.text;
    if (prev === "." || prev === "?." || prev === "#") return true;
    return !NON_EXPR_ENDING_KEYWORDS_FOR_TYPE_ASSERT.has(tok.text);
  }
  return false;
}

interface ClassOrObjBraceFrame {
  readonly kind: "class" | "obj" | "block";
  readonly parenDepth: number;
  readonly bracketDepth: number;
  inFieldInit: boolean;
  inFieldTypeAssertion: boolean;
  assertionHasUnmatchedExtends: boolean;
  assertionCondColonDebt: number;
  assertionAngleDepth: number;
  fieldTypeAngleDepth: number;
  ternaryDepth: number;
  inDecorator: boolean;
}

function createClassOrObjBraceFrame(
  kind: "class" | "obj" | "block",
  parenDepth: number,
  bracketDepth: number,
): ClassOrObjBraceFrame {
  return {
    kind,
    parenDepth,
    bracketDepth,
    inFieldInit: false,
    inFieldTypeAssertion: false,
    assertionHasUnmatchedExtends: false,
    assertionCondColonDebt: 0,
    assertionAngleDepth: 0,
    fieldTypeAngleDepth: 0,
    ternaryDepth: 0,
    inDecorator: false,
  };
}

function doesPrevContinueTypeAssertionAcrossNewline(
  tokens: readonly CodeToken[],
  prevIdx: number,
  nextIdx: number,
  isJsOnlyFile: boolean,
): boolean {
  const prevTok = tokens[prevIdx];
  if (!prevTok) return false;
  const prevText = prevTok.text;
  const nextText = tokens[nextIdx]?.text ?? "";
  const prevWasProp =
    prevTok.kind === "id" &&
    (tokens[prevIdx - 1]?.text === "." ||
      tokens[prevIdx - 1]?.text === "?." ||
      tokens[prevIdx - 1]?.text === "#");
  if (prevWasProp) return false;
  const beforePrevText = tokens[prevIdx - 1]?.text ?? "";
  const afterTypeofKeyword =
    beforePrevText === "typeof" &&
    tokens[prevIdx - 2]?.text !== "." &&
    tokens[prevIdx - 2]?.text !== "?." &&
    tokens[prevIdx - 2]?.text !== "#";
  if (afterTypeofKeyword && prevTok.kind === "id" && prevText !== "import") return false;
  if (prevText === "as" || prevText === "satisfies") {
    return doesTokenForceLineContinuation(tokens, prevIdx, undefined, isJsOnlyFile);
  }
  if (prevText === "abstract") return nextText === "new";
  if (prevText === "import") return nextText === "(";
  if (prevText === ")" && nextText === "=>") return true;
  if (prevText === ">" && nextText === "(" && closesGenericTypeParameters(tokens, prevIdx)) {
    return true;
  }
  if (prevText === "-" && tokens[nextIdx]?.kind === "num") return true;
  if (
    nextText === "is" &&
    (prevText === "this" || prevTok.kind === "id") &&
    beforePrevText === "asserts" &&
    tokens[prevIdx - 2]?.text === "=>"
  ) {
    return true;
  }
  if (
    prevText === "is" &&
    (tokens[prevIdx - 2]?.text === "=>" ||
      (tokens[prevIdx - 3]?.text === "=>" && tokens[prevIdx - 2]?.text === "asserts"))
  ) {
    return true;
  }
  return TYPE_ASSERTION_CONTINUATION_PREV.has(prevText);
}

function advanceClassMemberFieldState(
  tokens: readonly CodeToken[],
  idx: number,
  frame: ClassOrObjBraceFrame,
  isJsOnlyFile: boolean,
): void {
  const t = tokens[idx]?.text ?? "";
  if (frame.inFieldInit) {
    if (t === ";") {
      frame.inFieldInit = false;
      frame.inFieldTypeAssertion = false;
      frame.assertionHasUnmatchedExtends = false;
      frame.assertionCondColonDebt = 0;
      frame.assertionAngleDepth = 0;
      frame.ternaryDepth = 0;
      frame.inDecorator = false;
      return;
    }
    if (
      tokens[idx]?.lineBreakBefore &&
      !frame.inDecorator &&
      frame.ternaryDepth === 0 &&
      frame.assertionCondColonDebt === 0 &&
      frame.assertionAngleDepth === 0
    ) {
      const prevText = tokens[idx - 1]?.text ?? "";
      const prevForcesCont =
        prevText !== "await" &&
        prevText !== "yield" &&
        doesTokenForceLineContinuation(tokens, idx - 1, undefined, isJsOnlyFile);
      const isTemplateToken = tokens[idx]?.isTemplate === true;
      const lineStartOpCont =
        FIELD_INIT_LINE_START_CONTINUATIONS.has(t) || (t === "=" && tokens[idx + 1]?.text === "=");
      if (frame.inFieldTypeAssertion) {
        if (
          !doesPrevContinueTypeAssertionAcrossNewline(tokens, idx - 1, idx, isJsOnlyFile) &&
          !lineStartOpCont
        ) {
          frame.inFieldInit = false;
          frame.inFieldTypeAssertion = false;
          frame.assertionHasUnmatchedExtends = false;
          frame.assertionAngleDepth = 0;
        }
      } else if (!prevForcesCont && !lineStartOpCont && !isTemplateToken) {
        frame.inFieldInit = false;
      }
    }
    if (!frame.inFieldInit) {
      frame.fieldTypeAngleDepth = 0;
    } else {
      if (t === "@") {
        frame.inDecorator = true;
      } else if (frame.inDecorator && (t === "class" || t === "{")) {
        frame.inDecorator = false;
      }
      const prevTok = tokens[idx - 1];
      const nextText = tokens[idx + 1]?.text ?? "";
      const isNullishPart =
        t === "?" &&
        (nextText === "?" ||
          (prevTok?.text === "?" && prevTok.pos + 1 === (tokens[idx]?.pos ?? 0)));
      if (
        !isJsOnlyFile &&
        (t === "as" || t === "satisfies") &&
        nextText !== "=>" &&
        !tokens[idx]?.lineBreakBefore &&
        prevTok?.text !== "." &&
        prevTok?.text !== "?." &&
        prevTok?.text !== "#" &&
        canEndExprBeforeTypeAssertion(tokens, idx - 1)
      ) {
        frame.inFieldTypeAssertion = true;
        frame.assertionHasUnmatchedExtends = false;
        frame.assertionCondColonDebt = 0;
        frame.assertionAngleDepth = 0;
      } else if (frame.inFieldTypeAssertion) {
        if (t === "<" && skipBalancedAngleBrackets(tokens, idx) > idx) {
          frame.assertionAngleDepth++;
        } else if (t === ">" && frame.assertionAngleDepth > 0) {
          frame.assertionAngleDepth--;
        } else if (frame.assertionAngleDepth === 0) {
          if (t === "extends") {
            frame.assertionHasUnmatchedExtends = true;
          } else if (t === "?" && !isNullishPart && nextText !== ".") {
            if (frame.assertionHasUnmatchedExtends) {
              frame.assertionHasUnmatchedExtends = false;
              frame.assertionCondColonDebt++;
            } else if (frame.assertionCondColonDebt === 0) {
              frame.inFieldTypeAssertion = false;
              frame.ternaryDepth++;
              return;
            }
          } else if (t === ":" && frame.assertionCondColonDebt > 0) {
            frame.assertionCondColonDebt--;
          } else if (frame.assertionCondColonDebt === 0) {
            const prevTypeTxt = tokens[idx - 1]?.text ?? "";
            const isUnaryNegInAssert =
              t === "-" &&
              tokens[idx + 1]?.kind === "num" &&
              (prevTypeTxt === "as" ||
                prevTypeTxt === "satisfies" ||
                prevTypeTxt === "|" ||
                prevTypeTxt === "&" ||
                prevTypeTxt === "extends" ||
                prevTypeTxt === "=" ||
                prevTypeTxt === "?" ||
                prevTypeTxt === ":" ||
                prevTypeTxt === "=>");
            if (
              (t === "&" && nextText === "&") ||
              (t === "|" && nextText === "|") ||
              isNullishPart ||
              t === "+" ||
              (t === "-" && !isUnaryNegInAssert) ||
              t === "*" ||
              t === "/" ||
              t === "%" ||
              t === "^" ||
              t === "," ||
              t === "<" ||
              t === ">" ||
              t === "=" ||
              t === "?." ||
              t === "in" ||
              t === "instanceof" ||
              (t === ":" && frame.ternaryDepth > 0)
            ) {
              frame.inFieldTypeAssertion = false;
              frame.assertionHasUnmatchedExtends = false;
            }
          }
        }
      }
      if (!frame.inFieldTypeAssertion) {
        if (t === "?" && !isNullishPart && nextText !== ".") {
          frame.ternaryDepth++;
        } else if (t === ":" && frame.ternaryDepth > 0) {
          frame.ternaryDepth--;
        }
      }
      return;
    }
  }

  if (t === ";") {
    frame.fieldTypeAngleDepth = 0;
  } else if (t === "<" && skipBalancedAngleBrackets(tokens, idx) > idx) {
    frame.fieldTypeAngleDepth++;
  } else if (t === ">" && frame.fieldTypeAngleDepth > 0) {
    frame.fieldTypeAngleDepth--;
  } else if (frame.fieldTypeAngleDepth === 0 && t === "=" && tokens[idx + 1]?.text !== "=") {
    frame.inFieldInit = true;
    frame.inFieldTypeAssertion = false;
    frame.assertionHasUnmatchedExtends = false;
    frame.assertionCondColonDebt = 0;
    frame.assertionAngleDepth = 0;
    frame.ternaryDepth = 0;
    frame.inDecorator = false;
  }
}

function findClassBodyOpenBrace(
  tokens: readonly CodeToken[],
  classIdx: number,
  atDirectObjMember: boolean,
  isJsOnlyFile = false,
): number {
  const immediatePrev = tokens[classIdx - 1]?.text ?? "";
  if (immediatePrev === "." || immediatePrev === "?." || immediatePrev === "#") return -1;

  let firstMemberTokIdx = classIdx;
  let beforeClassIdx = classIdx - 1;
  while (beforeClassIdx >= 0) {
    const next = skipBackwardDecorator(tokens, beforeClassIdx);
    if (next === beforeClassIdx) break;
    firstMemberTokIdx = next + 1;
    beforeClassIdx = next;
  }

  if (atDirectObjMember) {
    const prevTok = tokens[beforeClassIdx];
    const prev = prevTok?.text ?? "";
    const beforePrev = tokens[beforeClassIdx - 1]?.text ?? "";
    const prevIsMemberProp =
      prevTok?.kind === "id" && (beforePrev === "." || beforePrev === "?." || beforePrev === "#");
    if (
      prev === "{" ||
      prev === ";" ||
      prev === "}" ||
      prev === "," ||
      (!prevIsMemberProp &&
        beforePrev !== "=" &&
        (METHOD_MODIFIERS.has(prev) || prev === "accessor" || prev === "declare"))
    ) {
      return -1;
    }
    if (
      tokens[firstMemberTokIdx]?.lineBreakBefore &&
      (prev === "await" ||
        prev === "yield" ||
        !doesTokenForceLineContinuation(tokens, beforeClassIdx, undefined, isJsOnlyFile)) &&
      prev !== "(" &&
      prev !== "["
    ) {
      return -1;
    }
  }
  let cur = classIdx + 1;
  if (tokens[cur]?.kind === "id" && !STRICT_DISALLOWED_CLASS_NAMES.has(tokens[cur]?.text ?? "")) {
    cur++;
  }
  cur = skipBalancedAngleBrackets(tokens, cur);
  const hdrTok = tokens[cur]?.text ?? "";
  if (hdrTok === "{") return cur;
  if (hdrTok !== "extends" && hdrTok !== "implements") return -1;
  if (
    (hdrTok === "extends" && tokens[cur + 1]?.text === "(" && tokens[cur + 2]?.text === ")") ||
    (hdrTok === "implements" && tokens[cur + 1]?.text === "(")
  ) {
    return -1;
  }
  cur++;
  let bd = 0;
  let ad = 0;
  while (cur < tokens.length) {
    const bt = tokens[cur]?.text ?? "";
    if (bd === 0 && ad === 0) {
      if (
        bt === "class" &&
        tokens[cur - 1]?.text !== "." &&
        tokens[cur - 1]?.text !== "?." &&
        tokens[cur - 1]?.text !== "#"
      ) {
        const innerOpen = findClassBodyOpenBrace(tokens, cur, false, isJsOnlyFile);
        if (innerOpen === -1) return -1;
        const innerClose = findMatchingIndex(tokens, innerOpen, "{", "}");
        if (innerClose === -1) return -1;
        cur = innerClose + 1;
        continue;
      }
      if (
        bt === "function" &&
        tokens[cur - 1]?.text !== "." &&
        tokens[cur - 1]?.text !== "?." &&
        tokens[cur - 1]?.text !== "#"
      ) {
        let fCur = cur + 1;
        if (tokens[fCur]?.text === "*") fCur++;
        if (tokens[fCur]?.kind === "id") fCur++;
        fCur = skipBalancedAngleBrackets(tokens, fCur);
        if (tokens[fCur]?.text !== "(") return -1;
        const closeFP = findMatchingIndex(tokens, fCur, "(", ")");
        if (closeFP === -1) return -1;
        const fnBody = findNonArrowBodyBraceAfterCloseParen(tokens, closeFP, isJsOnlyFile);
        if (fnBody === -1) return -1;
        const fnClose = findMatchingIndex(tokens, fnBody, "{", "}");
        if (fnClose === -1) return -1;
        cur = fnClose + 1;
        continue;
      }
      if (bt === "(") {
        const closeP = findMatchingIndex(tokens, cur, "(", ")");
        if (closeP === -1) return -1;
        cur = closeP + 1;
        continue;
      }
      if (bt === "[") {
        const closeK = findMatchingIndex(tokens, cur, "[", "]");
        if (closeK === -1) return -1;
        cur = closeK + 1;
        continue;
      }
      if (bt === "{") {
        const beforeBrace = tokens[cur - 1]?.text ?? "";
        if (beforeBrace === "extends") {
          const objClose = findMatchingIndex(tokens, cur, "{", "}");
          if (objClose === -1) return -1;
          cur = objClose + 1;
          continue;
        }
        return beforeBrace !== "implements" &&
          beforeBrace !== ":" &&
          beforeBrace !== "|" &&
          beforeBrace !== "&"
          ? cur
          : -1;
      }
      if (bt === ";" || bt === "}" || bt === ")" || bt === "]" || bt === "=") return -1;
    }
    if (bt === "(") {
      const closeP = findMatchingIndex(tokens, cur, "(", ")");
      if (closeP === -1) return -1;
      cur = closeP + 1;
      continue;
    }
    if (bt === "[") {
      const closeK = findMatchingIndex(tokens, cur, "[", "]");
      if (closeK === -1) return -1;
      cur = closeK + 1;
      continue;
    }
    if (bt === "{") bd++;
    else if (bt === "}") {
      if (bd === 0) return -1;
      bd--;
    } else if (bt === "<") ad++;
    else if (bt === ">" && ad > 0) ad--;
    cur++;
  }
  return -1;
}

export function collectParamListSpans(
  tokens: readonly CodeToken[],
  code: string,
  isJsOnlyFile = false,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const braceStack: ClassOrObjBraceFrame[] = [];
  const classBodyOpenBraces = new Set<number>();
  let totalParenDepth = 0;
  let totalBracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]?.text ?? "";
    const topBrace = braceStack[braceStack.length - 1];
    const atSameParenBracket =
      topBrace !== undefined &&
      totalParenDepth === topBrace.parenDepth &&
      totalBracketDepth === topBrace.bracketDepth;
    const atDirectClassMember = topBrace?.kind === "class" && atSameParenBracket;
    const atDirectObjMember = topBrace?.kind === "obj" && atSameParenBracket;
    const atDirectClassOrObjMember = atDirectClassMember || atDirectObjMember;
    if (
      atDirectClassMember &&
      t === "[" &&
      topBrace.inFieldInit &&
      topBrace.inFieldTypeAssertion &&
      tokens[i]?.lineBreakBefore &&
      topBrace.ternaryDepth === 0 &&
      topBrace.assertionCondColonDebt === 0 &&
      topBrace.assertionAngleDepth === 0 &&
      !doesPrevContinueTypeAssertionAcrossNewline(tokens, i - 1, i, isJsOnlyFile)
    ) {
      topBrace.inFieldInit = false;
      topBrace.inFieldTypeAssertion = false;
      topBrace.assertionHasUnmatchedExtends = false;
      topBrace.assertionAngleDepth = 0;
    }
    if (
      atDirectClassMember &&
      t !== "{" &&
      t !== "}" &&
      t !== "(" &&
      t !== ")" &&
      t !== "[" &&
      t !== "]"
    ) {
      advanceClassMemberFieldState(tokens, i, topBrace, isJsOnlyFile);
    }
    if (t === "class") {
      if (atDirectClassMember && !topBrace.inFieldInit) {
        continue;
      }
      const openClassBrace = findClassBodyOpenBrace(
        tokens,
        i,
        atDirectClassOrObjMember,
        isJsOnlyFile,
      );
      if (openClassBrace !== -1) {
        classBodyOpenBraces.add(openClassBrace);
      }
      continue;
    }
    if (t === "{") {
      if (classBodyOpenBraces.has(i)) {
        braceStack.push(createClassOrObjBraceFrame("class", totalParenDepth, totalBracketDepth));
      } else {
        const enclosingKind =
          topBrace?.kind === "class" || topBrace?.kind === "obj" ? "classOrObj" : topBrace?.kind;
        const isObjLiteral = isObjectLiteralOpenBrace(tokens, i, enclosingKind);
        braceStack.push(
          createClassOrObjBraceFrame(
            isObjLiteral ? "obj" : "block",
            totalParenDepth,
            totalBracketDepth,
          ),
        );
      }
      continue;
    }
    if (t === "}") {
      if (braceStack.length > 0) braceStack.pop();
      continue;
    }
    if (t === "[") {
      totalBracketDepth++;
      continue;
    }
    if (t === "]") {
      if (totalBracketDepth > 0) totalBracketDepth--;
      continue;
    }
    if (t === ")") {
      if (totalParenDepth > 0) totalParenDepth--;
      continue;
    }
    if (
      t === "function" &&
      tokens[i - 1]?.text !== "." &&
      tokens[i - 1]?.text !== "?." &&
      tokens[i - 1]?.text !== "#"
    ) {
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
    if (t === "catch" && tokens[i - 1]?.text === "}" && tokens[i + 1]?.text === "(") {
      const closeParen = findMatchingIndex(tokens, i + 1, "(", ")");
      if (closeParen !== -1 && tokens[closeParen + 1]?.text === "{") {
        spans.push([i + 1, closeParen]);
      }
      continue;
    }
    if (t === "(") {
      totalParenDepth++;
      const closeParen = findMatchingIndex(tokens, i, "(", ")");
      if (closeParen !== -1) {
        const isMethod = isClassOrObjectMethodHeader(
          tokens,
          code,
          i,
          atDirectClassOrObjMember
            ? "classOrObj"
            : topBrace?.kind === "block"
              ? "block"
              : undefined,
          atDirectClassMember && !topBrace.inFieldInit,
        );
        const afterClose = tokens[closeParen + 1]?.text ?? "";
        if (afterClose === "=>") {
          spans.push([i, closeParen]);
          continue;
        }
        if (afterClose === "{") {
          if (isMethod) spans.push([i, closeParen]);
          continue;
        }
        if (!isJsOnlyFile && afterClose === ":") {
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

function findNonArrowBodyBraceAfterCloseParen(
  tokens: readonly CodeToken[],
  closeParen: number,
  isJsOnlyFile: boolean,
): number {
  const afterClose = tokens[closeParen + 1]?.text ?? "";
  if (afterClose === "{") return closeParen + 1;
  if (isJsOnlyFile || afterClose !== ":") return -1;
  let scan = closeParen + 2;
  let ad = 0;
  let bd = 0;
  let pd = 0;
  let kd = 0;
  let seenExtends = false;
  while (scan < tokens.length) {
    const st = tokens[scan]?.text ?? "";
    if (ad === 0 && bd === 0 && pd === 0 && kd === 0) {
      if (st === "=>") return -1;
      if (st === "{") {
        const prevRet = tokens[scan - 1]?.text ?? "";
        if (scan > closeParen + 2 && prevRet !== ":" && prevRet !== "|" && prevRet !== "&") {
          return scan;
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
        return -1;
      }
    }
    if (st === "<") ad++;
    else if (st === ">" && ad > 0) ad--;
    else if (st === "{") bd++;
    else if (st === "}") {
      if (bd === 0) return -1;
      bd--;
    } else if (st === "(") pd++;
    else if (st === ")") {
      if (pd === 0) return -1;
      pd--;
    } else if (st === "[") kd++;
    else if (st === "]") {
      if (kd === 0) return -1;
      kd--;
    }
    scan++;
  }
  return -1;
}

export function collectNonArrowFunctionBodiesAndBraces(
  tokens: readonly CodeToken[],
  code: string,
  isJsOnlyFile = false,
): {
  readonly bodySpans: ReadonlyArray<readonly [number, number]>;
  readonly classOrObjBraces: ReadonlySet<number>;
} {
  const bodySpans: Array<readonly [number, number]> = [];
  const classOrObjBraces = new Set<number>();
  const braceStack: ClassOrObjBraceFrame[] = [];
  const classBodyOpenBraces = new Set<number>();
  let totalParenDepth = 0;
  let totalBracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]?.text ?? "";
    const topBrace = braceStack[braceStack.length - 1];
    const atSameParenBracket =
      topBrace !== undefined &&
      totalParenDepth === topBrace.parenDepth &&
      totalBracketDepth === topBrace.bracketDepth;
    const atDirectClassMember = topBrace?.kind === "class" && atSameParenBracket;
    const atDirectObjMember = topBrace?.kind === "obj" && atSameParenBracket;
    const atDirectClassOrObjMember = atDirectClassMember || atDirectObjMember;
    if (
      atDirectClassMember &&
      t === "[" &&
      topBrace.inFieldInit &&
      topBrace.inFieldTypeAssertion &&
      tokens[i]?.lineBreakBefore &&
      topBrace.ternaryDepth === 0 &&
      topBrace.assertionCondColonDebt === 0 &&
      topBrace.assertionAngleDepth === 0 &&
      !doesPrevContinueTypeAssertionAcrossNewline(tokens, i - 1, i, isJsOnlyFile)
    ) {
      topBrace.inFieldInit = false;
      topBrace.inFieldTypeAssertion = false;
      topBrace.assertionHasUnmatchedExtends = false;
      topBrace.assertionAngleDepth = 0;
    }
    if (
      atDirectClassMember &&
      t !== "{" &&
      t !== "}" &&
      t !== "(" &&
      t !== ")" &&
      t !== "[" &&
      t !== "]"
    ) {
      advanceClassMemberFieldState(tokens, i, topBrace, isJsOnlyFile);
    }
    if (t === "class") {
      if (atDirectClassMember && !topBrace.inFieldInit) {
        continue;
      }
      const openClassBrace = findClassBodyOpenBrace(
        tokens,
        i,
        atDirectClassOrObjMember,
        isJsOnlyFile,
      );
      if (openClassBrace !== -1) {
        classBodyOpenBraces.add(openClassBrace);
      }
      continue;
    }
    if (t === "{") {
      if (classBodyOpenBraces.has(i)) {
        braceStack.push(createClassOrObjBraceFrame("class", totalParenDepth, totalBracketDepth));
        classOrObjBraces.add(i);
      } else {
        const enclosingKind =
          topBrace?.kind === "class" || topBrace?.kind === "obj" ? "classOrObj" : topBrace?.kind;
        const isObjLiteral = isObjectLiteralOpenBrace(tokens, i, enclosingKind);
        braceStack.push(
          createClassOrObjBraceFrame(
            isObjLiteral ? "obj" : "block",
            totalParenDepth,
            totalBracketDepth,
          ),
        );
        if (isObjLiteral) classOrObjBraces.add(i);
      }
      continue;
    }
    if (t === "}") {
      if (braceStack.length > 0) braceStack.pop();
      continue;
    }
    if (t === "[") {
      totalBracketDepth++;
      continue;
    }
    if (t === "]") {
      if (totalBracketDepth > 0) totalBracketDepth--;
      continue;
    }
    if (t === ")") {
      if (totalParenDepth > 0) totalParenDepth--;
      continue;
    }
    if (
      t === "function" &&
      tokens[i - 1]?.text !== "." &&
      tokens[i - 1]?.text !== "?." &&
      tokens[i - 1]?.text !== "#"
    ) {
      let cursor = i + 1;
      if (tokens[cursor]?.text === "*") cursor++;
      if (tokens[cursor]?.kind === "id") cursor++;
      cursor = skipBalancedAngleBrackets(tokens, cursor);
      if (tokens[cursor]?.text === "(") {
        const closeParen = findMatchingIndex(tokens, cursor, "(", ")");
        if (closeParen !== -1) {
          const openBody = findNonArrowBodyBraceAfterCloseParen(tokens, closeParen, isJsOnlyFile);
          if (openBody !== -1) {
            const closeBody = findMatchingIndex(tokens, openBody, "{", "}");
            if (closeBody !== -1) bodySpans.push([openBody, closeBody]);
          }
        }
      }
      continue;
    }
    if (t === "(") {
      totalParenDepth++;
      const closeParen = findMatchingIndex(tokens, i, "(", ")");
      if (
        closeParen !== -1 &&
        isClassOrObjectMethodHeader(
          tokens,
          code,
          i,
          atDirectClassOrObjMember
            ? "classOrObj"
            : topBrace?.kind === "block"
              ? "block"
              : undefined,
          atDirectClassMember && !topBrace.inFieldInit,
        )
      ) {
        const openBody = findNonArrowBodyBraceAfterCloseParen(tokens, closeParen, isJsOnlyFile);
        if (openBody !== -1) {
          const closeBody = findMatchingIndex(tokens, openBody, "{", "}");
          if (closeBody !== -1) bodySpans.push([openBody, closeBody]);
        }
      }
    }
  }
  return { bodySpans, classOrObjBraces };
}

const CONCISE_ARROW_CONTINUATION_SET = new Set([
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "=",
  "<",
  ">",
  "?",
  ":",
  ".",
  "?.",
  "...",
  "=>",
  "~",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "in",
  "instanceof",
  "as",
  "satisfies",
]);

export function doesTokenForceLineContinuation(
  tokens: readonly CodeToken[],
  prevIdx: number,
  typeIndices?: ReadonlySet<number>,
  isJsOnlyFile = false,
): boolean {
  const prevTok = tokens[prevIdx];
  if (!prevTok) return false;
  if (
    prevTok.kind === "id" &&
    (tokens[prevIdx - 1]?.text === "." ||
      tokens[prevIdx - 1]?.text === "?." ||
      tokens[prevIdx - 1]?.text === "#")
  ) {
    return false;
  }
  const pt = prevTok.text;
  if (pt === "as" || pt === "satisfies") {
    if (isJsOnlyFile || prevTok.lineBreakBefore || tokens[prevIdx + 1]?.text === "=>") return false;
    return canEndExprBeforeTypeAssertion(tokens, prevIdx - 1);
  }
  if (pt === ">") {
    if (typeIndices?.has(prevIdx)) return false;
    if (!isJsOnlyFile && closesBalancedAngleBrackets(tokens, prevIdx)) return false;
    return true;
  }
  if (pt === "+" || pt === "-") {
    const prev2Tok = tokens[prevIdx - 1];
    if (prev2Tok?.text === pt && prev2Tok.pos + 1 === prevTok.pos) {
      return false;
    }
    return true;
  }
  if (pt === "!") {
    const before = tokens[prevIdx - 1];
    if (
      before &&
      (before.kind === "id" ||
        before.kind === "str" ||
        before.kind === "num" ||
        before.text === ")" ||
        before.text === "]" ||
        before.text === "}")
    ) {
      return false;
    }
    return true;
  }
  return CONCISE_ARROW_CONTINUATION_SET.has(pt);
}

export function findParamBodyRange(
  tokens: readonly CodeToken[],
  closeP: number,
  typeIndices?: ReadonlySet<number>,
): readonly [number, number] | null {
  let bStart = closeP + 1;
  if (tokens[bStart]?.text === ":") {
    let ad = 0;
    let bd = 0;
    let pd = 0;
    let kd = 0;
    bStart++;
    while (bStart < tokens.length) {
      const bt = tokens[bStart]?.text ?? "";
      if (ad === 0 && bd === 0 && pd === 0 && kd === 0) {
        if (bt === "=>") break;
        if (bt === "{") {
          const prevRet = tokens[bStart - 1]?.text ?? "";
          if (bStart > closeP + 2 && prevRet !== ":" && prevRet !== "|" && prevRet !== "&") {
            break;
          }
        }
        if (bt === ";") return null;
      }
      if (bt === "<") ad++;
      else if (bt === ">" && ad > 0) ad--;
      else if (bt === "{") bd++;
      else if (bt === "}" && bd > 0) bd--;
      else if (bt === "(") pd++;
      else if (bt === ")" && pd > 0) pd--;
      else if (bt === "[") kd++;
      else if (bt === "]" && kd > 0) kd--;
      bStart++;
    }
  }
  if (tokens[bStart]?.text === "=>") bStart++;
  if (tokens[bStart]?.text === "{") {
    const bEnd = findMatchingIndex(tokens, bStart, "{", "}");
    return bEnd !== -1 ? [bStart, bEnd] : null;
  }
  let pd = 0;
  let bd = 0;
  let kd = 0;
  let bEnd = bStart;
  while (bEnd < tokens.length) {
    const bt = tokens[bEnd]?.text;
    if (bEnd > bStart && pd === 0 && bd === 0 && kd === 0) {
      if (bt === "," || bt === ";") break;
      if (
        isArrowStatementEndToken(tokens, bEnd) &&
        !doesTokenForceLineContinuation(tokens, bEnd - 1, typeIndices)
      ) {
        break;
      }
    }
    if (bt === "(") pd++;
    else if (bt === ")") {
      if (pd === 0) break;
      pd--;
    } else if (bt === "{") bd++;
    else if (bt === "}") {
      if (bd === 0) break;
      bd--;
    } else if (bt === "[") kd++;
    else if (bt === "]") {
      if (kd === 0) break;
      kd--;
    }
    bEnd++;
  }
  return [bStart, bEnd - 1];
}

export function findDeclaredParamBindingIndex(
  tokens: readonly CodeToken[],
  openP: number,
  closeP: number,
  targetName: string,
): number {
  const stack: Array<{ kind: "(" | "{" | "["; inDefault: boolean; isComputedKey: boolean }> = [];
  let inDefault = false;
  let inType = false;
  let ad = 0;
  for (let p = openP + 1; p < closeP; p++) {
    const pt = tokens[p]?.text ?? "";
    if (pt === "<" && stack.length === 0 && inType) {
      ad++;
      continue;
    }
    if (pt === ">" && ad > 0) {
      ad--;
      continue;
    }
    if (pt === "(" || pt === "{" || pt === "[") {
      const top = stack.length > 0 ? stack[stack.length - 1] : undefined;
      const parentDef = top ? top.inDefault : inDefault;
      const parentComp = top ? top.isComputedKey : false;
      const opensComputedKey =
        pt === "[" && top?.kind === "{" && !parentDef && tokens[p - 1]?.text !== ":";
      stack.push({
        kind: pt,
        inDefault: parentDef,
        isComputedKey: parentComp || opensComputedKey,
      });
      continue;
    }
    if (pt === ")" || pt === "}" || pt === "]") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    if (stack.length === 0 && ad === 0) {
      if (pt === ",") {
        inDefault = false;
        inType = false;
        continue;
      }
      if (pt === ":" && !inDefault) {
        inType = true;
        continue;
      }
      if (pt === "=" && tokens[p + 1]?.text !== "=" && tokens[p + 1]?.text !== ">") {
        inDefault = true;
        inType = false;
        continue;
      }
    } else if (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top && !top.isComputedKey && pt === "," && (top.kind === "{" || top.kind === "[")) {
        const parentDef =
          stack.length > 1 ? (stack[stack.length - 2]?.inDefault ?? inDefault) : inDefault;
        top.inDefault = parentDef;
        continue;
      }
      if (
        top &&
        !top.isComputedKey &&
        pt === "=" &&
        tokens[p + 1]?.text !== "=" &&
        tokens[p + 1]?.text !== ">"
      ) {
        top.inDefault = true;
        continue;
      }
    }
    const topAfter = stack.length > 0 ? stack[stack.length - 1] : undefined;
    const activeDefault = topAfter ? topAfter.inDefault : inDefault;
    const activeComputed = topAfter ? topAfter.isComputedKey : false;
    if (activeDefault || activeComputed || inType) continue;
    if (tokens[p]?.kind === "id" && pt === targetName) {
      const topKind = topAfter?.kind ?? null;
      if (topKind === "{" && tokens[p + 1]?.text === ":" && tokens[p - 1]?.text !== ":") {
        continue;
      }
      return p;
    }
  }
  return -1;
}

export function buildObjectShadowChecker(
  tokens: readonly CodeToken[],
  paramSpans: ReadonlyArray<[number, number]>,
  nonArrowFunctionBodySpans: ReadonlyArray<readonly [number, number]>,
  classOrObjBraces: ReadonlySet<number>,
  typeIndices?: ReadonlySet<number>,
): (tokIdx: number) => boolean {
  const objectShadowScopes: Array<readonly [number, number]> = [];
  let hasImportBoundObject = false;
  for (const [openP, closeP] of paramSpans) {
    if (findDeclaredParamBindingIndex(tokens, openP, closeP, "Object") !== -1) {
      const bRange = findParamBodyRange(tokens, closeP, typeIndices);
      objectShadowScopes.push([openP, bRange ? bRange[1] : closeP]);
    }
  }
  const blockStack: number[] = [];
  for (let sIdx = 0; sIdx < tokens.length; sIdx++) {
    const st = tokens[sIdx]?.text ?? "";
    if (st === "{" && !classOrObjBraces.has(sIdx) && !typeIndices?.has(sIdx)) {
      blockStack.push(sIdx);
      continue;
    }
    if (st === "}" && blockStack.length > 0) {
      const topBrace = blockStack[blockStack.length - 1];
      if (topBrace !== undefined && findMatchingIndex(tokens, topBrace, "{", "}") === sIdx) {
        blockStack.pop();
      }
      continue;
    }
    if (typeIndices?.has(sIdx)) continue;
    if (
      tokens[sIdx]?.kind === "id" &&
      st === "Object" &&
      tokens[sIdx + 1]?.text === "=>" &&
      tokens[sIdx - 1]?.text !== "." &&
      tokens[sIdx - 1]?.text !== "?."
    ) {
      const bRange = findParamBodyRange(tokens, sIdx, typeIndices);
      objectShadowScopes.push([sIdx, bRange ? bRange[1] : sIdx]);
      continue;
    }
    if (
      st === "import" &&
      tokens[sIdx - 1]?.text !== "." &&
      tokens[sIdx - 1]?.text !== "?." &&
      tokens[sIdx + 1]?.text !== "(" &&
      tokens[sIdx + 1]?.text !== "."
    ) {
      if (tokens[sIdx + 1]?.text === "type" && tokens[sIdx + 2]?.text !== "from") continue;
      let k = sIdx + 1;
      while (k < tokens.length && tokens[k]?.kind !== "str" && tokens[k]?.text !== ";") {
        if (
          tokens[k]?.kind === "id" &&
          tokens[k]?.text === "Object" &&
          !typeIndices?.has(k) &&
          !(tokens[k + 1]?.text === "as" && tokens[k + 2]?.kind === "id")
        ) {
          hasImportBoundObject = true;
          break;
        }
        k++;
      }
      continue;
    }
    if (
      (st === "function" || st === "class") &&
      tokens[sIdx - 1]?.text !== "." &&
      tokens[sIdx - 1]?.text !== "?."
    ) {
      let nameIdx = sIdx + 1;
      if (st === "function" && tokens[nameIdx]?.text === "*") nameIdx++;
      if (tokens[nameIdx]?.kind === "id" && tokens[nameIdx]?.text === "Object") {
        const encBlock = blockStack.length > 0 ? (blockStack[blockStack.length - 1] ?? -1) : -1;
        if (encBlock === -1) {
          objectShadowScopes.push([0, tokens.length - 1]);
        } else {
          const closeEnc = findMatchingIndex(tokens, encBlock, "{", "}");
          objectShadowScopes.push([encBlock, closeEnc !== -1 ? closeEnc : tokens.length - 1]);
        }
      }
      continue;
    }
    if (
      (st === "const" || st === "let" || st === "var" || st === "using") &&
      tokens[sIdx - 1]?.text !== "." &&
      tokens[sIdx - 1]?.text !== "?." &&
      tokens[sIdx - 1]?.text !== "as"
    ) {
      const patStack: Array<{ kind: "(" | "{" | "["; inInit: boolean; isComputedKey: boolean }> =
        [];
      let inInit = false;
      let inAnnot = false;
      let ad = 0;
      let bindsObject = false;
      let d = sIdx + 1;
      while (d < tokens.length) {
        const dt = tokens[d]?.text ?? "";
        if (patStack.length === 0 && ad === 0) {
          if (dt === ";") break;
          if (dt === "in" || dt === "of") break;
          if (
            d > sIdx + 1 &&
            isArrowStatementEndToken(tokens, d) &&
            !doesTokenForceLineContinuation(tokens, d - 1, typeIndices)
          ) {
            break;
          }
        }
        if (dt === "<" && patStack.length === 0 && inAnnot) {
          ad++;
          d++;
          continue;
        }
        if (dt === ">" && ad > 0) {
          ad--;
          d++;
          continue;
        }
        if (dt === "(" || dt === "{" || dt === "[") {
          const topPat = patStack.length > 0 ? patStack[patStack.length - 1] : undefined;
          const pInit = topPat ? topPat.inInit : inInit;
          const pComp = topPat ? topPat.isComputedKey : false;
          const opensComp =
            dt === "[" && topPat?.kind === "{" && !pInit && tokens[d - 1]?.text !== ":";
          patStack.push({ kind: dt, inInit: pInit, isComputedKey: pComp || opensComp });
          d++;
          continue;
        }
        if (dt === ")" || dt === "}" || dt === "]") {
          if (patStack.length === 0) break;
          patStack.pop();
          d++;
          continue;
        }
        if (patStack.length === 0 && ad === 0) {
          if (dt === ",") {
            inInit = false;
            inAnnot = false;
            d++;
            continue;
          }
          if (dt === ":" && !inInit) {
            inAnnot = true;
            d++;
            continue;
          }
          if (dt === "=" && tokens[d + 1]?.text !== "=" && tokens[d + 1]?.text !== ">") {
            inInit = true;
            inAnnot = false;
            d++;
            continue;
          }
        } else if (patStack.length > 0) {
          const top = patStack[patStack.length - 1];
          if (top && !top.isComputedKey && dt === "," && (top.kind === "{" || top.kind === "[")) {
            const pInit =
              patStack.length > 1 ? (patStack[patStack.length - 2]?.inInit ?? inInit) : inInit;
            top.inInit = pInit;
            d++;
            continue;
          }
          if (
            top &&
            !top.isComputedKey &&
            dt === "=" &&
            tokens[d + 1]?.text !== "=" &&
            tokens[d + 1]?.text !== ">"
          ) {
            top.inInit = true;
            d++;
            continue;
          }
        }
        const topCur = patStack.length > 0 ? patStack[patStack.length - 1] : undefined;
        const activeInit = topCur ? topCur.inInit : inInit;
        const activeComp = topCur ? topCur.isComputedKey : false;
        if (!activeInit && !activeComp && !inAnnot && tokens[d]?.kind === "id" && dt === "Object") {
          const topKind = topCur?.kind ?? null;
          if (!(topKind === "{" && tokens[d + 1]?.text === ":" && tokens[d - 1]?.text !== ":")) {
            bindsObject = true;
            break;
          }
        }
        d++;
      }
      if (bindsObject) {
        if (st === "var") {
          let fnScope: readonly [number, number] | null = null;
          for (const [bOpen, bClose] of nonArrowFunctionBodySpans) {
            if (sIdx > bOpen && sIdx < bClose && (fnScope === null || bOpen > fnScope[0])) {
              fnScope = [bOpen, bClose];
            }
          }
          objectShadowScopes.push(fnScope ?? [0, tokens.length - 1]);
        } else if (
          tokens[sIdx - 1]?.text === "(" &&
          (tokens[sIdx - 2]?.text === "for" ||
            (tokens[sIdx - 2]?.text === "await" && tokens[sIdx - 3]?.text === "for"))
        ) {
          const closeForP = findMatchingIndex(tokens, sIdx - 1, "(", ")");
          if (closeForP !== -1 && tokens[closeForP + 1]?.text === "{") {
            const closeForB = findMatchingIndex(tokens, closeForP + 1, "{", "}");
            objectShadowScopes.push([sIdx - 1, closeForB !== -1 ? closeForB : tokens.length - 1]);
          } else {
            objectShadowScopes.push([0, tokens.length - 1]);
          }
        } else {
          const encBlock = blockStack.length > 0 ? (blockStack[blockStack.length - 1] ?? -1) : -1;
          if (encBlock === -1) {
            objectShadowScopes.push([0, tokens.length - 1]);
          } else {
            const closeEnc = findMatchingIndex(tokens, encBlock, "{", "}");
            objectShadowScopes.push([encBlock, closeEnc !== -1 ? closeEnc : tokens.length - 1]);
          }
        }
      }
    }
  }
  return (tokIdx: number): boolean =>
    hasImportBoundObject || objectShadowScopes.some(([s, e]) => tokIdx >= s && tokIdx <= e);
}

const BUILTIN_ERROR_BASES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
]);

export interface SafeErrorConstructorRange {
  readonly openBrace: number;
  readonly closeBrace: number;
  readonly className: string | null;
}

function isInstanceClassConstructorHeader(
  tokens: readonly CodeToken[],
  openParenIdx: number,
  typeIndices?: ReadonlySet<number>,
): boolean {
  const ctorNameTok = tokens[openParenIdx - 1];
  const isCtorName =
    (ctorNameTok?.kind === "id" && ctorNameTok.text === "constructor") ||
    (ctorNameTok?.kind === "str" && tokenStringValue(ctorNameTok) === "constructor");
  if (!isCtorName) return false;
  if (tokens[openParenIdx - 2]?.text === "#") return false;

  let k = openParenIdx - 2;
  let memberStartIdx = openParenIdx - 1;
  while (k >= 0) {
    const mod = tokens[k]?.text ?? "";
    const beforeMod = tokens[k - 1]?.text ?? "";
    if (
      (mod === "public" || mod === "protected" || mod === "private") &&
      beforeMod !== "." &&
      beforeMod !== "?." &&
      beforeMod !== "#" &&
      !(tokens[memberStartIdx]?.lineBreakBefore && beforeMod === "=")
    ) {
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
  const prevBeforeK = tokens[k - 1]?.text ?? "";
  const prevIsMemberProp =
    prevTok?.kind === "id" && (prevBeforeK === "." || prevBeforeK === "?." || prevBeforeK === "#");
  if (
    ((prev === "function" || prev === "class") && !prevIsMemberProp) ||
    prev === "*" ||
    prev === "." ||
    prev === "?." ||
    ((prev === "static" || prev === "async" || prev === "get" || prev === "set") &&
      !prevIsMemberProp &&
      prevBeforeK !== "=")
  ) {
    return false;
  }
  if (prev === "{" || prev === ";" || prev === "}") return true;
  if (
    prevTok !== undefined &&
    tokens[memberStartIdx]?.lineBreakBefore &&
    !doesTokenForceLineContinuation(tokens, k, typeIndices) &&
    prev !== "(" &&
    prev !== "[" &&
    prev !== ","
  ) {
    return true;
  }
  return false;
}

export function collectSafeErrorConstructorRanges(
  tokens: readonly CodeToken[],
  paramSpans: ReadonlyArray<[number, number]>,
  nonArrowFunctionBodySpans: ReadonlyArray<readonly [number, number]>,
  typeIndices?: ReadonlySet<number>,
): ReadonlyArray<SafeErrorConstructorRange> {
  interface ParsedClassEntry {
    readonly className: string | null;
    readonly superName: string;
    readonly ctorOpenBrace: number;
    readonly ctorCloseBrace: number;
    readonly ctorHasValueReturn: boolean;
  }
  const parsedClasses: ParsedClassEntry[] = [];
  const reassignedOrNonClassNames = new Set<string>();
  const classDeclCounts = new Map<string, number>();

  for (let k = 0; k < tokens.length; k++) {
    if (typeIndices?.has(k)) continue;
    const kt = tokens[k];
    if (kt?.kind === "id") {
      const prevT = tokens[k - 1]?.text;
      if (
        prevT !== "." &&
        prevT !== "?." &&
        (prevT === "function" ||
          prevT === "let" ||
          prevT === "const" ||
          prevT === "var" ||
          prevT === "using" ||
          isAssignmentOrUpdateAfter(tokens, k) ||
          (prevT === "+" && tokens[k - 2]?.text === "+") ||
          (prevT === "-" && tokens[k - 2]?.text === "-"))
      ) {
        reassignedOrNonClassNames.add(kt.text);
      }
    }
    if (
      kt?.text === "class" &&
      tokens[k - 1]?.text !== "." &&
      tokens[k - 1]?.text !== "?." &&
      tokens[k - 1]?.text !== "#" &&
      tokens[k + 1]?.text !== ":"
    ) {
      let cur = k + 1;
      let className: string | null = null;
      if (
        tokens[cur]?.kind === "id" &&
        tokens[cur]?.text !== "extends" &&
        tokens[cur]?.text !== "implements"
      ) {
        className = tokens[cur]?.text ?? null;
        cur++;
      }
      cur = skipBalancedAngleBrackets(tokens, cur);
      if (
        className !== null &&
        (tokens[cur]?.text === "{" ||
          tokens[cur]?.text === "extends" ||
          tokens[cur]?.text === "implements")
      ) {
        classDeclCounts.set(className, (classDeclCounts.get(className) ?? 0) + 1);
      }
      if (tokens[cur]?.text !== "extends") continue;
      cur++;
      const superTok = tokens[cur];
      if (superTok?.kind !== "id") continue;
      let bodyScan = skipBalancedAngleBrackets(tokens, cur + 1);
      if (tokens[bodyScan]?.text === "implements") {
        bodyScan++;
        let ad = 0;
        while (bodyScan < tokens.length) {
          const bt = tokens[bodyScan]?.text ?? "";
          if (ad === 0 && bt === "{") break;
          if (ad === 0 && (bt === ";" || bt === "}" || bt === "=")) break;
          if (bt === "(") {
            const closeP = findMatchingIndex(tokens, bodyScan, "(", ")");
            if (closeP === -1) break;
            bodyScan = closeP + 1;
            continue;
          }
          if (bt === "[") {
            const closeK = findMatchingIndex(tokens, bodyScan, "[", "]");
            if (closeK === -1) break;
            bodyScan = closeK + 1;
            continue;
          }
          if (bt === "<") ad++;
          else if (bt === ">" && ad > 0) ad--;
          bodyScan++;
        }
      } else if (tokens[bodyScan]?.text !== "{") {
        continue;
      }
      if (tokens[bodyScan]?.text !== "{") continue;
      const openClassBrace = bodyScan;
      const closeClassBrace = findMatchingIndex(tokens, openClassBrace, "{", "}");
      if (closeClassBrace === -1) continue;

      let ctorOpenBrace = -1;
      let ctorCloseBrace = -1;
      let ctorHasValueReturn = false;
      let bd = 0;
      let pd = 0;
      let kd = 0;
      for (let m = openClassBrace + 1; m < closeClassBrace; m++) {
        const mt = tokens[m]?.text ?? "";
        if (mt === "{") {
          bd++;
          continue;
        }
        if (mt === "}") {
          if (bd > 0) bd--;
          continue;
        }
        if (mt === "(") {
          if (
            bd === 0 &&
            pd === 0 &&
            kd === 0 &&
            isInstanceClassConstructorHeader(tokens, m, typeIndices)
          ) {
            const closeCtorP = findMatchingIndex(tokens, m, "(", ")");
            if (closeCtorP !== -1 && tokens[closeCtorP + 1]?.text === "{") {
              const closeCtorB = findMatchingIndex(tokens, closeCtorP + 1, "{", "}");
              if (closeCtorB !== -1) {
                ctorOpenBrace = closeCtorP + 1;
                ctorCloseBrace = closeCtorB;
                for (let r = ctorOpenBrace + 1; r < ctorCloseBrace; r++) {
                  if (tokens[r]?.text === "{" && tokens[r - 1]?.text === "=>") {
                    const closeArrowB = findMatchingIndex(tokens, r, "{", "}");
                    if (closeArrowB !== -1) {
                      r = closeArrowB;
                      continue;
                    }
                  }
                  if (
                    tokens[r]?.text === "return" &&
                    !typeIndices?.has(r) &&
                    !nonArrowFunctionBodySpans.some(
                      ([bOpen, bClose]) => bOpen > ctorOpenBrace && r > bOpen && r < bClose,
                    )
                  ) {
                    const nextAfterRet = tokens[r + 1];
                    const isBareReturn =
                      !nextAfterRet ||
                      nextAfterRet.text === ";" ||
                      nextAfterRet.text === "}" ||
                      Boolean(nextAfterRet.lineBreakBefore);
                    if (!isBareReturn) {
                      ctorHasValueReturn = true;
                      break;
                    }
                  }
                }
                break;
              }
            }
          }
          pd++;
          continue;
        }
        if (mt === ")") {
          if (pd > 0) pd--;
          continue;
        }
        if (mt === "[") {
          kd++;
          continue;
        }
        if (mt === "]") {
          if (kd > 0) kd--;
        }
      }

      parsedClasses.push({
        className,
        superName: superTok.text,
        ctorOpenBrace,
        ctorCloseBrace,
        ctorHasValueReturn,
      });
    }
  }

  const verifiedSafeErrorClasses = new Set<string>();
  for (const base of BUILTIN_ERROR_BASES) {
    if (!isProjectionNameShadowed(tokens, paramSpans, base, -1, typeIndices)) {
      verifiedSafeErrorClasses.add(base);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const cls of parsedClasses) {
      if (!verifiedSafeErrorClasses.has(cls.superName)) continue;
      if (
        cls.className !== null &&
        !verifiedSafeErrorClasses.has(cls.className) &&
        !cls.ctorHasValueReturn &&
        (classDeclCounts.get(cls.className) ?? 0) === 1 &&
        !reassignedOrNonClassNames.has(cls.className)
      ) {
        verifiedSafeErrorClasses.add(cls.className);
        changed = true;
      }
    }
  }

  const safeRanges: SafeErrorConstructorRange[] = [];
  for (const cls of parsedClasses) {
    if (!verifiedSafeErrorClasses.has(cls.superName) || cls.ctorOpenBrace === -1) continue;
    const safeName =
      cls.className !== null &&
      (classDeclCounts.get(cls.className) ?? 0) === 1 &&
      !reassignedOrNonClassNames.has(cls.className)
        ? cls.className
        : null;
    safeRanges.push({
      openBrace: cls.ctorOpenBrace,
      closeBrace: cls.ctorCloseBrace,
      className: safeName,
    });
  }
  return safeRanges;
}

export function getEnclosingSafeErrorConstructor(
  safeRanges: ReadonlyArray<SafeErrorConstructorRange>,
  nonArrowFunctionBodySpans: ReadonlyArray<readonly [number, number]>,
  tokIdx: number,
): { readonly ok: boolean; readonly className: string | null } {
  for (const ctor of safeRanges) {
    if (tokIdx > ctor.openBrace && tokIdx < ctor.closeBrace) {
      const insideNestedFn = nonArrowFunctionBodySpans.some(
        ([bOpen, bClose]) => bOpen > ctor.openBrace && tokIdx > bOpen && tokIdx < bClose,
      );
      if (!insideNestedFn) {
        return { ok: true, className: ctor.className };
      }
    }
  }
  return { ok: false, className: null };
}

export function isSafeErrorSubclassSetPrototypeOfCall(
  tokens: readonly CodeToken[],
  setProtoIdx: number,
  safeRanges: ReadonlyArray<SafeErrorConstructorRange>,
  nonArrowFunctionBodySpans: ReadonlyArray<readonly [number, number]>,
  isObjectShadowedAt: (idx: number) => boolean,
  disallowedAliasNames?: ReadonlySet<string>,
): boolean {
  if (tokens[setProtoIdx]?.text !== "setPrototypeOf") return false;
  const enclosing = getEnclosingSafeErrorConstructor(
    safeRanges,
    nonArrowFunctionBodySpans,
    setProtoIdx,
  );
  if (!enclosing.ok) return false;
  if (isObjectShadowedAt(setProtoIdx - 2)) return false;
  if (
    tokens[setProtoIdx - 3]?.text === "." ||
    tokens[setProtoIdx - 3]?.text === "?." ||
    tokens[setProtoIdx - 2]?.text !== "Object" ||
    tokens[setProtoIdx - 1]?.text !== "." ||
    tokens[setProtoIdx + 1]?.text !== "(" ||
    tokens[setProtoIdx + 2]?.text !== "this" ||
    tokens[setProtoIdx + 3]?.text !== ","
  ) {
    return false;
  }
  if (
    tokens[setProtoIdx + 4]?.text === "new" &&
    tokens[setProtoIdx + 5]?.text === "." &&
    tokens[setProtoIdx + 6]?.text === "target" &&
    tokens[setProtoIdx + 7]?.text === "." &&
    tokens[setProtoIdx + 8]?.text === "prototype" &&
    tokens[setProtoIdx + 9]?.text === ")"
  ) {
    return true;
  }
  const targetClass = tokens[setProtoIdx + 4]?.text ?? "";
  return (
    enclosing.className !== null &&
    tokens[setProtoIdx + 4]?.kind === "id" &&
    targetClass === enclosing.className &&
    !GLOBAL_CONTAINER_ROOTS.has(targetClass) &&
    !BUILTIN_PROTOTYPE_OWNERS.has(targetClass) &&
    !disallowedAliasNames?.has(targetClass) &&
    tokens[setProtoIdx + 5]?.text === "." &&
    tokens[setProtoIdx + 6]?.text === "prototype" &&
    tokens[setProtoIdx + 7]?.text === ")"
  );
}

function isDirectAssignmentOrUpdateAt(tokens: readonly CodeToken[], opIdx: number): boolean {
  const n1 = tokens[opIdx]?.text ?? "";
  const n2 = tokens[opIdx + 1]?.text ?? "";
  const n3 = tokens[opIdx + 2]?.text ?? "";
  const n4 = tokens[opIdx + 3]?.text ?? "";

  // `=` (but not `==` or `===`)
  if (n1 === "=" && n2 !== "=") return true;

  // Postfix `++` / `--`
  if ((n1 === "+" && n2 === "+") || (n1 === "-" && n2 === "-")) return true;

  // Compound `+=`, `-=`, `*=`, `/=`, `%=`, `&=`, `|=`, `^=`
  if ("+-*/%&|^".includes(n1) && n1.length === 1 && n2 === "=") return true;

  // Logical / exponent / shift compound `&&=`, `||=`, `??=`, `**=`, `<<=`, `>>=`, `>>>=`
  if (
    ((n1 === "&" && n2 === "&") ||
      (n1 === "|" && n2 === "|") ||
      (n1 === "?" && n2 === "?") ||
      (n1 === "*" && n2 === "*") ||
      (n1 === "<" && n2 === "<") ||
      (n1 === ">" && n2 === ">")) &&
    n3 === "="
  ) {
    return true;
  }
  if (n1 === ">" && n2 === ">" && n3 === ">" && n4 === "=") return true;

  return false;
}

function findMatchingOpenParenBefore(tokens: readonly CodeToken[], closeIdx: number): number {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const t = tokens[i]?.text;
    if (t === ")") depth++;
    else if (t === "(") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isPureLhsWrapperPrefix(
  tokens: readonly CodeToken[],
  openParenIdx: number,
  targetIdx: number,
): boolean {
  let m = openParenIdx + 1;
  while (m < targetIdx) {
    const mt = tokens[m]?.text;
    if (mt === "(") {
      m++;
      continue;
    }
    if (mt === "<") {
      const afterAngle = skipBalancedAngleBrackets(tokens, m);
      if (afterAngle > m && afterAngle <= targetIdx) {
        m = afterAngle;
        continue;
      }
    }
    return false;
  }
  return true;
}

function unwrapAssignmentTargetLeft(tokens: readonly CodeToken[], idx: number): number {
  let p = idx - 1;
  while (p >= 0) {
    if (tokens[p]?.text === "(") {
      p--;
      continue;
    }
    if (tokens[p]?.text === ">") {
      let ad = 0;
      let openAngle = -1;
      for (let q = p; q >= 0; q--) {
        const qt = tokens[q]?.text;
        if (qt === ">") ad++;
        else if (qt === "<") {
          ad--;
          if (ad === 0) {
            openAngle = q;
            break;
          }
        }
      }
      if (openAngle !== -1 && skipBalancedAngleBrackets(tokens, openAngle) === p + 1) {
        p = openAngle - 1;
        continue;
      }
    }
    break;
  }
  return p;
}

const LHS_NON_CALL_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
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
  "if",
  "while",
  "for",
  "switch",
  "catch",
  "with",
]);

function findMatchingOpenBracketBefore(tokens: readonly CodeToken[], closeIdx: number): number {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const t = tokens[i]?.text;
    if (t === "]") depth++;
    else if (t === "[") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function findMemberChainStart(tokens: readonly CodeToken[], endIdx: number): number {
  let cur = endIdx;
  while (cur >= 0) {
    while (cur >= 0 && tokens[cur]?.text === "!") cur--;
    if (tokens[cur]?.text === "]") {
      const openB = findMatchingOpenBracketBefore(tokens, cur);
      if (openB <= 0) break;
      cur = openB - 1;
      if (tokens[cur]?.text === "?.") cur--;
      continue;
    }
    if (tokens[cur]?.text === ")") {
      const openP = findMatchingOpenParenBefore(tokens, cur);
      if (openP === -1) break;
      const prev = tokens[openP - 1];
      if (
        prev !== undefined &&
        ((prev.kind === "id" && !LHS_NON_CALL_PREFIX_KEYWORDS.has(prev.text)) ||
          prev.text === ")" ||
          prev.text === "]" ||
          prev.text === "!" ||
          prev.text === "?.")
      ) {
        cur = openP - 1;
        if (tokens[cur]?.text === "?.") cur--;
        continue;
      }
      cur = openP;
      continue;
    }
    if (cur >= 2 && (tokens[cur - 1]?.text === "." || tokens[cur - 1]?.text === "?.")) {
      cur -= 2;
      continue;
    }
    break;
  }
  return Math.max(0, cur);
}

function unwrapAssignmentTargetRight(tokens: readonly CodeToken[], idx: number): number {
  const chainStart = findMemberChainStart(tokens, idx);
  let k = idx + 1;
  while (k < tokens.length) {
    const t = tokens[k]?.text ?? "";
    // Non-null assertion `!` (not `!=` / `!==` where `=` is immediately adjacent at `pos + 1`)
    if (
      t === "!" &&
      !(tokens[k + 1]?.text === "=" && tokens[k + 1]?.pos === (tokens[k]?.pos ?? -2) + 1)
    ) {
      k++;
      continue;
    }
    if (t === "as" || t === "satisfies") {
      k++;
      let bd = 0;
      let pd = 0;
      let kd = 0;
      let ad = 0;
      while (k < tokens.length) {
        const ct = tokens[k]?.text ?? "";
        if (bd === 0 && pd === 0 && kd === 0 && ad === 0) {
          if (
            ct === ")" ||
            ct === "]" ||
            ct === "}" ||
            ct === "," ||
            ct === ";" ||
            ct === "in" ||
            ct === "of" ||
            isDirectAssignmentOrUpdateAt(tokens, k)
          ) {
            break;
          }
        }
        if (ct === "{") bd++;
        else if (ct === "}") bd = Math.max(0, bd - 1);
        else if (ct === "(") pd++;
        else if (ct === ")") pd = Math.max(0, pd - 1);
        else if (ct === "[") kd++;
        else if (ct === "]") kd = Math.max(0, kd - 1);
        else if (ct === "<" && skipBalancedAngleBrackets(tokens, k) > k) ad++;
        else if (ct === ">" && ad > 0) ad--;
        k++;
      }
      continue;
    }
    if (t === ")") {
      const openP = findMatchingOpenParenBefore(tokens, k);
      if (openP !== -1 && openP < chainStart && isPureLhsWrapperPrefix(tokens, openP, chainStart)) {
        k++;
        continue;
      }
    }
    break;
  }
  return k;
}

function isPrefixUpdateBefore(tokens: readonly CodeToken[], idx: number): boolean {
  const p = unwrapAssignmentTargetLeft(tokens, idx);
  const p1 = tokens[p]?.text;
  const p2 = tokens[p - 1]?.text;
  return (p1 === "+" && p2 === "+") || (p1 === "-" && p2 === "-");
}

export function isAssignmentOrUpdateAfter(tokens: readonly CodeToken[], idx: number): boolean {
  const afterIdx = unwrapAssignmentTargetRight(tokens, idx);
  return isDirectAssignmentOrUpdateAt(tokens, afterIdx);
}

function patternBindsIdentifier(
  tokens: readonly CodeToken[],
  openIdx: number,
  closeIdx: number,
  refName: string,
  exportedDeclIdx: number,
): boolean {
  const isObjPattern = tokens[openIdx]?.text === "{";
  let inDefaultExpr = false;
  let nestedDepth = 0;

  for (let k = openIdx + 1; k < closeIdx; k++) {
    const t = tokens[k];
    if (!t) continue;

    if (t.text === "{" || t.text === "[") {
      if (!inDefaultExpr) {
        const subClose = findMatchingIndex(tokens, k, t.text, t.text === "{" ? "}" : "]");
        if (subClose !== -1 && subClose < closeIdx) {
          // Inside `{ prop: { corr } }`, recurse into nested pattern; inside `{ [expr]: target }`, skip `[expr]`
          if (
            isObjPattern &&
            t.text === "[" &&
            (tokens[k - 1]?.text === "{" || tokens[k - 1]?.text === ",")
          ) {
            k = subClose;
            continue;
          }
          if (patternBindsIdentifier(tokens, k, subClose, refName, exportedDeclIdx)) {
            return true;
          }
          k = subClose;
          continue;
        }
      }
      nestedDepth++;
      continue;
    }
    if (t.text === "}" || t.text === "]") {
      if (nestedDepth > 0) nestedDepth--;
      continue;
    }
    if (t.text === "(") {
      nestedDepth++;
      continue;
    }
    if (t.text === ")") {
      if (nestedDepth > 0) nestedDepth--;
      continue;
    }

    if (nestedDepth === 0) {
      if (t.text === ",") {
        inDefaultExpr = false;
        continue;
      }
      if (t.text === "=" && tokens[k + 1]?.text !== "=") {
        inDefaultExpr = true;
        continue;
      }
    }

    if (inDefaultExpr || k === exportedDeclIdx) continue;
    if (t.kind !== "id" || t.text !== refName) continue;
    if (tokens[k - 1]?.text === "." || tokens[k - 1]?.text === "?.") continue;

    // In `{ corr: alias }`, `corr` is the source property key, not the bound variable
    if (isObjPattern && tokens[k + 1]?.text === ":" && tokens[k - 1]?.text !== ":") {
      continue;
    }
    return true;
  }

  return false;
}

function isBodylessSignatureParamSpan(
  tokens: readonly CodeToken[],
  _openP: number,
  closeP: number,
): boolean {
  let after = closeP + 1;
  if (tokens[after]?.text === ":") {
    after = scanFunctionReturnTypeEnd(tokens, after);
  }
  return tokens[after]?.text === ";";
}

export function isProjectionNameShadowed(
  tokens: readonly CodeToken[],
  paramSpans: ReadonlyArray<[number, number]>,
  refName: string,
  exportedDeclIdx: number,
  typeIndices?: ReadonlySet<number>,
): boolean {
  let braceDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const curText = tokens[i]?.kind === "punc" ? tokens[i]?.text : "";
    if (!typeIndices?.has(i)) {
      if (curText === "{") braceDepth++;
      else if (curText === "}" && braceDepth > 0) braceDepth--;
    }
    if (i === exportedDeclIdx) continue;
    if (typeIndices?.has(i)) continue;
    const tok = tokens[i];
    if (tok?.kind !== "id" || tok.text !== refName) continue;

    const prev = tokens[i - 1]?.text;
    const next = tokens[i + 1]?.text;

    if (prev === "." || prev === "?.") continue;

    if (prev === "function" && braceDepth === 0 && i < exportedDeclIdx) {
      const sigOpenP = skipBalancedAngleBrackets(tokens, i + 1);
      const sigCloseP =
        tokens[sigOpenP]?.text === "(" ? findMatchingIndex(tokens, sigOpenP, "(", ")") : -1;
      if (sigCloseP !== -1 && isBodylessSignatureParamSpan(tokens, sigOpenP, sigCloseP)) {
        continue;
      }
    }

    // Direct declaration (`const`, `let`, `var`, `using`, `await using`), import alias, single-arg arrow parameter, prefix/postfix update, or any `=` / `op=` assignment
    if (
      prev === "const" ||
      prev === "let" ||
      prev === "var" ||
      prev === "using" ||
      prev === "function" ||
      (prev === "*" && tokens[i - 2]?.text === "function") ||
      prev === "class" ||
      prev === "import" ||
      prev === "as" ||
      next === "=>" ||
      isPrefixUpdateBefore(tokens, i) ||
      isAssignmentOrUpdateAfter(tokens, i)
    ) {
      return true;
    }

    // Loop variable `for (corr of ...)` / `for ((corr as any) of ...)` / `for (corr in ...)` / `for await (corr of ...)`
    const afterTargetIdx = unwrapAssignmentTargetRight(tokens, i);
    const afterTargetText = tokens[afterTargetIdx]?.text;
    if (afterTargetText === "of" || afterTargetText === "in") {
      const beforeTargetIdx = unwrapAssignmentTargetLeft(tokens, i);
      if (
        tokens[beforeTargetIdx]?.text === "for" ||
        (tokens[beforeTargetIdx]?.text === "await" && tokens[beforeTargetIdx - 1]?.text === "for")
      ) {
        return true;
      }
    }

    // Parameter binding inside any runtime function/arrow/method/catch parameter list
    for (const [openP, closeP] of paramSpans) {
      if (i > openP && i < closeP) {
        if (isBodylessSignatureParamSpan(tokens, openP, closeP)) continue;
        if (prev === ":") {
          let braceDepth = 0;
          for (let k = openP + 1; k < i; k++) {
            if (tokens[k]?.kind !== "punc") continue;
            if (tokens[k]?.text === "{") braceDepth++;
            else if (tokens[k]?.text === "}") braceDepth--;
          }
          if (braceDepth > 0) return true;
        } else if (next !== ":") {
          return true;
        } else {
          let braceDepth = 0;
          for (let k = openP + 1; k < i; k++) {
            if (tokens[k]?.kind !== "punc") continue;
            if (tokens[k]?.text === "{") braceDepth++;
            else if (tokens[k]?.text === "}") braceDepth--;
          }
          if (braceDepth === 0) return true;
        }
      }
    }
  }

  // Check destructured declarations AND destructuring reassignments (`[corr] = ...`, `({ corr } = ...)`, `for ([corr] of ...)`)
  for (let i = 0; i < tokens.length; i++) {
    const opener = tokens[i]?.text;
    if (opener !== "{" && opener !== "[") continue;
    const prev = tokens[i - 1]?.text;
    // Skip member indexing `arr[i]`
    if (
      opener === "[" &&
      prev !== undefined &&
      prev !== ";" &&
      prev !== "(" &&
      prev !== "," &&
      prev !== "{" &&
      prev !== "}" &&
      prev !== "[" &&
      prev !== "=" &&
      prev !== "const" &&
      prev !== "let" &&
      prev !== "var"
    ) {
      continue;
    }
    const closer = opener === "{" ? "}" : "]";
    const closeIdx = findMatchingIndex(tokens, i, opener, closer);
    if (closeIdx === -1) continue;

    // Check if followed by `=` (or `: Type =` / `as any =` / `)`), `of`, or `in`
    let afterClose = unwrapAssignmentTargetRight(tokens, closeIdx);
    if (
      (prev === "const" || prev === "let" || prev === "var") &&
      tokens[afterClose]?.text === ":"
    ) {
      while (
        afterClose < tokens.length &&
        tokens[afterClose]?.text !== "=" &&
        tokens[afterClose]?.text !== ";"
      ) {
        afterClose++;
      }
    }
    const afterText = tokens[afterClose]?.text;
    const isDestructTarget =
      (afterText === "=" && tokens[afterClose + 1]?.text !== "=") ||
      afterText === "of" ||
      afterText === "in";
    if (!isDestructTarget) continue;

    if (patternBindsIdentifier(tokens, i, closeIdx, refName, exportedDeclIdx)) {
      return true;
    }
  }

  return false;
}
