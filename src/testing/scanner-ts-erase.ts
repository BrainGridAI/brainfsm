/**
 * TypeScript type erasure for the correlation scanner.
 *
 * The scanner audits runtime code. For a TypeScript source it must know which tokens are types
 * (erased at build time) and which are runtime code. A token-level guess at that boundary is
 * unsound: every round of adversarial review found a new shape where runtime code was read as a
 * type and skipped (FSM-1 r60 to r75). So the scanner no longer guesses. TypeScript's own parser
 * erases the types, and the scanner audits the emitted JavaScript with its JavaScript rules.
 *
 * `typescript` is an optional peer of `brainfsm`. It is required only to scan `.ts`, `.tsx`,
 * `.mts` and `.cts` files; without it every TypeScript file fails closed.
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
  readonly JsxEmit: { readonly Preserve: number };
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
      typeof mod.JsxEmit?.Preserve === "number"
    ) {
      cachedTs = mod as TsModuleLike;
    }
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const TS_TO_JS_EXT: readonly (readonly [RegExp, string])[] = [
  [/\.mts$/i, ".mjs"],
  [/\.cts$/i, ".cjs"],
  [/\.tsx$/i, ".jsx"],
  [/\.ts$/i, ".js"],
];

export function isTypeScriptSourceFile(file: string): boolean {
  return /\.(?:[cm]?ts|tsx)$/i.test(file);
}

export type TypeErasureResult =
  | { readonly ok: true; readonly jsFile: string; readonly jsSource: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Erase the types of one TypeScript source. The emitted file keeps ESM syntax, JSX, class
 * fields and every runtime expression; only type syntax is removed. Any syntax diagnostic fails
 * closed, because a source TypeScript cannot parse has no single runtime reading.
 */
export function eraseTypeScriptTypes(file: string, source: string): TypeErasureResult {
  const ts = loadTypeScript();
  if (!ts) {
    return {
      ok: false,
      reason:
        "TypeScript source refused: the optional peer `typescript` (>= 5.4) is required to scan .ts, .tsx, .mts and .cts files",
    };
  }
  let jsFile = file;
  for (const [re, ext] of TS_TO_JS_EXT) {
    if (re.test(file)) {
      jsFile = file.replace(re, ext);
      break;
    }
  }
  let out: TsTranspileOutputLike;
  try {
    out = ts.transpileModule(source, {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: {
        module: ts.ModuleKind.Preserve,
        target: ts.ScriptTarget.ESNext,
        jsx: ts.JsxEmit.Preserve,
        isolatedModules: true,
        verbatimModuleSyntax: true,
        useDefineForClassFields: true,
        experimentalDecorators: false,
        removeComments: true,
        sourceMap: false,
        inlineSourceMap: false,
        noEmitHelpers: true,
        importHelpers: false,
      },
    });
  } catch {
    return { ok: false, reason: "TypeScript source refused: type erasure failed" };
  }
  if (out.diagnostics && out.diagnostics.length > 0) {
    return {
      ok: false,
      reason:
        "TypeScript source refused: TypeScript reports syntax errors, so its runtime code is ambiguous",
    };
  }
  if (source.includes("<!--") && hasHtmlOpenCommentOperator(ts, file, source)) {
    return {
      ok: false,
      reason:
        "TypeScript source refused: `<!--` is a comparison to TypeScript but an HTML comment to Script-goal and esbuild runtimes",
    };
  }
  return { ok: true, jsFile, jsSource: out.outputText };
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
