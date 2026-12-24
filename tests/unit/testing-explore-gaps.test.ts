/**
 * FSM-35: one test for each gap that a test of the explorer left open, each by itself.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { replay } from "../../src/flow/index.js";
import { context, defineMachine } from "../../src/index.js";
import { exploreMachine } from "../../src/testing/index.js";
import {
  build,
  caseArb,
  coreView,
  eventName,
  outcomeClass,
  RUNS,
  referenceStep,
  referenceView,
  stateName,
} from "./generated-machines.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

/** The test files of this change: each one must be in the word guard and in the claim scope. */
const changeTests = (): string[] =>
  ["tests/unit", "tests/integration"].flatMap((dir) =>
    readdirSync(join(ROOT, dir))
      .filter((f) => /explore|differential|generated-machines|docs-examples/.test(f))
      .map((f) => `${dir}/${f}`),
  );

describe("FSM-35 R15: each new test file is in the claim scope and the word guard", () => {
  it("FSM-35 AC19: PROOF_SCOPE of docs-examples names each test file of the change", () => {
    const text = readFileSync(join(ROOT, "tests/unit/docs-examples.test.ts"), "utf8");
    const start = text.indexOf("const PROOF_SCOPE");
    const scope = text.slice(start, text.indexOf("] as const", start));
    const files = changeTests();
    expect(files).toContain("tests/unit/docs-examples.test.ts");
    expect(files).toContain("tests/unit/testing-explore-rr2.test.ts");
    for (const file of files) expect(scope, file).toContain(`"${file}"`);
  });

  it("FSM-35 AC19: GUARDED_FILES of the word guard names each test file of the change", () => {
    const text = readFileSync(join(ROOT, "tests/unit/general-purpose-words.test.ts"), "utf8");
    const files = changeTests().filter((f) => f !== "tests/unit/docs-examples.test.ts");
    expect(files).toContain("tests/unit/testing-explore-rr1.test.ts");
    for (const file of files) expect(text, file).toContain(`"${file}"`);
  });
});

describe("FSM-35 R4: each rule of the canonical key holds by itself", () => {
  const machine = defineMachine({
    name: "key",
    context: context<unknown>(),
    events: { GO: null },
    initial: "A",
    terminal: ["B"],
    transitions: { A: { GO: [{ to: "B" }] }, B: {} },
  });

  it("FSM-35 AC5: two start points that differ only in key order are one configuration", () => {
    const result = exploreMachine(machine, {
      start: [{ ctx: { a: 1, b: 2 } }, { ctx: { b: 2, a: 1 } }],
    });
    expect(result.configurations).toBe(2);
  });

  it("FSM-35 AC5: two start points that differ only in -0 and 0 are two configurations", () => {
    const result = exploreMachine(machine, { start: [{ ctx: { a: 0 } }, { ctx: { a: -0 } }] });
    expect(result.configurations).toBe(4);
  });
});

describe("FSM-35 R9: each issue kind that has a trace by contract carries one that replays", () => {
  it("FSM-35 AC10: DEADLOCK, CANNOT_FINISH, FAULT and INVARIANT each have a trace to their state", () => {
    const machine = defineMachine({
      name: "kinds",
      context: context<{ n: number }>(),
      events: { GO: null, LOOP: null, BAD: null, END: null },
      initial: "A",
      terminal: ["E"],
      transitions: {
        A: {
          GO: [{ to: "B" }],
          LOOP: [{ to: "C" }],
          BAD: [
            {
              to: "E",
              guard: () => {
                throw new Error("guard");
              },
            },
          ],
        },
        B: { END: [{ to: "E", guard: () => false }] },
        C: { LOOP: [{ to: "C" }] },
        E: {},
      },
    });
    const result = exploreMachine(machine, {
      start: [{ ctx: { n: 0 } }],
      invariants: { notB: ({ state }) => state !== "B" },
    });
    const kinds = new Set(result.issues.map((i) => i.kind));
    for (const kind of ["DEADLOCK", "CANNOT_FINISH", "FAULT", "INVARIANT"]) {
      expect(kinds, kind).toContain(kind);
    }
    for (const issue of result.issues) {
      if (issue.kind === "RULE_NEVER_FIRED" || issue.kind === "STATE_NEVER_REACHED") continue;
      expect(Object.hasOwn(issue, "trace"), issue.kind).toBe(true);
      const trace = (issue as { trace: { start: unknown; entries: unknown } }).trace;
      const r = replay(machine as never, trace.start as never, trace.entries as never) as {
        state: string;
      };
      if (Object.hasOwn(issue, "state")) expect(r.state).toBe((issue as { state: string }).state);
    }
  });
});

describe("FSM-35 R12: the build walker finds each static import and re-export", () => {
  it("FSM-35 AC16: single and double quotes, an import and a re-export are all followed", async () => {
    const walker = (await import(pathToFileURL(join(ROOT, "scripts", "build.mjs")).href)) as {
      measureTransitiveMjsClosureGzip: (entry: string) => { files: string[] };
    };
    const dir = mkdtempSync(join(tmpdir(), "fsm-closure-"));
    try {
      writeFileSync(
        join(dir, "index.mjs"),
        "import { a } from './a.mjs';\nexport * from \"./b.mjs\";\nexport { c } from './c.mjs';\n",
      );
      writeFileSync(join(dir, "a.mjs"), 'import "./testing.mjs";\nexport const a = 1;\n');
      writeFileSync(join(dir, "b.mjs"), "export const b = 1;\n");
      writeFileSync(join(dir, "c.mjs"), "export const c = 1;\n");
      writeFileSync(join(dir, "testing.mjs"), "export const t = 1;\n");
      const files = walker
        .measureTransitiveMjsClosureGzip(join(dir, "index.mjs"))
        .files.map((f) => f.slice(f.lastIndexOf("/") + 1))
        .sort();
      // A closure that reaches a testing file is seen, so an empty match in AC16 is a real one.
      expect(files).toEqual(["a.mjs", "b.mjs", "c.mjs", "index.mjs", "testing.mjs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FSM-35 R17: each row of the fixed sample is a row the core was compared on", () => {
  it("FSM-35 AC28: each outcome class is counted only on a step where the core equals the reference", async () => {
    const compared = new Set<string>();
    for (const { data, inputs } of await fc.sample(caseArb, { seed: 35, numRuns: RUNS })) {
      const machine = build(data);
      let s = 0;
      let ctx = { n: 0 } as { n: number };
      for (const input of inputs) {
        const ref = referenceStep(data, s, input, ctx, {});
        const core = machine.transition(stateName(s), eventName(input.e), ctx, input.payload);
        expect(coreView(core)).toEqual(referenceView(ref));
        for (const c of outcomeClass(ref)) compared.add(c);
        if (ref.ok) {
          s = Number((ref.to as string).slice(1));
          if (ref.nextCtx) ctx = ref.nextCtx as { n: number };
        }
      }
    }
    for (const row of [
      "a success on an own cell",
      "NO_TRANSITION",
      "GUARD_BLOCKED with every guard false",
      "GUARD_FAULT before an unguarded fallback",
      "UPDATE_FAULT",
      "MISSING_PAYLOAD",
    ]) {
      expect([...compared], row).toContain(row);
    }
  });
});
