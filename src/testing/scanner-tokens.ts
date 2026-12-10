import { isIdentPart, isIdentStart, type LexedSpan, readCodePoint } from "./lex.js";
import { EXPRESSION_PREFIX_KEYWORDS } from "./scanner-rules.js";

export interface CodeToken {
  readonly kind: "id" | "str" | "num" | "punc";
  readonly text: string;
  readonly pos: number;
  readonly endPos: number;
  readonly strValue?: string;
  readonly lineBreakBefore?: boolean;
  /** True on the opening token emitted at the start of a template literal. */
  readonly isTemplate?: boolean;
}

export function tokenStringValue(tok: CodeToken | undefined): string {
  if (!tok) return "";
  return tok.kind === "str" ? (tok.strValue ?? "") : tok.text;
}

export const TOP_LEVEL_BOUNDARY_KEYWORDS: ReadonlySet<string> = new Set([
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
  "do",
  "switch",
  "try",
  "return",
  "throw",
  "break",
  "continue",
  "debugger",
]);

const EXPRESSION_CONTINUATION_KEYWORDS: ReadonlySet<string> = new Set([
  "in",
  "instanceof",
  "extends",
]);

export function isEqualityOperatorEndingAt(tokens: readonly CodeToken[], eqIdx: number): boolean {
  const eqTok = tokens[eqIdx];
  const prevTok = tokens[eqIdx - 1];
  if (!eqTok || !prevTok || eqTok.text !== "=") return false;
  if (prevTok.pos + 1 !== eqTok.pos) return false;
  if (prevTok.text === "!") return true;
  if (prevTok.text === "=") {
    const prev2 = tokens[eqIdx - 2];
    if (!prev2 || prev2.pos + 1 !== prevTok.pos) return true;
    return prev2.text === "=" || prev2.text === "!";
  }
  return false;
}

export function isEqualityOperatorStartingAt(
  tokens: readonly CodeToken[],
  startIdx: number,
): boolean {
  const first = tokens[startIdx];
  const second = tokens[startIdx + 1];
  if (!first || !second || second.text !== "=" || first.pos + 1 !== second.pos) {
    return false;
  }
  return first.text === "=" || first.text === "!";
}

export function isArrowStatementEndToken(tokens: readonly CodeToken[], idx: number): boolean {
  const tok = tokens[idx];
  if (tok === undefined) return true;
  if (tok.isTemplate) return false;
  if (tok.kind === "punc" && tok.text === ";") return true;
  if (tok.kind === "id" && TOP_LEVEL_BOUNDARY_KEYWORDS.has(tok.text)) return true;
  if (tok.lineBreakBefore) {
    if (tok.kind === "id" && !EXPRESSION_CONTINUATION_KEYWORDS.has(tok.text)) return true;
    if (tok.kind === "num" || tok.kind === "str") return true;
    if (tok.kind === "punc") {
      if (tok.text === "{" || tok.text === "@" || tok.text === "~") return true;
      if (
        tok.text === "!" &&
        !(
          tokens[idx + 1]?.kind === "punc" &&
          tokens[idx + 1]?.text === "=" &&
          tokens[idx + 1]?.pos === tok.pos + 1
        )
      ) {
        return true;
      }
      if (
        (tok.text === "+" || tok.text === "-") &&
        tokens[idx + 1]?.kind === "punc" &&
        tokens[idx + 1]?.text === tok.text &&
        tokens[idx + 1]?.pos === tok.pos + 1
      ) {
        return true;
      }
    }
  }
  return false;
}

export function tokenizeCleanCode(
  code: string,
  stringLiterals: ReadonlyMap<number, string>,
  spans?: readonly LexedSpan[],
): CodeToken[] {
  const tokens: CodeToken[] = [];
  const templateStarts = new Set<number>();
  if (spans) {
    for (const sp of spans) {
      if (sp.kind === "template") templateStarts.add(sp.start);
    }
  }
  const n = code.length;
  let i = 0;
  let sawLineBreak = false;
  const pushTok = (
    kind: CodeToken["kind"],
    text: string,
    pos: number,
    endPos: number,
    strValue?: string,
  ): void => {
    const isTmpl = templateStarts.has(pos);
    const tok: CodeToken = {
      kind,
      text,
      pos,
      endPos,
      ...(strValue !== undefined ? { strValue } : {}),
      ...(sawLineBreak ? { lineBreakBefore: true } : {}),
      ...(isTmpl ? { isTemplate: true } : {}),
    };
    tokens.push(tok);
    sawLineBreak = false;
  };

  while (i < n) {
    const ch = code[i] ?? "";
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === "\u2028" ||
      ch === "\u2029"
    ) {
      if (ch === "\r" || ch === "\n" || ch === "\u2028" || ch === "\u2029") {
        sawLineBreak = true;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i++;
      while (i < n && code[i] !== quote) {
        const strCh = code[i];
        if (strCh === "\r" || strCh === "\n" || strCh === "\u2028" || strCh === "\u2029") {
          sawLineBreak = true;
        }
        i++;
      }
      i++;
      pushTok("str", '""', start, i, stringLiterals.get(start) ?? "");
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
      pushTok("id", code.slice(start, i), start, i);
      continue;
    }
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && (code[i + 1] ?? "") >= "0" && (code[i + 1] ?? "") <= "9")
    ) {
      const start = i;
      i++;
      while (i < n && (isIdentPart(code[i] ?? "") || code[i] === ".")) {
        i++;
      }
      pushTok("num", code.slice(start, i), start, i);
      continue;
    }
    if (ch === "." && code[i + 1] === "." && code[i + 2] === ".") {
      pushTok("punc", "...", i, i + 3);
      i += 3;
      continue;
    }
    if (ch === "=" && code[i + 1] === ">") {
      pushTok("punc", "=>", i, i + 2);
      i += 2;
      continue;
    }
    if (
      ch === "?" &&
      code[i + 1] === "." &&
      !((code[i + 2] ?? "") >= "0" && (code[i + 2] ?? "") <= "9")
    ) {
      pushTok("punc", "?.", i, i + 2);
      i += 2;
      continue;
    }
    pushTok("punc", ch, i, i + 1);
    i++;
  }

  return tokens;
}

interface BracketLookupTable {
  readonly paren: Int32Array;
  readonly brace: Int32Array;
  readonly bracket: Int32Array;
  readonly closeParen: Int32Array;
  readonly closeBrace: Int32Array;
  readonly closeBracket: Int32Array;
}

const BRACKET_TABLE_CACHE = new WeakMap<readonly CodeToken[], BracketLookupTable>();
const ANGLE_SKIP_CACHE = new WeakMap<readonly CodeToken[], Int32Array>();

function getBracketLookupTable(tokens: readonly CodeToken[]): BracketLookupTable {
  const cached = BRACKET_TABLE_CACHE.get(tokens);
  if (cached !== undefined) return cached;

  const n = tokens.length;
  const paren = new Int32Array(n).fill(-1);
  const brace = new Int32Array(n).fill(-1);
  const bracket = new Int32Array(n).fill(-1);
  const closeParen = new Int32Array(n).fill(-1);
  const closeBrace = new Int32Array(n).fill(-1);
  const closeBracket = new Int32Array(n).fill(-1);
  const parenStack: number[] = [];
  const braceStack: number[] = [];
  const bracketStack: number[] = [];

  for (let i = 0; i < n; i++) {
    if (tokens[i]?.kind !== "punc") continue;
    const t = tokens[i]?.text;
    if (t === "(") parenStack.push(i);
    else if (t === ")") {
      const open = parenStack.pop();
      if (open !== undefined) {
        paren[open] = i;
        closeParen[i] = open;
      }
    } else if (t === "{") braceStack.push(i);
    else if (t === "}") {
      const open = braceStack.pop();
      if (open !== undefined) {
        brace[open] = i;
        closeBrace[i] = open;
      }
    } else if (t === "[") bracketStack.push(i);
    else if (t === "]") {
      const open = bracketStack.pop();
      if (open !== undefined) {
        bracket[open] = i;
        closeBracket[i] = open;
      }
    }
  }

  const built: BracketLookupTable = {
    paren,
    brace,
    bracket,
    closeParen,
    closeBrace,
    closeBracket,
  };
  BRACKET_TABLE_CACHE.set(tokens, built);
  return built;
}

export function findMatchingIndex(
  tokens: readonly CodeToken[],
  openIdx: number,
  openText: string,
  closeText: string,
): number {
  if (openIdx < 0 || openIdx >= tokens.length) return -1;
  if (tokens[openIdx]?.kind !== "punc") return -1;
  if (tokens[openIdx]?.text === openText) {
    if (openText === "(" && closeText === ")") {
      return getBracketLookupTable(tokens).paren[openIdx] ?? -1;
    }
    if (openText === "{" && closeText === "}") {
      return getBracketLookupTable(tokens).brace[openIdx] ?? -1;
    }
    if (openText === "[" && closeText === "]") {
      return getBracketLookupTable(tokens).bracket[openIdx] ?? -1;
    }
  }
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i]?.kind !== "punc") continue;
    const t = tokens[i]?.text;
    if (t === openText) depth++;
    else if (t === closeText) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function skipBalancedAngleBrackets(tokens: readonly CodeToken[], startIdx: number): number {
  if (
    startIdx < 0 ||
    startIdx >= tokens.length ||
    tokens[startIdx]?.kind !== "punc" ||
    tokens[startIdx]?.text !== "<"
  ) {
    return startIdx;
  }
  let memo = ANGLE_SKIP_CACHE.get(tokens);
  if (memo === undefined) {
    memo = new Int32Array(tokens.length).fill(-2);
    ANGLE_SKIP_CACHE.set(tokens, memo);
  }
  const cached = memo[startIdx];
  if (cached !== undefined && cached !== -2) return cached;

  const brackets = getBracketLookupTable(tokens);
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i++) {
    if (tokens[i]?.kind !== "punc") continue;
    const t = tokens[i]?.text;
    if (t === "{") {
      const close = brackets.brace[i] ?? -1;
      if (close === -1) {
        memo[startIdx] = startIdx;
        return startIdx;
      }
      i = close;
      continue;
    }
    if (t === "(") {
      const close = brackets.paren[i] ?? -1;
      if (close === -1) {
        memo[startIdx] = startIdx;
        return startIdx;
      }
      i = close;
      continue;
    }
    if (t === "[") {
      const close = brackets.bracket[i] ?? -1;
      if (close === -1) {
        memo[startIdx] = startIdx;
        return startIdx;
      }
      i = close;
      continue;
    }
    if (t === "}" || t === ")" || t === "]" || t === ";") {
      memo[startIdx] = startIdx;
      return startIdx;
    }
    const nextAdj =
      tokens[i + 1]?.kind === "punc" && tokens[i + 1]?.pos === (tokens[i]?.pos ?? -2) + 1
        ? tokens[i + 1]?.text
        : undefined;
    if (
      i > startIdx &&
      (t === "+" ||
        t === "*" ||
        t === "/" ||
        t === "%" ||
        t === "^" ||
        t === "!" ||
        t === "~" ||
        t === "?." ||
        (t === "-" && tokens[i + 1]?.kind !== "num") ||
        (t === "&" && nextAdj === "&") ||
        (t === "|" && nextAdj === "|") ||
        (t === "?" && nextAdj === "?") ||
        (t === "=" && nextAdj === "=") ||
        (t === "<" && nextAdj === "="))
    ) {
      memo[startIdx] = startIdx;
      return startIdx;
    }
    if (t === "<") depth++;
    else if (t === ">") {
      depth--;
      if (depth === 0) {
        const res = i + 1;
        memo[startIdx] = res;
        return res;
      }
    }
  }
  memo[startIdx] = startIdx;
  return startIdx;
}

export function closesBalancedAngleBrackets(
  tokens: readonly CodeToken[],
  closeIdx: number,
): boolean {
  if (
    closeIdx <= 0 ||
    closeIdx >= tokens.length ||
    tokens[closeIdx]?.kind !== "punc" ||
    tokens[closeIdx]?.text !== ">"
  ) {
    return false;
  }
  const brackets = getBracketLookupTable(tokens);
  let ad = 0;
  for (let j = closeIdx; j >= 0; j--) {
    if (tokens[j]?.kind !== "punc") continue;
    const t = tokens[j]?.text;
    if (t === "}") {
      const open = brackets.closeBrace[j] ?? -1;
      if (open === -1) return false;
      j = open;
      continue;
    }
    if (t === ")") {
      const open = brackets.closeParen[j] ?? -1;
      if (open === -1) return false;
      j = open;
      continue;
    }
    if (t === "]") {
      const open = brackets.closeBracket[j] ?? -1;
      if (open === -1) return false;
      j = open;
      continue;
    }
    if (t === ";" || t === "{" || t === "(" || t === "[") return false;
    if (t === ">") {
      ad++;
      continue;
    }
    if (t === "<") {
      ad--;
      if (ad === 0) {
        const prevTok = tokens[j - 1];
        const canOpen =
          prevTok?.kind === "id" ||
          prevTok?.text === ")" ||
          prevTok?.text === "]" ||
          prevTok?.text === "?" ||
          prevTok?.text === "!";
        return canOpen && skipBalancedAngleBrackets(tokens, j) === closeIdx + 1;
      }
    }
  }
  return false;
}

const NON_TYPE_ASSERT_EXPR_END_KEYWORDS: ReadonlySet<string> = new Set([
  ...EXPRESSION_PREFIX_KEYWORDS,
  "instanceof",
  "function",
  "class",
  "interface",
  "enum",
  "static",
  "public",
  "private",
  "protected",
  "package",
  "super",
  "if",
  "for",
  "while",
  "switch",
  "try",
  "catch",
  "finally",
  "with",
  "break",
  "continue",
  "debugger",
]);

const CONTEXTUAL_MEMBER_MODIFIERS: ReadonlySet<string> = new Set([
  "get",
  "set",
  "async",
  "override",
  "accessor",
  "abstract",
  "declare",
  "using",
  "namespace",
  "module",
  "global",
]);

const MEMBER_MODIFIER_CHAIN_WORDS: ReadonlySet<string> = new Set([
  "static",
  "public",
  "private",
  "protected",
  "override",
  "readonly",
  "accessor",
  "abstract",
  "declare",
  "get",
  "set",
  "async",
  "await",
  "export",
  "default",
]);

const OPERAND_PREFIX_TOKENS: ReadonlySet<string> = new Set([
  "=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "|",
  "&",
  "^",
  "?",
  ":",
  "(",
  "[",
  ",",
  "=>",
  "!",
  "~",
  "<",
  ">",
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
]);

const CONTROL_FLOW_HEADER_PAREN_KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "while",
  "for",
  "with",
  "switch",
  "catch",
]);

const INVALID_AFTER_TYPE_ASSERT_OP: ReadonlySet<string> = new Set([
  "=>",
  "=",
  ":",
  "?",
  "!",
  ";",
  "}",
  ",",
  ")",
  "]",
]);

const TYPE_ONLY_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  "keyof",
  "readonly",
  "infer",
  "unique",
  "typeof",
  "abstract",
  "asserts",
  "is",
]);

function stepBackPastAngleBrackets(tokens: readonly CodeToken[], closeIdx: number): number {
  if (!closesBalancedAngleBrackets(tokens, closeIdx)) return -1;
  const brackets = getBracketLookupTable(tokens);
  let ad = 0;
  for (let j = closeIdx; j >= 0; j--) {
    if (tokens[j]?.kind !== "punc") continue;
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === ">") ad++;
    else if (jt === "<") {
      ad--;
      if (ad === 0) return j;
    }
  }
  return -1;
}

function findDecoratorAtSignEndingAt(tokens: readonly CodeToken[], idx: number): number {
  const brackets = getBracketLookupTable(tokens);
  let cur = idx;
  for (let steps = 0; cur >= 0 && steps < 64; steps++) {
    const tok = tokens[cur];
    if (!tok) return -1;
    if (tok.text === ")") {
      const open = brackets.closeParen[cur] ?? -1;
      if (open === -1) return -1;
      if (tokens[open - 1]?.text === "@") return open - 1;
      cur = open - 1;
      continue;
    }
    if (tok.text === "]") {
      const open = brackets.closeBracket[cur] ?? -1;
      if (open === -1) return -1;
      cur = open - 1;
      continue;
    }
    if (tok.text === ">") {
      const openAngle = stepBackPastAngleBrackets(tokens, cur);
      if (openAngle <= 0) return -1;
      cur = openAngle - 1;
      continue;
    }
    if (tok.kind === "id") {
      const prev = tokens[cur - 1]?.text;
      if (prev === "@") return cur - 1;
      if (prev === "." || prev === "?." || prev === "#") {
        cur -= 2;
        continue;
      }
      return -1;
    }
    return -1;
  }
  return -1;
}

function findUnmatchedTernaryQuestionBeforeColon(
  tokens: readonly CodeToken[],
  colonIdx: number,
): number {
  const brackets = getBracketLookupTable(tokens);
  let colonDebt = 0;
  for (let j = colonIdx - 1; j >= 0; j--) {
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === ";" || jt === "{" || jt === "(" || jt === "[") return -1;
    if (jt === ":") {
      colonDebt++;
      continue;
    }
    if (
      jt === "?" &&
      tokens[j + 1]?.text !== "?" &&
      !(tokens[j - 1]?.text === "?" && (tokens[j - 1]?.pos ?? -2) + 1 === tokens[j]?.pos)
    ) {
      if (colonDebt === 0) return j < colonIdx - 1 ? j : -1;
      colonDebt--;
    }
  }
  return -1;
}

function hasUnmatchedTernaryQuestionBeforeColon(
  tokens: readonly CodeToken[],
  colonIdx: number,
): boolean {
  return findUnmatchedTernaryQuestionBeforeColon(tokens, colonIdx) >= 0;
}

const STMT_BOUNDARY_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "throw",
  "const",
  "let",
  "var",
  "if",
  "for",
  "while",
  "do",
  "switch",
  "try",
  "catch",
  "finally",
  "break",
  "continue",
  "debugger",
]);

function canContinueTypeAcrossLineBreak(
  prevTok: CodeToken | undefined,
  nextTok: CodeToken | undefined,
): boolean {
  const prevTxt = prevTok?.text ?? "";
  const nextTxt = nextTok?.text ?? "";
  if (
    prevTxt === "|" ||
    prevTxt === "&" ||
    prevTxt === "extends" ||
    prevTxt === "?" ||
    prevTxt === ":" ||
    prevTxt === "!" ||
    prevTxt === "=>" ||
    prevTxt === "keyof" ||
    prevTxt === "typeof" ||
    prevTxt === "readonly" ||
    prevTxt === "unique" ||
    prevTxt === "infer" ||
    prevTxt === "is" ||
    prevTxt === "new" ||
    prevTxt === "abstract" ||
    prevTxt === "<" ||
    prevTxt === "(" ||
    prevTxt === "{" ||
    prevTxt === "[" ||
    prevTxt === "," ||
    prevTxt === "." ||
    prevTxt === "=" ||
    prevTxt === "as" ||
    prevTxt === "satisfies"
  ) {
    return true;
  }
  return (
    nextTxt === "|" ||
    nextTxt === "&" ||
    nextTxt === "?" ||
    nextTxt === ":" ||
    nextTxt === "=>" ||
    nextTxt === "."
  );
}

