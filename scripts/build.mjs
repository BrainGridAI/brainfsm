#!/usr/bin/env node
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { transformSync } from "esbuild";
import ts from "typescript";

const ROOT = process.cwd();
const SRC_DIR = join(ROOT, "src");
const DIST_DIR = join(ROOT, "dist");
const K1_MAX_GZIP_BYTES = 3072;

const NODE_BUILTIN_SET = new Set(
  builtinModules.flatMap((mod) =>
    mod.startsWith("node:") ? [mod, mod.slice(5)] : [mod, `node:${mod}`],
  ),
);
const FORBIDDEN_GLOBALS = new Set(["process", "Buffer", "__dirname", "__filename"]);

const ISOMORPHIC_DIRS = ["core", "runner", "mermaid"]
  .map((sub) => join(SRC_DIR, sub))
  .filter((dir) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });

function collectTsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function formatDiagnostics(diagnostics) {
  return ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: (f) => f,
    getCurrentDirectory: () => ROOT,
    getNewLine: () => "\n",
  });
}

function isForbiddenModuleSpec(spec) {
  return spec.startsWith("node:") || NODE_BUILTIN_SET.has(spec);
}

function isPropertyNameIdentifier(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  return false;
}

function assertIsomorphicPurity(files) {
  if (files.length === 0) return;

  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const relPath = relative(ROOT, file);

    const checkNode = (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text;
        if (isForbiddenModuleSpec(spec)) {
          throw new Error(`Forbidden isomorphic module specifier "${spec}" in ${relPath}`);
        }
      } else if (ts.isCallExpression(node)) {
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall =
          ts.isIdentifier(node.expression) && node.expression.text === "require";
        if (isDynamicImport || isRequireCall) {
          const arg0 = node.arguments[0];
          if (arg0 && ts.isStringLiteralLike(arg0) && isForbiddenModuleSpec(arg0.text)) {
            throw new Error(`Forbidden dynamic Node import "${arg0.text}" in ${relPath}`);
          }
        }
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal) &&
        isForbiddenModuleSpec(node.argument.literal.text)
      ) {
        throw new Error(`Forbidden Node import type "${node.argument.literal.text}" in ${relPath}`);
      } else if (
        ts.isIdentifier(node) &&
        FORBIDDEN_GLOBALS.has(node.text) &&
        !isPropertyNameIdentifier(node)
      ) {
        throw new Error(`Forbidden Node global identifier "${node.text}" in ${relPath}`);
      }
      ts.forEachChild(node, checkNode);
    };
    checkNode(sf);
  }

  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2022.d.ts"],
    types: [],
    strict: true,
    noUncheckedIndexedAccess: true,
    noImplicitOverride: true,
    noFallthroughCasesInSwitch: true,
    isolatedModules: true,
    verbatimModuleSyntax: true,
    skipLibCheck: true,
    noEmit: true,
  });

  const diags = ts.getPreEmitDiagnostics(program);
  if (diags.length > 0) {
    process.stderr.write(
      `Isomorphic purity check ("types": []) failed:\n${formatDiagnostics(diags)}\n`,
    );
    process.exit(1);
  }
}

function rewriteRelativeSpecifiers(code, ext) {
  return code
    .replace(/(from\s+["'])(\.\.?\/[^"']+?)\.js(["'])/g, `$1$2.${ext}$3`)
    .replace(/(import\s*\(\s*["'])(\.\.?\/[^"']+?)\.js(["']\s*\))/g, `$1$2.${ext}$3`)
    .replace(/(require\s*\(\s*["'])(\.\.?\/[^"']+?)\.js(["']\s*\))/g, `$1$2.${ext}$3`);
}

