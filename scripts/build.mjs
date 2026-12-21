#!/usr/bin/env node
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { transformSync } from "esbuild";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = join(ROOT, "src");
const DIST_DIR = join(ROOT, "dist");
const BUILD_TSCONFIG = join(ROOT, "tsconfig.build.json");
const K1_MAX_GZIP_BYTES = 4352;

const NODE_BUILTIN_SET = new Set(
  builtinModules.flatMap((mod) =>
    mod.startsWith("node:") ? [mod, mod.slice(5)] : [mod, `node:${mod}`],
  ),
);
const FORBIDDEN_GLOBALS = new Set(["process", "Buffer", "__dirname", "__filename", "global"]);
const GLOBAL_HOSTS = new Set(["globalThis", "global"]);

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
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ts.isMethodSignature(parent) && parent.name === node) return true;
  if (ts.isEnumMember(parent) && parent.name === node) return true;
  return false;
}

function loadIsomorphicBuildConfig() {
  const readRes = ts.readConfigFile(BUILD_TSCONFIG, ts.sys.readFile);
  if (readRes.error) {
    throw new Error(`Failed reading tsconfig.build.json:\n${formatDiagnostics([readRes.error])}`);
  }
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, ROOT);
  if (parsed.errors.length > 0) {
    throw new Error(`Invalid tsconfig.build.json:\n${formatDiagnostics(parsed.errors)}`);
  }
  return parsed;
}

function unwrapTsWrappers(expr) {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression?.(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function assertIsomorphicPurity(parsedIsoConfig) {
  const files = parsedIsoConfig.fileNames.sort();
  if (files.length === 0) {
    throw new Error("tsconfig.build.json matched 0 isomorphic source files");
  }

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
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        const spec = node.moduleReference.expression.text;
        if (isForbiddenModuleSpec(spec)) {
          throw new Error(`Forbidden isomorphic import=require specifier "${spec}" in ${relPath}`);
        }
      } else if (ts.isCallExpression(node)) {
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall =
          ts.isIdentifier(node.expression) && node.expression.text === "require";
        if (
          ts.isIdentifier(node.expression) &&
          (node.expression.text === "eval" || node.expression.text === "Function")
        ) {
          throw new Error(
            `Forbidden dynamic code evaluation (${node.expression.text}) in isomorphic module ${relPath}`,
          );
        }
        if (isDynamicImport || isRequireCall) {
          const arg0 = node.arguments[0];
          if (!arg0 || !ts.isStringLiteralLike(arg0)) {
            throw new Error(
              `Forbidden non-literal dynamic import/require in isomorphic module ${relPath}`,
            );
          }
          if (isForbiddenModuleSpec(arg0.text)) {
            throw new Error(`Forbidden dynamic Node import "${arg0.text}" in ${relPath}`);
          }
        }
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "Reflect" &&
          node.expression.name.text === "get"
        ) {
          const targetArg = node.arguments[0] ? unwrapTsWrappers(node.arguments[0]) : undefined;
          if (targetArg && ts.isIdentifier(targetArg) && GLOBAL_HOSTS.has(targetArg.text)) {
            throw new Error(`Forbidden Reflect.get(${targetArg.text}, ...) in ${relPath}`);
          }
        }
      } else if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Function"
      ) {
        throw new Error(`Forbidden new Function(...) in isomorphic module ${relPath}`);
      } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
        throw new Error(
          `Forbidden MetaProperty (${node.getText(sf)}) in isomorphic module ${relPath}`,
        );
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteralLike(node.argument.literal) &&
        isForbiddenModuleSpec(node.argument.literal.text)
      ) {
        throw new Error(`Forbidden Node import type "${node.argument.literal.text}" in ${relPath}`);
      } else if (ts.isPropertyAccessExpression(node)) {
        const host = unwrapTsWrappers(node.expression);
        if (
          ts.isIdentifier(host) &&
          GLOBAL_HOSTS.has(host.text) &&
          FORBIDDEN_GLOBALS.has(node.name.text)
        ) {
          throw new Error(
            `Forbidden Node global access "${host.text}.${node.name.text}" in ${relPath}`,
          );
        }
      } else if (ts.isElementAccessExpression(node)) {
        const host = unwrapTsWrappers(node.expression);
        if (ts.isIdentifier(host) && GLOBAL_HOSTS.has(host.text)) {
          if (
            !node.argumentExpression ||
            !ts.isStringLiteralLike(node.argumentExpression) ||
            FORBIDDEN_GLOBALS.has(node.argumentExpression.text)
          ) {
            throw new Error(`Forbidden Node global element access on "${host.text}" in ${relPath}`);
          }
        }
      } else if (
        ts.isIdentifier(node) &&
        !isPropertyNameIdentifier(node) &&
        (FORBIDDEN_GLOBALS.has(node.text) ||
          (node.text === "globalThis" &&
            !ts.isPropertyAccessExpression(node.parent) &&
            !ts.isElementAccessExpression(node.parent) &&
            !(
              ts.isCallExpression(node.parent) &&
              node.parent.arguments[0] === node &&
              ((ts.isIdentifier(node.parent.expression) &&
                node.parent.expression.text === "defSym") ||
                (ts.isPropertyAccessExpression(node.parent.expression) &&
                  ts.isIdentifier(node.parent.expression.expression) &&
                  node.parent.expression.expression.text === "Object" &&
                  node.parent.expression.name.text === "getOwnPropertyDescriptor" &&
                  node.parent.arguments[1] &&
                  ts.isIdentifier(node.parent.arguments[1]) &&
                  node.parent.arguments[1].text === "INTERNAL_SYMBOL"))
            )))
      ) {
        throw new Error(`Forbidden Node global identifier "${node.text}" in ${relPath}`);
      }
      ts.forEachChild(node, checkNode);
    };
    checkNode(sf);
  }

  const program = ts.createProgram(files, {
    ...parsedIsoConfig.options,
    types: [],
    noEmit: true,
  });

  const diags = ts.getPreEmitDiagnostics(program);
  if (diags.length > 0) {
    throw new Error(`Isomorphic purity check ("types": []) failed:\n${formatDiagnostics(diags)}`);
  }
}

