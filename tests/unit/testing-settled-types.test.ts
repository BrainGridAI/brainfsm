/**
 * FSM-39 R4: the types of verifyMachine refuse a settled list inside explore, also through a
 * variable. The compiler runs on a snippet held in memory, so this file itself compiles.
 */
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SNIPPET = join(ROOT, "tests", "unit", "__settled-snippet.ts");

/** The error codes the compiler gives for `body`, which may import from src/. */
const diagnosticsOf = (body: string): number[] => {
  const configPath = join(ROOT, "tsconfig.json");
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
  const options = { ...parsed.options, noEmit: true, skipLibCheck: true };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, onError, create) =>
    resolve(name) === SNIPPET
      ? ts.createSourceFile(name, body, version)
      : getSourceFile(name, version, onError, create);
  const exists = host.fileExists.bind(host);
  host.fileExists = (name) => resolve(name) === SNIPPET || exists(name);
  const program = ts.createProgram([SNIPPET], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file !== undefined && resolve(d.file.fileName) === SNIPPET)
    .map((d) => d.code);
};

const HEAD = `
import { defineMachine } from "../../src/index.js";
import { verifyMachine } from "../../src/testing/index.js";
const plan = defineMachine({
  name: "plan",
  events: { END: null, START: null },
  initial: "TRIAL",
  terminal: ["ENDED"],
  transitions: { TRIAL: { END: [{ to: "ENDED" }], START: [{ to: "ACTIVE" }] }, ACTIVE: {}, ENDED: {} },
});
const start = [{ ctx: {} }];
`;

describe("FSM-39 R4: the types refuse a nested settled list", () => {
  it("FSM-39 AC7.5: an options variable with settled inside explore does not compile", () => {
    const bad = `${HEAD}
const bad = { settled: ["ACTIVE"], explore: { start, settled: ["ACTIVE"] } } as const;
verifyMachine(plan, bad);
`;
    expect(diagnosticsOf(bad)).not.toEqual([]);
  }, 60_000);

  it("FSM-39 AC7.4: an options variable with settled at the top level compiles", () => {
    const good = `${HEAD}
const good = { settled: ["ACTIVE"], explore: { start } } as const;
verifyMachine(plan, good);
`;
    expect(diagnosticsOf(good)).toEqual([]);
  }, 60_000);
});
