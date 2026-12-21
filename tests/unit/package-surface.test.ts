import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
/** K1: the core ceiling in bytes gzipped (FSM-27 D3). */
const K1 = 4352;

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

describe("FSM-27 R9: stay inside the core ceiling", () => {
  it("FSM-27 AC15: the dist/index.mjs closure is at or below K1, and holds no dist/flow file", async () => {
    const build = (await import(pathToFileURL(join(ROOT, "scripts", "build.mjs")).href)) as {
      measureTransitiveMjsClosureGzip: (entry: string) => { bytes: number; files: string[] };
    };
    const { bytes, files } = build.measureTransitiveMjsClosureGzip(join(ROOT, "dist", "index.mjs"));
    expect(bytes).toBeLessThanOrEqual(K1);
    const paths = files.map((f) => relative(ROOT, f));
    expect(paths).toContain("dist/index.mjs");
    expect(paths).toContain("dist/core/machine.mjs");
    expect(paths.filter((p) => p.startsWith("dist/flow/"))).toEqual([]);
    expect(existsSync(join(ROOT, "dist", "flow", "index.mjs"))).toBe(true);
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toContain(
      `the unbundled \`dist/index.mjs\` closure is \`${bytes.toLocaleString("en-US")}\` B gzipped. The build fails above \`${K1.toLocaleString("en-US")}\` B.`,
    );
  });
});

/**
 * The host words of the general-purpose rule (K3), read from the word guard, which holds the one
 * list by design (FSM-27 R12).
 */