function collectRelativeSpecifierLiterals(code, isDeclarationFile) {
  const sf = ts.createSourceFile(
    isDeclarationFile ? "mod.d.ts" : "mod.ts",
    code,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const literals = [];
  const visitNode = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      literals.push(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      literals.push(node.moduleReference.expression);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      literals.push(node.argument.literal);
    } else if (ts.isCallExpression(node)) {
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const arg0 = node.arguments[0];
      if ((isDynImport || isRequire) && arg0 && ts.isStringLiteral(arg0)) {
        literals.push(arg0);
      }
    }
    ts.forEachChild(node, visitNode);
  };
  visitNode(sf);
  return { sf, literals };
}

function rewriteRelativeSpecifiers(code, ext, isDeclarationFile = false) {
  const { sf, literals } = collectRelativeSpecifierLiterals(code, isDeclarationFile);
  const edits = [];
  for (const lit of literals) {
    const spec = lit.text;
    if ((spec.startsWith("./") || spec.startsWith("../")) && spec.endsWith(".js")) {
      const start = lit.getStart(sf) + 1;
      const end = lit.getEnd() - 1;
      edits.push({ start, end, replacement: `${spec.slice(0, -3)}.${ext}` });
    }
  }
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  for (const ed of edits) {
    out = out.slice(0, ed.start) + ed.replacement + out.slice(ed.end);
  }
  return out;
}

