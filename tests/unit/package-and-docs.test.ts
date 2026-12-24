import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

function linkBrainfsm(target: string, nodeModulesDir: string): void {
  mkdirSync(join(nodeModulesDir, "@braingrid"), { recursive: true });
  symlinkSync(target, join(nodeModulesDir, "@braingrid", "brainfsm"));
}

const ROOT = resolve(import.meta.dirname, "..", "..");
const requireFromTest = createRequire(import.meta.url);

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, "scripts", "build.mjs")], {
    cwd: ROOT,
    stdio: "pipe",
  });
}, 60_000);

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

function collectEsmClosure(entryPath: string, seen = new Set<string>()): string[] {
  const abs = resolve(entryPath);
  if (seen.has(abs)) return [];
  seen.add(abs);
  const src = readFileSync(abs, "utf8");
  const files: string[] = [];
  const importRegex = /(?:from|import)\s*(?:\(\s*)?['"](\.[^'"]+)['"]/g;
  for (let m = importRegex.exec(src); m !== null; m = importRegex.exec(src)) {
    const dep = resolve(dirname(abs), m[1] ?? "");
    files.push(...collectEsmClosure(dep, seen));
  }
  files.push(abs);
  return files;
}

function githubHeadingSlug(rawHeading: string): string {
  return rawHeading
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-");
}

function extractHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})\s+(.+)$/.exec(line);
    if (!match) continue;
    const base = githubHeadingSlug(match[2] ?? "");
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