const K3 = (() => {
  const guard = readFileSync(join(ROOT, "tests", "unit", "general-purpose-words.test.ts"), "utf8");
  const list = /const HOST_WORDS = \[([\s\S]*?)\] as const;/.exec(guard)?.[1] ?? "";
  return [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
})();
const K3_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${K3.map((w) => w.replace(" ", "\\s+")).join("|")})(?![\\p{L}\\p{N}])`,
  "iu",
);

/** Unwraps parentheses, casts, `!`, `??`, `||`, `&&` and `?:` to the expressions a value comes from. */
const leavesOf = (e: ts.Expression): ts.Expression[] => {
  if (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    return leavesOf(e.expression);
  }
  if (ts.isConditionalExpression(e)) return [...leavesOf(e.whenTrue), ...leavesOf(e.whenFalse)];
  if (
    ts.isBinaryExpression(e) &&
    [
      ts.SyntaxKind.QuestionQuestionToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.CommaToken,
    ].includes(e.operatorToken.kind)
  ) {
    return [...leavesOf(e.left), ...leavesOf(e.right)];
  }
  return [e];
};

/** The name an identifier, a property read or an element read with a string key gives. */
const nameOf = (e: ts.Expression): string => {
  const [leaf] = leavesOf(e);
  if (!leaf) return "";
  if (ts.isIdentifier(leaf) || ts.isStringLiteral(leaf)) return leaf.text;
  if (ts.isPropertyAccessExpression(leaf)) return leaf.name.text;
  if (ts.isElementAccessExpression(leaf) && ts.isStringLiteralLike(leaf.argumentExpression)) {
    return leaf.argumentExpression.text;
  }
  return "";
};

/**
 * The JavaScript the TypeScript compiler emits for one source file, parsed as JavaScript. The
 * compiler removes every type position (annotations, casts, type arguments, instantiation
 * expressions, `implements` clauses, type-only imports), so a scan of this tree sees only code
 * that runs, and needs no rule for any type syntax (FND62).
 */
const emittedOf = (file: string, text: string): ts.SourceFile => {
  const js = ts.transpileModule(text, {
    fileName: file,
    reportDiagnostics: false,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return ts.createSourceFile(`${file}.js`, js, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
};

/**
 * Every module specifier and require-like call of one source file. The specifiers come from the
 * source, so a type-only import is listed too. The require scan reads the emitted JavaScript
 * (`emittedOf`). A name assigned from `createRequire`, from `require`, from a call of a
 * `createRequire` alias or from another alias is an alias too, and each call through one is
 * listed with its argument (`<computed>` when the argument is not a string literal).
 */
const specifiersOf = (file: string, text = readFileSync(file, "utf8")) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const sf = emittedOf(file, text);
  const creators = new Set(["createRequire"]);
  const requirers = new Set(["require"]);
  // Each binding: the bound name, where its value comes from, and whether the whitelist allows it:
  // an import specifier, a `const` declaration, or an assignment that is a whole statement.
  const bindings: Array<[string, ts.Expression, boolean]> = [];
  const collect = (node: ts.Node) => {
    // `import { createRequire as make }` and `import { require as r }` bind an alias too.
    if (ts.isImportSpecifier(node)) {
      bindings.push([node.name.text, node.propertyName ?? node.name, true]);
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const isConst = (node.parent.flags & ts.NodeFlags.Const) !== 0;
      if (ts.isIdentifier(node.name)) bindings.push([node.name.text, node.initializer, isConst]);
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const key = el.propertyName ?? el.name;
          if (ts.isIdentifier(el.name) && (ts.isIdentifier(key) || ts.isStringLiteral(key))) {
            bindings.push([el.name.text, key, isConst]);
          }
        }
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      bindings.push([node.left.text, node.right, ts.isExpressionStatement(node.parent)]);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, init] of bindings) {
      for (const leaf of leavesOf(init)) {
        const from = ts.isCallExpression(leaf) ? "" : nameOf(leaf);
        const madeBy = ts.isCallExpression(leaf) ? nameOf(leaf.expression) : "";
        const target = creators.has(from)
          ? creators
          : requirers.has(from) || creators.has(madeBy)
            ? requirers
            : undefined;
        if (target && !target.has(name)) {
          target.add(name);
          grew = true;
        }
      }
    }
  }
  const specs: string[] = [];
  const requireCalls: string[] = [];
  const visitSpecs = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const lit = node.argument.literal;
      if (ts.isStringLiteral(lit)) specs.push(lit.text);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const e = node.moduleReference.expression;
      if (ts.isStringLiteral(e)) specs.push(e.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      specs.push(arg && ts.isStringLiteral(arg) ? arg.text : "<computed>");
    }
    ts.forEachChild(node, visitSpecs);
  };
  visitSpecs(source);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression);
      const arg = node.arguments[0];
      if (creators.has(name)) requireCalls.push(`${name}()`);
      else if (requirers.has(name)) {
        requireCalls.push(
          `${name}(${arg && ts.isStringLiteralLike(arg) ? JSON.stringify(arg.text) : "<computed>"})`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // A whitelist (FND56 to FND59): a require-like name may only be called, bound by an allowed
  // binding, or checked. Every other use of its value (an object property, an argument, a return
  // value, an array item, a default, an assignment inside an expression, a `let` binding) is
  // listed as `<name><escaped>`.
  const aliasLeaves = new Set<ts.Node>();
  for (const [name, init, allowed] of bindings) {
    if (allowed && (creators.has(name) || requirers.has(name))) {
      for (const leaf of leavesOf(init)) aliasLeaves.add(leaf);
    }
  }
  const isNamePosition = (n: ts.Identifier): boolean => {
    const p = n.parent;
    if (!p) return true;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
    if (ts.isCallExpression(p) && p.expression === n) return true;
    // The target of an assignment is a name only when the assignment is a whole statement.
    if (
      ts.isBinaryExpression(p) &&
      p.left === n &&
      p.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      return ts.isExpressionStatement(p.parent);
    }
    if (
      (ts.isVariableDeclaration(p) ||
        ts.isParameter(p) ||
        ts.isPropertyDeclaration(p) ||
        ts.isPropertyAssignment(p) ||
        ts.isFunctionDeclaration(p)) &&
      p.name === n
    ) {
      return true;
    }
    if (ts.isImportSpecifier(p)) return true;
    // In a binding element only the bound name and the property name are names; a default value
    // (`{ load = req }`) is a use of the value (FND57).
    if (ts.isBindingElement(p)) return p.name === n || p.propertyName === n;
    // A check of the value is no escape: `x !== undefined`, `!x`, `typeof x`.
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true;
    if (ts.isTypeOfExpression(p)) return true;
    if (
      ts.isBinaryExpression(p) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
      ].includes(p.operatorToken.kind)
    ) {
      return true;
    }
    // The emitted JavaScript has no type position, so every other mention is a use of the value,
    // a class `extends` expression (FND61) and an instantiation expression (FND62) included.
    return false;
  };
  const escapes = (node: ts.Node) => {
    if (
      ts.isIdentifier(node) &&
      (creators.has(node.text) || requirers.has(node.text)) &&
      !aliasLeaves.has(node) &&
      !isNamePosition(node)
    ) {
      requireCalls.push(`${node.text}<escaped>`);
    }
    ts.forEachChild(node, escapes);
  };
  escapes(sf);

  // An alias that the module exports leaves the file: another file imports it with fresh alias
  // sets and would call it unseen. Each exported alias is listed as `<name><exported>` (FND9).
  const exported = new Set<string>();
  for (const st of sf.statements) {
    const isExport = (ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined)?.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (isExport && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) exported.add(d.name.text);
        else
          for (const el of d.name.elements)
            if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) exported.add(el.name.text);
      }
    }
    if (isExport && (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
      exported.add(st.name.text);
    }
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause) {
      if (ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) exported.add((el.propertyName ?? el.name).text);
      }
    }
    if (ts.isExportAssignment(st)) {
      for (const leaf of leavesOf(st.expression)) {
        if (ts.isIdentifier(leaf)) exported.add(leaf.text);
      }
    }
  }
  for (const name of [...creators, ...requirers]) {
    if (exported.has(name)) requireCalls.push(`${name}<exported>`);
  }
  return { specs, requireCalls };
};

/** The names whose every mention in src/ is pinned (FND58). */
const LOADER_NAMES = new Set([
  "createRequire",
  "require",
  "module",
  "node:module",
  "getBuiltinModule",
]);

/**
 * The structural pin of one source file (FND58): every identifier, property name and string
 * literal that names a module loader, counted. An alias of any shape must mention one of these
 * names where it starts, so a new loader path changes the pin whatever form it takes.
 */
const loaderMentionsOf = (file: string, text = readFileSync(file, "utf8")) => {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const counts: Record<string, number> = {};
  const visit = (node: ts.Node) => {
    const name =
      ts.isIdentifier(node) || ts.isPrivateIdentifier(node)
        ? node.text
        : ts.isStringLiteralLike(node)
          ? node.text
          : undefined;
    if (name !== undefined && LOADER_NAMES.has(name)) counts[name] = (counts[name] ?? 0) + 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
};

/**
 * The pinned loader mentions of src/ (FND58). Only src/testing/ mentions a loader: the correlation
 * scanner names them as rules for the code it reads, and the scanner loads the typescript peer.
 * core, runner, flow and mermaid mention none. A new mention of any shape changes this pin.
 */
const PINNED_LOADER_MENTIONS: Record<string, Record<string, number>> = {
  "src/testing/correlate-scanner.ts": {
    createRequire: 3,
    module: 19,
    "node:module": 1,
    require: 7,
  },
  "src/testing/lex.ts": { module: 1, require: 1 },
  "src/testing/scanner-aliases.ts": { module: 5, require: 7 },
  "src/testing/scanner-projection.ts": { module: 9, require: 3 },
  "src/testing/scanner-rules.ts": {
    createRequire: 2,
    getBuiltinModule: 3,
    module: 2,
    "node:module": 1,
    require: 2,
  },
  "src/testing/scanner-tokens.ts": { module: 4 },
  "src/testing/scanner-ts-erase.ts": {
    createRequire: 8,
    getBuiltinModule: 2,
    module: 1,
    "node:module": 1,
  },
  "src/testing/scanner-tsconfig.ts": { module: 7, require: 1 },
};

/** The public option and config types of each entrypoint, and the fields each one has. */
const optionFieldsOf = () => {
  const entries = ["index", "runner/index", "testing/index", "mermaid/index", "flow/index"];
  const files = entries.map((e) => join(ROOT, "src", `${e}.ts`));
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const out: Record<string, Record<string, string[]>> = {};
  for (const [i, file] of files.entries()) {
    const sf = program.getSourceFile(file);
    const mod = sf && checker.getSymbolAtLocation(sf);
    if (!mod) throw new Error(`no module for ${file}`);
    const fields: Record<string, string[]> = {};
    for (const sym of checker.getExportsOfModule(mod)) {
      if (!/(Options|Config|Branch)$/.test(sym.name)) continue;
      const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
      fields[sym.name] = checker
        .getPropertiesOfType(checker.getDeclaredTypeOfSymbol(target))
        .map((p) => p.name)
        .sort();
    }
    out[entries[i] as string] = fields;
  }
  return out;
};

describe("FSM-27 R14: no dependency or option exists for one host only", () => {
  it("FSM-27 AC20: the host word list reads from the word guard", () => {
    expect(K3.length).toBeGreaterThanOrEqual(15);
    expect(K3.every((w) => K3_RE.test(w))).toBe(true);
    expect(K3_RE.test("lint-staged")).toBe(false);
  });

  it("FSM-27 AC20: dependencies is empty, and no dependency list names a host package", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      for (const [name, value] of Object.entries(pkg[field] ?? {})) {
        expect(K3_RE.test(name), `${field} ${name}`).toBe(false);
        const alias = /^npm:(.+?)(?:@[^@/]*)?$/.exec(value)?.[1];
        if (alias) expect(K3_RE.test(alias), `${field} ${name} -> ${alias}`).toBe(false);
      }
    }
  });

  it("FSM-27 AC20: every import in src/ resolves inside src/, a node: module of testing, or the typescript peer", () => {
    const srcDir = join(ROOT, "src");
    const problems: string[] = [];
    const requireFiles: string[] = [];
    for (const file of walk(srcDir)) {
      const rel = relative(ROOT, file);
      const { specs, requireCalls } = specifiersOf(file);
      if (requireCalls.length > 0) requireFiles.push(`${rel}: ${requireCalls.join(",")}`);
      for (const spec of specs) {
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const target = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
          if (!target.startsWith(`${srcDir}/`) || !existsSync(target)) {
            problems.push(`${rel}: ${spec}`);
          }
        } else if (spec.startsWith("node:")) {
          if (!rel.startsWith("src/testing/")) problems.push(`${rel}: ${spec}`);
        } else {
          problems.push(`${rel}: ${spec}`);
        }
      }
    }
    expect(problems).toEqual([]);
    // The one require alias: the scanner loads the optional typescript peer through createRequire.
    // The one escape: the directory scan hands Node's createRequire to the typescript loader.
    expect(requireFiles).toEqual([
      "src/testing/correlate-scanner.ts: createRequire<escaped>",
      'src/testing/scanner-ts-erase.ts: createRequire(),req("typescript")',
    ]);
  });

  it("FSM-27 AC20: a require call through an alias, or with a computed name, is listed", () => {
    const calls = (text: string) => specifiersOf("bad.ts", text).requireCalls;
    expect(calls('const r = require; r("left-pad");')).toEqual(['r("left-pad")']);
    expect(calls('const r = require; const q = r; q("left-pad");')).toEqual(['q("left-pad")']);
    expect(
      calls("const make = createRequire; const req = make(here); const r2 = req; r2(name);"),
    ).toEqual(["make()", "r2(<computed>)"]);
    expect(calls('const { createRequire: cr } = mod; const r = cr(here); r("x");')).toEqual([
      "cr()",
      'r("x")',
    ]);
    expect(calls('let r; r = (globalThis as any).require ?? other; r("x");')).toEqual(['r("x")']);
    expect(calls('module["require"]("x");')).toEqual(['require("x")']);
    expect(calls('const x = load; x("y");')).toEqual([]);
    // FND50: a renamed import of createRequire is an alias.
    expect(
      calls(
        'import { createRequire as make } from "node:module"; const r = make(here); r("left-pad");',
      ),
    ).toEqual(["make()", 'r("left-pad")']);
  });

  it("FSM-27 AC20: a require alias used as a value, not called, is listed as escaped (FND56)", () => {
    const calls = (text: string) => specifiersOf("bad.ts", text).requireCalls;
    const req = 'const req = createRequire(here); req("typescript");';
    expect(calls(`${req} const loaders = { load: req }; loaders.load("left-pad");`)).toEqual([
      "createRequire()",
      'req("typescript")',
      "req<escaped>",
    ]);
    expect(calls(`${req} const loaders = { req }; loaders.req("x");`)).toContain("req<escaped>");
    expect(calls(`${req} use(req);`)).toContain("req<escaped>");
    expect(calls(`${req} function get() { return req; }`)).toContain("req<escaped>");
    expect(calls(`${req} const list = [req];`)).toContain("req<escaped>");
    // FND57: a destructuring default is a use of the value too.
    expect(calls(`${req} const { load = req } = {}; load("left-pad");`)).toContain("req<escaped>");
    expect(calls(`${req} function f({ load = req } = {}) {}`)).toContain("req<escaped>");
    // FND59: an assignment inside an expression, and a `let` binding, are not on the whitelist.
    expect(calls(`${req} let r: typeof req; (r = req)("left-pad");`)).toContain("req<escaped>");
    expect(calls(`${req} let r = req; r("left-pad");`)).toContain("req<escaped>");
    expect(calls(`${req} let r; r = req; r("x");`)).not.toContain("req<escaped>");
    // FND61: a class `extends` expression runs code, so it is not a type position.
    expect(calls(`${req} void class extends req.call(null, "left-pad").Base {};`)).toContain(
      "req<escaped>",
    );
    expect(calls(`${req} class A extends req("left-pad").Base {}`)).toContain('req("left-pad")');
    // FND62: an instantiation expression is a use of the value. The emitted JavaScript drops its
    // type arguments, so the scan sees the alias it binds and the value it passes.
    expect(calls(`${req} const r2 = req<string>; r2("left-pad");`)).toContain('r2("left-pad")');
    expect(calls(`${req} use(req<string>);`)).toContain("req<escaped>");
    expect(calls(`${req} const m = { load: req<never> }; m.load("x");`)).toContain("req<escaped>");
    // A type argument and an `implements` clause stay type positions.
    expect(calls(`${req} class B extends Object implements Array<typeof req> {}`)).not.toContain(
      "req<escaped>",
    );
    // A type position and a property name are not a use of the value.
    expect(
      calls("type T = { createRequire?: (from: string) => unknown }; const x = m.createRequire;"),
    ).toEqual([]);
  });

  it("FSM-27 AC20: a require alias that the module exports is listed as exported (FND9)", () => {
    const calls = (text: string) => specifiersOf("bad.ts", text).requireCalls;
    const req = 'const req = createRequire(here); req("typescript");';
    // An alias that the module exports leaves the file, in every export form.
    expect(calls(`${req} export let load: (n: string) => unknown; load = req;`)).toContain(
      "load<exported>",
    );
    expect(calls(`${req} export const load2 = req;`)).toContain("load2<exported>");
    expect(calls(`${req} export { req as load3 };`)).toContain("req<exported>");
    expect(calls(`${req} export default req;`)).toContain("req<exported>");
    expect(calls(`${req} export const other = 1;`)).not.toContain("req<exported>");
  });

  it("FSM-27 AC20: each entrypoint's option and config fields are the 0.2.0 ones plus update", () => {
    expect(optionFieldsOf()).toEqual({
      index: {
        MachineConfig: [
          "context",
          "correlate",
          "events",
          "initial",
          "name",
          "shared",
          "terminal",
          "transitions",
        ],
        TransitionBranch: ["effects", "guard", "id", "to", "update"],
      },
      "runner/index": {
        DispatchOptions: ["deferEffects", "isOwned", "payload"],
        RunnerConfig: ["adapter", "effects", "logger", "maxAttempts"],
      },
      "testing/index": {
        CorrelatedMachinesOptions: ["exclude", "include", "rootDir"],
        VerifyMachineOptions: ["allowUnreachable"],
      },
      "mermaid/index": { MermaidOptions: ["direction"] },
      "flow/index": {},
    });
  });

  it("FSM-27 AC20: every mention of a module loader in src/ is pinned by file and count (FND58)", () => {
    const pins: Record<string, Record<string, number>> = {};
    for (const file of walk(join(ROOT, "src"))) {
      const counts = loaderMentionsOf(file);
      if (Object.keys(counts).length > 0) pins[relative(ROOT, file)] = counts;
    }
    expect(pins).toEqual(PINNED_LOADER_MENTIONS);
  });

  it("FSM-27 AC20: the pin sees a namespace read of createRequire that the alias scan misses (FND58)", () => {
    const text =
      'import * as mod from "node:module"; const [make] = [mod.createRequire] as const; make(here)("left-pad");';
    expect(loaderMentionsOf("src/testing/example.ts", text)).toEqual({
      "node:module": 1,
      createRequire: 1,
    });
    // A computed property name still needs the module: its import is counted.
    expect(
      loaderMentionsOf(
        "x.ts",
        'const m = await import("node:module"); m["create" + "Require"]("x");',
      ),
    ).toEqual({ "node:module": 1 });
  });

  it("FSM-27 AC20: the package exports and each entrypoint's runtime API equal Contracts plus 0.2.0", async () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      exports: Record<string, unknown>;
    };
    expect(Object.keys(pkg.exports)).toEqual([
      ".",
      "./runner",
      "./testing",
      "./mermaid",
      "./flow",
      "./package.json",
    ]);
    const errors = [
      "BrainFsmError",
      "EffectsFailedError",
      "EntityNotFoundError",
      "GuardBlockedError",
      "GuardFaultError",
      "InvalidRunnerConfigError",
      "MissingPayloadError",
      "NoTransitionError",
      "OwnershipLostError",
      "RunnerAttemptError",
      "TransitionConflictError",
      "UnknownEventError",
      "UnknownStateError",
      "UpdateFaultError",
    ];
    const expected: Record<string, string[]> = {
      index: [
        ...errors,
        "InvalidMachineDefinitionError",
        "MAX_CORRELATION_KEYS",
        "MachineCorrelationError",
        "MachineVerificationError",
        "PROTECTED_KEYS",
        "context",
        "defineMachine",
        "payload",
        "safeCorrelate",
      ],
      "runner/index": [...errors, "MAX_RUNNER_ATTEMPTS", "createRunner"],
      "testing/index": [
        "BrainFsmError",
        "MachineCorrelationError",
        "MachineVerificationError",
        "analyzeMachine",
        "assertCorrelatedMachines",
        "lexTypeScriptNonCode",
        "scanCorrelatedMachines",
        "scanCorrelatedMachinesInSource",
        "verifyMachine",
      ],
      "mermaid/index": ["inspectGraph", "toMermaid"],
      "flow/index": ["deadlines", "replay", "subject", "transitionAll"],
    };
    for (const [entry, names] of Object.entries(expected)) {
      const mod = await import(pathToFileURL(join(ROOT, "dist", `${entry}.mjs`)).href);
      expect(Object.keys(mod).sort(), entry).toEqual([...names].sort());
    }
  });

  it("FSM-27 AC20: the flow entrypoint's types are the ones of Contracts, with no host option", () => {
    const dts = readFileSync(join(ROOT, "dist", "flow", "index.d.mts"), "utf8");
    const types = [...dts.matchAll(/export type \{([^}]+)\}/g)]
      .flatMap((m) => (m[1] as string).split(","))
      .map((t) => t.trim())
      .filter(Boolean)
      .sort();
    expect(types).toEqual([
      "Deadline",
      "DeadlineRecord",
      "DeadlineTable",
      "ReplayEntry",
      "ReplayFailure",
      "ReplayResult",
      "ReplayStep",
      "Subject",
      "TransitionAllResult",
    ]);
    const flowDts = walk(join(ROOT, "dist", "flow"))
      .filter((f) => f.endsWith(".d.mts"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    expect(K3_RE.test(flowDts)).toBe(false);
  });
  it("FSM-27 AC20: the flow entrypoint loads through ESM, CommonJS and typesVersions", async () => {
    const esmFlow = await import(pathToFileURL(join(ROOT, "dist", "flow", "index.mjs")).href);
    const cjsFlow = createRequire(import.meta.url)(join(ROOT, "dist", "flow", "index.cjs"));
    expect(typeof esmFlow.replay).toBe("function");
    expect(typeof cjsFlow.replay).toBe("function");
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      typesVersions: Record<string, Record<string, string[]>>;
    };
    expect(pkg.typesVersions["*"]?.flow).toEqual(["./dist/flow/index.d.mts"]);
  });

  it("FSM-27 AC19: every key formula of token and intent id names the machine (FND37)", () => {
    // A formula is a bracketed list that ends with a token and an intent id. Each must start with
    // the machine name, so two machines that reach one rule id at one token never share a key.
    const files = [
      ...walk(join(ROOT, "src")),
      ...walk(join(ROOT, "docs")).filter((f) => !f.endsWith("changelog.md")),
      join(ROOT, "README.md"),
    ].filter((f) => /\.(ts|md)$/.test(f));
    const formula = /\[([^[\]\n]*?)\btoken,\s*intent\.id\]/g;
    const missing: string[] = [];
    let count = 0;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(formula)) {
        count += 1;
        const head = (m[1] ?? "").trim();
        // The upgrade text names the old key on purpose, as "the 0.2.x key".
        if (text.slice(Math.max(0, (m.index ?? 0) - 16), m.index).endsWith("0.2.x key `")) continue;
        if (!/^(?:machine|\w+Machine)\.name\b|^"(?:researchRun|workflowEntity|order)"/.test(head)) {
          missing.push(`${relative(ROOT, file)}: ${m[0]}`);
        }
      }
    }
    expect(count).toBeGreaterThanOrEqual(5);
    expect(missing).toEqual([]);
  });
  it("FSM-27 AC19: the upgrade steps keep the 0.2.x key for an effect sent before the upgrade (FND53)", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const start = readme.indexOf("## Moving from 0.2.x");
    const section = readme.slice(start, readme.indexOf("\n## ", start + 1)).replace(/\s+/g, " ");
    expect(section).toContain("`[machine.name, key, token, intent.id]`");
    expect(section).toContain("keep the 0.2.x key `[key, token, intent.id]`");
    // The changelog entry and Pattern 5 of the adapters guide say it too.
    const entry = readFileSync(
      join(
        ROOT,
        "changelog",
        "entries",
        "2026-12-21-01-context-updates-replay-all-or-none-deadlines.ts",
      ),
      "utf8",
    );
    expect(entry).toContain("keeps its 0.2.x key `[key, token, intent.id]`");
    const adapters = readFileSync(join(ROOT, "docs", "adapters.md"), "utf8");
    const p5 = adapters.indexOf("## Pattern 5");
    const pattern5 = adapters.slice(p5, adapters.indexOf("\n## ", p5 + 1));
    expect(pattern5).toContain("keeps its 0.2.x key `[key, token, intent.id]`");
  });

  it("FSM-27 AC19: the all-or-none pattern writes nextCtx when a success has one (FND54)", async () => {
    const adapters = readFileSync(join(ROOT, "docs", "adapters.md"), "utf8");
    const start = adapters.indexOf("### All or none with `transitionAll`");
    const section = adapters.slice(start, adapters.indexOf("\n## ", start)).replace(/\s+/g, " ");
    expect(section).toContain("write `success.nextCtx` as the new context");
    expect(section).toContain("a `null` next context is written as `null`");
    const api = readFileSync(join(ROOT, "docs", "api.md"), "utf8").replace(/\s+/g, " ");
    expect(api).toContain(
      "write `success.nextCtx` as the new context of that row, `null` included",
    );
    const example = readFileSync(join(ROOT, "docs", "examples", "order-cancel-all.ts"), "utf8");
    expect(example).toContain('Object.hasOwn(success, "nextCtx") ? { ctx: success.nextCtx } : {}');
    // The text holds for the API: a branch with an update gives nextCtx, one with none gives none.
    const { context, defineMachine } = await import("../../src/index.js");
    const { subject, transitionAll } = await import("../../src/flow/index.js");
    const m = defineMachine({
      name: "document",
      context: context<{ closed?: boolean } | null>(),
      events: { CLOSE: null },
      initial: "OPEN",
      transitions: {
        OPEN: {
          CLOSE: [{ to: "CLOSED", update: ({ ctx }) => ({ ...(ctx ?? {}), closed: true }) }],
        },
        HELD: { CLOSE: [{ to: "CLOSED", update: () => null }] },
        DRAFT: { CLOSE: [{ to: "CLOSED" }] },
        CLOSED: {},
      },
    });
    const result = transitionAll(
      [
        subject(m, "OPEN", {}, "d-1"),
        subject(m, "DRAFT", {}, "d-2"),
        subject(m, "HELD", {}, "d-3"),
      ],
      "CLOSE",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results[0]).toMatchObject({ nextCtx: { closed: true } });
    expect(Object.hasOwn(result.results[1] as object, "nextCtx")).toBe(false);
    expect(result.results[2]).toMatchObject({ nextCtx: null });
  });
  it("FSM-27 AC20: every file under src/ is a .ts file, so both scans read all of them (FND60)", () => {
    const others = walk(join(ROOT, "src"))
      .map((f) => relative(ROOT, f))
      .filter((f) => !f.endsWith(".ts") || f.endsWith(".d.ts"));
    expect(others).toEqual([]);
    // The reported file would be read: the walk no longer filters by extension.
    expect(specifiersOf("src/flow/helper.mts", 'import "left-pad";').specs).toEqual(["left-pad"]);
  });
});
