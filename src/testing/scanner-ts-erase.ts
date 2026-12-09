/**
 * Runtime readings of one source file for the correlation scanner.
 *
 * The scanner audits runtime code. A TypeScript or JSX source is not runtime code: a build step or
 * a loader turns it into JavaScript first, and the scanner must audit that JavaScript. A
 * token-level guess at which tokens survive is unsound: every round of adversarial review found a
 * new shape where runtime code was read as a type and skipped (FSM-1 r60 to r75). So the scanner
 * no longer guesses. TypeScript's own compiler produces each JavaScript a runtime can execute (a
 * "reading"), and the scanner audits every reading with its JavaScript rules.
 *
 * Readings per file (extension case matters, because Node picks its loader by exact extension):
 * - `.ts`, `.mts`, `.cts`: the type-erased JavaScript.
 * - `.tsx`: the classic JSX transform (honors `@jsx`, so tag names and factories become calls)
 *   and the automatic JSX transform (honors `@jsxImportSource`, so the runtime import is visible).
 * - `.jsx`, and `.js`/`.mjs`/`.cjs` that contain JSX: the raw source plus both JSX transforms,
 *   because bundlers compile JSX in those files.
 * - A TypeScript extension that is not lowercase (`h.TS`): also the raw source as JavaScript,
 *   because Node runs it without type stripping.
 *
 * `typescript` is an optional peer of `brainfsm`. It is required to scan TypeScript and `.jsx`
 * files; without it those files fail closed.
 */

interface TsDiagnosticLike {
  readonly messageText: unknown;
}

interface TsTranspileOutputLike {
  readonly outputText: string;
  readonly diagnostics?: readonly TsDiagnosticLike[];
}

interface TsModuleLike {
  readonly version: string;
  readonly transpileModule: (
    input: string,
    options: {
      readonly compilerOptions: Record<string, unknown>;
      readonly fileName: string;
      readonly reportDiagnostics: boolean;
    },
  ) => TsTranspileOutputLike;
  readonly ModuleKind: { readonly Preserve?: number };
  readonly ScriptTarget: { readonly ESNext: number };
  readonly JsxEmit: {
    readonly Preserve: number;
    readonly React: number;
    readonly ReactJSX?: number;
    readonly ReactJSXDev?: number;
  };
}

import { lexTypeScriptNonCode } from "./lex.js";
import type { JsxConfigOptions } from "./scanner-tsconfig.js";

type RequireLike = (id: string) => unknown;

let cachedTs: TsModuleLike | null = null;
let registeredCreateRequire: ((from: string) => RequireLike) | undefined;
const typeScriptSearchDirs: string[] = [];
const triedTypeScriptDirs = new Set<string>();

/**
 * Adds a directory (a scanned root) from which the optional `typescript` peer is resolved, besides
 * the working directory. A directory scan also passes Node's own `createRequire`, which works on
 * every Node 22 release, while `process.getBuiltinModule` needs Node 22.3.
 */
export function registerTypeScriptSearchDir(
  dir: string,
  createRequire?: (from: string) => RequireLike,
): void {
  if (createRequire !== undefined) registeredCreateRequire = createRequire;
  if (!typeScriptSearchDirs.includes(dir)) typeScriptSearchDirs.push(dir);
}

function loadTypeScript(): TsModuleLike | null {
  if (cachedTs !== null) return cachedTs;
  const proc = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown; cwd?: () => string } }
  ).process;
  const moduleApi = proc?.getBuiltinModule?.("node:module") as
    | { createRequire?: (from: string) => RequireLike }
    | undefined;
  const createRequire = moduleApi?.createRequire ?? registeredCreateRequire;
  if (!createRequire) return null;
  const cwd = proc?.cwd?.();
  const dirs = typeof cwd === "string" ? [cwd, ...typeScriptSearchDirs] : typeScriptSearchDirs;
  for (const dir of dirs) {
    if (triedTypeScriptDirs.has(dir)) continue;
    triedTypeScriptDirs.add(dir);
    try {
      const req = createRequire(`${dir.replace(/[\\/]+$/, "")}/__brainfsm_scanner__.cjs`);
      const mod = req("typescript") as Partial<TsModuleLike> | undefined;
      if (
        mod &&
        typeof mod.transpileModule === "function" &&
        typeof mod.ModuleKind?.Preserve === "number" &&
        typeof mod.ScriptTarget?.ESNext === "number" &&
        typeof mod.JsxEmit?.Preserve === "number" &&
        typeof mod.JsxEmit?.React === "number" &&
        typeof mod.JsxEmit?.ReactJSX === "number" &&
        typeof mod.JsxEmit?.ReactJSXDev === "number"
      ) {
        cachedTs = mod as TsModuleLike;
        return cachedTs;
      }
    } catch {
      // not resolvable from this directory
    }
  }
  return null;
}