function isConditionalTypeQuestionAt(tokens: readonly CodeToken[], qIdx: number): boolean {
  const brackets = getBracketLookupTable(tokens);
  for (let j = qIdx - 1; j >= 0; j--) {
    if (
      j + 1 <= qIdx - 1 &&
      tokens[j + 1]?.lineBreakBefore &&
      !canContinueTypeAcrossLineBreak(tokens[j], tokens[j + 1])
    ) {
      return false;
    }
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) return false;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) return false;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) return false;
      j = o;
      continue;
    }
    if (jt === ">") {
      const oa = stepBackPastAngleBrackets(tokens, j);
      if (oa > 0) {
        j = oa;
        continue;
      }
    }
    if (jt === "=>") {
      if (tokens[j - 1]?.text === ")" && !isRuntimeArrowAtFatArrow(tokens, j)) {
        const openP = brackets.closeParen[j - 1] ?? -1;
        if (openP >= 0) {
          j = openP;
          continue;
        }
      }
      return false;
    }
    if (
      jt === ";" ||
      jt === "," ||
      jt === "{" ||
      jt === "(" ||
      jt === "[" ||
      jt === "=" ||
      jt === "?" ||
      jt === ":"
    ) {
      return false;
    }
    const prevTxt = tokens[j - 1]?.text;
    const isUnprefixed = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
    if (isUnprefixed && (isStmtBoundaryKeywordAt(tokens, j) || jt === "case" || jt === "default")) {
      return false;
    }
    if (isUnprefixed && jt === "extends") {
      let cIdx = j - 1;
      if (tokens[cIdx]?.text === ">") {
        const oa = stepBackPastAngleBrackets(tokens, cIdx);
        if (oa > 0) cIdx = oa - 1;
      }
      if (
        tokens[cIdx]?.kind === "id" &&
        tokens[cIdx]?.text !== "class" &&
        tokens[cIdx]?.text !== "interface"
      ) {
        cIdx--;
      }
      if (
        (tokens[cIdx]?.text === "class" || tokens[cIdx]?.text === "interface") &&
        tokens[cIdx - 1]?.text !== "." &&
        tokens[cIdx - 1]?.text !== "?." &&
        tokens[cIdx - 1]?.text !== "#"
      ) {
        return false;
      }
      return true;
    }
  }
  return false;
}

function isCaseClauseColonAt(tokens: readonly CodeToken[], colonIdx: number): boolean {
  const brackets = getBracketLookupTable(tokens);
  let colonDebt = 0;
  for (let j = colonIdx - 1; j >= 0; j--) {
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) return false;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) return false;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) return false;
      j = o;
      continue;
    }
    if (jt === ";" || jt === "{" || jt === "(" || jt === "[") return false;
    if (jt === ":") {
      colonDebt++;
      continue;
    }
    if (
      jt === "?" &&
      tokens[j + 1]?.text !== "?" &&
      !(tokens[j - 1]?.text === "?" && (tokens[j - 1]?.pos ?? -2) + 1 === tokens[j]?.pos)
    ) {
      if (colonDebt === 0) return false;
      colonDebt--;
      continue;
    }
    const prevTxt = tokens[j - 1]?.text;
    const isUnprefixed = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
    if (j === colonIdx - 1 && isUnprefixed && jt === "default") {
      for (let m = j - 1; m >= 0; m--) {
        const mt = tokens[m]?.text;
        if (mt === "}" || mt === ")" || mt === "]") {
          const table =
            mt === "}"
              ? brackets.closeBrace
              : mt === ")"
                ? brackets.closeParen
                : brackets.closeBracket;
          const o = table[m] ?? -1;
          if (o < 0) return false;
          m = o;
          continue;
        }
        if (mt === "(" || mt === "[") return false;
        if (mt === "{") {
          const op = tokens[m - 1]?.text === ")" ? (brackets.closeParen[m - 1] ?? -1) : -1;
          const kwPre = tokens[op - 2]?.text;
          return (
            op > 0 &&
            tokens[op - 1]?.text === "switch" &&
            kwPre !== "." &&
            kwPre !== "?." &&
            kwPre !== "#"
          );
        }
      }
      return false;
    }
    if (isUnprefixed && (isStmtBoundaryKeywordAt(tokens, j) || jt === "default")) {
      return false;
    }
    if (isUnprefixed && jt === "case" && colonDebt === 0) {
      return true;
    }
  }
  return false;
}

const REAL_EXPR_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "throw",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "in",
  "instanceof",
  "case",
  "else",
  "do",
  "new",
  "default",
  "extends",
]);

const CLASS_HEADER_STOP_KEYWORDS: ReadonlySet<string> = new Set([
  "function",
  "if",
  "while",
  "for",
  "switch",
  "catch",
  "with",
  "else",
  "try",
  "finally",
  "do",
  "return",
  "throw",
  "const",
  "let",
  "var",
  "import",
  "export",
]);

function findBalancedOpenAngle(tokens: readonly CodeToken[], closeIdx: number): number {
  if (tokens[closeIdx]?.kind !== "punc" || tokens[closeIdx]?.text !== ">") return -1;
  const brackets = getBracketLookupTable(tokens);
  let ad = 0;
  for (let j = closeIdx; j >= 0; j--) {
    if (tokens[j]?.kind !== "punc") continue;
    const t = tokens[j]?.text;
    if (t === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (t === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (t === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (t === ";" || t === "{" || t === "(" || t === "[") return -1;
    if (t === ">") ad++;
    else if (t === "<") {
      ad--;
      if (ad === 0) return skipBalancedAngleBrackets(tokens, j) === closeIdx + 1 ? j : -1;
    }
  }
  return -1;
}

function canPrecedeTypeGroupInReturnType(
  tokens: readonly CodeToken[],
  groupOpenIdx: number,
  endIdx: number,
  isParenGroup: boolean,
): boolean {
  const b = tokens[groupOpenIdx - 1]?.text;
  if (b === ":" || b === "|" || b === "&" || b === "?" || b === "!") return true;
  if (b === "=>") return isParenGroup ? tokens[endIdx + 1]?.text !== "=>" : true;
  const prev2 = tokens[groupOpenIdx - 2]?.text;
  const isUnprefixed = prev2 !== "." && prev2 !== "?." && prev2 !== "#";
  if (!isUnprefixed) return false;
  if (
    b === "extends" ||
    b === "is" ||
    b === "keyof" ||
    b === "readonly" ||
    b === "unique" ||
    b === "infer" ||
    b === "typeof"
  ) {
    return true;
  }
  return (
    b === "import" &&
    prev2 === "typeof" &&
    tokens[groupOpenIdx - 3]?.text !== "." &&
    tokens[groupOpenIdx - 3]?.text !== "?." &&
    tokens[groupOpenIdx - 3]?.text !== "#"
  );
}

function isFunctionKeywordBeforeOpenParen(
  tokens: readonly CodeToken[],
  openParen: number,
): boolean {
  let cur = openParen - 1;
  if (tokens[cur]?.text === ">") {
    const oa = stepBackPastAngleBrackets(tokens, cur);
    if (oa > 0) cur = oa - 1;
  }
  if (
    tokens[cur]?.kind === "id" &&
    tokens[cur]?.text !== "function" &&
    tokens[cur - 1]?.text !== "." &&
    tokens[cur - 1]?.text !== "?." &&
    tokens[cur - 1]?.text !== "#"
  ) {
    cur--;
  }
  if (tokens[cur]?.text === "*") cur--;
  return (
    tokens[cur]?.text === "function" &&
    tokens[cur - 1]?.text !== "." &&
    tokens[cur - 1]?.text !== "?." &&
    tokens[cur - 1]?.text !== "#"
  );
}

const activeHypotheticalArrowAsync = new Map<number, boolean>();

function hasMatchingTernaryColonAfterArrowBody(
  tokens: readonly CodeToken[],
  arrowIdx: number,
  arrowIsAsync: boolean,
): boolean {
  const brackets = getBracketLookupTable(tokens);
  if (tokens[arrowIdx + 1]?.text === "{") {
    const closeBrace = brackets.brace[arrowIdx + 1] ?? -1;
    return closeBrace > arrowIdx && tokens[closeBrace + 1]?.text === ":";
  }
  if (activeHypotheticalArrowAsync.has(arrowIdx)) return false;
  activeHypotheticalArrowAsync.set(arrowIdx, arrowIsAsync);
  try {
    let innerTernary = 0;
    let lastTypeEndIdx = -2;
    for (let k = arrowIdx + 1; k < tokens.length; k++) {
      const tok = tokens[k];
      const kt = tok?.text ?? "";
      if (kt === ";" || kt === "," || kt === ")" || kt === "]" || kt === "}") return false;
      if (kt === ">") {
        const oa = findBalancedOpenAngle(tokens, k);
        if (oa >= 0 && oa < arrowIdx) return false;
      }
      if (k > arrowIdx + 1) {
        if (isStmtBoundaryKeywordAt(tokens, k)) return false;
        if (tok?.lineBreakBefore) {
          const prevIdx = k - 1;
          const prevTok = tokens[prevIdx];
          const prevTxt = prevTok?.text ?? "";
          const prevWasProp =
            prevTok?.kind === "id" &&
            (tokens[prevIdx - 1]?.text === "." ||
              tokens[prevIdx - 1]?.text === "?." ||
              tokens[prevIdx - 1]?.text === "#");
          const prevForces =
            prevIdx !== lastTypeEndIdx &&
            (prevIdx === arrowIdx ||
              (!prevWasProp &&
                (prevTxt === "!"
                  ? isUnaryBangRunAt(tokens, prevIdx)
                  : prevTxt === ">"
                    ? !isClosingNonCastGenericAnglesAt(tokens, prevIdx)
                    : prevTxt === "+" || prevTxt === "-"
                      ? !isPostfixIncDecAt(tokens, prevIdx)
                      : prevTxt === "as" || prevTxt === "satisfies"
                        ? canOpenTypeAssertionAt(tokens, prevIdx)
                        : (prevTxt === "await" && arrowIsAsync) ||
                          prevTxt === "*" ||
                          prevTxt === "/" ||
                          prevTxt === "%" ||
                          prevTxt === "|" ||
                          prevTxt === "&" ||
                          prevTxt === "^" ||
                          prevTxt === "~" ||
                          prevTxt === "<" ||
                          prevTxt === "?" ||
                          prevTxt === ":" ||
                          prevTxt === "=" ||
                          prevTxt === "." ||
                          prevTxt === "?." ||
                          prevTxt === "=>" ||
                          prevTxt === "function" ||
                          prevTxt === "class" ||
                          prevTxt === "extends" ||
                          prevTxt === "implements" ||
                          prevTxt === "typeof" ||
                          prevTxt === "void" ||
                          prevTxt === "delete" ||
                          prevTxt === "new" ||
                          prevTxt === "in" ||
                          prevTxt === "instanceof")));
          const nextEqAdj =
            (kt === "=" || kt === "!") &&
            tokens[k + 1]?.text === "=" &&
            tokens[k + 1]?.pos === (tok?.pos ?? -2) + 1;
          const nextIncDecAdj =
            (kt === "+" || kt === "-") &&
            tokens[k + 1]?.text === kt &&
            tokens[k + 1]?.pos === (tok?.pos ?? -2) + 1;
          const currContinues =
            nextEqAdj ||
            kt === "(" ||
            kt === "[" ||
            (kt === "{" && isClassOrFunctionBodyBraceAt(tokens, k)) ||
            tok?.isTemplate === true ||
            kt === "." ||
            kt === "?." ||
            ((kt === "+" || kt === "-") && !nextIncDecAdj) ||
            kt === "*" ||
            kt === "/" ||
            kt === "%" ||
            kt === "|" ||
            kt === "&" ||
            kt === "^" ||
            kt === "?" ||
            kt === ":" ||
            kt === "<" ||
            kt === ">" ||
            kt === "extends" ||
            kt === "implements" ||
            kt === "in" ||
            kt === "instanceof";
          if (!prevForces && !currContinues) return false;
        }
      }
      if (kt === "?") {
        const adjQ =
          (tokens[k + 1]?.text === "?" && tokens[k + 1]?.pos === (tok?.pos ?? -2) + 1) ||
          (tokens[k - 1]?.text === "?" && (tokens[k - 1]?.pos ?? -2) + 1 === tok?.pos) ||
          tokens[k + 1]?.text === ".";
        if (!adjQ) innerTernary++;
        continue;
      }
      if (kt === ":") {
        if (innerTernary === 0) return true;
        innerTernary--;
        continue;
      }
      const isUnprefixedKw =
        tokens[k - 1]?.text !== "." && tokens[k - 1]?.text !== "?." && tokens[k - 1]?.text !== "#";
      if (isUnprefixedKw && kt === "function") {
        const closeFn = findFunctionBodyCloseBraceFromKeyword(tokens, k);
        if (closeFn < 0) return false;
        k = closeFn;
        continue;
      }
      if (isUnprefixedKw && kt === "class") {
        const closeCls = findClassBodyCloseBraceFromKeyword(tokens, k);
        if (closeCls < 0) return false;
        k = closeCls;
        continue;
      }
      if (
        isUnprefixedKw &&
        !tok?.lineBreakBefore &&
        (kt === "as" || kt === "satisfies") &&
        canOpenTypeAssertionAt(tokens, k)
      ) {
        const endTypeIdx = findTypeAssertionEndIndex(tokens, k);
        if (endTypeIdx > k) {
          lastTypeEndIdx = endTypeIdx;
          k = endTypeIdx;
          continue;
        }
      }
      if (kt === "(") {
        const c = brackets.paren[k] ?? -1;
        if (c < 0) return false;
        const fatArrow = findArrowFatArrowFromOpenParen(tokens, k);
        k = fatArrow > c ? fatArrow : c;
      } else if (kt === "[") {
        const c = brackets.bracket[k] ?? -1;
        if (c < 0) return false;
        k = c;
      } else if (kt === "{") {
        const c = brackets.brace[k] ?? -1;
        if (c < 0) return false;
        k = c;
      } else if (kt === "<") {
        const skipped = isExpressionAngleBracketSpan(tokens, k);
        if (skipped > k) k = skipped - 1;
      }
    }
    return false;
  } finally {
    activeHypotheticalArrowAsync.delete(arrowIdx);
  }
}

function canColonAfterParenBeReturnType(
  tokens: readonly CodeToken[],
  openParen: number,
  closeParen: number,
  endIdx: number,
): boolean {
  if (openParen < 0) return false;
  if (!hasUnmatchedTernaryQuestionBeforeColon(tokens, closeParen + 1)) return true;
  const afterEnd = tokens[endIdx + 1]?.text;
  if (afterEnd === "{") return isFunctionKeywordBeforeOpenParen(tokens, openParen);
  if (afterEnd !== "=>") return false;
  if (
    closeParen + 3 === endIdx &&
    tokens[closeParen + 2]?.text === "async" &&
    tokens[endIdx]?.kind === "id"
  ) {
    return false;
  }
  let cur = openParen - 1;
  if (tokens[cur]?.text === ">") {
    const oa = stepBackPastAngleBrackets(tokens, cur);
    if (oa > 0) cur = oa - 1;
  }
  const arrowHypAsync =
    tokens[cur]?.text === "async" &&
    !tokens[cur + 1]?.lineBreakBefore &&
    tokens[cur - 1]?.text !== "." &&
    tokens[cur - 1]?.text !== "?." &&
    tokens[cur - 1]?.text !== "#";
  return hasMatchingTernaryColonAfterArrowBody(tokens, endIdx + 1, arrowHypAsync);
}

function findOpenParenAndColonBeforeBodyOrArrow(
  tokens: readonly CodeToken[],
  endIdx: number,
): { readonly openParen: number; readonly colonAfterParen: number } {
  const brackets = getBracketLookupTable(tokens);
  let directOpen = -1;
  if (tokens[endIdx]?.text === ")") {
    directOpen = brackets.closeParen[endIdx] ?? -1;
    if (directOpen < 0) return { openParen: -1, colonAfterParen: -1 };
    if (!canPrecedeTypeGroupInReturnType(tokens, directOpen, endIdx, true)) {
      return { openParen: directOpen, colonAfterParen: -1 };
    }
  }
  let retAd = 0;
  let retColonDebt = 0;
  let prevVisited = endIdx;
  for (let j = endIdx; j >= 0; j--) {
    if (
      retAd === 0 &&
      j < endIdx &&
      tokens[prevVisited]?.lineBreakBefore &&
      !canContinueTypeAcrossLineBreak(tokens[j], tokens[prevVisited])
    ) {
      break;
    }
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) break;
      if (retAd === 0 && !canPrecedeTypeGroupInReturnType(tokens, o, endIdx, false)) {
        break;
      }
      prevVisited = o;
      j = o;
      continue;
    }
    if (jt === ")") {
      if (
        retAd === 0 &&
        retColonDebt === 1 &&
        tokens[j + 1]?.text === ":" &&
        j + 1 < endIdx &&
        !isCaseClauseColonAt(tokens, j + 1) &&
        canColonAfterParenBeReturnType(tokens, brackets.closeParen[j] ?? -1, j, endIdx)
      ) {
        return { openParen: brackets.closeParen[j] ?? -1, colonAfterParen: j + 1 };
      }
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) break;
      prevVisited = o;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) break;
      prevVisited = o;
      j = o;
      continue;
    }
    if (jt === ">") {
      retAd++;
      prevVisited = j;
      continue;
    }
    if (jt === "<" && retAd > 0) {
      retAd--;
      prevVisited = j;
      continue;
    }
    if (retAd === 0) {
      if (
        j < endIdx &&
        tokens[j]?.kind === "id" &&
        tokens[prevVisited]?.kind === "id" &&
        !TYPE_ARG_INTERIOR_MODIFIERS.has(jt ?? "") &&
        tokens[prevVisited]?.text !== "extends" &&
        tokens[prevVisited]?.text !== "is"
      ) {
        break;
      }
      if (jt === ":") {
        retColonDebt++;
        prevVisited = j;
        continue;
      }
      if (jt === "?") {
        const adjQ =
          tokens[j + 1]?.text === "?" ||
          tokens[j + 1]?.text === "." ||
          (tokens[j - 1]?.text === "?" && (tokens[j - 1]?.pos ?? -2) + 1 === tokens[j]?.pos);
        if (!adjQ) {
          if (retColonDebt > 0 && isConditionalTypeQuestionAt(tokens, j)) {
            retColonDebt--;
            prevVisited = j;
            continue;
          }
          if (tokens[j - 1]?.text === ":" || tokens[j - 1]?.text === "|") {
            prevVisited = j;
            continue;
          }
          break;
        }
      }
      if (
        jt === ";" ||
        jt === "," ||
        jt === "{" ||
        jt === "(" ||
        jt === "=" ||
        (jt === "=>" && !(tokens[j - 1]?.text === ")" && !isRuntimeArrowAtFatArrow(tokens, j)))
      ) {
        break;
      }
      const prevTxt = tokens[j - 1]?.text;
      const isUnprefixed = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
      if (
        isUnprefixed &&
        (STMT_BOUNDARY_KEYWORDS.has(jt ?? "") ||
          jt === "function" ||
          jt === "class" ||
          jt === "case" ||
          jt === "default")
      ) {
        break;
      }
    }
    prevVisited = j;
  }
  return { openParen: directOpen, colonAfterParen: -1 };
}

function findOpenParenBeforeBodyOrArrow(tokens: readonly CodeToken[], endIdx: number): number {
  return findOpenParenAndColonBeforeBodyOrArrow(tokens, endIdx).openParen;
}

function isArrowAsyncBeforeFatArrow(tokens: readonly CodeToken[], arrowIdx: number): boolean {
  if (arrowIdx <= 0) return false;
  const openParen = findOpenParenBeforeBodyOrArrow(tokens, arrowIdx - 1);
  if (openParen >= 0) {
    if (openParen === 0) return false;
    let cur = openParen - 1;
    if (tokens[cur]?.text === ">") {
      const oa = stepBackPastAngleBrackets(tokens, cur);
      if (oa > 0) cur = oa - 1;
    }
    return (
      tokens[cur]?.text === "async" &&
      !tokens[cur + 1]?.lineBreakBefore &&
      tokens[cur - 1]?.text !== "." &&
      tokens[cur - 1]?.text !== "?." &&
      tokens[cur - 1]?.text !== "#"
    );
  }
  return (
    tokens[arrowIdx - 1]?.kind === "id" &&
    !tokens[arrowIdx - 1]?.lineBreakBefore &&
    tokens[arrowIdx - 2]?.text === "async" &&
    tokens[arrowIdx - 3]?.text !== "." &&
    tokens[arrowIdx - 3]?.text !== "?." &&
    tokens[arrowIdx - 3]?.text !== "#"
  );
}

