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
  "else",
  "do",
]);

const PAREN_REGEX_KEYWORDS = new Set(["if", "while", "for", "with"]);

export function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

export function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function canStartRegex(prevToken: string): boolean {
  if (prevToken === "" || prevToken === "()regex" || prevToken === "{}regex") return true;
  if (REGEX_PRECEDING_KEYWORDS.has(prevToken)) return true;
  if (prevToken === "++" || prevToken === "--") return false;
  const lastChar = prevToken[prevToken.length - 1] ?? "";
  return "([{:;,=?!~&|^+-*%<>".includes(lastChar);
}

function isObjectLiteralOpener(prevToken: string): boolean {
  if (prevToken === "" || prevToken === ";" || prevToken === "()regex" || prevToken === "{}regex") {
    return false;
  }
  if (
    prevToken === "else" ||
    prevToken === "do" ||
    prevToken === "try" ||
    prevToken === "finally"
  ) {
    return false;
  }
  if (prevToken === ")" || prevToken === "{" || prevToken === "}") {
    return false;
  }
  return (
    prevToken === "=" ||
    prevToken === ":" ||
    prevToken === "(" ||
    prevToken === "[" ||
    prevToken === "," ||
    prevToken === "return" ||
    prevToken === "=>" ||
    prevToken === "?" ||
    prevToken === "&&" ||
    prevToken === "||" ||
    prevToken === "??"
  );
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
      if (esc === "\n") return { text: "", nextIdx: backslashIdx + 2 };
      if (esc === "\r") {
        const step = source[backslashIdx + 2] === "\n" ? 3 : 2;
        return { text: "", nextIdx: backslashIdx + step };
      }
      return { text: esc, nextIdx: backslashIdx + 2 };
  }
}

function findJsxOpeningTagEnd(
  source: string,
  ltIndex: number,
): { tagEnd: number; tagName: string } | null {
  const n = source.length;
  let i = ltIndex + 1;
  if (i >= n) return null;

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
        return null;
      }
      if (ch === ">") {
        if (source[i - 1] === "=") return null;
        const closeNeedle = `</${tagName}>`;
        if (source.indexOf(closeNeedle, i + 1) !== -1) {
          return { tagEnd: i, tagName };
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

type ScopeFrame =
  | { kind: "template"; braceDepth: number }
  | { kind: "jsx-children"; tagName: string; exprBraceDepth: number };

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
  const scopeStack: ScopeFrame[] = [];
  const parenRegexStack: boolean[] = [];
  const braceRegexStack: boolean[] = [];

  let i = 0;
  while (i < n) {
    const topFrame = scopeStack[scopeStack.length - 1];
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
        spans.push({ kind: "jsx-text", start: i, end: nestedJsx.tagEnd + 1 });
        blankRange(i, nestedJsx.tagEnd + 1);
        scopeStack.push({ kind: "jsx-children", tagName: nestedJsx.tagName, exprBraceDepth: 0 });
        i = nestedJsx.tagEnd + 1;
        continue;
      }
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

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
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

    // Track '(' and ')' for `if (...) /regex/` grammar
    if (ch === "(") {
      parenRegexStack.push(PAREN_REGEX_KEYWORDS.has(prevSigToken));
      prevSigToken = "(";
      i++;
      continue;
    }

    if (ch === ")") {
      const regexAfter = parenRegexStack.pop() ?? false;
      prevSigToken = regexAfter ? "()regex" : ")";
      i++;
      continue;
    }

    // Innermost lexical scope wins for '{' and '}'
    if (ch === "{") {
      if (topFrame?.kind === "template") {
        topFrame.braceDepth++;
      } else if (topFrame?.kind === "jsx-children" && topFrame.exprBraceDepth > 0) {
        topFrame.exprBraceDepth++;
      }
      braceRegexStack.push(!isObjectLiteralOpener(prevSigToken));
      prevSigToken = "{";
      i++;
      continue;
    }

    if (ch === "}") {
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
              i += 2;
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
      } else if (topFrame?.kind === "jsx-children" && topFrame.exprBraceDepth > 0) {
        topFrame.exprBraceDepth--;
        if (topFrame.exprBraceDepth === 0) {
          braceRegexStack.pop();
          out[i] = " ";
          i++;
          continue;
        }
      }

      const regexAfterBrace = braceRegexStack.pop() ?? false;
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
        scopeStack.push({ kind: "jsx-children", tagName: jsxOpen.tagName, exprBraceDepth: 0 });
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

    // Multi-char operators => ++ -- && || ?? ...
    if (ch === "=" && next === ">") {
      prevSigToken = "=>";
      i += 2;
      continue;
    }
    if (
      (ch === "+" && next === "+") ||
      (ch === "-" && next === "-") ||
      (ch === "&" && next === "&") ||
      (ch === "|" && next === "|") ||
      (ch === "?" && next === "?")
    ) {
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