const TS_EXT_RE = /\.(?:[cm]?ts|tsx)$/i;
const EXACT_TS_EXT_RE = /\.(?:[cm]?ts|tsx)$/;
const JSX_EXT_RE = /\.jsx$/i;
const JS_EXT_RE = /\.[cm]?js$/i;

/** True for every file whose readings differ from its raw source text. */
export function needsRuntimeReadings(file: string, source: string): boolean {
  return (
    TS_EXT_RE.test(file) || JSX_EXT_RE.test(file) || (JS_EXT_RE.test(file) && source.includes("<"))
  );
}

export interface RuntimeReading {
  /** A name with a lowercase JavaScript extension that the JavaScript rules key on. */
  readonly file: string;
  readonly source: string;
}

export type RuntimeReadingsResult =
  | { readonly ok: true; readonly readings: readonly RuntimeReading[] }
  | { readonly ok: false; readonly reason: string };

const BASE_OPTIONS: Readonly<Record<string, unknown>> = {
  isolatedModules: true,
  verbatimModuleSyntax: true,
  useDefineForClassFields: true,
  experimentalDecorators: false,
  removeComments: true,
  sourceMap: false,
  inlineSourceMap: false,
  noEmitHelpers: true,
  importHelpers: false,
};

function transpile(
  ts: TsModuleLike,
  tsFileName: string,
  source: string,
  jsx: number,
  extra: Readonly<Record<string, string>> = {},
): TsTranspileOutputLike | null {
  try {
    return ts.transpileModule(source, {
      fileName: tsFileName,
      reportDiagnostics: true,
      compilerOptions: {
        ...BASE_OPTIONS,
        ...extra,
        module: ts.ModuleKind.Preserve,
        target: ts.ScriptTarget.ESNext,
        jsx,
      },
    });
  } catch {
    return null;
  }
}

/** Replace the extension of `file` with `ext`, keeping the rest of the path. */
function withExt(file: string, re: RegExp, ext: string): string {
  return file.replace(re, ext);
}

function jsTwinOf(file: string): string {
  if (/\.mts$/i.test(file)) return withExt(file, /\.mts$/i, ".mjs");
  if (/\.cts$/i.test(file)) return withExt(file, /\.cts$/i, ".cjs");
  if (/\.tsx$/i.test(file)) return withExt(file, /\.tsx$/i, ".js");
  return withExt(file, /\.ts$/i, ".js");
}

/** Any JSX pragma. esbuild and Babel read pragmas from every comment; TypeScript only from the first. */
const JSX_PRAGMA_RE = /@jsx(?:Frag|ImportSource|Runtime)?(?![\w$-])/;

/**
 * The JSX transforms a build tool can apply: classic (default factory, or each `jsxFactory` and
 * `jsxFragmentFactory` from the config chain) and automatic in production and development form
 * (default import source, or each `jsxImportSource`). Returns null when a transform throws.
 */