function hasTopLevelModuleSyntax(tokens: readonly CodeToken[]): boolean {
  const brackets = getBracketLookupTable(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]?.text;
    const prevTxt = tokens[i - 1]?.text;
    const notProp = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
    if (
      notProp &&
      t === "import" &&
      tokens[i + 1]?.text === "." &&
      tokens[i + 2]?.text === "meta"
    ) {
      return true;
    }
    if (t === "{") {
      const c = brackets.brace[i] ?? -1;
      if (c === -1) break;
      i = c;
      continue;
    }
    if (t === "(") {
      const c = brackets.paren[i] ?? -1;
      if (c === -1) break;
      i = c;
      continue;
    }
    if (t === "[") {
      const c = brackets.bracket[i] ?? -1;
      if (c === -1) break;
      i = c;
      continue;
    }
    if (!notProp) continue;
    if (t === "export" && tokens[i + 1]?.text !== "=") return true;
    if (t === "import") {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.kind === "str" || next.text === "*" || next.text === "{") return true;
      if (next.kind === "id" && tokens[i + 2]?.text !== "=") return true;
    }
  }
  return false;
}

function isTypeAliasEqualsAt(tokens: readonly CodeToken[], eqIdx: number): boolean {
  if (tokens[eqIdx]?.text !== "=") return false;
  let p = eqIdx - 1;
  if (tokens[p]?.text === ">") {
    const oa = stepBackPastAngleBrackets(tokens, p);
    if (oa > 0) p = oa - 1;
  }
  const idTok = tokens[p];
  if (idTok?.kind !== "id" || idTok.lineBreakBefore) return false;
  return (
    tokens[p - 1]?.text === "type" &&
    tokens[p - 2]?.text !== "." &&
    tokens[p - 2]?.text !== "?." &&
    tokens[p - 2]?.text !== "#"
  );
}

function isTypeOrInterfaceBraceAt(
  tokens: readonly CodeToken[],
  openBraceIdx: number,
  depth = 0,
): boolean {
  if (openBraceIdx <= 0 || depth > 16) return false;
  const brackets = getBracketLookupTable(tokens);
  let ad = 0;
  let sawCommaBeforeExtends = false;
  for (let j = openBraceIdx - 1; j >= 0; j--) {
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === ">") {
      ad++;
      continue;
    }
    if (jt === "<" && ad > 0) {
      ad--;
      continue;
    }
    if (ad === 0) {
      if (jt === ",") {
        sawCommaBeforeExtends = true;
        continue;
      }
      if (
        jt === ";" ||
        jt === "{" ||
        jt === "(" ||
        jt === "[" ||
        jt === "=" ||
        jt === "=>" ||
        jt === "?" ||
        jt === ":" ||
        jt === "|" ||
        jt === "&"
      ) {
        break;
      }
      const prevHdr = tokens[j - 1]?.text;
      const isUnprefixed = prevHdr !== "." && prevHdr !== "?." && prevHdr !== "#";
      if (isUnprefixed && jt === "extends") {
        sawCommaBeforeExtends = false;
        continue;
      }
      if (isUnprefixed && CLASS_HEADER_STOP_KEYWORDS.has(jt ?? "")) break;
      if (isUnprefixed && jt === "interface") {
        return (
          !sawCommaBeforeExtends && tokens[j + 1]?.kind === "id" && !tokens[j + 1]?.lineBreakBefore
        );
      }
      if (
        isUnprefixed &&
        (jt === "class" || jt === "enum" || jt === "namespace" || jt === "module")
      ) {
        return false;
      }
    }
  }
  for (let p = openBraceIdx - 1; p >= 0; p--) {
    if (
      tokens[p + 1]?.lineBreakBefore &&
      !canContinueTypeAcrossLineBreak(tokens[p], tokens[p + 1])
    ) {
      return false;
    }
    const pt = tokens[p]?.text;
    const prevTxt = tokens[p - 1]?.text;
    const isUnprefixed = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
    if (p < openBraceIdx - 1) {
      const rightTok = tokens[p + 1];
      const rightStartsAtom =
        rightTok?.kind === "id" ||
        rightTok?.kind === "num" ||
        rightTok?.kind === "str" ||
        rightTok?.text === "{" ||
        rightTok?.text === "(" ||
        rightTok?.text === "[";
      const leftEndsAtom =
        (tokens[p]?.kind === "id" &&
          !(
            isUnprefixed &&
            (TYPE_ARG_INTERIOR_MODIFIERS.has(pt ?? "") || pt === "as" || pt === "satisfies")
          )) ||
        tokens[p]?.kind === "num" ||
        tokens[p]?.kind === "str" ||
        pt === "}" ||
        pt === ")" ||
        pt === "]";
      if (rightStartsAtom && leftEndsAtom) return false;
    }
    if (pt === "}") {
      const o = brackets.closeBrace[p] ?? -1;
      if (o === -1) return false;
      p = o;
      continue;
    }
    if (pt === ")") {
      const o = brackets.closeParen[p] ?? -1;
      if (o === -1) return false;
      p = o;
      continue;
    }
    if (pt === "]") {
      const o = brackets.closeBracket[p] ?? -1;
      if (o === -1) return false;
      p = o;
      continue;
    }
    if (pt === ">") {
      const oa = stepBackPastAngleBrackets(tokens, p);
      if (oa > 0) {
        p = oa;
        continue;
      }
      return false;
    }
    if (pt === "<") {
      return skipBalancedAngleBrackets(tokens, p) > openBraceIdx;
    }
    if (pt === "(" || pt === "[") {
      const beforeGroup = tokens[p - 1];
      const bgPrev = tokens[p - 2]?.text;
      const bgUnpref = bgPrev !== "." && bgPrev !== "?." && bgPrev !== "#";
      if (
        beforeGroup?.text === ")" ||
        beforeGroup?.text === "]" ||
        beforeGroup?.text === "}" ||
        beforeGroup?.text === "!" ||
        beforeGroup?.text === "?."
      ) {
        return false;
      }
      if (
        beforeGroup?.kind === "id" &&
        !(
          bgUnpref &&
          (TYPE_ARG_INTERIOR_MODIFIERS.has(beforeGroup.text) ||
            beforeGroup.text === "as" ||
            beforeGroup.text === "satisfies")
        )
      ) {
        return false;
      }
      continue;
    }
    if (pt === ":") return !isRuntimeColonBeforeArrow(tokens, p, depth + 1);
    if (pt === "=") return isTypeAliasEqualsAt(tokens, p);
    if (pt === "=>") return !isRuntimeArrowAtFatArrow(tokens, p, depth + 1);
    if (isUnprefixed && (pt === "as" || pt === "satisfies") && canOpenTypeAssertionAt(tokens, p)) {
      return true;
    }
    const prevAdj =
      tokens[p - 1]?.kind === "punc" && (tokens[p - 1]?.pos ?? -2) + 1 === tokens[p]?.pos
        ? tokens[p - 1]?.text
        : undefined;
    const nextAdj =
      tokens[p + 1]?.kind === "punc" && tokens[p + 1]?.pos === (tokens[p]?.pos ?? -2) + 1
        ? tokens[p + 1]?.text
        : undefined;
    if (
      (pt === "|" && (prevAdj === "|" || nextAdj === "|")) ||
      (pt === "&" && (prevAdj === "&" || nextAdj === "&")) ||
      (pt === "?" && (prevAdj === "?" || nextAdj === "?"))
    ) {
      return false;
    }
    if (
      pt === ";" ||
      pt === "{" ||
      (isUnprefixed && (isStmtBoundaryKeywordAt(tokens, p) || pt === "case" || pt === "default"))
    ) {
      return false;
    }
  }
  return false;
}

const NON_OPERAND_END_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "throw",
  "typeof",
  "void",
  "delete",
  "new",
  "case",
  "in",
  "instanceof",
  "else",
  "do",
  "export",
  "const",
  "var",
]);

// False only when `tok` can never end an operand, so a following `as`/`satisfies` must be an
// identifier. Every other token (including `)`, `]`, `}`, postfix `++`/`--` and sloppy-mode
// contextual words such as `of`, `async` or `let`) may end an operand, and `as` is then treated
// as the assertion operator.
function canEndOperandBeforeAsAt(tokens: readonly CodeToken[], idx: number): boolean {
  const tok = tokens[idx];
  if (!tok) return false;
  if (tok.kind === "punc") {
    const before = tokens[idx - 1];
    const isIncDecPair =
      (tok.text === "+" || tok.text === "-") &&
      before?.text === tok.text &&
      before.pos + 1 === tok.pos;
    return (
      isIncDecPair ||
      tok.text === ")" ||
      tok.text === "]" ||
      tok.text === "}" ||
      tok.text === "!" ||
      tok.text === ">" ||
      tok.isTemplate === true
    );
  }
  if (tok.kind === "id") return !NON_OPERAND_END_KEYWORDS.has(tok.text);
  return true;
}

function doesExprContinueBeforeDeclKeyword(tokens: readonly CodeToken[], prevIdx: number): boolean {
  const prevTok = tokens[prevIdx];
  if (!prevTok) return false;
  const pt = prevTok.text;
  if (pt === ":") return !isCaseClauseColonAt(tokens, prevIdx);
  const pre = tokens[prevIdx - 1]?.text;
  const isUnprefixed = pre !== "." && pre !== "?." && pre !== "#";
  // Fail closed: continuing only makes the next line count as runtime code, so every ambiguous
  // type-operator word continues. A runtime variable named keyof/readonly/unique/infer at a line
  // end before a typed `let` is a known, accepted false positive (r74).
  const preTok = tokens[prevIdx - 1];
  return (
    ((pt === "as" || pt === "satisfies") &&
      isUnprefixed &&
      !prevTok.lineBreakBefore &&
      canEndOperandBeforeAsAt(tokens, prevIdx - 1)) ||
    (isUnprefixed && (pt === "keyof" || pt === "readonly" || pt === "unique" || pt === "infer")) ||
    (isUnprefixed && pt === "extends") ||
    (pt === "is" &&
      isUnprefixed &&
      !prevTok.lineBreakBefore &&
      (preTok?.kind === "id" || preTok?.text === "this")) ||
    pt === "=" ||
    pt === "," ||
    pt === "?" ||
    pt === "|" ||
    pt === "&" ||
    pt === "^" ||
    pt === "*" ||
    pt === "/" ||
    pt === "%" ||
    pt === "<" ||
    pt === "." ||
    pt === "?." ||
    pt === "..." ||
    pt === "=>" ||
    pt === "~" ||
    pt === "(" ||
    pt === "[" ||
    (isUnprefixed &&
      (pt === "case" ||
        pt === "else" ||
        pt === "do" ||
        pt === "typeof" ||
        pt === "void" ||
        pt === "delete" ||
        pt === "new" ||
        pt === "await" ||
        pt === "in" ||
        pt === "instanceof")) ||
    (pt === "!" && isUnaryBangRunAt(tokens, prevIdx)) ||
    ((pt === "+" || pt === "-") && !isPostfixIncDecAt(tokens, prevIdx)) ||
    (pt === ">" && !isClosingNonCastGenericAnglesAt(tokens, prevIdx))
  );
}

function isUsingDeclarationAt(tokens: readonly CodeToken[], idx: number): boolean {
  const tok = tokens[idx];
  if (tok?.text !== "using") return false;
  const prevTxt = tokens[idx - 1]?.text;
  if (prevTxt === "." || prevTxt === "?." || prevTxt === "#") return false;
  const next = tokens[idx + 1];
  if (
    !next ||
    next.lineBreakBefore ||
    next.kind !== "id" ||
    next.text === "as" ||
    next.text === "satisfies" ||
    next.text === "instanceof" ||
    next.text === "in" ||
    next.text === "of" ||
    next.text === "is"
  ) {
    return false;
  }
  const afterNext = tokens[idx + 2]?.text;
  if (afterNext !== "=" && afterNext !== ":" && afterNext !== "of") return false;

  let checkIdx = idx;
  if (
    prevTxt === "await" &&
    !tok.lineBreakBefore &&
    tokens[idx - 2]?.text !== "." &&
    tokens[idx - 2]?.text !== "?." &&
    tokens[idx - 2]?.text !== "#"
  ) {
    checkIdx = idx - 1;
  }
  const before = tokens[checkIdx - 1];
  if (!before) return true;
  const beforePre = tokens[checkIdx - 2]?.text;
  const beforeUnprefixed = beforePre !== "." && beforePre !== "?." && beforePre !== "#";
  if (
    beforeUnprefixed &&
    (before.text === "case" || before.text === "else" || before.text === "do")
  ) {
    return false;
  }
  if (before.text === ")" && isSingleStatementControlParenAt(tokens, checkIdx - 1)) {
    return false;
  }
  if (!tokens[checkIdx]?.lineBreakBefore) {
    const isForParen =
      before.text === "(" &&
      (tokens[checkIdx - 2]?.text === "for" ||
        (tokens[checkIdx - 2]?.text === "await" && tokens[checkIdx - 3]?.text === "for"));
    return (
      before.text === ";" ||
      before.text === "{" ||
      before.text === "}" ||
      (before.text === ":" && isCaseClauseColonAt(tokens, checkIdx - 1)) ||
      isForParen
    );
  }
  return !doesExprContinueBeforeDeclKeyword(tokens, checkIdx - 1);
}

function doesDeclaratorContinueAcrossNewline(
  tokens: readonly CodeToken[],
  prevIdx: number,
): boolean {
  const prevTok = tokens[prevIdx];
  const nextTok = tokens[prevIdx + 1];
  if (!prevTok || !nextTok) return false;
  const pt = prevTok.text;
  const nt = nextTok.text;
  const pre = tokens[prevIdx - 1]?.text;
  const isUnprefixed = pre !== "." && pre !== "?." && pre !== "#";
  const isTypePrefixBeforeOp =
    pre === ":" ||
    pre === "|" ||
    pre === "&" ||
    pre === "?" ||
    pre === "<" ||
    pre === "(" ||
    pre === "[" ||
    pre === "," ||
    pre === "=>" ||
    pre === "extends" ||
    pre === "keyof" ||
    pre === "readonly";
  if (
    (isUnprefixed &&
      (pt === "const" ||
        pt === "let" ||
        pt === "var" ||
        pt === "typeof" ||
        pt === "void" ||
        pt === "delete" ||
        pt === "new" ||
        pt === "await" ||
        pt === "in" ||
        pt === "instanceof" ||
        pt === "extends")) ||
    (isTypePrefixBeforeOp &&
      (pt === "keyof" || pt === "readonly" || pt === "unique" || pt === "infer")) ||
    isUsingDeclarationAt(tokens, prevIdx) ||
    ((pt === "as" || pt === "satisfies") && canOpenTypeAssertionAt(tokens, prevIdx)) ||
    pt === "," ||
    pt === ":" ||
    pt === "=" ||
    pt === "?" ||
    pt === "|" ||
    pt === "&" ||
    pt === "^" ||
    pt === "*" ||
    pt === "/" ||
    pt === "%" ||
    pt === "<" ||
    pt === "." ||
    pt === "?." ||
    pt === "..." ||
    pt === "=>" ||
    pt === "~" ||
    (pt === "!" && isUnaryBangRunAt(tokens, prevIdx)) ||
    ((pt === "+" || pt === "-") && !isPostfixIncDecAt(tokens, prevIdx)) ||
    (pt === ">" && !isClosingNonCastGenericAnglesAt(tokens, prevIdx))
  ) {
    return true;
  }
  if (
    nt === "," ||
    nt === ":" ||
    nt === "=" ||
    nt === "?" ||
    nt === "." ||
    nt === "?." ||
    nt === "|" ||
    nt === "&" ||
    nt === "^" ||
    nt === "+" ||
    nt === "-" ||
    nt === "*" ||
    nt === "/" ||
    nt === "%" ||
    nt === "<" ||
    nt === ">" ||
    nt === "(" ||
    nt === "[" ||
    nt === "in" ||
    nt === "instanceof" ||
    nt === "as" ||
    nt === "satisfies" ||
    (nextTok.kind === "str" && nextTok.text.startsWith("`"))
  ) {
    return true;
  }
  return false;
}

function isRuntimeColonBeforeArrow(
  tokens: readonly CodeToken[],
  colonIdx: number,
  depth = 0,
): boolean {
  if (colonIdx <= 0 || depth > 16) return false;
  const qIdx = findUnmatchedTernaryQuestionBeforeColon(tokens, colonIdx);
  if (qIdx >= 0) return !isConditionalTypeQuestionAt(tokens, qIdx);
  if (isCaseClauseColonAt(tokens, colonIdx)) return true;

  const beforeColon = tokens[colonIdx - 1]?.text;
  const brackets = getBracketLookupTable(tokens);
  let enclosingBrace = -1;
  for (let m = colonIdx - 1; m >= 0; m--) {
    const mt = tokens[m]?.text;
    if (mt === "}") {
      const o = brackets.closeBrace[m] ?? -1;
      if (o === -1) break;
      m = o;
      continue;
    }
    if (mt === ")") {
      const o = brackets.closeParen[m] ?? -1;
      if (o === -1) break;
      m = o;
      continue;
    }
    if (mt === "]") {
      const o = brackets.closeBracket[m] ?? -1;
      if (o === -1) break;
      m = o;
      continue;
    }
    if (mt === "(" || mt === "[") return false;
    if (mt === "{") {
      enclosingBrace = m;
      break;
    }
  }

  if (enclosingBrace >= 0) {
    if (isClassBodyBraceAt(tokens, enclosingBrace)) return false;
    if (isTypeOrInterfaceBraceAt(tokens, enclosingBrace, depth + 1)) return false;
    if (beforeColon === ")") {
      const openP = brackets.closeParen[colonIdx - 1] ?? -1;
      const prevP = openP >= 0 ? tokens[openP - 1]?.text : undefined;
      if (openP >= 0 && prevP !== "{" && prevP !== ",") return false;
    }
    if (isBraceExprPrefixAt(tokens, enclosingBrace - 1, true, false)) return true;
  } else if (beforeColon === ")") {
    return false;
  }

  let bindingIdx = colonIdx - 1;
  if (tokens[bindingIdx]?.text === "!" || tokens[bindingIdx]?.text === "?") {
    bindingIdx--;
  }
  if (tokens[bindingIdx]?.text === "]") {
    const ob = brackets.closeBracket[bindingIdx] ?? -1;
    if (ob < 0) return false;
    bindingIdx = ob;
  } else if (tokens[bindingIdx]?.text === "}") {
    const ob = brackets.closeBrace[bindingIdx] ?? -1;
    if (ob < 0) return false;
    bindingIdx = ob;
  }
  const scanStart = bindingIdx - 1;
  const firstBefore = tokens[scanStart];
  if (!firstBefore) return true;
  const firstUnprefixed =
    tokens[scanStart - 1]?.text !== "." &&
    tokens[scanStart - 1]?.text !== "?." &&
    tokens[scanStart - 1]?.text !== "#";
  if (
    firstUnprefixed &&
    (firstBefore.text === "const" || firstBefore.text === "let" || firstBefore.text === "var") &&
    isStmtBoundaryKeywordAt(tokens, scanStart)
  ) {
    return false;
  }
  if (isUsingDeclarationAt(tokens, scanStart)) {
    return false;
  }
  if (firstBefore.text !== ",") return true;

  for (let p = scanStart - 1; p >= 0; p--) {
    if (
      p < scanStart - 1 &&
      tokens[p + 1]?.lineBreakBefore &&
      !doesDeclaratorContinueAcrossNewline(tokens, p)
    ) {
      return true;
    }
    const pt = tokens[p]?.text;
    if (pt === "}") {
      const o = brackets.closeBrace[p] ?? -1;
      if (o === -1) break;
      p = o;
      continue;
    }
    if (pt === ")") {
      const o = brackets.closeParen[p] ?? -1;
      if (o === -1) break;
      p = o;
      continue;
    }
    if (pt === "]") {
      const o = brackets.closeBracket[p] ?? -1;
      if (o === -1) break;
      p = o;
      continue;
    }
    if (pt === ">") {
      const oa = stepBackPastAngleBrackets(tokens, p);
      if (oa > 0) {
        p = oa;
        continue;
      }
    }
    if (pt === ";" || pt === "{" || pt === "(" || pt === "[") return true;
    if (pt === ":" || pt === "?") continue;
    const prevTxt = tokens[p - 1]?.text;
    const isUnprefixed = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
    if (isUnprefixed && (pt === "case" || pt === "default")) return true;
    if (isUsingDeclarationAt(tokens, p)) {
      return false;
    }
    if (isUnprefixed && (pt === "const" || pt === "let" || pt === "var")) {
      if (isStmtBoundaryKeywordAt(tokens, p)) return false;
      continue;
    }
    if (isUnprefixed && isStmtBoundaryKeywordAt(tokens, p)) {
      return true;
    }
  }
  return true;
}

