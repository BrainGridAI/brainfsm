import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

/** Every module specifier and require-like call of one source file. */
const specifiersOf = (file: string) => {
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const specs: string[] = [];
  const requireCalls: string[] = [];
  const visit = (node: ts.Node) => {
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
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        specs.push(arg && ts.isStringLiteral(arg) ? arg.text : "<computed>");
      }
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      const arg = node.arguments[0];
      if (name === "require" || name === "createRequire") requireCalls.push(name);
      else if (arg && ts.isStringLiteral(arg) && arg.text === "typescript") requireCalls.push(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { specs, requireCalls };
};

describe("FSM-27 R14: no dependency or option exists for one host only", () => {
  it("FSM-27 AC20.0: the host word list reads from the word guard", () => {
    expect(K3.length).toBeGreaterThanOrEqual(15);
    expect(K3.every((w) => K3_RE.test(w))).toBe(true);
    expect(K3_RE.test("lint-staged")).toBe(false);
  });

  it("FSM-27 AC20.1: dependencies is empty, and no dependency list names a host package", () => {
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

  it("FSM-27 AC20.2: every import in src/ resolves inside src/, a node: module of testing, or the typescript peer", () => {
    const srcDir = join(ROOT, "src");
    const problems: string[] = [];
    const requireFiles: string[] = [];
    for (const file of walk(srcDir).filter((f) => f.endsWith(".ts"))) {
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
    expect(requireFiles).toEqual(["src/testing/scanner-ts-erase.ts: createRequire,req"]);
  });

  it("FSM-27 AC20.3: the package exports and each entrypoint's runtime API equal Contracts plus 0.2.0", async () => {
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

  it("FSM-27 AC20.4: the flow entrypoint's types are the ones of Contracts, with no host option", () => {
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
});