function jsxTransformReadings(
  ts: TsModuleLike,
  tsFileName: string,
  source: string,
  outName: string,
  jsxConfig: JsxConfigOptions | undefined,
): RuntimeReading[] | null {
  const automaticModes = [
    ts.JsxEmit.ReactJSX ?? ts.JsxEmit.React,
    ts.JsxEmit.ReactJSXDev ?? ts.JsxEmit.React,
  ];
  const variants: (readonly [number, Readonly<Record<string, string>>])[] = [
    [ts.JsxEmit.React, {}],
  ];
  for (const mode of automaticModes) variants.push([mode, {}]);
  const fragments = jsxConfig?.fragmentFactories ?? [];
  // esbuild applies a lone `jsxFragmentFactory` with the default factory.
  for (const fragment of fragments) {
    variants.push([
      ts.JsxEmit.React,
      { jsxFactory: "React.createElement", jsxFragmentFactory: fragment },
    ]);
  }
  for (const factory of jsxConfig?.factories ?? []) {
    variants.push([ts.JsxEmit.React, { jsxFactory: factory }]);
    for (const fragment of fragments) {
      variants.push([ts.JsxEmit.React, { jsxFactory: factory, jsxFragmentFactory: fragment }]);
    }
  }
  for (const importSource of jsxConfig?.importSources ?? []) {
    for (const mode of automaticModes) variants.push([mode, { jsxImportSource: importSource }]);
  }
  const readings: RuntimeReading[] = [];
  for (const [mode, extra] of variants) {
    const out = transpile(ts, tsFileName, source, mode, extra);
    if (!out) return null;
    // Identical outputs are one runtime reading; the first (classic) reading always stays.
    if (!readings.some((r) => r.source === out.outputText)) {
      readings.push({ file: outName, source: out.outputText });
    }
  }
  return readings;
}

interface TsCommentNodeLike {
  readonly kind: number;
  readonly pos: number;
  readonly end: number;
  getChildren(sf: unknown): readonly TsCommentNodeLike[];
}

/**
 * True when a comment of `source` holds a JSX pragma. esbuild and Babel read pragmas from every
 * comment, so each comment is checked; strings, templates and JSX text are not comments. Every
 * comment is leading trivia of some token, so the leading trivia of each leaf token is read.
 * Fail-closed: a parser failure counts as a pragma.
 */