function isRuntimeArrowAtFatArrow(
  tokens: readonly CodeToken[],
  arrowIdx: number,
  depth = 0,
): boolean {
  if (arrowIdx <= 0 || depth > 16) return false;
  const openParen = findOpenParenBeforeBodyOrArrow(tokens, arrowIdx - 1);
  if (openParen >= 0) {
    let cur = openParen - 1;
    if (tokens[cur]?.text === ">") {
      const oa = stepBackPastAngleBrackets(tokens, cur);
      if (oa >= 0) cur = oa - 1;
    }
    if (
      tokens[cur]?.text === "async" &&
      !tokens[cur + 1]?.lineBreakBefore &&
      tokens[cur - 1]?.text !== "." &&
      tokens[cur - 1]?.text !== "?." &&
      tokens[cur - 1]?.text !== "#"
    ) {
      return true;
    }
    const prev = tokens[cur]?.text;
    if (prev === ":") return isRuntimeColonBeforeArrow(tokens, cur, depth + 1);
    if (prev === "?") return !isConditionalTypeQuestionAt(tokens, cur);
    if (prev === "=>") return isRuntimeArrowAtFatArrow(tokens, cur, depth + 1);
    if (prev === "=") return !isTypeAliasEqualsAt(tokens, cur);
    const prev2 = tokens[cur - 1]?.text;
    const isUnprefixed = prev2 !== "." && prev2 !== "?." && prev2 !== "#";
    if (
      isUnprefixed &&
      (prev === "as" || prev === "satisfies") &&
      canOpenTypeAssertionAt(tokens, cur)
    ) {
      return false;
    }
    return (
      prev !== "|" &&
      prev !== "&" &&
      prev !== "<" &&
      !(
        isUnprefixed &&
        (prev === "type" ||
          prev === "extends" ||
          prev === "new" ||
          prev === "is" ||
          prev === "keyof" ||
          prev === "readonly" ||
          prev === "infer")
      )
    );
  }
  if (tokens[arrowIdx - 1]?.kind === "id") {
    const prev = tokens[arrowIdx - 2]?.text;
    if (prev === ":") return isRuntimeColonBeforeArrow(tokens, arrowIdx - 2, depth + 1);
    if (prev === "?") return !isConditionalTypeQuestionAt(tokens, arrowIdx - 2);
    if (prev === "=>") return isRuntimeArrowAtFatArrow(tokens, arrowIdx - 2, depth + 1);
    if (prev === "=") return !isTypeAliasEqualsAt(tokens, arrowIdx - 2);
    return (
      prev !== "|" &&
      prev !== "&" &&
      prev !== "type" &&
      prev !== "extends" &&
      prev !== "new" &&
      prev !== "is" &&
      prev !== "." &&
      prev !== "?." &&
      prev !== "#"
    );
  }
  return false;
}

function findClassHeaderStartAt(tokens: readonly CodeToken[], openBrace: number): number {
  if (openBrace <= 0) return -1;
  const brackets = getBracketLookupTable(tokens);
  let ad = 0;
  for (let j = openBrace - 1; j >= 0; j--) {
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) break;
      if (ad === 0) {
        let afterHeritage = j + 1;
        while (afterHeritage < openBrace) {
          if (tokens[afterHeritage]?.text === "<") {
            const skipped = skipBalancedAngleBrackets(tokens, afterHeritage);
            if (skipped > afterHeritage) {
              afterHeritage = skipped;
              continue;
            }
          }
          if (tokens[afterHeritage]?.text === "!") {
            afterHeritage++;
            continue;
          }
          break;
        }
        if (afterHeritage !== openBrace && tokens[afterHeritage]?.text !== "implements") break;
        let inner = o - 1;
        if (tokens[inner]?.text === ">") {
          const oa = stepBackPastAngleBrackets(tokens, inner);
          if (oa > 0) inner = oa - 1;
        }
        if (tokens[inner]?.kind === "id" && tokens[inner]?.text !== "class") inner--;
        if (tokens[inner]?.text !== "class") break;
        let extIdx = inner - 1;
        while (extIdx >= 0) {
          const decAt = findDecoratorAtSignEndingAt(tokens, extIdx);
          if (decAt === -1) break;
          extIdx = decAt - 1;
        }
        if (tokens[extIdx]?.text !== "extends") break;
        j = extIdx;
        continue;
      }
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === ">") {
      ad++;
      continue;
    }
    if (jt === "<" && ad > 0) {
      ad--;
      continue;
    }
    if (ad === 0) {
      if (
        jt === ";" ||
        jt === "{" ||
        jt === "(" ||
        jt === "[" ||
        jt === "=" ||
        jt === "=>" ||
        jt === "?" ||
        jt === ":" ||
        jt === "+" ||
        jt === "-" ||
        jt === "*" ||
        jt === "/" ||
        jt === "%" ||
        jt === "~" ||
        jt === "|" ||
        jt === "&" ||
        jt === "^"
      ) {
        break;
      }
      const prevHdr = tokens[j - 1]?.text;
      const isUnprefixed = prevHdr !== "." && prevHdr !== "?." && prevHdr !== "#";
      if (isUnprefixed && CLASS_HEADER_STOP_KEYWORDS.has(jt ?? "")) break;
      if (isUnprefixed && jt === "class") return j;
    }
  }
  return -1;
}

function isClassBodyBraceAt(tokens: readonly CodeToken[], openBrace: number): boolean {
  return findClassHeaderStartAt(tokens, openBrace) >= 0;
}

function findEnclosingOpenBraceAt(tokens: readonly CodeToken[], idx: number): number {
  const brackets = getBracketLookupTable(tokens);
  for (let j = idx; j >= 0; j--) {
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) return -1;
      j = o;
      continue;
    }
    if (jt === "{") return j;
  }
  return -1;
}

function isPostfixIncDecAt(tokens: readonly CodeToken[], idx: number): boolean {
  const tok = tokens[idx];
  if (!tok || (tok.text !== "+" && tok.text !== "-")) return false;
  const txt = tok.text;
  const first = tokens[idx - 1];
  if (!first || first.text !== txt || first.pos + 1 !== tok.pos || first.lineBreakBefore) {
    return false;
  }
  const before = tokens[idx - 2];
  if (!before) return false;
  const beforeWasProp =
    before.kind === "id" &&
    (tokens[idx - 3]?.text === "." ||
      tokens[idx - 3]?.text === "?." ||
      tokens[idx - 3]?.text === "#");
  const isPrefixBefore =
    before.kind === "punc"
      ? before.text !== ")" &&
        before.text !== "]" &&
        before.text !== "}" &&
        !(before.text === ">" && isClosingNonCastGenericAnglesAt(tokens, idx - 2))
      : before.kind === "id" &&
        !beforeWasProp &&
        REAL_EXPR_PREFIX_KEYWORDS.has(before.text) &&
        !(
          (before.text === "await" || before.text === "yield") &&
          !isContextualAwaitOrYieldKeywordAt(tokens, idx - 2)
        );
  return !isPrefixBefore;
}

function isDoWhileKeywordAt(tokens: readonly CodeToken[], whileIdx: number): boolean {
  const prevBeforeWhile = tokens[whileIdx - 1];
  if (
    !prevBeforeWhile ||
    prevBeforeWhile.text === "do" ||
    prevBeforeWhile.text === "else" ||
    prevBeforeWhile.text === ":" ||
    prevBeforeWhile.text === "{" ||
    prevBeforeWhile.text === "(" ||
    prevBeforeWhile.text === "["
  ) {
    return false;
  }
  const brackets = getBracketLookupTable(tokens);
  if (prevBeforeWhile.text === "}") {
    const ob = brackets.closeBrace[whileIdx - 1] ?? -1;
    if (
      ob > 0 &&
      tokens[ob - 1]?.text === "do" &&
      tokens[ob - 2]?.text !== "." &&
      tokens[ob - 2]?.text !== "?." &&
      tokens[ob - 2]?.text !== "#"
    ) {
      return true;
    }
  }
  let whileDebt = 0;
  for (let d = whileIdx - 1; d >= 0; d--) {
    const dt = tokens[d]?.text;
    if (dt === ")") {
      const o = brackets.closeParen[d] ?? -1;
      if (o < 0) return false;
      d = o;
      continue;
    }
    if (dt === "]") {
      const o = brackets.closeBracket[d] ?? -1;
      if (o < 0) return false;
      d = o;
      continue;
    }
    if (dt === "}") {
      const o = brackets.closeBrace[d] ?? -1;
      if (o < 0) return false;
      d = o;
      continue;
    }
    if (dt === "{" || dt === "(" || dt === "[") return false;
    const pre = tokens[d - 1]?.text;
    if (pre === "." || pre === "?." || pre === "#") continue;
    if (dt === "while") {
      if (pre !== "do" && pre !== "else" && pre !== ":" && pre !== "{") {
        whileDebt++;
      }
    } else if (dt === "do") {
      if (whileDebt === 0) return true;
      whileDebt--;
    }
  }
  return false;
}

function isSingleStatementControlParenAt(
  tokens: readonly CodeToken[],
  closeParenIdx: number,
): boolean {
  const op = getBracketLookupTable(tokens).closeParen[closeParenIdx] ?? -1;
  if (op <= 0) return false;
  const kw = tokens[op - 1]?.text;
  const kwPre = op > 1 ? tokens[op - 2]?.text : undefined;
  const kwUnpref = kwPre !== "." && kwPre !== "?." && kwPre !== "#";
  if (
    (kwUnpref && (kw === "if" || kw === "with" || kw === "for")) ||
    (kw === "await" &&
      kwPre === "for" &&
      tokens[op - 3]?.text !== "." &&
      tokens[op - 3]?.text !== "?." &&
      tokens[op - 3]?.text !== "#")
  ) {
    return true;
  }
  return kwUnpref && kw === "while" && !isDoWhileKeywordAt(tokens, op - 1);
}

function isStmtBoundaryKeywordAt(tokens: readonly CodeToken[], idx: number): boolean {
  const tok = tokens[idx];
  if (tok?.kind !== "id") return false;
  const prevTxt = tokens[idx - 1]?.text;
  if (prevTxt === "." || prevTxt === "?." || prevTxt === "#") return false;
  if (tok.text === "const") {
    if (prevTxt === "<" || prevTxt === ",") return false;
    if (prevTxt === "as" && canOpenTypeAssertionAt(tokens, idx - 1)) {
      return false;
    }
  }
  if (tok.text === "let") {
    const next = tokens[idx + 1];
    if (next?.kind !== "id" && next?.text !== "{" && next?.text !== "[") {
      return false;
    }
    if (next.text === "[" && (tokens[idx + 2]?.kind === "num" || tokens[idx + 2]?.kind === "str")) {
      return false;
    }
    const prev = tokens[idx - 1];
    if (!prev) return true;
    const beforePrev = tokens[idx - 2]?.text;
    const prevUnprefixed = beforePrev !== "." && beforePrev !== "?." && beforePrev !== "#";
    if (prevUnprefixed && (prev.text === "case" || prev.text === "else" || prev.text === "do")) {
      return false;
    }
    if (prev.text === ")" && isSingleStatementControlParenAt(tokens, idx - 1)) {
      return false;
    }
    if (!tok.lineBreakBefore) {
      const isForHeaderParen =
        prev.text === "(" &&
        (tokens[idx - 2]?.text === "for" ||
          (tokens[idx - 2]?.text === "await" && tokens[idx - 3]?.text === "for"));
      const isDoWhileParen =
        prev.text === ")" &&
        (() => {
          const op = getBracketLookupTable(tokens).closeParen[idx - 1] ?? -1;
          const kwPre = op > 1 ? tokens[op - 2]?.text : undefined;
          return (
            op > 0 &&
            tokens[op - 1]?.text === "while" &&
            kwPre !== "." &&
            kwPre !== "?." &&
            kwPre !== "#" &&
            isDoWhileKeywordAt(tokens, op - 1)
          );
        })();
      return (
        prev.text === ";" ||
        prev.text === "{" ||
        prev.text === "}" ||
        (prev.text === ":" && isCaseClauseColonAt(tokens, idx - 1)) ||
        prev.text === "export" ||
        prev.text === "declare" ||
        isForHeaderParen ||
        isDoWhileParen
      );
    }
    return !doesExprContinueBeforeDeclKeyword(tokens, idx - 1);
  }
  return STMT_BOUNDARY_KEYWORDS.has(tok.text);
}

function findFunctionHeaderStartAt(tokens: readonly CodeToken[], openBrace: number): number {
  const openParen = findOpenParenBeforeBodyOrArrow(tokens, openBrace - 1);
  if (openParen < 0) return -1;
  let cur = openParen - 1;
  if (tokens[cur]?.text === ">") {
    const oa = stepBackPastAngleBrackets(tokens, cur);
    if (oa > 0) cur = oa - 1;
  }
  if (
    tokens[cur]?.kind === "id" &&
    tokens[cur]?.text !== "function" &&
    tokens[cur - 1]?.text !== "." &&
    tokens[cur - 1]?.text !== "?." &&
    tokens[cur - 1]?.text !== "#"
  ) {
    cur--;
  }
  if (tokens[cur]?.text === "*") cur--;
  return tokens[cur]?.text === "function" &&
    tokens[cur - 1]?.text !== "." &&
    tokens[cur - 1]?.text !== "?." &&
    tokens[cur - 1]?.text !== "#"
    ? cur
    : -1;
}

function isClassOrFunctionBodyBraceAt(tokens: readonly CodeToken[], openBrace: number): boolean {
  return isClassBodyBraceAt(tokens, openBrace) || findFunctionHeaderStartAt(tokens, openBrace) >= 0;
}

function findFunctionBodyCloseBraceFromKeyword(
  tokens: readonly CodeToken[],
  fnIdx: number,
): number {
  const brackets = getBracketLookupTable(tokens);
  for (let b = fnIdx + 1; b < tokens.length; b++) {
    const bt = tokens[b]?.text;
    if (bt === ";") return -1;
    if (bt === "(") {
      const c = brackets.paren[b] ?? -1;
      if (c < 0) return -1;
      b = c;
      continue;
    }
    if (bt === "[") {
      const c = brackets.bracket[b] ?? -1;
      if (c < 0) return -1;
      b = c;
      continue;
    }
    if (bt === "{") {
      const c = brackets.brace[b] ?? -1;
      if (c < 0) return -1;
      if (findFunctionHeaderStartAt(tokens, b) === fnIdx) return c;
      b = c;
    }
  }
  return -1;
}

function findClassBodyCloseBraceFromKeyword(
  tokens: readonly CodeToken[],
  classIdx: number,
): number {
  const brackets = getBracketLookupTable(tokens);
  for (let b = classIdx + 1; b < tokens.length; b++) {
    const bt = tokens[b]?.text;
    if (bt === ";") return -1;
    if (bt === "(") {
      const c = brackets.paren[b] ?? -1;
      if (c < 0) return -1;
      b = c;
      continue;
    }
    if (bt === "[") {
      const c = brackets.bracket[b] ?? -1;
      if (c < 0) return -1;
      b = c;
      continue;
    }
    if (bt === "{") {
      const c = brackets.brace[b] ?? -1;
      if (c < 0) return -1;
      if (findClassHeaderStartAt(tokens, b) === classIdx) return c;
      b = c;
    }
  }
  return -1;
}

function findArrowFatArrowFromOpenParen(tokens: readonly CodeToken[], openParen: number): number {
  const brackets = getBracketLookupTable(tokens);
  const closeParen = brackets.paren[openParen] ?? -1;
  if (closeParen < 0 || tokens[closeParen + 1]?.text !== ":") return -1;
  for (let a = closeParen + 2; a < tokens.length; a++) {
    if (
      a > closeParen + 2 &&
      tokens[a]?.lineBreakBefore &&
      !canContinueTypeAcrossLineBreak(tokens[a - 1], tokens[a])
    ) {
      return -1;
    }
    const at = tokens[a]?.text;
    if (at === ";" || at === "," || at === ")" || at === "]" || at === "}") return -1;
    if (at === "{" || at === "(" || at === "[") {
      const c =
        at === "{"
          ? (brackets.brace[a] ?? -1)
          : at === "("
            ? (brackets.paren[a] ?? -1)
            : (brackets.bracket[a] ?? -1);
      if (c < 0) return -1;
      a = c;
      continue;
    }
    if (at === "<") {
      const skipped = skipBalancedAngleBrackets(tokens, a);
      if (skipped > a) {
        a = skipped - 1;
        continue;
      }
    }
    if (at === "=>") {
      if (
        findOpenParenBeforeBodyOrArrow(tokens, a - 1) === openParen &&
        isRuntimeArrowAtFatArrow(tokens, a)
      ) {
        return a;
      }
    }
  }
  return -1;
}

const NON_GENERIC_TYPE_KW_SET: ReadonlySet<string> = new Set([
  "any",
  "unknown",
  "never",
  "void",
  "undefined",
  "null",
  "boolean",
  "number",
  "string",
  "bigint",
  "symbol",
  "object",
  "true",
  "false",
]);

