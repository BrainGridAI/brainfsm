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
  "case",
  "case-colon",
  "label-colon",
  "default",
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
const UNICODE_ID_PART_RE = /^[\p{ID_Continue}$]$/u;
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
    prevToken === "type-cast"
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
  return "([{:;,=?!~&|^+-*%<>".includes(lastChar);
}

export interface LexOptions {
  readonly jsx?: boolean | undefined;
  readonly htmlComments?: boolean | undefined;
  readonly ts?: boolean | undefined;
}

const EXPRESSION_BRACE_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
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
]);

function isObjectLiteralOpener(prevToken: string): boolean {
  if (
    prevToken === "" ||
    prevToken === ";" ||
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
  return "([,:;=?!~&|^+-*%".includes(lastChar);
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
      return { text: "\0", nextIdx: backslashIdx + 2 };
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

function skipTemplateInScan(source: string, backtickIdx: number): number {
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
      i += 2;
      let bd = 1;
      while (i < n && bd > 0) {
        const tc = source[i] ?? "";
        if (tc === "'" || tc === '"') {
          const q = tc;
          i++;
          while (i < n && source[i] !== q) {
            if (source[i] === "\\") i++;
            i++;
          }
          i++;
          continue;
        }
        if (tc === "`") {
          i = skipTemplateInScan(source, i);
          continue;
        }
        if (tc === "/" && source[i + 1] === "/") {
          i += 2;
          while (i < n && !isEcmaLineTerminator(source[i] ?? "")) i++;
          continue;
        }
        if (tc === "/" && source[i + 1] === "*") {
          const endBlock = source.indexOf("*/", i + 2);
          i = endBlock === -1 ? n : endBlock + 2;
          continue;
        }
        if (tc === "{") bd++;
        else if (tc === "}") bd--;
        i++;
      }
      continue;
    }
    i++;
  }
  return n;
}

