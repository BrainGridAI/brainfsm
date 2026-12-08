import {
  type CorrelationOffenceRecord,
  InvalidMachineDefinitionError,
  MachineCorrelationError,
} from "../core/errors.js";
import { type LexResult, lexTypeScriptNonCode } from "./lex.js";
import { collectDefineMachineAliases } from "./scanner-aliases.js";
import {
  collectNonArrowFunctionBodiesAndBraces,
  collectParamListSpans,
  collectSingleAssignedCjsExports,
  findMemberChainStart,
  isAssignmentOrUpdateAfter,
  isProjectionNameShadowed,
  isPureTypeAssertionTail,
  isRealObjectOrPatternPropertyKey,
  isUnconditionalTopLevelStatementStart,
  parseExportedProjections,
} from "./scanner-projection.js";
import {
  BUILTIN_PROTOTYPE_OWNERS,
  DYNAMIC_MODULE_OR_CODE_LOADER_IDS,
  decodeCodePointEscapes,
  EXPRESSION_PREFIX_KEYWORDS,
  escapeRegExp,
  FORBIDDEN_DYNAMIC_EXEC_IDS,
  FORBIDDEN_MODULE_PROPS,
  FORBIDDEN_PROCESS_PROPS,
  FORBIDDEN_REFLECTION_STRINGS,
  GLOBAL_CONTAINER_ROOTS,
  isLikelyPathAliasSpecifier,
  isRelativeModuleSpecifier,
  SAFE_DIRECT_BRAINFSM_NAMESPACE_MEMBERS,
  stripModuleQueryAndHash,
} from "./scanner-rules.js";
import {
  type CodeToken,
  collectTypeTokenIndices,
  findMatchingIndex,
  isArrowStatementEndToken,
  isEqualityOperatorEndingAt,
  isEqualityOperatorStartingAt,
  skipBalancedAngleBrackets,
  tokenizeCleanCode,
  tokenStringValue,
} from "./scanner-tokens.js";
import {
  type EnclosingSelfPackage,
  loadNearestTsConfigPaths,
  probeAllModuleFileCandidates,
  resolveOwnBrainfsmPackageRoot,
  resolvePathAliasOrSubpathSpecifier,
} from "./scanner-tsconfig.js";

export interface CorrelatedMachinesOptions {
  /** Root directory to scan recursively (Node.js >= 22). */
  readonly rootDir: string;
  /** Optional relative path substrings or extensions to include (defaults to `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`). */
  readonly include?: readonly string[] | undefined;
  /** Optional directory or path segments to exclude (defaults to `node_modules`, `.git`, `__tests__`, `*.d.ts`, `*.test.*`, `*.spec.*`). */
  readonly exclude?: readonly string[] | undefined;
}

export interface CorrelatedMachinesSummary {
  readonly checkedFiles: number;
  readonly checkedMachines: number;
}

export interface CorrelatedMachinesScanReport {
  readonly checkedMachines: number;
  readonly offences: readonly CorrelationOffenceRecord[];
}

interface InternalCorrelatedMachinesScanReport extends CorrelatedMachinesScanReport {
  readonly localModuleSpecifiers?: readonly string[] | undefined;
  readonly bareModuleSpecifiers?: readonly string[] | undefined;
}

interface ConfigCorrelateInspection {
  readonly machineName: string;
  readonly correlateRef: string | null;
  readonly errorReason: string | null;
}

const VALID_MACHINE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "name",
  "context",
  "events",
  "initial",
  "terminal",
  "transitions",
  "shared",
  "correlate",
]);

const SAFE_BUILTIN_PROTO_METHODS: Readonly<Record<string, ReadonlySet<string>>> = {
  Object: new Set([
    "hasOwnProperty",
    "propertyIsEnumerable",
    "isPrototypeOf",
    "toString",
    "toLocaleString",
  ]),
  Function: new Set(["toString", "call", "apply", "bind"]),
  Array: new Set([
    "slice",
    "concat",
    "indexOf",
    "includes",
    "forEach",
    "map",
    "filter",
    "some",
    "every",
    "join",
    "toString",
  ]),
  WeakSet: new Set(["has", "add", "delete"]),
  WeakMap: new Set(["has", "get", "set", "delete"]),
  Set: new Set(["has", "add", "delete", "clear", "forEach", "keys", "values", "entries"]),
  Map: new Set(["has", "get", "set", "delete", "clear", "forEach", "keys", "values", "entries"]),
  Promise: new Set(["then", "catch", "finally"]),
};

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

function isTopLevelEagerDefineMachineCall(
  tokens: readonly CodeToken[],
  openParenIdx: number,
  typeIndices?: ReadonlySet<number>,
): boolean {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < openParenIdx; i++) {
    const t = tokens[i]?.text;
    if (t === "{") braceDepth++;
    else if (t === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (t === "(") parenDepth++;
    else if (t === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (t === "[") bracketDepth++;
    else if (t === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (
      (t === "await" || t === "yield") &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      return false;
    }
  }
  if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
    return false;
  }

  // Walk backwards across the callee (`defineMachine`, `ns.defineMachine`, `(0, ns.defineMachine)`)
  const calleeStart = findMemberChainStart(tokens, openParenIdx - 1);
  const cur = calleeStart - 1;
  if (cur < 0) return true;
  if (tokens[cur]?.text !== "=") {
    return isUnconditionalTopLevelStatementStart(tokens, calleeStart, typeIndices);
  }

  // Walk backwards across one or more plain `=` LHS assignments (`id =`, `exports.m =`, `const m: T =`)
  let eqIdx = cur;
  while (eqIdx >= 0 && tokens[eqIdx]?.text === "=") {
    const beforeEq = tokens[eqIdx - 1]?.text;
    // Reject `==`, `!=`, `<=`, `>=`, and all compound/logical assignments (`||=`, `&&=`, `??=`, `+=`, etc.)
    if (beforeEq !== undefined && "=!<>&|?+-*/%^".includes(beforeEq)) {
      return false;
    }
    let lhs = eqIdx - 1;
    let pd = 0;
    let bd = 0;
    let kd = 0;
    let ad = 0;
    let stmtStart = -1;
    while (lhs >= 0) {
      const lt = tokens[lhs]?.text ?? "";
      if (lt === ")") pd++;
      else if (lt === "(") {
        if (pd === 0) return false;
        pd--;
      } else if (lt === "}") bd++;
      else if (lt === "{") {
        if (bd === 0) return false;
        bd--;
      } else if (lt === "]") kd++;
      else if (lt === "[") {
        if (kd === 0) return false;
        kd--;
      } else if (lt === ">" && pd === 0 && bd === 0 && kd === 0) {
        ad++;
      } else if (lt === "<" && ad > 0) {
        ad--;
      } else if (pd === 0 && bd === 0 && kd === 0 && ad === 0) {
        if (
          lt === "=>" ||
          lt === "?" ||
          lt === "&" ||
          lt === "|" ||
          lt === "^" ||
          lt === "," ||
          lt === "return" ||
          lt === "yield" ||
          lt === "await"
        ) {
          return false;
        }
        if (lt === "=") {
          // Chained assignment `exports.a = exports.b = defineMachine(...)`
          eqIdx = lhs;
          stmtStart = -2;
          break;
        }
        if (lt === "const" || lt === "let" || lt === "var") {
          stmtStart = tokens[lhs - 1]?.text === "export" ? lhs - 1 : lhs;
          break;
        }
        if (
          tokens[lhs]?.kind === "id" &&
          tokens[lhs - 1]?.text !== "." &&
          tokens[lhs - 1]?.text !== "?." &&
          tokens[lhs - 1]?.text !== ":" &&
          tokens[lhs + 1]?.text !== ":"
        ) {
          // Check if preceded by `const`/`let`/`var` (`const m: MachineType = ...` continues walking left across `: Type`)
          stmtStart = lhs;
          const prevBeforeId = tokens[lhs - 1]?.text;
          if (prevBeforeId !== "const" && prevBeforeId !== "let" && prevBeforeId !== "var") {
            break;
          }
        }
      }
      lhs--;
    }
    if (stmtStart === -2) continue;
    if (stmtStart < 0) return false;
    return isUnconditionalTopLevelStatementStart(tokens, stmtStart, typeIndices);
  }
  return false;
}

function findDeclaredParamBindingIndex(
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
      // Ignore destructuring property source keys `{ module: m }` (whereas `{ m: module }` and `{ module }` ARE bindings)
      if (topKind === "{" && tokens[p + 1]?.text === ":" && tokens[p - 1]?.text !== ":") {
        continue;
      }
      return p;
    }
  }
  return -1;
}