function copyStageOutput(rootStageDir, jsExt, dtsExt) {
  function walk(currentDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const full = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = relative(rootStageDir, full);
      if (rel.endsWith(".d.ts")) {
        const target = join(DIST_DIR, `${rel.slice(0, -5)}.${dtsExt}`);
        mkdirSync(dirname(target), { recursive: true });
        const rewritten = rewriteRelativeSpecifiers(readFileSync(full, "utf8"), jsExt);
        writeFileSync(target, rewritten, "utf8");
      } else if (rel.endsWith(".js")) {
        const target = join(DIST_DIR, `${rel.slice(0, -3)}.${jsExt}`);
        mkdirSync(dirname(target), { recursive: true });
        const rewritten = rewriteRelativeSpecifiers(readFileSync(full, "utf8"), jsExt);
        const compacted = transformSync(rewritten, {
          loader: "js",
          target: "es2022",
          minify: true,
        }).code;
        writeFileSync(target, compacted, "utf8");
      }
    }
  }
  walk(rootStageDir);
}

function emitVariant(rootFiles, options, jsExt, dtsExt) {
  const stageDir = mkdtempSync(join(tmpdir(), `brainfsm-${jsExt}-`));
  try {
    const program = ts.createProgram(rootFiles, {
      ...options,
      rootDir: SRC_DIR,
      outDir: stageDir,
    });
    const emitResult = program.emit();
    const diags = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);
    if (diags.length > 0 || emitResult.emitSkipped) {
      process.stderr.write(`Build failed (${jsExt}):\n${formatDiagnostics(diags)}\n`);
      process.exit(1);
    }
    copyStageOutput(stageDir, jsExt, dtsExt);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function measureTransitiveMjsClosureGzip(entryFile) {
  const visited = new Set();
  const ordered = [];

  function visit(filePath) {
    const abs = resolve(filePath);
    if (visited.has(abs)) return;
    visited.add(abs);
    const content = readFileSync(abs, "utf8");
    const relRe = /(?:from|import)\s*["'](\.\.?\/[^"']+\.mjs)["']/g;
    for (const match of content.matchAll(relRe)) {
      visit(resolve(dirname(abs), match[1]));
    }
    ordered.push(content);
  }

  visit(entryFile);
  const combined = ordered.join("\n");
  return gzipSync(Buffer.from(combined, "utf8"), { level: 9 }).byteLength;
}

const allSrcFiles = collectTsFiles(SRC_DIR);
const isoFiles = ISOMORPHIC_DIRS.flatMap((dir) => collectTsFiles(dir));
const indexTs = join(SRC_DIR, "index.ts");
if (statSync(indexTs).isFile() && !isoFiles.includes(indexTs)) {
  isoFiles.push(indexTs);
}

assertIsomorphicPurity(isoFiles);

rmSync(DIST_DIR, { recursive: true, force: true });
mkdirSync(DIST_DIR, { recursive: true });

const sharedCompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  lib: ["lib.es2022.d.ts"],
  strict: true,
  noUncheckedIndexedAccess: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  declaration: true,
  declarationMap: false,
  sourceMap: false,
  removeComments: true,
  isolatedModules: true,
  skipLibCheck: true,
  types: ["node"],
};

emitVariant(
  allSrcFiles,
  {
    ...sharedCompilerOptions,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    verbatimModuleSyntax: true,
  },
  "mjs",
  "d.mts",
);

emitVariant(
  allSrcFiles,
  {
    ...sharedCompilerOptions,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    verbatimModuleSyntax: false,
    esModuleInterop: true,
  },
  "cjs",
  "d.cts",
);

const coreGzipBytes = measureTransitiveMjsClosureGzip(join(DIST_DIR, "index.mjs"));
if (coreGzipBytes > K1_MAX_GZIP_BYTES) {
  process.stderr.write(
    `K1 bundle ceiling exceeded: dist/index.mjs transitive closure is ${coreGzipBytes} B gzipped (max ${K1_MAX_GZIP_BYTES} B)\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `brainfsm build ok: core closure ${coreGzipBytes} B gzipped (budget <= ${K1_MAX_GZIP_BYTES} B)\n`,
);
