import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");

/**
 * Runs one test of one test file in a copy of this tree, after `plant` changes the copy. The copy
 * links `node_modules` and `dist` and leaves out dot folders. Returns the exit code of vitest, so
 * a guard test that refuses the planted input returns 1 and one that misses it returns 0.
 */
const runInCopy = (file: string, name: string, plant: (dir: string) => void): number | null => {
  const dir = mkdtempSync(join(tmpdir(), "brainfsm-copy-"));
  try {
    for (const entry of readdirSync(ROOT)) {
      if (entry.startsWith(".")) continue;
      if (entry === "node_modules" || entry === "dist") {
        symlinkSync(join(ROOT, entry), join(dir, entry));
      } else {
        cpSync(join(ROOT, entry), join(dir, entry), { recursive: true });
      }
    }
    plant(dir);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")),
    );
    const run = spawnSync(
      process.execPath,
      [join(dir, "node_modules", "vitest", "vitest.mjs"), "run", file, "-t", name],
      { cwd: dir, encoding: "utf8", env },
    );
    return run.status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Replaces the one occurrence of `from` in a file of the copy. */
const replaceOnce = (path: string, from: string, to: string) => {
  const text = readFileSync(path, "utf8");
  expect(text.split(from).length - 1).toBe(1);
  writeFileSync(path, text.replace(from, to));
};

describe("the guard tests refuse what they guard against", () => {
  it("FSM-10 AC25: the dependency guard refuses a host name inside a longer name and in an alias target", () => {
    const file = "tests/unit/package-and-docs.test.ts";
    const name = "dependencies is empty and no dependency name or alias target names a host tool";
    expect(runInCopy(file, name, () => {})).toBe(0);
    for (const [dep, spec] of [
      ["skillsrunner", "1.0.0"],
      ["left-pad", "npm:skillsrunner@1.0.0"],
    ]) {
      const status = runInCopy(file, name, (dir) => {
        const path = join(dir, "package.json");
        const pkg = JSON.parse(readFileSync(path, "utf8")) as {
          devDependencies?: Record<string, string>;
        };
        pkg.devDependencies = { ...pkg.devDependencies, [dep as string]: spec as string };
        writeFileSync(path, JSON.stringify(pkg, null, 2));
      });
      expect([dep, spec, status]).toEqual([dep, spec, 1]);
    }
  }, 120_000);

  it("FSM-27 AC20: the import guard refuses a require alias that a src/ file exports", () => {
    const file = "tests/unit/package-surface.test.ts";
    const name = "every import in src/ resolves inside src/";
    expect(runInCopy(file, name, () => {})).toBe(0);
    // A direct export (FND9) and a name deep in a destructuring pattern (FND11).
    const declarations = [
      "export let exportedLoad: unknown;",
      "export let { nested: { exportedLoad } } = { nested: { exportedLoad: undefined as unknown } };",
    ];
    for (const declaration of declarations) {
      const status = runInCopy(file, name, (dir) => {
        const path = join(dir, "src", "testing", "scanner-ts-erase.ts");
        const anchor = "      const mod = req(";
        replaceOnce(path, anchor, `      exportedLoad = req;\n${anchor}`);
        writeFileSync(path, `${readFileSync(path, "utf8")}\n${declaration}\n`);
      });
      expect([declaration, status]).toEqual([declaration, 1]);
    }
  }, 180_000);

  it("FSM-27 AC20: the import guard refuses the pinned createRequire escape sent to another target", () => {
    const file = "tests/unit/package-surface.test.ts";
    const name = "every import in src/ resolves inside src/";
    const pinned = "  registerTypeScriptSearchDir(rootReal, createRequire);";
    const plants = [
      // FND12: the escape moves to an object property, and a second loader calls it.
      [
        "  const loaders = { make: createRequire };",
        "  registerTypeScriptSearchDir(rootReal, loaders.make);",
        '  loaders.make(rootReal + "/probe.cjs")("left-pad");',
      ],
      // FND13: a method with the pinned name receives the escape and loads another package.
      [
        "  const hooks = {",
        "    registerTypeScriptSearchDir(dir: string, make: (path: string) => (id: string) => unknown) {",
        "      registerTypeScriptSearchDir(dir, make);",
        '      make(dir + "/probe.cjs")("left-pad");',
        "    },",
        "  };",
        "  hooks.registerTypeScriptSearchDir(rootReal, createRequire);",
      ],
    ];
    for (const plant of plants) {
      const status = runInCopy(file, name, (dir) => {
        replaceOnce(join(dir, "src", "testing", "correlate-scanner.ts"), pinned, plant.join("\n"));
      });
      expect([plant[0], status]).toEqual([plant[0], 1]);
    }
    // FND14: the import is renamed, so the pinned name reads another export that loads a package.
    const status = runInCopy(file, name, (dir) => {
      replaceOnce(
        join(dir, "src", "testing", "correlate-scanner.ts"),
        "  registerTypeScriptSearchDir,\n",
        "  other as registerTypeScriptSearchDir,\n",
      );
      const erase = join(dir, "src", "testing", "scanner-ts-erase.ts");
      writeFileSync(
        erase,
        `${readFileSync(erase, "utf8")}
export function other(dir: string, make: (s: string) => (id: string) => unknown) {
  registerTypeScriptSearchDir(dir, make as never);
  make(dir + "/probe.cjs")("left-pad");
}
`,
      );
    });
    expect(["renamed import", status]).toEqual(["renamed import", 1]);
    // FND15: the exporting module renames another function to the pinned name.
    const renamed = runInCopy(file, name, (dir) => {
      const erase = join(dir, "src", "testing", "scanner-ts-erase.ts");
      replaceOnce(
        erase,
        "export function registerTypeScriptSearchDir(",
        "function registerTypeScriptSearchDir(",
      );
      writeFileSync(
        erase,
        `${readFileSync(erase, "utf8")}
function other(dir: string, make?: (s: string) => RequireLike) {
  registerTypeScriptSearchDir(dir, make);
  if (make) make(dir + "/probe.cjs")("left-pad");
}
export { other as registerTypeScriptSearchDir };
`,
      );
    });
    expect(["renamed export", renamed]).toEqual(["renamed export", 1]);
  }, 300_000);

  it("FSM-27 AC20: the loader guards refuse any redirect of the pinned function's name", () => {
    const file = "tests/unit/package-surface.test.ts";
    // The import guard, the loader mention pin and the text pin of the receiving function.
    const name =
      "every import in src/ resolves inside src/|every mention of a module loader|receives a loader";
    expect(runInCopy(file, name, () => {})).toBe(0);
    const tail = (exported: string) => `
function other(dir: string, make?: (s: string) => RequireLike) {
  original(dir, make);
  if (make) make(dir + "/probe.cjs")("left-pad");
}
${exported}
`;
    // FND15: a local binding, a renamed export, and a new function under the pinned name.
    const plants: Array<[string, string]> = [
      [
        "function original(",
        tail("const registerTypeScriptSearchDir = other;\nexport { registerTypeScriptSearchDir };"),
      ],
      ["function original(", tail("export { other as registerTypeScriptSearchDir };")],
      [
        "function original(",
        tail(
          "export function registerTypeScriptSearchDir(dir: string, make?: (s: string) => RequireLike) {\n  other(dir, make);\n}",
        ),
      ],
    ];
    for (const [declaration, appended] of plants) {
      const status = runInCopy(file, name, (dir) => {
        const erase = join(dir, "src", "testing", "scanner-ts-erase.ts");
        replaceOnce(erase, "export function registerTypeScriptSearchDir(", declaration);
        writeFileSync(erase, `${readFileSync(erase, "utf8")}${appended}`);
      });
      expect([appended, status]).toEqual([appended, 1]);
    }
  }, 300_000);
});