const CONCISE_ARROW_CONTINUATION_PREV = new Set([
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

function doesTokenForceLineContinuation(tokens: readonly CodeToken[], prevIdx: number): boolean {
  const prevTok = tokens[prevIdx];
  if (!prevTok) return false;
  const pt = prevTok.text;
  if (pt === "+" || pt === "-") {
    // Postfix `++` / `--` ends an expression and allows ASI on the next line
    const prev2Tok = tokens[prevIdx - 1];
    if (prev2Tok?.text === pt && prev2Tok.pos + 1 === prevTok.pos) {
      return false;
    }
    return true;
  }
  if (pt === "!") {
    // Postfix TS non-null `expr!` ends an expression; unary `!` continues onto next line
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
  return CONCISE_ARROW_CONTINUATION_PREV.has(pt);
}

function findParamBodyRange(
  tokens: readonly CodeToken[],
  closeP: number,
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
        !doesTokenForceLineContinuation(tokens, bEnd - 1)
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

function inspectConfigObjectTokens(
  tokens: readonly CodeToken[],
  openBraceIdx: number,
  closeBraceIdx: number,
  cjsSingleExports?: ReadonlyMap<string, number>,
): ConfigCorrelateInspection {
  let machineName = "<anonymous>";
  let correlateRef: string | null = null;
  let errorReason: string | null = null;
  let correlateCount = 0;

  const entries: CodeToken[][] = [];
  let current: CodeToken[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = openBraceIdx + 1; i < closeBraceIdx; i++) {
    const tok = tokens[i];
    if (!tok) continue;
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

  for (const entry of entries) {
    const first = entry[0];
    if (!first) continue;

    if (first.kind === "punc" && first.text === "...") {
      errorReason = "config spread refused in defineMachine({...}) config";
      continue;
    }

    if (first.text === "[") {
      errorReason = "computed property key refused in defineMachine({...}) config";
      continue;
    }

    if (
      first.text === "*" ||
      ((first.text === "get" || first.text === "set" || first.text === "async") &&
        entry[1] !== undefined &&
        entry[1].text !== ":")
    ) {
      let keyIdx = 1;
      if (first.text === "async" && entry[keyIdx]?.text === "*") {
        keyIdx++;
      }
      const maybeKeyTok = entry[keyIdx];
      if (maybeKeyTok?.text === "[") {
        errorReason = "computed property key refused in defineMachine({...}) config";
        correlateRef = null;
        continue;
      }
      const maybeKey = tokenStringValue(maybeKeyTok);
      if (maybeKey === "correlate") {
        correlateCount++;
        correlateRef = null;
        errorReason =
          correlateCount > 1
            ? "duplicate correlate key in defineMachine({...}) config"
            : "getter/setter/method on correlate refused; reference a named exported projection";
      } else {
        errorReason = "getter/setter/method refused on top-level defineMachine({...}) config";
      }
      continue;
    }

    if ((first.kind === "id" || first.kind === "str") && entry[1]?.text === ":") {
      const firstKey = tokenStringValue(first);
      if (!VALID_MACHINE_CONFIG_KEYS.has(firstKey)) {
        errorReason ??= `unknown property key "${firstKey}" refused in defineMachine({...}) config`;
        continue;
      }
      if (firstKey === "name" && entry[2]?.kind === "str") {
        machineName = tokenStringValue(entry[2]);
      }
      if (firstKey === "correlate") {
        correlateCount++;
        if (correlateCount > 1) {
          correlateRef = null;
          errorReason = "duplicate correlate key in defineMachine({...}) config";
          continue;
        }
        const valTokens = entry.slice(2);
        if (valTokens.length === 1 && valTokens[0]?.kind === "id") {
          const ref = valTokens[0].text;
          if (ref === "undefined" || ref === "null") {
            errorReason = `correlate: ${ref} refused; reference a named exported projection`;
          } else {
            correlateRef = ref;
          }
        } else if (
          cjsSingleExports !== undefined &&
          valTokens.length === 3 &&
          valTokens[0]?.text === "exports" &&
          valTokens[1]?.text === "." &&
          valTokens[2]?.kind === "id" &&
          (cjsSingleExports.get(valTokens[2].text) ?? Number.POSITIVE_INFINITY) < openBraceIdx
        ) {
          correlateRef = valTokens[2].text;
        } else if (
          cjsSingleExports !== undefined &&
          valTokens.length === 5 &&
          valTokens[0]?.text === "module" &&
          valTokens[1]?.text === "." &&
          valTokens[2]?.text === "exports" &&
          valTokens[3]?.text === "." &&
          valTokens[4]?.kind === "id" &&
          (cjsSingleExports.get(valTokens[4].text) ?? Number.POSITIVE_INFINITY) < openBraceIdx
        ) {
          correlateRef = valTokens[4].text;
        } else {
          errorReason =
            "inline or non-identifier correlate expression refused; reference an in-file exported projection";
        }
      }
      continue;
    }

    if (first.kind === "id" || first.kind === "str") {
      const firstKey = tokenStringValue(first);
      if (firstKey === "correlate") {
        correlateCount++;
        if (correlateCount > 1) {
          correlateRef = null;
          errorReason = "duplicate correlate key in defineMachine({...}) config";
          continue;
        }
        if (first.kind === "id" && entry.length === 1) {
          correlateRef = "correlate";
        } else {
          correlateRef = null;
          errorReason =
            "method shorthand on correlate refused; reference a named exported projection";
        }
      } else if (entry[1]?.text === "(" || entry[1]?.text === "<") {
        errorReason = "getter/setter/method refused on top-level defineMachine({...}) config";
      } else if (
        first.kind !== "id" ||
        entry.length !== 1 ||
        !VALID_MACHINE_CONFIG_KEYS.has(firstKey)
      ) {
        errorReason ??= `unknown property key "${firstKey}" refused in defineMachine({...}) config`;
      }
      continue;
    }

    errorReason ??= "unsupported property key refused in defineMachine({...}) config";
  }

  return { machineName, correlateRef, errorReason };
}

function isSimpleSymbolKey(
  tokens: readonly CodeToken[],
  openB: number,
  closeB: number,
  safeSymbolConstNames: ReadonlySet<string>,
): boolean {
  if (
    closeB === openB + 2 &&
    tokens[openB + 1]?.kind === "id" &&
    safeSymbolConstNames.has(tokens[openB + 1]?.text ?? "")
  ) {
    return true;
  }
  if (
    closeB === openB + 4 &&
    tokens[openB + 1]?.text === "Symbol" &&
    tokens[openB + 2]?.text === "." &&
    tokens[openB + 3]?.kind === "id"
  ) {
    return true;
  }
  if (
    closeB === openB + 7 &&
    tokens[openB + 1]?.text === "Symbol" &&
    tokens[openB + 2]?.text === "." &&
    tokens[openB + 3]?.text === "for" &&
    tokens[openB + 4]?.text === "(" &&
    tokens[openB + 5]?.kind === "str" &&
    tokenStringValue(tokens[openB + 5]) !== "brainfsm.internal" &&
    tokens[openB + 6]?.text === ")"
  ) {
    return true;
  }
  return false;
}

function isSimpleNumericIndex(
  tokens: readonly CodeToken[],
  openB: number,
  closeB: number,
): boolean {
  return closeB === openB + 2 && tokens[openB + 1]?.kind === "num";
}

function bracketContainsSuspiciousKeyExpr(
  tokens: readonly CodeToken[],
  openB: number,
  closeB: number,
  strictSingleSideConcat: boolean,
): boolean {
  for (let k = openB + 1; k < closeB; k++) {
    const kt = tokens[k];
    if (!kt) continue;
    // Adjacent string literal concatenation `"define" + "Machine"` or `"con" + "structor"` inside `[...]`
    if (kt.text === "+" && tokens[k - 1]?.kind === "str" && tokens[k + 1]?.kind === "str") {
      return true;
    }
    if (
      strictSingleSideConcat &&
      kt.text === "+" &&
      (tokens[k - 1]?.kind === "str" || tokens[k + 1]?.kind === "str")
    ) {
      return true;
    }
    if (kt.kind === "str") {
      const sv = tokenStringValue(kt);
      if (sv === "defineMachine" || FORBIDDEN_REFLECTION_STRINGS.has(sv)) {
        return true;
      }
    }
    if (
      kt.kind === "id" &&
      (kt.text === "atob" ||
        kt.text === "fromCharCode" ||
        kt.text === "fromCodePoint" ||
        kt.text === "eval" ||
        kt.text === "Function")
    ) {
      return true;
    }
  }
  return false;
}

function isUnaliasedGlobalThisBase(
  tokens: readonly CodeToken[],
  openBracketIdx: number,
  typeIndices: ReadonlySet<number>,
): boolean {
  let b = openBracketIdx - 1;
  if (tokens[b]?.text === "?.") b--;
  while (b >= 0 && tokens[b]?.text === "!") b--;
  if (
    tokens[b]?.text === "globalThis" &&
    tokens[b - 1]?.text !== "." &&
    tokens[b - 1]?.text !== "?."
  ) {
    return true;
  }
  if (tokens[b]?.text === ")") {
    let pd = 1;
    let openP = b - 1;
    while (openP >= 0 && pd > 0) {
      if (tokens[openP]?.text === ")") pd++;
      else if (tokens[openP]?.text === "(") pd--;
      openP--;
    }
    const groupOpen = openP + 1;
    const prevBeforeGroup = tokens[groupOpen - 1];
    if (
      prevBeforeGroup?.kind === "id" &&
      prevBeforeGroup.text !== "return" &&
      prevBeforeGroup.text !== "throw" &&
      prevBeforeGroup.text !== "typeof" &&
      prevBeforeGroup.text !== "void"
    ) {
      return false;
    }
    if (tokens[groupOpen + 1]?.text !== "globalThis") return false;
    for (let m = groupOpen + 2; m < b; m++) {
      const mt = tokens[m]?.text;
      if (mt !== "as" && mt !== "satisfies" && mt !== "!" && !typeIndices.has(m)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function inspectComputedBracketBase(
  tokens: readonly CodeToken[],
  openBracketIdx: number,
  taintedSets: {
    readonly directNames: ReadonlySet<string>;
    readonly namespaceNames: ReadonlySet<string>;
    readonly starNamespaceNames: ReadonlySet<string>;
    readonly defaultImportNames: ReadonlySet<string>;
    readonly globalContainerAliases: ReadonlySet<string>;
    readonly shadowedGlobalTokenIndices: ReadonlySet<number>;
    readonly localFunctionNames: ReadonlySet<string>;
  },
  closeBracketIdx: number,
): string | null {
  let b = openBracketIdx - 1;
  if (tokens[b]?.text === "?.") b--;
  while (b >= 0 && tokens[b]?.text === "!") b--;

  // Unwrap parenthesized expression `(expr)[key]`
  if (tokens[b]?.text === ")") {
    let pd = 1;
    let openP = b - 1;
    while (openP >= 0 && pd > 0) {
      if (tokens[openP]?.text === ")") pd++;
      else if (tokens[openP]?.text === "(") pd--;
      openP--;
    }
    const groupOpen = openP + 1;
    const prevBeforeGroup = tokens[groupOpen - 1];
    const isCallResult =
      prevBeforeGroup?.kind === "id" &&
      prevBeforeGroup.text !== "return" &&
      prevBeforeGroup.text !== "throw" &&
      prevBeforeGroup.text !== "typeof" &&
      prevBeforeGroup.text !== "void";
    if (isCallResult) {
      if (prevBeforeGroup.text === "require" || prevBeforeGroup.text === "import") {
        return `computed bracket access on ${prevBeforeGroup.text}(...) refused`;
      }
      return null;
    }
    if (groupOpen + 2 === b) {
      const single = tokens[groupOpen + 1];
      if (
        single !== undefined &&
        (single.kind === "num" || single.text === "true" || single.text === "false")
      ) {
        return "computed bracket access on primitive literal refused";
      }
    }
    // Check inside `(...)`: arrow function `(() => {})[k]`, `function () {}[k]`, or tainted identifier `(ns as any)[k]`
    for (let m = groupOpen + 1; m < b; m++) {
      const mt = tokens[m];
      if (!mt) continue;
      if (mt.text === "=>" || mt.text === "function") {
        return "computed bracket access on inline function expression refused";
      }
      if (mt.kind === "id" && !taintedSets.shadowedGlobalTokenIndices.has(m)) {
        if (
          taintedSets.directNames.has(mt.text) ||
          taintedSets.namespaceNames.has(mt.text) ||
          taintedSets.starNamespaceNames.has(mt.text) ||
          taintedSets.globalContainerAliases.has(mt.text) ||
          GLOBAL_CONTAINER_ROOTS.has(mt.text)
        ) {
          return `computed bracket access on "${mt.text}" refused`;
        }
        if (
          (taintedSets.defaultImportNames.has(mt.text) ||
            taintedSets.localFunctionNames.has(mt.text)) &&
          (tokens[closeBracketIdx + 1]?.text === "(" ||
            (tokens[closeBracketIdx + 1]?.text === "?." &&
              tokens[closeBracketIdx + 2]?.text === "("))
        ) {
          return `computed bracket call on "${mt.text}" refused`;
        }
      }
    }
    return null;
  }

  if (tokens[b]?.kind === "num") {
    return "computed bracket access on numeric literal refused";
  }

  // `process[k]` vs `process.env[k]` and `import.meta[k]` vs `import.meta.env[k]`
  if (tokens[b]?.kind === "id") {
    const baseName = tokens[b]?.text ?? "";
    const prevDot = tokens[b - 1]?.text;
    if (prevDot === "." || prevDot === "?.") {
      const objTok = tokens[b - 2]?.text;
      // Allow `process.env[k]` and `import.meta.env[k]`
      if (baseName === "env" && (objTok === "process" || objTok === "meta")) {
        return null;
      }
      // Refuse `import.meta[k]` or `module.exports[k]`
      if (baseName === "meta" && objTok === "import") {
        return "computed bracket access on import.meta refused";
      }
      if (baseName === "exports" && objTok === "module") {
        return "computed bracket access on module.exports refused";
      }
      return null;
    }

    if (
      taintedSets.directNames.has(baseName) ||
      taintedSets.namespaceNames.has(baseName) ||
      taintedSets.starNamespaceNames.has(baseName)
    ) {
      return `computed bracket access on module binding "${baseName}" refused`;
    }
    if (
      (taintedSets.defaultImportNames.has(baseName) ||
        taintedSets.localFunctionNames.has(baseName)) &&
      (tokens[closeBracketIdx + 1]?.text === "(" ||
        (tokens[closeBracketIdx + 1]?.text === "?." && tokens[closeBracketIdx + 2]?.text === "("))
    ) {
      return `computed bracket call on "${baseName}" refused`;
    }
    if (
      !taintedSets.shadowedGlobalTokenIndices.has(b) &&
      (taintedSets.globalContainerAliases.has(baseName) ||
        GLOBAL_CONTAINER_ROOTS.has(baseName) ||
        baseName === "process")
    ) {
      return `computed bracket access on "${baseName}" refused`;
    }
  }

  return null;
}

function mergeDualScanReports(
  file: string,
  resA: InternalCorrelatedMachinesScanReport,
  resB: InternalCorrelatedMachinesScanReport,
  parityReason: string,
): InternalCorrelatedMachinesScanReport {
  const seenOffenceKeys = new Set<string>();
  const mergedOffences: CorrelationOffenceRecord[] = [];
  for (const off of [...resA.offences, ...resB.offences]) {
    const k = `${off.file}\0${off.machineName}\0${off.reason}`;
    if (!seenOffenceKeys.has(k)) {
      seenOffenceKeys.add(k);
      mergedOffences.push(off);
    }
  }
  const mergedLocal = Array.from(
    new Set([...(resA.localModuleSpecifiers ?? []), ...(resB.localModuleSpecifiers ?? [])]),
  );
  const mergedBare = Array.from(
    new Set([...(resA.bareModuleSpecifiers ?? []), ...(resB.bareModuleSpecifiers ?? [])]),
  );
  if (resA.checkedMachines !== resB.checkedMachines && mergedOffences.length === 0) {
    mergedOffences.push({
      file,
      machineName: "<lexer-parity>",
      reason: parityReason,
    });
  }
  return {
    checkedMachines: Math.max(resA.checkedMachines, resB.checkedMachines),
    offences: mergedOffences,
    localModuleSpecifiers: mergedLocal,
    bareModuleSpecifiers: mergedBare,
  };
}

function scanCorrelatedMachinesInSourceWithCjsMode(
  file: string,
  source: string,
  cjs: boolean,
  knownMachineSpecifiers?: ReadonlySet<string>,
  directBrainfsmSpecifiers?: ReadonlySet<string>,
  disableCjsExportsTrust = false,
  skipLexicalSelfRequire = false,
): InternalCorrelatedMachinesScanReport {
  const isJsOnlyFile = !/\.(?:[cm]?ts|tsx)$/i.test(file);
  const isNonStandardExt = !/\.(?:[cm]?[jt]sx?)$/i.test(file);
  const isAmbiguousJsxExt = /\.(?:cjs|mjs|js)$/i.test(file) || isNonStandardExt;
  const htmlComments = /\.(?:cjs|cts|js|jsx)$/i.test(file) || isNonStandardExt;

  if (isAmbiguousJsxExt && source.includes("<")) {
    const lexNoJsx = lexTypeScriptNonCode(source, {
      jsx: false,
      htmlComments,
      ts: false,
      cjs,
    });
    const lexWithJsx = lexTypeScriptNonCode(source, {
      jsx: true,
      htmlComments,
      ts: false,
      cjs,
    });
    if (!lexNoJsx.ok && !lexWithJsx.ok) {
      return scanLexedCorrelatedMachines(
        file,
        source,
        lexNoJsx,
        knownMachineSpecifiers,
        false,
        directBrainfsmSpecifiers,
        disableCjsExportsTrust,
        skipLexicalSelfRequire,
      );
    }
    if (!lexNoJsx.ok && lexWithJsx.ok) {
      return scanLexedCorrelatedMachines(
        file,
        source,
        lexWithJsx,
        knownMachineSpecifiers,
        false,
        directBrainfsmSpecifiers,
        disableCjsExportsTrust,
        skipLexicalSelfRequire,
      );
    }
    if (lexNoJsx.ok && !lexWithJsx.ok) {
      const withJsxErr = lexWithJsx.error ?? "";
      if (!withJsxErr.includes("JSX")) {
        return scanLexedCorrelatedMachines(
          file,
          source,
          lexWithJsx,
          knownMachineSpecifiers,
          false,
          directBrainfsmSpecifiers,
          disableCjsExportsTrust,
          skipLexicalSelfRequire,
        );
      }
      return scanLexedCorrelatedMachines(
        file,
        source,
        lexNoJsx,
        knownMachineSpecifiers,
        true,
        directBrainfsmSpecifiers,
        disableCjsExportsTrust,
        skipLexicalSelfRequire,
      );
    }
    if (lexNoJsx.code === lexWithJsx.code) {
      return scanLexedCorrelatedMachines(
        file,
        source,
        lexNoJsx,
        knownMachineSpecifiers,
        false,
        directBrainfsmSpecifiers,
        disableCjsExportsTrust,
        skipLexicalSelfRequire,
      );
    }
    const resNoJsx = scanLexedCorrelatedMachines(
      file,
      source,
      lexNoJsx,
      knownMachineSpecifiers,
      false,
      directBrainfsmSpecifiers,
      disableCjsExportsTrust,
      skipLexicalSelfRequire,
    );
    const resWithJsx = scanLexedCorrelatedMachines(
      file,
      source,
      lexWithJsx,
      knownMachineSpecifiers,
      false,
      directBrainfsmSpecifiers,
      disableCjsExportsTrust,
      skipLexicalSelfRequire,
    );
    return mergeDualScanReports(
      file,
      resNoJsx,
      resWithJsx,
      "ambiguous JS/JSX syntax produced divergent machine counts across parse modes",
    );
  }

  const lexed = lexTypeScriptNonCode(source, {
    jsx: /\.[jt]sx$/i.test(file),
    htmlComments,
    ts: !isJsOnlyFile,
    cjs,
  });
  return scanLexedCorrelatedMachines(
    file,
    source,
    lexed,
    knownMachineSpecifiers,
    false,
    directBrainfsmSpecifiers,
    disableCjsExportsTrust,
    skipLexicalSelfRequire,
  );
}

function scanCorrelatedMachinesInSourceInternal(
  file: string,
  source: string,
  knownMachineSpecifiers?: ReadonlySet<string>,
  directBrainfsmSpecifiers?: ReadonlySet<string>,
  disableCjsExportsTrust = false,
  skipLexicalSelfRequire = false,
): InternalCorrelatedMachinesScanReport {
  const isNonStandardExt = !/\.(?:[cm]?[jt]sx?)$/i.test(file);
  const cjs = /\.(?:cjs|cts)$/i.test(file) || isNonStandardExt;
  const primary = scanCorrelatedMachinesInSourceWithCjsMode(
    file,
    source,
    cjs,
    knownMachineSpecifiers,
    directBrainfsmSpecifiers,
    disableCjsExportsTrust,
    skipLexicalSelfRequire,
  );

  // `.ts`, `.tsx`, `.js`, and `.jsx` files without explicit `.mjs`/`.mts` extension can execute under
  // Script/CommonJS goal (`module: "commonjs"` or package without `"type": "module"`), where top-level
  // `await` followed by `/` is parsed as division on identifier `await` rather than an AwaitExpression + RegExp.
  if (!cjs && !/\.(?:mjs|mts)$/i.test(file) && /\bawait\b/.test(source) && source.includes("/")) {
    const isJsOnlyFile = !/\.(?:[cm]?ts|tsx)$/i.test(file);
    const htmlComments = /\.(?:cjs|cts|js|jsx)$/i.test(file) || isNonStandardExt;
    const jsx = /\.[jt]sx$/i.test(file);
    const lexEsm = lexTypeScriptNonCode(source, {
      jsx,
      htmlComments,
      ts: !isJsOnlyFile,
      cjs: false,
    });
    const lexScript = lexTypeScriptNonCode(source, {
      jsx,
      htmlComments,
      ts: !isJsOnlyFile,
      cjs: true,
    });
    if (!lexEsm.ok || !lexScript.ok || lexEsm.code !== lexScript.code) {
      const scriptRes = scanCorrelatedMachinesInSourceWithCjsMode(
        file,
        source,
        true,
        knownMachineSpecifiers,
        directBrainfsmSpecifiers,
        disableCjsExportsTrust,
        skipLexicalSelfRequire,
      );
      return mergeDualScanReports(
        file,
        primary,
        scriptRes,
        'ambiguous top-level "await / ..." produced divergent module vs script parse modes',
      );
    }
  }

  return primary;
}

interface CompiledParityPatterns {
  readonly suspiciousRegexTokenPattern: RegExp;
  readonly suspiciousSpanPattern: RegExp;
  readonly suspiciousJsxTagPattern: RegExp;
  readonly stringMachineConfigPattern: RegExp;
}

const PARITY_PATTERN_CACHE = new Map<string, CompiledParityPatterns>();

function getCompiledParityPatterns(directAlt: string, nsAlt: string): CompiledParityPatterns {
  const cacheKey = `${directAlt}\0${nsAlt}`;
  const cached = PARITY_PATTERN_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const wsCommentAtom = "(?:\\s+|\\/\\*(?:[^*]|\\*(?!\\/))*\\*\\/|\\/\\/[^\\r\\n]*)";
  const wsOrComment = `(?:${wsCommentAtom})*`;
  const wsOrCloseParens = `(?:${wsCommentAtom}|\\))*`;
  const wsOrOpenParens = `(?:${wsCommentAtom}|\\()*`;
  const callPrefixDecorators = `(?:${wsCommentAtom}|!|\\?\\.|<[^>]*>|\\)|\\()*`;

  const suspiciousSpanRegexParts = [`(?:${directAlt})${callPrefixDecorators}\\(`];
  const stringMachineConfigParts = [
    `(?:${directAlt})${callPrefixDecorators}\\(${wsOrOpenParens}\\{`,
  ];
  if (nsAlt.length > 0) {
    suspiciousSpanRegexParts.push(`(?:${nsAlt})${wsOrCloseParens}(?:!)?(?:\\.|\\?\\.|\\[)`);
    stringMachineConfigParts.push(
      `(?:${nsAlt})${wsOrCloseParens}(?:!)?(?:\\.|\\?\\.|\\[)[\\s\\S]{0,64}?defineMachine${callPrefixDecorators}\\(${wsOrOpenParens}\\{`,
    );
  }
  const suspiciousRegexParts = [
    ...suspiciousSpanRegexParts,
    `(?:=|[,:(]|=>|\\breturn)\\s*(?:${directAlt})(?![\\w$])`,
  ];
  if (nsAlt.length > 0) {
    suspiciousRegexParts.push(`(?:=|[,:(]|=>|\\breturn)\\s*(?:${nsAlt})(?![\\w$])`);
  }
  const suspiciousJsxTagParts = [`<${wsOrComment}(?:${directAlt})(?![\\w$])`];
  if (nsAlt.length > 0) {
    suspiciousJsxTagParts.push(`<${wsOrComment}(?:${nsAlt})${wsOrComment}\\.`);
  }

  const built: CompiledParityPatterns = {
    suspiciousRegexTokenPattern: new RegExp(`(?:${suspiciousRegexParts.join("|")})`),
    suspiciousSpanPattern: new RegExp(`(?<![\\w$])(?:${suspiciousSpanRegexParts.join("|")})`),
    suspiciousJsxTagPattern: new RegExp(`(?:${suspiciousJsxTagParts.join("|")})`),
    stringMachineConfigPattern: new RegExp(`(?<![\\w$])(?:${stringMachineConfigParts.join("|")})`),
  };
  if (PARITY_PATTERN_CACHE.size >= 256) {
    const oldestKey = PARITY_PATTERN_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      PARITY_PATTERN_CACHE.delete(oldestKey);
    }
  }
  PARITY_PATTERN_CACHE.set(cacheKey, built);
  return built;
}

function scanLexedCorrelatedMachines(
  file: string,
  source: string,
  lexed: LexResult,
  knownMachineSpecifiers?: ReadonlySet<string>,
  checkCommentsForHiddenMachine = false,
  directBrainfsmSpecifiers?: ReadonlySet<string>,
  disableCjsExportsTrust = false,
  skipLexicalSelfRequire = false,
): InternalCorrelatedMachinesScanReport {
  const offences: CorrelationOffenceRecord[] = [];
  let checkedMachines = 0;

  if (!lexed.ok) {
    return {
      checkedMachines: 0,
      offences: [
        {
          file,
          machineName: "<lexer>",
          reason: lexed.error ?? "unterminated literal or comment",
        },
      ],
    };
  }

  const isJsOnlyFile = !/\.(?:[cm]?ts|tsx)$/i.test(file);
  const tokens = tokenizeCleanCode(lexed.code, lexed.stringLiterals, lexed.spans);
  const paramSpans = collectParamListSpans(tokens, lexed.code, isJsOnlyFile);
  const typeIndices = isJsOnlyFile
    ? new Set<number>()
    : collectTypeTokenIndices(tokens, lexed.code, paramSpans);
  const aliases = collectDefineMachineAliases(tokens, typeIndices, {
    filePath: file,
    skipLexicalSelfRequire,
    knownMachineSpecifiers,
    directBrainfsmSpecifiers,
  });

  for (const reason of aliases.evasionReasons) {
    offences.push({
      file,
      machineName: "<module-evasion>",
      reason,
    });
  }

  const hasMachineImport =
    aliases.namespaceNames.size > 0 ||
    Array.from(aliases.directNames).some((name) => name !== "defineMachine") ||
    tokens.some(
      (tok) =>
        (tok.kind === "id" && tok.text === "defineMachine") ||
        (tok.kind === "str" &&
          (tokenStringValue(tok) === "brainfsm" || tokenStringValue(tok).startsWith("brainfsm/"))),
    );

  // Lexer/tokenizer parity check:
  // Ensure mis-lexed regex/JSX-text or literal machine invocations (`defineMachine({`) cannot hide a machine definition,
  // while permitting ordinary human documentation strings (`"Use defineMachine() to declare machines"`).
  const directAlt = Array.from(aliases.directNames, escapeRegExp).join("|");
  const nsAlt = Array.from(aliases.namespaceNames, escapeRegExp).join("|");
  const {
    suspiciousRegexTokenPattern,
    suspiciousSpanPattern,
    suspiciousJsxTagPattern,
    stringMachineConfigPattern,
  } = getCompiledParityPatterns(directAlt, nsAlt);

  for (const span of lexed.spans) {
    // Unconditional pre-`hasMachineImport` check so symbol forgery is caught even without importing brainfsm
    if (span.kind === "string" || span.kind === "template") {
      const rawSlice = source.slice(span.start, span.end);
      const decodedSlice = decodeCodePointEscapes(rawSlice);
      if (rawSlice.includes("brainfsm.internal") || decodedSlice.includes("brainfsm.internal")) {
        offences.push({
          file,
          machineName: "<symbol-forgery>",
          reason: 'forging internal machine symbol "brainfsm.internal" is refused',
        });
        break;
      }
    }
    if (span.kind === "regex") {
      const rawSlice = source.slice(span.start, span.end);
      const decodedSlice = decodeCodePointEscapes(rawSlice);
      if (
        stringMachineConfigPattern.test(rawSlice) ||
        stringMachineConfigPattern.test(decodedSlice) ||
        (hasMachineImport &&
          (suspiciousRegexTokenPattern.test(rawSlice) ||
            suspiciousRegexTokenPattern.test(decodedSlice)))
      ) {
        offences.push({
          file,
          machineName: "<lexer-parity>",
          reason:
            "defineMachine or module namespace token found inside regex span (refusing ambiguous syntax)",
        });
        break;
      }
    }
    if (!hasMachineImport) continue;
    if (span.kind === "jsx-text") {
      const rawSlice = source.slice(span.start, span.end);
      const decodedSlice = decodeCodePointEscapes(rawSlice);
      if (
        suspiciousSpanPattern.test(rawSlice) ||
        suspiciousSpanPattern.test(decodedSlice) ||
        suspiciousJsxTagPattern.test(rawSlice) ||
        suspiciousJsxTagPattern.test(decodedSlice)
      ) {
        offences.push({
          file,
          machineName: "<lexer-parity>",
          reason: `defineMachine or module namespace token found inside ${span.kind} span (refusing ambiguous syntax)`,
        });
        break;
      }
    } else if (span.kind === "string" || span.kind === "template") {
      const rawSlice = source.slice(span.start, span.end);
      const decodedSlice = decodeCodePointEscapes(rawSlice);
      let precededBySameLineSlash = false;
      for (let backIdx = span.start - 1; backIdx >= 0; backIdx--) {
        const bc = lexed.code[backIdx] ?? "";
        if (bc === "\n" || bc === "\r" || bc === ";") break;
        if (bc === "/") {
          precededBySameLineSlash = true;
          break;
        }
      }
      if (
        stringMachineConfigPattern.test(rawSlice) ||
        stringMachineConfigPattern.test(decodedSlice) ||
        ((checkCommentsForHiddenMachine || precededBySameLineSlash) &&
          (suspiciousSpanPattern.test(rawSlice) || suspiciousSpanPattern.test(decodedSlice)))
      ) {
        offences.push({
          file,
          machineName: "<lexer-parity>",
          reason: `defineMachine({...}) call pattern found inside ${span.kind} span (refusing ambiguous syntax)`,
        });
        break;
      }
    } else if (
      checkCommentsForHiddenMachine &&
      (span.kind === "line-comment" || span.kind === "block-comment")
    ) {
      const rawSlice = source.slice(span.start, span.end);
      const decodedSlice = decodeCodePointEscapes(rawSlice);
      if (
        stringMachineConfigPattern.test(rawSlice) ||
        stringMachineConfigPattern.test(decodedSlice) ||
        suspiciousSpanPattern.test(rawSlice) ||
        suspiciousSpanPattern.test(decodedSlice)
      ) {
        offences.push({
          file,
          machineName: "<lexer-parity>",
          reason: "defineMachine({...}) call pattern found inside ambiguous JS/JSX comment span",
        });
        break;
      }
    }
  }

  // Pre-collect single-declaration, unshadowed `const SYM = Symbol(...)` / `Symbol.for("<safe>")` bindings
  const symCandidates = new Set<string>();
  const symDeclCount = new Map<string, number>();
  const symReassigned = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "id" || typeIndices.has(i)) continue;
    const prev = tokens[i - 1]?.text;
    if (prev === "." || prev === "?.") continue;
    if (
      prev === "const" ||
      prev === "let" ||
      prev === "var" ||
      prev === "function" ||
      prev === "class" ||
      prev === "catch"
    ) {
      symDeclCount.set(tok.text, (symDeclCount.get(tok.text) ?? 0) + 1);
      if (prev === "const") {
        let eqIdx = i + 1;
        if (tokens[eqIdx]?.text === ":") {
          while (eqIdx < tokens.length && typeIndices.has(eqIdx)) eqIdx++;
        }
        if (tokens[eqIdx]?.text === "=" && tokens[eqIdx + 1]?.text === "Symbol") {
          if (tokens[eqIdx + 2]?.text === "(") {
            const closeSym = findMatchingIndex(tokens, eqIdx + 2, "(", ")");
            if (closeSym !== -1) symCandidates.add(tok.text);
          } else if (
            tokens[eqIdx + 2]?.text === "." &&
            tokens[eqIdx + 3]?.text === "for" &&
            tokens[eqIdx + 4]?.text === "(" &&
            tokens[eqIdx + 5]?.kind === "str" &&
            tokenStringValue(tokens[eqIdx + 5]) !== "brainfsm.internal" &&
            tokens[eqIdx + 6]?.text === ")"
          ) {
            symCandidates.add(tok.text);
          }
        }
      }
    } else if (prev === "(" || prev === "," || prev === "...") {
      const next = tokens[i + 1]?.text;
      if (next === ":" || next === "?" || next === "=") {
        symDeclCount.set(tok.text, (symDeclCount.get(tok.text) ?? 0) + 1);
      }
    } else if (
      (tokens[i + 1]?.text === "=" && tokens[i + 2]?.text !== "=") ||
      tokens[i + 1]?.text === "++" ||
      tokens[i + 1]?.text === "--" ||
      prev === "++" ||
      prev === "--"
    ) {
      symReassigned.add(tok.text);
    }
  }
  const safeSymbolConstNames = new Set<string>();
  for (const id of symCandidates) {
    if ((symDeclCount.get(id) ?? 0) === 1 && !symReassigned.has(id)) {
      safeSymbolConstNames.add(id);
    }
  }

  const cjsSingleExports = isJsOnlyFile
    ? disableCjsExportsTrust
      ? new Map<string, number>()
      : collectSingleAssignedCjsExports(tokens, file, skipLexicalSelfRequire)
    : undefined;
  // Precompute `[openBrace, closeBrace]` spans of non-arrow `function`, method, accessor, and constructor bodies
  // (where ECMAScript binds a fresh `arguments` object rather than inheriting CJS module `arguments`),
  // plus `class` / object-literal braces and lexical/hoisted scopes that bind a local `Object` identifier.
  const { bodySpans: nonArrowFunctionBodySpans, classOrObjBraces } =
    collectNonArrowFunctionBodiesAndBraces(tokens, lexed.code, isJsOnlyFile);
  const isInsideNonArrowFunctionBody = (tokIdx: number): boolean =>
    nonArrowFunctionBodySpans.some(([bOpen, bClose]) => tokIdx > bOpen && tokIdx < bClose);

  const objectShadowScopes: Array<readonly [number, number]> = [];
  let hasImportBoundObject = false;
  {
    for (const [openP, closeP] of paramSpans) {
      if (findDeclaredParamBindingIndex(tokens, openP, closeP, "Object") !== -1) {
        const bRange = findParamBodyRange(tokens, closeP);
        objectShadowScopes.push([openP, bRange ? bRange[1] : closeP]);
      }
    }
    const blockStack: number[] = [];
    for (let sIdx = 0; sIdx < tokens.length; sIdx++) {
      const st = tokens[sIdx]?.text ?? "";
      if (st === "{" && !classOrObjBraces.has(sIdx) && !typeIndices.has(sIdx)) {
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
      if (typeIndices.has(sIdx)) continue;
      if (
        tokens[sIdx]?.kind === "id" &&
        st === "Object" &&
        tokens[sIdx + 1]?.text === "=>" &&
        tokens[sIdx - 1]?.text !== "." &&
        tokens[sIdx - 1]?.text !== "?."
      ) {
        const bRange = findParamBodyRange(tokens, sIdx);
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
            !typeIndices.has(k) &&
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
        // Scan declarators (supporting multi-declarators `const a = 0, Object = ...` and destructuring `const { Object } = ...`)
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
              !doesTokenForceLineContinuation(tokens, d - 1)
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
          if (
            !activeInit &&
            !activeComp &&
            !inAnnot &&
            tokens[d]?.kind === "id" &&
            dt === "Object"
          ) {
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
  }
  const isObjectShadowedAt = (tokIdx: number): boolean =>
    hasImportBoundObject || objectShadowScopes.some(([s, e]) => tokIdx >= s && tokIdx <= e);
  const shadowedBuiltinCache = new Map<string, boolean>();
  const isBuiltinOwnerShadowed = (ownerName: string): boolean => {
    const cached = shadowedBuiltinCache.get(ownerName);
    if (cached !== undefined) return cached;
    const shadowed = isProjectionNameShadowed(tokens, paramSpans, ownerName, -1, typeIndices);
    shadowedBuiltinCache.set(ownerName, shadowed);
    return shadowed;
  };
  const safeErrorConstructorRanges: Array<{
    readonly openBrace: number;
    readonly closeBrace: number;
    readonly className: string | null;
  }> = [];
  {
    interface ParsedClassEntry {
      readonly className: string | null;
      readonly superName: string;
      readonly ctorOpenBrace: number;
      readonly ctorCloseBrace: number;
      readonly ctorHasReturn: boolean;
    }
    const parsedClasses: ParsedClassEntry[] = [];
    const reassignedOrNonClassNames = new Set<string>();
    const classDeclCounts = new Map<string, number>();
    for (let k = 0; k < tokens.length; k++) {
      if (typeIndices.has(k)) continue;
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
          if (className !== null) {
            classDeclCounts.set(className, (classDeclCounts.get(className) ?? 0) + 1);
          }
          cur++;
        }
        cur = skipBalancedAngleBrackets(tokens, cur);
        if (tokens[cur]?.text !== "extends") continue;
        cur++;
        const superTok = tokens[cur];
        if (superTok?.kind !== "id") continue;
        let bodyScan = skipBalancedAngleBrackets(tokens, cur + 1);
        if (tokens[bodyScan]?.text === "implements") {
          bodyScan++;
          let ad = 0;
          let pd = 0;
          let kd = 0;
          while (bodyScan < tokens.length) {
            const bt = tokens[bodyScan]?.text ?? "";
            if (ad === 0 && pd === 0 && kd === 0 && bt === "{") break;
            if (bt === "<") ad++;
            else if (bt === ">" && ad > 0) ad--;
            else if (bt === "(") pd++;
            else if (bt === ")" && pd > 0) pd--;
            else if (bt === "[") kd++;
            else if (bt === "]" && kd > 0) kd--;
            else if (bt === ";") break;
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
        let ctorHasReturn = false;
        let bd = 0;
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
          if (
            bd === 0 &&
            tokens[m]?.kind === "id" &&
            mt === "constructor" &&
            tokens[m + 1]?.text === "("
          ) {
            const prevMember = tokens[m - 1]?.text;
            if (
              prevMember === "{" ||
              prevMember === ";" ||
              prevMember === "}" ||
              prevMember === "public" ||
              prevMember === "protected" ||
              prevMember === "private"
            ) {
              const closeCtorP = findMatchingIndex(tokens, m + 1, "(", ")");
              if (closeCtorP !== -1 && tokens[closeCtorP + 1]?.text === "{") {
                const closeCtorB = findMatchingIndex(tokens, closeCtorP + 1, "{", "}");
                if (closeCtorB !== -1) {
                  ctorOpenBrace = closeCtorP + 1;
                  ctorCloseBrace = closeCtorB;
                  for (let r = ctorOpenBrace + 1; r < ctorCloseBrace; r++) {
                    if (tokens[r]?.text === "return" && !typeIndices.has(r)) {
                      ctorHasReturn = true;
                      break;
                    }
                  }
                  break;
                }
              }
            }
          }
        }
        parsedClasses.push({
          className,
          superName: superTok.text,
          ctorOpenBrace,
          ctorCloseBrace,
          ctorHasReturn,
        });
      }
    }
    const verifiedSafeErrorClasses = new Set<string>();
    for (const base of BUILTIN_ERROR_BASES) {
      if (!isBuiltinOwnerShadowed(base)) {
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
          !cls.ctorHasReturn &&
          (classDeclCounts.get(cls.className) ?? 0) === 1 &&
          !reassignedOrNonClassNames.has(cls.className)
        ) {
          verifiedSafeErrorClasses.add(cls.className);
          changed = true;
        }
      }
    }
    for (const cls of parsedClasses) {
      if (!verifiedSafeErrorClasses.has(cls.superName) || cls.ctorOpenBrace === -1) continue;
      const safeName =
        cls.className !== null &&
        (classDeclCounts.get(cls.className) ?? 0) === 1 &&
        !reassignedOrNonClassNames.has(cls.className)
          ? cls.className
          : null;
      safeErrorConstructorRanges.push({
        openBrace: cls.ctorOpenBrace,
        closeBrace: cls.ctorCloseBrace,
        className: safeName,
      });
    }
  }
  const getEnclosingSafeErrorConstructor = (
    tokIdx: number,
  ): { readonly ok: boolean; readonly className: string | null } => {
    for (const ctor of safeErrorConstructorRanges) {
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
  };
  const projections = parseExportedProjections(tokens, isJsOnlyFile, cjsSingleExports);
  const correlationBodyRanges: Array<readonly [number, number]> = [];
  for (const [, pInfo] of projections) {
    if (pInfo.valid && pInfo.bodySpan !== null) {
      correlationBodyRanges.push(pInfo.bodySpan);
    }
  }
  correlationBodyRanges.sort((a, b) => a[0] - b[0]);
  const isInsideCorrelateBody = (tokIdx: number): boolean => {
    let lo = 0;
    let hi = correlationBodyRanges.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const span = correlationBodyRanges[mid];
      if (span && span[0] <= tokIdx) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const matched = candidate >= 0 ? correlationBodyRanges[candidate] : undefined;
    return matched !== undefined && tokIdx <= matched[1];
  };

  // Track local aliases to `Object.getOwnPropertyDescriptor` / `Reflect.getOwnPropertyDescriptor`
  // (e.g. esbuild CJS `var __getOwnPropDesc = Object.getOwnPropertyDescriptor;`)
  const propDescAliases = new Set<string>();
  const propDescDeclIndices = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (
      tok?.kind === "id" &&
      (tok.text === "getOwnPropertyDescriptor" || tok.text === "getOwnPropertyDescriptors") &&
      !typeIndices.has(i) &&
      (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") &&
      tokens[i - 2]?.kind === "id" &&
      (tokens[i - 2]?.text === "Object" ||
        GLOBAL_CONTAINER_ROOTS.has(tokens[i - 2]?.text ?? "") ||
        aliases.globalContainerAliases.has(tokens[i - 2]?.text ?? "")) &&
      tokens[i - 3]?.text === "=" &&
      tokens[i - 4]?.kind === "id" &&
      tokens[i + 1]?.text !== "("
    ) {
      propDescAliases.add(tokens[i - 4]?.text ?? "");
      propDescDeclIndices.add(i - 4);
    }
  }

  // Runtime reflection / dynamic code execution guard
  const flaggedCallOpenParens = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;

    if (tok.kind === "id") {
      const prevForWith = tokens[i - 1]?.text;
      if (
        tok.text === "with" &&
        !typeIndices.has(i) &&
        prevForWith !== "." &&
        prevForWith !== "?." &&
        tokens[i + 1]?.text === "(" &&
        !paramSpans.some(([openP]) => openP === i + 1)
      ) {
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason:
            'sloppy-mode "with (...)" dynamic scope statement refused in correlation-audited source',
        });
        continue;
      }
      const afterExecAngle = skipBalancedAngleBrackets(
        tokens,
        tokens[i + 1]?.text === "?." ? i + 2 : i + 1,
      );
      const isDirectExecCall = tokens[afterExecAngle]?.text === "(";
      if (FORBIDDEN_DYNAMIC_EXEC_IDS.has(tok.text) && (!typeIndices.has(i) || isDirectExecCall)) {
        const prev = tokens[i - 1]?.text;
        const isObjPropKey = tokens[i + 1]?.text === ":" && (prev === "{" || prev === ",");
        const isNonGlobalEvalMethod =
          tok.text === "eval" &&
          (prev === "." || prev === "?.") &&
          tokens[i - 2]?.kind === "id" &&
          !GLOBAL_CONTAINER_ROOTS.has(tokens[i - 2]?.text ?? "") &&
          !aliases.globalContainerAliases.has(tokens[i - 2]?.text ?? "");
        const isEvalMethodDecl =
          tok.text === "eval" &&
          isDirectExecCall &&
          prev !== "(" &&
          paramSpans.some(([openP]) => openP === afterExecAngle);
        const isEvalTypeSignature =
          tok.text === "eval" &&
          typeIndices.has(i) &&
          isDirectExecCall &&
          (prev === "{" ||
            prev === ";" ||
            prev === "," ||
            prev === "}" ||
            prev === "readonly" ||
            prev === "public" ||
            prev === "private" ||
            prev === "protected" ||
            prev === "abstract" ||
            prev === "static" ||
            prev === "override" ||
            prev === "async") &&
          (() => {
            const closeSig = findMatchingIndex(tokens, afterExecAngle, "(", ")");
            return closeSig !== -1 && tokens[closeSig + 1]?.text === ":";
          })();
        if (!isObjPropKey && !isNonGlobalEvalMethod && !isEvalMethodDecl && !isEvalTypeSignature) {
          if (isDirectExecCall) flaggedCallOpenParens.add(afterExecAngle);
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: `forbidden dynamic code/module primitive "${tok.text}" in correlation-audited source`,
          });
          continue;
        }
      }

      // Refuse uninvoked aliasing/passing of `Reflect.apply`, `Reflect.construct`, `Reflect.get`,
      // or `Object/Reflect.getOwnPropertyDescriptor(s)` (except simple `var x = Object.getOwnPropertyDescriptor` tracked in `propDescAliases`)
      if (
        (tok.text === "get" ||
          tok.text === "apply" ||
          tok.text === "construct" ||
          tok.text === "ownKeys" ||
          tok.text === "setPrototypeOf" ||
          tok.text === "getOwnPropertyDescriptor" ||
          tok.text === "getOwnPropertyDescriptors") &&
        !typeIndices.has(i) &&
        tokens[i + 1]?.text !== "(" &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") &&
        tokens[i - 2]?.kind === "id"
      ) {
        const baseName = tokens[i - 2]?.text ?? "";
        const isReflectOrGlobal =
          baseName === "Reflect" ||
          GLOBAL_CONTAINER_ROOTS.has(baseName) ||
          aliases.globalContainerAliases.has(baseName);
        const isPropDescOnObject =
          (tok.text === "getOwnPropertyDescriptor" || tok.text === "getOwnPropertyDescriptors") &&
          (baseName === "Object" || isReflectOrGlobal);
        const isSetProtoOnObject =
          tok.text === "setPrototypeOf" && (baseName === "Object" || isReflectOrGlobal);
        if (
          (isPropDescOnObject && !propDescDeclIndices.has(i - 4)) ||
          isSetProtoOnObject ||
          (!isPropDescOnObject &&
            (baseName === "Reflect" || aliases.globalContainerAliases.has(baseName)))
        ) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: `aliasing or passing reflection method "${baseName}.${tok.text}" refused in correlation-audited source`,
          });
          continue;
        }
      }

      if (tok.text === "Proxy" && !typeIndices.has(i) && tokens[i + 1]?.text === "(") {
        const closeProxy = findMatchingIndex(tokens, i + 1, "(", ")");
        if (closeProxy !== -1) {
          for (let k = i + 2; k < closeProxy; k++) {
            const kt = tokens[k];
            if (
              (kt?.kind === "id" &&
                (aliases.directNames.has(kt.text) ||
                  aliases.namespaceNames.has(kt.text) ||
                  aliases.starNamespaceNames.has(kt.text) ||
                  GLOBAL_CONTAINER_ROOTS.has(kt.text) ||
                  aliases.globalContainerAliases.has(kt.text))) ||
              (kt?.kind === "str" && FORBIDDEN_REFLECTION_STRINGS.has(tokenStringValue(kt)))
            ) {
              offences.push({
                file,
                machineName: "<dynamic-evasion>",
                reason:
                  "wrapping brainfsm or global container in Proxy refused in correlation-audited source",
              });
              break;
            }
          }
        }
      }

      if (
        propDescAliases.has(tok.text) &&
        !typeIndices.has(i) &&
        !propDescDeclIndices.has(i) &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        tokens[i + 1]?.text !== "("
      ) {
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason: `aliasing or passing property-descriptor helper "${tok.text}" refused in correlation-audited source`,
        });
        continue;
      }

      // `Function` constructor/reference outside TypeScript type position (allow `{ Function: ... }` key, `v instanceof Function`, and `proto === Function.prototype` / `proto !== Function.prototype`)
      const prevForFn = tokens[i - 1]?.text;
      const nextAfterFn = tokens[i + 1]?.text;
      const isForcedRuntimeFn =
        prevForFn === "new" || nextAfterFn === "(" || nextAfterFn === "?." || nextAfterFn === "[";
      if (tok.text === "Function" && (!typeIndices.has(i) || isForcedRuntimeFn)) {
        const prev = prevForFn;
        const isObjPropKey = nextAfterFn === ":" && (prev === "{" || prev === ",");
        const isInstanceofCheck =
          prev === "instanceof" &&
          nextAfterFn !== "." &&
          nextAfterFn !== "?." &&
          nextAfterFn !== "[";
        const isPrototypeEqCheck =
          isEqualityOperatorEndingAt(tokens, i - 1) &&
          nextAfterFn === "." &&
          tokens[i + 2]?.text === "prototype" &&
          tokens[i + 3]?.text !== "." &&
          tokens[i + 3]?.text !== "?." &&
          tokens[i + 3]?.text !== "[" &&
          tokens[i + 3]?.text !== "(";
        if (!isObjPropKey && !isInstanceofCheck && !isPrototypeEqCheck) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason:
              'dynamic "Function" constructor/reference refused in correlation-audited source',
          });
          continue;
        }
      }

      // CJS internal loader hooks `Module._load` / `module._compile` (while allowing ordinary `this._load()` class methods)
      if (
        (tok.text === "_load" || tok.text === "_compile") &&
        !typeIndices.has(i) &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.")
      ) {
        const baseTok = tokens[i - 2];
        if (
          baseTok?.kind === "id" &&
          (baseTok.text === "Module" ||
            baseTok.text === "module" ||
            baseTok.text === "constructor" ||
            baseTok.text === "require" ||
            aliases.globalContainerAliases.has(baseTok.text))
        ) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: `forbidden CJS loader hook "${baseTok.text}.${tok.text}" in correlation-audited source`,
          });
          continue;
        }
      }

      // Invoking a binding derived from a concatenated computed bracket lookup (`const F = f["con" + k]; F(...)`)
      if (
        aliases.taintedCallableNames.has(tok.text) &&
        !typeIndices.has(i) &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?."
      ) {
        const nextTok = tokens[i + 1]?.text;
        const isInvoked =
          nextTok === "(" ||
          (nextTok === "?." && tokens[i + 2]?.text === "(") ||
          tokens[i - 1]?.text === "new" ||
          ((nextTok === "." || nextTok === "?.") &&
            (tokens[i + 2]?.text === "call" ||
              tokens[i + 2]?.text === "apply" ||
              tokens[i + 2]?.text === "bind"));
        if (isInvoked) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: `invoking dynamically indexed binding "${tok.text}" refused in correlation-audited source`,
          });
          continue;
        }
      }

      // `arguments`: refused inside `correlate` projections when accessed as a free variable (not `.arguments` or `{ arguments: ... }`)
      if (
        tok.text === "arguments" &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        tokens[i + 1]?.text !== ":" &&
        isInsideCorrelateBody(i) &&
        !typeIndices.has(i)
      ) {
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason: '"arguments" access refused inside correlation projection',
        });
        continue;
      }

      // `Reflect.apply(...)`, `Reflect.construct(...)`, and `Reflect.get(globalOrNamespace, ...)` (including aliased `const R = Reflect`)
      if (
        (tok.text === "apply" || tok.text === "construct" || tok.text === "get") &&
        !typeIndices.has(i) &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") &&
        tokens[i + 1]?.text === "("
      ) {
        const objBase = tokens[i - 2];
        const isReflectOrGlobalBase =
          objBase?.kind === "id" &&
          (objBase.text === "Reflect" || aliases.globalContainerAliases.has(objBase.text));
        if (isReflectOrGlobalBase) {
          if (tok.text === "apply" || tok.text === "construct") {
            if (objBase.text === "Reflect" || aliases.globalContainerAliases.has(objBase.text)) {
              // Allow `fn.apply(this, args)` on ordinary identifiers, only refuse `Reflect` / global container aliases
              flaggedCallOpenParens.add(i + 1);
              offences.push({
                file,
                machineName: "<dynamic-evasion>",
                reason: `dynamic reflection call "${objBase.text}.${tok.text}(...)" refused in correlation-audited source`,
              });
              continue;
            }
          } else if (tok.text === "get") {
            // Only treat `.get(...)` as `Reflect.get(target, prop)` (2+ args, unlike `Map.get(key)`) when base is `Reflect` or a non-Map global alias with comma
            const closeGet = findMatchingIndex(tokens, i + 1, "(", ")");
            if (closeGet !== -1) {
              let topCommaCount = 0;
              let pd = 0;
              let bd = 0;
              let kd = 0;
              const afterGet = tokens[closeGet + 1]?.text;
              let suspiciousGet =
                (hasMachineImport && objBase.text === "Reflect") ||
                afterGet === "(" ||
                (afterGet === "?." && tokens[closeGet + 2]?.text === "(");
              for (let k = i + 2; k < closeGet; k++) {
                const kt = tokens[k];
                if (!kt) continue;
                if (kt.text === "(") pd++;
                else if (kt.text === ")") pd = Math.max(0, pd - 1);
                else if (kt.text === "{") bd++;
                else if (kt.text === "}") bd = Math.max(0, bd - 1);
                else if (kt.text === "[") kd++;
                else if (kt.text === "]") kd = Math.max(0, kd - 1);
                else if (kt.text === "," && pd === 0 && bd === 0 && kd === 0) topCommaCount++;
                if (
                  (kt.kind === "id" &&
                    (aliases.globalContainerAliases.has(kt.text) ||
                      GLOBAL_CONTAINER_ROOTS.has(kt.text) ||
                      aliases.namespaceNames.has(kt.text) ||
                      aliases.starNamespaceNames.has(kt.text) ||
                      aliases.directNames.has(kt.text))) ||
                  (kt.kind === "str" && FORBIDDEN_REFLECTION_STRINGS.has(tokenStringValue(kt))) ||
                  (kt.text === "+" &&
                    (tokens[k - 1]?.kind === "str" || tokens[k + 1]?.kind === "str"))
                ) {
                  suspiciousGet = true;
                }
              }
              if (suspiciousGet && topCommaCount >= 1) {
                flaggedCallOpenParens.add(i + 1);
                offences.push({
                  file,
                  machineName: "<dynamic-evasion>",
                  reason: `dynamic reflection call "${objBase.text}.get(...)" refused in correlation-audited source`,
                });
                continue;
              }
            }
          }
        }
      }

      // `Symbol` / `Symbol.for(...)` forgery, destructuring, aliasing, and `globalThis.Symbol` prohibition
      if (tok.text === "Symbol" && !typeIndices.has(i)) {
        const prevSym = tokens[i - 1]?.text;
        if (prevSym === "." || prevSym === "?.") {
          const symBase = tokens[i - 2];
          if (
            symBase?.kind === "id" &&
            (GLOBAL_CONTAINER_ROOTS.has(symBase.text) ||
              aliases.globalContainerAliases.has(symBase.text))
          ) {
            offences.push({
              file,
              machineName: "<symbol-forgery>",
              reason:
                'accessing ".Symbol" on global container refused in correlation-audited source',
            });
            continue;
          }
        } else if (
          prevSym !== "typeof" &&
          !(tokens[i + 1]?.text === ":" && (prevSym === "{" || prevSym === ","))
        ) {
          const isDirectSymbolCall = tokens[i + 1]?.text === "(";
          const symMember = tokens[i + 2]?.text ?? "";
          const isSafeWellKnownSymbol =
            tokens[i + 1]?.text === "." &&
            tokens[i + 2]?.kind === "id" &&
            symMember !== "for" &&
            symMember !== "keyFor" &&
            symMember !== "constructor" &&
            symMember !== "prototype" &&
            !isAssignmentOrUpdateAfter(tokens, i + 2);
          let isSafeSymbolForLiteral = false;
          if (tokens[i + 1]?.text === "." && symMember === "for" && tokens[i + 3]?.text === "(") {
            const closeFor = findMatchingIndex(tokens, i + 3, "(", ")");
            const argTok = tokens[i + 4];
            if (
              closeFor === i + 5 &&
              argTok?.kind === "str" &&
              tokenStringValue(argTok) !== "brainfsm.internal"
            ) {
              isSafeSymbolForLiteral = true;
            }
          }
          if (!isDirectSymbolCall && !isSafeWellKnownSymbol && !isSafeSymbolForLiteral) {
            offences.push({
              file,
              machineName: "<symbol-forgery>",
              reason:
                "dynamic, aliased, or reserved Symbol/Symbol.for(...) access refused in correlation-audited source",
            });
            continue;
          }
        }
      }

      // Refuse passing a global root (`globalThis`, `global`, `window`, `self`, or alias `g`) as a bare argument into a call (`pick(globalThis, S)`)
      if (
        tok.kind === "id" &&
        !typeIndices.has(i) &&
        !aliases.shadowedGlobalTokenIndices.has(i) &&
        aliases.pureGlobalRootAliases.has(tok.text) &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        tokens[i - 1]?.text !== "typeof" &&
        !(
          tokens[i + 1]?.text === ":" &&
          (tokens[i - 1]?.text === "{" || tokens[i - 1]?.text === ",")
        ) &&
        tokens[i + 1]?.text !== "." &&
        tokens[i + 1]?.text !== "?." &&
        tokens[i + 1]?.text !== "[" &&
        tokens[i + 1]?.text !== "?.["
      ) {
        // Walk outward across `(globalThis as T)` to see if this expression is an argument inside a call `fn(..., globalThis, ...)`
        let scanRight = i + 1;
        while (scanRight < tokens.length) {
          const rt = tokens[scanRight]?.text;
          if (rt === "!" && tokens[scanRight + 1]?.text !== "=") {
            scanRight++;
            continue;
          }
          if (rt === "as" || rt === "satisfies") {
            scanRight++;
            let rbd = 0;
            let rpd = 0;
            let rkd = 0;
            let rad = 0;
            while (scanRight < tokens.length) {
              const ct = tokens[scanRight]?.text ?? "";
              if (
                rbd === 0 &&
                rpd === 0 &&
                rkd === 0 &&
                rad === 0 &&
                (ct === "," || ct === ")" || ct === "[" || ct === "." || ct === "?." || ct === ";")
              ) {
                break;
              }
              if (ct === "{") rbd++;
              else if (ct === "}") rbd = Math.max(0, rbd - 1);
              else if (ct === "(") rpd++;
              else if (ct === ")") rpd = Math.max(0, rpd - 1);
              else if (ct === "[") rkd++;
              else if (ct === "]") rkd = Math.max(0, rkd - 1);
              else if (ct === "<" && skipBalancedAngleBrackets(tokens, scanRight) > scanRight)
                rad++;
              else if (ct === ">" && rad > 0) rad--;
              scanRight++;
            }
            continue;
          }
          break;
        }
        const afterGlobalExpr = tokens[scanRight]?.text;
        if (afterGlobalExpr === "," || afterGlobalExpr === ")") {
          // Check if the enclosing `(` belongs to a function/method call
          let pd = 0;
          let bd = 0;
          let kd = 0;
          let openCallP = -1;
          for (let back = i - 1; back >= 0; back--) {
            const bt = tokens[back]?.text;
            if (bt === ")") pd++;
            else if (bt === "(") {
              if (pd === 0) {
                if (bd === 0 && kd === 0) openCallP = back;
                break;
              }
              pd--;
            } else if (bt === "}") bd++;
            else if (bt === "{") {
              if (bd === 0) break;
              bd--;
            } else if (bt === "]") kd++;
            else if (bt === "[") {
              if (kd === 0) break;
              kd--;
            }
          }
          if (openCallP > 0 && !flaggedCallOpenParens.has(openCallP)) {
            let calleeIdx = openCallP - 1;
            if (tokens[calleeIdx]?.text === ">") {
              let ad = 0;
              for (let q = calleeIdx; q >= 0; q--) {
                if (tokens[q]?.text === ">") ad++;
                else if (tokens[q]?.text === "<") {
                  ad--;
                  if (ad === 0) {
                    if (skipBalancedAngleBrackets(tokens, q) === openCallP) {
                      calleeIdx = q - 1;
                    }
                    break;
                  }
                }
              }
            }
            if (tokens[calleeIdx]?.text === "?.") calleeIdx--;
            const calleeTok = tokens[calleeIdx];
            const isControlKeyword =
              calleeTok?.kind === "id" &&
              (calleeTok.text === "if" ||
                calleeTok.text === "while" ||
                calleeTok.text === "for" ||
                calleeTok.text === "switch" ||
                calleeTok.text === "catch" ||
                calleeTok.text === "function" ||
                EXPRESSION_PREFIX_KEYWORDS.has(calleeTok.text));
            if (
              !isControlKeyword &&
              (calleeTok?.kind === "id" ||
                calleeTok?.text === ")" ||
                calleeTok?.text === "]" ||
                calleeTok?.text === "!")
            ) {
              // Ensure `(globalThis as T)[SYM]` is not flagged when `)` is followed by `[` or `.`
              const closeGroup =
                afterGlobalExpr === ")" ? findMatchingIndex(tokens, openCallP, "(", ")") : -1;
              const afterCloseGroup = closeGroup !== -1 ? tokens[closeGroup + 1]?.text : undefined;
              const isGroupingBeforeAccess =
                afterGlobalExpr === ")" &&
                (afterCloseGroup === "[" ||
                  afterCloseGroup === "?.[" ||
                  afterCloseGroup === "." ||
                  afterCloseGroup === "?.");
              if (!isGroupingBeforeAccess) {
                offences.push({
                  file,
                  machineName: "<dynamic-evasion>",
                  reason: `passing global container "${tok.text}" as a call argument refused in correlation-audited source`,
                });
                continue;
              }
            }
          }
        }
      }

      // `.constructor` / `?.constructor` reflection (allow harmless `.constructor.name` and direct value-type equality checks like `v.constructor === Object` or `err.constructor === TypeError`)
      if (
        tok.text === "constructor" &&
        !typeIndices.has(i) &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.")
      ) {
        const nextAfterCtor = tokens[i + 1]?.text;
        const rhsAfterCtor = tokens[i + 2];
        const afterRhsCtor = tokens[i + 3]?.text;
        const isHarmlessConstructorName =
          tokens[i - 2]?.text !== "constructor" &&
          (nextAfterCtor === "." || nextAfterCtor === "?.") &&
          rhsAfterCtor?.text === "name" &&
          afterRhsCtor !== "(";
        let eqEndIdx = -1;
        if ((nextAfterCtor === "=" || nextAfterCtor === "!") && tokens[i + 2]?.text === "=") {
          eqEndIdx = tokens[i + 3]?.text === "=" ? i + 4 : i + 3;
        }
        const eqRhsTok = eqEndIdx !== -1 ? tokens[eqEndIdx] : undefined;
        const afterEqRhs = eqEndIdx !== -1 ? tokens[eqEndIdx + 1]?.text : undefined;
        const isSafeValueConstructorComparison =
          tokens[i - 2]?.text !== "constructor" &&
          eqRhsTok?.kind === "id" &&
          (eqRhsTok.text === "Object" ||
            (!GLOBAL_CONTAINER_ROOTS.has(eqRhsTok.text) &&
              !aliases.globalContainerAliases.has(eqRhsTok.text) &&
              eqRhsTok.text !== "Function")) &&
          afterEqRhs !== "(" &&
          afterEqRhs !== "." &&
          afterEqRhs !== "?." &&
          afterEqRhs !== "[";
        if (!isHarmlessConstructorName && !isSafeValueConstructorComparison) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: 'dynamic ".constructor" access refused in correlation-audited source',
          });
          continue;
        }
      }

      // Intrinsic constructor/namespace static method tampering (`Object.getPrototypeOf = ...`, `Reflect.get = ...`, `delete Object.getPrototypeOf`)
      if (
        tok.kind === "id" &&
        !typeIndices.has(i) &&
        BUILTIN_PROTOTYPE_OWNERS.has(tok.text) &&
        tokens[i + 1]?.text === "." &&
        tokens[i + 2]?.kind === "id" &&
        tokens[i + 2]?.text !== "prototype" &&
        (isAssignmentOrUpdateAfter(tokens, i + 2) || tokens[i - 1]?.text === "delete")
      ) {
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason: `"${tok.text}.${tokens[i + 2]?.text}" mutation refused in correlation-audited source`,
        });
        continue;
      }

      // Free `arguments` outside non-arrow function/method/accessor/constructor bodies accesses CJS `(exports, require, module)`
      if (
        tok.text === "arguments" &&
        !typeIndices.has(i) &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        !isRealObjectOrPatternPropertyKey(tokens, i) &&
        !isInsideNonArrowFunctionBody(i)
      ) {
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason:
            'module-scope "arguments" access refused in correlation-audited source (exposes CJS exports, require, and module)',
        });
        continue;
      }

      // `.__proto__` / `?.__proto__` access anywhere in runtime source
      if (
        tok.text === "__proto__" &&
        !typeIndices.has(i) &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.")
      ) {
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason: 'accessing ".__proto__" refused in correlation-audited source',
        });
        continue;
      }

      // `.prototype` tampering or aliasing (`const P = Object.prototype`, `(Object).prototype`, `Reflect.defineProperty(Object.prototype, ...)`, `W.prototype.has = ...`)
      if (
        tok.kind === "id" &&
        tok.text === "prototype" &&
        !typeIndices.has(i) &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.")
      ) {
        const dotIdx = i - 1;
        const recvStart = findMemberChainStart(tokens, dotIdx - 1);
        const recvTok = tokens[recvStart];
        const nextAfterProto = tokens[i + 1]?.text;
        const memberAfterProto = tokens[i + 2];
        const afterMemberOp = tokens[i + 3]?.text;
        const callHelperAfterMember = tokens[i + 4]?.text;
        const isSafeProtoCallHelper =
          (afterMemberOp === "." || afterMemberOp === "?.") &&
          (callHelperAfterMember === "call" ||
            callHelperAfterMember === "apply" ||
            callHelperAfterMember === "bind") &&
          tokens[i + 5]?.text === "(";
        const isSafeTypeofProtoProp =
          tokens[recvStart - 1]?.text === "typeof" &&
          afterMemberOp !== "(" &&
          afterMemberOp !== "?." &&
          afterMemberOp !== "[" &&
          !tokens[i + 3]?.isTemplate;
        const isSafeBuiltinMethodValueRef =
          recvStart === dotIdx - 1 &&
          recvTok?.kind === "id" &&
          SAFE_BUILTIN_PROTO_METHODS[recvTok.text]?.has(memberAfterProto?.text ?? "") === true &&
          (recvTok.text === "Object"
            ? !isObjectShadowedAt(recvStart)
            : recvTok.text === "Function"
              ? !isBuiltinOwnerShadowed("Function")
              : !aliases.globalContainerAliases.has(recvTok.text) &&
                !isBuiltinOwnerShadowed(recvTok.text)) &&
          afterMemberOp !== "(" &&
          !(afterMemberOp === "?." && tokens[i + 4]?.text === "(") &&
          !tokens[i + 3]?.isTemplate;
        const isSafeProtoMemberRead =
          (nextAfterProto === "." || nextAfterProto === "?.") &&
          memberAfterProto?.kind === "id" &&
          memberAfterProto.text !== "__proto__" &&
          memberAfterProto.text !== "__defineGetter__" &&
          memberAfterProto.text !== "__defineSetter__" &&
          memberAfterProto.text !== "__lookupGetter__" &&
          memberAfterProto.text !== "__lookupSetter__" &&
          memberAfterProto.text !== "valueOf" &&
          memberAfterProto.text !== "constructor" &&
          (isSafeProtoCallHelper || isSafeTypeofProtoProp || isSafeBuiltinMethodValueRef) &&
          !isAssignmentOrUpdateAfter(tokens, i + 2) &&
          tokens[recvStart - 1]?.text !== "delete";
        const isSafeProtoEquality =
          (isEqualityOperatorEndingAt(tokens, recvStart - 1) &&
            nextAfterProto !== "." &&
            nextAfterProto !== "?." &&
            nextAfterProto !== "[") ||
          isEqualityOperatorStartingAt(tokens, i + 1);
        const enclosingErrCtorForProto = getEnclosingSafeErrorConstructor(i);
        const isSafeNewTargetSetProto =
          enclosingErrCtorForProto.ok &&
          !isObjectShadowedAt(dotIdx - 9) &&
          nextAfterProto === ")" &&
          tokens[dotIdx - 1]?.text === "target" &&
          tokens[dotIdx - 2]?.text === "." &&
          tokens[dotIdx - 3]?.text === "new" &&
          tokens[dotIdx - 4]?.text === "," &&
          tokens[dotIdx - 5]?.text === "this" &&
          tokens[dotIdx - 6]?.text === "(" &&
          tokens[dotIdx - 7]?.text === "setPrototypeOf" &&
          tokens[dotIdx - 8]?.text === "." &&
          tokens[dotIdx - 9]?.text === "Object" &&
          tokens[dotIdx - 10]?.text !== "." &&
          tokens[dotIdx - 10]?.text !== "?.";
        const isSafeSubclassProtoArg =
          isSafeNewTargetSetProto ||
          (recvStart === dotIdx - 1 &&
            recvTok?.kind === "id" &&
            !GLOBAL_CONTAINER_ROOTS.has(recvTok.text) &&
            !BUILTIN_PROTOTYPE_OWNERS.has(recvTok.text) &&
            !aliases.globalContainerAliases.has(recvTok.text) &&
            nextAfterProto === ")" &&
            ((enclosingErrCtorForProto.ok &&
              enclosingErrCtorForProto.className !== null &&
              recvTok.text === enclosingErrCtorForProto.className &&
              !isObjectShadowedAt(recvStart - 6) &&
              tokens[recvStart - 1]?.text === "," &&
              tokens[recvStart - 2]?.text === "this" &&
              tokens[recvStart - 3]?.text === "(" &&
              tokens[recvStart - 4]?.text === "setPrototypeOf" &&
              tokens[recvStart - 5]?.text === "." &&
              tokens[recvStart - 6]?.text === "Object" &&
              tokens[recvStart - 7]?.text !== "." &&
              tokens[recvStart - 7]?.text !== "?.") ||
              (!isObjectShadowedAt(recvStart - 4) &&
                tokens[recvStart - 1]?.text === "(" &&
                tokens[recvStart - 2]?.text === "create" &&
                tokens[recvStart - 3]?.text === "." &&
                tokens[recvStart - 4]?.text === "Object" &&
                tokens[recvStart - 5]?.text !== "." &&
                tokens[recvStart - 5]?.text !== "?.")));
        if (!isSafeProtoMemberRead && !isSafeProtoEquality && !isSafeSubclassProtoArg) {
          const ownerLabel =
            recvStart === dotIdx - 1 && recvTok?.kind === "id" ? recvTok.text : "<expr>";
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: `"${ownerLabel}.prototype" aliasing, mutation, or dynamic access refused in correlation-audited source`,
          });
          continue;
        }
      }

      // `Reflect.ownKeys(...)` / `Object.setPrototypeOf(...)` / `Reflect.setPrototypeOf(...)`
      // (allow standard TypeScript Error subclass boilerplate `Object.setPrototypeOf(this, MyError.prototype)` / `new.target.prototype`)
      const enclosingErrCtorAtCall =
        tok.text === "setPrototypeOf" ? getEnclosingSafeErrorConstructor(i) : null;
      const isTsErrorSubclassSetProto =
        enclosingErrCtorAtCall?.ok === true &&
        !isObjectShadowedAt(i - 2) &&
        tok.text === "setPrototypeOf" &&
        tokens[i - 3]?.text !== "." &&
        tokens[i - 3]?.text !== "?." &&
        tokens[i - 2]?.text === "Object" &&
        tokens[i - 1]?.text === "." &&
        tokens[i + 1]?.text === "(" &&
        tokens[i + 2]?.text === "this" &&
        tokens[i + 3]?.text === "," &&
        ((enclosingErrCtorAtCall.className !== null &&
          tokens[i + 4]?.kind === "id" &&
          tokens[i + 4]?.text === enclosingErrCtorAtCall.className &&
          !GLOBAL_CONTAINER_ROOTS.has(tokens[i + 4]?.text ?? "") &&
          !BUILTIN_PROTOTYPE_OWNERS.has(tokens[i + 4]?.text ?? "") &&
          !aliases.globalContainerAliases.has(tokens[i + 4]?.text ?? "") &&
          tokens[i + 5]?.text === "." &&
          tokens[i + 6]?.text === "prototype" &&
          tokens[i + 7]?.text === ")") ||
          (tokens[i + 4]?.text === "new" &&
            tokens[i + 5]?.text === "." &&
            tokens[i + 6]?.text === "target" &&
            tokens[i + 7]?.text === "." &&
            tokens[i + 8]?.text === "prototype" &&
            tokens[i + 9]?.text === ")"));
      if (
        (tok.text === "ownKeys" || tok.text === "setPrototypeOf") &&
        !isTsErrorSubclassSetProto &&
        !typeIndices.has(i) &&
        tokens[i + 1]?.text === "(" &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") &&
        tokens[i - 2]?.kind === "id" &&
        (GLOBAL_CONTAINER_ROOTS.has(tokens[i - 2]?.text ?? "") ||
          aliases.globalContainerAliases.has(tokens[i - 2]?.text ?? ""))
      ) {
        flaggedCallOpenParens.add(i + 1);
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason: `forbidden reflection call "${tok.text}(...)" refused in correlation-audited source`,
        });
        continue;
      }

      // Prototype / property-descriptor reflection on inline functions, globals, or string-concatenated keys
      if (
        (tok.text === "getPrototypeOf" ||
          tok.text === "getOwnPropertyDescriptor" ||
          tok.text === "getOwnPropertyDescriptors" ||
          propDescAliases.has(tok.text)) &&
        !typeIndices.has(i) &&
        tokens[i + 1]?.text === "("
      ) {
        const closeRefl = findMatchingIndex(tokens, i + 1, "(", ")");
        if (closeRefl !== -1) {
          const afterClose1 = tokens[closeRefl + 1]?.text ?? "";
          const afterClose2 = tokens[closeRefl + 2]?.text ?? "";
          const afterClose3 = tokens[closeRefl + 3]?.text ?? "";
          const isPlainProtoEqualityCheck =
            tok.text === "getPrototypeOf" &&
            ((afterClose1 === "=" && afterClose2 === "=") ||
              (afterClose1 === "!" && afterClose2 === "="));
          const isChainedDescriptorCall =
            (afterClose1 === "." || afterClose1 === "?.") &&
            (afterClose2 === "value" || afterClose2 === "get") &&
            (afterClose3 === "(" || (afterClose3 === "?." && tokens[closeRefl + 4]?.text === "("));
          let suspiciousRefl =
            (tok.text === "getPrototypeOf" && !isPlainProtoEqualityCheck) ||
            isChainedDescriptorCall;
          for (let k = i + 2; k < closeRefl; k++) {
            const kt = tokens[k];
            if (!kt) continue;
            if (
              kt.text === "=>" ||
              kt.text === "function" ||
              kt.text === "this" ||
              (kt.kind === "id" &&
                (GLOBAL_CONTAINER_ROOTS.has(kt.text) ||
                  aliases.globalContainerAliases.has(kt.text) ||
                  aliases.namespaceNames.has(kt.text) ||
                  aliases.directNames.has(kt.text))) ||
              (kt.text === "+" &&
                (tokens[k - 1]?.kind === "str" || tokens[k + 1]?.kind === "str")) ||
              (kt.kind === "str" && FORBIDDEN_REFLECTION_STRINGS.has(tokenStringValue(kt)))
            ) {
              suspiciousRefl = true;
              break;
            }
          }
          if (suspiciousRefl) {
            flaggedCallOpenParens.add(i + 1);
            offences.push({
              file,
              machineName: "<dynamic-evasion>",
              reason: `suspicious reflection call "${tok.text}(...)" refused in correlation-audited source`,
            });
            continue;
          }
        }
      }

      // `process.binding` / `process.getBuiltinModule` / `process.dlopen`
      if (
        tok.text === "process" &&
        (tokens[i + 1]?.text === "." || tokens[i + 1]?.text === "?.") &&
        tokens[i + 2]?.kind === "id" &&
        FORBIDDEN_PROCESS_PROPS.has(tokens[i + 2]?.text ?? "")
      ) {
        offences.push({
          file,
          machineName: "<dynamic-evasion>",
          reason: `forbidden process.${tokens[i + 2]?.text} loader access in correlation-audited source`,
        });
        continue;
      }

      // `module.parent` / `module.children` / `module._load` / `module._compile` (including `(module).parent`) and bare `module` escape
      if (
        tok.kind === "id" &&
        FORBIDDEN_MODULE_PROPS.has(tok.text) &&
        !typeIndices.has(i) &&
        (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.")
      ) {
        const recvStart = findMemberChainStart(tokens, i - 2);
        let forbiddenOwner: string | null = null;
        for (let r = recvStart; r < i - 1; r++) {
          const rt = tokens[r];
          if (
            rt?.kind === "id" &&
            !typeIndices.has(r) &&
            !aliases.shadowedGlobalTokenIndices.has(r) &&
            tokens[r - 1]?.text !== "." &&
            tokens[r - 1]?.text !== "?." &&
            (rt.text === "module" || aliases.globalContainerAliases.has(rt.text))
          ) {
            forbiddenOwner = rt.text;
            break;
          }
        }
        if (forbiddenOwner !== null) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: `forbidden ${forbiddenOwner}.${tok.text} module-graph access in correlation-audited source`,
          });
          continue;
        }
      }

      if (
        tok.kind === "id" &&
        tok.text === "module" &&
        !typeIndices.has(i) &&
        !aliases.shadowedGlobalTokenIndices.has(i) &&
        tokens[i - 1]?.text !== "." &&
        tokens[i - 1]?.text !== "?." &&
        tokens[i - 1]?.text !== "typeof" &&
        !isRealObjectOrPatternPropertyKey(tokens, i) &&
        tokens[i + 1]?.text !== "." &&
        tokens[i + 1]?.text !== "?." &&
        tokens[i + 1]?.text !== "["
      ) {
        let isBareArrowParamModule = tokens[i + 1]?.text === "=>";
        if (!isBareArrowParamModule) {
          for (let mIdx = i - 1; mIdx >= 0; mIdx--) {
            if (
              !typeIndices.has(mIdx) &&
              tokens[mIdx]?.kind === "id" &&
              tokens[mIdx]?.text === "module" &&
              tokens[mIdx + 1]?.text === "=>" &&
              tokens[mIdx - 1]?.text !== "." &&
              tokens[mIdx - 1]?.text !== "?."
            ) {
              const bRange = findParamBodyRange(tokens, mIdx);
              if (bRange !== null && i >= bRange[0] && i <= bRange[1]) {
                isBareArrowParamModule = true;
                break;
              }
            }
          }
        }
        const isParamBoundModule =
          isBareArrowParamModule ||
          paramSpans.some(([openP, closeP]) => {
            if (i < openP) return false;
            const modParamIdx = findDeclaredParamBindingIndex(tokens, openP, closeP, "module");
            if (modParamIdx === -1) return false;
            if (i <= closeP) return i >= modParamIdx;
            const bRange = findParamBodyRange(tokens, closeP);
            return bRange !== null && i >= bRange[0] && i <= bRange[1];
          });
        let isBlockBoundVarOrFnModule = false;
        if (!isParamBoundModule) {
          let bd = 0;
          for (let back = i - 1; back >= 0; back--) {
            if (tokens[back]?.text === "}") bd++;
            else if (tokens[back]?.text === "{") {
              if (bd > 0) {
                bd--;
                continue;
              }
              if (classOrObjBraces.has(back) || typeIndices.has(back)) {
                continue;
              }
              const closeBlock = findMatchingIndex(tokens, back, "{", "}");
              if (closeBlock !== -1 && i < closeBlock) {
                let innerBd = 0;
                for (let s = back + 1; s < closeBlock; s++) {
                  if (tokens[s]?.text === "{") innerBd++;
                  else if (tokens[s]?.text === "}") innerBd = Math.max(0, innerBd - 1);
                  else if (
                    innerBd === 0 &&
                    tokens[s]?.kind === "id" &&
                    tokens[s]?.text === "module" &&
                    (tokens[s - 1]?.text === "function" ||
                      ((tokens[s - 1]?.text === "const" ||
                        tokens[s - 1]?.text === "let" ||
                        (tokens[s - 1]?.text === "var" && isInsideNonArrowFunctionBody(s))) &&
                        s < i &&
                        !(tokens[s + 1]?.text === "=" && tokens[s + 2]?.text === "module")))
                  ) {
                    isBlockBoundVarOrFnModule = true;
                    break;
                  }
                }
                if (isBlockBoundVarOrFnModule) break;
              }
            }
          }
        }
        if (!isParamBoundModule && !isBlockBoundVarOrFnModule) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason:
              "passing, aliasing, or storing bare CJS module object refused in correlation-audited source",
          });
          continue;
        }
      }
    }

    // Computed bracket indexing `expr[key]`:
    // Allow normal data/array/map indexing (`LIMITS[plan]`, `arr[idx]`, `process.env[k]`, `const { [h]: v } = headers`)
    // while refusing computed indexing on module namespaces, globals/CJS roots, inline functions, or string-concat keys.
    if (tok.text === "[" && !typeIndices.has(i)) {
      const prev = tokens[i - 1];
      const isComputedPropertyAccess =
        prev !== undefined &&
        ((prev.kind === "id" && !EXPRESSION_PREFIX_KEYWORDS.has(prev.text)) ||
          prev.kind === "num" ||
          prev.kind === "str" ||
          prev.text === ")" ||
          prev.text === "]" ||
          prev.text === "}" ||
          prev.text === "?." ||
          prev.text === "!");
      if (isComputedPropertyAccess) {
        const closeB = findMatchingIndex(tokens, i, "[", "]");
        if (closeB === -1) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: "malformed computed bracket access refused",
          });
          continue;
        }
        const afterClose = tokens[closeB + 1]?.text;
        const isDirectBracketCall =
          afterClose === "(" || (afterClose === "?." && tokens[closeB + 2]?.text === "(");
        let baseEndIdx = tokens[i - 1]?.text === "?." ? i - 2 : i - 1;
        while (baseEndIdx >= 0 && tokens[baseEndIdx]?.text === "!") baseEndIdx--;
        const rawBaseTok = tokens[baseEndIdx];
        let isBrainfsmBindingBase =
          rawBaseTok?.kind === "id" &&
          (aliases.directNames.has(rawBaseTok.text) ||
            aliases.namespaceNames.has(rawBaseTok.text) ||
            aliases.starNamespaceNames.has(rawBaseTok.text));
        if (!isBrainfsmBindingBase && rawBaseTok?.text === ")") {
          let pd = 1;
          let openP = baseEndIdx - 1;
          while (openP >= 0 && pd > 0) {
            if (tokens[openP]?.text === ")") pd++;
            else if (tokens[openP]?.text === "(") pd--;
            openP--;
          }
          for (let m = openP + 2; m < baseEndIdx; m++) {
            const mt = tokens[m];
            if (
              mt?.kind === "id" &&
              (aliases.directNames.has(mt.text) ||
                aliases.namespaceNames.has(mt.text) ||
                aliases.starNamespaceNames.has(mt.text))
            ) {
              isBrainfsmBindingBase = true;
              break;
            }
          }
        }
        if (!isBrainfsmBindingBase) {
          // Allow numeric array/arguments indexing (`arr[0]`, `arguments[0]`) unless base is a global container or invoked
          const isGlobalBase =
            (rawBaseTok?.kind === "id" &&
              rawBaseTok.text !== "arguments" &&
              (GLOBAL_CONTAINER_ROOTS.has(rawBaseTok.text) ||
                aliases.globalContainerAliases.has(rawBaseTok.text))) ||
            isUnaliasedGlobalThisBase(tokens, i, typeIndices);
          if (!isDirectBracketCall && !isGlobalBase && isSimpleNumericIndex(tokens, i, closeB)) {
            continue;
          }
          // Allow unshadowed `Symbol(...)` / non-internal `Symbol.for(...)` keys when not directly called (`(globalThis as Registry)[WRITER]`, `registry[REGISTERED]`)
          if (!isDirectBracketCall && isSimpleSymbolKey(tokens, i, closeB, safeSymbolConstNames)) {
            continue;
          }
        }
        const baseViolation = inspectComputedBracketBase(tokens, i, aliases, closeB);
        if (baseViolation !== null) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason: baseViolation,
          });
          continue;
        }
        const isCalledOrChained =
          isDirectBracketCall ||
          afterClose === "[" ||
          (afterClose === "?." && tokens[closeB + 2]?.text === "[") ||
          ((afterClose === "." || afterClose === "?.") &&
            (tokens[closeB + 2]?.text === "constructor" ||
              tokens[closeB + 2]?.text === "call" ||
              tokens[closeB + 2]?.text === "apply" ||
              tokens[closeB + 2]?.text === "bind"));
        if (
          bracketContainsSuspiciousKeyExpr(
            tokens,
            i,
            closeB,
            isCalledOrChained || isInsideCorrelateBody(i),
          )
        ) {
          offences.push({
            file,
            machineName: "<dynamic-evasion>",
            reason:
              "computed bracket access with concatenated, encoded, or reflection property name refused",
          });
        }
      }
    }
  }

  const accountedCallNameIndices = new Set<number>();
  const accountedNamespaceIndices = new Set<number>();

  const findCallOpenParen = (afterNameIdx: number, calleeStartIdx = afterNameIdx - 1): number => {
    const afterOpt = tokens[afterNameIdx]?.text === "?." ? afterNameIdx + 1 : afterNameIdx;
    const afterGen = skipBalancedAngleBrackets(tokens, afterOpt);
    const afterGenOpt = tokens[afterGen]?.text === "?." ? afterGen + 1 : afterGen;
    if (tokens[afterGenOpt]?.text === "(") return afterGenOpt;
    // Compiler CJS indirect call wrapper: `(0, ns.defineMachine)({...})` or `(0, directAlias)({...})`
    if (
      tokens[calleeStartIdx - 3]?.text === "(" &&
      tokens[calleeStartIdx - 2]?.text === "0" &&
      tokens[calleeStartIdx - 1]?.text === "," &&
      tokens[afterGenOpt]?.text === ")"
    ) {
      const afterIndirectClose =
        tokens[afterGenOpt + 1]?.text === "?." ? afterGenOpt + 2 : afterGenOpt + 1;
      return tokens[afterIndirectClose]?.text === "(" ? afterIndirectClose : -1;
    }
    return -1;
  };

  const auditedConfigOpenBraces = new Set<number>();

  // Locate every valid direct or member call to `defineMachine` (or tracked alias)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "id") continue;

    let callNameIdx = -1;
    let openParen = -1;

    if (
      aliases.directNames.has(tok.text) &&
      !aliases.declarationTokenIndices.has(i) &&
      tokens[i - 1]?.text !== "." &&
      tokens[i - 1]?.text !== "?."
    ) {
      const prev = tokens[i - 1]?.text;
      const directParen = findCallOpenParen(i + 1, i);
      // Allow `typeof defineMachine` inside TypeScript type annotations (e.g. `Parameters<typeof defineMachine>[0]`) when not called
      if (typeIndices.has(i) && prev === "typeof" && directParen === -1) {
        accountedCallNameIndices.add(i);
        continue;
      }
      if (directParen !== -1 && prev !== "function" && prev !== "class") {
        callNameIdx = i;
        openParen = directParen;
        accountedCallNameIndices.add(i);
      }
    } else if (aliases.namespaceNames.has(tok.text) && !aliases.declarationTokenIndices.has(i)) {
      const prev = tokens[i - 1]?.text;
      const dot = tokens[i + 1]?.text;
      const member = tokens[i + 2];
      const nsParen =
        (dot === "." || dot === "?.") && member?.kind === "id" ? findCallOpenParen(i + 3, i) : -1;
      // Never skip runtime calls (`fsm.defineMachine(...)` or `fsm.defineMachine?.(...)`) even if misclassified into `typeIndices`
      if (
        nsParen === -1 &&
        typeIndices.has(i) &&
        (prev === "typeof" || (dot === "." && member?.kind === "id" && typeIndices.has(i + 2)))
      ) {
        accountedNamespaceIndices.add(i);
        if (dot === "." && member?.kind === "id" && typeIndices.has(i + 2)) {
          accountedCallNameIndices.add(i + 2);
        }
        continue;
      }
      if ((dot === "." || dot === "?.") && member?.kind === "id") {
        if (member.text === "defineMachine") {
          if (nsParen !== -1) {
            accountedNamespaceIndices.add(i);
            callNameIdx = i + 2;
            openParen = nsParen;
            accountedCallNameIndices.add(callNameIdx);
          }
        } else if (
          aliases.directBrainfsmNamespaceNames.has(tok.text) &&
          SAFE_DIRECT_BRAINFSM_NAMESPACE_MEMBERS.has(member.text)
        ) {
          accountedNamespaceIndices.add(i);
          continue;
        }
      }
    } else if (
      tok.text === "defineMachine" &&
      !accountedCallNameIndices.has(i) &&
      (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.")
    ) {
      const chainedParen = findCallOpenParen(i + 1);
      if (typeIndices.has(i) && chainedParen === -1) {
        accountedCallNameIndices.add(i);
        continue;
      }
      if (chainedParen !== -1) {
        callNameIdx = i;
        openParen = chainedParen;
        accountedCallNameIndices.add(i);
      } else if (!aliases.declarationTokenIndices.has(i)) {
        offences.push({
          file,
          machineName: "<unaccounted-reference>",
          reason:
            'unaccounted member reference ".defineMachine" (call receiver.defineMachine({...}) directly)',
        });
        accountedCallNameIndices.add(i);
        continue;
      }
    }

    if (callNameIdx === -1 || openParen === -1) continue;

    checkedMachines++;
    const closeParen = findMatchingIndex(tokens, openParen, "(", ")");
    if (closeParen === -1) {
      offences.push({
        file,
        machineName: "<unknown>",
        reason: "malformed defineMachine(...) call",
      });
      continue;
    }

    const firstArg = tokens[openParen + 1];
    if (firstArg?.text !== "{") {
      offences.push({
        file,
        machineName: "<dynamic>",
        reason:
          "non-literal config argument passed to defineMachine(...); pass an inline object literal",
      });
      continue;
    }
    auditedConfigOpenBraces.add(openParen + 1);

    const closeConfigBrace = findMatchingIndex(tokens, openParen + 1, "{", "}");
    if (closeConfigBrace === -1 || closeConfigBrace > closeParen) {
      offences.push({
        file,
        machineName: "<dynamic>",
        reason: "malformed object literal passed to defineMachine(...)",
      });
      continue;
    }

    const afterBrace = tokens[closeConfigBrace + 1];
    let validTrailing =
      closeConfigBrace + 1 === closeParen ||
      (afterBrace?.text === "," && closeConfigBrace + 2 === closeParen);
    if (!validTrailing && (afterBrace?.text === "as" || afterBrace?.text === "satisfies")) {
      const tailEnd = tokens[closeParen - 1]?.text === "," ? closeParen - 2 : closeParen - 1;
      validTrailing =
        tailEnd >= closeConfigBrace + 1 &&
        isPureTypeAssertionTail(tokens, closeConfigBrace + 1, tailEnd);
    }
    if (!validTrailing) {
      offences.push({
        file,
        machineName: "<dynamic>",
        reason: "extra arguments or trailing runtime expression in defineMachine(...) call",
      });
      continue;
    }

    const inspection = inspectConfigObjectTokens(
      tokens,
      openParen + 1,
      closeConfigBrace,
      isTopLevelEagerDefineMachineCall(tokens, openParen, typeIndices)
        ? cjsSingleExports
        : undefined,
    );
    if (inspection.errorReason !== null) {
      offences.push({
        file,
        machineName: inspection.machineName,
        reason: inspection.errorReason,
      });
      continue;
    }

    if (inspection.correlateRef === null) {
      offences.push({
        file,
        machineName: inspection.machineName,
        reason:
          "defineMachine passes no correlate property; pass an in-file exported projection function",
      });
      continue;
    }

    const proj = projections.get(inspection.correlateRef);
    if (!proj) {
      offences.push({
        file,
        machineName: inspection.machineName,
        reason: `correlate "${inspection.correlateRef}" is not a module-top-level in-file exported projection in ${file}`,
      });
      continue;
    }

    if (
      isProjectionNameShadowed(
        tokens,
        paramSpans,
        inspection.correlateRef,
        proj.declIdx,
        typeIndices,
      )
    ) {
      offences.push({
        file,
        machineName: inspection.machineName,
        reason: `correlate identifier "${inspection.correlateRef}" is shadowed or reassigned; use an unshadowed top-level exported projection name`,
      });
      continue;
    }

    if (!proj.valid) {
      offences.push({
        file,
        machineName: inspection.machineName,
        reason: proj.reason ?? `invalid correlation projection "${inspection.correlateRef}"`,
      });
    }
  }

  // Fail closed on any unaccounted reference to `defineMachine`, any tracked alias, or any `brainfsm` namespace
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "id") continue;

    if (
      aliases.directNames.has(tok.text) &&
      !aliases.declarationTokenIndices.has(i) &&
      !accountedCallNameIndices.has(i)
    ) {
      const prev = tokens[i - 1]?.text;
      const next = tokens[i + 1]?.text;
      if (prev === "." || prev === "?.") continue;
      if (next === ":" && (prev === "{" || prev === ",")) continue;
      offences.push({
        file,
        machineName: "<unaccounted-reference>",
        reason: `unaccounted reference or indirect invocation of "${tok.text}" (call defineMachine({...}) directly)`,
      });
    }

    if (
      aliases.namespaceNames.has(tok.text) &&
      !aliases.declarationTokenIndices.has(i) &&
      !accountedNamespaceIndices.has(i)
    ) {
      const prev = tokens[i - 1]?.text;
      if (prev === "." || prev === "?.") continue;
      offences.push({
        file,
        machineName: "<namespace-evasion>",
        reason: `unaccounted access to module namespace "${tok.text}" (computed bracket, reflection, or dynamic alias refused)`,
      });
    }
  }

  // Fail closed on untracked wrapper calls passing a full machine-config object `{ name, events: {...}, initial, transitions: {...} }`
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i]?.text !== "{" || typeIndices.has(i) || auditedConfigOpenBraces.has(i)) {
      continue;
    }
    if (tokens[i - 1]?.text !== "(") continue;
    const prevCallee = tokens[i - 2]?.text ?? "";
    if (
      prevCallee === "if" ||
      prevCallee === "while" ||
      prevCallee === "for" ||
      prevCallee === "switch" ||
      prevCallee === "catch" ||
      prevCallee === "return" ||
      prevCallee === "=" ||
      prevCallee === "=>"
    ) {
      continue;
    }
    const closeObj = findMatchingIndex(tokens, i, "{", "}");
    if (closeObj === -1) continue;
    let hasNameKey = false;
    let hasInitialKey = false;
    let hasEventsObj = false;
    let hasTransitionsObj = false;
    let wrappedName = "<wrapper-call>";
    let k = i + 1;
    let atPropStart = true;
    while (k < closeObj) {
      const kt = tokens[k];
      if (!kt) {
        k++;
        continue;
      }
      if (kt.text === "{" || kt.text === "(" || kt.text === "[") {
        const cl = findMatchingIndex(
          tokens,
          k,
          kt.text,
          kt.text === "{" ? "}" : kt.text === "(" ? ")" : "]",
        );
        if (cl === -1) break;
        k = cl + 1;
        atPropStart = false;
        continue;
      }
      if (kt.text === ",") {
        atPropStart = true;
        k++;
        continue;
      }
      if (atPropStart && (kt.kind === "id" || kt.kind === "str")) {
        const keyName = tokenStringValue(kt);
        const afterKey = tokens[k + 1]?.text;
        if (afterKey === ":") {
          const valTok = tokens[k + 2];
          if (keyName === "name") {
            hasNameKey = true;
            const valStr = tokenStringValue(valTok);
            if (valTok?.kind === "str" && valStr.length > 0) {
              wrappedName = valStr;
            }
          } else if (keyName === "initial") {
            hasInitialKey = true;
          } else if (keyName === "events" && valTok?.text === "{") {
            hasEventsObj = true;
          } else if (keyName === "transitions" && valTok?.text === "{") {
            hasTransitionsObj = true;
          }
          atPropStart = false;
          k += 2;
          continue;
        }
        if (afterKey === "," || afterKey === "}") {
          if (keyName === "name") hasNameKey = true;
          else if (keyName === "initial") hasInitialKey = true;
          atPropStart = false;
          k++;
          continue;
        }
      }
      atPropStart = false;
      k++;
    }
    if (hasNameKey && hasInitialKey && hasEventsObj && hasTransitionsObj) {
      offences.push({
        file,
        machineName: wrappedName,
        reason:
          "untracked wrapper call passing a machine config object without calling defineMachine({...}) directly",
      });
    }
  }

  return {
    checkedMachines,
    offences,
    localModuleSpecifiers: Array.from(aliases.localModuleSpecifiers),
    bareModuleSpecifiers: Array.from(aliases.bareModuleSpecifiers),
  };
}

