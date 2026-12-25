/**
 * FSM-48 AC4: the built package loads and type-checks where fast-check does not resolve, names
 * the module in no dist file, declares it as an optional peer, and keeps the core closure size.
 *
 * The copy goes to a folder under the system temporary folder, so no node_modules of this
 * repository is on its resolution path.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
/** The package name, read from package.json. */
const NAME = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string })
  .name;
const ENTRIES = ["", "/runner", "/testing", "/mermaid", "/flow"];
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");

/** The gzipped core closure at the baseline of FSM-48: the helper adds no byte to it (K1). */
const CORE_BASELINE_GZIP_BYTES = 4341;

let project = "";

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), "brainfsm-no-peer-"));
  const pkg = join(project, "node_modules", ...NAME.split("/"));
  mkdirSync(pkg, { recursive: true });
  cpSync(join(ROOT, "dist"), join(pkg, "dist"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(pkg, "package.json"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", type: "module" }));
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

const run = (args: readonly string[]) =>
  spawnSync(process.execPath, args, { cwd: project, encoding: "utf8", timeout: 60_000 });

describe("FSM-48 R3: brainfsm loads and type-checks with and without fast-check", () => {
  it("FSM-48 AC4.1: fast-check does not resolve from the copy", () => {
    const req = createRequire(join(project, "index.js"));
    expect(() => req.resolve("fast-check")).toThrow();
    expect(() => req.resolve(NAME)).not.toThrow();
  });

  it("FSM-48 AC4.1: node imports and requires each entry point of the copy", () => {
    const lines = ENTRIES.flatMap((e) => [
      `await import(${JSON.stringify(NAME + e)});`,
      `require(${JSON.stringify(NAME + e)});`,
    ]);
    writeFileSync(
      join(project, "load.mjs"),
      `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${lines.join("\n")}\nconst t = await import("${NAME}/testing");\nconsole.log(typeof t.replayGenerated, typeof t.exploreGenerated);\n`,
    );
    const out = run(["load.mjs"]);
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(out.stdout.trim()).toBe("function function");
  });

  it("FSM-48 AC4.2: tsc type-checks a file that imports each entry of the copy, with skipLibCheck false", () => {
    const imports = ENTRIES.map((e, i) => `import * as m${i} from "${NAME}${e}";`).join("\n");
    writeFileSync(
      join(project, "app.mts"),
      `${imports}\nimport { type GeneratedReport, replayGenerated } from "${NAME}/testing";\nexport const all = [m0, m1, m2, m3, m4];\nexport type R = GeneratedReport<never>;\nexport const f = replayGenerated;\n`,
    );
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: [],
        },
        files: ["app.mts"],
      }),
    );
    const out = run([TSC, "-p", "tsconfig.json"]);
    expect(out.stdout + out.stderr).toBe("");
    expect(out.status).toBe(0);
  }, 60_000);

  it("FSM-48 AC4.3: no file of dist names the fast-check module in quotes", () => {
    const quoted = /["'`]fast-check["'`]/;
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? files(join(dir, d.name)) : [join(dir, d.name)],
      );
    const read = files(join(ROOT, "dist")).filter((f) => /\.(mjs|cjs|d\.mts|d\.cts)$/.test(f));
    expect(read.length).toBeGreaterThan(20);
    expect(read.filter((f) => quoted.test(readFileSync(f, "utf8")))).toEqual([]);
  });

  it("FSM-48 AC4.4: package.json lists fast-check ^5.0.0 as an optional peer, and no runtime dependency", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    expect(pkg.peerDependencies?.["fast-check"]).toBe("^5.0.0");
    expect(pkg.peerDependenciesMeta?.["fast-check"]).toEqual({ optional: true });
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });

  it("FSM-48 AC4.6: the core closure is 4,341 B gzipped, as on the baseline", async () => {
    const build = (await import(pathToFileURL(join(ROOT, "scripts", "build.mjs")).href)) as {
      measureTransitiveMjsClosureGzip: (entry: string) => { bytes: number; files: string[] };
    };
    const { bytes, files } = build.measureTransitiveMjsClosureGzip(join(ROOT, "dist", "index.mjs"));
    expect(bytes).toBe(CORE_BASELINE_GZIP_BYTES);
    expect(files.filter((f) => f.includes("testing"))).toEqual([]);
  });
});