function hasMatchingJsxCloseTag(source: string, fromIdx: number, tagName: string): boolean {
  const closeNeedle = `</${tagName}>`;
  const n = source.length;
  let i = fromIdx;
  let exprBraceDepth = 0;
  while (i < n) {
    const c = source[i] ?? "";
    if (exprBraceDepth === 0) {
      if (source.startsWith(closeNeedle, i)) return true;
      if (c === "{") {
        exprBraceDepth = 1;
      }
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      i++;
      while (i < n && source[i] !== q) {
        if (source[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (c === "`") {
      i = skipTemplateInScan(source, i);
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && !isEcmaLineTerminator(source[i] ?? "")) i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const endBlock = source.indexOf("*/", i + 2);
      if (endBlock === -1) return false;
      i = endBlock + 2;
      continue;
    }
    if (c === "{") exprBraceDepth++;
    else if (c === "}") exprBraceDepth--;
    i++;
  }
  return false;
}

function findJsxOpeningTagEnd(
  source: string,
  ltIndex: number,
): { nameEnd: number; tagName: string } | null {
  const n = source.length;
  let i = ltIndex + 1;
  if (i >= n) return null;

  if (source[i] === ">") {
    if (hasMatchingJsxCloseTag(source, i + 1, "")) {
      return { nameEnd: i, tagName: "" };
    }
    return null;
  }

  const firstCp = readCodePoint(source, i);
  if (!isIdentStart(firstCp)) return null;
  const nameStart = i;
  i += firstCp.length;
  while (i < n) {
    const cp = readCodePoint(source, i);
    if (isIdentPart(cp) || cp === "." || cp === "-") {
      i += cp.length;
    } else {
      break;
    }
  }
  const nameEnd = i;
  const tagName = source.slice(nameStart, nameEnd);

  // Reject TypeScript `.tsx` generic type parameter lists: `<T,>(...)`, `<T = U>(...)`, `<T extends U>(...)`
  let ws = i;
  while (ws < n && isEcmaWhitespace(source[ws] ?? "")) ws++;
  const afterTagChar = source[ws] ?? "";
  if (afterTagChar === "," || afterTagChar === "=") return null;
  if (source.startsWith("extends", ws) && !isIdentPart(readCodePoint(source, ws + 7))) {
    let afterExt = ws + 7;
    while (afterExt < n && isEcmaWhitespace(source[afterExt] ?? "")) afterExt++;
    const extNext = source[afterExt] ?? "";
    if (extNext !== "=" && extNext !== ">" && extNext !== "/") {
      return null;
    }
  }

  let braceDepth = 0;
  while (i < n) {
    const ch = source[i] ?? "";
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      // JSX attribute strings (braceDepth === 0) have no backslash escapes; JS expressions inside {...} do
      while (i < n && source[i] !== quote) {
        if (braceDepth > 0 && source[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (braceDepth > 0) {
      if (ch === "`") {
        i = skipTemplateInScan(source, i);
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < n && !isEcmaLineTerminator(source[i] ?? "")) i++;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        const endBlock = source.indexOf("*/", i + 2);
        if (endBlock === -1) return null;
        i = endBlock + 2;
        continue;
      }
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
        return { nameEnd, tagName };
      }
      if (ch === ">") {
        if (source[i - 1] === "=") return null;
        if (hasMatchingJsxCloseTag(source, i + 1, tagName)) {
          return { nameEnd, tagName };
        }
        return null;
      }
      if (ch === "<" || ch === ";") {
        return null;
      }
    }
    i++;
  }

  return null;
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
  | { kind: "template"; braceDepth: number }
  | { kind: "jsx-tag"; tagName: string; attrBraceDepth: number }
  | { kind: "jsx-children"; tagName: string; exprBraceDepth: number };

export function lexTypeScriptNonCode(source: string, options?: LexOptions): LexResult {
  const jsxEnabled = options?.jsx ?? true;
  const htmlCommentsEnabled = options?.htmlComments ?? true;
  const tsEnabled = options?.ts ?? true;
  const n = source.length;
  const out = source.split("");
  const spans: LexedSpan[] = [];
  const stringLiterals = new Map<number, string>();
  const typeCastCloseIndices = new Set<number>();
  const typeArgCloseIndices = new Set<number>();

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
      if (isEcmaWhitespace(c)) {
        i++;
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
        out[i] = "(";
        parenForHeaderStack.push(false);
        parenRegexStack.push(false);
        prevSigToken = "(";
        i++;
        continue;
      }
      if (c === "/" && source[i + 1] === ">") {
        spans.push({ kind: "jsx-text", start: i, end: i + 2 });
        blankRange(i, i + 2);
        scopeStack.pop();
        prevSigToken = ")";
        i += 2;
        continue;
      }
      if (c === ">") {
        spans.push({ kind: "jsx-text", start: i, end: i + 1 });
        blankRange(i, i + 1);
        scopeStack[scopeStack.length - 1] = {
          kind: "jsx-children",
          tagName: topFrame.tagName,
          exprBraceDepth: 0,
        };
        i++;
        continue;
      }
      const attrStart = i;
      while (
        i < n &&
        !isEcmaWhitespace(source[i] ?? "") &&
        source[i] !== '"' &&
        source[i] !== "'" &&
        source[i] !== "{" &&
        source[i] !== ">" &&
        !(source[i] === "/" && source[i + 1] === ">")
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
        out[i] = " ";
        prevSigToken = "{";
        i++;
        continue;
      }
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
        scopeStack.pop();
        prevSigToken = ")";
        i = closeEnd + 1;
        continue;
      }
      const nestedJsx = findJsxOpeningTagEnd(source, i);
      if (nestedJsx) {
        spans.push({ kind: "jsx-text", start: i, end: nestedJsx.nameEnd });
        blankRange(i, nestedJsx.nameEnd);
        scopeStack.push({ kind: "jsx-tag", tagName: nestedJsx.tagName, attrBraceDepth: 0 });
        i = nestedJsx.nameEnd;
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
      prevSigToken = '""';
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      continue;
    }

    // Template literal `...`
    if (ch === "`") {
      const start = i;
      i++;
      let decoded = "";
      let closedOrExpr = false;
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
          scopeStack.push({ kind: "template", braceDepth: 0 });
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
      if (exprDeclHeader?.kind === "fn" && !exprDeclHeader.seenParams) {
        exprDeclHeader.parenDepth++;
      }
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
      const depthAfterParen = currentTotalDepth();
      if (inTypeAssertionDepth !== null && depthAfterParen < inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      if (inColonTypeDepth !== null && depthAfterParen < inColonTypeDepth) {
        inColonTypeDepth = null;
      }
      prevSigToken = regexAfter ? "()regex" : ")";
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
      let allowRegexAfterBrace = !isObjectLiteralOpener(prevSigToken);
      if (exprDeclHeader !== null) {
        if (exprDeclHeader.kind === "class") {
          allowRegexAfterBrace = false;
          exprDeclHeader = null;
        } else if (exprDeclHeader.seenParams) {
          if (
            exprDeclHeader.typeBraceDepth > 0 ||
            prevSigToken === ":" ||
            prevSigToken === "|" ||
            prevSigToken === "&"
          ) {
            exprDeclHeader.typeBraceDepth++;
          } else {
            allowRegexAfterBrace = false;
            exprDeclHeader = null;
          }
        }
      }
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
              scopeStack.push({ kind: "template", braceDepth: 0 });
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
          parenForHeaderStack.pop();
          parenRegexStack.pop();
          out[i] = ")";
          prevSigToken = ")";
          i++;
          continue;
        }
      } else if (topFrame?.kind === "jsx-children" && topFrame.exprBraceDepth > 0) {
        topFrame.exprBraceDepth--;
        if (topFrame.exprBraceDepth === 0) {
          // JSX child `{` did not push onto braceRegexStack, so do not pop braceRegexStack here
          out[i] = " ";
          i++;
          continue;
        }
      }

      const regexAfterBrace = braceRegexStack.pop() ?? false;
      const depthAfterBrace = currentTotalDepth();
      if (inTypeAssertionDepth !== null && depthAfterBrace < inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      if (inColonTypeDepth !== null && depthAfterBrace <= inColonTypeDepth) {
        inColonTypeDepth = null;
      }
      prevSigToken = regexAfterBrace ? "{}regex" : "}";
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
      const jsxOpen = findJsxOpeningTagEnd(source, i);
      if (jsxOpen) {
        spans.push({ kind: "jsx-text", start: i, end: jsxOpen.nameEnd });
        blankRange(i, jsxOpen.nameEnd);
        out[i] = "0";
        scopeStack.push({ kind: "jsx-tag", tagName: jsxOpen.tagName, attrBraceDepth: 0 });
        i = jsxOpen.nameEnd;
        prevSigToken = "0";
        continue;
      }
    }

    // TypeScript `<Type>expr` prefix assertion and `expr<TypeArgs>` / `as N<0>` angle-bracket tracking
    if (tsEnabled && ch === "<") {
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
          inTypeAssertionDepth !== null || inColonTypeDepth !== null,
        );
        if (closeTypeArg !== null) {
          typeArgCloseIndices.add(closeTypeArg);
        }
      }
    }

    if (tsEnabled && ch === ">") {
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
      // Property access (`o.of`, `o.return`, `stats.new`, `o?.in`) is never a keyword;
      // `of` is only a regex-preceding keyword at the top level of a `for (...)` header.
      if (prevSigToken === "." || prevSigToken === "?.") {
        asyncInExprPos = false;
        identAtStmtStart = false;
        prevSigToken = ".prop";
      } else if (word === "await" && prevSigToken === "for") {
        asyncInExprPos = false;
        identAtStmtStart = false;
        prevSigToken = "for-await";
      } else if (word === "of" && parenForHeaderStack[parenForHeaderStack.length - 1] === true) {
        asyncInExprPos = false;
        identAtStmtStart = false;
        prevSigToken = "for-of";
      } else {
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

        if (word === "case") {
          caseColonStack.push({ groupDepth: 0, ternaryDepth: 0 });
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
          inTypeAssertionDepth = currentTotalDepth();
        }
        const isTypeVoid =
          tsEnabled &&
          word === "void" &&
          (inTypeAssertionDepth !== null || prevSigToken === "as" || prevSigToken === "satisfies");
        if (word === "async") {
          asyncInExprPos = isObjectLiteralOpener(prevSigToken);
        } else if (word === "function" || word === "class") {
          const isExprDecl =
            isObjectLiteralOpener(prevSigToken) || (prevSigToken === "async" && asyncInExprPos);
          if (isExprDecl) {
            exprDeclHeader = {
              kind: word === "class" ? "class" : "fn",
              parenDepth: 0,
              seenParams: false,
              typeBraceDepth: 0,
            };
          }
          asyncInExprPos = false;
        } else {
          asyncInExprPos = false;
        }
        identAtStmtStart = atStmtStart && !RESERVED_NON_LABEL_WORDS.has(word);
        prevSigToken = isTypeVoid ? "type-void" : word;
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
      if (inColonTypeDepth !== null && currentTotalDepth() === inColonTypeDepth) {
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
      // Distinguish prefix logical NOT (`!/re/`) from postfix TS non-null assertion (`a! / b`)
      prevSigToken = canStartRegex(prevSigToken) ? "!" : "nonnull";
      identAtStmtStart = false;
      sawNewlineSinceToken = false;
      i++;
      continue;
    }
    if (
      (ch === "+" && next === "+") ||
      (ch === "-" && next === "-") ||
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
    if (
      inTypeAssertionDepth !== null &&
      curDepth === inTypeAssertionDepth &&
      ";,/*%+=".includes(ch)
    ) {
      inTypeAssertionDepth = null;
    }
    if (inColonTypeDepth !== null && curDepth === inColonTypeDepth && ";,=".includes(ch)) {
      inColonTypeDepth = null;
    }

    if (ch === "[") {
      bracketNestingDepth++;
      const topCase = caseColonStack[caseColonStack.length - 1];
      if (topCase) topCase.groupDepth++;
    } else if (ch === "]") {
      if (bracketNestingDepth > 0) bracketNestingDepth--;
      const depthAfterBracket = currentTotalDepth();
      if (inTypeAssertionDepth !== null && depthAfterBracket < inTypeAssertionDepth) {
        inTypeAssertionDepth = null;
      }
      if (inColonTypeDepth !== null && depthAfterBracket < inColonTypeDepth) {
        inColonTypeDepth = null;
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
        const inObjLiteral =
          parenRegexStack.length === 0 &&
          braceRegexStack.length > 0 &&
          braceRegexStack[braceRegexStack.length - 1] === false;
        if (!inObjLiteral) {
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