function stripFencedAndInlineCode(markdown: string): string {
  const lines: string[] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      lines.push(line.replace(/`[^`]*`/g, " "));
    }
  }
  return lines.join("\n");
}

/** K1: the core ceiling, each gzip measurement of the core in bytes (FSM-27 D3). */
const K1 = 4352;

describe("Package Purity, Dual ESM/CJS Interop, Head-to-Head Benchmarks, and Docs (AC16, AC18-AC20)", () => {
  it("FSM-1 AC16: Built package has zero runtime dependencies, zero Node globals or imports in isomorphic subpaths, valid ESM/CJS exports, and a transitive core bundle within K1", {
    timeout: 60_000,
  }, async () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      exports: Record<string, unknown>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toHaveLength(0);
    expect(Object.keys(pkg.exports)).toEqual(
      expect.arrayContaining([".", "./runner", "./testing", "./mermaid", "./flow"]),
    );

    // 1. Compile isomorphic source files programmatically with types: [] (zero @types/node).
    const isomorphicFiles = [
      join(ROOT, "src", "index.ts"),
      ...walkFiles(join(ROOT, "src", "core")).filter((f) => f.endsWith(".ts")),
      ...walkFiles(join(ROOT, "src", "runner")).filter((f) => f.endsWith(".ts")),
      ...walkFiles(join(ROOT, "src", "mermaid")).filter((f) => f.endsWith(".ts")),
      ...walkFiles(join(ROOT, "src", "flow")).filter((f) => f.endsWith(".ts")),
    ];

    const program = ts.createProgram(isomorphicFiles, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      lib: ["lib.es2022.d.ts"],
      types: [],
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual(
      [],
    );

    // 2. Scan src/core, src/runner, and src/mermaid for Node imports and globals.
    const forbiddenNodePattern =
      /\b(?:node:[a-z0-9_/]+|process|Buffer|__dirname|__filename)\b|from\s+['"](?:fs|path|url|zlib|worker_threads|sqlite)['"]/;
    for (const file of isomorphicFiles) {
      const text = readFileSync(file, "utf8");
      expect(forbiddenNodePattern.test(text), `Forbidden Node token in ${file}`).toBe(false);
    }

    // 3. Load all 4 subpaths via ESM import() and CJS createRequire, and run ESM machine in CJS runner.
    const esmCore = await import(pathToFileURL(join(ROOT, "dist", "index.mjs")).href);
    const esmRunner = await import(pathToFileURL(join(ROOT, "dist", "runner", "index.mjs")).href);
    const esmTesting = await import(pathToFileURL(join(ROOT, "dist", "testing", "index.mjs")).href);
    const esmMermaid = await import(pathToFileURL(join(ROOT, "dist", "mermaid", "index.mjs")).href);

    const cjsCore = requireFromTest(join(ROOT, "dist", "index.cjs"));
    const cjsRunner = requireFromTest(join(ROOT, "dist", "runner", "index.cjs"));
    const cjsTesting = requireFromTest(join(ROOT, "dist", "testing", "index.cjs"));
    const cjsMermaid = requireFromTest(join(ROOT, "dist", "mermaid", "index.cjs"));

    expect(typeof esmCore.defineMachine).toBe("function");
    expect(typeof esmRunner.createRunner).toBe("function");
    expect(typeof esmTesting.verifyMachine).toBe("function");
    expect(typeof esmMermaid.toMermaid).toBe("function");
    expect(typeof cjsCore.defineMachine).toBe("function");
    expect(typeof cjsRunner.createRunner).toBe("function");
    expect(typeof cjsTesting.verifyMachine).toBe("function");
    expect(typeof cjsMermaid.toMermaid).toBe("function");

    // Cross-realm interop: build machine with ESM, run inside CJS runner, CJS verifier, and CJS Mermaid!
    const esmMachine = esmCore.defineMachine({
      name: "crossRealm",
      context: esmCore.context(),
      correlate: (c: { id: string }) => ({ entityId: c.id }),
      events: { ADVANCE: null },
      initial: "OPEN",
      terminal: ["DONE"],
      transitions: {
        OPEN: { ADVANCE: [{ to: "DONE", effects: ["PING"] }] },
        DONE: {},
      },
    });

    expect(cjsTesting.verifyMachine(esmMachine).violations).toHaveLength(0);
    expect(cjsMermaid.toMermaid(esmMachine)).toContain("stateDiagram-v2");

    const infoPayloads: Array<Record<string, unknown>> = [];
    let pingCount = 0;
    const runner = cjsRunner.createRunner(esmMachine, {
      adapter: {
        load: async () => ({
          state: "OPEN" as const,
          ctx: { id: "ent-7" },
          token: 1,
          row: { id: "ent-7" },
        }),
        compareAndSet: async () => ({
          applied: true as const,
          row: { id: "ent-7" },
        }),
      },
      effects: {
        PING: () => {
          pingCount++;
        },
      },
      logger: {
        info: (_msg: string, meta?: Record<string, unknown>) => {
          if (meta) infoPayloads.push(meta);
        },
        warn: () => {},
        error: () => {},
      },
    });
    const res = await runner.dispatch({ id: "ent-7" }, "ADVANCE");
    expect(res.ok).toBe(true);
    expect(pingCount).toBe(1);
    expect(infoPayloads[0]?.entityId).toBe("ent-7");

    // 4. Transitive .mjs closure of dist/index.mjs <= K1 bytes.
    const closureFiles = collectEsmClosure(join(ROOT, "dist", "index.mjs"));
    expect(closureFiles.length).toBeGreaterThanOrEqual(4);
    const concatenated = closureFiles.map((f) => readFileSync(f, "utf8")).join("\n");
    const gzipBytes = gzipSync(Buffer.from(concatenated, "utf8"), { level: 9 }).byteLength;
    expect(gzipBytes).toBeLessThanOrEqual(K1);

    // 5. All 15 Error subclass `.name` values survive consumer esbuild minification without class-name mangling.
    const { buildSync } = await import("esbuild");
    const minifiedErrBundle = buildSync({
      stdin: {
        contents: `
          import {
            NoTransitionError,
            GuardBlockedError,
            EntityNotFoundError,
            TransitionConflictError,
            OwnershipLostError,
            EffectsFailedError,
            InvalidMachineDefinitionError,
            InvalidRunnerConfigError,
            MachineVerificationError,
            MachineCorrelationError,
            GuardFaultError,
            MissingPayloadError,
            UnknownStateError,
            UnknownEventError,
            UpdateFaultError,
          } from "./dist/index.mjs";
          export const names = [
            new NoTransitionError("m", "A", "GO").name,
            new GuardBlockedError("m", "A", "GO").name,
            new EntityNotFoundError("m", "GO").name,
            new TransitionConflictError("m", "GO").name,
            new OwnershipLostError("m", "GO").name,
            new EffectsFailedError(
              "m",
              { ok: true, from: "A", to: "B", event: "GO", effects: ["E"], row: {}, attempts: 1, effectErrors: [] },
              [],
            ).name,
            new InvalidMachineDefinitionError("m", "bad").name,
            new InvalidRunnerConfigError("bad").name,
            new MachineVerificationError("m", []).name,
            new MachineCorrelationError([]).name,
            new GuardFaultError("m", "A", "GO", "A:GO:0", 0, new Error("x")).name,
            new MissingPayloadError("m", "GO", "A").name,
            new UnknownStateError("m", "Z", "GO").name,
            new UnknownEventError("m", "NOPE", "A").name,
            new UpdateFaultError("m", "A", "GO", "A:GO:0", 0, new Error("x")).name,
          ];
        `,
        resolveDir: ROOT,
        sourcefile: "err-names.mjs",
        loader: "js",
      },
      bundle: true,
      format: "cjs",
      platform: "browser",
      minify: true,
      write: false,
    });
    const modObj: { exports: { names?: string[] } } = { exports: {} };
    const evalCjs = new Function("module", "exports", minifiedErrBundle.outputFiles[0]?.text ?? "");
    evalCjs(modObj, modObj.exports);
    expect(modObj.exports.names).toEqual([
      "NoTransitionError",
      "GuardBlockedError",
      "EntityNotFoundError",
      "TransitionConflictError",
      "OwnershipLostError",
      "EffectsFailedError",
      "InvalidMachineDefinitionError",
      "InvalidRunnerConfigError",
      "MachineVerificationError",
      "MachineCorrelationError",
      "GuardFaultError",
      "MissingPayloadError",
      "UnknownStateError",
      "UnknownEventError",
      "UpdateFaultError",
    ]);

    // 6. Legacy moduleResolution: "node10" resolves unified types across brainfsm and all 3 subpaths.
    const node10Dir = join(ROOT, ".context", "node10-consumer-check");
    const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    rmSync(node10Dir, { recursive: true, force: true });
    mkdirSync(join(node10Dir, "node_modules"), { recursive: true });
    linkBrainfsm(ROOT, join(node10Dir, "node_modules"));
    const consumerFile = join(node10Dir, "consumer.ts");
    writeFileSync(
      consumerFile,
      `import { defineMachine } from "@braingrid/brainfsm";
import { createRunner } from "@braingrid/brainfsm/runner";
import { verifyMachine } from "@braingrid/brainfsm/testing";
import { toMermaid } from "@braingrid/brainfsm/mermaid";
const m = defineMachine({ name: "n10", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
verifyMachine(m);
toMermaid(m);
export const r = createRunner(m, {
  adapter: {
    load: async () => ({ state: "A" as const, ctx: {}, row: {} }),
    compareAndSet: async () => ({ applied: true, row: {} }),
  },
});
`,
      "utf8",
    );
    try {
      const prog = ts.createProgram([consumerFile], {
        strict: true,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        moduleResolution: ts.ModuleResolutionKind.Node10,
        skipLibCheck: false,
      });
      const diags = ts.getPreEmitDiagnostics(prog);
      expect(diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
    } finally {
      rmSync(node10Dir, { recursive: true, force: true });
    }
  });

  it("FSM-1 AC18: Head-to-head benchmark harness measures latency, heap, and tree-shaken gzipped bundles across all installed contenders", {
    timeout: 60_000,
  }, () => {
    const stdout = execFileSync(
      process.execPath,
      ["--expose-gc", join(ROOT, "scripts", "bench-report.mjs"), "--json"],
      { cwd: ROOT, encoding: "utf8", timeout: 45_000 },
    );
    const report = JSON.parse(stdout) as {
      contenders: Array<{
        id: string;
        packageName: string;
        version: string;
        nsPerOp: number;
        opsPerSec: number;
        heapDeltaBytes: number;
        treeShakenGzipBytes: number;
        packageClosureGzipBytes: number;
      }>;
    };

    expect(report.contenders).toHaveLength(9);
    const byId = new Map(report.contenders.map((c) => [c.id, c]));

    const readPkgVersion = (pkgDir: string) =>
      (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version: string })
        .version;

    const expectedVersions: Record<string, string> = {
      "brainfsm-transition": readPkgVersion(ROOT),
      "xstate-transition": readPkgVersion(join(ROOT, "node_modules", "xstate")),
      "xstate-actor": readPkgVersion(join(ROOT, "node_modules", "xstate")),
      robot3: readPkgVersion(join(ROOT, "node_modules", "robot3")),
      "zag-core": readPkgVersion(join(ROOT, "node_modules", "@zag-js", "core")),
      "xstate-store": readPkgVersion(join(ROOT, "node_modules", "@xstate", "store")),
      "typescript-fsm": readPkgVersion(join(ROOT, "node_modules", "typescript-fsm")),
      "ts-pattern": readPkgVersion(join(ROOT, "node_modules", "ts-pattern")),
      "worker-threads": process.versions.node,
    };

    for (const [id, expectedVersion] of Object.entries(expectedVersions)) {
      const row = byId.get(id);
      expect(row, `Missing contender ${id}`).toBeDefined();
      if (!row) continue;
      expect(row.version).toBe(expectedVersion);
      expect(Number.isFinite(row.nsPerOp) && row.nsPerOp > 0).toBe(true);
      expect(Number.isFinite(row.opsPerSec) && row.opsPerSec > 0).toBe(true);
      expect(Number.isFinite(row.heapDeltaBytes) && row.heapDeltaBytes >= 0).toBe(true);
      expect(Number.isFinite(row.treeShakenGzipBytes) && row.treeShakenGzipBytes >= 0).toBe(true);
      expect(Number.isFinite(row.packageClosureGzipBytes) && row.packageClosureGzipBytes >= 0).toBe(
        true,
      );
    }

    const brain = byId.get("brainfsm-transition");
    expect(brain).toBeDefined();
    if (!brain) return;
    expect(brain.treeShakenGzipBytes).toBeLessThanOrEqual(K1);
    expect(brain.packageClosureGzipBytes).toBeLessThanOrEqual(K1);

    const xstateStateless = byId.get("xstate-transition");
    expect(xstateStateless?.treeShakenGzipBytes).toBeGreaterThan(12_000);

    // Verify README anchors the exact deterministic tree-shaken and core-closure gzip bytes to the brainfsm row
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const brainTreeFmt = brain.treeShakenGzipBytes.toLocaleString("en-US");
    const brainClosureFmt = brain.packageClosureGzipBytes.toLocaleString("en-US");
    const brainRowLine = readme
      .split("\n")
      .find((line) => line.startsWith("| **`brainfsm` (`transition`, unguarded)** |"));
    expect(brainRowLine).toBeDefined();
    expect(brainRowLine).toContain(`\`${brain.version}\``);
    // The speed figures come from a published run: the row names it, and the note names the same run.
    const speedRun = brainRowLine?.match(/\(speed: `([^`]+)` run\)/)?.[1];
    expect(speedRun).toBeDefined();
    expect(readme).toContain(
      `Its latency, its throughput, its speed ratios and the hot paths below come from the published \`${speedRun}\` run`,
    );
    // Every line that quotes that latency names the same run.
    const latency = brainRowLine?.match(/\| \*\*`([\d.]+)`\*\* \|/)?.[1];
    expect(latency).toBeDefined();
    for (const file of ["README.md", "docs/architecture.md", "docs/comparison.md"]) {
      const quoting = readFileSync(join(ROOT, file), "utf8")
        .split("\n")
        .filter((line) => line.includes(`\`${latency}\``));
      expect(quoting.length, file).toBeGreaterThan(0);
      for (const line of quoting) expect(line, file).toContain(`\`${speedRun}\``);
    }
    // The comparison names brainfsm by the package.json version, and one bracket holds each note.
    const comparison = readFileSync(join(ROOT, "docs/comparison.md"), "utf8");
    const labels = [...comparison.matchAll(/`brainfsm` \(`([^`]+)`\)/g)].map((m) => m[1]);
    // The section heading and the matrix header each name the version: both labels must match.
    expect(labels).toEqual([brain.version, brain.version]);
    expect(comparison).not.toMatch(/`brainfsm` \(`[^`]+`\) \(`/);
    expect(brainRowLine).toContain(`\`${brainTreeFmt}\``);
    expect(brainRowLine).toContain(`\`${brainClosureFmt}\``);
    const heroLine = readme.split("\n").find((line) => line.startsWith("- **Small and fast.**"));
    expect(heroLine).toBeDefined();
    expect(heroLine).toContain(`\`${brainTreeFmt}\``);
    expect(heroLine).toContain(`\`${brainClosureFmt}\``);

    // CHANGELOG.md and docs/changelog.md are release history (FSM-6): their size figures are the
    // ones each release shipped with, so they are not pinned to the live build here.

    // Verify the full matrix in docs/comparison.md and the README summary row never drift from the benchmark table / bench:report
    const comparisonDoc = readFileSync(join(ROOT, "docs", "comparison.md"), "utf8");
    const matrixLatencyLine = comparisonDoc
      .split("\n")
      .find((line) => line.startsWith("| **2. Latency (`ns/op`)** |"));
    const matrixGzipLine = comparisonDoc
      .split("\n")
      .find((line) => line.startsWith("| **3. Tree-shaken gzip** |"));
    const readmeMatrixLatencyLine = readme
      .split("\n")
      .find((line) => line.startsWith("| Latency per transition |"));
    expect(matrixLatencyLine).toBeDefined();
    expect(matrixGzipLine).toBeDefined();
    expect(matrixGzipLine).toContain(`\`${brainTreeFmt}\` B`);
    // The size comes from this tree, not from the version in the column header: the cell says so.
    expect(matrixGzipLine).toContain(`**\`${brainTreeFmt}\` B** (measured on the current source)`);
    const brainNsInTable = /\*\*`([0-9.]+)`\*\*/.exec(brainRowLine ?? "")?.[1];
    expect(brainNsInTable).toBeDefined();
    expect(matrixLatencyLine).toContain(`**\`${brainNsInTable}\`**`);
    expect(readmeMatrixLatencyLine).toContain(`**\`${brainNsInTable}\` ns**`);
    // The README hero bullet quotes the same unguarded latency
    expect(heroLine).toContain(`\`${brainNsInTable}\` ns`);

    const pkgJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    expect(pkgJson.peerDependencies?.typescript).toBe(">=5.4.0");
    expect(pkgJson.peerDependenciesMeta?.typescript?.optional).toBe(true);

    for (const rivalId of [
      "xstate-transition",
      "xstate-actor",
      "robot3",
      "zag-core",
      "xstate-store",
      "typescript-fsm",
      "ts-pattern",
      "worker-threads",
    ]) {
      const rival = byId.get(rivalId);
      expect(rival).toBeDefined();
      if (!rival) continue;
      expect(
        brain.opsPerSec,
        `Expected brainfsm (${brain.opsPerSec} ops/s) > ${rivalId} (${rival.opsPerSec} ops/s)`,
      ).toBeGreaterThan(rival.opsPerSec);
      if (rival.treeShakenGzipBytes > 0) {
        expect(readme).toContain(`\`${rival.treeShakenGzipBytes.toLocaleString("en-US")}\``);
      }
      if (rival.packageClosureGzipBytes > 0) {
        expect(readme).toContain(`\`${rival.packageClosureGzipBytes.toLocaleString("en-US")}\``);
      }
    }
  });

  it("FSM-1 AC19.1: 5 persistence adapters (Prisma, Supabase RPC, Drizzle ORM, node-postgres pg, node:sqlite) and durable workflow step snippet compile under tsc --strict", {
    timeout: 60_000,
  }, async () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    // The README keeps the node-postgres recipe; docs/adapters.md holds the other five
    const recipeSources = [readme, readFileSync(join(ROOT, "docs", "adapters.md"), "utf8")];
    const snippetRegex = /```ts snippet="([^"]+)"\n([\s\S]*?)```/g;
    const snippets = new Map<string, string>();
    for (const source of recipeSources) {
      for (let m = snippetRegex.exec(source); m !== null; m = snippetRegex.exec(source)) {
        if (m[1] && m[2]) {
          expect(snippets.has(m[1]), `Duplicate recipe snippet ${m[1]}`).toBe(false);
          snippets.set(m[1], m[2]);
        }
      }
    }

    const expectedSnippets = [
      "adapter-pg",
      "adapter-prisma",
      "adapter-supabase",
      "adapter-drizzle",
      "adapter-sqlite",
      "adapter-workflow",
    ];
    expect([...snippets.keys()]).toEqual(expectedSnippets);

    // Verify CAS + fence enforcement in snippets
    expect(snippets.get("adapter-prisma")).toContain("isOwned:");
    expect(snippets.get("adapter-prisma")).toContain("leaseToken: row.leaseToken");
    expect(snippets.get("adapter-prisma")).toContain("deferEffects:");
    expect(snippets.get("adapter-supabase")).toContain('rpc("cas_research_run"');
    expect(snippets.get("adapter-supabase")).toContain("p_lease_token: row.lease_token");
    expect(snippets.get("adapter-drizzle")).toContain("casUpdateOrder");
    expect(snippets.get("adapter-pg")).toContain("UPDATE jobs");
    expect(snippets.get("adapter-pg")).toContain("worker_fence = $6");
    expect(snippets.get("adapter-pg")).toContain("isOwned:");
    expect(snippets.get("adapter-sqlite")).toContain("UPDATE tasks SET status = ?");
    expect(snippets.get("adapter-sqlite")).toContain("RETURNING id, tenant_id, status, version");
    expect(snippets.get("adapter-workflow")).toContain('step.run("cas-queued-to-running"');

    // Every README adapter snippet must ALSO pass the project's own correlation scanner with 0 offences
    const { scanCorrelatedMachinesInSource, scanCorrelatedMachines } = requireFromTest(
      join(ROOT, "dist", "testing", "index.cjs"),
    ) as {
      scanCorrelatedMachinesInSource: (
        file: string,
        source: string,
      ) => { checkedMachines: number; offences: readonly unknown[] };
      scanCorrelatedMachines: unknown;
    };
    expect(typeof scanCorrelatedMachines).toBe("function");
    for (const [id, code] of snippets.entries()) {
      const scanRes = scanCorrelatedMachinesInSource(`${id}.ts`, code);
      expect(scanRes.checkedMachines, `Expected 1 machine in ${id}`).toBe(1);
      expect(scanRes.offences, `Correlation offence in README snippet ${id}`).toEqual([]);
    }

    // Compile all 6 snippets against the live TypeScript compiler under strict: true!
    const virtualDir = join(ROOT, ".context", "doc-snippets-check");
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      baseUrl: ROOT,
      paths: {
        "@braingrid/brainfsm": ["./src/index.ts"],
        "@braingrid/brainfsm/runner": ["./src/runner/index.ts"],
        "@braingrid/brainfsm/testing": ["./src/testing/index.ts"],
        "@braingrid/brainfsm/mermaid": ["./src/mermaid/index.ts"],
        "@braingrid/brainfsm/flow": ["./src/flow/index.ts"],
      },
    };

    const virtualFiles = new Map<string, string>();
    for (const [id, code] of snippets.entries()) {
      virtualFiles.set(resolve(virtualDir, `${id}.ts`), code);
    }
    // Verify makeSqliteAdapter accepts a real node:sqlite DatabaseSync instance under strict TypeScript
    virtualFiles.set(
      resolve(virtualDir, "adapter-sqlite-driver-bind.ts"),
      `import { DatabaseSync } from "node:sqlite";
       import { makeSqliteAdapter } from "./adapter-sqlite.js";
       export const boundSqliteAdapter = makeSqliteAdapter(new DatabaseSync(":memory:"));`,
    );

    // Also extract and typecheck Quickstart blocks 1-4 from README.md (and run correlation scan on Quickstart block 1)
    const quickstartSection =
      readme
        .split("## 60-Second Quickstart")[1]
        ?.split("## Architecture and Measured Benchmarks")[0] ?? "";
    const qsTsBlocks = [...quickstartSection.matchAll(/```ts\n([\s\S]*?)```/g)].map(
      (m) => m[1] ?? "",
    );
    expect(qsTsBlocks).toHaveLength(4);
    const qsMachineScan = scanCorrelatedMachinesInSource(
      "machines/research-run.ts",
      qsTsBlocks[0] ?? "",
    );
    expect(qsMachineScan).toEqual({ checkedMachines: 1, offences: [] });
    virtualFiles.set(resolve(virtualDir, "machines/research-run.ts"), qsTsBlocks[0] ?? "");
    virtualFiles.set(
      resolve(virtualDir, "quickstart-ui-and-ci.ts"),
      `import type { MachineState } from "@braingrid/brainfsm";
       import { type AdapterFor, createRunner } from "@braingrid/brainfsm/runner";
       import { type ResearchRunContext, researchRunMachine } from "./machines/research-run.js";
       declare const run: ResearchRunContext & { readonly status: MachineState<typeof researchRunMachine> };
       declare const myDatabaseAdapter: AdapterFor<typeof researchRunMachine, { tenantId: string; id: string }, number, ResearchRunContext>;
       declare const queue: { send(topic: string, key: { tenantId: string; id: string }): Promise<void> };
       declare const providers: { launch(id: string): Promise<void>; abort(id: string): Promise<void> };
       declare const synthesizer: { start(id: string): Promise<void>; retry(id: string): Promise<void> };
       declare const reports: { publish(id: string): Promise<void> };
       declare const metrics: { increment(metric: string, key: { tenantId: string; id: string }): Promise<void> };
       export function checkQuickstartUi() {
         ${qsTsBlocks[1] ?? ""}
         return [canCancel, allDeclaredEvents, guardPassingEvents];
       }
       export async function checkQuickstartRunnerAndCi() {
         ${(qsTsBlocks[2] ?? "").replace(/import\s+[^\n]+\n/g, "")}
         return result;
       }
       ${(qsTsBlocks[3] ?? "").replace('import { researchRunMachine } from "./machines/research-run.js";', "export async function checkQuickstartCi() {").replace("const diagram = toMermaid(researchRunMachine);", "const diagram = toMermaid(researchRunMachine); return diagram; }")}`,
    );
    // Verify explicit `undefined` on all optional properties compiles cleanly under exactOptionalPropertyTypes: true
    virtualFiles.set(
      resolve(virtualDir, "exact-optional-props.ts"),
      `import { context, defineMachine } from "@braingrid/brainfsm";
       import { createRunner } from "@braingrid/brainfsm/runner";
       import { toMermaid } from "@braingrid/brainfsm/mermaid";
       import { assertCorrelatedMachines, verifyMachine } from "@braingrid/brainfsm/testing";

       export const corr = (c: { id: string }) => ({ rowId: c.id });
       export const m = defineMachine({
         name: "exactOpt",
         context: context<{ id: string }>(),
         events: { GO: null },
         initial: "A",
         terminal: undefined,
         correlate: corr,
         shared: undefined,
         transitions: {
           A: { GO: [{ to: "B", guard: undefined, effects: undefined }] },
           B: {},
         },
       });
       export function checkExactOptional() {
         verifyMachine(m, { allowUnreachable: undefined });
         toMermaid(m, { direction: undefined });
         const runner = createRunner(m, {
           adapter: {
             load: async () => ({ state: "A" as const, ctx: { id: "1" }, token: undefined, row: {} }),
             compareAndSet: async () => ({ applied: false as const, current: undefined }),
           },
           maxAttempts: undefined,
           logger: undefined,
         });
         void runner.dispatch("1", "GO", { isOwned: undefined, deferEffects: undefined });
         void assertCorrelatedMachines({ rootDir: "src", include: undefined, exclude: undefined });
       }`,
    );

    // Parse every runtime export and type listed in docs/api.md `## Exports by Entrypoint` and compile imports under tsc --strict
    const apiDoc = readFileSync(join(ROOT, "docs", "api.md"), "utf8");
    const apiSummarySection =
      apiDoc.split("## Exports by Entrypoint")[1]?.split("## Usage Notes")[0] ?? "";
    // README's API Summary names only functions that the entrypoints export
    const readmeApiSection = readme.split("## API Summary")[1]?.split("## License")[0] ?? "";
    for (const fn of [
      "defineMachine",
      "createRunner",
      "verifyMachine",
      "assertCorrelatedMachines",
      "toMermaid",
      "safeCorrelate",
    ]) {
      expect(readmeApiSection).toContain(`| \`${fn}\` |`);
      expect(apiSummarySection).toContain(`\`${fn}\``);
    }
    const apiRows = apiSummarySection
      .split("\n")
      .filter((line) => line.startsWith("| `@braingrid/brainfsm"));
    expect(apiRows).toHaveLength(5);
    const apiCheckLines: string[] = [];
    for (const row of apiRows) {
      const cells = row.split("|").map((c) => c.trim());
      const subpath = (cells[1] ?? "").replace(/`/g, "");
      const symbolsCell = cells[2] ?? "";
      const [runtimePart = "", typesPart = ""] = symbolsCell.split("; types ");
      const runtimeSymbols = [...runtimePart.matchAll(/`([A-Za-z0-9_]+)`/g)].map((m) => m[1]);
      const typeSymbols = [...typesPart.matchAll(/`([A-Za-z0-9_]+)`/g)].map((m) => m[1]);
      expect(runtimeSymbols.length).toBeGreaterThan(0);
      expect(typeSymbols.length).toBeGreaterThan(0);
      const specAlias = subpath.replace(/[^a-z0-9]/gi, "_");
      apiCheckLines.push(
        `import { ${runtimeSymbols.map((s) => `${s} as rt_${specAlias}_${s}`).join(", ")} } from "${subpath}";`,
      );
      apiCheckLines.push(
        `export type { ${typeSymbols.map((s) => `${s} as ty_${specAlias}_${s}`).join(", ")} } from "${subpath}";`,
      );
      apiCheckLines.push(
        `export const check_${specAlias} = [${runtimeSymbols.map((s) => `rt_${specAlias}_${s}`).join(", ")}];`,
      );
    }
    virtualFiles.set(resolve(virtualDir, "api-summary-exports.ts"), apiCheckLines.join("\n"));

    // Internal symbols and evaluation types must NOT leak from the root "@braingrid/brainfsm" entrypoint
    virtualFiles.set(
      resolve(virtualDir, "no-internal-type-leaks.ts"),
      [
        "// @ts-expect-error INTERNAL_SYMBOL is internal",
        'import type { INTERNAL_SYMBOL } from "@braingrid/brainfsm";',
        "// @ts-expect-error MachineInternal is internal",
        'import type { MachineInternal } from "@braingrid/brainfsm";',
        "// @ts-expect-error InternalEdgeDescriptor is internal",
        'import type { InternalEdgeDescriptor } from "@braingrid/brainfsm";',
        "// @ts-expect-error InternalEvaluation is internal",
        'import type { InternalEvaluation } from "@braingrid/brainfsm";',
        "export type _Unused = [INTERNAL_SYMBOL, MachineInternal<string, string, unknown, never>, InternalEdgeDescriptor, InternalEvaluation<string, string, never>];",
      ].join("\n"),
    );

    // Every TypeScript fenced block in docs/adapters.md must also compile cleanly under tsc --strict.
    // A block under `<!-- example: <name> -->` is a copy of a region of a docs/examples file, which
    // `pnpm type-check` compiles and tests/unit/docs-examples.test.ts compares word for word.
    const adaptersMd = readFileSync(join(ROOT, "docs", "adapters.md"), "utf8").replace(
      /<!-- example: .+? -->\n+```ts\n[\s\S]*?```/g,
      "",
    );
    const adapterDocBlocks = [...adaptersMd.matchAll(/```ts\n([\s\S]*?)```/g)].map(
      (m) => m[1] ?? "",
    );
    expect(adapterDocBlocks).toHaveLength(3);
    virtualFiles.set(resolve(virtualDir, "docs-adapters-contract.ts"), adapterDocBlocks[0] ?? "");
    virtualFiles.set(
      resolve(virtualDir, "docs-adapters-isowned.ts"),
      `import type { Runner } from "@braingrid/brainfsm/runner";
       declare const sessionRunner: Runner<
         import("@braingrid/brainfsm").Machine<"ACTIVE" | "ARCHIVED", "TURN_COMPLETED", { turnFence: number }, never, "ARCHIVED", { TURN_COMPLETED: null }>,
         { tenantId: string; id: string },
         number,
         { turnFence: number }
       >;
       declare const sessionId: string;
       declare const myTurnFence: number;
       export async function runOwnedPattern() {\n${adapterDocBlocks[1] ?? ""}\n}`,
    );
    virtualFiles.set(
      resolve(virtualDir, "docs-adapters-defer.ts"),
      `import type { Runner } from "@braingrid/brainfsm/runner";
       declare const db: { transaction<T>(fn: (tx: object) => Promise<T>): Promise<T> };
       declare const attemptRunner: Runner<
         import("@braingrid/brainfsm").Machine<"DEPLOY_TRIGGERED" | "READY", "PROBE_OK", object, never, "READY", { PROBE_OK: null }>,
         { tx: object; tenantId: string; id: string },
         number,
         object
       >;
       declare const workspaceRunner: Runner<
         import("@braingrid/brainfsm").Machine<"PUBLISHING" | "BUILDING", "ATTEMPT_READY", object, never, "BUILDING", { ATTEMPT_READY: null }>,
         { tx: object; tenantId: string; id: string },
         number,
         object
       >;
       declare const tenantId: string;
       declare const attemptId: string;
       declare const workspaceId: string;
       export async function runDeferPattern() {\n${adapterDocBlocks[2] ?? ""}\n}`,
    );

    // Every TypeScript fenced block in docs/comparison.md must also compile cleanly under tsc --strict
    const comparisonMd = readFileSync(join(ROOT, "docs", "comparison.md"), "utf8");
    const compBlockRe = /```ts\n([\s\S]*?)```/g;
    const comparisonFiles = new Map<string, string>();
    let compIdx = 0;
    for (
      let cm = compBlockRe.exec(comparisonMd);
      cm !== null;
      cm = compBlockRe.exec(comparisonMd)
    ) {
      const code = cm[1] ?? "";
      if (code.trim().length > 0) {
        comparisonFiles.set(resolve(virtualDir, `comparison-block-${compIdx++}.ts`), code);
      }
    }
    expect(compIdx).toBeGreaterThanOrEqual(7);

    const defaultHost = ts.createCompilerHost(options, true);
    const customHost: ts.CompilerHost = {
      ...defaultHost,
      directoryExists: (dirName) => {
        const resolvedDir = resolve(dirName);
        return (
          [...virtualFiles.keys()].some((k) => k.startsWith(`${resolvedDir}/`)) ||
          (defaultHost.directoryExists?.(dirName) ?? false)
        );
      },
      fileExists: (fileName) =>
        virtualFiles.has(resolve(fileName)) || defaultHost.fileExists(fileName),
      readFile: (fileName) => virtualFiles.get(resolve(fileName)) ?? defaultHost.readFile(fileName),
      getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
        const virtualContent = virtualFiles.get(resolve(fileName));
        if (virtualContent !== undefined) {
          return ts.createSourceFile(fileName, virtualContent, languageVersion, true);
        }
        return defaultHost.getSourceFile(
          fileName,
          languageVersion,
          onError,
          shouldCreateNewSourceFile,
        );
      },
    };

    const program = ts.createProgram([...virtualFiles.keys()], options, customHost);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(
      diagnostics.map((d) => {
        const file = d.file?.fileName ?? "unknown";
        const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
        return `${file}: ${msg}`;
      }),
    ).toEqual([]);

    // Compile docs/comparison.md snippets (which import third-party xstate/robot3/zag/typescript-fsm/ts-pattern) with skipLibCheck: true
    const compOptions: ts.CompilerOptions = { ...options, skipLibCheck: true };
    const compDefaultHost = ts.createCompilerHost(compOptions, true);
    const compHost: ts.CompilerHost = {
      ...compDefaultHost,
      fileExists: (fileName) =>
        comparisonFiles.has(resolve(fileName)) || compDefaultHost.fileExists(fileName),
      readFile: (fileName) =>
        comparisonFiles.get(resolve(fileName)) ?? compDefaultHost.readFile(fileName),
      getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
        const virtualContent = comparisonFiles.get(resolve(fileName));
        if (virtualContent !== undefined) {
          return ts.createSourceFile(fileName, virtualContent, languageVersion, true);
        }
        return compDefaultHost.getSourceFile(
          fileName,
          languageVersion,
          onError,
          shouldCreateNewSourceFile,
        );
      },
    };
    const compProgram = ts.createProgram([...comparisonFiles.keys()], compOptions, compHost);
    const compDiagnostics = ts.getPreEmitDiagnostics(compProgram);
    expect(
      compDiagnostics.map((d) => {
        const file = d.file?.fileName ?? "unknown";
        const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
        return `${file}: ${msg}`;
      }),
    ).toEqual([]);

    // Execute the docs/comparison.md Robot3 snippet to prove hydration works without mutating frozen objects
    const { buildSync } = await import("esbuild");
    const robotCompSrc = [...comparisonFiles.values()].find((s) => s.includes("evaluateRobotStep"));
    expect(robotCompSrc).toBeDefined();
    const robotCompBundle = buildSync({
      stdin: {
        contents: robotCompSrc ?? "",
        resolveDir: ROOT,
        sourcefile: "comparison-robot3-exec.ts",
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      write: false,
    });
    const robotMod = (await import(
      `data:text/javascript;base64,${Buffer.from(robotCompBundle.outputFiles[0]?.text ?? "").toString("base64")}`
    )) as {
      evaluateRobotStep: (s: string, ev: string, attempts: number) => string;
    };
    expect(robotMod.evaluateRobotStep("QUEUED", "CLAIMED", 0)).toBe("DISPATCHING");
    expect(robotMod.evaluateRobotStep("SYNTHESIZING", "SYNTH_FAILED", 1)).toBe("SYNTHESIZING");
    expect(robotMod.evaluateRobotStep("SYNTHESIZING", "SYNTH_FAILED", 3)).toBe("FAILED");

    // Execute the docs/comparison.md Zag snippet to prove SYNTH_FAILED guard reaches FAILED at synthAttempts >= 3
    const zagCompSrc = [...comparisonFiles.values()].find((s) => s.includes("evaluateZagStep"));
    expect(zagCompSrc).toBeDefined();
    const zagCompBundle = buildSync({
      stdin: {
        contents: zagCompSrc ?? "",
        resolveDir: ROOT,
        sourcefile: "comparison-zag-exec.ts",
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      write: false,
    });
    const zagMod = (await import(
      `data:text/javascript;base64,${Buffer.from(zagCompBundle.outputFiles[0]?.text ?? "").toString("base64")}`
    )) as {
      evaluateZagStep: (
        s: string,
        ev: string,
        ctx: { readonly synthAttempts: number },
      ) => string | undefined;
    };
    expect(zagMod.evaluateZagStep("QUEUED", "CLAIMED", { synthAttempts: 0 })).toBe("DISPATCHING");
    expect(zagMod.evaluateZagStep("SYNTHESIZING", "SYNTH_FAILED", { synthAttempts: 2 })).toBe(
      "SYNTHESIZING",
    );
    expect(zagMod.evaluateZagStep("SYNTHESIZING", "SYNTH_FAILED", { synthAttempts: 3 })).toBe(
      "FAILED",
    );

    // Execute the README node:sqlite recipe against a real in-memory DatabaseSync instance
    const { DatabaseSync } = await import("node:sqlite");
    const sqliteSource = (snippets.get("adapter-sqlite") ?? "")
      .replace('from "@braingrid/brainfsm"', 'from "./dist/index.mjs"')
      .replace('from "@braingrid/brainfsm/runner"', 'from "./dist/runner/index.mjs"');
    const sqliteBundle = buildSync({
      stdin: {
        contents: `${sqliteSource}\nimport { createRunner } from "./dist/runner/index.mjs";\nexport function makeSqliteTaskRunner(db: Parameters<typeof makeSqliteAdapter>[0]) { return createRunner(sqliteTaskMachine, { adapter: makeSqliteAdapter(db), effects: {} }); }`,
        resolveDir: ROOT,
        sourcefile: "adapter-sqlite-exec.ts",
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      write: false,
    });
    const sqliteMod = (await import(
      `data:text/javascript;base64,${Buffer.from(sqliteBundle.outputFiles[0]?.text ?? "").toString("base64")}`
    )) as {
      makeSqliteTaskRunner: (db: InstanceType<typeof DatabaseSync>) => {
        dispatchOrThrow: (
          key: { tenantId: string; id: string },
          event: "START" | "CLOSE",
        ) => Promise<{ to: string; row: { status: string; version: number } }>;
      };
    };
    const memDb = new DatabaseSync(":memory:");
    try {
      memDb.exec(
        "CREATE TABLE tasks (id TEXT NOT NULL, tenant_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))",
      );
      memDb
        .prepare("INSERT INTO tasks (id, tenant_id, status, version) VALUES (?, ?, ?, ?)")
        .run("t1", "org_1", "OPEN", 1);
      const sqliteRunner = sqliteMod.makeSqliteTaskRunner(memDb);
      const started = await sqliteRunner.dispatchOrThrow({ tenantId: "org_1", id: "t1" }, "START");
      expect(started.to).toBe("IN_PROGRESS");
      expect(started.row.version).toBe(2);
    } finally {
      memDb.close();
    }

    // Execute the README durable-workflow recipe against a crash-before-checkpoint replay harness
    const wfSource = (snippets.get("adapter-workflow") ?? "")
      .replace('from "@braingrid/brainfsm"', 'from "./dist/index.mjs"')
      .replace('from "@braingrid/brainfsm/runner"', 'from "./dist/runner/index.mjs"');
    const wfBundle = buildSync({
      stdin: {
        contents: wfSource,
        resolveDir: ROOT,
        sourcefile: "adapter-workflow-exec.ts",
        loader: "ts",
      },
      bundle: true,
      format: "cjs",
      platform: "node",
      write: false,
    });
    const wfMod: {
      exports: {
        executeWorkflowSteps: (
          step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> },
          adapter: {
            load: (k: { tenantId: string; id: string }) => Promise<unknown>;
            compareAndSet: (p: {
              key: { tenantId: string; id: string };
              from: string;
              to: string;
              token: number | undefined;
              row: { leaseToken: number };
              effects: readonly string[];
              intents: readonly { readonly id: string }[];
            }) => Promise<unknown>;
          },
          key: { tenantId: string; id: string },
          leaseToken: number,
        ) => Promise<void>;
      };
    } = { exports: {} as never };
    new Function("require", "module", "exports", wfBundle.outputFiles[0]?.text ?? "")(
      requireFromTest,
      wfMod,
      wfMod.exports,
    );

    let casCommits = 0;
    const effectRuns: string[] = [];
    let dbRow = {
      id: "run-1",
      tenantId: "t-1",
      status: "QUEUED",
      version: 0,
      leaseToken: 7,
      lastReceipt: null as null | {
        stepId: string;
        version: number;
        effects: readonly string[];
        token?: string;
        intentIds?: readonly string[];
        machine?: string;
      },
    };
    const wfAdapter = {
      load: async () => ({
        state: dbRow.status,
        ctx: dbRow,
        token: dbRow.version,
        row: dbRow,
      }),
      compareAndSet: async (p: {
        from: string;
        to: string;
        token: number | undefined;
        row: { leaseToken: number };
        effects: readonly string[];
        intents: readonly { readonly id: string }[];
      }) => {
        if (
          dbRow.status !== p.from ||
          dbRow.version !== p.token ||
          dbRow.leaseToken !== p.row.leaseToken
        ) {
          return { applied: false };
        }
        casCommits += 1;
        const nextVersion = dbRow.version + 1;
        dbRow = {
          ...dbRow,
          status: p.to,
          version: nextVersion,
          lastReceipt: {
            stepId: "cas-queued-to-running",
            version: nextVersion,
            effects: p.effects,
            token: String(p.token),
            intentIds: p.intents.map((intent) => intent.id),
            machine: "workflowEntity",
          },
        };
        return { applied: true, row: dbRow };
      },
    };
    const checkpoints = new Map<string, unknown>();
    let failFirstCheckpoint = true;
    const stepTools = {
      run: async <T>(stepId: string, fn: () => Promise<T>): Promise<T> => {
        if (checkpoints.has(stepId)) {
          return checkpoints.get(stepId) as T;
        }
        const out = await fn();
        if (stepId === "cas-queued-to-running" && failFirstCheckpoint) {
          failFirstCheckpoint = false;
          throw new Error("simulated crash before checkpoint");
        }
        if (stepId.startsWith("effect-")) {
          effectRuns.push(String(out));
        }
        checkpoints.set(stepId, out);
        return out;
      },
    };

    await expect(
      wfMod.exports.executeWorkflowSteps(stepTools, wfAdapter, { tenantId: "t-1", id: "run-1" }, 7),
    ).rejects.toThrow(/simulated crash before checkpoint/);
    expect(casCommits).toBe(1);
    expect(effectRuns).toEqual([]);

    await wfMod.exports.executeWorkflowSteps(
      stepTools,
      wfAdapter,
      { tenantId: "t-1", id: "run-1" },
      7,
    );
    expect(casCommits).toBe(1);
    // The key holds the token that the commit replaced (version 0), as each effect handler gets.
    expect(effectRuns).toEqual([
      JSON.stringify(["workflowEntity", "t-1", "run-1", "0", "QUEUED:START:0#0"]),
    ]);

    // A receipt that the 0.1.x recipe stored replays with the 0.1.x key, so a delivery made before
    // the upgrade is deduplicated downstream.
    checkpoints.clear();
    effectRuns.length = 0;
    dbRow = {
      ...dbRow,
      lastReceipt: { stepId: "cas-queued-to-running", version: 1, effects: ["EMIT_STARTED"] },
    };
    await wfMod.exports.executeWorkflowSteps(
      stepTools,
      wfAdapter,
      { tenantId: "t-1", id: "run-1" },
      7,
    );
    expect(casCommits).toBe(1);
    expect(effectRuns).toEqual(["run-1:EMIT_STARTED:1"]);
  });

  it("FSM-1 AC19.2: README.md documents the 5 production failure modes, 60s quickstart, and 9-contender measured benchmark table with exact versions", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");

    // 5 production failure modes: one bullet each, in order, naming the brainfsm mechanism that closes it
    const whyHeading = "## Why State Machines Build Quality Software";
    expect(readme).toContain(whyHeading);
    const whyStart = readme.indexOf(whyHeading) + whyHeading.length;
    const whySection = readme.slice(whyStart, readme.indexOf("\n## ", whyStart));
    const whyBullets = whySection.split("\n").filter((line) => line.startsWith("- "));
    expect(whyBullets).toHaveLength(5);
    const whyMechanisms = [
      ["both workers start the same job", "only the worker that wins the write runs them"],
      ["after a newer one took over", "`isOwned`", "`OWNERSHIP_LOST`"],
      ["The second update fails", "`deferEffects`"],
      ["(a trap state)", "(a shadowed guard)", "`verifyMachine`"],
      ["without the entity ID", "the `21` protected fields"],
    ];
    whyMechanisms.forEach((needles, i) => {
      for (const needle of needles) expect(whyBullets[i]).toContain(needle);
    });
    expect(whySection).toContain(
      "The `20` reference machines in [`tests/fixtures/production-machines.ts`](./tests/fixtures/production-machines.ts) pin each case.",
    );

    // Every braingrid.ai link (header credit and closing credit) carries the README UTM tags
    const braingridLinks = [...readme.matchAll(/https?:\/\/(?:www\.)?braingrid\.ai[^)\s"]*/g)].map(
      (m) => m[0],
    );
    expect(braingridLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of braingridLinks) {
      expect(link).toContain("utm_source=github&utm_medium=readme&utm_campaign=brainfsm");
    }

    // 60-second quickstart covering defineMachine, can/validEvents, createRunner + isOwned, verifyMachine + assertCorrelatedMachines, and toMermaid
    expect(readme).toContain("## 60-Second Quickstart");
    expect(readme).toContain("defineMachine(");
    expect(readme).toContain("researchRunMachine.can(");
    expect(readme).toContain("researchRunMachine.validEvents(");
    expect(readme).toContain("createRunner(researchRunMachine");
    expect(readme).toContain("verifyMachine(researchRunMachine)");
    expect(readme).toContain("assertCorrelatedMachines(");
    expect(readme).toContain("toMermaid(researchRunMachine)");

    // 9-contender measured benchmark table with exact package versions (byte sync asserted dynamically in AC18 & AC20)
    for (const token of [
      (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version,
      "5.33.5",
      "1.4.0",
      "1.49.0",
      "4.3.0",
      "1.6.0",
      "5.9.2",
      "22.23.4",
      "node:worker_threads",
    ]) {
      expect(readme).toContain(token);
    }
  });

  it("FSM-1 AC19.3: docs/comparison.md holds the 14-dimension comparison matrix across all 7 alternative categories, and README.md holds its summary and the 6-case When Not to Use brainfsm guide", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const comparisonDoc = readFileSync(join(ROOT, "docs", "comparison.md"), "utf8");
    const fullMatrix = comparisonDoc.split("## Ecosystem Comparison Matrix")[1] ?? "";

    // README keeps a summary table that links to the full matrix
    const readmeMatrix =
      readme.split("## Ecosystem Comparison Matrix")[1]?.split("## When Not to Use brainfsm")[0] ??
      "";
    expect(readmeMatrix).toContain("](./docs/comparison.md#ecosystem-comparison-matrix)");

    // All 14 numbered dimensions
    for (let dim = 1; dim <= 14; dim++) {
      expect(fullMatrix).toContain(`**${dim}. `);
    }

    // All 7 alternative categories
    for (const categoryToken of [
      "xstate` v5",
      "@xstate/fsm",
      "robot3",
      "@zag-js/core",
      "@xstate/store",
      "typescript-fsm",
      "typestate",
      "javascript-state-machine",
      "ts-pattern",
      "Temporal",
      "Inngest",
      "Trigger.dev",
      "DBOS",
    ]) {
      expect(fullMatrix).toContain(categoryToken);
    }

    // 6-case When Not to Use brainfsm guide with named replacement tools
    const whenNotSection =
      readme.split("## When Not to Use brainfsm")[1]?.split("## API Summary")[0] ?? "";
    for (let item = 1; item <= 6; item++) {
      expect(whenNotSection).toContain(`${item}. **`);
    }
    expect(whenNotSection).toContain("**`xstate` v5**");
    expect(whenNotSection).toContain("**`@zag-js/core`**");
    expect(whenNotSection).toContain("**`Inngest`**");
    expect(whenNotSection).toContain("**`zustand`**");
    expect(whenNotSection).toContain("**`ts-pattern`**");
  });

  it("FSM-1 AC19.4: docs/comparison.md provides side-by-side researchRun implementations across all 7 approaches, CAS race timeline, and pnpm bench:report guide", () => {
    const comparison = readFileSync(join(ROOT, "docs", "comparison.md"), "utf8");

    for (const section of [
      `### 1. \`brainfsm\` (\`${(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version}\`)`,
      "### 2. `xstate` v5 (`5.33.5`)",
      "### 3. `robot3` (`1.4.0`)",
      "### 4. `@zag-js/core` (`1.49.0`)",
      "### 5. `typescript-fsm` (`1.6.0`)",
      "### 6. `ts-pattern` (`5.9.2`) + Hand-Rolled SQL `UPDATE`",
      "### 7. Durable Workflow Engines (`Inngest` + `brainfsm`)",
      "## Concurrent Webhook Race Timeline",
      "## Compile-Time Type Safety Audit",
      "## Glue-Code Line Count Summary",
      "## Benchmark Methodology and Reproduction",
      "pnpm bench:report",
    ]) {
      expect(comparison).toContain(section);
    }
  });

  it("FSM-1 AC20: Markdown documentation contains valid relative links and anchors with zero em/en dashes or AI-slop vocabulary", () => {
    const docFiles = [
      join(ROOT, "README.md"),
      join(ROOT, "CHANGELOG.md"),
      join(ROOT, "docs", "comparison.md"),
      join(ROOT, "docs", "architecture.md"),
      join(ROOT, "docs", "adapters.md"),
      join(ROOT, "docs", "changelog.md"),
      join(ROOT, "changelog", "README.md"),
      join(ROOT, "docs", "testing.md"),
      join(ROOT, "docs", "api.md"),
    ];

    const bannedSlopRegex =
      /\b(?:seamless(?:ly)?|robust(?:ness)?|leverag(?:e|es|ed|ing)|streamlin(?:e|es|ed|ing)|empower(?:s|ed|ing)?|elevat(?:e|es|ed|ing)|game-changer|supercharg(?:e|es|ed|ing)|cutting-edge|delv(?:e|es|ed|ing)|tapestr(?:y|ies))\b/i;

    const headingCache = new Map<string, Set<string>>();
    const getSlugs = (absFile: string): Set<string> => {
      const cached = headingCache.get(absFile);
      if (cached) return cached;
      const slugs = extractHeadingSlugs(readFileSync(absFile, "utf8"));
      headingCache.set(absFile, slugs);
      return slugs;
    };

    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      readonly name: string;
      readonly files: readonly string[];
    };
    for (const file of docFiles) {
      expect(existsSync(file), `Missing doc file ${file}`).toBe(true);
      const raw = readFileSync(file, "utf8");

      // Zero em dashes (\u2014) or en dashes (\u2013) anywhere in the file
      expect(raw.includes("\u2014"), `Em dash found in ${file}`).toBe(false);
      expect(raw.includes("\u2013"), `En dash found in ${file}`).toBe(false);

      // Zero banned AI-slop words in prose
      const prose = stripFencedAndInlineCode(raw);
      const slopMatch = bannedSlopRegex.exec(prose);
      expect(slopMatch, `Banned AI-slop word "${slopMatch?.[0]}" in ${file}`).toBeNull();

      // Verify 100% of relative file links and #anchor fragments
      let inFence = false;
      for (const line of raw.split("\n")) {
        if (/^```/.test(line.trim())) {
          inFence = !inFence;
          continue;
        }
        if (inFence) continue;
        const strippedInline = line.replace(/`[^`]*`/g, "");
        // HTML image sources (the README logo) must resolve to a file in the repo. A CDN URL
        // served from the published package must name a repo file that package.json "files" ships.
        const srcRegex = /<img\b[^>]*\bsrc="([^"]+)"/g;
        for (let s = srcRegex.exec(strippedInline); s !== null; s = srcRegex.exec(strippedInline)) {
          const src = (s[1] ?? "").trim();
          const cdnPrefix = `https://cdn.jsdelivr.net/npm/${pkg.name}/`;
          if (src.startsWith(cdnPrefix)) {
            const shipped = src.slice(cdnPrefix.length);
            expect(pkg.files, `"${shipped}" missing from package.json files`).toContain(shipped);
            const shippedFile = join(ROOT, shipped);
            expect(
              existsSync(shippedFile) && statSync(shippedFile).isFile(),
              `Broken image "${src}" in ${file} -> ${shippedFile}`,
            ).toBe(true);
            continue;
          }
          if (/^https?:/.test(src)) continue;
          const srcFile = resolve(dirname(file), src);
          expect(
            existsSync(srcFile) && statSync(srcFile).isFile(),
            `Broken image "${src}" in ${file} -> ${srcFile}`,
          ).toBe(true);
        }
        const linkRegex = /\[[^\]]+\]\(([^)]+)\)/g;
        for (
          let m = linkRegex.exec(strippedInline);
          m !== null;
          m = linkRegex.exec(strippedInline)
        ) {
          const href = (m[1] ?? "").trim();
          if (/^(?:https?:|mailto:)/.test(href)) continue;

          const [relPathPart, anchorPart] = href.split("#");
          const targetFile = relPathPart ? resolve(dirname(file), relPathPart) : file;
          expect(
            existsSync(targetFile) && statSync(targetFile).isFile(),
            `Broken link "${href}" in ${file} -> ${targetFile}`,
          ).toBe(true);

          if (anchorPart) {
            const slugs = getSlugs(targetFile);
            expect(
              slugs.has(anchorPart),
              `Broken anchor "#${anchorPart}" in ${file} -> ${targetFile} (available: ${[...slugs].join(", ")})`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it("FSM-1 AC16.3: Bidirectional ESM (.mts) and CJS (.cts) consumer code plus README quickstart compile with zero diagnostics under strict NodeNext", {
    timeout: 60_000,
  }, async () => {
    const runnerMod = await import("../../dist/runner/index.mjs");
    const testingMod = await import("../../dist/testing/index.mjs");
    expect(typeof runnerMod.BrainFsmError).toBe("function");
    expect(typeof testingMod.BrainFsmError).toBe("function");

    const tmpDir = resolve(ROOT, ".context", "test-dual-pkg-tsc");
    rmSync(tmpDir, { recursive: true, force: true });
    mkdirSync(join(tmpDir, "node_modules"), { recursive: true });
    try {
      mkdirSync(join(tmpDir, "node_modules", "@braingrid"), { recursive: true });
      symlinkSync(ROOT, join(tmpDir, "node_modules", "@braingrid", "brainfsm"), "dir");

      writeFileSync(
        join(tmpDir, "machine.mts"),
        `import { context, defineMachine, payload } from "@braingrid/brainfsm";
export interface OrderCorrelation { readonly orderId: string; }
export const orderMachine = defineMachine({
  name: "order",
  context: context<{ readonly id: string; readonly paidCents: number }>(),
  events: {
    PAY: payload<{ readonly receiptId: string }>(),
    SHIP: null,
    CANCEL: null,
  },
  initial: "PENDING",
  terminal: ["SHIPPED", "CANCELLED"],
  transitions: {
    PENDING: {
      PAY: [{ to: "PAID", guard: ({ ctx }) => ctx.paidCents > 0, effects: ["SEND_RECEIPT"] }],
    },
    PAID: {
      SHIP: [{ to: "SHIPPED", effects: ["DISPATCH_COURIER"] }],
    },
    SHIPPED: {},
    CANCELLED: {},
  },
  shared: [{ from: ["PENDING", "PAID"], on: { CANCEL: [{ to: "CANCELLED" }] } }],
  correlate: (ctx): OrderCorrelation => ({ orderId: ctx.id }),
});
`,
      );

      writeFileSync(
        join(tmpDir, "worker.cts"),
        `import type { AnyMachine } from "@braingrid/brainfsm";
import { createRunner } from "@braingrid/brainfsm/runner";
import { toMermaid } from "@braingrid/brainfsm/mermaid";
import { verifyMachine } from "@braingrid/brainfsm/testing";
import type { orderMachine as OrderMachineType } from "./machine.mjs";

export function startCjsWorker(m: typeof OrderMachineType) {
  const anyM: AnyMachine = m;
  void anyM.transition("PENDING", "SHIP", { id: "ord-1", paidCents: 1000 });
  verifyMachine(m);
  const diagram: string = toMermaid(m);
  const runner = createRunner(m, {
    maxAttempts: 4,
    adapter: {
      load: async () => ({
        state: "PENDING" as const,
        ctx: { id: "ord-1", paidCents: 1000 },
        token: 1,
        row: { id: "ord-1" },
      }),
      compareAndSet: async ({ row }) => ({ applied: true as const, row }),
    },
    effects: {
      SEND_RECEIPT: async ({ ctx, payload }) => ({ sentTo: ctx.id, receiptId: payload?.receiptId }),
      DISPATCH_COURIER: async ({ ctx }) => ({ tracking: ctx.id }),
    },
  });
  void runner.dispatch("ord-1", "PAY", { payload: { receiptId: "rcpt_1" } });
  void runner.dispatch("ord-1", "SHIP");
  // @ts-expect-error PAY requires { payload } across ESM -> CJS boundary
  void runner.dispatch("ord-1", "PAY");
  return diagram;
}
`,
      );

      writeFileSync(
        join(tmpDir, "cjs-machine.cts"),
        `import { context, defineMachine, payload } from "@braingrid/brainfsm";
export const cjsMachine = defineMachine({
  name: "cjsM",
  context: context<{ readonly id: string }>(),
  events: { GO: payload<{ readonly ok: boolean }>() },
  initial: "A",
  terminal: ["B"],
  transitions: { A: { GO: [{ to: "B", effects: ["NOTIFY"] }] }, B: {} },
  correlate: (c) => ({ rowId: c.id }),
});
`,
      );

      writeFileSync(
        join(tmpDir, "esm-worker.mts"),
        `import type { AnyMachine } from "@braingrid/brainfsm";
import { createRunner } from "@braingrid/brainfsm/runner";
import { toMermaid } from "@braingrid/brainfsm/mermaid";
import { verifyMachine } from "@braingrid/brainfsm/testing";
import type { cjsMachine as CjsMachineType } from "./cjs-machine.cjs";

export function startEsmWorker(m: typeof CjsMachineType) {
  const anyM: AnyMachine = m;
  void anyM.can("A", "GO", { id: "1" }, { ok: true });
  verifyMachine(m);
  const diagram: string = toMermaid(m);
  const runner = createRunner(m, {
    adapter: {
      load: async () => ({ state: "A" as const, ctx: { id: "1" }, row: { id: "1" } }),
      compareAndSet: async ({ row }) => ({ applied: true as const, row }),
    },
    effects: {
      NOTIFY: async ({ payload }) => ({ notified: payload.ok }),
    },
  });
  void runner.dispatch("1", "GO", { payload: { ok: true } });
  // @ts-expect-error GO requires { payload } across CJS -> ESM boundary
  void runner.dispatch("1", "GO");
  return diagram;
}
`,
      );

      const prog = ts.createProgram(
        ["machine.mts", "worker.cts", "cjs-machine.cts", "esm-worker.mts"].map((f) =>
          join(tmpDir, f),
        ),
        {
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
          target: ts.ScriptTarget.ES2022,
          noEmit: true,
          skipLibCheck: false,
        },
      );
      const diags = ts.getPreEmitDiagnostics(prog);
      expect(diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);

      // Verify `strict: false` / `strictNullChecks: false` consumer code compiles `null` events cleanly too
      writeFileSync(
        join(tmpDir, "non-strict.mts"),
        `import { defineMachine, payload } from "@braingrid/brainfsm";
import { createRunner, type AdapterFor } from "@braingrid/brainfsm/runner";
export const correlateDoc = (ctx: { id: string }) => ({ docId: ctx.id });
export const docMachine = defineMachine({
  name: "doc",
  correlate: correlateDoc,
  events: { SUBMIT: null, REJECT: payload<{ reason: string }>() },
  initial: "DRAFT",
  terminal: ["DONE"],
  transitions: { DRAFT: { SUBMIT: [{ to: "DONE" }], REJECT: [{ to: "DONE" }] }, DONE: {} },
});
export const r1 = docMachine.transition("DRAFT", "SUBMIT", { id: "d1" });
export const r2 = docMachine.transition("DRAFT", "REJECT", { id: "d1" }, { reason: "bad" });
declare const adapter: AdapterFor<typeof docMachine, string>;
const docRunner = createRunner(docMachine, { adapter });
export const p1 = docRunner.dispatch("d1", "SUBMIT");
export const p2 = docRunner.dispatch("d1", "REJECT", { payload: { reason: "bad" } });
// @ts-expect-error REJECT requires payload even under strict: false
export const pBad1 = docRunner.dispatch("d1", "REJECT");
declare const mixedEv: "SUBMIT" | "REJECT";
// @ts-expect-error mixed payload/non-payload union is rejected even under strict: false
export const pBad2 = docRunner.dispatch("d1", mixedEv);
`,
      );
      const nonStrictProg = ts.createProgram([join(tmpDir, "non-strict.mts")], {
        strict: false,
        strictNullChecks: false,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        target: ts.ScriptTarget.ES2022,
        noEmit: true,
        skipLibCheck: false,
      });
      const nonStrictDiags = ts.getPreEmitDiagnostics(nonStrictProg);
      expect(
        nonStrictDiags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
      ).toEqual([]);

      const rawPkg = JSON.parse(
        readFileSync(join(process.cwd(), "package.json"), "utf8"),
      ) as Record<string, unknown>;
      const tv = (rawPkg.typesVersions as Record<string, Record<string, string[]>>)["*"];
      expect(tv?.runner).toEqual(["./dist/runner/index.d.mts"]);
      expect(tv?.testing).toEqual(["./dist/testing/index.d.mts"]);
      expect(tv?.mermaid).toEqual(["./dist/mermaid/index.d.mts"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("FSM-10 R12: no dependency exists for one host only", () => {
  /**
   * Host tool names. AC25 refuses any dependency name that contains one, anywhere in the name, so
   * the match is a substring on purpose: a near miss such as `toolkit` is refused too.
   */
  const HOST_PACKAGE_PARTS = new Set(["kit", "skills", "braingrid"]);
  const namesHost = (name: string) =>
    [...HOST_PACKAGE_PARTS].some((part) => name.toLowerCase().includes(part));
  const DEP_FIELDS = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const;

  /** Each dependency name, and the target of an npm alias (`npm:<name>@<range>`). */
  const namesOf = (pkg: Record<string, unknown>): string[] =>
    DEP_FIELDS.flatMap((field) =>
      Object.entries((pkg[field] ?? {}) as Record<string, string>).flatMap(([name, spec]) => {
        const alias = /^npm:(@?[^@]+)/.exec(spec)?.[1];
        return alias ? [name, alias] : [name];
      }),
    );

  it("FSM-10 AC25: dependencies is empty and no dependency name or alias target names a host tool", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(namesOf(pkg).filter(namesHost)).toEqual([]);
    // The check itself sees an alias target and a scoped host package.
    const probe = {
      devDependencies: { "left-pad": "npm:@acme/kit-runner@1.0.0", "@braingrid/x": "1.0.0" },
    };
    expect(namesOf(probe).filter(namesHost)).toEqual(["@acme/kit-runner", "@braingrid/x"]);
    // A host name inside a longer name, or in an alias target, is refused too (AC25: "contains").
    const inside = {
      devDependencies: { skillsrunner: "1.0.0", "left-pad": "npm:toolkit@1.0.0", lodash: "4.0.0" },
    };
    expect(namesOf(inside).filter(namesHost)).toEqual(["skillsrunner", "toolkit"]);
  });
});

describe("FSM-10 R8: the build stays inside the core ceiling", () => {
  it("FSM-10 AC16: the dist closure is at or below K1, the README states it, and there are no dependencies", () => {
    const closureFiles = collectEsmClosure(join(ROOT, "dist", "index.mjs"));
    const concatenated = closureFiles.map((f) => readFileSync(f, "utf8")).join("\n");
    const gzipBytes = gzipSync(Buffer.from(concatenated, "utf8"), { level: 9 }).byteLength;
    expect(gzipBytes).toBeLessThanOrEqual(K1);
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toContain(
      `the unbundled \`dist/index.mjs\` closure is \`${gzipBytes.toLocaleString("en-US")}\` B gzipped. The build fails above \`${K1.toLocaleString("en-US")}\` B.`,
    );
    expect(readFileSync(join(ROOT, "scripts", "build.mjs"), "utf8")).toContain(
      `const K1_MAX_GZIP_BYTES = ${K1};`,
    );
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies ?? {}).toEqual({});
    // The tree-shaken and entry-bundle measurements are pinned against K1 by FSM-1 AC18 above.
  });
});

describe("FSM-10 R2: the docs name each log record the runner writes", () => {
  it("FSM-10 AC18: the architecture doc lists the guard fault as an error record, and a guard refusal carries no error", () => {
    const doc = readFileSync(join(ROOT, "docs", "architecture.md"), "utf8");
    const errorLine = doc.split("\n").find((l) => l.startsWith("- **`error` (")) ?? "";
    expect(errorLine).toContain("`[<name>] Transition guard fault`");
    expect(errorLine).toContain("`rule`, `branch`, `attempts` and `error`");
    expect(doc).toContain(
      "`Guard blocked` means every guard returned `false`; it carries no error.",
    );
    expect(doc).not.toMatch(/guardError` is attached/);
  });

  it("FSM-10 AC21: the changelog entry says the runner drops rule and branch from its log records", () => {
    const entry = readFileSync(
      join(ROOT, "changelog", "entries", "2026-12-20-01-transition-diagnostics-and-intents.ts"),
      "utf8",
    );
    expect(entry).toContain(
      "the runner drops those two keys from the correlation fields of its log records",
    );
  });
});

describe("FSM-10 R3 and R1: the docs name the new error and the guard promise limit", () => {
  it("FSM-10 AC6: the migration recipe says an undeclared stored state rejects with UnknownStateError", () => {
    const doc = readFileSync(join(ROOT, "docs", "adapters.md"), "utf8");
    expect(doc).toContain(
      "rejects undeclared database strings with `UnknownStateError` naming the undeclared state",
    );
    expect(doc).not.toContain("undeclared database strings with `TypeError`");
  });

  it("FSM-10 AC1: the architecture guide states the guard promises that cannot be handled", () => {
    const doc = readFileSync(join(ROOT, "docs", "architecture.md"), "utf8");
    // FND130: a lookup that throws, and a value that is not a constructor, both stop `then`.
    expect(doc).toContain(
      "cannot be redefined (for example a frozen one) and whose `then` fails before it attaches a handler: its `constructor` or species lookup throws or gives a value that is not a constructor, or its species constructor fails when `then` calls it: it throws, or it does not give `then` callable resolve and reject functions. No code",
    );
    expect(doc).toContain("No code can mark that promise handled.");
    // The update paragraph names the same three ways `then` can fail.
    expect(doc).toContain(
      "or a species constructor that throws or gives no callable resolve and reject functions), cannot be marked handled",
    );
    expect(doc).not.toContain("so it never raises an unhandled rejection");
  });
});