function hasJsxPragmaComment(ts: TsModuleLike, fileName: string, source: string): boolean {
  if (!JSX_PRAGMA_RE.test(source)) return false;
  const api = ts as unknown as {
    createSourceFile?: (f: string, t: string, target: number, setParents: boolean) => unknown;
    getLeadingCommentRanges?: (
      text: string,
      pos: number,
    ) => readonly { readonly pos: number; readonly end: number }[] | undefined;
    getTrailingCommentRanges?: (
      text: string,
      pos: number,
    ) => readonly { readonly pos: number; readonly end: number }[] | undefined;
    SyntaxKind?: { readonly JsxText?: number };
  };
  const jsxTextKind = api.SyntaxKind?.JsxText;
  if (!api.createSourceFile || !api.getLeadingCommentRanges || jsxTextKind === undefined) {
    return true;
  }
  const getLeading = api.getLeadingCommentRanges;
  const getTrailing = api.getTrailingCommentRanges;
  if (!getTrailing) return true;
  try {
    const sf = api.createSourceFile(
      fileName,
      source,
      ts.ScriptTarget.ESNext,
      true,
    ) as TsCommentNodeLike;
    // Every comment is leading trivia of the next token or trailing trivia of the previous one.
    // JSX text is not trivia, so ranges that start inside it are dropped.
    const jsxTextSpans: (readonly [number, number])[] = [];
    const leaves: TsCommentNodeLike[] = [];
    const stack: TsCommentNodeLike[] = [sf];
    while (stack.length > 0) {
      const node = stack.pop() as TsCommentNodeLike;
      const children = node.getChildren(sf);
      if (children.length > 0) {
        for (const child of children) stack.push(child);
      } else if (node.kind === jsxTextKind) {
        jsxTextSpans.push([node.pos, node.end]);
      } else {
        leaves.push(node);
      }
    }
    // JSX text spans never overlap, so after sorting one binary search answers each range.
    jsxTextSpans.sort((a, b) => a[0] - b[0]);
    const inJsxText = (pos: number): boolean => {
      let lo = 0;
      let hi = jsxTextSpans.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const span = jsxTextSpans[mid] as readonly [number, number];
        if (pos < span[0]) hi = mid - 1;
        else if (pos >= span[1]) lo = mid + 1;
        else return true;
      }
      return false;
    };
    const seen = new Set<number>();
    for (const leaf of leaves) {
      for (const range of [
        ...(getLeading(source, leaf.pos) ?? []),
        ...(getTrailing(source, leaf.end) ?? []),
      ]) {
        if (seen.has(range.pos) || inJsxText(range.pos)) continue;
        seen.add(range.pos);
        if (JSX_PRAGMA_RE.test(source.slice(range.pos, range.end))) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

const PRAGMA_REASON =
  "JSX source refused: a `@jsx` pragma comment is read differently by TypeScript, esbuild and Babel";

const READINGS_CACHE_LIMIT = 4096;
const readingsCache = new Map<string, RuntimeReadingsResult>();

/**
 * The runtime readings of `file`. A scan asks for the same module more than once (preliminary
 * scan, final scan, import-graph audit), so results are cached by name, JSX options and source.
 */
export function runtimeReadingsOf(
  file: string,
  source: string,
  jsxConfig?: JsxConfigOptions,
): RuntimeReadingsResult {
  const key = `${file}\0${JSON.stringify(jsxConfig ?? null)}\0${source}`;
  const cached = readingsCache.get(key);
  if (cached !== undefined) {
    // Least recently used order: a hit moves the entry to the end of the map.
    readingsCache.delete(key);
    readingsCache.set(key, cached);
    return cached;
  }
  const result = computeRuntimeReadings(file, source, jsxConfig);
  // A refusal for a missing `typescript` is not cached: a later scan root may resolve the peer.
  if (cachedTs === null) return result;
  if (readingsCache.size >= READINGS_CACHE_LIMIT) {
    const oldest = readingsCache.keys().next().value;
    if (oldest !== undefined) readingsCache.delete(oldest);
  }
  readingsCache.set(key, result);
  return result;
}

function computeRuntimeReadings(
  file: string,
  source: string,
  jsxConfig?: JsxConfigOptions,
): RuntimeReadingsResult {
  const isTs = TS_EXT_RE.test(file);
  const isJsx = JSX_EXT_RE.test(file);
  if (!isTs && !isJsx && !(JS_EXT_RE.test(file) && source.includes("<"))) {
    return { ok: true, readings: [{ file, source }] };
  }
  const ts = loadTypeScript();
  if (!ts) {
    if (!isTs && !isJsx) {
      // Without TypeScript no JSX transform can be audited, so a `.js` file passes only when it
      // lexes as plain JavaScript and its code holds no closing tag, self-closing tag or fragment.
      const plain = lexTypeScriptNonCode(source, {
        jsx: false,
        htmlComments: true,
        ts: false,
        cjs: /\.cjs$/i.test(file),
      });
      if (plain.ok && !/<\/|\/>|<>/.test(plain.code)) {
        return { ok: true, readings: [{ file, source }] };
      }
      return {
        ok: false,
        reason:
          "JavaScript source refused: it may hold JSX, and the optional peer `typescript` (>= 5.4) is required to audit JSX transforms",
      };
    }
    return {
      ok: false,
      reason:
        "TypeScript or JSX source refused: the optional peer `typescript` (>= 5.4) is required to scan .ts, .tsx, .mts, .cts and .jsx files",
    };
  }

  if (isTs) {
    const lower = file.replace(TS_EXT_RE, (m) => m.toLowerCase());
    const isTsx = /\.tsx$/.test(lower);
    const checked = transpile(ts, lower, source, ts.JsxEmit.Preserve);
    if (!checked) {
      return { ok: false, reason: "TypeScript source refused: type erasure failed" };
    }
    if (checked.diagnostics && checked.diagnostics.length > 0) {
      return {
        ok: false,
        reason:
          "TypeScript source refused: TypeScript reports syntax errors, so its runtime code is ambiguous",
      };
    }
    if (source.includes("<!--") && hasHtmlOpenCommentOperator(ts, lower, source)) {
      return {
        ok: false,
        reason:
          "TypeScript source refused: `<!--` is a comparison to TypeScript but an HTML comment to Script-goal and esbuild runtimes",
      };
    }
    const twin = jsTwinOf(file);
    const readings: RuntimeReading[] = [];
    // A `.tsx` file whose classic transform equals its preserved output holds no JSX, so every
    // JSX transform gives that same output and the erased reading is its only reading.
    const tsxClassic = isTsx ? transpile(ts, lower, source, ts.JsxEmit.React) : null;
    if (isTsx && tsxClassic !== null && tsxClassic.outputText === checked.outputText) {
      readings.push({ file: twin, source: checked.outputText });
    } else if (isTsx) {
      const jsxReadings = jsxTransformReadings(ts, lower, source, twin, jsxConfig);
      if (!jsxReadings) {
        return { ok: false, reason: "TypeScript source refused: JSX transform failed" };
      }
      const [classicReading] = jsxReadings;
      if (classicReading?.source !== checked.outputText && hasJsxPragmaComment(ts, lower, source)) {
        return { ok: false, reason: PRAGMA_REASON };
      }
      readings.push(...jsxReadings);
    } else {
      readings.push({ file: twin, source: checked.outputText });
    }
    if (!EXACT_TS_EXT_RE.test(file)) {
      // Node picks loaders by exact extension, so `h.TS` runs as plain JavaScript.
      readings.push({ file: `${file}.js`, source });
    }
    return { ok: true, readings };
  }

  // JavaScript that may hold JSX: keep the raw reading and add every JSX transform.
  const jsxName = isJsx ? file.replace(JSX_EXT_RE, ".jsx") : `${file}.jsx`;
  const preserved = transpile(ts, jsxName, source, ts.JsxEmit.Preserve);
  const parses = preserved !== null && (preserved.diagnostics?.length ?? 0) === 0;
  if (!parses) {
    if (isJsx) {
      return {
        ok: false,
        reason:
          "JSX source refused: TypeScript reports syntax errors, so its runtime code is ambiguous",
      };
    }
    // TypeScript rejects some JSX that esbuild accepts (a raw `>` or `}` in JSX text). A `.js`
    // file that is not plain JavaScript either has no reading the scanner can trust.
    const plain = lexTypeScriptNonCode(source, {
      jsx: false,
      htmlComments: true,
      ts: false,
      cjs: /\.cjs$/i.test(file),
    });
    if (!plain.ok) {
      return {
        ok: false,
        reason:
          "JavaScript source refused: it parses neither as plain JavaScript nor as JSX TypeScript accepts",
      };
    }
    return { ok: true, readings: [{ file, source }] };
  }
  const jsName = isJsx ? file.replace(JSX_EXT_RE, ".js") : file;
  // A `.js` or `.jsx` file whose classic transform equals its preserved output holds no JSX:
  // every JSX transform gives that same output, so the other transforms are not paid for.
  const classic = transpile(ts, jsxName, source, ts.JsxEmit.React);
  if (classic !== null && classic.outputText === preserved.outputText) {
    return {
      ok: true,
      readings: isJsx
        ? [
            { file, source },
            { file: jsName, source: classic.outputText },
          ]
        : [{ file, source }],
    };
  }
  const jsxReadings = jsxTransformReadings(ts, jsxName, source, jsName, jsxConfig);
  if (!jsxReadings) {
    return { ok: false, reason: "JSX source refused: JSX transform failed" };
  }
  const hasJsx = jsxReadings[0]?.source !== preserved.outputText;
  if (!isJsx && !hasJsx) {
    return { ok: true, readings: [{ file, source }] };
  }
  if (hasJsx && hasJsxPragmaComment(ts, jsxName, source)) {
    return { ok: false, reason: PRAGMA_REASON };
  }
  return { ok: true, readings: [{ file, source }, ...jsxReadings] };
}

interface TsNodeLike {
  readonly kind: number;
  readonly operatorToken?: { readonly kind: number; getStart(sf: unknown): number };
}

function hasHtmlOpenCommentOperator(ts: TsModuleLike, file: string, source: string): boolean {
  const api = ts as unknown as {
    createSourceFile(f: string, s: string, t: number, p: boolean): unknown;
    forEachChild(n: unknown, cb: (c: TsNodeLike) => void): void;
    SyntaxKind: { BinaryExpression: number; LessThanToken: number };
  };
  const sf = api.createSourceFile(file, source, ts.ScriptTarget.ESNext, true);
  let found = false;
  const visit = (n: TsNodeLike): void => {
    if (found) return;
    if (
      n.kind === api.SyntaxKind.BinaryExpression &&
      n.operatorToken?.kind === api.SyntaxKind.LessThanToken &&
      source.startsWith("<!--", n.operatorToken.getStart(sf))
    ) {
      found = true;
      return;
    }
    api.forEachChild(n, visit);
  };
  api.forEachChild(sf, visit);
  return found;
}