const TYPE_MODIFIER_KW_SET: ReadonlySet<string> = new Set([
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

const TYPE_ASSERT_PREV_CONT_SET: ReadonlySet<string> = new Set([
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

function findTypeAssertionEndIndex(tokens: readonly CodeToken[], asIdx: number): number {
  if (tokens[asIdx + 1]?.text === "const") return asIdx + 1;
  let bd = 0;
  let pd = 0;
  let kd = 0;
  let ad = 0;
  let condHasUnmatchedExtends = false;
  let condColonDebt = 0;
  let endIdx = asIdx;

  const isPrevTypePredIs = (prevIdx: number): boolean =>
    tokens[prevIdx]?.text === "is" &&
    (tokens[prevIdx - 2]?.text === "=>" ||
      (tokens[prevIdx - 3]?.text === "=>" && tokens[prevIdx - 2]?.text === "asserts"));

  const doesPrevContinue = (prevIdx: number, nextIdx: number): boolean => {
    const prevTxt = tokens[prevIdx]?.text ?? "";
    const nextTxt = tokens[nextIdx]?.text ?? "";
    const beforePrevTxt = tokens[prevIdx - 1]?.text ?? "";
    const afterTypeofKw =
      beforePrevTxt === "typeof" &&
      tokens[prevIdx - 2]?.text !== "." &&
      tokens[prevIdx - 2]?.text !== "?." &&
      tokens[prevIdx - 2]?.text !== "#";
    if (afterTypeofKw && tokens[prevIdx]?.kind === "id" && prevTxt !== "import") return false;
    if (prevTxt === "as" || prevTxt === "satisfies") return canOpenTypeAssertionAt(tokens, prevIdx);
    if (prevTxt === "abstract") return nextTxt === "new";
    if (prevTxt === "import") return nextTxt === "(";
    if (prevTxt === ")" && nextTxt === "=>") return true;
    if (prevTxt === ">" && nextTxt === "(" && closesGenericTypeParameters(tokens, prevIdx)) {
      return true;
    }
    if (prevTxt === "-" && tokens[nextIdx]?.kind === "num") return true;
    if (
      nextTxt === "is" &&
      (prevTxt === "this" || tokens[prevIdx]?.kind === "id") &&
      beforePrevTxt === "asserts" &&
      tokens[prevIdx - 2]?.text === "=>"
    ) {
      return true;
    }
    return TYPE_ASSERT_PREV_CONT_SET.has(prevTxt) || isPrevTypePredIs(prevIdx);
  };

  const canOpenAngles = (angleIdx: number): boolean => {
    if (skipBalancedAngleBrackets(tokens, angleIdx) <= angleIdx) return false;
    if (angleIdx === asIdx + 1) return true;
    const prevTok = tokens[angleIdx - 1];
    const prevTxt = prevTok?.text ?? "";
    if (
      prevTxt === "|" ||
      prevTxt === "&" ||
      prevTxt === "=>" ||
      prevTxt === ":" ||
      prevTxt === "=" ||
      prevTxt === "new"
    ) {
      return true;
    }
    return prevTok?.kind === "id" && !NON_GENERIC_TYPE_KW_SET.has(prevTxt);
  };

  for (let k = asIdx + 1; k < tokens.length; k++) {
    const kt = tokens[k]?.text ?? "";
    if (bd === 0 && pd === 0 && kd === 0 && ad === 0) {
      const prevInTypeTok = tokens[k - 1];
      const prevInType = prevInTypeTok?.text ?? "";
      const nextInType = tokens[k + 1]?.text ?? "";
      const isNullishInType =
        kt === "?" &&
        (nextInType === "?" ||
          (prevInTypeTok?.text === "?" && prevInTypeTok.pos + 1 === (tokens[k]?.pos ?? 0)));
      const prevInTypeWasProp =
        prevInTypeTok?.kind === "id" &&
        (tokens[k - 2]?.text === "." ||
          tokens[k - 2]?.text === "?." ||
          tokens[k - 2]?.text === "#");
      if (
        k > asIdx + 1 &&
        condColonDebt === 0 &&
        tokens[k]?.lineBreakBefore &&
        (prevInTypeWasProp || !doesPrevContinue(k - 1, k)) &&
        kt !== "|" &&
        kt !== "&" &&
        kt !== "." &&
        !(kt === "?" && !isNullishInType && nextInType !== "." && condHasUnmatchedExtends)
      ) {
        break;
      }
      if (kt === "extends") {
        condHasUnmatchedExtends = true;
      } else if (kt === "?") {
        if (!isNullishInType && nextInType !== "." && condHasUnmatchedExtends) {
          condHasUnmatchedExtends = false;
          condColonDebt++;
        } else {
          break;
        }
      } else if (kt === ":") {
        if (condColonDebt > 0) {
          condColonDebt--;
        } else {
          break;
        }
      } else {
        const isUnaryNegLiteralType =
          kt === "-" &&
          tokens[k + 1]?.kind === "num" &&
          (k === asIdx + 1 ||
            prevInType === "|" ||
            prevInType === "&" ||
            prevInType === "extends" ||
            prevInType === "=" ||
            prevInType === "?" ||
            prevInType === ":" ||
            prevInType === "=>");
        const canOpenParenInType =
          k === asIdx + 1 ||
          prevInType === "|" ||
          prevInType === "&" ||
          prevInType === "?" ||
          prevInType === ":" ||
          prevInType === "extends" ||
          prevInType === "=>" ||
          isPrevTypePredIs(k - 1) ||
          (!prevInTypeWasProp &&
            (prevInType === "import" ||
              prevInType === "new" ||
              prevInType === "keyof" ||
              prevInType === "readonly" ||
              prevInType === "unique")) ||
          (prevInType === ">" && closesGenericTypeParameters(tokens, k - 1));
        const canOpenBraceInType =
          k === asIdx + 1 ||
          prevInType === "|" ||
          prevInType === "&" ||
          prevInType === "?" ||
          prevInType === ":" ||
          prevInType === "extends" ||
          prevInType === "=>" ||
          (!prevInTypeWasProp &&
            (prevInType === "keyof" || prevInType === "readonly" || prevInType === "unique")) ||
          isPrevTypePredIs(k - 1);
        if (
          kt === "," ||
          kt === ";" ||
          kt === ")" ||
          kt === "]" ||
          kt === "}" ||
          kt === "=" ||
          kt === "+" ||
          (kt === "-" && !isUnaryNegLiteralType) ||
          kt === "*" ||
          kt === "/" ||
          kt === "%" ||
          kt === "!" ||
          kt === "~" ||
          kt === "^" ||
          kt === ">" ||
          kt === "in" ||
          kt === "of" ||
          kt === "instanceof" ||
          (kt === "(" && !canOpenParenInType) ||
          (kt === "{" && !canOpenBraceInType) ||
          (kt === "<" && !canOpenAngles(k)) ||
          (kt === "|" && nextInType === "|") ||
          (kt === "&" && nextInType === "&")
        ) {
          break;
        }
        if (
          tokens[k]?.kind === "id" &&
          TOP_LEVEL_BOUNDARY_KEYWORDS.has(kt) &&
          !(kt === "import" && nextInType === "(") &&
          !TYPE_MODIFIER_KW_SET.has(kt) &&
          prevInType !== "."
        ) {
          break;
        }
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
    } else if (kt === "<" && skipBalancedAngleBrackets(tokens, k) > k) ad++;
    else if (kt === ">" && ad > 0) ad--;
    endIdx = k;
  }
  return endIdx;
}

function conciseArrowReachesIndex(
  tokens: readonly CodeToken[],
  arrowIdx: number,
  targetIdx: number,
  arrowIsAsync: boolean,
): boolean {
  const brackets = getBracketLookupTable(tokens);
  let ternaryDepth = 0;
  let lastTypeEndIdx = -2;
  for (let k = arrowIdx + 1; k <= targetIdx; k++) {
    const tok = tokens[k];
    const kt = tok?.text ?? "";
    if (kt === "?") {
      const adjQ =
        (tokens[k + 1]?.text === "?" && tokens[k + 1]?.pos === (tok?.pos ?? -2) + 1) ||
        (tokens[k - 1]?.text === "?" && (tokens[k - 1]?.pos ?? -2) + 1 === tok?.pos);
      if (!adjQ) ternaryDepth++;
    } else if (kt === ":" && k < targetIdx) {
      if (ternaryDepth === 0) return false;
      ternaryDepth--;
    }
    if (k > arrowIdx + 1) {
      if (kt === ";" || kt === ",") return false;
      if (isStmtBoundaryKeywordAt(tokens, k)) {
        return false;
      }
      if (tok?.lineBreakBefore) {
        const prevIdx = k - 1;
        const prevTok = tokens[prevIdx];
        const prevTxt = prevTok?.text ?? "";
        const prevWasProp =
          prevTok?.kind === "id" &&
          (tokens[prevIdx - 1]?.text === "." ||
            tokens[prevIdx - 1]?.text === "?." ||
            tokens[prevIdx - 1]?.text === "#");
        const prevForces =
          prevIdx !== lastTypeEndIdx &&
          (prevIdx === arrowIdx ||
            (!prevWasProp &&
              (prevTxt === "!"
                ? isUnaryBangRunAt(tokens, prevIdx)
                : prevTxt === ">"
                  ? !isClosingNonCastGenericAnglesAt(tokens, prevIdx)
                  : prevTxt === "+" || prevTxt === "-"
                    ? !isPostfixIncDecAt(tokens, prevIdx)
                    : prevTxt === "as" || prevTxt === "satisfies"
                      ? canOpenTypeAssertionAt(tokens, prevIdx)
                      : (prevTxt === "await" && arrowIsAsync) ||
                        prevTxt === "*" ||
                        prevTxt === "/" ||
                        prevTxt === "%" ||
                        prevTxt === "|" ||
                        prevTxt === "&" ||
                        prevTxt === "^" ||
                        prevTxt === "~" ||
                        prevTxt === "<" ||
                        prevTxt === "?" ||
                        prevTxt === ":" ||
                        prevTxt === "=" ||
                        prevTxt === "." ||
                        prevTxt === "?." ||
                        prevTxt === "=>" ||
                        prevTxt === "function" ||
                        prevTxt === "class" ||
                        prevTxt === "extends" ||
                        prevTxt === "implements" ||
                        prevTxt === "typeof" ||
                        prevTxt === "void" ||
                        prevTxt === "delete" ||
                        prevTxt === "new" ||
                        prevTxt === "in" ||
                        prevTxt === "instanceof")));
        const nextEqAdj =
          (kt === "=" || kt === "!") &&
          tokens[k + 1]?.text === "=" &&
          tokens[k + 1]?.pos === (tok?.pos ?? -2) + 1;
        const nextIncDecAdj =
          (kt === "+" || kt === "-") &&
          tokens[k + 1]?.text === kt &&
          tokens[k + 1]?.pos === (tok?.pos ?? -2) + 1;
        const currContinues =
          nextEqAdj ||
          kt === "(" ||
          kt === "[" ||
          (kt === "{" && isClassOrFunctionBodyBraceAt(tokens, k)) ||
          tok?.isTemplate === true ||
          kt === "." ||
          kt === "?." ||
          ((kt === "+" || kt === "-") && !nextIncDecAdj) ||
          kt === "*" ||
          kt === "/" ||
          kt === "%" ||
          kt === "|" ||
          kt === "&" ||
          kt === "^" ||
          kt === "?" ||
          kt === ":" ||
          kt === "<" ||
          kt === ">" ||
          kt === "extends" ||
          kt === "implements" ||
          kt === "in" ||
          kt === "instanceof";
        if (!prevForces && !currContinues) return false;
      }
    }
    if (k === targetIdx) return true;
    if (kt === ")" || kt === "]" || kt === "}") return false;
    if (kt === ">") {
      const oa = findBalancedOpenAngle(tokens, k);
      if (oa >= 0 && oa < arrowIdx) return false;
    }
    const isUnprefixedKw =
      tokens[k - 1]?.text !== "." && tokens[k - 1]?.text !== "?." && tokens[k - 1]?.text !== "#";
    if (isUnprefixedKw && kt === "function") {
      const closeFn = findFunctionBodyCloseBraceFromKeyword(tokens, k);
      if (closeFn >= targetIdx) return true;
      if (closeFn > k) {
        k = closeFn;
        continue;
      }
    }
    if (isUnprefixedKw && kt === "class") {
      const closeCls = findClassBodyCloseBraceFromKeyword(tokens, k);
      if (closeCls >= targetIdx) return true;
      if (closeCls > k) {
        k = closeCls;
        continue;
      }
    }
    if (
      isUnprefixedKw &&
      !tok?.lineBreakBefore &&
      (kt === "as" || kt === "satisfies") &&
      canOpenTypeAssertionAt(tokens, k)
    ) {
      const endTypeIdx = findTypeAssertionEndIndex(tokens, k);
      if (endTypeIdx >= targetIdx) return true;
      if (endTypeIdx > k) {
        lastTypeEndIdx = endTypeIdx;
        k = endTypeIdx;
        continue;
      }
    }
    if (kt === "(") {
      const c = brackets.paren[k] ?? -1;
      if (c >= targetIdx) return true;
      if (c > k) {
        const fatArrow = findArrowFatArrowFromOpenParen(tokens, k);
        if (fatArrow >= targetIdx) return true;
        k = fatArrow > c ? fatArrow : c;
      }
    } else if (kt === "[") {
      const c = brackets.bracket[k] ?? -1;
      if (c >= targetIdx) return true;
      if (c > k) k = c;
    } else if (kt === "{") {
      const c = brackets.brace[k] ?? -1;
      if (c >= targetIdx) return true;
      if (c > k) k = c;
    } else if (kt === "<") {
      const skipped = isExpressionAngleBracketSpan(tokens, k);
      if (skipped > targetIdx) return true;
      if (skipped > k) k = skipped - 1;
    }
  }
  return true;
}

const TYPE_ARG_INTERIOR_MODIFIERS: ReadonlySet<string> = new Set([
  "typeof",
  "keyof",
  "readonly",
  "unique",
  "infer",
  "extends",
  "is",
  "asserts",
  "in",
  "out",
  "new",
  "abstract",
]);

function isExpressionAngleBracketSpan(tokens: readonly CodeToken[], openAngleIdx: number): number {
  const skipped = skipBalancedAngleBrackets(tokens, openAngleIdx);
  if (skipped <= openAngleIdx + 1) return -1;
  const brackets = getBracketLookupTable(tokens);

  const beforeAngle = tokens[openAngleIdx - 1];
  const beforeWasProp =
    beforeAngle?.kind === "id" &&
    (tokens[openAngleIdx - 2]?.text === "." ||
      tokens[openAngleIdx - 2]?.text === "?." ||
      tokens[openAngleIdx - 2]?.text === "#");
  const isPrefixAngle =
    beforeAngle === undefined ||
    (beforeAngle.kind === "punc"
      ? (beforeAngle.text !== ")" &&
          beforeAngle.text !== "]" &&
          beforeAngle.text !== "}" &&
          beforeAngle.text !== "!" &&
          beforeAngle.text !== "?" &&
          !isPostfixIncDecAt(tokens, openAngleIdx - 1)) ||
        (beforeAngle.text === "}" && !canEndBraceExprBeforeTypeAssertion(tokens, openAngleIdx - 1))
      : beforeAngle.kind === "id" &&
        !beforeWasProp &&
        REAL_EXPR_PREFIX_KEYWORDS.has(beforeAngle.text) &&
        !(
          (beforeAngle.text === "await" || beforeAngle.text === "yield") &&
          tokens[openAngleIdx]?.lineBreakBefore &&
          !isContextualAwaitOrYieldKeywordAt(tokens, openAngleIdx - 1)
        ));

  let isGenericArrowTypeParams = false;
  if (isPrefixAngle && tokens[skipped]?.text === "(") {
    const closeP = brackets.paren[skipped] ?? -1;
    const afterP = closeP >= 0 ? tokens[closeP + 1]?.text : undefined;
    isGenericArrowTypeParams = afterP === "=>" || afterP === ":";
  }

  let pd = 0;
  let kd = 0;
  let ad = 0;
  const fnParenStack: boolean[] = [];
  const importParenStack: boolean[] = [];
  const condExtendsStack: boolean[] = [false];
  const condColonStack: number[] = [0];
  const typeParamAngleStack: boolean[] = [isGenericArrowTypeParams];

  for (let m = openAngleIdx + 1; m < skipped - 1; m++) {
    const mt = tokens[m];
    if (!mt) return -1;
    if (mt.text === "{") {
      const c = brackets.brace[m] ?? -1;
      if (c === -1 || c >= skipped - 1) return -1;
      m = c;
      continue;
    }
    if (mt.text === "(") {
      const closeP = brackets.paren[m] ?? -1;
      if (closeP === -1 || closeP >= skipped - 1) return -1;
      const isFnP = tokens[closeP + 1]?.text === "=>";
      const isImportP =
        tokens[m - 1]?.text === "import" &&
        tokens[m - 2]?.text === "typeof" &&
        tokens[m - 3]?.text !== ".";
      if (!isFnP && !isImportP) {
        const bp = tokens[m - 1];
        const bpUnpref =
          tokens[m - 2]?.text !== "." &&
          tokens[m - 2]?.text !== "?." &&
          tokens[m - 2]?.text !== "#";
        if (
          bp?.text === ")" ||
          bp?.text === "]" ||
          bp?.text === "}" ||
          bp?.text === "!" ||
          bp?.text === "?."
        ) {
          return -1;
        }
        if (bp?.kind === "id" && !(bpUnpref && TYPE_ARG_INTERIOR_MODIFIERS.has(bp.text))) {
          return -1;
        }
      }
      pd++;
      fnParenStack.push(isFnP);
      importParenStack.push(isImportP);
      condExtendsStack.push(false);
      condColonStack.push(0);
      continue;
    }
    if (mt.text === ")") {
      if (pd === 0) return -1;
      pd--;
      fnParenStack.pop();
      importParenStack.pop();
      condExtendsStack.pop();
      condColonStack.pop();
      continue;
    }
    if (mt.text === "[") {
      kd++;
      condExtendsStack.push(false);
      condColonStack.push(0);
      continue;
    }
    if (mt.text === "]") {
      if (kd === 0) return -1;
      kd--;
      condExtendsStack.pop();
      condColonStack.pop();
      continue;
    }
    if (mt.text === "<") {
      const innerClose = skipBalancedAngleBrackets(tokens, m);
      ad++;
      condExtendsStack.push(false);
      condColonStack.push(0);
      typeParamAngleStack.push(innerClose > m && tokens[innerClose]?.text === "(");
      continue;
    }
    if (mt.text === ">") {
      if (ad === 0) return -1;
      ad--;
      condExtendsStack.pop();
      condColonStack.pop();
      typeParamAngleStack.pop();
      continue;
    }

    const inFnParen = fnParenStack[fnParenStack.length - 1] === true;
    const inImportParen = importParenStack[importParenStack.length - 1] === true;
    if (inImportParen) continue;

    const prevTok = tokens[m - 1];
    const nextAdjInAngle =
      tokens[m + 1]?.kind === "punc" && tokens[m + 1]?.pos === mt.pos + 1
        ? tokens[m + 1]?.text
        : undefined;
    if (mt.kind === "punc") {
      if (
        mt.text === "+" ||
        mt.text === "*" ||
        mt.text === "/" ||
        mt.text === "%" ||
        mt.text === "^" ||
        mt.text === "~" ||
        mt.text === "?." ||
        (mt.text === "!" && tokens[m + 1]?.text !== "(" && tokens[m + 1]?.text !== "{") ||
        (mt.text === "&" && nextAdjInAngle === "&") ||
        (mt.text === "|" && nextAdjInAngle === "|") ||
        (mt.text === "?" && nextAdjInAngle === "?") ||
        (mt.text === "=" && nextAdjInAngle === "=") ||
        (mt.text === "<" && nextAdjInAngle === "=")
      ) {
        return -1;
      }
      if (mt.text === "-") {
        const prevT = prevTok?.text;
        const validNegType =
          tokens[m + 1]?.kind === "num" &&
          (prevT === "<" ||
            prevT === "," ||
            prevT === "(" ||
            prevT === "[" ||
            prevT === "|" ||
            prevT === "&" ||
            prevT === "=" ||
            prevT === ":" ||
            prevT === "?" ||
            prevT === "extends" ||
            prevT === "=>");
        if (!validNegType) return -1;
      }
      if (mt.text === "=") {
        const allowTypeParamDefault =
          (pd === 0 && kd === 0 && (ad > 0 || isGenericArrowTypeParams)) || (inFnParen && kd === 0);
        if (!allowTypeParamDefault) return -1;
      }
      if (mt.text === "," && pd > 0 && !inFnParen && kd === 0 && ad === 0) {
        return -1;
      }
      const stackTop = condExtendsStack.length - 1;
      if (mt.text === "?") {
        if (inFnParen || kd > 0) {
          continue;
        }
        if (condExtendsStack[stackTop]) {
          condExtendsStack[stackTop] = false;
          condColonStack[stackTop] = (condColonStack[stackTop] ?? 0) + 1;
        } else {
          const prevT = prevTok?.text;
          const isJsdocNullable =
            prevT === "<" ||
            prevT === "," ||
            prevT === "(" ||
            prevT === "[" ||
            prevT === "|" ||
            prevT === "&" ||
            prevT === "=" ||
            prevT === ":" ||
            prevT === "?" ||
            prevT === "extends" ||
            prevT === "=>";
          if (!isJsdocNullable) return -1;
        }
      } else if (mt.text === ":") {
        if (inFnParen || kd > 0) {
          continue;
        }
        if ((condColonStack[stackTop] ?? 0) > 0) {
          condColonStack[stackTop] = (condColonStack[stackTop] ?? 0) - 1;
        } else {
          return -1;
        }
      }
      continue;
    }

    const isUnprefixedId =
      mt.kind === "id" && prevTok?.text !== "." && prevTok?.text !== "?." && prevTok?.text !== "#";
    if (isUnprefixedId) {
      if (mt.text === "extends") {
        condExtendsStack[condExtendsStack.length - 1] = true;
      }
      const allowConstTypeParam =
        mt.text === "const" &&
        (ad > 0 || isGenericArrowTypeParams) &&
        (prevTok?.text === "<" || prevTok?.text === ",");
      if (
        !allowConstTypeParam &&
        (STMT_BOUNDARY_KEYWORDS.has(mt.text) ||
          mt.text === "case" ||
          mt.text === "default" ||
          mt.text === "else")
      ) {
        return -1;
      }
    }
    if (m > openAngleIdx + 1 && prevTok !== undefined && prevTok.kind !== "punc") {
      const prevIsConstParamMod =
        prevTok.text === "const" &&
        (ad > 0 || isGenericArrowTypeParams) &&
        (tokens[m - 2]?.text === "<" || tokens[m - 2]?.text === ",");
      const prevAllowsNewlineOperand =
        prevTok.text === "typeof" ||
        prevTok.text === "keyof" ||
        prevTok.text === "readonly" ||
        prevTok.text === "unique" ||
        prevTok.text === "infer" ||
        prevTok.text === "extends" ||
        prevTok.text === "is" ||
        (prevTok.text === "abstract" && mt.text === "new");
      const inTypeParamAngle =
        pd === 0 && kd === 0 && typeParamAngleStack[typeParamAngleStack.length - 1] === true;
      const validModifierPair =
        (!mt.lineBreakBefore &&
          (prevIsConstParamMod ||
            TYPE_ARG_INTERIOR_MODIFIERS.has(prevTok.text) ||
            mt.text === "extends" ||
            mt.text === "is")) ||
        (Boolean(mt.lineBreakBefore) &&
          (prevAllowsNewlineOperand || (mt.text === "extends" && inTypeParamAngle)));
      if (!validModifierPair) return -1;
    }
  }

  const next = tokens[skipped];
  if (isPrefixAngle) return next !== undefined ? skipped : -1;
  if (!next) return -1;
  const nt = next.text;
  const nextAdj =
    tokens[skipped + 1]?.kind === "punc" && tokens[skipped + 1]?.pos === next.pos + 1
      ? tokens[skipped + 1]?.text
      : undefined;
  const canFollowTypeArgs =
    nt === "(" ||
    next.isTemplate === true ||
    nt === ";" ||
    nt === ")" ||
    nt === "]" ||
    nt === "}" ||
    nt === ":" ||
    ((nt === "=" || nt === "!") && nextAdj === "=") ||
    (nt === "<" && (nextAdj === "=" || nextAdj === "<")) ||
    (nt === "&" && nextAdj === "&") ||
    (nt === "|" && nextAdj === "|") ||
    (nt === "?" && nextAdj === "?") ||
    (nt === "?" && nextAdj !== ".") ||
    (!next.lineBreakBefore && (nt === "as" || nt === "satisfies")) ||
    nt === "*" ||
    nt === "/" ||
    nt === "%" ||
    nt === "|" ||
    nt === "&" ||
    nt === "^" ||
    nt === "in" ||
    nt === "instanceof";
  return canFollowTypeArgs ? skipped : -1;
}

function enclosingCallableFlags(
  tokens: readonly CodeToken[],
  idx: number,
): { readonly isAsync: boolean; readonly isGenerator: boolean } {
  const brackets = getBracketLookupTable(tokens);
  let sawStmtBoundary = false;
  for (let j = idx - 1; j >= 0; j--) {
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === ";") {
      sawStmtBoundary = true;
      continue;
    }
    if (isStmtBoundaryKeywordAt(tokens, j)) {
      sawStmtBoundary = true;
    }
    if (jt === "=>") {
      if (!sawStmtBoundary && tokens[j + 1]?.text !== "{") {
        const hypAsync = activeHypotheticalArrowAsync.get(j);
        if (hypAsync !== undefined) {
          if (conciseArrowReachesIndex(tokens, j, idx, hypAsync)) {
            return { isAsync: hypAsync, isGenerator: false };
          }
        } else if (isRuntimeArrowAtFatArrow(tokens, j)) {
          const arrowAsync = isArrowAsyncBeforeFatArrow(tokens, j);
          if (conciseArrowReachesIndex(tokens, j, idx, arrowAsync)) {
            return { isAsync: arrowAsync, isGenerator: false };
          }
        }
      }
      continue;
    }
    if (jt === "{") {
      if (tokens[j - 1]?.text === "=>" && isRuntimeArrowAtFatArrow(tokens, j - 1)) {
        return { isAsync: isArrowAsyncBeforeFatArrow(tokens, j - 1), isGenerator: false };
      }
      const openParen = findOpenParenBeforeBodyOrArrow(tokens, j - 1);
      if (openParen >= 0) {
        let cur = openParen - 1;
        if (tokens[cur]?.text === ">") {
          const oa = stepBackPastAngleBrackets(tokens, cur);
          if (oa > 0) cur = oa - 1;
        }
        const kw = tokens[cur]?.text ?? "";
        const kwPrev = tokens[cur - 1]?.text;
        const isProp = kwPrev === "." || kwPrev === "?." || kwPrev === "#";
        if (
          (!isProp && CONTROL_FLOW_HEADER_PAREN_KEYWORDS.has(kw)) ||
          (kw === "await" && kwPrev === "for" && tokens[cur - 2]?.text !== ".")
        ) {
          continue;
        }
        let fCur = cur;
        if (
          tokens[fCur]?.kind === "id" &&
          tokens[fCur]?.text !== "function" &&
          tokens[fCur - 1]?.text !== "." &&
          tokens[fCur - 1]?.text !== "?." &&
          tokens[fCur - 1]?.text !== "#"
        ) {
          fCur--;
        }
        let fnStar = false;
        if (tokens[fCur]?.text === "*") {
          fnStar = true;
          fCur--;
        }
        if (
          tokens[fCur]?.text === "function" &&
          tokens[fCur - 1]?.text !== "." &&
          tokens[fCur - 1]?.text !== "?." &&
          tokens[fCur - 1]?.text !== "#"
        ) {
          fCur--;
          const fnAsync =
            tokens[fCur]?.text === "async" &&
            !tokens[fCur + 1]?.lineBreakBefore &&
            tokens[fCur - 1]?.text !== "." &&
            tokens[fCur - 1]?.text !== "?." &&
            tokens[fCur - 1]?.text !== "#";
          return { isAsync: fnAsync, isGenerator: fnStar };
        }

        let mCur = -2;
        if (tokens[cur]?.text === "]") {
          const ob = brackets.closeBracket[cur] ?? -1;
          if (ob >= 0) mCur = ob - 1;
        } else if (
          (tokens[cur]?.kind === "id" && !CONTROL_FLOW_HEADER_PAREN_KEYWORDS.has(kw)) ||
          tokens[cur]?.kind === "str" ||
          tokens[cur]?.kind === "num"
        ) {
          mCur = cur - 1;
          if (tokens[mCur]?.text === "#") mCur--;
          if (tokens[mCur]?.text === "." || tokens[mCur]?.text === "?.") mCur = -2;
        }
        if (mCur >= -1) {
          let mStar = false;
          let mAsync = false;
          if (tokens[mCur]?.text === "*") {
            mStar = true;
            mCur--;
          }
          if (
            tokens[mCur]?.text === "async" &&
            !tokens[mCur + 1]?.lineBreakBefore &&
            tokens[mCur - 1]?.text !== "." &&
            tokens[mCur - 1]?.text !== "?." &&
            tokens[mCur - 1]?.text !== "#"
          ) {
            mAsync = true;
            mCur--;
          }
          while (mCur >= 0) {
            const decAt = findDecoratorAtSignEndingAt(tokens, mCur);
            if (decAt !== -1) {
              mCur = decAt - 1;
              continue;
            }
            if (
              tokens[mCur]?.kind === "id" &&
              MEMBER_MODIFIER_CHAIN_WORDS.has(tokens[mCur]?.text ?? "") &&
              tokens[mCur - 1]?.text !== "." &&
              tokens[mCur - 1]?.text !== "?." &&
              tokens[mCur - 1]?.text !== "#"
            ) {
              mCur--;
              continue;
            }
            break;
          }
          const containerBrace = findEnclosingOpenBraceAt(tokens, mCur);
          if (containerBrace >= 0) {
            const beforeMember = tokens[mCur]?.text;
            if (isClassBodyBraceAt(tokens, containerBrace)) {
              const validClassMemberStart =
                mCur === containerBrace ||
                beforeMember === ";" ||
                beforeMember === "}" ||
                (Boolean(tokens[mCur + 1]?.lineBreakBefore) &&
                  !OPERAND_PREFIX_TOKENS.has(beforeMember ?? ""));
              if (validClassMemberStart) {
                return { isAsync: mAsync, isGenerator: mStar };
              }
            } else if (
              (mCur === containerBrace || beforeMember === ",") &&
              isBraceExprPrefixAt(tokens, containerBrace - 1, true, false)
            ) {
              return { isAsync: mAsync, isGenerator: mStar };
            }
          }
        }
      }
      if (isClassBodyBraceAt(tokens, j)) {
        return { isAsync: false, isGenerator: false };
      }
    }
  }
  return { isAsync: hasTopLevelModuleSyntax(tokens), isGenerator: false };
}

function isKeywordInTypePositionAt(tokens: readonly CodeToken[], idx: number): boolean {
  if (idx <= 0) return false;
  const brackets = getBracketLookupTable(tokens);
  let prevVisited = idx;
  for (let j = idx - 1; j >= 0; j--) {
    if (
      tokens[prevVisited]?.lineBreakBefore &&
      !canContinueTypeAcrossLineBreak(tokens[j], tokens[prevVisited])
    ) {
      return false;
    }
    const tok = tokens[j];
    const jt = tok?.text ?? "";
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) return false;
      prevVisited = o;
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) return false;
      prevVisited = o;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) return false;
      prevVisited = o;
      j = o;
      continue;
    }
    if (jt === ">") {
      const oa = stepBackPastAngleBrackets(tokens, j);
      if (oa >= 0) {
        prevVisited = oa;
        j = oa;
        continue;
      }
      return false;
    }
    if (jt === "=>") {
      if (tokens[j - 1]?.text === ")" && !isRuntimeArrowAtFatArrow(tokens, j)) {
        const openP = brackets.closeParen[j - 1] ?? -1;
        if (openP === -1) return false;
        prevVisited = openP;
        j = openP;
        continue;
      }
      return false;
    }
    if (jt === "=") {
      return isTypeAliasEqualsAt(tokens, j);
    }
    if (jt === ":") {
      return !isRuntimeColonBeforeArrow(tokens, j);
    }
    const nextAdj =
      tokens[j + 1]?.kind === "punc" && tokens[j + 1]?.pos === (tok?.pos ?? -2) + 1
        ? tokens[j + 1]?.text
        : undefined;
    const prevAdj =
      tokens[j - 1]?.kind === "punc" && (tokens[j - 1]?.pos ?? -2) + 1 === tok?.pos
        ? tokens[j - 1]?.text
        : undefined;
    if (
      jt === ";" ||
      jt === "," ||
      jt === "{" ||
      jt === "(" ||
      jt === "[" ||
      jt === "+" ||
      jt === "*" ||
      jt === "/" ||
      jt === "%" ||
      jt === "^" ||
      jt === "~" ||
      jt === "<" ||
      (jt === "|" && (nextAdj === "|" || prevAdj === "|")) ||
      (jt === "&" && (nextAdj === "&" || prevAdj === "&")) ||
      (jt === "?" && (nextAdj === "?" || prevAdj === "?" || nextAdj === ".")) ||
      (jt === "-" && tokens[j + 1]?.kind !== "num")
    ) {
      return false;
    }
    const prevTxt = tokens[j - 1]?.text;
    const isUnprefixed = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
    if (isUnprefixed) {
      if ((jt === "as" || jt === "satisfies") && canOpenTypeAssertionAt(tokens, j)) {
        return findTypeAssertionEndIndex(tokens, j) >= idx;
      }
      if (
        STMT_BOUNDARY_KEYWORDS.has(jt) ||
        jt === "case" ||
        jt === "default" ||
        jt === "else" ||
        jt === "in" ||
        jt === "instanceof"
      ) {
        return false;
      }
    }
    prevVisited = j;
  }
  return false;
}