/**
 * Scan a single TypeScript/TSX source string in memory (isomorphic, zero `node:fs` dependency).
 */
export function scanCorrelatedMachinesInSource(
  file: string,
  source: string,
): CorrelatedMachinesScanReport {
  const report = scanCorrelatedMachinesInSourceInternal(file, source);
  return {
    checkedMachines: report.checkedMachines,
    offences: report.offences,
  };
}

const DEFAULT_INCLUDE_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];
const DEFAULT_EXCLUDE_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "__tests__"]);

const MAX_PACKAGE_WRAPPER_PROBE_FILES = 64;
const FAST_SPECIFIER_RE =
  /\b(?:from|import)\s*["']([^"'\r\n]{1,256})["']|\b(?:import|require)\s*\(\s*["']([^"'\r\n]{1,256})["']\s*\)/g;

function extractModuleSpecifiersFast(sourceText: string): {
  readonly relative: string[];
  readonly subpath: string[];
  readonly bare: string[];
  readonly nonCommentCode?: string | undefined;
  readonly hasBrainfsmStringLiteral?: boolean | undefined;
  readonly hasDynamicModuleCall?: boolean | undefined;
} {
  const relativeSpecs = new Set<string>();
  const subpathSpecs = new Set<string>();
  const bareSpecs = new Set<string>();
  for (const m of sourceText.matchAll(FAST_SPECIFIER_RE)) {
    const raw = m[1] ?? m[2] ?? "";
    const stripped = stripModuleQueryAndHash(raw);
    for (const spec of stripped !== raw ? [raw, stripped] : [stripped]) {
      if (spec.length === 0 || spec.length > 256) continue;
      if (isRelativeModuleSpecifier(spec)) {
        relativeSpecs.add(spec);
      } else if (spec.startsWith("#")) {
        subpathSpecs.add(spec);
      } else if (!spec.startsWith("node:") && !/\s/.test(spec)) {
        bareSpecs.add(spec);
      }
    }
  }
  return {
    relative: Array.from(relativeSpecs),
    subpath: Array.from(subpathSpecs),
    bare: Array.from(bareSpecs),
  };
}

