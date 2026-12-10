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
  readonly error?: string | undefined;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "break",
  "continue",
  "jump-label",
  "debugger",
  "case",
  "case-colon",
  "label-colon",
  "default",
  "export-default",
  "module-spec",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "for-await",
  "for-of",
  "else",
  "do",
  "extends",
  "prefix-incdec",
]);

const RESERVED_NON_LABEL_WORDS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
]);

const PAREN_REGEX_KEYWORDS = new Set(["if", "while", "for", "for-await", "with"]);

const UNICODE_ID_START_RE = /^[\p{ID_Start}$_]$/u;
const UNICODE_ID_PART_RE = /^[\p{ID_Continue}$\u200c\u200d]$/u;
const UNICODE_WS_RE = /^\s$/u;

export function readCodePoint(source: string, index: number): string {
  const cp = source.codePointAt(index);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

export function isIdentStart(ch: string): boolean {
  if (ch.length === 0) return false;
  const c = ch.charCodeAt(0);
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36) {
    return true;
  }
  return c > 127 && UNICODE_ID_START_RE.test(ch);
}

export function isIdentPart(ch: string): boolean {
  if (ch.length === 0) return false;
  const c = ch.charCodeAt(0);
  if (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36
  ) {
    return true;
  }
  return c > 127 && UNICODE_ID_PART_RE.test(ch);
}

function isEcmaLineTerminator(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function isEcmaWhitespace(ch: string): boolean {
  if (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\v" ||
    ch === "\f" ||
    ch === "\u00a0" ||
    ch === "\ufeff" ||
    ch === "\u2028" ||
    ch === "\u2029"
  ) {
    return true;
  }
  return ch.charCodeAt(0) > 127 && UNICODE_WS_RE.test(ch);
}

function canStartRegex(prevToken: string): boolean {
  if (
    prevToken === "" ||
    prevToken === "()regex" ||
    prevToken === "{}regex" ||
    prevToken === "type-cast" ||
    prevToken === "..."
  ) {
    return true;
  }
  if (REGEX_PRECEDING_KEYWORDS.has(prevToken)) return true;
  if (
    prevToken === "++" ||
    prevToken === "--" ||
    prevToken === ".prop" ||
    prevToken === "nonnull" ||
    prevToken === "type-arg-close" ||
    prevToken === "type-void"
  ) {
    return false;
  }
  const lastChar = prevToken[prevToken.length - 1] ?? "";
  return "([{:;,=?!~&|^+-*%<>/".includes(lastChar);
}

export interface LexOptions {
  readonly jsx?: boolean | undefined;
  readonly htmlComments?: boolean | undefined;
  readonly ts?: boolean | undefined;
  readonly cjs?: boolean | undefined;
}

const EXPRESSION_BRACE_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "export-default",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "for-await",
  "for-of",
  "as",
  "satisfies",
  "type-cast",
  "prefix-incdec",
]);

const TYPE_ALIAS_CONTINUATION_TOKENS = new Set([
  "=",
  "|",
  "&",
  "?",
  ":",
  ".",
  "extends",
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "unique",
  "is",
  "asserts",
  "new",
  "=>",
  "in",
  "out",
  "<",
  ",",
]);

function peekSameLineIdentAfterKeyword(source: string, afterIdx: number): boolean {
  let k = afterIdx;
  const len = source.length;
  while (k < len) {
    const c = source[k] ?? "";
    if (c === " " || c === "\t" || c === "\v" || c === "\f" || c === "\u00a0") {
      k++;
      continue;
    }
    if (c === "/" && source[k + 1] === "*") {
      const end = source.indexOf("*/", k + 2);
      if (end === -1) return false;
      for (let m = k + 2; m < end; m++) {
        if (isEcmaLineTerminator(source[m] ?? "")) return false;
      }
      k = end + 2;
      continue;
    }
    break;
  }
  if (k >= len) return false;
  return isIdentStart(readCodePoint(source, k));
}

function isObjectLiteralOpener(prevToken: string): boolean {
  if (
    prevToken === "" ||
    prevToken === ";" ||
    prevToken === "module-spec" ||
    prevToken === "()regex" ||
    prevToken === "{}regex" ||
    prevToken === ")" ||
    prevToken === "{" ||
    prevToken === "}" ||
    prevToken === "=>" ||
    prevToken === "++" ||
    prevToken === "--" ||
    prevToken === "nonnull" ||
    prevToken === "type-arg-close" ||
    prevToken === "type-void" ||
    prevToken === "else" ||
    prevToken === "do" ||
    prevToken === "try" ||
    prevToken === "finally"
  ) {
    return false;
  }
  if (prevToken === "..." || EXPRESSION_BRACE_KEYWORDS.has(prevToken)) {
    return true;
  }
  const lastChar = prevToken[prevToken.length - 1] ?? "";
  return "([,:;=?!~&|^+-*%/<>".includes(lastChar);
}

function decodeStringEscape(
  source: string,
  backslashIdx: number,
): { readonly text: string; readonly nextIdx: number } | null {
  const esc = source[backslashIdx + 1];
  if (esc === undefined) return null;

  switch (esc) {
    case "n":
      return { text: "\n", nextIdx: backslashIdx + 2 };
    case "r":
      return { text: "\r", nextIdx: backslashIdx + 2 };
    case "t":
      return { text: "\t", nextIdx: backslashIdx + 2 };
    case "b":
      return { text: "\b", nextIdx: backslashIdx + 2 };
    case "f":
      return { text: "\f", nextIdx: backslashIdx + 2 };
    case "v":
      return { text: "\v", nextIdx: backslashIdx + 2 };
    case "0":
    case "1":
    case "2":
    case "3":
    case "4":
    case "5":
    case "6":
    case "7": {
      const maxOctLen = esc <= "3" ? 3 : 2;
      let oct = esc;
      let nextPos = backslashIdx + 2;
      while (oct.length < maxOctLen && nextPos < source.length) {
        const d = source[nextPos] ?? "";
        if (d < "0" || d > "7") break;
        oct += d;
        nextPos++;
      }
      return { text: String.fromCharCode(Number.parseInt(oct, 8)), nextIdx: nextPos };
    }
    case "x": {
      const hex = source.slice(backslashIdx + 2, backslashIdx + 4);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      return { text: String.fromCharCode(Number.parseInt(hex, 16)), nextIdx: backslashIdx + 4 };
    }
    case "u": {
      if (source[backslashIdx + 2] === "{") {
        const closeBrace = source.indexOf("}", backslashIdx + 3);
        if (closeBrace === -1) return null;
        const hex = source.slice(backslashIdx + 3, closeBrace);
        if (!/^[0-9A-Fa-f]{1,6}$/.test(hex)) return null;
        const cp = Number.parseInt(hex, 16);
        if (cp > 0x10ffff) return null;
        return { text: String.fromCodePoint(cp), nextIdx: closeBrace + 1 };
      }
      const hex = source.slice(backslashIdx + 2, backslashIdx + 6);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
      return { text: String.fromCharCode(Number.parseInt(hex, 16)), nextIdx: backslashIdx + 6 };
    }
    default:
      if (esc === "\n" || esc === "\u2028" || esc === "\u2029") {
        return { text: "", nextIdx: backslashIdx + 2 };
      }
      if (esc === "\r") {
        const step = source[backslashIdx + 2] === "\n" ? 3 : 2;
        return { text: "", nextIdx: backslashIdx + step };
      }
      return { text: esc, nextIdx: backslashIdx + 2 };
  }
}

const MAX_JSX_LOOKAHEAD_DEPTH = 96;

interface JsxOpenTagMatch {
  readonly nameEnd: number;
  readonly tagName: string;
  readonly elementEnd: number;
}

function skipRegexLiteralInScan(source: string, slashIdx: number): number {
  const n = source.length;
  let i = slashIdx + 1;
  if (i >= n || source[i] === "/" || source[i] === "*") return -1;
  let inClass = false;
  while (i < n) {
    const c = source[i] ?? "";
    if (c === "\\") {
      if (i + 1 >= n || isEcmaLineTerminator(source[i + 1] ?? "")) return -1;
      i += 2;
      continue;
    }
    if (isEcmaLineTerminator(c)) return -1;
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
      i++;
      while (i < n) {
        const flagCp = readCodePoint(source, i);
        if (!isIdentPart(flagCp)) break;
        i += flagCp.length;
      }
      return i;
    }
    i++;
  }
  return -1;
}

interface JsxLookaheadDepthState {
  exceeded: boolean;
}

function skipTemplateInScan(
  source: string,
  backtickIdx: number,
  jsxEnabled: boolean,
  jsxCache: Map<number, JsxOpenTagMatch | null>,
  depth: number,
  depthState?: JsxLookaheadDepthState,
): number {
  if (depth > MAX_JSX_LOOKAHEAD_DEPTH) {
    if (depthState) depthState.exceeded = true;
    return -1;
  }
  const n = source.length;
  let i = backtickIdx + 1;
  while (i < n) {
    const c = source[i] ?? "";
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return i + 1;
    if (c === "$" && source[i + 1] === "{") {
      const afterExpr = skipBalancedJsBracesInScan(
        source,
        i + 2,
        jsxEnabled,
        jsxCache,
        depth + 1,
        depthState,
      );
      if (afterExpr === -1) return -1;
      i = afterExpr;
      continue;
    }
    i++;
  }
  return -1;
}