function isContextualAwaitOrYieldKeywordAt(tokens: readonly CodeToken[], kwIdx: number): boolean {
  const txt = tokens[kwIdx]?.text;
  if (txt !== "await" && txt !== "yield") return true;
  if (isKeywordInTypePositionAt(tokens, kwIdx)) return false;
  const flags = enclosingCallableFlags(tokens, kwIdx);
  return txt === "await" ? flags.isAsync : flags.isGenerator;
}

function isClosingNonCastGenericAnglesAt(tokens: readonly CodeToken[], closeIdx: number): boolean {
  const openAngle = findBalancedOpenAngle(tokens, closeIdx);
  if (openAngle <= 0) return false;
  const beforeAngle = tokens[openAngle - 1];
  if (!beforeAngle) return false;
  const angleAtLineEnd = Boolean(tokens[closeIdx + 1]?.lineBreakBefore);
  if (beforeAngle.kind === "str" || beforeAngle.kind === "num") return angleAtLineEnd;
  if (beforeAngle.text === "}" && !angleAtLineEnd) return false;
  const beforeAngleWasProp =
    beforeAngle.kind === "id" &&
    (tokens[openAngle - 2]?.text === "." ||
      tokens[openAngle - 2]?.text === "?." ||
      tokens[openAngle - 2]?.text === "#");
  if (
    beforeAngle.kind === "id" &&
    !beforeAngleWasProp &&
    (beforeAngle.text === "yield" || beforeAngle.text === "await")
  ) {
    if (!angleAtLineEnd) return false;
    return !isContextualAwaitOrYieldKeywordAt(tokens, openAngle - 1);
  }
  const isAngleCastPrefix =
    beforeAngle.kind === "punc"
      ? (beforeAngle.text !== ")" &&
          beforeAngle.text !== "]" &&
          beforeAngle.text !== "}" &&
          beforeAngle.text !== "!" &&
          beforeAngle.text !== "?") ||
        (beforeAngle.text === "}" && !canEndBraceExprBeforeTypeAssertion(tokens, openAngle - 1))
      : beforeAngle.kind === "id" &&
        !beforeAngleWasProp &&
        REAL_EXPR_PREFIX_KEYWORDS.has(beforeAngle.text);
  return !isAngleCastPrefix;
}

function isUnaryBangRunAt(tokens: readonly CodeToken[], bangIdx: number): boolean {
  let bangStart = bangIdx;
  while (
    bangStart > 0 &&
    !tokens[bangStart]?.lineBreakBefore &&
    tokens[bangStart - 1]?.text === "!"
  ) {
    bangStart--;
  }
  if (tokens[bangStart]?.lineBreakBefore) return true;
  const beforeBang = tokens[bangStart - 1];
  const beforeBangWasProp =
    beforeBang?.kind === "id" &&
    (tokens[bangStart - 2]?.text === "." ||
      tokens[bangStart - 2]?.text === "?." ||
      tokens[bangStart - 2]?.text === "#");
  return (
    bangStart === 0 ||
    (beforeBang !== undefined &&
      (beforeBang.kind === "punc"
        ? beforeBang.text !== ")" &&
          beforeBang.text !== "]" &&
          beforeBang.text !== "}" &&
          !(beforeBang.text === ">" && isClosingNonCastGenericAnglesAt(tokens, bangStart - 1))
        : beforeBang.kind === "id" &&
          !beforeBangWasProp &&
          REAL_EXPR_PREFIX_KEYWORDS.has(beforeBang.text) &&
          !(
            (beforeBang.text === "yield" || beforeBang.text === "await") &&
            tokens[bangIdx + 1]?.lineBreakBefore &&
            !isContextualAwaitOrYieldKeywordAt(tokens, bangStart - 1)
          )))
  );
}

function isBraceExprPrefixAt(
  tokens: readonly CodeToken[],
  prefixIdx: number,
  allowExportDefault: boolean,
  allowFatArrow: boolean,
  depth = 0,
): boolean {
  if (prefixIdx < 0 || depth > 16) return false;
  const tok = tokens[prefixIdx];
  if (!tok) return false;
  const pt = tok.text;
  if (
    tok.kind === "id" &&
    (tokens[prefixIdx - 1]?.text === "." ||
      tokens[prefixIdx - 1]?.text === "?." ||
      tokens[prefixIdx - 1]?.text === "#" ||
      (Boolean(tokens[prefixIdx + 1]?.lineBreakBefore) &&
        isKeywordInTypePositionAt(tokens, prefixIdx)))
  ) {
    return false;
  }
  if (pt === ">" && isClosingNonCastGenericAnglesAt(tokens, prefixIdx)) return false;
  if (
    (pt === "+" || pt === "-") &&
    tokens[prefixIdx - 1]?.text === pt &&
    (tokens[prefixIdx - 1]?.pos ?? -2) + 1 === tok.pos
  ) {
    return false;
  }
  if (pt === "!" && !isUnaryBangRunAt(tokens, prefixIdx)) return false;
  if (
    tokens[prefixIdx + 1]?.lineBreakBefore &&
    (pt === "<" ||
      pt === "yield" ||
      pt === "return" ||
      pt === "throw" ||
      (pt === "await" && !isContextualAwaitOrYieldKeywordAt(tokens, prefixIdx)))
  ) {
    return false;
  }
  if (allowExportDefault && pt === "default" && tokens[prefixIdx - 1]?.text === "export") {
    return true;
  }
  if (pt === "=>") return allowFatArrow;
  if (pt === ":") {
    const brackets = getBracketLookupTable(tokens);
    let colonDebt = 0;
    for (let j = prefixIdx - 1; j >= 0; j--) {
      const jt = tokens[j]?.text;
      if (jt === "}") {
        const o = brackets.closeBrace[j] ?? -1;
        if (o === -1) return false;
        j = o;
        continue;
      }
      if (jt === ")") {
        const o = brackets.closeParen[j] ?? -1;
        if (o === -1) return false;
        j = o;
        continue;
      }
      if (jt === "]") {
        const o = brackets.closeBracket[j] ?? -1;
        if (o === -1) return false;
        j = o;
        continue;
      }
      if (jt === ";" || jt === "(" || jt === "[") return false;
      if (jt === "{") {
        return j > 0 && isBraceExprPrefixAt(tokens, j - 1, true, false, depth + 1);
      }
      if (jt === ":") {
        colonDebt++;
        continue;
      }
      if (
        jt === "?" &&
        tokens[j + 1]?.text !== "?" &&
        !(tokens[j - 1]?.text === "?" && (tokens[j - 1]?.pos ?? -2) + 1 === tokens[j]?.pos)
      ) {
        if (colonDebt === 0) return j < prefixIdx - 1;
        colonDebt--;
      }
    }
    return false;
  }
  return OPERAND_PREFIX_TOKENS.has(pt);
}

