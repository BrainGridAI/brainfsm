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
  };
}

type RequireLike = (id: string) => unknown;

let cachedTs: TsModuleLike | null | undefined;

function loadTypeScript(): TsModuleLike | null {
  if (cachedTs !== undefined) return cachedTs;
  cachedTs = null;
  const getBuiltin = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown; cwd?: () => string } }
  ).process;
  const moduleApi = getBuiltin?.getBuiltinModule?.("node:module") as
    | { createRequire?: (from: string) => RequireLike }
    | undefined;
  const cwd = getBuiltin?.cwd?.();
  if (!moduleApi?.createRequire || typeof cwd !== "string") return cachedTs;
  try {
    const req = moduleApi.createRequire(`${cwd.replace(/[\\/]+$/, "")}/__brainfsm_scanner__.cjs`);
    const mod = req("typescript") as Partial<TsModuleLike> | undefined;
    if (
      mod &&
      typeof mod.transpileModule === "function" &&
      typeof mod.ModuleKind?.Preserve === "number" &&
      typeof mod.ScriptTarget?.ESNext === "number" &&
      typeof mod.JsxEmit?.Preserve === "number" &&
      typeof mod.JsxEmit?.React === "number" &&
      typeof mod.JsxEmit?.ReactJSX === "number"
    ) {
      cachedTs = mod as TsModuleLike;
    }
  } catch {
    cachedTs = null;
  }
  return cachedTs;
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
): TsTranspileOutputLike | null {
  try {
    return ts.transpileModule(source, {
      fileName: tsFileName,
      reportDiagnostics: true,
      compilerOptions: {
        ...BASE_OPTIONS,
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

export function runtimeReadingsOf(file: string, source: string): RuntimeReadingsResult {
  const isTs = TS_EXT_RE.test(file);
  const isJsx = JSX_EXT_RE.test(file);
  if (!isTs && !isJsx && !(JS_EXT_RE.test(file) && source.includes("<"))) {
    return { ok: true, readings: [{ file, source }] };
  }
  const ts = loadTypeScript();
  if (!ts) {
    if (!isTs && !isJsx) return { ok: true, readings: [{ file, source }] };
    return {
      ok: false,
      reason:
        "TypeScript or JSX source refused: the optional peer `typescript` (>= 5.4) is required to scan .ts, .tsx, .mts, .cts and .jsx files",
    };
  }
  const reactJsx = ts.JsxEmit.ReactJSX ?? ts.JsxEmit.React;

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
    if (isTsx) {
      for (const mode of [ts.JsxEmit.React, reactJsx]) {
        const out = transpile(ts, lower, source, mode);
        if (!out) return { ok: false, reason: "TypeScript source refused: JSX transform failed" };
        readings.push({ file: twin, source: out.outputText });
      }
    } else {
      readings.push({ file: twin, source: checked.outputText });
    }
    if (!EXACT_TS_EXT_RE.test(file)) {
      // Node picks loaders by exact extension, so `h.TS` runs as plain JavaScript.
      readings.push({ file: `${file}.js`, source });
    }
    return { ok: true, readings };
  }

  // JavaScript that may hold JSX: keep the raw reading and add both JSX transforms.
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
    return { ok: true, readings: [{ file, source }] };
  }
  const classic = transpile(ts, jsxName, source, ts.JsxEmit.React);
  const automatic = transpile(ts, jsxName, source, reactJsx);
  if (!classic || !automatic) {
    return { ok: false, reason: "JSX source refused: JSX transform failed" };
  }
  if (!isJsx && classic.outputText === preserved.outputText) {
    return { ok: true, readings: [{ file, source }] };
  }
  const jsName = isJsx ? file.replace(JSX_EXT_RE, ".js") : file;
  return {
    ok: true,
    readings: [
      { file, source },
      { file: jsName, source: classic.outputText },
      { file: jsName, source: automatic.outputText },
    ],
  };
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