function copyStageOutput(rootStageDir, outDistDir, jsExt, dtsExt) {
  function walk(currentDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const full = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = relative(rootStageDir, full);
      if (rel.endsWith(".d.ts")) {
        const target = join(outDistDir, `${rel.slice(0, -5)}.${dtsExt}`);
        mkdirSync(dirname(target), { recursive: true });
        const rewritten = rewriteRelativeSpecifiers(readFileSync(full, "utf8"), jsExt, true);
        writeFileSync(target, rewritten, "utf8");
      } else if (rel.endsWith(".js")) {
        const target = join(outDistDir, `${rel.slice(0, -3)}.${jsExt}`);
        mkdirSync(dirname(target), { recursive: true });
        const rewritten = rewriteRelativeSpecifiers(readFileSync(full, "utf8"), jsExt, false);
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

function emitVariant(rootFiles, outDistDir, options, jsExt, dtsExt) {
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
      throw new Error(`Build failed (${jsExt}):\n${formatDiagnostics(diags)}`);
    }
    copyStageOutput(stageDir, outDistDir, jsExt, dtsExt);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Walks every static import and re-export of an `.mjs` entry and measures the gzipped closure.
 * Returns the bytes and the visited module paths, in visit order, so a test can check which files
 * the core closure holds.
 */
export function measureTransitiveMjsClosureGzip(entryFile) {
  const visited = new Set();
  const ordered = [];
  const files = [];

  function visit(filePath) {
    const abs = resolve(filePath);
    if (visited.has(abs)) return;
    visited.add(abs);
    const content = readFileSync(abs, "utf8");
    const { literals } = collectRelativeSpecifierLiterals(content, false);
    for (const lit of literals) {
      const spec = lit.text;
      if ((spec.startsWith("./") || spec.startsWith("../")) && spec.endsWith(".mjs")) {
        visit(resolve(dirname(abs), spec));
      }
    }
    ordered.push(content);
    files.push(abs);
  }

  visit(entryFile);
  const combined = ordered.join("\n");
  return { bytes: gzipSync(Buffer.from(combined, "utf8"), { level: 9 }).byteLength, files };
}

function main() {
  const parsedIsoConfig = loadIsomorphicBuildConfig();
  assertIsomorphicPurity(parsedIsoConfig);

  const allSrcFiles = collectTsFiles(SRC_DIR);
  if (allSrcFiles.length === 0 || !statSync(join(SRC_DIR, "index.ts")).isFile()) {
    throw new Error("Missing src/index.ts");
  }

  const sharedCompilerOptions = {
    ...parsedIsoConfig.options,
    declaration: true,
    declarationMap: false,
    sourceMap: false,
    removeComments: true,
    types: ["node"],
  };

  const isPidAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return Boolean(err && typeof err === "object" && "code" in err && err.code === "EPERM");
    }
  };

  const hostTag =
    hostname()
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .slice(0, 48) || "host";
  const STALE_LOCK_MAX_AGE_MS = 10 * 60 * 1000;
  const STALE_CANDIDATE_MAX_AGE_MS = 60 * 1000;
  const lockCacheDir = join(ROOT, "node_modules", ".cache");
  mkdirSync(lockCacheDir, { recursive: true });
  const buildLockDir = join(lockCacheDir, "brainfsm-build.lock");
  const myOwnerEntry = `owner-${hostTag}-${process.pid}`;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  let lockAcquired = false;
  for (let spin = 0; spin < 1200; spin++) {
    const candidateLockDir = join(
      lockCacheDir,
      `.brainfsm-lock-${hostTag}-${process.pid}-${Date.now()}-${spin}`,
    );
    try {
      mkdirSync(candidateLockDir);
      writeFileSync(join(candidateLockDir, myOwnerEntry), `${hostTag}:${process.pid}`, "utf8");
      renameSync(candidateLockDir, buildLockDir);
      lockAcquired = true;
      break;
    } catch (lockErr) {
      rmSync(candidateLockDir, { recursive: true, force: true });
      const errCode =
        lockErr && typeof lockErr === "object" && "code" in lockErr ? String(lockErr.code) : "";
      if (
        errCode !== "EEXIST" &&
        errCode !== "ENOTEMPTY" &&
        errCode !== "EBUSY" &&
        errCode !== "EPERM" &&
        errCode !== "ENOENT"
      ) {
        throw lockErr;
      }
      try {
        const nowMs = Date.now();
        for (const name of readdirSync(buildLockDir)) {
          const ownerPath = join(buildLockDir, name);
          const m = /^owner-([A-Za-z0-9_-]+)-(\d+)$/.exec(name);
          let reclaim = Boolean(m && m[1] === hostTag && !isPidAlive(Number(m[2])));
          if (!reclaim) {
            try {
              reclaim = nowMs - statSync(ownerPath).mtimeMs > STALE_LOCK_MAX_AGE_MS;
            } catch {}
          }
          if (reclaim) {
            try {
              unlinkSync(ownerPath);
            } catch {}
          }
        }
        rmdirSync(buildLockDir);
        continue;
      } catch {
        // Live owner entry keeps buildLockDir non-empty (ENOTEMPTY); wait briefly and retry.
      }
      Atomics.wait(sleepBuf, 0, 0, 50);
    }
  }
  if (!lockAcquired) {
    throw new Error("Timed out waiting for brainfsm build lock");
  }
  try {
    const nowMs = Date.now();
    for (const entry of readdirSync(lockCacheDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(".brainfsm-lock-")) continue;
      const candPath = join(lockCacheDir, entry.name);
      const cm = /^\.brainfsm-lock-([A-Za-z0-9_-]+)-(\d+)-/.exec(entry.name);
      const sameHostDead = Boolean(cm && cm[1] === hostTag && !isPidAlive(Number(cm[2])));
      let expired = sameHostDead;
      if (!expired) {
        try {
          expired = nowMs - statSync(candPath).mtimeMs > STALE_CANDIDATE_MAX_AGE_MS;
        } catch {}
      }
      if (expired) {
        rmSync(candPath, { recursive: true, force: true });
      }
    }
  } catch {}

  let stagedDistDir = null;
  let oldDistDir = null;
  let cleanupOldDist = false;
  try {
    let distPresentAtStart = false;
    try {
      statSync(DIST_DIR);
      distPresentAtStart = true;
    } catch {}
    for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        (entry.name.startsWith(".dist-stage-") || entry.name.startsWith(".dist-old-"))
      ) {
        const m = /^\.dist-(stage|old)-([A-Za-z0-9_-]+)-(\d+)-/.exec(entry.name);
        if (!m || m[2] !== hostTag || isPidAlive(Number(m[3]))) continue;
        if (m[1] === "old" && !distPresentAtStart) {
          try {
            renameSync(join(ROOT, entry.name), DIST_DIR);
            distPresentAtStart = true;
            continue;
          } catch {}
        }
        rmSync(join(ROOT, entry.name), { recursive: true, force: true });
      }
    }

    stagedDistDir = mkdtempSync(join(ROOT, `.dist-stage-${hostTag}-${process.pid}-`));
    chmodSync(stagedDistDir, 0o755);
    emitVariant(
      allSrcFiles,
      stagedDistDir,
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
      stagedDistDir,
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

    const coreGzipBytes = measureTransitiveMjsClosureGzip(join(stagedDistDir, "index.mjs")).bytes;
    if (coreGzipBytes > K1_MAX_GZIP_BYTES) {
      throw new Error(
        `K1 bundle ceiling exceeded: dist/index.mjs transitive closure is ${coreGzipBytes} B gzipped (max ${K1_MAX_GZIP_BYTES} B)`,
      );
    }

    let distExists = false;
    try {
      statSync(DIST_DIR);
      distExists = true;
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        distExists = false;
      } else {
        throw err;
      }
    }
    if (distExists) {
      oldDistDir = mkdtempSync(join(ROOT, `.dist-old-${hostTag}-${process.pid}-`));
      rmSync(oldDistDir, { recursive: true, force: true });
      renameSync(DIST_DIR, oldDistDir);
    }
    try {
      renameSync(stagedDistDir, DIST_DIR);
      cleanupOldDist = true;
    } catch (swapErr) {
      if (oldDistDir) {
        try {
          renameSync(oldDistDir, DIST_DIR);
          cleanupOldDist = true;
        } catch {
          // Preserve oldDistDir on disk when restore also fails so prior build is recoverable.
        }
      }
      throw swapErr;
    }

    process.stdout.write(
      `brainfsm build ok: core closure ${coreGzipBytes} B gzipped (budget <= ${K1_MAX_GZIP_BYTES} B)\n`,
    );
  } finally {
    if (stagedDistDir) {
      rmSync(stagedDistDir, { recursive: true, force: true });
    }
    if (oldDistDir && cleanupOldDist) {
      rmSync(oldDistDir, { recursive: true, force: true });
    }
    if (lockAcquired) {
      try {
        unlinkSync(join(buildLockDir, myOwnerEntry));
      } catch {}
      try {
        rmdirSync(buildLockDir);
      } catch {}
    }
  }
}

// Build only when run as a script: a test imports this file to reuse the closure walk.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  }
}