function canEndBraceExprBeforeTypeAssertion(
  tokens: readonly CodeToken[],
  closeBraceIdx: number,
): boolean {
  const brackets = getBracketLookupTable(tokens);
  const openBrace = brackets.closeBrace[closeBraceIdx] ?? -1;
  if (openBrace <= 0) return false;

  // 1. Class / interface / enum / namespace / module header before `{`
  let ad = 0;
  for (let j = openBrace - 1; j >= 0; j--) {
    const jt = tokens[j]?.text;
    if (jt === "}") {
      const o = brackets.closeBrace[j] ?? -1;
      if (o === -1) break;
      if (ad === 0) {
        let afterHeritage = j + 1;
        while (afterHeritage < openBrace) {
          if (tokens[afterHeritage]?.text === "<") {
            const skipped = skipBalancedAngleBrackets(tokens, afterHeritage);
            if (skipped > afterHeritage) {
              afterHeritage = skipped;
              continue;
            }
          }
          if (tokens[afterHeritage]?.text === "!") {
            afterHeritage++;
            continue;
          }
          break;
        }
        if (afterHeritage !== openBrace && tokens[afterHeritage]?.text !== "implements") break;
        let inner = o - 1;
        if (tokens[inner]?.text === ">") {
          const oa = stepBackPastAngleBrackets(tokens, inner);
          if (oa > 0) inner = oa - 1;
        }
        if (tokens[inner]?.kind === "id" && tokens[inner]?.text !== "class") inner--;
        if (tokens[inner]?.text !== "class") break;
        let extIdx = inner - 1;
        while (extIdx >= 0) {
          const decAt = findDecoratorAtSignEndingAt(tokens, extIdx);
          if (decAt === -1) break;
          extIdx = decAt - 1;
        }
        if (tokens[extIdx]?.text !== "extends") break;
        j = extIdx;
        continue;
      }
      j = o;
      continue;
    }
    if (jt === ")") {
      const o = brackets.closeParen[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === "]") {
      const o = brackets.closeBracket[j] ?? -1;
      if (o === -1) break;
      j = o;
      continue;
    }
    if (jt === ">") {
      ad++;
      continue;
    }
    if (jt === "<" && ad > 0) {
      ad--;
      continue;
    }
    if (ad === 0) {
      if (
        jt === ";" ||
        jt === "{" ||
        jt === "(" ||
        jt === "[" ||
        jt === "=" ||
        jt === "=>" ||
        jt === "?" ||
        jt === ":" ||
        jt === "+" ||
        jt === "-" ||
        jt === "*" ||
        jt === "/" ||
        jt === "%" ||
        jt === "~" ||
        jt === "|" ||
        jt === "&" ||
        jt === "^"
      ) {
        break;
      }
      const prevHdr = tokens[j - 1]?.text;
      const isUnprefixedKw = prevHdr !== "." && prevHdr !== "?." && prevHdr !== "#";
      if (isUnprefixedKw && CLASS_HEADER_STOP_KEYWORDS.has(jt ?? "")) {
        break;
      }
      if (
        isUnprefixedKw &&
        (jt === "interface" || jt === "enum" || jt === "namespace" || jt === "module")
      ) {
        return false;
      }
      if (isUnprefixedKw && jt === "class") {
        if (prevHdr === "abstract" && tokens[j - 2]?.text !== ".") return false;
        let prefixIdx = j - 1;
        while (prefixIdx >= 0) {
          const decAt = findDecoratorAtSignEndingAt(tokens, prefixIdx);
          if (decAt === -1) break;
          prefixIdx = decAt - 1;
        }
        return prefixIdx >= 0 && isBraceExprPrefixAt(tokens, prefixIdx, false, true);
      }
    }
  }

  // 2. Callable / method / control-flow header `(params) [: Ret] { ... }`
  const { openParen, colonAfterParen } = findOpenParenAndColonBeforeBodyOrArrow(
    tokens,
    openBrace - 1,
  );
  if (
    openParen >= 0 &&
    (colonAfterParen === -1 || !hasUnmatchedTernaryQuestionBeforeColon(tokens, colonAfterParen))
  ) {
    let cur = openParen - 1;
    if (tokens[cur]?.text === ">") {
      const openAngle = stepBackPastAngleBrackets(tokens, cur);
      if (openAngle > 0) cur = openAngle - 1;
    }
    const beforeParams = tokens[cur];
    if (beforeParams?.kind === "id" && beforeParams.text !== "function") cur--;
    if (tokens[cur]?.text === "*") cur--;
    if (
      tokens[cur]?.text === "function" &&
      tokens[cur - 1]?.text !== "." &&
      tokens[cur - 1]?.text !== "?." &&
      tokens[cur - 1]?.text !== "#"
    ) {
      cur--;
      if (
        tokens[cur]?.text === "async" &&
        !tokens[cur + 1]?.lineBreakBefore &&
        tokens[cur - 1]?.text !== "." &&
        tokens[cur - 1]?.text !== "?." &&
        tokens[cur - 1]?.text !== "#"
      ) {
        cur--;
      }
      return cur >= 0 && isBraceExprPrefixAt(tokens, cur, false, true);
    }
    if (
      colonAfterParen === -1 ||
      beforeParams?.kind === "id" ||
      beforeParams?.kind === "str" ||
      beforeParams?.kind === "num" ||
      beforeParams?.text === "]"
    ) {
      return false;
    }
  }

  // 3. ObjectLiteralExpression
  return isBraceExprPrefixAt(tokens, openBrace - 1, true, false);
}

function canEndExprBeforeTypeAssertionAt(
  tokens: readonly CodeToken[],
  idx: number,
  nextAfterOpTok: CodeToken | undefined,
): boolean {
  const tok = tokens[idx];
  if (!tok) return false;
  if (tok.kind === "str" || tok.kind === "num") return true;
  if (tok.text === "]") return findDecoratorAtSignEndingAt(tokens, idx) === -1;
  if (tok.text === ")") {
    if (findDecoratorAtSignEndingAt(tokens, idx) !== -1) return false;
    const openParen = getBracketLookupTable(tokens).closeParen[idx] ?? -1;
    if (openParen === -1) return false;
    const beforeOpen = tokens[openParen - 1]?.text ?? "";
    const beforeOpen2 = tokens[openParen - 2]?.text;
    const isPropCall = beforeOpen2 === "." || beforeOpen2 === "?." || beforeOpen2 === "#";
    if (!isPropCall && CONTROL_FLOW_HEADER_PAREN_KEYWORDS.has(beforeOpen)) return false;
    if (
      beforeOpen === "await" &&
      beforeOpen2 === "for" &&
      tokens[openParen - 3]?.text !== "." &&
      tokens[openParen - 3]?.text !== "?." &&
      tokens[openParen - 3]?.text !== "#"
    ) {
      return false;
    }
    return true;
  }
  if (tok.text === "}") return canEndBraceExprBeforeTypeAssertion(tokens, idx);
  if (tok.text === ">") {
    if (findDecoratorAtSignEndingAt(tokens, idx) !== -1) return false;
    return closesBalancedAngleBrackets(tokens, idx);
  }
  if (tok.text === "!" && idx > 0) {
    if (tok.lineBreakBefore) return false;
    return canEndExprBeforeTypeAssertionAt(tokens, idx - 1, nextAfterOpTok);
  }
  if (tok.kind === "id") {
    if (findDecoratorAtSignEndingAt(tokens, idx) !== -1) return false;
    const prevTxt = tokens[idx - 1]?.text;
    if (prevTxt === "." || prevTxt === "?." || prevTxt === "#") return true;
    if (NON_TYPE_ASSERT_EXPR_END_KEYWORDS.has(tok.text)) return false;
    if (CONTEXTUAL_MEMBER_MODIFIERS.has(tok.text)) {
      let headIdx = idx;
      while (headIdx > 0) {
        const decAt = findDecoratorAtSignEndingAt(tokens, headIdx - 1);
        if (decAt !== -1) {
          headIdx = decAt;
          continue;
        }
        if (
          tokens[headIdx - 1]?.kind === "id" &&
          MEMBER_MODIFIER_CHAIN_WORDS.has(tokens[headIdx - 1]?.text ?? "") &&
          tokens[headIdx - 2]?.text !== "." &&
          tokens[headIdx - 2]?.text !== "?." &&
          tokens[headIdx - 2]?.text !== "#"
        ) {
          headIdx--;
          continue;
        }
        break;
      }
      const beforeHeadTxt = headIdx > 0 ? (tokens[headIdx - 1]?.text ?? "") : "";
      const atStatementOrMemberHead =
        headIdx === 0 ||
        beforeHeadTxt === "{" ||
        beforeHeadTxt === "}" ||
        beforeHeadTxt === ";" ||
        beforeHeadTxt === "," ||
        beforeHeadTxt === ")" ||
        (Boolean(tokens[headIdx]?.lineBreakBefore) &&
          !isBraceExprPrefixAt(tokens, headIdx - 1, false, true));
      if (atStatementOrMemberHead) {
        if (tok.text === "using" && beforeHeadTxt !== ",") return false;
        const nextTxt = nextAfterOpTok?.text ?? "";
        if (tok.text === "namespace" || tok.text === "module" || tok.text === "global") {
          if (nextTxt === "{" || nextTxt === "." || nextAfterOpTok?.kind === "str") {
            return false;
          }
          return true;
        }
        if (
          headIdx < idx ||
          nextTxt === "(" ||
          nextTxt === "<" ||
          nextAfterOpTok?.lineBreakBefore
        ) {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

/**
 * Returns `true` when `tokens[asIdx]` (`"as"` or `"satisfies"`) opens a genuine TypeScript
 * `AsExpression` or `SatisfiesExpression` rather than a declaration, method, accessor, arrow
 * parameter, or type reference named `as` / `satisfies`.
 */
export function canOpenTypeAssertionAt(tokens: readonly CodeToken[], asIdx: number): boolean {
  const tok = tokens[asIdx];
  if (!tok || (tok.text !== "as" && tok.text !== "satisfies")) return false;
  if (asIdx <= 0 || tok.lineBreakBefore) return false;
  const prevTok = tokens[asIdx - 1];
  if (!prevTok || prevTok.text === "." || prevTok.text === "?." || prevTok.text === "#") {
    return false;
  }
  const nextTok = tokens[asIdx + 1];
  if (!nextTok || INVALID_AFTER_TYPE_ASSERT_OP.has(nextTok.text)) return false;
  if (nextTok.text === "(") {
    const closeParen = getBracketLookupTable(tokens).paren[asIdx + 1] ?? -1;
    if (closeParen === -1 || tokens[closeParen + 1]?.text === "{") return false;
  } else if (nextTok.text === "<") {
    const afterAngles = skipBalancedAngleBrackets(tokens, asIdx + 1);
    if (afterAngles > asIdx + 1 && tokens[afterAngles]?.text === "(") {
      const closeParen = getBracketLookupTable(tokens).paren[afterAngles] ?? -1;
      if (closeParen === -1 || tokens[closeParen + 1]?.text !== "=>") return false;
    }
  }
  return canEndExprBeforeTypeAssertionAt(tokens, asIdx - 1, nextTok);
}

const GENERIC_FN_TYPE_ANGLE_PREFIXES: ReadonlySet<string> = new Set([
  "new",
  "=>",
  ":",
  "?",
  "|",
  "&",
  "extends",
  "(",
  ",",
  "=",
]);

/**
 * Returns `true` when `tokens[closeIdx]` is a `">"` closing a function-type or constructor-type
 * type-parameter list (`<T>(...) => R`), rather than a `TypeReference` argument list (`Array<T>`).
 */
export function closesGenericTypeParameters(
  tokens: readonly CodeToken[],
  closeIdx: number,
): boolean {
  if (tokens[closeIdx]?.kind !== "punc" || tokens[closeIdx]?.text !== ">") {
    return false;
  }
  const brackets = getBracketLookupTable(tokens);
  if (tokens[closeIdx + 1]?.text === "(") {
    const closeParen = brackets.paren[closeIdx + 1] ?? -1;
    if (closeParen === -1 || tokens[closeParen + 1]?.text !== "=>") return false;
  }
  let ad = 0;
  for (let j = closeIdx; j >= 0; j--) {
    if (tokens[j]?.kind !== "punc") continue;
    const t = tokens[j]?.text;
    if (t === "}") {
      const open = brackets.closeBrace[j] ?? -1;
      if (open === -1) return false;
      j = open;
      continue;
    }
    if (t === ")") {
      const open = brackets.closeParen[j] ?? -1;
      if (open === -1) return false;
      j = open;
      continue;
    }
    if (t === "]") {
      const open = brackets.closeBracket[j] ?? -1;
      if (open === -1) return false;
      j = open;
      continue;
    }
    if (t === ";" || t === "{" || t === "(" || t === "[") return false;
    if (t === ">") {
      ad++;
      continue;
    }
    if (t === "<") {
      ad--;
      if (ad === 0) {
        if (skipBalancedAngleBrackets(tokens, j) !== closeIdx + 1) return false;
        const prevTok = tokens[j - 1];
        const prevTxt = prevTok?.text ?? "";
        const beforePrev = tokens[j - 2]?.text;
        if (
          prevTok?.kind === "id" &&
          (beforePrev === "." || beforePrev === "?." || beforePrev === "#")
        ) {
          return false;
        }
        if (prevTxt === "as" || prevTxt === "satisfies") {
          if (
            tokens[j - 2]?.kind === "id" &&
            TYPE_ONLY_PREFIX_KEYWORDS.has(beforePrev ?? "") &&
            tokens[j - 3]?.text !== "." &&
            tokens[j - 3]?.text !== "?." &&
            tokens[j - 3]?.text !== "#"
          ) {
            return false;
          }
          return canOpenTypeAssertionAt(tokens, j - 1);
        }
        return GENERIC_FN_TYPE_ANGLE_PREFIXES.has(prevTxt);
      }
    }
  }
  return false;
}

export function collectTypeTokenIndices(
  tokens: readonly CodeToken[],
  code: string,
  paramSpans: ReadonlyArray<[number, number]>,
): Set<number> {
  const typeIndices = new Set<number>();
  const n = tokens.length;

  const hasNewlineBetween = (a: CodeToken | undefined, b: CodeToken | undefined): boolean => {
    if (!a || !b) return false;
    const slice = code.slice(a.endPos, b.pos);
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

  const NON_GENERIC_TYPE_KEYWORDS = new Set([
    "any",
    "unknown",
    "never",
    "void",
    "undefined",
    "null",
    "boolean",
    "number",
    "string",
    "bigint",
    "symbol",
    "object",
    "true",
    "false",
  ]);

  const canStartContinuedTypeLineAt = (nextIdx: number): boolean => {
    const nt = tokens[nextIdx]?.text;
    if (!nt || nt === "+" || nt === "!" || nt === "~") return false;
    if (nt === "static" && tokens[nextIdx + 1]?.text === "{") return false;
    if (
      tokens[nextIdx]?.kind === "id" &&
      nt !== "import" &&
      nt !== "new" &&
      nt !== "keyof" &&
      nt !== "readonly" &&
      nt !== "unique" &&
      tokens[nextIdx + 1]?.text === "("
    ) {
      return false;
    }
    return true;
  };

  const doesPrevContinueTypeLine = (prevIdx: number, startIdx: number): boolean => {
    if (!canStartContinuedTypeLineAt(prevIdx + 1)) return false;
    const txt = tokens[prevIdx]?.text;
    const pre = tokens[prevIdx - 1]?.text;
    if (tokens[prevIdx]?.kind === "id" && (pre === "." || pre === "?." || pre === "#")) {
      return false;
    }
    if (txt === "|" || txt === "&") return true;
    if (txt === "?") return isConditionalTypeQuestionAt(tokens, prevIdx);
    if (txt === ":") return findUnmatchedTernaryQuestionBeforeColon(tokens, prevIdx) >= startIdx;
    if (txt === "extends") return prevIdx > startIdx;
    if (txt === "<") return skipBalancedAngleBrackets(tokens, prevIdx) > prevIdx;
    return false;
  };

  const doesNextContinueTypeLine = (nextIdx: number, startIdx: number): boolean => {
    const txt = tokens[nextIdx]?.text;
    if (txt === "|" || txt === "&") return canStartContinuedTypeLineAt(nextIdx + 1);
    if (txt === "?") return isConditionalTypeQuestionAt(tokens, nextIdx);
    if (txt === ":") return findUnmatchedTernaryQuestionBeforeColon(tokens, nextIdx) >= startIdx;
    return false;
  };

  const isMultiDeclaratorCommaAt = (commaIdx: number): boolean => {
    const brackets = getBracketLookupTable(tokens);
    for (let p = commaIdx - 1; p >= 0; p--) {
      if (
        p < commaIdx - 1 &&
        hasNewlineBetween(tokens[p], tokens[p + 1]) &&
        !doesDeclaratorContinueAcrossNewline(tokens, p)
      ) {
        return false;
      }
      const pt = tokens[p]?.text;
      if (pt === "}") {
        const o = brackets.closeBrace[p] ?? -1;
        if (o === -1) return false;
        p = o;
        continue;
      }
      if (pt === ")") {
        const o = brackets.closeParen[p] ?? -1;
        if (o === -1) return false;
        p = o;
        continue;
      }
      if (pt === "]") {
        const o = brackets.closeBracket[p] ?? -1;
        if (o === -1) return false;
        p = o;
        continue;
      }
      if (pt === ">") {
        const oa = stepBackPastAngleBrackets(tokens, p);
        if (oa > 0) {
          p = oa;
          continue;
        }
      }
      if (pt === ";" || pt === "{" || pt === "(" || pt === "[") return false;
      if (pt === ":" || pt === "?") continue;
      const prevTxt = tokens[p - 1]?.text;
      const isUnprefixed = prevTxt !== "." && prevTxt !== "?." && prevTxt !== "#";
      if (isUnprefixed && (pt === "case" || pt === "default")) return false;
      if (isUsingDeclarationAt(tokens, p)) {
        return true;
      }
      if (isUnprefixed && (pt === "const" || pt === "let" || pt === "var")) {
        if (isStmtBoundaryKeywordAt(tokens, p)) return true;
        continue;
      }
      if (isUnprefixed && isStmtBoundaryKeywordAt(tokens, p)) {
        return false;
      }
    }
    return false;
  };

  const isExprContinuationTokenAt = (prevIdx: number): boolean => {
    const txt = tokens[prevIdx]?.text;
    if (txt === "!") return isUnaryBangRunAt(tokens, prevIdx);
    if (txt === ">") return !isClosingNonCastGenericAnglesAt(tokens, prevIdx);
    if (txt === "+" || txt === "-") return !isPostfixIncDecAt(tokens, prevIdx);
    return (
      txt === "*" ||
      txt === "/" ||
      txt === "%" ||
      txt === "|" ||
      txt === "&" ||
      txt === "^" ||
      txt === "~" ||
      txt === "<" ||
      txt === "?" ||
      txt === ":" ||
      txt === "=" ||
      txt === "." ||
      txt === "?." ||
      txt === "..." ||
      txt === "," ||
      txt === "=>" ||
      txt === "typeof" ||
      txt === "void" ||
      txt === "delete" ||
      txt === "new" ||
      txt === "in" ||
      txt === "instanceof" ||
      txt === "as" ||
      txt === "satisfies"
    );
  };

  const isClassLineStartContinuationToken = (idx: number, afterTypeAssertion = false): boolean => {
    const tok = tokens[idx];
    const txt = tok?.text;
    if (txt === "=" || txt === "!") {
      return tokens[idx + 1]?.text === "=" && tokens[idx + 1]?.pos === (tok?.pos ?? -2) + 1;
    }
    if (txt === "+" || txt === "-") {
      return !(tokens[idx + 1]?.text === txt && tokens[idx + 1]?.pos === (tok?.pos ?? -2) + 1);
    }
    if (!afterTypeAssertion) {
      if (txt === "(" || txt === "[") return true;
      if (tok?.isTemplate === true) return true;
    }
    return (
      txt === "." ||
      txt === "?." ||
      txt === "+" ||
      txt === "-" ||
      txt === "*" ||
      txt === "/" ||
      txt === "%" ||
      txt === "|" ||
      txt === "&" ||
      txt === "^" ||
      txt === "?" ||
      txt === ":" ||
      txt === "<" ||
      txt === ">" ||
      txt === "in" ||
      txt === "instanceof"
    );
  };

  const TYPE_ASSERT_PREV_CONTINUATIONS = new Set([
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
  const isPrevTypePredicateIs = (prevIdx: number): boolean =>
    tokens[prevIdx]?.text === "is" &&
    (tokens[prevIdx - 2]?.text === "=>" ||
      (tokens[prevIdx - 3]?.text === "=>" && tokens[prevIdx - 2]?.text === "asserts"));
  const doesPrevContinueTypeAssert = (prevIdx: number, nextIdx: number): boolean => {
    const prevTxt = tokens[prevIdx]?.text ?? "";
    const nextTxt = tokens[nextIdx]?.text ?? "";
    const beforePrevTxt = tokens[prevIdx - 1]?.text ?? "";
    const afterTypeofKeyword =
      beforePrevTxt === "typeof" &&
      tokens[prevIdx - 2]?.text !== "." &&
      tokens[prevIdx - 2]?.text !== "?." &&
      tokens[prevIdx - 2]?.text !== "#";
    if (afterTypeofKeyword && tokens[prevIdx]?.kind === "id" && prevTxt !== "import") return false;
    if (prevTxt === "as" || prevTxt === "satisfies") return canOpenTypeAssertionAt(tokens, prevIdx);
    if (prevTxt === "abstract") return nextTxt === "new";
    if (prevTxt === "import") return nextTxt === "(";
    if (prevTxt === ")" && nextTxt === "=>") return true;
    if (prevTxt === ">" && nextTxt === "(" && closesGenericTypeParameters(tokens, prevIdx)) {
      return true;
    }
    if (prevTxt === "-" && tokens[nextIdx]?.kind === "num") return true;
    if (
      nextTxt === "is" &&
      (prevTxt === "this" || tokens[prevIdx]?.kind === "id") &&
      beforePrevTxt === "asserts" &&
      tokens[prevIdx - 2]?.text === "=>"
    ) {
      return true;
    }
    return TYPE_ASSERT_PREV_CONTINUATIONS.has(prevTxt) || isPrevTypePredicateIs(prevIdx);
  };

  const canOpenTypeAnglesAt = (angleIdx: number, rangeStartIdx: number): boolean => {
    if (skipBalancedAngleBrackets(tokens, angleIdx) <= angleIdx) return false;
    if (angleIdx === rangeStartIdx) return true;
    const prevTok = tokens[angleIdx - 1];
    const prevTxt = prevTok?.text ?? "";
    if (
      prevTxt === "|" ||
      prevTxt === "&" ||
      prevTxt === "=>" ||
      prevTxt === ":" ||
      prevTxt === "=" ||
      prevTxt === "new"
    ) {
      return true;
    }
    return prevTok?.kind === "id" && !NON_GENERIC_TYPE_KEYWORDS.has(prevTxt);
  };

  const nonExprClassIndices = new Set<number>();

  for (let i = 0; i < n; i++) {
    const t = tokens[i]?.text;
    const prev = tokens[i - 1]?.text;

    if (
      t === "type" &&
      prev !== "." &&
      prev !== "?." &&
      prev !== "#" &&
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
              !(kt === "import" && tokens[k + 1]?.text === "(") &&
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
              !doesPrevContinueTypeLine(k - 1, eqIdx + 1) &&
              !doesNextContinueTypeLine(k, eqIdx + 1)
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
          else if (kt === "<" && skipBalancedAngleBrackets(tokens, k) > k) ad++;
          else if (kt === ">" && ad > 0) ad--;
          typeIndices.add(k);
        }
      }
      continue;
    }

    if (
      t === "interface" &&
      prev !== "." &&
      prev !== "?." &&
      prev !== "#" &&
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

    if (
      t === "class" &&
      !nonExprClassIndices.has(i) &&
      prev !== "." &&
      prev !== "?." &&
      prev !== "#"
    ) {
      const findTsClassOpenBrace = (classIdx: number): number => {
        let cur = classIdx + 1;
        if (
          tokens[cur]?.kind === "id" &&
          tokens[cur]?.text !== "extends" &&
          tokens[cur]?.text !== "implements" &&
          tokens[cur]?.text !== "static"
        ) {
          cur++;
        }
        const genStart = cur;
        let genEnd = cur;
        if (tokens[cur]?.text === "<") {
          const afterGen = skipBalancedAngleBrackets(tokens, cur);
          if (afterGen > cur) {
            genEnd = afterGen;
            cur = afterGen;
          }
        }
        const hdrTok = tokens[cur]?.text ?? "";
        if (hdrTok !== "{" && hdrTok !== "extends" && hdrTok !== "implements") {
          return -1;
        }
        if (
          (hdrTok === "extends" &&
            tokens[cur + 1]?.text === "(" &&
            tokens[cur + 2]?.text === ")") ||
          (hdrTok === "implements" && tokens[cur + 1]?.text === "(")
        ) {
          return -1;
        }
        for (let g = genStart; g < genEnd; g++) typeIndices.add(g);
        if (hdrTok === "{") return cur;

        let scanExt = cur + 1;
        while (
          scanExt < n &&
          tokens[scanExt]?.text !== ";" &&
          tokens[scanExt]?.text !== "}" &&
          tokens[scanExt]?.text !== "="
        ) {
          const st = tokens[scanExt]?.text ?? "";
          if (
            st === "class" &&
            tokens[scanExt - 1]?.text !== "." &&
            tokens[scanExt - 1]?.text !== "?." &&
            tokens[scanExt - 1]?.text !== "#"
          ) {
            const innerOpen = findTsClassOpenBrace(scanExt);
            if (innerOpen === -1) return -1;
            const innerClose = findMatchingIndex(tokens, innerOpen, "{", "}");
            if (innerClose === -1) return -1;
            scanExt = innerClose + 1;
            continue;
          }
          if (
            st === "function" &&
            tokens[scanExt - 1]?.text !== "." &&
            tokens[scanExt - 1]?.text !== "?." &&
            tokens[scanExt - 1]?.text !== "#"
          ) {
            let fCur = scanExt + 1;
            if (tokens[fCur]?.text === "*") fCur++;
            if (tokens[fCur]?.kind === "id") fCur++;
            if (tokens[fCur]?.text === "<") {
              const afterFnGen = skipBalancedAngleBrackets(tokens, fCur);
              if (afterFnGen > fCur) fCur = afterFnGen;
            }
            if (tokens[fCur]?.text !== "(") return -1;
            const closeFP = findMatchingIndex(tokens, fCur, "(", ")");
            if (closeFP === -1) return -1;
            let fBody = closeFP + 1;
            if (tokens[fBody]?.text === ":") {
              let fbd = 0;
              let fpd = 0;
              let fkd = 0;
              let fad = 0;
              fBody++;
              while (fBody < n) {
                const ft = tokens[fBody]?.text ?? "";
                if (fbd === 0 && fpd === 0 && fkd === 0 && fad === 0 && ft === "{") {
                  const prevFt = tokens[fBody - 1]?.text ?? "";
                  if (prevFt !== ":" && prevFt !== "|" && prevFt !== "&") break;
                }
                if (ft === "{") fbd++;
                else if (ft === "}") {
                  if (fbd === 0) return -1;
                  fbd--;
                } else if (ft === "(") fpd++;
                else if (ft === ")") {
                  if (fpd === 0) return -1;
                  fpd--;
                } else if (ft === "[") fkd++;
                else if (ft === "]") {
                  if (fkd === 0) return -1;
                  fkd--;
                } else if (ft === "<" && skipBalancedAngleBrackets(tokens, fBody) > fBody) fad++;
                else if (ft === ">" && fad > 0) fad--;
                fBody++;
              }
            }
            if (tokens[fBody]?.text !== "{") return -1;
            const fnClose = findMatchingIndex(tokens, fBody, "{", "}");
            if (fnClose === -1) return -1;
            scanExt = fnClose + 1;
            continue;
          }
          if (st === "(") {
            const closeP = findMatchingIndex(tokens, scanExt, "(", ")");
            if (closeP === -1) return -1;
            scanExt = closeP + 1;
            continue;
          }
          if (st === "[") {
            const closeK = findMatchingIndex(tokens, scanExt, "[", "]");
            if (closeK === -1) return -1;
            scanExt = closeK + 1;
            continue;
          }
          if (st === "<") {
            const afterGen = skipBalancedAngleBrackets(tokens, scanExt);
            if (afterGen > scanExt) {
              for (let g = scanExt; g < afterGen; g++) typeIndices.add(g);
              scanExt = afterGen;
              continue;
            }
          }
          if (st === "{") {
            const beforeSt = tokens[scanExt - 1]?.text ?? "";
            if (beforeSt === "extends") {
              const objClose = findMatchingIndex(tokens, scanExt, "{", "}");
              if (objClose === -1) return -1;
              scanExt = objClose + 1;
              continue;
            }
            return beforeSt !== "implements" &&
              beforeSt !== ":" &&
              beforeSt !== "|" &&
              beforeSt !== "&"
              ? scanExt
              : -1;
          }
          scanExt++;
        }
        return -1;
      };
      const openClass = findTsClassOpenBrace(i);
      if (openClass >= 0 && openClass < n && tokens[openClass]?.text === "{") {
        const closeClass = findMatchingIndex(tokens, openClass, "{", "}");
        if (closeClass !== -1) {
          let cbd = 0;
          let cpd = 0;
          let ckd = 0;
          let inFieldInit = false;
          let inFieldTypeAssertion = false;
          let assertionHasUnmatchedExtends = false;
          let assertionCondColonDebt = 0;
          let assertionAngleDepth = 0;
          let inDecorator = false;
          let ternaryDepth = 0;
          for (let m = openClass + 1; m < closeClass; m++) {
            const mt = tokens[m]?.text ?? "";
            if (cbd === 0 && cpd === 0 && ckd === 0 && inFieldInit) {
              if (mt === ";") {
                inFieldInit = false;
                inFieldTypeAssertion = false;
                assertionHasUnmatchedExtends = false;
                assertionCondColonDebt = 0;
                assertionAngleDepth = 0;
                inDecorator = false;
                ternaryDepth = 0;
                continue;
              }
              if (
                !inDecorator &&
                ternaryDepth === 0 &&
                assertionCondColonDebt === 0 &&
                assertionAngleDepth === 0 &&
                hasNewlineBetween(tokens[m - 1], tokens[m])
              ) {
                const prevMt = tokens[m - 1]?.text ?? "";
                const prevWasProp =
                  tokens[m - 1]?.kind === "id" &&
                  (tokens[m - 2]?.text === "." ||
                    tokens[m - 2]?.text === "?." ||
                    tokens[m - 2]?.text === "#");
                const prevWasTypeAssertOp = canOpenTypeAssertionAt(tokens, m - 1);
                const prevForcesCont =
                  !prevWasProp &&
                  (prevMt === "as" || prevMt === "satisfies"
                    ? prevWasTypeAssertOp
                    : isExprContinuationTokenAt(m - 1));
                if (inFieldTypeAssertion) {
                  const prevContTypeAssert =
                    prevWasTypeAssertOp || (!prevWasProp && doesPrevContinueTypeAssert(m - 1, m));
                  if (!prevContTypeAssert && !isClassLineStartContinuationToken(m, true)) {
                    inFieldInit = false;
                    inFieldTypeAssertion = false;
                    assertionHasUnmatchedExtends = false;
                    assertionAngleDepth = 0;
                  }
                } else if (!prevForcesCont && !isClassLineStartContinuationToken(m, false)) {
                  inFieldInit = false;
                }
              }
              if (inFieldInit) {
                if (mt === "@") {
                  inDecorator = true;
                } else if (inDecorator && (mt === "class" || mt === "{")) {
                  inDecorator = false;
                }
                const prevMtTok = tokens[m - 1];
                const nextMt = tokens[m + 1]?.text ?? "";
                const isNullishPart =
                  mt === "?" &&
                  (nextMt === "?" ||
                    (prevMtTok?.text === "?" && prevMtTok.pos + 1 === (tokens[m]?.pos ?? 0)));
                if (canOpenTypeAssertionAt(tokens, m)) {
                  inFieldTypeAssertion = true;
                  assertionHasUnmatchedExtends = false;
                  assertionCondColonDebt = 0;
                  assertionAngleDepth = 0;
                } else if (inFieldTypeAssertion) {
                  if (mt === "<" && skipBalancedAngleBrackets(tokens, m) > m) {
                    assertionAngleDepth++;
                  } else if (mt === ">" && assertionAngleDepth > 0) {
                    assertionAngleDepth--;
                  } else if (assertionAngleDepth === 0) {
                    if (mt === "extends") {
                      assertionHasUnmatchedExtends = true;
                    } else if (mt === "?" && !isNullishPart && nextMt !== ".") {
                      if (assertionHasUnmatchedExtends) {
                        assertionHasUnmatchedExtends = false;
                        assertionCondColonDebt++;
                      } else if (assertionCondColonDebt === 0) {
                        inFieldTypeAssertion = false;
                        ternaryDepth++;
                        continue;
                      }
                    } else if (mt === ":" && assertionCondColonDebt > 0) {
                      assertionCondColonDebt--;
                    } else if (assertionCondColonDebt === 0) {
                      const prevTypeMt = tokens[m - 1]?.text ?? "";
                      const isUnaryNegInAssert =
                        mt === "-" &&
                        tokens[m + 1]?.kind === "num" &&
                        (prevTypeMt === "as" ||
                          prevTypeMt === "satisfies" ||
                          prevTypeMt === "|" ||
                          prevTypeMt === "&" ||
                          prevTypeMt === "extends" ||
                          prevTypeMt === "=" ||
                          prevTypeMt === "?" ||
                          prevTypeMt === ":" ||
                          prevTypeMt === "=>");
                      if (
                        (mt === "&" && nextMt === "&") ||
                        (mt === "|" && nextMt === "|") ||
                        isNullishPart ||
                        mt === "+" ||
                        (mt === "-" && !isUnaryNegInAssert) ||
                        mt === "*" ||
                        mt === "/" ||
                        mt === "%" ||
                        mt === "^" ||
                        mt === "," ||
                        mt === "<" ||
                        mt === ">" ||
                        mt === "=" ||
                        mt === "?." ||
                        mt === "in" ||
                        mt === "instanceof" ||
                        (mt === ":" && ternaryDepth > 0)
                      ) {
                        inFieldTypeAssertion = false;
                        assertionHasUnmatchedExtends = false;
                      }
                    }
                  }
                }
                if (!inFieldTypeAssertion) {
                  if (mt === "?" && !isNullishPart && nextMt !== ".") {
                    ternaryDepth++;
                    continue;
                  }
                  if (mt === ":" && ternaryDepth > 0) {
                    ternaryDepth--;
                    continue;
                  }
                }
              }
            }
            if (mt === "{") cbd++;
            else if (mt === "}") cbd = Math.max(0, cbd - 1);
            else if (mt === "(") cpd++;
            else if (mt === ")") cpd = Math.max(0, cpd - 1);
            else if (mt === "[") ckd++;
            else if (mt === "]") ckd = Math.max(0, ckd - 1);
            else if (cbd === 0 && cpd === 0 && ckd === 0) {
              if (!inFieldInit && mt === "class") {
                nonExprClassIndices.add(m);
              }
              if (mt === ";") {
                inFieldInit = false;
                inFieldTypeAssertion = false;
                assertionHasUnmatchedExtends = false;
                assertionCondColonDebt = 0;
                assertionAngleDepth = 0;
                inDecorator = false;
                ternaryDepth = 0;
              } else if (
                !inFieldInit &&
                !typeIndices.has(m) &&
                mt === "=" &&
                tokens[m + 1]?.text !== "="
              ) {
                inFieldInit = true;
                inFieldTypeAssertion = false;
                assertionHasUnmatchedExtends = false;
                assertionCondColonDebt = 0;
                assertionAngleDepth = 0;
                inDecorator = false;
                ternaryDepth = 0;
              } else if (!inFieldInit && mt === ":") {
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
                        !doesPrevContinueTypeLine(fk - 1, m + 1) &&
                        !doesNextContinueTypeLine(fk, m + 1)
                      ) {
                        break;
                      }
                      if (fkt === "<" && !canOpenTypeAnglesAt(fk, m + 1)) break;
                    }
                    if (fkt === "{") fbd++;
                    else if (fkt === "}") fbd = Math.max(0, fbd - 1);
                    else if (fkt === "(") fpd++;
                    else if (fkt === ")") fpd = Math.max(0, fpd - 1);
                    else if (fkt === "[") fkd++;
                    else if (fkt === "]") fkd = Math.max(0, fkd - 1);
                    else if (fkt === "<" && skipBalancedAngleBrackets(tokens, fk) > fk) fad++;
                    else if (fkt === ">" && fad > 0) fad--;
                    typeIndices.add(fk);
                  }
                }
              }
            }
          }
        }
      }
    }

    if (
      ((t === "const" || t === "let" || t === "var") &&
        prev !== "." &&
        prev !== "?." &&
        prev !== "#" &&
        isStmtBoundaryKeywordAt(tokens, i)) ||
      isUsingDeclarationAt(tokens, i) ||
      (t === "," && isMultiDeclaratorCommaAt(i))
    ) {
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
      if (colonIdx !== -1 && (t !== "," || !isRuntimeColonBeforeArrow(tokens, colonIdx))) {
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
              !(kt === "import" && tokens[k + 1]?.text === "(") &&
              !TYPE_MODIFIER_KEYWORDS.has(kt) &&
              tokens[k - 1]?.text !== "."
            ) {
              break;
            }
            if (
              k > colonIdx + 1 &&
              hasNewlineBetween(tokens[k - 1], tokens[k]) &&
              !doesPrevContinueTypeLine(k - 1, colonIdx + 1) &&
              !doesNextContinueTypeLine(k, colonIdx + 1)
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
          } else if (kt === "<" && skipBalancedAngleBrackets(tokens, k) > k) ad++;
          else if (kt === ">" && ad > 0) ad--;
          typeIndices.add(k);
        }
      }
    }

    if (canOpenTypeAssertionAt(tokens, i) && tokens[i + 1]?.text !== "const") {
      const endTypeIdx = findTypeAssertionEndIndex(tokens, i);
      for (let k = i + 1; k <= endTypeIdx; k++) {
        typeIndices.add(k);
      }
    }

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

  for (const [openP, closeP] of paramSpans) {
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
            const validRetColon =
              prevRet === ":" &&
              findUnmatchedTernaryQuestionBeforeColon(tokens, k - 1) >= closeP + 2;
            if (prevRet !== "|" && prevRet !== "&" && !validRetColon) break;
          }
          if (
            tokens[k]?.kind === "id" &&
            TOP_LEVEL_BOUNDARY_KEYWORDS.has(kt) &&
            !(kt === "import" && tokens[k + 1]?.text === "(") &&
            !TYPE_MODIFIER_KEYWORDS.has(kt) &&
            tokens[k - 1]?.text !== "."
          ) {
            break;
          }
          if (
            k > closeP + 2 &&
            hasNewlineBetween(tokens[k - 1], tokens[k]) &&
            !doesPrevContinueTypeLine(k - 1, closeP + 2) &&
            !doesNextContinueTypeLine(k, closeP + 2) &&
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