const SAFE_NM_NON_LOADER_BUILTINS: ReadonlySet<string> = new Set([
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "crypto",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "net",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "stream",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "timers",
  "timers/promises",
  "tls",
  "tty",
  "url",
  "util",
  "util/types",
  "zlib",
]);

function isSafeNmNonLoaderBuiltin(rawSpec: string): boolean {
  const spec = rawSpec.startsWith("node:") ? rawSpec.slice(5) : rawSpec;
  return SAFE_NM_NON_LOADER_BUILTINS.has(spec);
}

const QUICK_NM_LOADER_WORD_RE =
  /\b(?:import|require|eval|Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction|createRequire|getBuiltinModule|dlopen|_linkedBinding|mainModule|runInThisContext|runInNewContext|runInContext|compileFunction|unescape|decodeURIComponent)\b|\bBuffer\s*\.\s*from\b|\b(?:module|exports|globalThis|global|Reflect|process)\s*(?:\?\.)?\[|\bconstructor\s*(?:\?\.)?\.\s*constructor\b/;

function hasNonLiteralModuleOrCodeLoaderInTokens(
  modTokens: readonly CodeToken[],
  modTypeIndices: ReadonlySet<number>,
  forNodeModules = false,
): boolean {
  let hasNmObfuscatedBrainfsmHint = false;
  if (forNodeModules) {
    for (let idx = 0; idx < modTokens.length; idx++) {
      const t = modTokens[idx];
      if (!t) continue;
      if (t.kind === "str" && /(?:brain|fsm|\bimport\s*\()/i.test(tokenStringValue(t))) {
        hasNmObfuscatedBrainfsmHint = true;
        break;
      }
      if (
        t.kind === "str" &&
        modTokens[idx + 1]?.text === "+" &&
        !modTokens[idx + 1]?.lineBreakBefore &&
        modTokens[idx + 2]?.kind === "str" &&
        !modTokens[idx + 2]?.lineBreakBefore
      ) {
        hasNmObfuscatedBrainfsmHint = true;
        break;
      }
      if (
        t.kind === "str" &&
        (modTokens[idx + 1]?.text === "." || modTokens[idx + 1]?.text === "?.") &&
        (modTokens[idx + 2]?.text === "concat" ||
          modTokens[idx + 2]?.text === "replace" ||
          modTokens[idx + 2]?.text === "replaceAll" ||
          modTokens[idx + 2]?.text === "split" ||
          modTokens[idx + 2]?.text === "slice" ||
          modTokens[idx + 2]?.text === "substring") &&
        modTokens[idx + 3]?.text === "("
      ) {
        hasNmObfuscatedBrainfsmHint = true;
        break;
      }
      if (t.text === "[" && modTokens[idx + 1]?.kind === "str") {
        const closeArr = findMatchingIndex(modTokens, idx, "[", "]");
        if (
          closeArr !== -1 &&
          (modTokens[closeArr + 1]?.text === "." || modTokens[closeArr + 1]?.text === "?.") &&
          (modTokens[closeArr + 2]?.text === "join" || modTokens[closeArr + 2]?.text === "reverse")
        ) {
          hasNmObfuscatedBrainfsmHint = true;
          break;
        }
      }
      if (
        (t.text === "." || t.text === "?.") &&
        modTokens[idx + 1]?.text === "toString" &&
        modTokens[idx + 2]?.text === "(" &&
        modTokens[idx + 3]?.kind === "num" &&
        modTokens[idx + 3]?.text !== "10" &&
        modTokens[idx + 4]?.text === ")"
      ) {
        hasNmObfuscatedBrainfsmHint = true;
        break;
      }
      if (
        t.kind === "id" &&
        ((t.text === "Reflect" &&
          (modTokens[idx + 1]?.text === "." || modTokens[idx + 1]?.text === "?.") &&
          (modTokens[idx + 2]?.text === "construct" || modTokens[idx + 2]?.text === "apply")) ||
          (t.text === "Function" &&
            (modTokens[idx + 1]?.text === "." || modTokens[idx + 1]?.text === "?.") &&
            (modTokens[idx + 2]?.text === "call" ||
              modTokens[idx + 2]?.text === "apply" ||
              modTokens[idx + 2]?.text === "bind")))
      ) {
        hasNmObfuscatedBrainfsmHint = true;
        break;
      }
      if (
        t.kind === "id" &&
        (t.text === "fromCharCode" ||
          t.text === "fromCodePoint" ||
          t.text === "TextDecoder" ||
          ((t.text === "atob" || t.text === "unescape" || t.text === "decodeURIComponent") &&
            modTokens[idx - 1]?.text !== "." &&
            modTokens[idx - 1]?.text !== "?." &&
            modTokens[idx - 1]?.text !== "function" &&
            modTokens[idx + 1]?.text === "(") ||
          (t.text === "Buffer" &&
            modTokens[idx + 1]?.text === "." &&
            modTokens[idx + 2]?.text === "from"))
      ) {
        hasNmObfuscatedBrainfsmHint = true;
        break;
      }
    }
  }

  for (let i = 0; i < modTokens.length; i++) {
    const tk = modTokens[i];
    if (!tk || modTypeIndices.has(i) || tk.kind !== "id") continue;
    const prevText = modTokens[i - 1]?.text;
    const nextText = modTokens[i + 1]?.text;
    const isObjPropKey = isRealObjectOrPatternPropertyKey(modTokens, i);
    if (
      (prevText === "." || prevText === "?.") &&
      tk.text === "constructor" &&
      (!forNodeModules
        ? !(
            nextText === "." &&
            modTokens[i + 2]?.text === "name" &&
            !isAssignmentOrUpdateAfter(modTokens, i + 2)
          )
        : (nextText === "." || nextText === "?.") && modTokens[i + 2]?.text === "constructor")
    ) {
      return true;
    }
    if (
      prevText !== "." &&
      prevText !== "?." &&
      !isObjPropKey &&
      (tk.text === "module" ||
        (!forNodeModules && tk.text === "exports") ||
        tk.text === "globalThis" ||
        tk.text === "global" ||
        tk.text === "Reflect" ||
        tk.text === "process") &&
      (nextText === "[" || (nextText === "?." && modTokens[i + 2]?.text === "["))
    ) {
      if (forNodeModules && tk.text === "module" && nextText === "[") {
        const closeModBr = findMatchingIndex(modTokens, i + 1, "[", "]");
        if (closeModBr !== -1) {
          const directSpecTok = modTokens[closeModBr + 2];
          if (
            modTokens[closeModBr + 1]?.text === "(" &&
            directSpecTok?.kind === "str" &&
            modTokens[closeModBr + 3]?.text === ")" &&
            isSafeNmNonLoaderBuiltin(tokenStringValue(directSpecTok))
          ) {
            continue;
          }
          let afterChain = closeModBr + 1;
          while (modTokens[afterChain]?.text === ")") afterChain++;
          const callSpecTok = modTokens[afterChain + 5];
          if (
            modTokens[afterChain]?.text === "." &&
            modTokens[afterChain + 1]?.text === "call" &&
            modTokens[afterChain + 2]?.text === "(" &&
            modTokens[afterChain + 3]?.kind === "id" &&
            modTokens[afterChain + 4]?.text === "," &&
            callSpecTok?.kind === "str" &&
            modTokens[afterChain + 6]?.text === ")" &&
            isSafeNmNonLoaderBuiltin(tokenStringValue(callSpecTok))
          ) {
            continue;
          }
        }
      }
      return true;
    }
    if (
      !forNodeModules &&
      ((tk.text === "__proto__" && (prevText === "." || prevText === "?.")) ||
        (tk.text === "arguments" && prevText !== "." && prevText !== "?." && !isObjPropKey) ||
        (FORBIDDEN_MODULE_PROPS.has(tk.text) && (prevText === "." || prevText === "?.")) ||
        (tk.text === "prototype" &&
          (prevText === "." || prevText === "?.") &&
          !(
            (nextText === "." || nextText === "?.") &&
            modTokens[i + 2]?.kind === "id" &&
            modTokens[i + 2]?.text !== "valueOf" &&
            modTokens[i + 2]?.text !== "constructor" &&
            !isAssignmentOrUpdateAfter(modTokens, i + 2) &&
            (((modTokens[i + 3]?.text === "." || modTokens[i + 3]?.text === "?.") &&
              (modTokens[i + 4]?.text === "call" ||
                modTokens[i + 4]?.text === "apply" ||
                modTokens[i + 4]?.text === "bind")) ||
              (modTokens[i - 2]?.kind === "id" &&
                modTokens[i - 3]?.text !== "." &&
                modTokens[i - 3]?.text !== "?." &&
                SAFE_BUILTIN_PROTO_METHODS[modTokens[i - 2]?.text ?? ""]?.has(
                  modTokens[i + 2]?.text ?? "",
                ) === true &&
                modTokens[i + 3]?.text !== "(" &&
                !(modTokens[i + 3]?.text === "?." && modTokens[i + 4]?.text === "(")))
          ) &&
          !isEqualityOperatorStartingAt(modTokens, i + 1) &&
          !isEqualityOperatorEndingAt(modTokens, findMemberChainStart(modTokens, i - 2) - 1)))
    ) {
      return true;
    }
    if (DYNAMIC_MODULE_OR_CODE_LOADER_IDS.has(tk.text)) {
      if (tk.text === "Function" && prevText === "instanceof") {
        continue;
      }
      if (
        tk.text === "Function" &&
        nextText === "." &&
        modTokens[i + 2]?.text === "prototype" &&
        (modTokens[i + 3]?.text === "." || modTokens[i + 3]?.text === "?.") &&
        modTokens[i + 4]?.kind === "id" &&
        modTokens[i + 4]?.text !== "valueOf" &&
        modTokens[i + 4]?.text !== "constructor" &&
        (modTokens[i + 5]?.text === "." || modTokens[i + 5]?.text === "?.") &&
        (modTokens[i + 6]?.text === "call" ||
          modTokens[i + 6]?.text === "apply" ||
          modTokens[i + 6]?.text === "bind") &&
        !isAssignmentOrUpdateAfter(modTokens, i + 4)
      ) {
        continue;
      }
      if (isObjPropKey) {
        continue;
      }
      if (forNodeModules) {
        if (
          tk.text === "Function" ||
          tk.text === "AsyncFunction" ||
          tk.text === "GeneratorFunction" ||
          tk.text === "AsyncGeneratorFunction" ||
          tk.text === "runInContext"
        ) {
          let hasCallArgObfuscation = false;
          if (nextText === "(") {
            const closeFnArgs = findMatchingIndex(modTokens, i + 1, "(", ")");
            if (closeFnArgs !== -1) {
              for (let a = i + 2; a < closeFnArgs; a++) {
                if (
                  modTokens[a]?.kind === "str" &&
                  modTokens[a + 1]?.text === "+" &&
                  modTokens[a + 2]?.kind === "str"
                ) {
                  hasCallArgObfuscation = true;
                  break;
                }
                if (
                  (modTokens[a]?.text === "." || modTokens[a]?.text === "?.") &&
                  modTokens[a + 1]?.text === "join" &&
                  modTokens[a + 2]?.text === "("
                ) {
                  hasCallArgObfuscation = true;
                  break;
                }
              }
            }
          }
          if (!hasNmObfuscatedBrainfsmHint && !hasCallArgObfuscation) {
            continue;
          }
        }
        if (tk.text === "createRequire") {
          const isNamedImportOrDestructure =
            (prevText === "{" || prevText === ",") &&
            (nextText === "}" || nextText === "," || nextText === "as");
          if (isNamedImportOrDestructure) {
            continue;
          }
          if (nextText === "(") {
            const closeCr = findMatchingIndex(modTokens, i + 1, "(", ")");
            if (
              closeCr !== -1 &&
              modTokens[closeCr + 1]?.text === "." &&
              modTokens[closeCr + 2]?.text === "resolve" &&
              modTokens[closeCr + 3]?.text === "("
            ) {
              continue;
            }
          }
        }
      }
      return true;
    }
    if (tk.text === "import") {
      if (prevText === "." || prevText === "?." || isObjPropKey || nextText === ".") {
        continue;
      }
      let openIdx = -1;
      if (nextText === "(") {
        openIdx = i + 1;
      } else if (nextText === "?." && modTokens[i + 2]?.text === "(") {
        openIdx = i + 2;
      }
      if (openIdx !== -1) {
        const argTok = modTokens[openIdx + 1];
        const afterArg = modTokens[openIdx + 2]?.text;
        const isPlainLiteral = argTok?.kind === "str" && (afterArg === ")" || afterArg === ",");
        if (!isPlainLiteral) {
          return true;
        }
      }
      continue;
    }
    if (tk.text === "require") {
      if (prevText === "typeof" || isObjPropKey) {
        continue;
      }
      if (
        prevText === "function" &&
        (modTokens[i - 2]?.text === "declare" ||
          (modTokens[i - 2]?.text === "async" && modTokens[i - 3]?.text === "declare"))
      ) {
        continue;
      }
      if (forNodeModules && (prevText === "." || prevText === "?.")) {
        if (
          nextText === "(" &&
          modTokens[i + 2]?.kind === "str" &&
          modTokens[i + 3]?.text === ")" &&
          tokenStringValue(modTokens[i + 2]) !== "brainfsm" &&
          !tokenStringValue(modTokens[i + 2]).startsWith("brainfsm/")
        ) {
          continue;
        }
        if (nextText === "&" && modTokens[i + 2]?.text === "&") {
          continue;
        }
      }
      if (prevText !== "." && prevText !== "?.") {
        if (nextText === "." || nextText === "?.") {
          const metaProp = modTokens[i + 2]?.text;
          const afterMeta = modTokens[i + 3]?.text;
          if (metaProp === "main" && afterMeta !== "." && afterMeta !== "?." && afterMeta !== "[") {
            continue;
          }
          if (
            metaProp === "resolve" &&
            afterMeta === "(" &&
            modTokens[i + 4]?.kind === "str" &&
            modTokens[i + 5]?.text === ")"
          ) {
            continue;
          }
        }
        if (
          nextText === "(" &&
          modTokens[i + 2]?.kind === "str" &&
          modTokens[i + 3]?.text === ")"
        ) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

function extractModuleSpecifiersLexed(sourceText: string): {
  readonly relative: string[];
  readonly subpath: string[];
  readonly bare: string[];
  readonly nonCommentCode: string;
  readonly hasBrainfsmStringLiteral: boolean;
  readonly hasDynamicModuleCall: boolean;
} {
  const relativeSpecs = new Set<string>();
  const subpathSpecs = new Set<string>();
  const bareSpecs = new Set<string>();
  let hasBrainfsmStringLiteral = false;
  const recordCandidate = (rawSpec: string): void => {
    const decoded = decodeCodePointEscapes(rawSpec);
    const stripped = stripModuleQueryAndHash(decoded);
    for (const spec of stripped !== decoded ? [decoded, stripped] : [stripped]) {
      if (spec.length === 0 || spec.length > 256 || spec.includes("\n") || spec.includes("\r")) {
        continue;
      }
      if (isRelativeModuleSpecifier(spec)) {
        relativeSpecs.add(spec);
      } else if (spec.startsWith("#")) {
        subpathSpecs.add(spec);
      } else if (!spec.startsWith("node:") && !/\s/.test(spec)) {
        bareSpecs.add(spec);
      }
    }
  };

  const lexed = lexTypeScriptNonCode(sourceText, { ts: true, jsx: false });
  if (lexed.ok) {
    const code = lexed.code;
    for (const [quotePos, decoded] of lexed.stringLiterals) {
      if (
        decoded === "brainfsm" ||
        decoded.startsWith("brainfsm/") ||
        decoded === "brainfsm.internal" ||
        decoded === "defineMachine"
      ) {
        hasBrainfsmStringLiteral = true;
      }
      let k = quotePos - 1;
      while (k >= 0 && /\s/.test(code[k] ?? "")) k--;
      const prevChar = code[k] ?? "";
      if (prevChar === "(") {
        let j = k - 1;
        while (j >= 0 && /\s/.test(code[j] ?? "")) j--;
        const endIdent = j + 1;
        while (j >= 0 && /[A-Za-z0-9_$]/.test(code[j] ?? "")) j--;
        const callee = code.slice(j + 1, endIdent);
        if (callee === "import" || callee === "require") {
          recordCandidate(decoded);
        }
      } else if (/[A-Za-z0-9_$]/.test(prevChar)) {
        let j = k;
        while (j >= 0 && /[A-Za-z0-9_$]/.test(code[j] ?? "")) j--;
        const kw = code.slice(j + 1, k + 1);
        if (kw === "from" || kw === "import") {
          recordCandidate(decoded);
        }
      }
    }
    const nmTokens = tokenizeCleanCode(code, lexed.stringLiterals, lexed.spans);
    const hasDynamicModuleCall = hasNonLiteralModuleOrCodeLoaderInTokens(nmTokens, new Set(), true);
    return {
      relative: Array.from(relativeSpecs),
      subpath: Array.from(subpathSpecs),
      bare: Array.from(bareSpecs),
      nonCommentCode: code,
      hasBrainfsmStringLiteral,
      hasDynamicModuleCall,
    };
  }

  for (const quote of ['"', "'"] as const) {
    let pos = 0;
    while (pos < sourceText.length) {
      const relIdx = sourceText.indexOf(`${quote}.`, pos);
      if (relIdx === -1) break;
      const strStart = relIdx + 1;
      if (
        sourceText[strStart + 1] === "/" ||
        (sourceText[strStart + 1] === "." && sourceText[strStart + 2] === "/")
      ) {
        const endQuote = sourceText.indexOf(quote, strStart + 1);
        if (endQuote !== -1 && endQuote - strStart <= 256) {
          recordCandidate(sourceText.slice(strStart, endQuote));
          pos = endQuote + 1;
          continue;
        }
      }
      pos = relIdx + 2;
    }
  }
  const re = /(?:from\s+|require\s*\(\s*|import\s*\(\s*)["']([^"'\s][^"'\r\n]{0,127})["']/g;
  for (const m of sourceText.matchAll(re)) {
    if (m[1]) recordCandidate(m[1]);
  }
  return {
    relative: Array.from(relativeSpecs),
    subpath: Array.from(subpathSpecs),
    bare: Array.from(bareSpecs),
    nonCommentCode: sourceText,
    hasBrainfsmStringLiteral:
      sourceText.includes("brainfsm.internal") || sourceText.includes("defineMachine"),
    hasDynamicModuleCall: QUICK_NM_LOADER_WORD_RE.test(sourceText),
  };
}

/**
 * Recursively scan a directory of TypeScript/JavaScript sources and return all correlation offences.
 */
export async function scanCorrelatedMachines(
  options: CorrelatedMachinesOptions,
): Promise<{ summary: CorrelatedMachinesSummary; offences: readonly CorrelationOffenceRecord[] }> {
  if (typeof options?.rootDir !== "string" || options.rootDir.trim().length === 0) {
    throw new InvalidMachineDefinitionError(
      "<correlate-scanner>",
      "options.rootDir must be a non-empty directory path",
    );
  }

  const { readdir, readFile, realpath, stat } = await import("node:fs/promises");
  const { isBuiltin } = await import("node:module");
  const { dirname, join, relative, resolve, sep } = await import("node:path");
  const { fileURLToPath } = await import("node:url");

  const includeFilters = options.include ?? DEFAULT_INCLUDE_EXTENSIONS;
  const extraExclude = options.exclude ?? [];

  let rootReal: string;
  try {
    const stRoot = await stat(options.rootDir);
    if (!stRoot.isDirectory()) {
      throw new InvalidMachineDefinitionError(
        "<correlate-scanner>",
        `options.rootDir "${options.rootDir}" is not a directory`,
      );
    }
    rootReal = await realpath(options.rootDir);
  } catch (err) {
    if (err instanceof InvalidMachineDefinitionError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new InvalidMachineDefinitionError(
      "<correlate-scanner>",
      `options.rootDir "${options.rootDir}" could not be resolved: ${detail}`,
    );
  }

  const ownPkgRootReal = await resolveOwnBrainfsmPackageRoot(
    realpath,
    dirname,
    resolve,
    fileURLToPath,
    readFile,
  );

  const isOwnBrainfsmLibraryFile = (realCandidate: string): boolean => {
    if (ownPkgRootReal === null) return false;
    if (!realCandidate.startsWith(ownPkgRootReal + sep)) return false;
    const relOwn = relative(ownPkgRootReal, realCandidate).split(sep).join("/");
    return relOwn.startsWith("src/") || relOwn.startsWith("dist/");
  };

  const matchSegmentWildcard = (seg: string, pat: string): boolean => {
    let si = 0;
    let pi = 0;
    let starIdx = -1;
    let matchIdx = 0;
    while (si < seg.length) {
      if (pi < pat.length && (pat[pi] === "?" || pat[pi] === seg[si])) {
        si++;
        pi++;
      } else if (pi < pat.length && pat[pi] === "*") {
        starIdx = pi++;
        matchIdx = si;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        si = ++matchIdx;
      } else {
        return false;
      }
    }
    while (pi < pat.length && pat[pi] === "*") pi++;
    return pi === pat.length;
  };

  const matchPathGlob = (relPathStr: string, rawPattern: string): boolean => {
    const cleanPat = rawPattern
      .split("\\")
      .join("/")
      .replace(/^\.\//, "")
      .replace(/^\/+|\/+$/g, "");
    if (cleanPat.length === 0) return false;
    const cleanPath = relPathStr.replace(/^\/+|\/+$/g, "");
    if (!cleanPat.includes("/")) {
      const base = cleanPath.slice(cleanPath.lastIndexOf("/") + 1);
      if (matchSegmentWildcard(base, cleanPat)) return true;
    }
    const pSegs = cleanPath.length === 0 ? [] : cleanPath.split("/");
    const gSegs = cleanPat.split("/");
    const P = pSegs.length;
    const G = gSegs.length;
    const memo = new Int8Array((P + 1) * (G + 1));
    const step = (pi: number, gi: number): boolean => {
      const idx = pi * (G + 1) + gi;
      if (memo[idx] !== 0) return memo[idx] === 1;
      let ok = false;
      if (gi === G) {
        ok = pi === P;
      } else if (gSegs[gi] === "**") {
        ok = step(pi, gi + 1) || (pi < P && step(pi + 1, gi));
      } else if (pi < P && matchSegmentWildcard(pSegs[pi] ?? "", gSegs[gi] ?? "")) {
        ok = step(pi + 1, gi + 1);
      }
      memo[idx] = ok ? 1 : -1;
      return ok;
    };
    return step(0, 0);
  };

  const matchesIncludeFilter = (relNormalized: string): boolean => {
    const relLower = relNormalized.toLowerCase();
    return includeFilters.some((inc) => {
      if (inc.includes("*") || inc.includes("?")) {
        return matchPathGlob(relLower, inc.toLowerCase());
      }
      return inc.startsWith(".")
        ? relLower.endsWith(inc.toLowerCase())
        : relNormalized.endsWith(inc) || relNormalized.includes(inc);
    });
  };

  const isDeclarationFile = (relNormalized: string): boolean =>
    /\.d\.[cm]?ts$/i.test(relNormalized);

  const isInsideRootReal = (candidateReal: string): boolean =>
    candidateReal === rootReal || candidateReal.startsWith(rootReal + sep);

  const rootBase = rootReal.split(sep).filter(Boolean).pop() ?? "";

  const isPathExcluded = (relNormalized: string, absPath?: string): boolean => {
    const cleanRel = relNormalized.replace(/^(?:\.\.\/)+/, "");
    const absNormalized = absPath ? absPath.split(sep).join("/") : "";
    for (const ex of extraExclude) {
      if (ex.length === 0) continue;
      const isExplicitAbs = ex.startsWith("/") || /^[A-Za-z]:[\\/]/.test(ex);
      if (ex.includes("*") || ex.includes("?")) {
        if (
          (cleanRel.length > 0 && matchPathGlob(cleanRel, ex)) ||
          (isExplicitAbs && absNormalized.length > 0 && matchPathGlob(absNormalized, ex))
        ) {
          return true;
        }
        continue;
      }
      if (isExplicitAbs) {
        const normAbs = ex.split(sep).join("/").replace(/\/+$/, "");
        if (
          normAbs.length > 0 &&
          absNormalized.length > 0 &&
          (absNormalized === normAbs || absNormalized.startsWith(`${normAbs}/`))
        ) {
          return true;
        }
        continue;
      }
      if (cleanRel.length === 0) continue;
      if (ex.startsWith(".")) {
        if (
          cleanRel === ex ||
          cleanRel.startsWith(`${ex}/`) ||
          cleanRel.includes(`/${ex}/`) ||
          cleanRel.endsWith(ex)
        ) {
          return true;
        }
        continue;
      }
      const norm = ex.replace(/^\/+|\/+$/g, "");
      if (norm.length === 0) continue;
      const withRootBase =
        norm.includes("/") && rootBase.length > 0 && !relNormalized.startsWith("../")
          ? `${rootBase}/${cleanRel}`
          : "";
      if (
        cleanRel === norm ||
        cleanRel.startsWith(`${norm}/`) ||
        cleanRel.endsWith(`/${norm}`) ||
        cleanRel.includes(`/${norm}/`) ||
        (withRootBase.length > 0 && (withRootBase === norm || withRootBase.startsWith(`${norm}/`)))
      ) {
        return true;
      }
    }
    return false;
  };

  const candidateFiles: Array<{
    readonly absPath: string;
    readonly realPath: string;
    readonly relPath: string;
    readonly excludedByRule: boolean;
    readonly discoveredInRoot: boolean;
  }> = [];
  const visitedDirs = new Set<string>();
  const visitedFiles = new Set<string>();
  const allOffences: CorrelationOffenceRecord[] = [];
  const reportedTsConfigErrors = new Set<string>();
  const tsPathsByDir = new Map<string, Awaited<ReturnType<typeof loadNearestTsConfigPaths>>>();

  const getTsPathsForDir = async (
    dir: string,
  ): Promise<Awaited<ReturnType<typeof loadNearestTsConfigPaths>>> => {
    const cached = tsPathsByDir.get(dir);
    if (cached !== undefined) return cached;

    let hasDirectConfig = false;
    for (const configName of ["tsconfig.json", "jsconfig.json"]) {
      try {
        const st = await stat(join(dir, configName));
        if (st.isFile()) {
          hasDirectConfig = true;
          break;
        }
      } catch {
        // not in this directory
      }
    }

    if (!hasDirectConfig) {
      const parent = dirname(dir);
      const inherited = parent === dir ? null : await getTsPathsForDir(parent);
      tsPathsByDir.set(dir, inherited);
      return inherited;
    }

    const loaded = await loadNearestTsConfigPaths(
      dir,
      { readFile, stat },
      { dirname, resolve, join },
    );
    tsPathsByDir.set(dir, loaded);
    if (loaded?.configErrors) {
      const relCfgDir = relative(rootReal, loaded.configDir).split(sep).join("/");
      const cfgFileLabel = relCfgDir.length > 0 ? `${relCfgDir}/tsconfig.json` : "tsconfig.json";
      for (const cfgErr of loaded.configErrors) {
        const errKey = `${loaded.configDir}\0${cfgErr}`;
        if (!reportedTsConfigErrors.has(errKey)) {
          reportedTsConfigErrors.add(errKey);
          allOffences.push({
            file: cfgFileLabel,
            machineName: "<tsconfig>",
            reason: cfgErr,
          });
        }
      }
    }
    return loaded;
  };

  await getTsPathsForDir(rootReal);

  async function walk(dir: string): Promise<void> {
    let dirReal: string;
    try {
      dirReal = await realpath(dir);
    } catch {
      const relDir = relative(rootReal, dir).split(sep).join("/") || ".";
      allOffences.push({
        file: relDir,
        machineName: "<fs>",
        reason: "unreadable or unresolvable directory encountered during correlation scan",
      });
      return;
    }
    if (visitedDirs.has(dirReal)) return;
    visitedDirs.add(dirReal);

    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      const relDir = relative(rootReal, dir).split(sep).join("/") || ".";
      allOffences.push({
        file: relDir,
        machineName: "<fs>",
        reason: "unreadable directory encountered during correlation scan",
      });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const rel = relative(rootReal, fullPath).split(sep).join("/");

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        const matchesSourceFilter = !isDeclarationFile(rel) && matchesIncludeFilter(rel);
        try {
          const st = await stat(fullPath);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          if (matchesSourceFilter && !isPathExcluded(rel, fullPath)) {
            allOffences.push({
              file: rel,
              machineName: "<fs>",
              reason: "broken or unreadable symbolic link encountered during correlation scan",
            });
          }
          continue;
        }
      }

      if (isDir) {
        if (DEFAULT_EXCLUDE_DIRS.has(entry.name)) continue;
        if (isPathExcluded(rel, fullPath)) continue;
        await walk(fullPath);
        continue;
      }

      if (!isFile) continue;
      if (isDeclarationFile(rel)) continue;
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(entry.name)) continue;
      if (isPathExcluded(rel, fullPath)) continue;

      const matchedInclude = matchesIncludeFilter(rel);
      if (!matchedInclude) continue;

      let fileReal: string;
      try {
        fileReal = await realpath(fullPath);
      } catch {
        allOffences.push({
          file: rel,
          machineName: "<fs>",
          reason: "unreadable or unresolvable file encountered during correlation scan",
        });
        continue;
      }
      if (visitedFiles.has(fileReal)) continue;
      visitedFiles.add(fileReal);
      candidateFiles.push({
        absPath: fullPath,
        realPath: fileReal,
        relPath: rel,
        excludedByRule: false,
        discoveredInRoot: isInsideRootReal(fileReal),
      });
    }
  }

  await walk(rootReal);

  // Discover per-directory `package.json#imports`, package self-references, and local workspace dependencies
  const extractSubpathImportsMap = (
    pkgDir: string,
    rawImports: Record<string, unknown>,
  ): Map<string, string[]> => {
    const map = new Map<string, string[]>();
    const extractTargets = (val: unknown): string[] => {
      const out: string[] = [];
      const visit = (cur: unknown): void => {
        if (typeof cur === "string") {
          if (!isDeclarationFile(cur)) out.push(cur);
        } else if (Array.isArray(cur)) {
          for (const item of cur) visit(item);
        } else if (cur !== null && typeof cur === "object") {
          const rec = cur as Record<string, unknown>;
          for (const preferred of ["import", "require", "node", "browser", "default"]) {
            if (preferred in rec) visit(rec[preferred]);
          }
          for (const [condKey, sub] of Object.entries(rec)) {
            if (condKey === "types") continue;
            visit(sub);
          }
        }
      };
      visit(val);
      return Array.from(new Set(out));
    };
    for (const [k, v] of Object.entries(rawImports)) {
      const targets: string[] = [];
      for (const t of extractTargets(v)) {
        if (t.startsWith("./") || t.startsWith("../") || t.startsWith("/")) {
          targets.push(resolve(pkgDir, t));
        } else if (t.length > 0 && !t.startsWith("#")) {
          targets.push(`bare:${t}`);
        }
      }
      if (targets.length > 0) {
        map.set(k, targets);
      }
    }
    return map;
  };

  interface DirPackageScope {
    readonly subpathImports: ReadonlyMap<string, readonly string[]>;
    readonly selfPackages: readonly EnclosingSelfPackage[];
  }
  const packageScopeCache = new Map<string, DirPackageScope>();

  const localWorkspaceDepNames = new Set<string>();
  const isScratchInsideOwnPkg =
    ownPkgRootReal !== null && rootReal.startsWith(`${ownPkgRootReal}${sep}.context`);

  const getPackageScopeForDir = async (startDir: string): Promise<DirPackageScope> => {
    const cached = packageScopeCache.get(startDir);
    if (cached !== undefined) return cached;
    let nearestSubpathImports: Map<string, string[]> = new Map();
    let seenNearestPackageJson = false;
    const dirSelfPackages: EnclosingSelfPackage[] = [];
    const seenPkgNames = new Set<string>();
    let curDir = startDir;
    for (let hop = 0; hop < 32; hop++) {
      if (isScratchInsideOwnPkg && curDir === ownPkgRootReal) break;
      let pkgRaw: string | null = null;
      try {
        pkgRaw = await readFile(join(curDir, "package.json"), "utf8");
      } catch {
        pkgRaw = null;
      }
      if (pkgRaw !== null) {
        try {
          const pkgJson = JSON.parse(pkgRaw) as {
            name?: unknown;
            main?: unknown;
            module?: unknown;
            browser?: unknown;
            exports?: unknown;
            imports?: Record<string, unknown>;
          };
          if (!seenNearestPackageJson) {
            seenNearestPackageJson = true;
            if (pkgJson.imports && typeof pkgJson.imports === "object") {
              nearestSubpathImports = extractSubpathImportsMap(curDir, pkgJson.imports);
            }
          }
          if (
            typeof pkgJson.name === "string" &&
            pkgJson.name.length > 0 &&
            pkgJson.name !== "brainfsm" &&
            !seenPkgNames.has(pkgJson.name)
          ) {
            seenPkgNames.add(pkgJson.name);
            const pkgDirReal = await realpath(curDir).catch(() => curDir);
            dirSelfPackages.push({
              name: pkgJson.name,
              dirReal: pkgDirReal,
              hasExports: Object.hasOwn(pkgJson, "exports") && pkgJson.exports !== undefined,
              exportsField: pkgJson.exports,
              main: pkgJson.main,
              module: pkgJson.module,
              browser: pkgJson.browser,
            });
          }
        } catch {
          if (!seenNearestPackageJson) {
            seenNearestPackageJson = true;
          }
          const badPkgRel = relative(rootReal, join(curDir, "package.json")).split(sep).join("/");
          allOffences.push({
            file: badPkgRel,
            machineName: "<tsconfig>",
            reason: "malformed package.json encountered during correlation scan",
          });
        }
      }
      const parent = dirname(curDir);
      if (parent === curDir || dirname(parent) === parent) break;
      curDir = parent;
    }
    const scope: DirPackageScope = {
      subpathImports: nearestSubpathImports,
      selfPackages: dirSelfPackages,
    };
    packageScopeCache.set(startDir, scope);
    return scope;
  };

  {
    let pkgSearchDir = rootReal;
    for (let hop = 0; hop < 32; hop++) {
      if (isScratchInsideOwnPkg && pkgSearchDir === ownPkgRootReal) break;
      const wsPatterns: string[] = [];
      const addWsPattern = (rawPat: unknown): void => {
        if (typeof rawPat !== "string") return;
        const trimmed = rawPat
          .trim()
          .split("\\")
          .join("/")
          .replace(/^\.\//, "")
          .replace(/^\/+|\/+$/g, "");
        if (trimmed.length > 0 && !trimmed.startsWith("!")) {
          wsPatterns.push(trimmed);
        }
      };

      // 1. Check `pnpm-workspace.yaml` (`packages:` list)
      try {
        const pnpmWsRaw = await readFile(join(pkgSearchDir, "pnpm-workspace.yaml"), "utf8");
        let inPackages = false;
        for (const rawLine of pnpmWsRaw.split(/\r?\n/)) {
          const noComment = rawLine.replace(/\s+#.*$/, "");
          if (/^packages\s*:/.test(noComment)) {
            inPackages = true;
            continue;
          }
          if (/^[A-Za-z0-9_-]+\s*:/.test(noComment)) {
            inPackages = false;
            continue;
          }
          if (inPackages) {
            const itemMatch = /^\s*-\s*(.+?)\s*$/.exec(noComment);
            if (itemMatch?.[1]) {
              const unquoted = itemMatch[1].replace(/^(['"])(.*)\1$/, "$2");
              addWsPattern(unquoted);
            }
          }
        }
      } catch {
        // no pnpm-workspace.yaml at this level
      }

      // 2. Check `lerna.json` (`packages` array)
      try {
        const lernaRaw = await readFile(join(pkgSearchDir, "lerna.json"), "utf8");
        const lernaJson = JSON.parse(lernaRaw) as { packages?: unknown };
        if (Array.isArray(lernaJson.packages)) {
          for (const w of lernaJson.packages) addWsPattern(w);
        }
      } catch {
        // no lerna.json at this level
      }

      try {
        const pkgText = await readFile(join(pkgSearchDir, "package.json"), "utf8");
        const pkgJson = JSON.parse(pkgText) as {
          name?: unknown;
          workspaces?: unknown;
          imports?: Record<string, unknown>;
          dependencies?: Record<string, unknown>;
          devDependencies?: Record<string, unknown>;
          peerDependencies?: Record<string, unknown>;
          optionalDependencies?: Record<string, unknown>;
        };
        if (Array.isArray(pkgJson.workspaces)) {
          for (const w of pkgJson.workspaces) addWsPattern(w);
        } else if (
          pkgJson.workspaces !== null &&
          typeof pkgJson.workspaces === "object" &&
          Array.isArray((pkgJson.workspaces as { packages?: unknown }).packages)
        ) {
          for (const w of (pkgJson.workspaces as { packages: unknown[] }).packages) {
            addWsPattern(w);
          }
        }
        for (const depGroup of [
          pkgJson.dependencies,
          pkgJson.devDependencies,
          pkgJson.peerDependencies,
          pkgJson.optionalDependencies,
        ]) {
          if (depGroup && typeof depGroup === "object") {
            for (const [depName, depSpec] of Object.entries(depGroup)) {
              if (
                typeof depSpec === "string" &&
                /^(?:workspace:|file:|link:|portal:)/.test(depSpec.trim())
              ) {
                localWorkspaceDepNames.add(depName);
              }
            }
          }
        }
      } catch {
        // continue walking up
      }

      if (wsPatterns.length > 0) {
        const canPrefixReachPattern = (relPrefix: string, pat: string): boolean => {
          const relSegs = relPrefix.split("/");
          const patSegs = pat.split("/");
          for (let s = 0; s < relSegs.length; s++) {
            const pSeg = patSegs[s];
            if (pSeg === undefined) return false;
            if (pSeg === "**") return true;
            const rSeg = relSegs[s] ?? "";
            if (pSeg.includes("*") || pSeg.includes("?")) {
              if (!matchPathGlob(rSeg, pSeg)) return false;
            } else if (rSeg !== pSeg) {
              return false;
            }
          }
          return true;
        };
        const walkWorkspaceDir = async (
          curDir: string,
          relPrefix: string,
          depth: number,
        ): Promise<void> => {
          if (depth > 16) return;
          if (relPrefix.length > 0) {
            const matchedWs = wsPatterns.some((cleanWsPat) =>
              cleanWsPat.includes("*") || cleanWsPat.includes("?")
                ? matchPathGlob(relPrefix, cleanWsPat)
                : relPrefix === cleanWsPat,
            );
            if (matchedWs) {
              try {
                const wsPkgRaw = await readFile(join(curDir, "package.json"), "utf8");
                const wsPkg = JSON.parse(wsPkgRaw) as { name?: unknown };
                if (typeof wsPkg.name === "string" && wsPkg.name.length > 0) {
                  localWorkspaceDepNames.add(wsPkg.name);
                }
              } catch {
                // ignore workspace entry without readable package.json
              }
            }
          }
          const entries = await readdir(curDir, { withFileTypes: true }).catch(() => null);
          if (!entries) return;
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (
              entry.name === "node_modules" ||
              entry.name === ".git" ||
              entry.name === "dist" ||
              entry.name.startsWith(".")
            ) {
              continue;
            }
            const nextRel = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
            if (!wsPatterns.some((pat) => canPrefixReachPattern(nextRel, pat))) {
              continue;
            }
            await walkWorkspaceDir(join(curDir, entry.name), nextRel, depth + 1);
          }
        };
        await walkWorkspaceDir(pkgSearchDir, "", 0);
      }

      const parent = dirname(pkgSearchDir);
      if (parent === pkgSearchDir || dirname(parent) === parent) break;
      pkgSearchDir = parent;
    }
  }

  const parsePackageName = (spec: string): string => {
    if (spec.startsWith("@")) {
      const parts = spec.split("/");
      return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
    }
    return spec.split("/")[0] ?? spec;
  };

  interface BarePackageCheckResult {
    readonly canExportWrapper: boolean;
    readonly isDirectBrainfsmAlias?: boolean | undefined;
    readonly foundInNodeModules: boolean;
    readonly resolvedEntryReals?: ReadonlySet<string> | undefined;
    readonly hitInProgress?: boolean | undefined;
  }

  const MAX_BARE_PACKAGE_DEPTH = 32;
  const bareSpecResultCache = new Map<
    string,
    {
      readonly canExportWrapper: boolean;
      readonly isDirectBrainfsmAlias: boolean;
      readonly resolvedEntryReals: ReadonlySet<string>;
    }
  >();
  const inProgressBareSpecs = new Map<string, Set<string>>();
  let ownBuiltIndexCache: string | null | undefined;
  const WRAPPER_CAPABLE_OFFENCE_NAMES = new Set([
    "<module-evasion>",
    "<tsconfig>",
    "<unaccounted-reference>",
    "<namespace-evasion>",
    "<dynamic>",
    "<dynamic-evasion>",
    "<symbol-forgery>",
    "<lexer>",
    "<lexer-parity>",
  ]);

  const canResolveBrainfsmCache = new Map<string, boolean>();
  const canResolveBrainfsmFromDir = async (startDir: string): Promise<boolean> => {
    const cached = canResolveBrainfsmCache.get(startDir);
    if (cached !== undefined) return cached;
    const visitedDirs: string[] = [];
    let cur = startDir;
    let found = false;
    while (true) {
      const hit = canResolveBrainfsmCache.get(cur);
      if (hit !== undefined) {
        found = hit;
        break;
      }
      visitedDirs.push(cur);
      if (!cur.endsWith(`${sep}node_modules`) && cur !== "node_modules") {
        try {
          const stBf = await stat(join(cur, "node_modules", "brainfsm"));
          if (stBf.isDirectory()) {
            found = true;
            break;
          }
        } catch {
          // continue walking up
        }
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    for (const d of visitedDirs) {
      canResolveBrainfsmCache.set(d, found);
    }
    return found;
  };

  const isGenuineBrainfsmAliasDir = async (
    candidatePkgReal: string,
    pkgJsonName: unknown,
    subpath: string,
  ): Promise<boolean> => {
    if (ownPkgRootReal === null) return false;
    if (candidatePkgReal === ownPkgRootReal) return true;
    if (pkgJsonName !== "brainfsm") return false;
    if (subpath !== "" && subpath !== "/testing" && subpath !== "/mermaid") return false;
    try {
      if (ownBuiltIndexCache === undefined) {
        ownBuiltIndexCache = await readFile(join(ownPkgRootReal, "dist", "index.mjs"), "utf8");
      }
      if (!ownBuiltIndexCache) return false;
      const candIndex = await readFile(join(candidatePkgReal, "dist", "index.mjs"), "utf8");
      return candIndex === ownBuiltIndexCache;
    } catch {
      return false;
    }
  };

  async function inspectBarePackage(
    fromDir: string,
    rawSpec: string,
    depth = 0,
  ): Promise<BarePackageCheckResult> {
    const cleanSpec = stripModuleQueryAndHash(rawSpec);
    if (cleanSpec.startsWith("#") || cleanSpec.length === 0) {
      return { canExportWrapper: false, foundInNodeModules: true };
    }
    const pkgName = parsePackageName(cleanSpec);
    if (pkgName === "brainfsm") {
      const sub = cleanSpec.slice(pkgName.length);
      const isCoreSubpath = sub !== "/testing" && sub !== "/mermaid";
      return {
        canExportWrapper: isCoreSubpath,
        isDirectBrainfsmAlias: isCoreSubpath,
        foundInNodeModules: true,
      };
    }

    if (depth > MAX_BARE_PACKAGE_DEPTH) {
      allOffences.push({
        file: `node_modules/${pkgName}`,
        machineName: "<module-evasion>",
        reason: `bare package dependency chain exceeded ${MAX_BARE_PACKAGE_DEPTH} hops at "${cleanSpec}" (refusing unaudited wrapper chain)`,
      });
      return { canExportWrapper: true, foundInNodeModules: true };
    }

    const subpath = cleanSpec.slice(pkgName.length);

    let searchDir = fromDir;
    for (let hop = 0; hop < 12; hop++) {
      const candidatePkgDir = join(searchDir, "node_modules", pkgName);
      const candidatePkgJsonPath = join(candidatePkgDir, "package.json");
      let pkgJsonExists = false;
      try {
        const stPkg = await stat(candidatePkgJsonPath);
        pkgJsonExists = stPkg.isFile();
      } catch {
        pkgJsonExists = false;
      }

      if (!pkgJsonExists) {
        const parent = dirname(searchDir);
        if (parent === searchDir) break;
        searchDir = parent;
        continue;
      }

      let candidatePkgReal: string;
      try {
        candidatePkgReal = await realpath(candidatePkgDir);
      } catch {
        allOffences.push({
          file: `node_modules/${pkgName}`,
          machineName: "<module-evasion>",
          reason: `unresolvable package directory for "${pkgName}" encountered during correlation scan`,
        });
        return { canExportWrapper: false, foundInNodeModules: true };
      }

      if (
        !localWorkspaceDepNames.has(pkgName) &&
        !isInsideRootReal(candidatePkgReal) &&
        (isPathExcluded(`node_modules/${pkgName}`, candidatePkgDir) ||
          isPathExcluded(`node_modules/${pkgName}/index.js`, join(candidatePkgDir, "index.js")) ||
          isPathExcluded(`node_modules/${cleanSpec}`, candidatePkgDir) ||
          isPathExcluded(pkgName, candidatePkgReal) ||
          isPathExcluded(cleanSpec, candidatePkgReal))
      ) {
        return { canExportWrapper: false, foundInNodeModules: true };
      }

      const cacheKey = `${candidatePkgReal}\0${subpath}`;
      const cached = bareSpecResultCache.get(cacheKey);
      if (cached !== undefined) {
        return {
          canExportWrapper: cached.canExportWrapper,
          isDirectBrainfsmAlias: cached.isDirectBrainfsmAlias,
          foundInNodeModules: true,
          resolvedEntryReals: cached.resolvedEntryReals,
        };
      }
      const inProgEntries = inProgressBareSpecs.get(cacheKey);
      if (inProgEntries !== undefined) {
        return {
          canExportWrapper: false,
          foundInNodeModules: true,
          resolvedEntryReals: inProgEntries,
          hitInProgress: true,
        };
      }
      const activePkgReachableReals = new Set<string>();
      let hitInProgressCycle = false;
      inProgressBareSpecs.set(cacheKey, activePkgReachableReals);

      try {
        let pkgJson: {
          name?: unknown;
          main?: unknown;
          module?: unknown;
          browser?: unknown;
          exports?: unknown;
          imports?: Record<string, unknown>;
          dependencies?: Record<string, unknown>;
          peerDependencies?: Record<string, unknown>;
          optionalDependencies?: Record<string, unknown>;
          devDependencies?: Record<string, unknown>;
        };
        try {
          const pkgJsonRaw = await readFile(candidatePkgJsonPath, "utf8");
          pkgJson = JSON.parse(pkgJsonRaw) as typeof pkgJson;
        } catch {
          allOffences.push({
            file: `node_modules/${pkgName}/package.json`,
            machineName: "<module-evasion>",
            reason: `malformed or unreadable package.json in node_modules/${pkgName} encountered during correlation scan`,
          });
          bareSpecResultCache.set(cacheKey, {
            canExportWrapper: false,
            isDirectBrainfsmAlias: false,
            resolvedEntryReals: activePkgReachableReals,
          });
          return { canExportWrapper: false, foundInNodeModules: true };
        }

        // Genuine npm-alias installation of `brainfsm` itself (e.g. `"fsmlib": "npm:brainfsm"`):
        // recognize the alias as a direct `brainfsm` specifier without scanning our own compiled `dist/`.
        if (await isGenuineBrainfsmAliasDir(candidatePkgReal, pkgJson.name, subpath)) {
          if (subpath !== "/testing" && subpath !== "/mermaid") {
            bareSpecResultCache.set(cacheKey, {
              canExportWrapper: true,
              isDirectBrainfsmAlias: true,
              resolvedEntryReals: activePkgReachableReals,
            });
            return {
              canExportWrapper: true,
              isDirectBrainfsmAlias: true,
              foundInNodeModules: true,
            };
          }
          bareSpecResultCache.set(cacheKey, {
            canExportWrapper: false,
            isDirectBrainfsmAlias: false,
            resolvedEntryReals: activePkgReachableReals,
          });
          return { canExportWrapper: false, foundInNodeModules: true };
        }

        const entryPaths = new Set<string>();
        const collectExportStrings = (val: unknown, starReplacement?: string): void => {
          if (typeof val === "string") {
            const resolvedStr =
              starReplacement !== undefined ? val.split("*").join(starReplacement) : val;
            if (
              !resolvedStr.endsWith(".d.ts") &&
              !resolvedStr.endsWith(".d.mts") &&
              !resolvedStr.endsWith(".d.cts")
            ) {
              entryPaths.add(resolvedStr);
            }
          } else if (Array.isArray(val)) {
            for (const item of val) collectExportStrings(item, starReplacement);
          } else if (val !== null && typeof val === "object") {
            const rec = val as Record<string, unknown>;
            for (const preferred of ["import", "require", "node", "browser", "default"]) {
              if (preferred in rec) collectExportStrings(rec[preferred], starReplacement);
            }
            for (const [condKey, sub] of Object.entries(rec)) {
              if (condKey === "types") continue;
              collectExportStrings(sub, starReplacement);
            }
          }
        };

        if (subpath === "") {
          if (
            pkgJson.exports !== null &&
            typeof pkgJson.exports === "object" &&
            !Array.isArray(pkgJson.exports)
          ) {
            const expObj = pkgJson.exports as Record<string, unknown>;
            const hasSubpathKeys = Object.keys(expObj).some((k) => k.startsWith("."));
            if (hasSubpathKeys) {
              if ("." in expObj) collectExportStrings(expObj["."]);
            } else {
              collectExportStrings(expObj);
            }
          } else {
            collectExportStrings(pkgJson.exports);
          }
          if (typeof pkgJson.main === "string") entryPaths.add(pkgJson.main);
          if (typeof pkgJson.module === "string") entryPaths.add(pkgJson.module);
          if (typeof pkgJson.browser === "string") {
            entryPaths.add(pkgJson.browser);
          } else if (
            pkgJson.browser !== null &&
            typeof pkgJson.browser === "object" &&
            !Array.isArray(pkgJson.browser)
          ) {
            for (const bv of Object.values(pkgJson.browser as Record<string, unknown>)) {
              if (typeof bv === "string") entryPaths.add(bv);
            }
          }
          if (entryPaths.size === 0) entryPaths.add("./index.js");
        } else {
          const dotSubpath = `.${subpath}`;
          if (
            pkgJson.exports !== null &&
            typeof pkgJson.exports === "object" &&
            !Array.isArray(pkgJson.exports)
          ) {
            const expObj = pkgJson.exports as Record<string, unknown>;
            if (dotSubpath in expObj) {
              collectExportStrings(expObj[dotSubpath]);
            } else {
              const matchingNmExports: Array<{
                readonly expKey: string;
                readonly captured: string;
                readonly expVal: unknown;
              }> = [];
              for (const [expKey, expVal] of Object.entries(expObj)) {
                if (!expKey.startsWith(".") || !expKey.includes("*")) continue;
                const starIdx = expKey.indexOf("*");
                const prefix = expKey.slice(0, starIdx);
                const suffix = expKey.slice(starIdx + 1);
                if (
                  dotSubpath.startsWith(prefix) &&
                  dotSubpath.endsWith(suffix) &&
                  dotSubpath.length >= prefix.length + suffix.length
                ) {
                  matchingNmExports.push({
                    expKey,
                    captured: dotSubpath.slice(prefix.length, dotSubpath.length - suffix.length),
                    expVal,
                  });
                }
              }
              matchingNmExports.sort((a, b) => {
                const aStar = a.expKey.indexOf("*");
                const bStar = b.expKey.indexOf("*");
                if (aStar !== bStar) return bStar - aStar;
                return b.expKey.length - a.expKey.length;
              });
              const bestNmExp = matchingNmExports[0];
              if (bestNmExp !== undefined) {
                collectExportStrings(bestNmExp.expVal, bestNmExp.captured);
              }
            }
          }
          if (pkgJson.exports === undefined || entryPaths.size === 0) {
            entryPaths.add(dotSubpath);
          }
        }

        const declaresBrainfsmDep =
          Boolean(pkgJson.dependencies && "brainfsm" in pkgJson.dependencies) ||
          Boolean(pkgJson.peerDependencies && "brainfsm" in pkgJson.peerDependencies) ||
          Boolean(pkgJson.optionalDependencies && "brainfsm" in pkgJson.optionalDependencies) ||
          Boolean(pkgJson.devDependencies && "brainfsm" in pkgJson.devDependencies);

        const pkgProbeQueue = Array.from(entryPaths, (relEntry) =>
          resolve(candidatePkgDir, relEntry),
        );
        if (declaresBrainfsmDep && subpath === "") {
          for (const fallbackBase of ["./src/index", "./index"]) {
            const probedFallbacks = await probeAllModuleFileCandidates(
              resolve(candidatePkgDir, fallbackBase),
              stat,
              realpath,
              readFile,
            );
            for (const pf of probedFallbacks) {
              pkgProbeQueue.push(pf);
            }
          }
        }

        const pkgSelfRecord: EnclosingSelfPackage | undefined =
          typeof pkgJson.name === "string" && pkgJson.name.length > 0
            ? {
                name: pkgJson.name,
                dirReal: candidatePkgReal,
                hasExports: pkgJson.exports !== undefined,
                exportsField: pkgJson.exports,
                main: pkgJson.main,
                module: pkgJson.module,
                browser: pkgJson.browser,
              }
            : undefined;

        const visitedNmFiles = new Set<string>();
        const scannedNmEntries: Array<{
          readonly entryReal: string;
          readonly relFile: string;
          readonly entrySrc: string;
          readonly nestedMachineSpecs: ReadonlySet<string>;
          readonly resolvedRelSpecs: ReadonlyMap<string, readonly string[]>;
          readonly nestedEntryReals: ReadonlySet<string>;
        }> = [];
        let touchesBrainfsm = declaresBrainfsmDep;
        let readableEntryCount = 0;
        let hadReadError = false;

        while (pkgProbeQueue.length > 0 && visitedNmFiles.size < MAX_PACKAGE_WRAPPER_PROBE_FILES) {
          const nextEntry = pkgProbeQueue.shift();
          if (nextEntry === undefined) break;
          let entryReal: string;
          try {
            const stEntry = await stat(nextEntry);
            if (!stEntry.isFile()) {
              const probedList = await probeAllModuleFileCandidates(
                nextEntry,
                stat,
                realpath,
                readFile,
              );
              const firstProbed = probedList[0];
              if (firstProbed === undefined) continue;
              for (let pi = 1; pi < probedList.length; pi++) {
                const extraProbed = probedList[pi];
                if (extraProbed !== undefined) pkgProbeQueue.push(extraProbed);
              }
              entryReal = firstProbed;
            } else {
              entryReal = await realpath(nextEntry);
            }
          } catch {
            const probedList = await probeAllModuleFileCandidates(
              nextEntry,
              stat,
              realpath,
              readFile,
            );
            const firstProbed = probedList[0];
            if (firstProbed === undefined) continue;
            for (let pi = 1; pi < probedList.length; pi++) {
              const extraProbed = probedList[pi];
              if (extraProbed !== undefined) pkgProbeQueue.push(extraProbed);
            }
            entryReal = firstProbed;
          }
          if (visitedNmFiles.has(entryReal)) continue;
          visitedNmFiles.add(entryReal);
          activePkgReachableReals.add(entryReal);
          try {
            const entrySrc = await readFile(entryReal, "utf8");
            readableEntryCount++;
            if (
              !declaresBrainfsmDep &&
              !entrySrc.includes("brainfsm") &&
              !entrySrc.includes("defineMachine") &&
              !entrySrc.includes("import") &&
              !entrySrc.includes("require") &&
              !entrySrc.includes("export") &&
              !entrySrc.includes("\\u") &&
              !entrySrc.includes("\\x")
            ) {
              continue;
            }
            const canReachBrainfsm =
              declaresBrainfsmDep || (await canResolveBrainfsmFromDir(dirname(entryReal)));
            const hasLoaderWord = canReachBrainfsm && QUICK_NM_LOADER_WORD_RE.test(entrySrc);
            const mayContainDirectOrEscapedRef =
              declaresBrainfsmDep ||
              entrySrc.includes("brainfsm") ||
              entrySrc.includes("defineMachine") ||
              entrySrc.includes("\\u") ||
              entrySrc.includes("\\x") ||
              hasLoaderWord;
            const extractedSpecs = mayContainDirectOrEscapedRef
              ? extractModuleSpecifiersLexed(entrySrc)
              : extractModuleSpecifiersFast(entrySrc);
            const hasPotentialDynamicLoader =
              canReachBrainfsm && Boolean(extractedSpecs.hasDynamicModuleCall);
            if (
              hasPotentialDynamicLoader &&
              visitedNmFiles.size < MAX_PACKAGE_WRAPPER_PROBE_FILES
            ) {
              const walkPkgSiblings = async (dir: string, d: number): Promise<void> => {
                if (d > 4 || pkgProbeQueue.length >= MAX_PACKAGE_WRAPPER_PROBE_FILES) return;
                const items = await readdir(dir, { withFileTypes: true }).catch(() => null);
                if (!items || items.length > 32) return;
                for (const it of items) {
                  if (pkgProbeQueue.length >= MAX_PACKAGE_WRAPPER_PROBE_FILES) break;
                  if (it.name === "node_modules" || it.name.startsWith(".")) continue;
                  const full = join(dir, it.name);
                  if (it.isDirectory()) {
                    await walkPkgSiblings(full, d + 1);
                  } else if (/\.(?:[cm]?[jt]sx?)$/i.test(it.name) && !isDeclarationFile(it.name)) {
                    pkgProbeQueue.push(full);
                  }
                }
              };
              await walkPkgSiblings(candidatePkgReal, 0);
            }
            let codeMentionsBrainfsm = false;
            if (mayContainDirectOrEscapedRef && extractedSpecs.nonCommentCode !== undefined) {
              const decodedCode = decodeCodePointEscapes(extractedSpecs.nonCommentCode);
              const specMentionsBrainfsm = extractedSpecs.bare.some(
                (s) => s === "brainfsm" || s.startsWith("brainfsm/"),
              );
              codeMentionsBrainfsm =
                specMentionsBrainfsm ||
                Boolean(extractedSpecs.hasBrainfsmStringLiteral) ||
                (canReachBrainfsm && Boolean(extractedSpecs.hasDynamicModuleCall)) ||
                decodedCode.includes("brainfsm") ||
                decodedCode.includes("defineMachine");
            }

            const resolvedRelSpecs = new Map<string, string[]>();
            const addRelTarget = (specKey: string, targetPath: string): void => {
              const arr = resolvedRelSpecs.get(specKey);
              if (arr) {
                if (!arr.includes(targetPath)) arr.push(targetPath);
              } else {
                resolvedRelSpecs.set(specKey, [targetPath]);
              }
            };
            const nestedEntryReals = new Set<string>();
            let escapedOutsidePkgRoot = false;

            const nestedMachineSpecs = new Set<string>();
            for (const nestedBare of extractedSpecs.bare) {
              const cleanNestedBare = stripModuleQueryAndHash(nestedBare);
              if (
                pkgSelfRecord !== undefined &&
                (cleanNestedBare === pkgSelfRecord.name ||
                  cleanNestedBare.startsWith(`${pkgSelfRecord.name}/`))
              ) {
                const selfRes = await resolvePathAliasOrSubpathSpecifier(
                  cleanNestedBare,
                  dirname(entryReal),
                  candidatePkgReal,
                  null,
                  new Map(),
                  stat,
                  realpath,
                  resolve,
                  [pkgSelfRecord],
                  readFile,
                );
                if (selfRes.realPath !== null) {
                  for (const selfTarget of [selfRes.realPath, ...(selfRes.extraRealPaths ?? [])]) {
                    if (
                      selfTarget === candidatePkgReal ||
                      selfTarget.startsWith(candidatePkgReal + sep)
                    ) {
                      addRelTarget(nestedBare, selfTarget);
                      activePkgReachableReals.add(selfTarget);
                      if (!visitedNmFiles.has(selfTarget)) pkgProbeQueue.push(selfTarget);
                    }
                  }
                  continue;
                }
              }
              const nestedTouches = await inspectBarePackage(
                dirname(entryReal),
                nestedBare,
                depth + 1,
              );
              if (nestedTouches.hitInProgress) {
                hitInProgressCycle = true;
              }
              if (nestedTouches.resolvedEntryReals) {
                for (const ner of nestedTouches.resolvedEntryReals) {
                  nestedEntryReals.add(ner);
                  activePkgReachableReals.add(ner);
                }
              }
              if (nestedTouches.canExportWrapper) {
                touchesBrainfsm = true;
                nestedMachineSpecs.add(nestedBare);
              }
            }

            if (declaresBrainfsmDep || codeMentionsBrainfsm || nestedMachineSpecs.size > 0) {
              touchesBrainfsm = true;
            }

            for (const relSpec of extractedSpecs.relative) {
              const cleanRel = stripModuleQueryAndHash(relSpec);
              const relVariants = cleanRel !== relSpec ? [relSpec, cleanRel] : [cleanRel];
              const resolvedRelList: string[] = [];
              for (const relVar of relVariants) {
                const isDirOnly = relVar === "." || relVar === ".." || relVar.endsWith("/");
                const foundVar = await probeAllModuleFileCandidates(
                  resolve(dirname(entryReal), relVar),
                  stat,
                  realpath,
                  readFile,
                  isDirOnly,
                );
                for (const f of foundVar) {
                  if (!resolvedRelList.includes(f)) resolvedRelList.push(f);
                }
              }
              for (const resolvedRel of resolvedRelList) {
                if (
                  resolvedRel !== candidatePkgReal &&
                  !resolvedRel.startsWith(candidatePkgReal + sep)
                ) {
                  escapedOutsidePkgRoot = true;
                  touchesBrainfsm = true;
                  allOffences.push({
                    file: `node_modules/${pkgName}`,
                    machineName: "<module-evasion>",
                    reason: `package "${pkgName}" imports "${relSpec}" outside its package root`,
                  });
                  continue;
                }
                addRelTarget(relSpec, resolvedRel);
                activePkgReachableReals.add(resolvedRel);
                if (!visitedNmFiles.has(resolvedRel)) {
                  pkgProbeQueue.push(resolvedRel);
                }
              }
            }
            if (
              extractedSpecs.subpath.length > 0 &&
              pkgJson.imports &&
              typeof pkgJson.imports === "object"
            ) {
              const nmSubpathMap = extractSubpathImportsMap(candidatePkgDir, pkgJson.imports);
              for (const subSpec of extractedSpecs.subpath) {
                const subRes = await resolvePathAliasOrSubpathSpecifier(
                  stripModuleQueryAndHash(subSpec),
                  dirname(entryReal),
                  candidatePkgReal,
                  null,
                  nmSubpathMap,
                  stat,
                  realpath,
                  resolve,
                  undefined,
                  readFile,
                );
                if (subRes.realPath !== null) {
                  for (const subTarget of [subRes.realPath, ...(subRes.extraRealPaths ?? [])]) {
                    if (
                      subTarget !== candidatePkgReal &&
                      !subTarget.startsWith(candidatePkgReal + sep)
                    ) {
                      escapedOutsidePkgRoot = true;
                      touchesBrainfsm = true;
                      allOffences.push({
                        file: `node_modules/${pkgName}`,
                        machineName: "<module-evasion>",
                        reason: `package "${pkgName}" subpath "${subSpec}" resolves outside its package root`,
                      });
                      continue;
                    }
                    addRelTarget(subSpec, subTarget);
                    activePkgReachableReals.add(subTarget);
                    if (!visitedNmFiles.has(subTarget)) pkgProbeQueue.push(subTarget);
                  }
                }
                for (const bt of subRes.bareTargets ?? []) {
                  const nestedSub = await inspectBarePackage(dirname(entryReal), bt, depth + 1);
                  if (nestedSub.hitInProgress) {
                    hitInProgressCycle = true;
                  }
                  if (nestedSub.resolvedEntryReals) {
                    for (const ner of nestedSub.resolvedEntryReals) {
                      nestedEntryReals.add(ner);
                      activePkgReachableReals.add(ner);
                    }
                  }
                  if (nestedSub.canExportWrapper) {
                    touchesBrainfsm = true;
                    nestedMachineSpecs.add(subSpec);
                  }
                }
              }
            }
            if (escapedOutsidePkgRoot) {
              touchesBrainfsm = true;
            }
            const nmRel = relative(candidatePkgReal, entryReal).split(sep).join("/");
            const relFile =
              nmRel && !nmRel.startsWith("..")
                ? `node_modules/${pkgName}/${nmRel}`
                : `node_modules/${pkgName}`;
            scannedNmEntries.push({
              entryReal,
              relFile,
              entrySrc,
              nestedMachineSpecs,
              resolvedRelSpecs,
              nestedEntryReals,
            });
          } catch {
            hadReadError = true;
          }
        }

        let canExportWrapper = false;
        if (touchesBrainfsm) {
          const nmByReal = new Map(scannedNmEntries.map((e) => [e.entryReal, e]));
          const nmCyclicReals = new Set<string>();
          for (const startEntry of scannedNmEntries) {
            const visited = new Set<string>();
            const queue: string[] = [...startEntry.nestedEntryReals];
            for (const targets of startEntry.resolvedRelSpecs.values()) {
              queue.push(...targets);
            }
            while (queue.length > 0) {
              const cur = queue.shift();
              if (!cur) continue;
              if (cur === startEntry.entryReal) {
                nmCyclicReals.add(startEntry.entryReal);
                break;
              }
              if (visited.has(cur)) continue;
              visited.add(cur);
              const nextEntry = nmByReal.get(cur);
              if (nextEntry) {
                for (const nxt of nextEntry.nestedEntryReals) {
                  if (!visited.has(nxt)) queue.push(nxt);
                }
                for (const targets of nextEntry.resolvedRelSpecs.values()) {
                  for (const nxt of targets) {
                    if (!visited.has(nxt)) queue.push(nxt);
                  }
                }
              }
            }
          }
          const nmWrapperReals = new Set<string>();
          let nmChanged = true;
          while (nmChanged) {
            nmChanged = false;
            for (const nmEntry of scannedNmEntries) {
              if (nmWrapperReals.has(nmEntry.entryReal)) continue;
              const entryKnown = new Set<string>(nmEntry.nestedMachineSpecs);
              for (const [spec, targetReals] of nmEntry.resolvedRelSpecs) {
                if (targetReals.some((t) => nmWrapperReals.has(t))) entryKnown.add(spec);
              }
              const prelimNm = scanCorrelatedMachinesInSourceInternal(
                nmEntry.relFile,
                nmEntry.entrySrc,
                entryKnown.size > 0 ? entryKnown : undefined,
                undefined,
                nmCyclicReals.has(nmEntry.entryReal),
                true,
              );
              if (prelimNm.offences.some((o) => WRAPPER_CAPABLE_OFFENCE_NAMES.has(o.machineName))) {
                nmWrapperReals.add(nmEntry.entryReal);
                nmChanged = true;
              }
            }
          }
          for (const nmEntry of scannedNmEntries) {
            for (const [spec, targetReals] of nmEntry.resolvedRelSpecs) {
              if (targetReals.includes(nmEntry.entryReal)) {
                canExportWrapper = true;
                allOffences.push({
                  file: `node_modules/${pkgName}`,
                  machineName: "<module-evasion>",
                  reason: `self-require or self-import "${spec}" of current module refused`,
                });
              }
            }
            const entryKnown = new Set<string>(nmEntry.nestedMachineSpecs);
            for (const [spec, targetReals] of nmEntry.resolvedRelSpecs) {
              if (targetReals.some((t) => nmWrapperReals.has(t))) entryKnown.add(spec);
            }
            const report = scanCorrelatedMachinesInSourceInternal(
              nmEntry.relFile,
              nmEntry.entrySrc,
              entryKnown.size > 0 ? entryKnown : undefined,
              undefined,
              nmCyclicReals.has(nmEntry.entryReal),
              true,
            );
            for (const off of report.offences) {
              if (WRAPPER_CAPABLE_OFFENCE_NAMES.has(off.machineName)) {
                canExportWrapper = true;
              }
              allOffences.push({
                file: `node_modules/${pkgName}`,
                machineName: off.machineName,
                reason: off.reason,
              });
            }
          }
        }

        if (declaresBrainfsmDep && (readableEntryCount === 0 || hadReadError)) {
          canExportWrapper = true;
          allOffences.push({
            file: `node_modules/${pkgName}`,
            machineName: "<module-evasion>",
            reason: `package "${pkgName}" declares a brainfsm dependency with missing or unreadable entrypoint files (refusing unaudited wrapper package)`,
          });
        }

        if (
          pkgProbeQueue.length > 0 &&
          visitedNmFiles.size >= MAX_PACKAGE_WRAPPER_PROBE_FILES &&
          touchesBrainfsm
        ) {
          canExportWrapper = true;
          allOffences.push({
            file: `node_modules/${pkgName}`,
            machineName: "<module-evasion>",
            reason: `package "${pkgName}" exceeded ${MAX_PACKAGE_WRAPPER_PROBE_FILES} internal module hops while referencing brainfsm (refusing unaudited wrapper graph)`,
          });
        }

        const frozenEntries = new Set(activePkgReachableReals);
        if (!hitInProgressCycle) {
          bareSpecResultCache.set(cacheKey, {
            canExportWrapper,
            isDirectBrainfsmAlias: false,
            resolvedEntryReals: frozenEntries,
          });
        }
        return {
          canExportWrapper,
          foundInNodeModules: true,
          resolvedEntryReals: frozenEntries,
          ...(hitInProgressCycle ? { hitInProgress: true } : {}),
        };
      } finally {
        inProgressBareSpecs.delete(cacheKey);
      }
    }
    return { canExportWrapper: false, foundInNodeModules: false };
  }

  // Pass 1: Read all discovered files AND resolve local relative, tsconfig `paths`/`baseUrl`, and `#imports` graphs
  interface LoadedModuleRecord {
    readonly absPath: string;
    readonly realPath: string;
    readonly relPath: string;
    readonly source: string;
    readonly excludedByRule: boolean;
    readonly discoveredInRoot: boolean;
    readonly resolvedSpecToTargets: Map<string, readonly string[]>;
    readonly resolvedTargetReals: ReadonlySet<string>;
    readonly unresolvedSpecs: string[];
    readonly bareSpecs: string[];
    readonly machineBareSpecs: ReadonlySet<string>;
    readonly directBrainfsmSpecs: ReadonlySet<string>;
  }

  const loadedModules = new Map<string, LoadedModuleRecord>();
  const moduleQueue = [...candidateFiles];

  while (moduleQueue.length > 0) {
    const item = moduleQueue.shift();
    if (!item || loadedModules.has(item.realPath)) continue;

    let source: string;
    try {
      source = await readFile(item.absPath, "utf8");
    } catch {
      allOffences.push({
        file: item.relPath,
        machineName: "<fs>",
        reason: "unreadable source file encountered during correlation scan",
      });
      continue;
    }

    const prelim = scanCorrelatedMachinesInSourceInternal(
      item.relPath,
      source,
      undefined,
      undefined,
      false,
      true,
    );
    const resolvedSpecToTargets = new Map<string, readonly string[]>();
    const resolvedTargetReals = new Set<string>();
    const unresolvedSpecs: string[] = [];
    const bareSpecs: string[] = [...(prelim.bareModuleSpecifiers ?? [])];
    const fromDir = dirname(item.absPath);
    const realFromDir = dirname(item.realPath);
    const fileTsPaths = await getTsPathsForDir(realFromDir);
    const filePkgScope = await getPackageScopeForDir(realFromDir);
    const subpathBareOrigins = new Map<string, string[]>();
    const addSubpathBareOrigin = (bareTarget: string, originSpec: string): void => {
      const existing = subpathBareOrigins.get(bareTarget);
      if (existing) {
        if (!existing.includes(originSpec)) existing.push(originSpec);
      } else {
        subpathBareOrigins.set(bareTarget, [originSpec]);
      }
    };

    const enqueueCandidateReal = (candReal: string): void => {
      if (isOwnBrainfsmLibraryFile(candReal)) return;
      resolvedTargetReals.add(candReal);
      if (!visitedFiles.has(candReal)) {
        visitedFiles.add(candReal);
        const extRel = relative(rootReal, candReal).split(sep).join("/");
        moduleQueue.push({
          absPath: candReal,
          realPath: candReal,
          relPath: extRel,
          excludedByRule: isPathExcluded(extRel, candReal),
          discoveredInRoot: isInsideRootReal(candReal),
        });
      }
    };

    for (const spec of prelim.localModuleSpecifiers ?? []) {
      const cleanSpec = stripModuleQueryAndHash(spec);
      if (isRelativeModuleSpecifier(cleanSpec)) {
        const specVariants = cleanSpec !== spec ? [spec, cleanSpec] : [cleanSpec];
        const allFound: string[] = [];
        for (const specVar of specVariants) {
          const isDirOnly = specVar === "." || specVar === ".." || specVar.endsWith("/");
          const fromCandidates = await probeAllModuleFileCandidates(
            resolve(fromDir, specVar),
            stat,
            realpath,
            readFile,
            isDirOnly,
          );
          const realFromCandidates =
            realFromDir !== fromDir
              ? await probeAllModuleFileCandidates(
                  resolve(realFromDir, specVar),
                  stat,
                  realpath,
                  readFile,
                  isDirOnly,
                )
              : [];
          for (const f of [...fromCandidates, ...realFromCandidates]) {
            if (!allFound.includes(f)) allFound.push(f);
          }
        }
        if (allFound.length === 0) {
          if (!item.excludedByRule) unresolvedSpecs.push(spec);
          continue;
        }
        const nonOwnFound = allFound.filter((f) => !isOwnBrainfsmLibraryFile(f));
        if (nonOwnFound.length === 0) continue;
        resolvedSpecToTargets.set(spec, nonOwnFound);
        for (const candReal of nonOwnFound) {
          enqueueCandidateReal(candReal);
        }
      } else {
        const aliasVariants = cleanSpec !== spec ? [spec, cleanSpec] : [cleanSpec];
        let matchedAnyAliasRule = false;
        const allAliasFound: string[] = [];
        const allAliasBare: string[] = [];
        for (const aliasVar of aliasVariants) {
          const aliasRes = await resolvePathAliasOrSubpathSpecifier(
            aliasVar,
            realFromDir,
            rootReal,
            fileTsPaths,
            filePkgScope.subpathImports,
            stat,
            realpath,
            resolve,
            filePkgScope.selfPackages,
            readFile,
          );
          if (aliasRes.matchedRule) matchedAnyAliasRule = true;
          for (const bt of aliasRes.bareTargets ?? []) {
            if (!allAliasBare.includes(bt)) allAliasBare.push(bt);
          }
          if (aliasRes.realPath !== null) {
            for (const f of [aliasRes.realPath, ...(aliasRes.extraRealPaths ?? [])]) {
              if (!allAliasFound.includes(f)) allAliasFound.push(f);
            }
          }
        }
        if (allAliasBare.length > 0) {
          for (const bt of allAliasBare) {
            bareSpecs.push(bt);
            addSubpathBareOrigin(bt, spec);
          }
        }
        if (allAliasFound.length > 0) {
          const nonOwnFound = allAliasFound.filter((f) => !isOwnBrainfsmLibraryFile(f));
          if (nonOwnFound.length > 0) {
            resolvedSpecToTargets.set(spec, nonOwnFound);
            for (const candReal of nonOwnFound) {
              enqueueCandidateReal(candReal);
            }
          }
        } else if (allAliasBare.length > 0) {
          // Evaluated via `remainingBareSpecs` / `inspectBarePackage` below
        } else if (matchedAnyAliasRule || isLikelyPathAliasSpecifier(cleanSpec)) {
          if (!item.excludedByRule) unresolvedSpecs.push(spec);
        } else {
          bareSpecs.push(spec);
        }
      }
    }

    // Also check if any `bareSpecs` match a custom `tsconfig.json` `paths` pattern or host-package self-reference
    const remainingBareSpecs: string[] = [];
    for (const bare of bareSpecs) {
      if (subpathBareOrigins.has(bare)) {
        remainingBareSpecs.push(bare);
        continue;
      }
      const cleanBare = stripModuleQueryAndHash(bare);
      const aliasRes = await resolvePathAliasOrSubpathSpecifier(
        cleanBare,
        realFromDir,
        rootReal,
        fileTsPaths,
        filePkgScope.subpathImports,
        stat,
        realpath,
        resolve,
        filePkgScope.selfPackages,
        readFile,
      );
      if (aliasRes.realPath !== null) {
        const nonOwnFound = [aliasRes.realPath, ...(aliasRes.extraRealPaths ?? [])].filter(
          (f) => !isOwnBrainfsmLibraryFile(f),
        );
        if (nonOwnFound.length > 0) {
          resolvedSpecToTargets.set(bare, nonOwnFound);
          for (const candReal of nonOwnFound) {
            enqueueCandidateReal(candReal);
          }
        }
      } else if (aliasRes.matchedRule) {
        if (!item.excludedByRule) unresolvedSpecs.push(bare);
      } else {
        remainingBareSpecs.push(bare);
      }
    }

    const modMachineBareSpecs = new Set<string>();
    const modDirectBrainfsmSpecs = new Set<string>();
    const nonDirectSubpathOrigins = new Set<string>();
    for (const bare of remainingBareSpecs) {
      const pkgCheck = await inspectBarePackage(realFromDir, bare);
      if (pkgCheck.resolvedEntryReals) {
        for (const er of pkgCheck.resolvedEntryReals) {
          if (!er.split(sep).includes("node_modules")) {
            enqueueCandidateReal(er);
          }
        }
      }
      const originSubpathSpecs = subpathBareOrigins.get(bare);
      if (pkgCheck.canExportWrapper) {
        modMachineBareSpecs.add(bare);
        if (pkgCheck.isDirectBrainfsmAlias) {
          modDirectBrainfsmSpecs.add(bare);
        }
        if (originSubpathSpecs) {
          for (const orig of originSubpathSpecs) {
            modMachineBareSpecs.add(orig);
            if (pkgCheck.isDirectBrainfsmAlias && !resolvedSpecToTargets.has(orig)) {
              modDirectBrainfsmSpecs.add(orig);
            } else {
              nonDirectSubpathOrigins.add(orig);
            }
          }
        }
        continue;
      }
      if (originSubpathSpecs) {
        for (const orig of originSubpathSpecs) nonDirectSubpathOrigins.add(orig);
      }
      if (!pkgCheck.foundInNodeModules && !item.excludedByRule) {
        const cleanBare = stripModuleQueryAndHash(bare);
        const isNodeBuiltin =
          isBuiltin(cleanBare) ||
          (!cleanBare.startsWith("node:") && isBuiltin(`node:${cleanBare}`));
        if (!isNodeBuiltin) {
          if (originSubpathSpecs) {
            for (const orig of originSubpathSpecs) {
              if (!unresolvedSpecs.includes(orig)) unresolvedSpecs.push(orig);
            }
          } else if (item.discoveredInRoot) {
            const pkgName = parsePackageName(cleanBare);
            if (localWorkspaceDepNames.has(pkgName)) {
              unresolvedSpecs.push(bare);
            }
          }
        }
      }
    }
    for (const nonDirectOrig of nonDirectSubpathOrigins) {
      modDirectBrainfsmSpecs.delete(nonDirectOrig);
    }

    loadedModules.set(item.realPath, {
      absPath: item.absPath,
      realPath: item.realPath,
      relPath: item.relPath,
      source,
      excludedByRule: item.excludedByRule,
      discoveredInRoot: item.discoveredInRoot,
      resolvedSpecToTargets,
      resolvedTargetReals,
      unresolvedSpecs,
      bareSpecs: remainingBareSpecs,
      machineBareSpecs: modMachineBareSpecs,
      directBrainfsmSpecs: modDirectBrainfsmSpecs,
    });
  }

  // Pass 2: Distinguish (a) modules that directly or transitively reference `brainfsm` / `"brainfsm.internal"`,
  // (b) external modules that use dynamic code/module loaders, and (c) wrapper/barrel modules whose exports
  // could alias `defineMachine` (only modules that actually reference `brainfsm` or unresolved specifiers).

  const lexedTokensAnalysis = (
    lexRes: LexResult,
    discoveredInRoot: boolean,
    isJsOnlyFile: boolean,
  ): { readonly touchesBrainfsm: boolean; readonly touchesDynamicLoader: boolean } => {
    if (!lexRes.ok) return { touchesBrainfsm: true, touchesDynamicLoader: true };
    for (const [, decodedStr] of lexRes.stringLiterals) {
      if (decodedStr.includes("brainfsm.internal")) {
        return { touchesBrainfsm: true, touchesDynamicLoader: false };
      }
    }
    const modTokens = tokenizeCleanCode(lexRes.code, lexRes.stringLiterals, lexRes.spans);
    const modParamSpans = isJsOnlyFile
      ? []
      : collectParamListSpans(modTokens, lexRes.code, isJsOnlyFile);
    const modTypeIndices = isJsOnlyFile
      ? new Set<number>()
      : collectTypeTokenIndices(modTokens, lexRes.code, modParamSpans);
    let touchesBrainfsm = false;
    let touchesDynamicLoader = false;
    for (let i = 0; i < modTokens.length; i++) {
      const tk = modTokens[i];
      if (!tk || modTypeIndices.has(i)) continue;
      if (tk.kind === "str") {
        const cleanTk = stripModuleQueryAndHash(tokenStringValue(tk));
        if (cleanTk === "brainfsm" || cleanTk.startsWith("brainfsm/")) {
          // Ignore `import type ... from "brainfsm"` and `export type ... from "brainfsm"`
          let back = i - 1;
          if (modTokens[back]?.text === "from") back--;
          while (
            back >= 0 &&
            modTokens[back]?.text !== "import" &&
            modTokens[back]?.text !== "export" &&
            modTokens[back]?.text !== ";"
          ) {
            back--;
          }
          const stmtKw = modTokens[back]?.text;
          const isPureTypeImportOrExport =
            (stmtKw === "import" || stmtKw === "export") &&
            modTokens[back + 1]?.text === "type" &&
            modTokens[back + 2]?.text !== "from";
          if (!isPureTypeImportOrExport) touchesBrainfsm = true;
        }
      }
      if (tk.kind === "id" && tk.text === "defineMachine") {
        touchesBrainfsm = true;
      }
    }
    if (!discoveredInRoot) {
      touchesDynamicLoader = hasNonLiteralModuleOrCodeLoaderInTokens(modTokens, modTypeIndices);
    }
    return { touchesBrainfsm, touchesDynamicLoader };
  };

  const directBrainfsmRealPaths = new Set<string>();
  const directDynamicLoaderRealPaths = new Set<string>();
  for (const [realP, mod] of loadedModules) {
    if (mod.machineBareSpecs.size > 0) {
      directBrainfsmRealPaths.add(realP);
      continue;
    }
    const isJsOnly = !/\.(?:[cm]?ts|tsx)$/i.test(mod.relPath);
    const isNonStd = !/\.(?:[cm]?[jt]sx?)$/i.test(mod.relPath);
    const isAmbiguousJsx =
      (/\.(?:cjs|mjs|js)$/i.test(mod.relPath) || isNonStd) && mod.source.includes("<");
    const htmlComments = /\.(?:cjs|cts|js|jsx)$/i.test(mod.relPath) || isNonStd;
    const cjs = /\.(?:cjs|cts)$/i.test(mod.relPath) || isNonStd;
    if (isAmbiguousJsx) {
      const l1 = lexTypeScriptNonCode(mod.source, { jsx: false, htmlComments, ts: false, cjs });
      const l2 = lexTypeScriptNonCode(mod.source, { jsx: true, htmlComments, ts: false, cjs });
      if (!l1.ok && !l2.ok) {
        directBrainfsmRealPaths.add(realP);
        directDynamicLoaderRealPaths.add(realP);
        continue;
      }
      const a1 = l1.ok
        ? lexedTokensAnalysis(l1, mod.discoveredInRoot && !mod.excludedByRule, isJsOnly)
        : { touchesBrainfsm: false, touchesDynamicLoader: false };
      const a2 = l2.ok
        ? lexedTokensAnalysis(l2, mod.discoveredInRoot && !mod.excludedByRule, isJsOnly)
        : { touchesBrainfsm: false, touchesDynamicLoader: false };
      if (a1.touchesBrainfsm || a2.touchesBrainfsm) directBrainfsmRealPaths.add(realP);
      if (a1.touchesDynamicLoader || a2.touchesDynamicLoader) {
        directDynamicLoaderRealPaths.add(realP);
      }
      continue;
    }
    const lexRes = lexTypeScriptNonCode(mod.source, {
      jsx: /\.[jt]sx$/i.test(mod.relPath),
      htmlComments,
      ts: !isJsOnly,
      cjs,
    });
    const analysis = lexedTokensAnalysis(
      lexRes,
      mod.discoveredInRoot && !mod.excludedByRule,
      isJsOnly,
    );
    if (analysis.touchesBrainfsm) directBrainfsmRealPaths.add(realP);
    if (analysis.touchesDynamicLoader) directDynamicLoaderRealPaths.add(realP);
  }

  const brainfsmTouchingRealPaths = new Set<string>(directBrainfsmRealPaths);
  let bfChanged = true;
  while (bfChanged) {
    bfChanged = false;
    for (const [realP, mod] of loadedModules) {
      if (brainfsmTouchingRealPaths.has(realP)) continue;
      for (const targetReal of mod.resolvedTargetReals) {
        if (brainfsmTouchingRealPaths.has(targetReal)) {
          brainfsmTouchingRealPaths.add(realP);
          bfChanged = true;
          break;
        }
      }
    }
  }

  const wrapperModuleRealPaths = new Set<string>();
  const buildKnownSpecsForModule = (mod: {
    readonly resolvedSpecToTargets: ReadonlyMap<string, readonly string[]>;
    readonly machineBareSpecs: ReadonlySet<string>;
  }): Set<string> => {
    const specs = new Set<string>(mod.machineBareSpecs);
    for (const [spec, targetReals] of mod.resolvedSpecToTargets) {
      if (targetReals.some((t) => wrapperModuleRealPaths.has(t))) {
        specs.add(spec);
      }
    }
    return specs;
  };

  // A CJS module's `exports.<id>` can be overwritten before `defineMachine` reads `correlate: exports.<id>`
  // if and only if that module participates in a directed import/require cycle (`startReal ->+ startReal`).
  // Importers outside the cycle (such as `tsc` `__exportStar` barrels or `__importStar` consumers) run only
  // after `defineMachine` has already captured `exports.<id>`, so they never taint clean CJS machines.
  const cyclicModuleReals = new Set<string>();
  for (const [startReal, startMod] of loadedModules) {
    const visited = new Set<string>();
    const queue = [...startMod.resolvedTargetReals];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur) continue;
      if (cur === startReal) {
        cyclicModuleReals.add(startReal);
        break;
      }
      if (visited.has(cur)) continue;
      visited.add(cur);
      const nextMod = loadedModules.get(cur);
      if (nextMod) {
        for (const nxt of nextMod.resolvedTargetReals) {
          if (!visited.has(nxt)) queue.push(nxt);
        }
      }
    }
  }

  let wrapperChanged = true;
  while (wrapperChanged) {
    wrapperChanged = false;
    for (const [realP, mod] of loadedModules) {
      if (wrapperModuleRealPaths.has(realP)) continue;
      if (!brainfsmTouchingRealPaths.has(realP) && mod.unresolvedSpecs.length === 0) {
        continue;
      }
      const prelimReport = scanCorrelatedMachinesInSourceInternal(
        mod.relPath,
        mod.source,
        buildKnownSpecsForModule(mod),
        mod.directBrainfsmSpecs,
        cyclicModuleReals.has(realP),
        true,
      );
      const canExportDefineMachineAlias =
        mod.unresolvedSpecs.length > 0 ||
        (brainfsmTouchingRealPaths.has(realP) &&
          prelimReport.offences.some((o) => WRAPPER_CAPABLE_OFFENCE_NAMES.has(o.machineName)));
      if (canExportDefineMachineAlias) {
        wrapperModuleRealPaths.add(realP);
        wrapperChanged = true;
      }
    }
  }

  const externalTouchedRealPaths = new Set<string>();
  for (const [realP, mod] of loadedModules) {
    if (mod.discoveredInRoot && !mod.excludedByRule) continue;
    if (mod.excludedByRule) {
      // Explicit user `exclude` skips unreachable files under that glob, while still auditing reachable excluded modules that touch `brainfsm` or dynamic loaders
      if (brainfsmTouchingRealPaths.has(realP) || directDynamicLoaderRealPaths.has(realP)) {
        externalTouchedRealPaths.add(realP);
      }
      continue;
    }
    if (
      brainfsmTouchingRealPaths.has(realP) ||
      directDynamicLoaderRealPaths.has(realP) ||
      wrapperModuleRealPaths.has(realP)
    ) {
      externalTouchedRealPaths.add(realP);
    }
  }

  // Pass 3: Run full correlation scan on each module discovered inside `rootDir` and on any external/excluded module that touches runtime brainfsm or dynamic code loaders
  let checkedFiles = 0;
  let checkedMachines = 0;

  for (const [realP, mod] of loadedModules) {
    if ((!mod.discoveredInRoot || mod.excludedByRule) && !externalTouchedRealPaths.has(realP)) {
      continue;
    }

    checkedFiles++;

    for (const unres of mod.unresolvedSpecs) {
      allOffences.push({
        file: mod.relPath,
        machineName: "<module-evasion>",
        reason: `unresolved local or path-alias import "${unres}" encountered during correlation scan`,
      });
    }

    for (const [spec, targetReals] of mod.resolvedSpecToTargets) {
      if (targetReals.includes(realP)) {
        allOffences.push({
          file: mod.relPath,
          machineName: "<module-evasion>",
          reason: `self-require or self-import "${spec}" of current module refused`,
        });
      }
    }

    const knownMachineSpecs = buildKnownSpecsForModule(mod);

    const report = scanCorrelatedMachinesInSourceInternal(
      mod.relPath,
      mod.source,
      knownMachineSpecs,
      mod.directBrainfsmSpecs,
      cyclicModuleReals.has(realP),
      true,
    );
    checkedMachines += report.checkedMachines;
    for (const off of report.offences) {
      allOffences.push(off);
    }
  }

  return {
    summary: {
      checkedFiles,
      checkedMachines,
    },
    offences: allOffences,
  };
}

/**
 * CI release gate enforcing named exported pure correlation projections across all machines in `rootDir`.
 * Throws `MachineCorrelationError` (`code: "MACHINE_CORRELATION_FAILED"`) listing every offence on failure.
 */
export async function assertCorrelatedMachines(
  options: CorrelatedMachinesOptions,
): Promise<CorrelatedMachinesSummary> {
  const { summary, offences } = await scanCorrelatedMachines(options);
  if (offences.length > 0) {
    throw new MachineCorrelationError(offences);
  }
  return summary;
}