function skipBalancedJsBracesInScan(
  source: string,
  startIdx: number,
  jsxEnabled: boolean,
  jsxCache: Map<number, JsxOpenTagMatch | null>,
  depth: number,
  depthState?: JsxLookaheadDepthState,
): number {
  if (depth > MAX_JSX_LOOKAHEAD_DEPTH) {
    if (depthState) depthState.exceeded = true;
    return -1;
  }
  const n = source.length;
  let i = startIdx;
  let bd = 1;
  let prevTok = "{";
  let sawNl = false;
  const pRegexStack: boolean[] = [];
  const pForStack: boolean[] = [];

  while (i < n && bd > 0) {
    const tc = source[i] ?? "";
    const tn = source[i + 1] ?? "";
    if (isEcmaWhitespace(tc)) {
      if (isEcmaLineTerminator(tc)) sawNl = true;
      i++;
      continue;
    }
    if (tc === "/" && tn === "/") {
      i += 2;
      while (i < n && !isEcmaLineTerminator(source[i] ?? "")) i++;
      sawNl = true;
      continue;
    }
    if (tc === "/" && tn === "*") {
      const endBlock = source.indexOf("*/", i + 2);
      if (endBlock === -1) return -1;
      for (let k = i + 2; k < endBlock; k++) {
        if (isEcmaLineTerminator(source[k] ?? "")) {
          sawNl = true;
          break;
        }
      }
      i = endBlock + 2;
      continue;
    }
    if (tc === "'" || tc === '"') {
      const q = tc;
      i++;
      let closed = false;
      while (i < n) {
        const sc = source[i] ?? "";
        if (sc === "\\") {
          i += 2;
          continue;
        }
        if (isEcmaLineTerminator(sc)) return -1;
        if (sc === q) {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return -1;
      prevTok = '""';
      sawNl = false;
      continue;
    }
    if (tc === "`") {
      const afterTmpl = skipTemplateInScan(source, i, jsxEnabled, jsxCache, depth + 1, depthState);
      if (afterTmpl === -1) return -1;
      i = afterTmpl;
      prevTok = '""';
      sawNl = false;
      continue;
    }
    if (tc === "/" && canStartRegex(prevTok)) {
      const afterRe = skipRegexLiteralInScan(source, i);
      if (afterRe !== -1) {
        i = afterRe;
        prevTok = "0";
        sawNl = false;
        continue;
      }
    }
    if (jsxEnabled && tc === "<" && canStartRegex(prevTok)) {
      const nestedJsx = findJsxOpeningTagEnd(source, i, jsxCache, depth + 1, depthState);
      if (nestedJsx !== null) {
        i = nestedJsx.elementEnd;
        prevTok = "0";
        sawNl = false;
        continue;
      }
      if (depthState?.exceeded) return -1;
    }
    if (tc === "(") {
      pForStack.push(prevTok === "for" || prevTok === "for-await");
      pRegexStack.push(PAREN_REGEX_KEYWORDS.has(prevTok));
      prevTok = "(";
      sawNl = false;
      i++;
      continue;
    }
    if (tc === ")") {
      pForStack.pop();
      const reAfter = pRegexStack.pop() ?? false;
      prevTok = reAfter ? "()regex" : ")";
      sawNl = false;
      i++;
      continue;
    }
    if (tc === "{") {
      bd++;
      prevTok = "{";
      sawNl = false;
      i++;
      continue;
    }
    if (tc === "}") {
      bd--;
      if (bd === 0) return i + 1;
      prevTok = "}";
      sawNl = false;
      i++;
      continue;
    }
    const cp = readCodePoint(source, i);
    if (isIdentStart(cp)) {
      const wStart = i;
      i += cp.length;
      while (i < n) {
        const ncp = readCodePoint(source, i);
        if (!isIdentPart(ncp)) break;
        i += ncp.length;
      }
      const word = source.slice(wStart, i);
      if (prevTok === "." || prevTok === "?.") {
        prevTok = ".prop";
      } else if (word === "await" && prevTok === "for") {
        prevTok = "for-await";
      } else if (word === "of" && pForStack[pForStack.length - 1] === true) {
        prevTok = "for-of";
      } else {
        prevTok = word;
      }
      sawNl = false;
      continue;
    }
    if (tc >= "0" && tc <= "9") {
      i++;
      while (i < n && (isIdentPart(source[i] ?? "") || source[i] === ".")) i++;
      prevTok = "0";
      sawNl = false;
      continue;
    }
    if (tc === "=" && tn === ">") {
      prevTok = "=>";
      sawNl = false;
      i += 2;
      continue;
    }
    const afterDot = source[i + 2];
    if (
      tc === "?" &&
      tn === "." &&
      !(afterDot !== undefined && afterDot >= "0" && afterDot <= "9")
    ) {
      prevTok = "?.";
      sawNl = false;
      i += 2;
      continue;
    }
    if (tc === "!" && tn === "=" && source[i + 2] === "=") {
      prevTok = "!==";
      sawNl = false;
      i += 3;
      continue;
    }
    if (tc === "!" && tn === "=") {
      prevTok = "!=";
      sawNl = false;
      i += 2;
      continue;
    }
    if (tc === "!") {
      prevTok = canStartRegex(prevTok) || sawNl ? "!" : "nonnull";
      sawNl = false;
      i++;
      continue;
    }
    if ((tc === "+" && tn === "+") || (tc === "-" && tn === "-")) {
      prevTok = canStartRegex(prevTok) || sawNl ? "prefix-incdec" : tc + tn;
      sawNl = false;
      i += 2;
      continue;
    }
    if ((tc === "&" && tn === "&") || (tc === "|" && tn === "|") || (tc === "?" && tn === "?")) {
      prevTok = tc + tn;
      sawNl = false;
      i += 2;
      continue;
    }
    if (tc === "." && tn === "." && source[i + 2] === ".") {
      prevTok = "...";
      sawNl = false;
      i += 3;
      continue;
    }
    prevTok = tc;
    sawNl = false;
    i++;
  }
  return -1;
}

function scanJsxCloseTagAfterSlash(
  source: string,
  afterSlashIdx: number,
): { readonly tagName: string; readonly closeGtIdx: number } | null {
  const n = source.length;
  let k = skipWsAndCommentsInSource(source, afterSlashIdx);
  if (k === -1 || k >= n) return null;
  const nameStart = k;
  if (source[k] !== ">") {
    const firstCp = readCodePoint(source, k);
    if (!isIdentStart(firstCp)) return null;
    k += firstCp.length;
    while (k < n) {
      const cp = readCodePoint(source, k);
      if (isIdentPart(cp) || cp === "." || cp === "-" || cp === ":") {
        k += cp.length;
      } else {
        break;
      }
    }
  }
  const tagName = source.slice(nameStart, k);
  const gtIdx = skipWsAndCommentsInSource(source, k);
  if (gtIdx === -1 || gtIdx >= n || source[gtIdx] !== ">") return null;
  return { tagName, closeGtIdx: gtIdx };
}

function scanJsxChildrenUntilCloseTag(
  source: string,
  fromIdx: number,
  tagName: string,
  jsxCache: Map<number, JsxOpenTagMatch | null>,
  depth: number,
  depthState?: JsxLookaheadDepthState,
): number {
  if (depth > MAX_JSX_LOOKAHEAD_DEPTH) {
    if (depthState) depthState.exceeded = true;
    return -1;
  }
  const n = source.length;
  let i = fromIdx;
  while (i < n) {
    const c = source[i] ?? "";
    if (c === "{") {
      const afterBrace = skipBalancedJsBracesInScan(
        source,
        i + 1,
        true,
        jsxCache,
        depth + 1,
        depthState,
      );
      if (afterBrace === -1) return -1;
      i = afterBrace;
      continue;
    }
    if (c === "<") {
      if (source[i + 1] === "/") {
        const closeTag = scanJsxCloseTagAfterSlash(source, i + 2);
        if (!closeTag || closeTag.tagName !== tagName) return -1;
        return closeTag.closeGtIdx + 1;
      }
      const childJsx = findJsxOpeningTagEnd(source, i, jsxCache, depth + 1, depthState);
      if (!childJsx) return -1;
      i = childJsx.elementEnd;
      continue;
    }
    i++;
  }
  return -1;
}

function findJsxOpeningTagEnd(
  source: string,
  ltIndex: number,
  jsxCache: Map<number, JsxOpenTagMatch | null>,
  depth = 0,
  depthState?: JsxLookaheadDepthState,
): JsxOpenTagMatch | null {
  if (depth > MAX_JSX_LOOKAHEAD_DEPTH) {
    if (depthState) depthState.exceeded = true;
    return null;
  }
  const cached = jsxCache.get(ltIndex);
  if (cached !== undefined) return cached;

  const compute = (): JsxOpenTagMatch | null => {
    const n = source.length;
    let i = ltIndex + 1;
    if (i >= n) return null;

    if (source[i] === ">") {
      const elementEnd = scanJsxChildrenUntilCloseTag(
        source,
        i + 1,
        "",
        jsxCache,
        depth + 1,
        depthState,
      );
      if (elementEnd !== -1) {
        return { nameEnd: i, tagName: "", elementEnd };
      }
      return null;
    }

    const firstCp = readCodePoint(source, i);
    if (!isIdentStart(firstCp)) return null;
    const nameStart = i;
    i += firstCp.length;
    while (i < n) {
      const cp = readCodePoint(source, i);
      if (isIdentPart(cp) || cp === "." || cp === "-" || cp === ":") {
        i += cp.length;
      } else {
        break;
      }
    }
    let nameEnd = i;
    const tagName = source.slice(nameStart, nameEnd);

    // Support TypeScript generic JSX elements: `<NodeViewContent<'code'> as="code" />` or `<Select<Item> ...>`
    if (source[i] === "<") {
      const closeTypeArg = scanTypeAngleBracketGroup(source, i, false, true);
      if (closeTypeArg === null) return null;
      i = closeTypeArg + 1;
      nameEnd = i;
    }

    // Reject TypeScript `.tsx` generic type parameter lists: `<T,>(...)`, `<T = U>(...)`, `<T extends U>(...)`
    const ws = skipWsAndCommentsInSource(source, i);
    if (ws === -1) return null;
    const afterTagChar = source[ws] ?? "";
    if (afterTagChar === "," || afterTagChar === "=") return null;
    if (source.startsWith("extends", ws) && !isIdentPart(readCodePoint(source, ws + 7))) {
      const afterExt = skipWsAndCommentsInSource(source, ws + 7);
      if (afterExt === -1) return null;
      const extNext = source[afterExt] ?? "";
      if (extNext !== "=" && extNext !== ">" && extNext !== "/") {
        return null;
      }
    }

    while (i < n) {
      const ch = source[i] ?? "";
      const nextCh = source[i + 1] ?? "";
      if (isEcmaWhitespace(ch)) {
        i++;
        continue;
      }
      if (ch === "/" && nextCh === "/") {
        i += 2;
        while (i < n && !isEcmaLineTerminator(source[i] ?? "")) i++;
        continue;
      }
      if (ch === "/" && nextCh === "*") {
        const endBlock = source.indexOf("*/", i + 2);
        if (endBlock === -1) return null;
        i = endBlock + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        let closed = false;
        while (i < n) {
          if (source[i] === quote) {
            closed = true;
            i++;
            break;
          }
          i++;
        }
        if (!closed) return null;
        continue;
      }
      if (ch === "{") {
        const afterAttrExpr = skipBalancedJsBracesInScan(
          source,
          i + 1,
          true,
          jsxCache,
          depth + 1,
          depthState,
        );
        if (afterAttrExpr === -1) return null;
        i = afterAttrExpr;
        continue;
      }
      if (ch === "/" && nextCh === ">") {
        return { nameEnd, tagName, elementEnd: i + 2 };
      }
      if (ch === ">") {
        if (source[i - 1] === "=") return null;
        const elementEnd = scanJsxChildrenUntilCloseTag(
          source,
          i + 1,
          tagName,
          jsxCache,
          depth + 1,
          depthState,
        );
        if (elementEnd !== -1) {
          return { nameEnd, tagName, elementEnd };
        }
        return null;
      }
      if (ch === "<" || ch === ";") {
        return null;
      }
      i++;
    }

    return null;
  };

  const result = compute();
  if (!depthState?.exceeded) {
    jsxCache.set(ltIndex, result);
  }
  return result;
}

const NON_TYPE_ANGLE_KEYWORDS = new Set([
  "return",
  "throw",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "try",
  "catch",
  "finally",
  "var",
  "let",
  "debugger",
  "with",
  "yield",
  "await",
  "delete",
]);

function skipWsAndCommentsInSource(source: string, startIdx: number): number {
  const n = source.length;
  let k = startIdx;
  while (k < n) {
    const ch = source[k] ?? "";
    if (isEcmaWhitespace(ch)) {
      k++;
      continue;
    }
    if (ch === "/" && source[k + 1] === "/") {
      k += 2;
      while (k < n && !isEcmaLineTerminator(source[k] ?? "")) k++;
      continue;
    }
    if (ch === "/" && source[k + 1] === "*") {
      const close = source.indexOf("*/", k + 2);
      if (close === -1) return -1;
      k = close + 2;
      continue;
    }
    break;
  }
  return k;
}

function scanTypeAngleBracketGroup(
  source: string,
  openAngleIdx: number,
  isPrefixCast: boolean,
  inTypeContext: boolean,
): number | null {
  const n = source.length;
  let j = openAngleIdx + 1;
  let angleDepth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let sawContent = false;
  let sawExtendsAtAngleRoot = false;

  while (j < n) {
    const nextNonWs = skipWsAndCommentsInSource(source, j);
    if (nextNonWs === -1 || nextNonWs >= n) return null;
    j = nextNonWs;

    const c = source[j] ?? "";
    const c2 = source[j + 1] ?? "";

    // Strings inside literal types
    if (c === '"' || c === "'") {
      sawContent = true;
      const quote = c;
      j++;
      let closed = false;
      while (j < n) {
        const sc = source[j] ?? "";
        if (sc === "\\") {
          j += 2;
          continue;
        }
        if (sc === "\n" || sc === "\r") return null;
        if (sc === quote) {
          closed = true;
          j++;
          break;
        }
        j++;
      }
      if (!closed) return null;
      continue;
    }

    // Template literal types
    if (c === "`") {
      sawContent = true;
      j++;
      let tmplBrace = 0;
      let closed = false;
      while (j < n) {
        const tc = source[j] ?? "";
        if (tc === "\\") {
          j += 2;
          continue;
        }
        if (tmplBrace === 0 && tc === "`") {
          closed = true;
          j++;
          break;
        }
        if (tc === "$" && source[j + 1] === "{") {
          tmplBrace++;
          j += 2;
          continue;
        }
        if (tmplBrace > 0 && tc === "{") {
          tmplBrace++;
        } else if (tmplBrace > 0 && tc === "}") {
          tmplBrace--;
        }
        j++;
      }
      if (!closed) return null;
      continue;
    }

    // Function type arrow `=>` must not close `<`
    if (c === "=" && c2 === ">") {
      sawContent = true;
      j += 2;
      continue;
    }

    // Expression-only multi-char operators cannot appear inside `<TypeArgs>`
    if (
      (c === "=" && c2 === "=") ||
      (c === "!" && c2 === "=") ||
      (c === "&" && c2 === "&") ||
      (c === "|" && c2 === "|") ||
      (c === "?" && c2 === "?") ||
      (c === "+" && c2 === "+") ||
      (c === "-" && c2 === "-") ||
      (c === "<" && c2 === "<") ||
      (c2 === "=" && "+-*/%&|^<>".includes(c))
    ) {
      return null;
    }

    if (braceDepth === 0) {
      if (c === ";" || c === "+" || c === "*" || c === "/" || c === "%") {
        return null;
      }
      if (c === "-" && !(c2 >= "0" && c2 <= "9")) {
        return null;
      }
      if (
        (c === "?" || c === ":") &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        !sawExtendsAtAngleRoot &&
        !(c === "?" && c2 === ".")
      ) {
        return null;
      }
      // Assignment inside `(...)` (`a < (F = Function) > 0`) is an expression, not a type
      if (c === "=" && parenDepth > 0) {
        return null;
      }
    }

    const cp = readCodePoint(source, j);
    if (isIdentStart(cp)) {
      const wStart = j;
      j += cp.length;
      while (j < n) {
        const ncp = readCodePoint(source, j);
        if (!isIdentPart(ncp)) break;
        j += ncp.length;
      }
      const word = source.slice(wStart, j);
      if (braceDepth === 0 && NON_TYPE_ANGLE_KEYWORDS.has(word)) {
        return null;
      }
      if (braceDepth === 0 && word === "extends") {
        sawExtendsAtAngleRoot = true;
      }
      sawContent = true;
      continue;
    }

    if (c === "(") {
      parenDepth++;
      sawContent = true;
      j++;
      continue;
    }
    if (c === ")") {
      if (parenDepth === 0) return null;
      parenDepth--;
      j++;
      continue;
    }
    if (c === "[") {
      bracketDepth++;
      sawContent = true;
      j++;
      continue;
    }
    if (c === "]") {
      if (bracketDepth === 0) return null;
      bracketDepth--;
      j++;
      continue;
    }
    if (c === "{") {
      braceDepth++;
      sawContent = true;
      j++;
      continue;
    }
    if (c === "}") {
      if (braceDepth === 0) return null;
      braceDepth--;
      j++;
      continue;
    }
    if (c === "<") {
      angleDepth++;
      sawContent = true;
      j++;
      continue;
    }
    if (c === ">") {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (angleDepth === 1) {
          if (!sawContent) return null;
          const closeIdx = j;
          if (isPrefixCast) {
            if (source[closeIdx + 1] === "=" || source[closeIdx + 1] === ">") {
              return null;
            }
            const afterIdx = skipWsAndCommentsInSource(source, closeIdx + 1);
            if (afterIdx === -1 || afterIdx >= n) return null;
            const afterCh = source[afterIdx] ?? "";
            const afterCp = readCodePoint(source, afterIdx);
            if (
              !"({[\"'`/+-!~<".includes(afterCh) &&
              !(afterCh >= "0" && afterCh <= "9") &&
              !isIdentStart(afterCp)
            ) {
              return null;
            }
            return closeIdx;
          }
          // Postfix `<TypeArgs>`: reject `>>` at depth 0 (`a < b >> 1`) and `>=` outside type annotations (`a < b >= c`)
          if (source[closeIdx + 1] === ">") {
            return null;
          }
          if (!inTypeContext && source[closeIdx + 1] === "=" && source[closeIdx + 2] !== "=") {
            return null;
          }
          const afterIdx = skipWsAndCommentsInSource(source, closeIdx + 1);
          if (afterIdx === -1) return null;
          const afterCh = source[afterIdx] ?? "";
          if (!inTypeContext) {
            if (afterCh === "!" && source[afterIdx + 1] !== "=") return null;
            if (afterCh === "<") return null;
          }
          return closeIdx;
        }
        angleDepth--;
      }
      j++;
      continue;
    }

    sawContent = true;
    j++;
  }

  return null;
}

type ScopeFrame =
  | { kind: "template"; braceDepth: number; isTagged: boolean }
  | {
      kind: "jsx-tag";
      tagName: string;
      attrBraceDepth: number;
      isRootJsx: boolean;
      openContainerIdx: number;
      hadTokenInContainer: boolean;
    }
  | {
      kind: "jsx-children";
      tagName: string;
      exprBraceDepth: number;
      isRootJsx: boolean;
      openContainerIdx: number;
      hadTokenInContainer: boolean;
    };

export function lexTypeScriptNonCode(source: string, options?: LexOptions): LexResult {
  const jsxEnabled = options?.jsx ?? true;
  const htmlCommentsEnabled = options?.htmlComments ?? true;
  const tsEnabled = options?.ts ?? true;
  const cjsEnabled = options?.cjs ?? false;
  const n = source.length;
  const out = source.split("");
  const spans: LexedSpan[] = [];
  const stringLiterals = new Map<number, string>();
  const typeCastCloseIndices = new Set<number>();
  const typeArgCloseIndices = new Set<number>();
  const jsxTagCache = new Map<number, JsxOpenTagMatch | null>();
  type FnScopeFrame = {
    isAsync: boolean;
    isGenerator: boolean;
    braceLevel: number | null;
    conciseDepth: number | null;
    headerGroupDepth: number | null;
    headerParenDepth: number;
    seenParams: boolean;
    typeBraceDepth: number;
    awaitingArrowBody: boolean;
    isDeclStmt: boolean;
  };
  const fnScopeStack: FnScopeFrame[] = [];
  const braceKindStack: Array<{
    depth: number;
    kind: "block" | "obj" | "class" | "type";
  }> = [];
  const parenAsyncStack: Array<{ isAsync: boolean; hadOuterColonType: boolean }> = [];
  const memberHeaderStack: Array<{
    braceStackIdx: number;
    isAsync: boolean;
    isGenerator: boolean;
    seenParens: boolean;
  }> = [];
  let boundTopLevelAwait = false;
  let sawTopLevelEsm = false;
  let pendingClassDepth: number | null = null;
  let pendingAsyncArrowIdent = false;
  let pendingAsyncBeforeAngle = false;
  let lastClosedCallAsync: { isAsync: boolean; hadOuterColonType: boolean } | null = null;

  const blankRange = (start: number, endExclusive: number): void => {
    for (let k = start; k < endExclusive; k++) {
      const ch = out[k];
      if (ch === "\u2028" || ch === "\u2029") {
        out[k] = "\n";
      } else if (ch !== "\n" && ch !== "\r") {
        out[k] = " ";
      }
    }
  };

  let prevSigToken = "";
  const scopeStack: ScopeFrame[] = [];
  const parenRegexStack: boolean[] = [];
  const parenForHeaderStack: boolean[] = [];
  const braceRegexStack: boolean[] = [];
  const caseColonStack: Array<{ groupDepth: number; ternaryDepth: number }> = [];
  let bracketNestingDepth = 0;
  let inTypeAssertionDepth: number | null = null;
  let inColonTypeDepth: number | null = null;
  let inTypeAliasDepth: number | null = null;
  let inImportEqualsDepth: number | null = null;
  let importEqualsSeenEq = false;
  let exportAsNamespaceStage: 0 | 1 | 2 | 3 = 0;
  let declareModuleStage: 0 | 1 | 2 = 0;
  let afterShorthandDeclareModule = false;
  let varDeclDepth: number | null = null;
  let varDeclaratorState: "awaiting-name" | "after-name" | "in-init" = "awaiting-name";
  let typeAliasSeenEq = false;
  let typeAliasAngleDepth = 0;
  let ternaryQuestionDepth = 0;
  let sawNewlineSinceToken = true;
  let identAtStmtStart = false;
  let asyncInExprPos = false;
  let exprDeclHeader: {
    kind: "fn" | "class";
    parenDepth: number;
    seenParams: boolean;
    typeBraceDepth: number;
  } | null = null;

  const currentTotalDepth = (): number =>
    parenRegexStack.length + braceRegexStack.length + bracketNestingDepth;

  let i = 0;
  if (source[0] === "\uFEFF") {
    out[0] = " ";
    i = 1;
  }
  if (source[i] === "#" && source[i + 1] === "!") {
    const hbStart = i;
    i += 2;
    while (i < n && !isEcmaLineTerminator(source[i] ?? "")) {
      i++;
    }
    spans.push({ kind: "line-comment", start: hbStart, end: i });
    blankRange(hbStart, i);
    sawNewlineSinceToken = true;
  }
  while (i < n) {
    const topFrame = scopeStack[scopeStack.length - 1];
    if (topFrame?.kind === "jsx-tag" && topFrame.attrBraceDepth === 0) {
      const c = source[i] ?? "";
      const nextCh = source[i + 1] ?? "";
      if (isEcmaWhitespace(c)) {
        if (c === "\u2028" || c === "\u2029") {
          out[i] = "\n";
        } else if (c !== " " && c !== "\t" && c !== "\r" && c !== "\n") {
          out[i] = " ";
        }
        i++;
        continue;
      }
      if (c === "/" && nextCh === "/") {
        const start = i;
        i += 2;
        while (i < n && !isEcmaLineTerminator(source[i] ?? "")) {
          i++;
        }
        spans.push({ kind: "line-comment", start, end: i });
        blankRange(start, i);
        continue;
      }
      if (c === "/" && nextCh === "*") {
        const start = i;
        const closeIdx = source.indexOf("*/", i + 2);
        if (closeIdx === -1) {
          return {
            ok: false,
            code: out.join(""),
            spans,
            stringLiterals,
            error: "unterminated block comment in JSX opening tag",
          };
        }
        spans.push({ kind: "block-comment", start, end: closeIdx + 2 });
        blankRange(start, closeIdx + 2);
        i = closeIdx + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const quote = c;
        const start = i;
        let decoded = "";
        i++;
        let closed = false;
        while (i < n) {
          const qc = source[i] ?? "";
          if (qc === quote) {
            closed = true;
            i++;
            break;
          }
          decoded += qc;
          i++;
        }
        if (!closed) {
          return {
            ok: false,
            code: out.join(""),
            spans,
            stringLiterals,
            error: "unterminated JSX attribute string literal",
          };
        }
        spans.push({ kind: "string", start, end: i });
        stringLiterals.set(start, decoded);
        blankRange(start, i);
        continue;
      }
      if (c === "{") {
        topFrame.attrBraceDepth = 1;
        topFrame.openContainerIdx = i;
        topFrame.hadTokenInContainer = false;
        out[i] = ",";
        prevSigToken = ",";
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        i++;
        continue;
      }
      if (c === "/" && nextCh === ">") {
        spans.push({ kind: "jsx-text", start: i, end: i + 2 });
        blankRange(i, i + 2);
        if (topFrame.isRootJsx) {
          out[i + 1] = ")";
          parenForHeaderStack.pop();
          parenRegexStack.pop();
          parenAsyncStack.pop();
          prevSigToken = ")";
          identAtStmtStart = false;
          sawNewlineSinceToken = false;
        }
        scopeStack.pop();
        i += 2;
        continue;
      }
      if (c === ">") {
        spans.push({ kind: "jsx-text", start: i, end: i + 1 });
        blankRange(i, i + 1);
        if (topFrame.isRootJsx && topFrame.tagName === "") {
          out[i] = "0";
        }
        scopeStack[scopeStack.length - 1] = {
          kind: "jsx-children",
          tagName: topFrame.tagName,
          exprBraceDepth: 0,
          isRootJsx: topFrame.isRootJsx,
          openContainerIdx: -1,
          hadTokenInContainer: false,
        };
        i++;
        continue;
      }
      if (c === "<" || c === ";") {
        return {
          ok: false,
          code: out.join(""),
          spans,
          stringLiterals,
          error: "unexpected token inside JSX opening tag",
        };
      }
      const attrStart = i;
      while (
        i < n &&
        !isEcmaWhitespace(source[i] ?? "") &&
        source[i] !== '"' &&
        source[i] !== "'" &&
        source[i] !== "{" &&
        source[i] !== ">" &&
        source[i] !== "<" &&
        source[i] !== ";" &&
        !(
          source[i] === "/" &&
          (source[i + 1] === ">" || source[i + 1] === "/" || source[i + 1] === "*")
        )
      ) {
        i++;
      }
      spans.push({ kind: "jsx-text", start: attrStart, end: i });
      blankRange(attrStart, i);
      continue;
    }
    if (topFrame?.kind === "jsx-children" && topFrame.exprBraceDepth === 0) {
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
          error: `unterminated JSX element <${topFrame.tagName}>`,
        };
      }
      if (source[i] === "{") {
        topFrame.exprBraceDepth = 1;
        topFrame.openContainerIdx = i;
        topFrame.hadTokenInContainer = false;
        out[i] = ",";
        prevSigToken = ",";
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        i++;
        continue;
      }
      if (source[i + 1] === "/") {
        const closeTag = scanJsxCloseTagAfterSlash(source, i + 2);
        if (!closeTag || closeTag.tagName !== topFrame.tagName) {
          return {
            ok: false,
            code: out.join(""),
            spans,
            stringLiterals,
            error: "unterminated or mismatched JSX closing tag",
          };
        }
        const closeEnd = closeTag.closeGtIdx;
        spans.push({ kind: "jsx-text", start: i, end: closeEnd + 1 });
        blankRange(i, closeEnd + 1);
        if (topFrame.isRootJsx) {
          out[closeEnd] = ")";
          parenForHeaderStack.pop();
          parenRegexStack.pop();
          parenAsyncStack.pop();
          prevSigToken = ")";
          identAtStmtStart = false;
          sawNewlineSinceToken = false;
        }
        scopeStack.pop();
        i = closeEnd + 1;
        continue;
      }
      const childDepthState: JsxLookaheadDepthState = { exceeded: false };
      const nestedJsx = findJsxOpeningTagEnd(source, i, jsxTagCache, 0, childDepthState);
      if (nestedJsx) {
        spans.push({ kind: "jsx-text", start: i, end: nestedJsx.nameEnd });
        blankRange(i, nestedJsx.nameEnd);
        scopeStack.push({
          kind: "jsx-tag",
          tagName: nestedJsx.tagName,
          attrBraceDepth: 0,
          isRootJsx: false,
          openContainerIdx: -1,
          hadTokenInContainer: false,
        });
        i = nestedJsx.nameEnd;
        continue;
      }
      return {
        ok: false,
        code: out.join(""),
        spans,
        stringLiterals,
        error: childDepthState.exceeded
          ? "JSX or template nesting exceeded maximum lookahead depth"
          : "malformed JSX child tag",
      };
    }

    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    // All ECMAScript whitespace and line terminators (including NBSP, BOM, \v, \f, U+2028/U+2029)
    if (isEcmaWhitespace(ch)) {
      if (isEcmaLineTerminator(ch)) {
        sawNewlineSinceToken = true;
      }
      if (ch === "\u2028" || ch === "\u2029") {
        out[i] = "\n";
      } else if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") {
        out[i] = " ";
      }
      i++;
      continue;
    }

    // Fail closed on unicode escapes in code identifiers (e.g. \u0064efineMachine)
    if (ch === "\\") {
      return {
        ok: false,
        code: out.join(""),
        spans,
        stringLiterals,
        error: "unicode escape in code identifier refused",
      };
    }

    // Fail closed on Annex B HTML-style comments (`<!--` or, in JS/CJS/JSX script files, line-start `-->`)
    if (
      (ch === "<" && next === "!" && source[i + 2] === "-" && source[i + 3] === "-") ||
      (htmlCommentsEnabled &&
        sawNewlineSinceToken &&
        ch === "-" &&
        next === "-" &&
        source[i + 2] === ">")
    ) {
      return {
        ok: false,
        code: out.join(""),
        spans,
        stringLiterals,
        error: "HTML-style comment in code refused",
      };
    }

    // Line comment // ends at \n, \r, U+2028, or U+2029
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < n && !isEcmaLineTerminator(source[i] ?? "")) {
        i++;
      }
      spans.push({ kind: "line-comment", start, end: i });
      blankRange(start, i);
      sawNewlineSinceToken = true;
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
      for (let k = i + 2; k < closeIdx; k++) {
        if (isEcmaLineTerminator(source[k] ?? "")) {
          sawNewlineSinceToken = true;
          break;
        }
      }
      spans.push({ kind: "block-comment", start, end: closeIdx + 2 });
      blankRange(start, closeIdx + 2);
      i = closeIdx + 2;
      continue;
    }

    if (
      (topFrame?.kind === "jsx-tag" && topFrame.attrBraceDepth > 0 && ch !== "}") ||
      (topFrame?.kind === "jsx-children" && topFrame.exprBraceDepth > 0 && ch !== "}")
    ) {
      topFrame.hadTokenInContainer = true;
    }

    if (sawNewlineSinceToken) {
      for (const closeIdx of typeArgCloseIndices) {
        if (closeIdx < i) typeArgCloseIndices.delete(closeIdx);
      }
      for (const closeIdx of typeCastCloseIndices) {
        if (closeIdx < i) typeCastCloseIndices.delete(closeIdx);
      }
      const curAsiDepth = currentTotalDepth();
      const nextAtAsi = source[i + 1] ?? "";
      if (varDeclDepth !== null && curAsiDepth < varDeclDepth) {
        varDeclDepth = null;
      }
      if (
        varDeclDepth !== null &&
        curAsiDepth === varDeclDepth &&
        typeArgCloseIndices.size === 0 &&
        typeCastCloseIndices.size === 0 &&
        inColonTypeDepth === null &&
        inTypeAssertionDepth === null
      ) {
        if (varDeclaratorState === "after-name") {
          const continuesDeclarator =
            (ch === "=" && nextAtAsi !== "=" && nextAtAsi !== ">") ||
            ch === "," ||
            ch === ";" ||
            (tsEnabled && ch === ":");
          if (!continuesDeclarator) {
            varDeclDepth = null;
            prevSigToken = ";";
          }
        } else if (varDeclaratorState === "in-init" && !isObjectLiteralOpener(prevSigToken)) {
          let nextWord = "";
          if (isIdentStart(readCodePoint(source, i))) {
            let wEnd = i + 1;
            while (wEnd < n && isIdentPart(readCodePoint(source, wEnd))) wEnd++;
            nextWord = source.slice(i, wEnd);
          }
          const continuesInitExpr =
            ch === "," ||
            ch === ";" ||
            ch === "(" ||
            ch === "[" ||
            ch === "`" ||
            ch === "*" ||
            ch === "/" ||
            ch === "%" ||
            (ch === "+" && nextAtAsi !== "+") ||
            (ch === "-" && nextAtAsi !== "-") ||
            (ch === "." && nextAtAsi !== ".") ||
            ch === "?" ||
            ch === ":" ||
            ch === "<" ||
            ch === ">" ||
            ch === "=" ||
            (ch === "!" && nextAtAsi === "=") ||
            ch === "&" ||
            ch === "|" ||
            ch === "^" ||
            nextWord === "in" ||
            nextWord === "instanceof";
          if (!continuesInitExpr) {
            varDeclDepth = null;
          }
        }
      }
      if (tsEnabled) {
        const topFnAtAsi = fnScopeStack[fnScopeStack.length - 1];
        const topBraceAtAsi = braceKindStack[braceKindStack.length - 1];
        const topMhAtAsi = memberHeaderStack[memberHeaderStack.length - 1];
        const isMemberBodyBrace =
          ch === "{" &&
          topBraceAtAsi !== undefined &&
          topMhAtAsi !== undefined &&
          topMhAtAsi.braceStackIdx === braceKindStack.length - 1 &&
          topBraceAtAsi.depth + 1 === curAsiDepth &&
          topMhAtAsi.seenParens;
        const isFnBodyBrace =
          ch === "{" &&
          ((topFnAtAsi !== undefined && topFnAtAsi.braceLevel === null && topFnAtAsi.seenParams) ||
            exprDeclHeader !== null ||
            isMemberBodyBrace);

        if (
          typeArgCloseIndices.size === 0 &&
          !TYPE_ALIAS_CONTINUATION_TOKENS.has(prevSigToken) &&
          ((inColonTypeDepth !== null && curAsiDepth === inColonTypeDepth) ||
            (inTypeAliasDepth !== null &&
              curAsiDepth === inTypeAliasDepth &&
              typeAliasAngleDepth === 0 &&
              typeAliasSeenEq))
        ) {
          const continuesType =
            (ch === "|" && nextAtAsi !== "|") ||
            (ch === "&" && nextAtAsi !== "&") ||
            (ch === "?" && nextAtAsi !== "?" && nextAtAsi !== ".") ||
            ch === ":" ||
            (ch === "." && nextAtAsi !== "." && !(nextAtAsi >= "0" && nextAtAsi <= "9")) ||
            ch === "=" ||
            ch === ";" ||
            ch === "," ||
            ch === ")" ||
            ch === "]" ||
            ch === "}" ||
            isFnBodyBrace;
          if (!continuesType) {
            if (inColonTypeDepth !== null && varDeclDepth !== null && curAsiDepth <= varDeclDepth) {
              varDeclDepth = null;
            }
            inColonTypeDepth = null;
            inTypeAliasDepth = null;
            typeAliasSeenEq = false;
            prevSigToken = ";";
          }
        }

        if (
          inImportEqualsDepth !== null &&
          curAsiDepth === inImportEqualsDepth &&
          importEqualsSeenEq &&
          prevSigToken !== "=" &&
          prevSigToken !== "."
        ) {
          const continuesImportEquals =
            (ch === "." && nextAtAsi !== "." && !(nextAtAsi >= "0" && nextAtAsi <= "9")) ||
            (prevSigToken === "require" && ch === "(") ||
            ch === ";";
          if (!continuesImportEquals) {
            inImportEqualsDepth = null;
            importEqualsSeenEq = false;
            prevSigToken = ";";
          }
        }

        if (exportAsNamespaceStage === 3 && ch !== ";") {
          exportAsNamespaceStage = 0;
          prevSigToken = ";";
        }

        if (afterShorthandDeclareModule && ch !== "{" && ch !== ";") {
          afterShorthandDeclareModule = false;
          prevSigToken = ";";
        }

        if (
          topFnAtAsi?.isDeclStmt &&
          topFnAtAsi.braceLevel === null &&
          topFnAtAsi.seenParams &&
          topFnAtAsi.headerGroupDepth === curAsiDepth &&
          inColonTypeDepth === null &&
          ch !== "{" &&
          ch !== ":" &&
          ch !== ";"
        ) {
          fnScopeStack.pop();
          prevSigToken = ";";
        }

        if (
          topBraceAtAsi !== undefined &&
          (topBraceAtAsi.kind === "class" || topBraceAtAsi.kind === "type") &&
          topMhAtAsi !== undefined &&
          topMhAtAsi.braceStackIdx === braceKindStack.length - 1 &&
          topBraceAtAsi.depth + 1 === curAsiDepth &&
          topMhAtAsi.seenParens &&
          inColonTypeDepth === null &&
          ch !== "{" &&
          ch !== ":" &&
          ch !== ";"
        ) {
          topMhAtAsi.seenParens = false;
          topMhAtAsi.isAsync = false;
          topMhAtAsi.isGenerator = false;
          prevSigToken = ";";
        }

        if (
          inTypeAssertionDepth !== null &&
          curAsiDepth === inTypeAssertionDepth &&
          typeArgCloseIndices.size === 0 &&
          !TYPE_ALIAS_CONTINUATION_TOKENS.has(prevSigToken)
        ) {
          if (ch === "`" || ch === "{") {
            inTypeAssertionDepth = null;
            prevSigToken = ";";
          } else if (isIdentStart(readCodePoint(source, i))) {
            let wEnd = i + 1;
            while (wEnd < n && isIdentPart(readCodePoint(source, wEnd))) wEnd++;
            const nextWord = source.slice(i, wEnd);
            if (
              nextWord !== "in" &&
              nextWord !== "instanceof" &&
              nextWord !== "as" &&
              nextWord !== "satisfies"
            ) {
              inTypeAssertionDepth = null;
              prevSigToken = ";";
            }
          }
        }
      }
    }

    afterShorthandDeclareModule = false;
    if (!isIdentStart(readCodePoint(source, i))) {
      exportAsNamespaceStage = 0;
      if (ch !== '"' && ch !== "'") {
        declareModuleStage = 0;
      }
    }

    // String literal '...' or "..."
    if (ch === '"' || ch === "'") {
      const wasDeclareModuleName = tsEnabled && declareModuleStage === 2 && !sawNewlineSinceToken;
      declareModuleStage = 0;
      const quote = ch;
      const start = i;
      i++;
      let decoded = "";
      let closed = false;
      while (i < n) {
        const c = source[i] ?? "";
        if (c === "\\") {
          const esc = decodeStringEscape(source, i);
          if (!esc) {
            return {
              ok: false,
              code: out.join(""),
              spans,
              stringLiterals,
              error: "invalid string escape sequence",
            };
          }
          decoded += esc.text;
          i = esc.nextIdx;
          continue;
        }
        if (c === "\n" || c === "\r") {
          break;
        }
        if (c === "\u2028" || c === "\u2029") {
          out[i] = " ";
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
      blankRange(start + 1, i - 1);
      afterShorthandDeclareModule = wasDeclareModuleName;
      prevSigToken = prevSigToken === "import" || prevSigToken === "from" ? "module-spec" : '""';
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      continue;
    }

    // Template literal `...`
    if (ch === "`") {
      const isTagged = !canStartRegex(prevSigToken) && prevSigToken !== "{}regex";
      const start = i;
      i++;
      let decoded = "";
      let closedOrExpr = false;
      while (i < n) {
        const c = source[i] ?? "";
        if (c === "\\") {
          const esc = decodeStringEscape(source, i);
          if (!esc) {
            if (isTagged && i + 1 < n) {
              decoded += `\\${source[i + 1]}`;
              i += 2;
              continue;
            }
            return {
              ok: false,
              code: out.join(""),
              spans,
              stringLiterals,
              error: "invalid template escape sequence",
            };
          }
          decoded += esc.text;
          i = esc.nextIdx;
          continue;
        }
        if (c === "`") {
          stringLiterals.set(start, decoded);
          spans.push({ kind: "template", start, end: i + 1 });
          blankRange(start + 1, i);
          out[start] = '"';
          out[i] = '"';
          i++;
          prevSigToken = '""';
          closedOrExpr = true;
          break;
        }
        if (c === "$" && source[i + 1] === "{") {
          // Safe even when i === start + 1 (`${a}`): start -> '0', i -> '+', i + 1 -> '('
          spans.push({ kind: "template", start, end: i + 2 });
          blankRange(start, i + 2);
          out[start] = "0";
          out[i] = "+";
          out[i + 1] = "(";
          scopeStack.push({ kind: "template", braceDepth: 0, isTagged });
          i += 2;
          prevSigToken = "(";
          closedOrExpr = true;
          break;
        }
        decoded += c;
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
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      continue;
    }

    // Track '(' and ')' for `if (...) /regex/` and `for (... of /regex/)` grammar
    if (ch === "(") {
      const topFn = fnScopeStack[fnScopeStack.length - 1];
      if (topFn !== undefined && topFn.braceLevel === null && !topFn.seenParams) {
        topFn.headerParenDepth++;
      }
      if (topFn?.awaitingArrowBody) {
        topFn.awaitingArrowBody = false;
      }
      if (exprDeclHeader?.kind === "fn" && !exprDeclHeader.seenParams) {
        exprDeclHeader.parenDepth++;
      }
      const parenIsAsync =
        (prevSigToken === "async" && !sawNewlineSinceToken) ||
        (prevSigToken === "type-arg-close" && pendingAsyncBeforeAngle);
      pendingAsyncBeforeAngle = false;
      pendingAsyncArrowIdent = false;
      lastClosedCallAsync = null;
      parenAsyncStack.push({
        isAsync: parenIsAsync,
        hadOuterColonType: inColonTypeDepth !== null && inColonTypeDepth === currentTotalDepth(),
      });
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase) topCase.groupDepth++;
      parenForHeaderStack.push(prevSigToken === "for" || prevSigToken === "for-await");
      parenRegexStack.push(PAREN_REGEX_KEYWORDS.has(prevSigToken));
      prevSigToken = "(";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i++;
      continue;
    }

    if (ch === ")") {
      const topFn = fnScopeStack[fnScopeStack.length - 1];
      if (
        topFn !== undefined &&
        topFn.braceLevel === null &&
        !topFn.seenParams &&
        topFn.headerParenDepth > 0
      ) {
        topFn.headerParenDepth--;
        if (topFn.headerParenDepth === 0) {
          topFn.seenParams = true;
        }
      }
      if (
        exprDeclHeader?.kind === "fn" &&
        !exprDeclHeader.seenParams &&
        exprDeclHeader.parenDepth > 0
      ) {
        exprDeclHeader.parenDepth--;
        if (exprDeclHeader.parenDepth === 0) {
          exprDeclHeader.seenParams = true;
        }
      }
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase && topCase.groupDepth > 0) topCase.groupDepth--;
      parenForHeaderStack.pop();
      const regexAfter = parenRegexStack.pop() ?? false;
      lastClosedCallAsync = parenAsyncStack.pop() ?? null;
      pendingAsyncArrowIdent = false;
      const depthAfterParen = currentTotalDepth();
      while (fnScopeStack.length > 0) {
        const tf = fnScopeStack[fnScopeStack.length - 1];
        if (
          tf !== undefined &&
          tf.conciseDepth !== null &&
          !tf.awaitingArrowBody &&
          depthAfterParen < tf.conciseDepth
        ) {
          fnScopeStack.pop();
        } else {
          break;
        }
      }
      const topBraceAfterParen = braceKindStack[braceKindStack.length - 1];
      const topMh = memberHeaderStack[memberHeaderStack.length - 1];
      if (
        topBraceAfterParen !== undefined &&
        topMh !== undefined &&
        topMh.braceStackIdx === braceKindStack.length - 1 &&
        topBraceAfterParen.depth + 1 === depthAfterParen
      ) {
        topMh.seenParens = true;
      }
      if (inTypeAssertionDepth !== null && depthAfterParen < inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      if (inColonTypeDepth !== null && depthAfterParen < inColonTypeDepth) {
        inColonTypeDepth = null;
      }
      if (inTypeAliasDepth !== null && depthAfterParen < inTypeAliasDepth) {
        inTypeAliasDepth = null;
        typeAliasSeenEq = false;
        typeAliasAngleDepth = 0;
      }
      const closesImportEquals =
        inImportEqualsDepth !== null && depthAfterParen === inImportEqualsDepth;
      if (inImportEqualsDepth !== null && depthAfterParen <= inImportEqualsDepth) {
        inImportEqualsDepth = null;
        importEqualsSeenEq = false;
      }
      if (varDeclDepth !== null && depthAfterParen < varDeclDepth) {
        varDeclDepth = null;
      }
      prevSigToken = regexAfter || closesImportEquals ? "()regex" : ")";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i++;
      continue;
    }

    // Innermost lexical scope wins for '{' and '}'
    if (ch === "{") {
      if (topFrame?.kind === "template") {
        topFrame.braceDepth++;
      } else if (topFrame?.kind === "jsx-tag" && topFrame.attrBraceDepth > 0) {
        topFrame.attrBraceDepth++;
      } else if (topFrame?.kind === "jsx-children" && topFrame.exprBraceDepth > 0) {
        topFrame.exprBraceDepth++;
      }
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase) topCase.groupDepth++;
      const depthBeforeBrace = currentTotalDepth();
      const topFn = fnScopeStack[fnScopeStack.length - 1];
      const topBrace = braceKindStack[braceKindStack.length - 1];
      const topMh = memberHeaderStack[memberHeaderStack.length - 1];
      const isDirectMemberBrace =
        topBrace !== undefined &&
        topMh !== undefined &&
        topMh.braceStackIdx === braceKindStack.length - 1 &&
        topBrace.depth + 1 === depthBeforeBrace;

      let braceKind: "block" | "obj" | "class" | "type" = "block";
      let allowRegexAfterBrace = !isObjectLiteralOpener(prevSigToken);

      if (topFn?.awaitingArrowBody) {
        topFn.awaitingArrowBody = false;
        topFn.braceLevel = braceRegexStack.length;
        topFn.conciseDepth = null;
        braceKind = "block";
        allowRegexAfterBrace = true;
      } else if (
        tsEnabled &&
        inTypeAssertionDepth !== null &&
        depthBeforeBrace >= inTypeAssertionDepth
      ) {
        allowRegexAfterBrace = false;
        braceKind = "type";
      } else if (
        topFn !== undefined &&
        topFn.braceLevel === null &&
        topFn.conciseDepth === null &&
        topFn.seenParams
      ) {
        if (
          topFn.typeBraceDepth > 0 ||
          prevSigToken === ":" ||
          prevSigToken === "|" ||
          prevSigToken === "&"
        ) {
          topFn.typeBraceDepth++;
          braceKind = "type";
          allowRegexAfterBrace = true;
        } else {
          topFn.braceLevel = braceRegexStack.length;
          inColonTypeDepth = null;
          braceKind = "block";
          if (exprDeclHeader === null) {
            allowRegexAfterBrace = true;
          }
        }
      } else if (
        pendingClassDepth !== null &&
        depthBeforeBrace === pendingClassDepth &&
        prevSigToken !== ":" &&
        prevSigToken !== "|" &&
        prevSigToken !== "&"
      ) {
        pendingClassDepth = null;
        braceKind = "class";
        if (exprDeclHeader === null) {
          allowRegexAfterBrace = true;
        }
      } else if (
        isDirectMemberBrace &&
        ((topMh.seenParens &&
          prevSigToken !== ":" &&
          prevSigToken !== "|" &&
          prevSigToken !== "&") ||
          (topBrace.kind === "class" && prevSigToken === "static"))
      ) {
        const isStaticBlock =
          topBrace.kind === "class" && prevSigToken === "static" && !topMh.seenParens;
        fnScopeStack.push({
          isAsync: isStaticBlock ? false : topMh.isAsync,
          isGenerator: isStaticBlock ? false : topMh.isGenerator,
          braceLevel: braceRegexStack.length,
          conciseDepth: null,
          headerGroupDepth: null,
          headerParenDepth: 0,
          seenParams: true,
          typeBraceDepth: 0,
          awaitingArrowBody: false,
          isDeclStmt: false,
        });
        topMh.isAsync = false;
        topMh.isGenerator = false;
        topMh.seenParens = false;
        inColonTypeDepth = null;
        braceKind = "block";
        allowRegexAfterBrace = true;
      } else if (
        tsEnabled &&
        ((inTypeAliasDepth !== null && depthBeforeBrace === inTypeAliasDepth) ||
          (inColonTypeDepth !== null && exprDeclHeader === null))
      ) {
        allowRegexAfterBrace = true;
        braceKind = "type";
      } else if (!allowRegexAfterBrace) {
        braceKind = "obj";
      }

      if (exprDeclHeader !== null) {
        if (exprDeclHeader.kind === "class") {
          allowRegexAfterBrace = false;
          braceKind = "class";
          exprDeclHeader = null;
        } else if (exprDeclHeader.seenParams) {
          if (
            exprDeclHeader.typeBraceDepth > 0 ||
            prevSigToken === ":" ||
            prevSigToken === "|" ||
            prevSigToken === "&"
          ) {
            exprDeclHeader.typeBraceDepth++;
            braceKind = "type";
          } else {
            allowRegexAfterBrace = false;
            inColonTypeDepth = null;
            exprDeclHeader = null;
          }
        }
      }

      const pushedBraceIdx = braceKindStack.length;
      braceKindStack.push({ depth: depthBeforeBrace, kind: braceKind });
      if (braceKind === "obj" || braceKind === "class") {
        memberHeaderStack.push({
          braceStackIdx: pushedBraceIdx,
          isAsync: false,
          isGenerator: false,
          seenParens: false,
        });
      }
      pendingAsyncArrowIdent = false;
      pendingAsyncBeforeAngle = false;
      lastClosedCallAsync = null;
      braceRegexStack.push(allowRegexAfterBrace);
      prevSigToken = "{";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i++;
      continue;
    }

    if (ch === "}") {
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase && topCase.groupDepth > 0) topCase.groupDepth--;
      const topFnBeforeClose = fnScopeStack[fnScopeStack.length - 1];
      if (
        topFnBeforeClose !== undefined &&
        topFnBeforeClose.braceLevel === null &&
        topFnBeforeClose.seenParams &&
        topFnBeforeClose.typeBraceDepth > 0
      ) {
        topFnBeforeClose.typeBraceDepth--;
      }
      if (exprDeclHeader?.seenParams && exprDeclHeader.typeBraceDepth > 0) {
        exprDeclHeader.typeBraceDepth--;
      }
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      if (topFrame?.kind === "template") {
        if (topFrame.braceDepth === 0) {
          scopeStack.pop();
          const start = i;
          out[i] = ")";
          i++;
          let tailDone = false;
          while (i < n) {
            const c = source[i] ?? "";
            if (c === "\\") {
              const esc = decodeStringEscape(source, i);
              if (!esc) {
                if (topFrame.isTagged && i + 1 < n) {
                  i += 2;
                  continue;
                }
                return {
                  ok: false,
                  code: out.join(""),
                  spans,
                  stringLiterals,
                  error: "invalid template tail escape sequence",
                };
              }
              i = esc.nextIdx;
              continue;
            }
            if (c === "`") {
              spans.push({ kind: "template", start: start + 1, end: i + 1 });
              blankRange(start + 1, i + 1);
              i++;
              prevSigToken = ")";
              tailDone = true;
              break;
            }
            if (c === "$" && source[i + 1] === "{") {
              spans.push({ kind: "template", start: start + 1, end: i + 2 });
              blankRange(start + 1, i + 2);
              out[i] = "+";
              out[i + 1] = "(";
              scopeStack.push({ kind: "template", braceDepth: 0, isTagged: topFrame.isTagged });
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
        topFrame.braceDepth--;
      } else if (topFrame?.kind === "jsx-tag" && topFrame.attrBraceDepth > 0) {
        topFrame.attrBraceDepth--;
        if (topFrame.attrBraceDepth === 0) {
          if (!topFrame.hadTokenInContainer && topFrame.openContainerIdx >= 0) {
            out[topFrame.openContainerIdx] = " ";
          }
          out[i] = " ";
          inTypeAssertionDepth = null;
          inColonTypeDepth = null;
          i++;
          continue;
        }
      } else if (topFrame?.kind === "jsx-children" && topFrame.exprBraceDepth > 0) {
        topFrame.exprBraceDepth--;
        if (topFrame.exprBraceDepth === 0) {
          if (!topFrame.hadTokenInContainer && topFrame.openContainerIdx >= 0) {
            out[topFrame.openContainerIdx] = " ";
          }
          out[i] = " ";
          inTypeAssertionDepth = null;
          inColonTypeDepth = null;
          i++;
          continue;
        }
      }

      const regexAfterBrace = braceRegexStack.pop() ?? false;
      braceKindStack.pop();
      const depthAfterBrace = currentTotalDepth();
      if (varDeclDepth !== null) {
        if (depthAfterBrace < varDeclDepth) {
          varDeclDepth = null;
        } else if (depthAfterBrace === varDeclDepth && varDeclaratorState === "awaiting-name") {
          varDeclaratorState = "after-name";
        }
      }
      while (memberHeaderStack.length > 0) {
        const mh = memberHeaderStack[memberHeaderStack.length - 1];
        if (mh !== undefined && mh.braceStackIdx >= braceKindStack.length) {
          memberHeaderStack.pop();
        } else {
          break;
        }
      }
      while (fnScopeStack.length > 0) {
        const tf = fnScopeStack[fnScopeStack.length - 1];
        if (tf !== undefined && tf.braceLevel !== null && braceRegexStack.length <= tf.braceLevel) {
          fnScopeStack.pop();
        } else {
          break;
        }
      }
      while (fnScopeStack.length > 0) {
        const tf = fnScopeStack[fnScopeStack.length - 1];
        if (
          tf !== undefined &&
          tf.conciseDepth !== null &&
          !tf.awaitingArrowBody &&
          depthAfterBrace < tf.conciseDepth
        ) {
          fnScopeStack.pop();
        } else {
          break;
        }
      }
      if (pendingClassDepth !== null && depthAfterBrace < pendingClassDepth) {
        pendingClassDepth = null;
      }
      if (inTypeAssertionDepth !== null && depthAfterBrace < inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      if (inColonTypeDepth !== null && depthAfterBrace < inColonTypeDepth) {
        inColonTypeDepth = null;
      }
      if (inTypeAliasDepth !== null && depthAfterBrace < inTypeAliasDepth) {
        inTypeAliasDepth = null;
        typeAliasSeenEq = false;
        typeAliasAngleDepth = 0;
      }
      if (inImportEqualsDepth !== null && depthAfterBrace < inImportEqualsDepth) {
        inImportEqualsDepth = null;
        importEqualsSeenEq = false;
      }
      prevSigToken = regexAfterBrace ? "{}regex" : "}";
      i++;
      continue;
    }

    // Regex literal /.../flags (including ASI after a TypeScript type annotation or type alias across a line break)
    const regexAfterTypeNewline =
      tsEnabled &&
      sawNewlineSinceToken &&
      typeArgCloseIndices.size === 0 &&
      ((inColonTypeDepth !== null && currentTotalDepth() === inColonTypeDepth) ||
        (inTypeAliasDepth !== null &&
          typeAliasSeenEq &&
          typeAliasAngleDepth === 0 &&
          currentTotalDepth() === inTypeAliasDepth));
    if (ch === "/" && (canStartRegex(prevSigToken) || regexAfterTypeNewline)) {
      if (regexAfterTypeNewline) {
        inColonTypeDepth = null;
        inTypeAliasDepth = null;
        typeAliasSeenEq = false;
      }
      const start = i;
      i++;
      let inClass = false;
      let closed = false;
      while (i < n) {
        const c = source[i] ?? "";
        if (c === "\\") {
          if (i + 1 >= n || isEcmaLineTerminator(source[i + 1] ?? "")) {
            break;
          }
          i += 2;
          continue;
        }
        if (isEcmaLineTerminator(c)) {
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
          while (i < n) {
            const flagCp = readCodePoint(source, i);
            if (!isIdentPart(flagCp)) break;
            i += flagCp.length;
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
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      continue;
    }

    // JSX opening tag <p ...>...</p> or <p ... /> in expression context (.tsx/.jsx only)
    if (jsxEnabled && ch === "<" && canStartRegex(prevSigToken)) {
      const rootDepthState: JsxLookaheadDepthState = { exceeded: false };
      const jsxOpen = findJsxOpeningTagEnd(source, i, jsxTagCache, 0, rootDepthState);
      if (rootDepthState.exceeded) {
        return {
          ok: false,
          code: out.join(""),
          spans,
          stringLiterals,
          error: "JSX or template nesting exceeded maximum lookahead depth",
        };
      }
      if (jsxOpen) {
        spans.push({ kind: "jsx-text", start: i, end: jsxOpen.nameEnd });
        blankRange(i, jsxOpen.nameEnd);
        out[i] = "(";
        if (jsxOpen.nameEnd > i + 1) {
          out[i + 1] = "0";
        }
        parenForHeaderStack.push(false);
        parenRegexStack.push(false);
        parenAsyncStack.push({ isAsync: false, hadOuterColonType: false });
        scopeStack.push({
          kind: "jsx-tag",
          tagName: jsxOpen.tagName,
          attrBraceDepth: 0,
          isRootJsx: true,
          openContainerIdx: -1,
          hadTokenInContainer: false,
        });
        i = jsxOpen.nameEnd;
        prevSigToken = "0";
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        continue;
      }
    }

    // TypeScript `<Type>expr` prefix assertion and `expr<TypeArgs>` / `as N<0>` angle-bracket tracking
    if (tsEnabled && ch === "<") {
      if (
        inTypeAliasDepth !== null &&
        !typeAliasSeenEq &&
        currentTotalDepth() === inTypeAliasDepth
      ) {
        typeAliasAngleDepth++;
      }
      if (!jsxEnabled && canStartRegex(prevSigToken)) {
        const closeCast = scanTypeAngleBracketGroup(source, i, true, false);
        if (closeCast !== null) {
          typeCastCloseIndices.add(closeCast);
        }
      } else if (!canStartRegex(prevSigToken)) {
        const closeTypeArg = scanTypeAngleBracketGroup(
          source,
          i,
          false,
          inTypeAssertionDepth !== null || inColonTypeDepth !== null || inTypeAliasDepth !== null,
        );
        if (closeTypeArg !== null) {
          typeArgCloseIndices.add(closeTypeArg);
        }
      }
    }

    if (tsEnabled && ch === ">") {
      if (
        inTypeAliasDepth !== null &&
        !typeAliasSeenEq &&
        currentTotalDepth() === inTypeAliasDepth &&
        typeAliasAngleDepth > 0
      ) {
        typeAliasAngleDepth--;
      }
      if (typeCastCloseIndices.has(i)) {
        typeCastCloseIndices.delete(i);
        prevSigToken = "type-cast";
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        i++;
        continue;
      }
      if (typeArgCloseIndices.has(i)) {
        typeArgCloseIndices.delete(i);
        prevSigToken = "type-arg-close";
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        i++;
        continue;
      }
    }

    // Identifier (ASCII + full Unicode ID_Start / ID_Continue)
    const cpStr = readCodePoint(source, i);
    if (isIdentStart(cpStr)) {
      const start = i;
      i += cpStr.length;
      while (i < n) {
        const nextCp = readCodePoint(source, i);
        if (!isIdentPart(nextCp)) break;
        i += nextCp.length;
      }
      const word = source.slice(start, i);
      const topFnAtWord = fnScopeStack[fnScopeStack.length - 1];
      if (topFnAtWord?.awaitingArrowBody) {
        topFnAtWord.awaitingArrowBody = false;
      }
      // Property access (`o.of`, `o.return`, `stats.new`, `o?.in`, `this.#in`, `#return`) is never a keyword;
      // `of` is only a regex-preceding keyword at the top level of a `for (...)` header.
      if (prevSigToken === "." || prevSigToken === "?." || prevSigToken === "#") {
        asyncInExprPos = false;
        pendingAsyncArrowIdent = false;
        pendingAsyncBeforeAngle = false;
        identAtStmtStart = false;
        prevSigToken = ".prop";
      } else if (word === "await" && prevSigToken === "for") {
        asyncInExprPos = false;
        pendingAsyncArrowIdent = false;
        pendingAsyncBeforeAngle = false;
        identAtStmtStart = false;
        prevSigToken = "for-await";
      } else if (word === "of" && parenForHeaderStack[parenForHeaderStack.length - 1] === true) {
        asyncInExprPos = false;
        pendingAsyncArrowIdent = false;
        pendingAsyncBeforeAngle = false;
        identAtStmtStart = false;
        prevSigToken = "for-of";
      } else {
        const curDepthAtWord = currentTotalDepth();
        if (
          sawNewlineSinceToken &&
          !isObjectLiteralOpener(prevSigToken) &&
          (word === "var" ||
            word === "let" ||
            word === "const" ||
            word === "function" ||
            word === "class" ||
            word === "return" ||
            word === "if" ||
            word === "for" ||
            word === "while" ||
            word === "switch" ||
            word === "try" ||
            word === "throw" ||
            word === "export" ||
            word === "import")
        ) {
          while (fnScopeStack.length > 0) {
            const tf = fnScopeStack[fnScopeStack.length - 1];
            if (
              tf !== undefined &&
              tf.conciseDepth !== null &&
              !tf.awaitingArrowBody &&
              curDepthAtWord <= tf.conciseDepth
            ) {
              fnScopeStack.pop();
            } else {
              break;
            }
          }
        }
        const inStmtBlock =
          parenRegexStack.length === 0 &&
          (braceRegexStack.length === 0 || braceRegexStack[braceRegexStack.length - 1] === true);
        const atStmtStart =
          inStmtBlock &&
          (prevSigToken === "" ||
            prevSigToken === ";" ||
            prevSigToken === "{" ||
            prevSigToken === "}" ||
            prevSigToken === "{}regex" ||
            prevSigToken === "()regex" ||
            prevSigToken === "case-colon" ||
            prevSigToken === "label-colon" ||
            prevSigToken === "else" ||
            prevSigToken === "do" ||
            (sawNewlineSinceToken && !isObjectLiteralOpener(prevSigToken)));

        if (curDepthAtWord === 0) {
          if (word === "export") {
            sawTopLevelEsm = true;
          } else if (word === "import") {
            const afterImport = skipWsAndCommentsInSource(source, i);
            const nextImportCh = afterImport >= 0 ? source[afterImport] : "";
            if (nextImportCh !== "(" && nextImportCh !== ".") {
              sawTopLevelEsm = true;
            }
          }
        }

        if (word === "case") {
          caseColonStack.push({ groupDepth: 0, ternaryDepth: 0 });
        }
        if (
          tsEnabled &&
          word === "import" &&
          (atStmtStart || prevSigToken === "export" || prevSigToken === "declare")
        ) {
          let scanImpEq = skipWsAndCommentsInSource(source, i);
          if (scanImpEq >= 0 && isIdentStart(readCodePoint(source, scanImpEq))) {
            const id1Start = scanImpEq;
            while (scanImpEq < n && isIdentPart(readCodePoint(source, scanImpEq))) {
              scanImpEq += readCodePoint(source, scanImpEq).length;
            }
            const id1 = source.slice(id1Start, scanImpEq);
            let eqPos = skipWsAndCommentsInSource(source, scanImpEq);
            if (
              eqPos >= 0 &&
              source[eqPos] !== "=" &&
              id1 === "type" &&
              isIdentStart(readCodePoint(source, eqPos))
            ) {
              let scanId2 = eqPos;
              while (scanId2 < n && isIdentPart(readCodePoint(source, scanId2))) {
                scanId2 += readCodePoint(source, scanId2).length;
              }
              eqPos = skipWsAndCommentsInSource(source, scanId2);
            }
            if (
              eqPos >= 0 &&
              source[eqPos] === "=" &&
              source[eqPos + 1] !== "=" &&
              source[eqPos + 1] !== ">"
            ) {
              inImportEqualsDepth = curDepthAtWord;
              importEqualsSeenEq = false;
            }
          }
        }
        if (tsEnabled) {
          if (word === "as" && prevSigToken === "export" && !sawNewlineSinceToken) {
            exportAsNamespaceStage = 1;
          } else if (
            word === "namespace" &&
            exportAsNamespaceStage === 1 &&
            !sawNewlineSinceToken
          ) {
            exportAsNamespaceStage = 2;
          } else if (exportAsNamespaceStage === 2 && !sawNewlineSinceToken) {
            exportAsNamespaceStage = 3;
          } else {
            exportAsNamespaceStage = 0;
          }

          if (word === "declare" && (atStmtStart || prevSigToken === "export")) {
            declareModuleStage = 1;
          } else if (word === "module" && declareModuleStage === 1 && !sawNewlineSinceToken) {
            declareModuleStage = 2;
          } else {
            declareModuleStage = 0;
          }
        }
        {
          let openedVarDecl = false;
          if (
            (word === "var" || word === "let" || word === "const") &&
            (atStmtStart || prevSigToken === "export" || prevSigToken === "declare")
          ) {
            const afterKw = skipWsAndCommentsInSource(source, i);
            const nextChAfterKw = afterKw >= 0 ? (source[afterKw] ?? "") : "";
            const isConstEnum =
              tsEnabled &&
              word === "const" &&
              afterKw >= 0 &&
              source.slice(afterKw, afterKw + 4) === "enum" &&
              !isIdentPart(readCodePoint(source, afterKw + 4));
            const isLetBindingStart =
              word !== "let" ||
              nextChAfterKw === "{" ||
              nextChAfterKw === "[" ||
              (afterKw >= 0 && isIdentStart(readCodePoint(source, afterKw)));
            if (!isConstEnum && isLetBindingStart) {
              varDeclDepth = curDepthAtWord;
              varDeclaratorState = "awaiting-name";
              openedVarDecl = true;
            }
          }
          if (!openedVarDecl && varDeclDepth !== null && curDepthAtWord === varDeclDepth) {
            if (varDeclaratorState === "awaiting-name") {
              varDeclaratorState = "after-name";
            } else if (varDeclaratorState === "after-name" && inColonTypeDepth === null) {
              varDeclDepth = null;
            }
          }
        }
        if (
          tsEnabled &&
          word === "type" &&
          (atStmtStart || prevSigToken === "export" || prevSigToken === "declare") &&
          peekSameLineIdentAfterKeyword(source, i)
        ) {
          inTypeAliasDepth = curDepthAtWord;
          typeAliasSeenEq = false;
          typeAliasAngleDepth = 0;
        }
        if (
          tsEnabled &&
          (word === "as" || word === "satisfies") &&
          !canStartRegex(prevSigToken) &&
          prevSigToken !== "import" &&
          prevSigToken !== "export" &&
          prevSigToken !== "*" &&
          prevSigToken !== "from"
        ) {
          inTypeAssertionDepth = curDepthAtWord;
        }
        if (
          word === "await" &&
          fnScopeStack.length === 0 &&
          (prevSigToken === "var" ||
            prevSigToken === "let" ||
            prevSigToken === "const" ||
            prevSigToken === "function" ||
            prevSigToken === "class" ||
            prevSigToken === "catch")
        ) {
          boundTopLevelAwait = true;
        }
        const activeFn = fnScopeStack[fnScopeStack.length - 1];
        const awaitIsKeyword =
          activeFn !== undefined
            ? activeFn.isAsync
            : (!cjsEnabled || sawTopLevelEsm) && !boundTopLevelAwait;
        const yieldIsKeyword = activeFn !== undefined ? activeFn.isGenerator : false;
        const isContextualVarIdent =
          (word === "await" && !awaitIsKeyword) || (word === "yield" && !yieldIsKeyword);
        const isTypeVoid =
          tsEnabled &&
          word === "void" &&
          (inTypeAssertionDepth !== null ||
            (inColonTypeDepth !== null && curDepthAtWord === inColonTypeDepth) ||
            (inTypeAliasDepth !== null && typeAliasSeenEq) ||
            prevSigToken === "as" ||
            prevSigToken === "satisfies");
        const isExportDefault = word === "default" && prevSigToken === "export";

        const topBraceAtWord = braceKindStack[braceKindStack.length - 1];
        const topMhAtWord = memberHeaderStack[memberHeaderStack.length - 1];
        const atDirectMemberDepth =
          topBraceAtWord !== undefined &&
          topMhAtWord !== undefined &&
          topMhAtWord.braceStackIdx === braceKindStack.length - 1 &&
          topBraceAtWord.depth + 1 === curDepthAtWord;

        if (word === "async") {
          asyncInExprPos = isObjectLiteralOpener(prevSigToken) && prevSigToken !== "export-default";
          pendingAsyncArrowIdent = false;
          const afterAsync = skipWsAndCommentsInSource(source, i);
          pendingAsyncBeforeAngle = afterAsync >= 0 && source[afterAsync] === "<";
          if (atDirectMemberDepth && !topMhAtWord.seenParens) {
            const nextChAfterAsync = afterAsync >= 0 ? source[afterAsync] : "";
            if (nextChAfterAsync !== ":" && nextChAfterAsync !== "(") {
              topMhAtWord.isAsync = true;
            }
          }
        } else if (word === "function" || word === "class") {
          const isExprDecl =
            (isObjectLiteralOpener(prevSigToken) && prevSigToken !== "export-default") ||
            (prevSigToken === "async" && asyncInExprPos);
          const isInTypeSig =
            inColonTypeDepth !== null || (inTypeAliasDepth !== null && typeAliasSeenEq);
          if (!isInTypeSig) {
            if (word === "function") {
              fnScopeStack.push({
                isAsync: prevSigToken === "async" && !sawNewlineSinceToken,
                isGenerator: false,
                braceLevel: null,
                conciseDepth: null,
                headerGroupDepth: curDepthAtWord,
                headerParenDepth: 0,
                seenParams: false,
                typeBraceDepth: 0,
                awaitingArrowBody: false,
                isDeclStmt: !isExprDecl,
              });
            } else {
              pendingClassDepth = curDepthAtWord;
            }
          }
          if (isExprDecl) {
            exprDeclHeader = {
              kind: word === "class" ? "class" : "fn",
              parenDepth: 0,
              seenParams: false,
              typeBraceDepth: 0,
            };
          }
          asyncInExprPos = false;
          pendingAsyncArrowIdent = false;
          pendingAsyncBeforeAngle = false;
        } else {
          pendingAsyncArrowIdent = prevSigToken === "async" && !sawNewlineSinceToken;
          pendingAsyncBeforeAngle = false;
          asyncInExprPos = false;
        }
        const isJumpLabel =
          !sawNewlineSinceToken && (prevSigToken === "break" || prevSigToken === "continue");
        identAtStmtStart = atStmtStart && !RESERVED_NON_LABEL_WORDS.has(word);
        prevSigToken = isExportDefault
          ? "export-default"
          : isTypeVoid
            ? "type-void"
            : isJumpLabel
              ? "jump-label"
              : isContextualVarIdent
                ? ".ident"
                : word;
      }
      sawNewlineSinceToken = false;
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
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      continue;
    }

    // Multi-char operators => ++ -- && || ?? ?. ... !== !=
    if (ch === "=" && next === ">") {
      const curArrowDepth = currentTotalDepth();
      const isTypeArrow =
        (inTypeAliasDepth !== null && typeAliasSeenEq) ||
        inTypeAssertionDepth !== null ||
        lastClosedCallAsync?.hadOuterColonType === true;
      if (!isTypeArrow) {
        fnScopeStack.push({
          isAsync: pendingAsyncArrowIdent || lastClosedCallAsync?.isAsync === true,
          isGenerator: false,
          braceLevel: null,
          conciseDepth: curArrowDepth,
          headerGroupDepth: null,
          headerParenDepth: 0,
          seenParams: true,
          typeBraceDepth: 0,
          awaitingArrowBody: true,
          isDeclStmt: false,
        });
      }
      pendingAsyncArrowIdent = false;
      lastClosedCallAsync = null;
      if (!isTypeArrow && inColonTypeDepth !== null && curArrowDepth === inColonTypeDepth) {
        inColonTypeDepth = null;
      }
      prevSigToken = "=>";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i += 2;
      continue;
    }
    const afterDot = source[i + 2];
    if (
      ch === "?" &&
      next === "." &&
      !(afterDot !== undefined && afterDot >= "0" && afterDot <= "9")
    ) {
      prevSigToken = "?.";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i += 2;
      continue;
    }
    if (ch === "!" && next === "=" && source[i + 2] === "=") {
      if (inTypeAssertionDepth !== null && currentTotalDepth() === inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      prevSigToken = "!==";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i += 3;
      continue;
    }
    if (ch === "!" && next === "=") {
      if (inTypeAssertionDepth !== null && currentTotalDepth() === inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      prevSigToken = "!=";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i += 2;
      continue;
    }
    if (ch === "!") {
      // Distinguish prefix logical NOT (`!/re/`, or `s\n!/re/` after ASI) from postfix TS non-null assertion (`a! / b`)
      const isPrefixNot = canStartRegex(prevSigToken) || sawNewlineSinceToken;
      if (
        isPrefixNot &&
        inTypeAssertionDepth !== null &&
        currentTotalDepth() === inTypeAssertionDepth
      ) {
        inTypeAssertionDepth = null;
      }
      prevSigToken = isPrefixNot ? "!" : "nonnull";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i++;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      if (inTypeAssertionDepth !== null && currentTotalDepth() === inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      const isPrefixIncDec = canStartRegex(prevSigToken) || sawNewlineSinceToken;
      prevSigToken = isPrefixIncDec ? "prefix-incdec" : ch + next;
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i += 2;
      continue;
    }
    if (
      (ch === "&" && next === "&") ||
      (ch === "|" && next === "|") ||
      (ch === "?" && next === "?")
    ) {
      if (inTypeAssertionDepth !== null && currentTotalDepth() === inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      prevSigToken = ch + next;
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i += 2;
      continue;
    }
    if (ch === "." && next === "." && source[i + 2] === ".") {
      prevSigToken = "...";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i += 3;
      continue;
    }

    const curDepth = currentTotalDepth();
    const topFnForPunct = fnScopeStack[fnScopeStack.length - 1];
    if (topFnForPunct?.awaitingArrowBody) {
      topFnForPunct.awaitingArrowBody = false;
    }
    if (
      ch === "*" &&
      prevSigToken === "function" &&
      topFnForPunct !== undefined &&
      topFnForPunct.braceLevel === null &&
      !topFnForPunct.seenParams
    ) {
      topFnForPunct.isGenerator = true;
    }
    for (const closeIdx of typeArgCloseIndices) {
      if (closeIdx < i) typeArgCloseIndices.delete(closeIdx);
    }
    for (const closeIdx of typeCastCloseIndices) {
      if (closeIdx < i) typeCastCloseIndices.delete(closeIdx);
    }
    if (varDeclDepth !== null && curDepth === varDeclDepth) {
      if (ch === ";") {
        varDeclDepth = null;
      } else if (
        ch === "," &&
        typeArgCloseIndices.size === 0 &&
        typeCastCloseIndices.size === 0 &&
        inColonTypeDepth === null &&
        inTypeAssertionDepth === null
      ) {
        varDeclaratorState = "awaiting-name";
      } else if (
        ch === "=" &&
        next !== "=" &&
        next !== ">" &&
        typeArgCloseIndices.size === 0 &&
        typeCastCloseIndices.size === 0
      ) {
        varDeclaratorState = "in-init";
      } else if (!(tsEnabled && ch === ":" && varDeclaratorState === "after-name")) {
        if (varDeclaratorState === "after-name" && inColonTypeDepth === null) {
          varDeclDepth = null;
        }
      }
    }
    if (ch === ";" || ch === ",") {
      while (fnScopeStack.length > 0) {
        const tf = fnScopeStack[fnScopeStack.length - 1];
        if (
          tf !== undefined &&
          ((tf.conciseDepth !== null && !tf.awaitingArrowBody && curDepth <= tf.conciseDepth) ||
            (ch === ";" && tf.braceLevel === null && tf.headerGroupDepth === curDepth))
        ) {
          fnScopeStack.pop();
        } else {
          break;
        }
      }
      lastClosedCallAsync = null;
      pendingAsyncArrowIdent = false;
      if (ch === ";" && pendingClassDepth === curDepth) {
        pendingClassDepth = null;
      }
      if (ch === ";" && inImportEqualsDepth === curDepth) {
        inImportEqualsDepth = null;
        importEqualsSeenEq = false;
      }
    }
    if (
      inImportEqualsDepth !== null &&
      curDepth === inImportEqualsDepth &&
      ch === "=" &&
      next !== "=" &&
      next !== ">"
    ) {
      importEqualsSeenEq = true;
    }
    const topBraceForPunct = braceKindStack[braceKindStack.length - 1];
    const topMhForPunct = memberHeaderStack[memberHeaderStack.length - 1];
    if (
      topBraceForPunct !== undefined &&
      topMhForPunct !== undefined &&
      topMhForPunct.braceStackIdx === braceKindStack.length - 1 &&
      topBraceForPunct.depth + 1 === curDepth
    ) {
      if (ch === "*" && !topMhForPunct.seenParens) {
        topMhForPunct.isGenerator = true;
      } else if (ch === "," || ch === ";" || (ch === "=" && next !== "=")) {
        topMhForPunct.isAsync = false;
        topMhForPunct.isGenerator = false;
        topMhForPunct.seenParens = false;
      }
    }
    if (
      inTypeAssertionDepth !== null &&
      curDepth === inTypeAssertionDepth &&
      typeArgCloseIndices.size === 0 &&
      ";,/*%+=".includes(ch)
    ) {
      inTypeAssertionDepth = null;
    }
    if (
      inColonTypeDepth !== null &&
      curDepth === inColonTypeDepth &&
      typeArgCloseIndices.size === 0 &&
      ";,=".includes(ch)
    ) {
      inColonTypeDepth = null;
    }
    if (inTypeAliasDepth !== null && curDepth === inTypeAliasDepth && typeAliasAngleDepth === 0) {
      if (ch === ";") {
        inTypeAliasDepth = null;
        typeAliasSeenEq = false;
      } else if (ch === "=" && next !== "=") {
        typeAliasSeenEq = true;
      }
    }

    if (ch === "[") {
      bracketNestingDepth++;
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase) topCase.groupDepth++;
    } else if (ch === "]") {
      if (bracketNestingDepth > 0) bracketNestingDepth--;
      const depthAfterBracket = currentTotalDepth();
      while (fnScopeStack.length > 0) {
        const tf = fnScopeStack[fnScopeStack.length - 1];
        if (
          tf !== undefined &&
          tf.conciseDepth !== null &&
          !tf.awaitingArrowBody &&
          depthAfterBracket < tf.conciseDepth
        ) {
          fnScopeStack.pop();
        } else {
          break;
        }
      }
      if (inTypeAssertionDepth !== null && depthAfterBracket < inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      if (inColonTypeDepth !== null && depthAfterBracket < inColonTypeDepth) {
        inColonTypeDepth = null;
      }
      if (inTypeAliasDepth !== null && depthAfterBracket < inTypeAliasDepth) {
        inTypeAliasDepth = null;
        typeAliasSeenEq = false;
        typeAliasAngleDepth = 0;
      }
      if (varDeclDepth !== null) {
        if (depthAfterBracket < varDeclDepth) {
          varDeclDepth = null;
        } else if (depthAfterBracket === varDeclDepth && varDeclaratorState === "awaiting-name") {
          varDeclaratorState = "after-name";
        }
      }
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase && topCase.groupDepth > 0) topCase.groupDepth--;
    } else if (ch === "?") {
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase && topCase.groupDepth === 0) topCase.ternaryDepth++;
      if (!tsEnabled || (source[i + 1] ?? "") !== ":") {
        ternaryQuestionDepth++;
      }
    } else if (ch === ":") {
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase && topCase.groupDepth === 0) {
        if (topCase.ternaryDepth > 0) {
          topCase.ternaryDepth--;
          prevSigToken = ":";
        } else {
          caseColonStack.pop();
          prevSigToken = "case-colon";
        }
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        i++;
        continue;
      }
      const inStmtBlock =
        parenRegexStack.length === 0 &&
        (braceRegexStack.length === 0 || braceRegexStack[braceRegexStack.length - 1] === true);
      if (prevSigToken === "default" && inStmtBlock) {
        prevSigToken = "case-colon";
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        i++;
        continue;
      }
      if (identAtStmtStart) {
        prevSigToken = "label-colon";
        identAtStmtStart = false;
        sawNewlineSinceToken = false;
        i++;
        continue;
      }
      if (ternaryQuestionDepth > 0) {
        ternaryQuestionDepth--;
      } else if (tsEnabled) {
        const topBraceAtColon = braceKindStack[braceKindStack.length - 1];
        const inObjLiteral =
          topBraceAtColon !== undefined &&
          topBraceAtColon.kind === "obj" &&
          topBraceAtColon.depth + 1 === curDepth;
        if (!inObjLiteral && (inColonTypeDepth === null || curDepth < inColonTypeDepth)) {
          inColonTypeDepth = curDepth;
        }
      }
    }

    prevSigToken = ch;
    identAtStmtStart = false;
    sawNewlineSinceToken = false;
    i++;
  }

  if (scopeStack.length > 0) {
    return {
      ok: false,
      code: out.join(""),
      spans,
      stringLiterals,
      error: "unterminated template or JSX expression block",
    };
  }

  return {
    ok: true,
    code: out.join(""),
    spans,
    stringLiterals,
  };
}
