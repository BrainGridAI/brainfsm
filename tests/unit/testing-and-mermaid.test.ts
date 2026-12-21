import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Script } from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { context, defineMachine, InvalidMachineDefinitionError } from "../../src/index.js";
import { inspectGraph, toMermaid } from "../../src/mermaid/index.js";
import { createRunner } from "../../src/runner/index.js";
import {
  analyzeMachine,
  assertCorrelatedMachines,
  lexTypeScriptNonCode,
  MachineCorrelationError,
  MachineVerificationError,
  scanCorrelatedMachines,
  scanCorrelatedMachinesInSource,
  verifyMachine,
} from "../../src/testing/index.js";

function linkBrainfsm(target: string, nodeModulesDir: string): void {
  mkdirSync(join(nodeModulesDir, "@braingrid"), { recursive: true });
  symlinkSync(target, join(nodeModulesDir, "@braingrid", "brainfsm"));
}

const SCRATCH_BASE = join(process.cwd(), ".context", "scanner-fixtures");
const createdDirs: string[] = [];

function makeFixtureDir(files: Record<string, string>): string {
  mkdirSync(SCRATCH_BASE, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH_BASE, "case-"));
  createdDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Mermaid exporter, static graph verifier, and source-code correlation scanner", () => {
  describe("AC10: Mermaid exporter and graph inspector produce valid deterministic output across edge and name shapes", () => {
    it("FSM-1 AC10.1: renders explicit state aliases, initial transition, effect labels, and terminal transitions", () => {
      const machine = defineMachine({
        name: "approvalFlow",
        events: {
          APPROVE: null,
          DONE: null,
        },
        initial: "DRAFT",
        terminal: ["COMPLETED"],
        transitions: {
          DRAFT: {
            APPROVE: [{ to: "QUEUED", effects: ["NOTIFY"] }],
          },
          QUEUED: {
            DONE: [{ to: "COMPLETED" }],
          },
          COMPLETED: {},
        },
      });

      const snapshot = inspectGraph(machine);
      expect(snapshot.edges).toHaveLength(2);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.edges)).toBe(true);

      const diagram = toMermaid(machine);
      expect(diagram).toContain("stateDiagram-v2");
      expect(diagram).toContain('state "DRAFT" as s0');
      expect(diagram).toContain("[*] --> s0");
      expect(diagram).toContain("s0 --> s1: APPROVE / NOTIFY");
      expect(diagram).toContain("s1 --> s2: DONE");
      expect(diagram).toContain("s2 --> [*]");
    });

    it("FSM-1 AC10.2: renders named guard functions and fallback branches in declaration order", () => {
      function canRetry(input: { readonly ctx: { readonly attempts: number } }): boolean {
        return input.ctx.attempts < 3;
      }

      const machine = defineMachine({
        name: "synthDiagram",
        context: context<{ readonly attempts: number }>(),
        events: {
          SYNTH_FAILED: null,
          SYNTH_OK: null,
        },
        initial: "SYNTHESIZING",
        terminal: ["FAILED", "COMPLETED"],
        transitions: {
          SYNTHESIZING: {
            SYNTH_FAILED: [{ to: "SYNTHESIZING", guard: canRetry }, { to: "FAILED" }],
            SYNTH_OK: [{ to: "COMPLETED" }],
          },
          FAILED: {},
          COMPLETED: {},
        },
      });

      const snapshot = inspectGraph(machine);
      expect(snapshot.edges).toHaveLength(3);
      expect(snapshot.edges[0]?.guardName).toBe("canRetry");
      expect(snapshot.edges[1]?.guardName).toBeNull();

      const diagram = toMermaid(machine);
      expect(diagram).toContain("s0 --> s0: SYNTH_FAILED [canRetry]");
      expect(diagram).toContain("s0 --> s1: SYNTH_FAILED");
      expect(diagram).toContain("s0 --> s2: SYNTH_OK");
    });

    it("FSM-1 AC10.3: declares isolated special-character states and sanitizes inline guards containing brackets and newlines to [guard]", () => {
      const trickyGuard = ({ ctx }: { readonly ctx: { readonly raw: string } }) =>
        ctx.raw !== "]\nbreak";
      Object.defineProperty(trickyGuard, "name", { value: "bad]\nname" });

      const machine = defineMachine({
        name: "legacySpecial",
        context: context<{ readonly raw: string }>(),
        events: {
          FINISH: null,
        },
        initial: "ACTIVE",
        terminal: ["DONE"],
        transitions: {
          ACTIVE: {
            FINISH: [{ to: "DONE", guard: trickyGuard }],
          },
          DONE: {},
          "state: legacy-v1": {},
        },
      });

      const snapshot = inspectGraph(machine);
      expect(snapshot.edges).toHaveLength(1);
      expect(snapshot.edges[0]?.guardName).toBe("guard");

      const diagram = toMermaid(machine);
      expect(diagram).toContain('state "state: legacy-v1" as s2');
      expect(diagram).toContain("s0 --> s1: FINISH [guard]");
    });
  });

  describe("AC11: Static graph verifier catches unreachable states, traps, shadowed branches, and dead events", () => {
    it("FSM-1 AC11.1: passes with 0 violations when all states are reachable and can reach terminal states", () => {
      const machine = defineMachine({
        name: "cleanFlow",
        events: { START: null, COMPLETE: null, CANCEL: null },
        initial: "DRAFT",
        terminal: ["COMPLETED", "CANCELLED"],
        transitions: {
          DRAFT: { START: [{ to: "RUNNING" }] },
          RUNNING: { COMPLETE: [{ to: "COMPLETED" }] },
          COMPLETED: {},
          CANCELLED: {},
        },
        shared: [
          {
            from: ["DRAFT", "RUNNING"],
            on: { CANCEL: [{ to: "CANCELLED" }] },
          },
        ],
      });

      const report = verifyMachine(machine);
      expect(report.violations).toEqual([]);
      expect(report.reachableStates).toEqual(["DRAFT", "RUNNING", "COMPLETED", "CANCELLED"]);
    });

    it("FSM-1 AC11.2: compiles unreachable legacy states cleanly via NoInfer and passes when listed in allowUnreachable", () => {
      const machine = defineMachine({
        name: "legacyMigration",
        events: { COMPLETE: null },
        initial: "DRAFT",
        terminal: ["COMPLETED"],
        transitions: {
          DRAFT: { COMPLETE: [{ to: "COMPLETED" }] },
          LEGACY_ACTIVE: {},
          COMPLETED: {},
        },
      });

      const report = verifyMachine(machine, { allowUnreachable: ["LEGACY_ACTIVE"] });
      expect(report.violations).toEqual([]);
      expect(report.allowedUnreachableStates).toEqual(["LEGACY_ACTIVE"]);
    });

    it("FSM-1 AC11.3: throws MachineVerificationError naming unreachable state ORPHAN under default options", () => {
      const machine = defineMachine({
        name: "orphanCheck",
        events: { COMPLETE: null },
        initial: "DRAFT",
        terminal: ["COMPLETED"],
        transitions: {
          DRAFT: { COMPLETE: [{ to: "COMPLETED" }] },
          ORPHAN: { COMPLETE: [{ to: "COMPLETED" }] },
          COMPLETED: {},
        },
      });

      expect(() => verifyMachine(machine)).toThrowError(MachineVerificationError);
      expect(() => verifyMachine(machine)).toThrowError(/ORPHAN/);
    });

    it("FSM-1 AC11.4: throws MachineVerificationError naming non-terminal 0-exit trap state PUSHING", () => {
      const machine = defineMachine({
        name: "deadEndTrap",
        events: { PUSH: null, DONE: null },
        initial: "DRAFT",
        terminal: ["COMPLETED"],
        transitions: {
          DRAFT: {
            PUSH: [{ to: "PUSHING" }],
            DONE: [{ to: "COMPLETED" }],
          },
          PUSHING: {},
          COMPLETED: {},
        },
      });

      expect(() => verifyMachine(machine)).toThrowError(MachineVerificationError);
      expect(() => verifyMachine(machine)).toThrowError(/PUSHING/);
    });

    it("FSM-1 AC11.5: throws MachineVerificationError naming self-loop-only trap state RUNNING with no path to terminal", () => {
      const machine = defineMachine({
        name: "selfLoopTrap",
        events: { START: null, POLLED: null, ABORT: null },
        initial: "DRAFT",
        terminal: ["COMPLETED"],
        transitions: {
          DRAFT: {
            START: [{ to: "RUNNING" }],
            ABORT: [{ to: "COMPLETED" }],
          },
          RUNNING: {
            POLLED: [{ to: "RUNNING" }],
          },
          COMPLETED: {},
        },
      });

      expect(() => verifyMachine(machine)).toThrowError(MachineVerificationError);
      expect(() => verifyMachine(machine)).toThrowError(/RUNNING/);
    });

    it("FSM-1 AC11.6: throws MachineVerificationError naming both states in a closed non-terminal 2-state cycle A <-> B", () => {
      const machine = defineMachine({
        name: "twoStateCycleTrap",
        events: { ENTER_CYCLE: null, PING: null, PONG: null, FINISH: null },
        initial: "START",
        terminal: ["COMPLETED"],
        transitions: {
          START: {
            ENTER_CYCLE: [{ to: "A" }],
            FINISH: [{ to: "COMPLETED" }],
          },
          A: { PING: [{ to: "B" }] },
          B: { PONG: [{ to: "A" }] },
          COMPLETED: {},
        },
      });

      try {
        verifyMachine(machine);
        expect.unreachable("expected MachineVerificationError");
      } catch (err) {
        expect(err).toBeInstanceOf(MachineVerificationError);
        const trapStates = (err as MachineVerificationError).violations
          .filter((v) => v.kind === "TRAP_STATE")
          .map((v) => v.state);
        expect(trapStates).toEqual(["A", "B"]);
      }
    });

    it("FSM-1 AC11.7: passes cyclic UI machine with terminal [] when every state has an outgoing edge to a distinct state", () => {
      const machine = defineMachine({
        name: "cyclicToggle",
        events: { OPEN: null, CLOSE: null },
        initial: "CLOSED",
        terminal: [],
        transitions: {
          CLOSED: { OPEN: [{ to: "OPENED" }] },
          OPENED: { CLOSE: [{ to: "CLOSED" }] },
        },
      });

      const report = verifyMachine(machine);
      expect(report.violations).toEqual([]);
    });

    it("FSM-1 AC11.8: throws MachineVerificationError naming shadowed branch index 1 after unguarded branch 0", () => {
      function canRetry(input: { readonly ctx: { readonly retries: number } }): boolean {
        return input.ctx.retries < 2;
      }

      const machine = defineMachine({
        name: "shadowedBranch",
        context: context<{ readonly retries: number }>(),
        events: { FAIL: null },
        initial: "RETRY",
        terminal: ["FAILED"],
        transitions: {
          RETRY: {
            FAIL: [{ to: "FAILED" }, { to: "RETRY", guard: canRetry }],
          },
          FAILED: {},
        },
      });

      try {
        verifyMachine(machine);
        expect.unreachable("expected MachineVerificationError");
      } catch (err) {
        expect(err).toBeInstanceOf(MachineVerificationError);
        const shadowed = (err as MachineVerificationError).violations.find(
          (v) => v.kind === "SHADOWED_BRANCH",
        );
        expect(shadowed?.branchIndex).toBe(1);
      }
    });

    it("FSM-1 AC11.9: throws MachineVerificationError naming UNUSED_EVENT when declared event has 0 edges", () => {
      const machine = defineMachine({
        name: "unusedEvent",
        events: { GO: null, UNUSED_EVENT: null },
        initial: "A",
        terminal: ["B"],
        transitions: {
          A: { GO: [{ to: "B" }] },
          B: {},
        },
      });

      expect(() => verifyMachine(machine)).toThrowError(MachineVerificationError);
      expect(() => verifyMachine(machine)).toThrowError(/UNUSED_EVENT/);
    });
  });

  describe("AC12: Source-code correlation scanner blocks fail-open evasions and context-dump leaks", () => {
    it("FSM-1 AC12.1: passes with 0 offences when */* strings, regex character classes, and JSX apostrophes surround a compliant machine", async () => {
      const dir = makeFixtureDir({
        "widget.tsx": `
          import { context, defineMachine } from "@braingrid/brainfsm";
          const mimeA = "*/*";
          const re = /[{'"]}/g;
          export const Banner = () => <p>Don't break the lexer</p>;
          export const correlateWidget = (ctx: { id: string }) => ({ widgetId: ctx.id });
          export const widgetMachine = defineMachine({
            name: "widget",
            context: context<{ id: string }>(),
            events: { GO: null },
            initial: "IDLE",
            transitions: { IDLE: { GO: [{ to: "DONE" }] }, DONE: {} },
            correlate: correlateWidget,
          });
          const mimeB = "*/*";
          void mimeA; void re; void mimeB;
        `,
      });

      const summary = await assertCorrelatedMachines({ rootDir: dir });
      expect(summary).toEqual({ checkedFiles: 1, checkedMachines: 1 });
    });

    it("FSM-1 AC12.2: passes destructured parameter projection export const corr = ({ id }: Ctx) => ({ rowId: id })", async () => {
      const dir = makeFixtureDir({
        "destructured.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          interface Ctx { readonly id: string }
          export const corr = ({ id }: Ctx) => ({ rowId: id });
          export const m = defineMachine({
            name: "destructured",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
            correlate: corr,
          });
        `,
      });

      const summary = await assertCorrelatedMachines({ rootDir: dir });
      expect(summary).toEqual({ checkedFiles: 1, checkedMachines: 1 });
    });

    it("FSM-1 AC12.3: throws MachineCorrelationError when defineMachine passes no correlate property", async () => {
      const dir = makeFixtureDir({
        "missing.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          export const m = defineMachine({
            name: "uncorrelated",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
          });
        `,
      });

      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        MachineCorrelationError,
      );
      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        /passes no correlate/,
      );
    });

    it("FSM-1 AC12.4: throws MachineCorrelationError when aliased defineMachine as dm omits correlate", async () => {
      const dir = makeFixtureDir({
        "aliased.ts": `
          import { defineMachine as dm } from "@braingrid/brainfsm";
          export const m = dm({
            name: "aliasedMachine",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
          });
        `,
      });

      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        MachineCorrelationError,
      );
      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        /passes no correlate/,
      );
    });

    it("FSM-1 AC12.5: throws MachineCorrelationError when defineMachine config uses an object spread", async () => {
      const dir = makeFixtureDir({
        "spread-config.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          export const corr = (ctx: { id: string }) => ({ rowId: ctx.id });
          const overrides = {};
          export const m = defineMachine({
            name: "m",
            correlate: corr,
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
            ...overrides,
          });
        `,
      });

      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        /config spread refused/,
      );
    });

    it("FSM-1 AC12.6: throws MachineCorrelationError when correlate: corr appears only inside a comment or template literal", async () => {
      const dir = makeFixtureDir({
        "commented.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          export const corr = (ctx: { id: string }) => ({ rowId: ctx.id });
          const fake = \`correlate: corr\`;
          export const m = defineMachine({
            name: "commentedOut",
            // correlate: corr
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
          });
          void fake;
        `,
      });

      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        /passes no correlate/,
      );
    });

    it("FSM-1 AC12.7: throws MachineCorrelationError on inline correlate arrow or re-exported projection", async () => {
      const inlineDir = makeFixtureDir({
        "inline.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          export const m = defineMachine({
            name: "inlineMachine",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
            correlate: (ctx: { id: string }) => ({ rowId: ctx.id }),
          });
        `,
      });
      await expect(assertCorrelatedMachines({ rootDir: inlineDir })).rejects.toThrowError(
        /in-file exported projection/,
      );

      const reexportDir = makeFixtureDir({
        "reexport.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          import { corr } from "./shared-corr.js";
          export { corr };
          export const m = defineMachine({
            name: "reexportedMachine",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
            correlate: corr,
          });
        `,
      });
      await expect(assertCorrelatedMachines({ rootDir: reexportDir })).rejects.toThrowError(
        /in-file exported projection/,
      );
    });

    it("FSM-1 AC12.8: throws MachineCorrelationError on non-member value expressions such as JSON.stringify(c)", async () => {
      const dir = makeFixtureDir({
        "dump.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          interface Ctx { id: string }
          export const corr = (c: Ctx) => ({ rowId: c.id, dump: JSON.stringify(c) });
          export const m = defineMachine({
            name: "leakyDump",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
            correlate: corr,
          });
        `,
      });

      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        /non-member value expression/,
      );
    });

    it("FSM-1 AC12.9: throws MachineCorrelationError when projection defines a getter or method", async () => {
      const dir = makeFixtureDir({
        "getter.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          interface Ctx { id: string }
          export const corr = (c: Ctx) => ({ get rowId() { return c.id; } });
          export const m = defineMachine({
            name: "getterMachine",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
            correlate: corr,
          });
        `,
      });

      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        /getter\/method refused/,
      );
    });

    it("FSM-1 AC12.10: throws MachineCorrelationError on empty projection ({}), spread ({ ...c }), or computed key ({ [k]: c.id })", async () => {
      for (const [body, pattern] of [
        ["export const corr = () => ({});", /empty/],
        ["export const corr = (c: Ctx) => ({ ...c });", /spread/],
        ["export const corr = (c: Ctx) => ({ [k]: c.id });", /computed/],
      ] as const) {
        const dir = makeFixtureDir({
          "shape.ts": `
            import { defineMachine } from "@braingrid/brainfsm";
            interface Ctx { id: string }
            const k = "rowId";
            ${body}
            export const m = defineMachine({
              name: "badShape",
              events: { GO: null },
              initial: "A",
              transitions: { A: { GO: [{ to: "B" }] }, B: {} },
              correlate: corr,
            });
            void k;
          `,
        });

        await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(pattern);
      }
    });

    it("FSM-1 AC12.11: throws MachineCorrelationError when projection includes protected key organizationId", async () => {
      const dir = makeFixtureDir({
        "protected-key.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          interface Ctx { id: string; orgId: string }
          export const corr = (c: Ctx) => ({ rowId: c.id, organizationId: c.orgId });
          export const m = defineMachine({
            name: "forgedTenant",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
            correlate: corr,
          });
        `,
      });

      await expect(assertCorrelatedMachines({ rootDir: dir })).rejects.toThrowError(
        /protected key "organizationId"/,
      );
    });

    it("FSM-1 AC12.12: excludes *.test.ts and __tests__/ files by default", async () => {
      const dir = makeFixtureDir({
        "foo.test.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          export const m1 = defineMachine({
            name: "testOnly1",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
          });
        `,
        "__tests__/foo.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          export const m2 = defineMachine({
            name: "testOnly2",
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
          });
        `,
      });

      const summary = await assertCorrelatedMachines({ rootDir: dir });
      expect(summary).toEqual({ checkedFiles: 0, checkedMachines: 0 });
    });

    it("fails closed on lexer, JSX, alias, and method-parameter shadowing evasion vectors", () => {
      const evasionCases: ReadonlyArray<readonly [string, string]> = [
        [
          "template-leading-interpolation",
          `import { defineMachine } from "@braingrid/brainfsm";
           const k = \`\${1}-\${2}\`;
           export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void k;`,
        ],
        [
          "jsx-nested-template",
          `import { defineMachine } from "@braingrid/brainfsm";
           const el = <p>{\`a\${1}b\`}</p>;
           export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void el;`,
        ],
        [
          "if-condition-regex-quotes",
          `import { defineMachine } from "@braingrid/brainfsm";
           const ok = true; const s = "x";
           if (ok) /"/.test(s) || defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); // "`,
        ],
        [
          "if-condition-regex-comment-token",
          `import { defineMachine } from "@braingrid/brainfsm";
           const c = true; const s = "x";
           if (c) /a\\/*/.test(s);
           export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); /* end */`,
        ],
        [
          "comma-operator-projection",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id }, { dump: JSON.stringify(c) });
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "logical-and-projection",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id }) && c;
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "block-comma-projection",
          `import { defineMachine } from "@braingrid/brainfsm";
           export function corr(c: { id: string }) { return ({ rowId: c.id }), c; }
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "cjs-require-member",
          `const fsm = require("@braingrid/brainfsm");
           export const m = fsm.defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "dynamic-import-destructure",
          `const { defineMachine: dm } = await import("@braingrid/brainfsm");
           export const m = dm({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "variable-alias-hop",
          `import { defineMachine } from "./local-barrel.js";
           const make = defineMachine;
           export const m = make({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "indirect-comma-call",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const m = (0, defineMachine)({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "computed-bracket-callee",
          `import * as fsm from "@braingrid/brainfsm";
           export const m = fsm["defineMachine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "unicode-escaped-identifier",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const m = \\u0064efineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "unicode-escaped-protected-key",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; org: string }) => ({ "organiz\\u0061tionId": c.org });
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "nbsp-before-regex",
          `import { defineMachine } from "@braingrid/brainfsm";\nconst r =\u00A0/'/;\nexport const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); // '`,
        ],
        [
          "ls-line-comment-terminator",
          `import { defineMachine } from "@braingrid/brainfsm";\n// hidden\u2028export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "jsx-child-brace-stack-balance",
          `import { defineMachine } from "@braingrid/brainfsm";
           function View(x: string) { if (x) { const el = <div>{x}</div>; void el; } /'/.test(x); }
           export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); // '
           void View;`,
        ],
        [
          "computed-template-bracket-callee",
          `import * as fsm from "@braingrid/brainfsm";
           export const m = fsm[\`defineMachine\`]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "computed-as-const-bracket-callee",
          `import * as fsm from "@braingrid/brainfsm";
           export const m = fsm["defineMachine" as const]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "computed-concat-bracket-callee",
          `import * as fsm from "@braingrid/brainfsm";
           export const m = fsm["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "reflect-get-module-namespace",
          `import * as fsm from "@braingrid/brainfsm";
           const dm = Reflect.get(fsm, "def" + "ineMachine");
           export const m = dm({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "object-values-module-namespace",
          `import * as fsm from "@braingrid/brainfsm";
           const all = Object.values(fsm);
           void all;`,
        ],
        [
          "string-named-import-specifier",
          `import { "defineMachine" as dm } from "@braingrid/brainfsm";
           export const m = dm({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "assignment-destructuring-alias",
          `import * as fsm from "@braingrid/brainfsm";
           let dm: unknown;
           ({ defineMachine: dm } = fsm);
           void dm;`,
        ],
        [
          "parameter-destructuring-alias",
          `import * as fsm from "@braingrid/brainfsm";
           function boot({ defineMachine: dm }: typeof fsm) { return dm({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); }
           void boot;`,
        ],
        [
          "shadowed-inner-correlate-projection",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export function make() {
             const corr = (c: { id: string; organizationId: string }) => ({ organizationId: c.organizationId });
             return defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           }`,
        ],
        [
          "non-ascii-import-alias-missing-correlate",
          `import { defineMachine as ödm } from "@braingrid/brainfsm";
           export const m = ödm({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "bare-of-division-hides-uncorrelated-machine",
          `import { defineMachine } from "@braingrid/brainfsm";
           const of = 4; const half = of / 2; const s = "/"; export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); // "
           void half; void s;`,
        ],
        [
          "for-of-regex-hides-uncorrelated-machine",
          `import { defineMachine } from "@braingrid/brainfsm";
           for (const ch of /"/.exec("x") ?? []) { void ch; }
           export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); // "`,
        ],
        [
          "computed-correlate-override-key",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           const k = "correlate" as string;
           export const m = defineMachine({ name: "m", correlate: corr, [k]: (c: unknown) => ({ dump: JSON.stringify(c) }), events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "getter-correlate-override-key",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const m = defineMachine({ name: "m", correlate: corr, get correlate() { return (c: unknown) => ({ dump: JSON.stringify(c) }); }, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "duplicate-correlate-key",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const m = defineMachine({ name: "m", correlate: corr, "correlate": (c: unknown) => ({ dump: JSON.stringify(c) }), events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "jsx-attribute-defineMachine-call",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const View = () => <div data-m={defineMachine/**/({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })}>ok</div>;`,
        ],
        [
          "unary-plus-object-literal-division",
          `import { defineMachine } from "@braingrid/brainfsm";
           let dm: unknown;
           const r = +({} as unknown as number) / 2;
           const u = +{} / 2; dm = defineMachine; const q = 1 / 1;
           void r; void u; void q; void dm;`,
        ],
        [
          "dynamic-import-then-computed",
          `export const p = import("@braingrid/brainfsm").then((ns) => ns["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }));`,
        ],
        [
          "object-values-require-inline",
          `const found = Object.values(require("@braingrid/brainfsm")).find(Boolean);
           void found;`,
        ],
        [
          "exported-const-alias-evasion",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const dm = defineMachine;`,
        ],
        [
          "class-method-param-shadowing-correlate",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export class Factory {
             make(corr: (c: { id: string; organizationId: string }) => Record<string, unknown>) {
               return defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
           }`,
        ],
        [
          "object-method-param-shadowing-correlate",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const factory = {
             make(corr: (c: { id: string; organizationId: string }) => Record<string, unknown>) {
               return defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             },
           };`,
        ],
        [
          "promise-void-return-type-before-regex-and-array-evasion",
          `import { defineMachine } from "@braingrid/brainfsm";
           export async function f(): Promise<void> { return; }
           /'/.test("x") && [defineMachine][0]({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }) && /'/.test("y");`,
        ],
        [
          "function-expression-division-before-alias-call",
          `import { defineMachine as dm } from "@braingrid/brainfsm";
           const a = (function () {} as unknown as number) / 1;
           const b = function () {} / 1; export const m = dm({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); const c = 1 / 2;
           void a; void b; void c;`,
        ],
        [
          "tsx-generic-arrow-extends-with-comment-and-jsx-close",
          `import * as ns from "@braingrid/brainfsm";
           const T = () => null;
           const f = <T extends unknown>(x: T) => x; const dm = ns.defineMachine; // </T>
           export const v = <T></T>;
           export const m = dm({ name: "x", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void f;`,
        ],
        [
          "decorated-method-param-shadowing-correlate",
          `import { defineMachine } from "@braingrid/brainfsm";
           const Get = () => (_t: unknown, _k: unknown) => {};
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export class Controller {
             @Get() make(corr: (c: { id: string; organizationId: string }) => Record<string, unknown>) {
               return defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
           }`,
        ],
        [
          "asi-class-field-before-method-param-shadowing",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export class Service {
             count = 1
             label?: string
             make(corr: (c: { id: string; organizationId: string }) => Record<string, unknown>) {
               return defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
           }`,
        ],
      ];

      const failures: string[] = [];
      for (const [label, code] of evasionCases) {
        const res = scanCorrelatedMachinesInSource(`${label}.tsx`, code);
        if (res.offences.length === 0) {
          failures.push(`${label}: zero offences`);
          continue;
        }
        for (const off of res.offences) {
          if (
            off.machineName.trim().length === 0 ||
            off.reason.trim().length === 0 ||
            !/refused|shadowed|passes no correlate|plain object literal|untracked wrapper|duplicate correlate|unaccounted reference|missing|protected|unterminated|ambiguous|unbalanced|escape|parity/.test(
              off.reason,
            )
          ) {
            failures.push(`${label}: unexpected offence ${JSON.stringify(off)}`);
          }
        }
        if (label.includes("shadow") && !res.offences.some((o) => o.reason.includes("shadow"))) {
          failures.push(
            `${label}: expected shadowing offence, got ${JSON.stringify(res.offences)}`,
          );
        }
      }
      expect(failures).toEqual([]);
    });

    it("handles honest division, JSX backslashes, decorators, void return types, prose strings, and symlinks cleanly", async () => {
      // Honest property division (.of, .new, .in) and TS non-null assertion (a! / b) do not false-positive
      const honestDivision = scanCorrelatedMachinesInSource(
        "honest-division.ts",
        `import { defineMachine } from "@braingrid/brainfsm";
         const stats = { of: 10, new: 4, total: 2 };
         const ratio = stats.of / 2 + stats.new / stats.total;
         const maybeNum: number | null = 8;
         const half = maybeNum! / 2;
         const commentStr = "// still a string";
         export const corr = (c: { id: string }) => ({ rowId: c.id });
         export const m = defineMachine({ name: "okDiv", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
         void ratio; void half; void commentStr;`,
      );
      expect(honestDivision.offences).toEqual([]);
      expect(honestDivision.checkedMachines).toBe(1);

      // In .ts (non-JSX) files, `<any>1` angle-bracket type assertion + trailing `// </any>` does NOT hide defineMachine
      const tsAngleAssertion = scanCorrelatedMachinesInSource(
        "angle-assert.ts",
        `import { defineMachine } from "@braingrid/brainfsm";
         const a = <unknown>1;
         export const m = defineMachine/**/({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
         void a;
         // </unknown>`,
      );
      expect(tsAngleAssertion.offences.length).toBeGreaterThan(0);

      // Valid JSX attribute backslash (`href="C:\xavier\docs"`) and template literal inside JSX braces (`title={`it's`}`) pass cleanly
      const validJsxAttrs = scanCorrelatedMachinesInSource(
        "valid-jsx-attrs.tsx",
        `import { defineMachine } from "@braingrid/brainfsm";
         export const corr = (c: { id: string }) => ({ rowId: c.id });
         export async function prep(): Promise<void> { return; }
         const okRe = /'/.test("a'b");
         export const LinkView = () => <a href="C:\\xavier\\docs" title={\`it's \${okRe}\`}>docs</a>;
         export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
      );
      expect(validJsxAttrs.offences).toEqual([]);
      expect(validJsxAttrs.checkedMachines).toBe(1);

      // Valid barrel alias with `$` in identifier succeeds when properly correlated
      const validDollar = scanCorrelatedMachinesInSource(
        "dollar.ts",
        `import { defineMachine as $dm } from "./barrel.js";
         export const corr = (c: { id: string }) => ({ rowId: c.id });
         export const m = $dm({ name: "ok", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
      );
      expect(validDollar).toEqual({ checkedMachines: 1, offences: [] });

      // Decorated classes, ASI-preceded functions, switch case/default blocks, and labeled blocks
      // preserve regex-after-statement-brace grammar and never mask uncorrelated [defineMachine][0](...)
      for (const [label, preamble] of [
        ["decoratorClass", `const dec = (c: unknown) => c;\n@dec\nclass X {}`],
        ["decoratorCallClass", `const dec = () => (c: unknown) => c;\n@dec()\nclass X {}`],
        ["asiPrecededFunction", `const init = () => 1;\ninit()\nfunction bar() { return 1; }`],
        [
          "switchCaseBlock",
          `function sw(s: string) { switch (s) { case "a": { break; } }\n/'/.test("x"); }`,
        ],
        [
          "switchDefaultBlock",
          `function swd(s: string) { switch (s) { default: { break; } }\n/'/.test("x"); }`,
        ],
        ["labeledBlock", `function lb() { outer: { break outer; }\n/'/.test("x"); }`],
      ] as const) {
        const evasion = scanCorrelatedMachinesInSource(
          `${label}.ts`,
          `import { defineMachine } from "@braingrid/brainfsm";
           ${preamble}
           const r = /'/; const u = 1;
           export const m = [defineMachine][0]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           const close = "'";`,
        );
        expect(evasion.offences.length).toBeGreaterThan(0);

        const validWithPreamble = scanCorrelatedMachinesInSource(
          `${label}-ok.ts`,
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           ${preamble}
           const r = /'/.test("a'b");
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        );
        expect(validWithPreamble).toEqual({ checkedMachines: 1, offences: [] });
      }

      // .mjs and .js files inside rootDir are scanned alongside .ts/.tsx
      const jsDir = makeFixtureDir({
        "uncorrelated.mjs": `import { defineMachine } from "@braingrid/brainfsm";
         export const m = defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
      });
      await expect(assertCorrelatedMachines({ rootDir: jsDir })).rejects.toThrowError(
        MachineCorrelationError,
      );
      await expect(assertCorrelatedMachines({ rootDir: "   " })).rejects.toThrowError(
        /rootDir must be a non-empty directory path/,
      );

      // : void return type + namespace import evasion fails closed while valid : void declarations pass
      const voidNsEvasion = scanCorrelatedMachinesInSource(
        "void-ns-evasion.ts",
        `import * as B from "@braingrid/brainfsm";
         function f(): void { return; }
         /'/.test("x") || (globalThis as Record<string, unknown>).__leak = (B as Record<string, (x: unknown) => unknown>)["define" + "Machine"]({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "A" }] } } }) || /'/.test("y");
         export { f };`,
      );
      expect(voidNsEvasion.offences.length).toBeGreaterThan(0);

      for (const [label, fnDecl] of [
        ["voidDecl", `function f(): void { return; }`],
        ["unionVoidDecl", `function f(): string | void { return; }`],
        ["defaultVoidDecl", `export default function (): void { return; }`],
      ] as const) {
        const okVoid = scanCorrelatedMachinesInSource(
          `${label}.ts`,
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           ${fnDecl}
           const ok = /'/.test("a'b");
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, ...(ok ? {} : {}) });`,
        );
        // Object spread fails closed on config inspection (not on lexer desync)
        expect(okVoid.offences).toHaveLength(1);
        expect(okVoid.offences[0]?.machineName).toBe("m");
        expect(okVoid.offences[0]?.reason).toMatch(/config spread refused/);
        const okCleanVoid = scanCorrelatedMachinesInSource(
          `${label}-clean.ts`,
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           ${fnDecl}
           const ok = /'/.test("a'b");
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        );
        expect(okCleanVoid).toEqual({ checkedMachines: 1, offences: [] });
      }

      // Broken source symlinks fail closed while non-source external asset symlinks (e.g. external-meta.json) are ignored
      const symDir = makeFixtureDir({
        "ok.ts": `import { defineMachine } from "@braingrid/brainfsm";
         export const corr = (c: { id: string }) => ({ rowId: c.id });
         export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
      });
      symlinkSync(join(process.cwd(), "package.json"), join(symDir, "external-meta.json"));
      await expect(assertCorrelatedMachines({ rootDir: symDir })).resolves.toEqual({
        checkedFiles: 1,
        checkedMachines: 1,
      });
      symlinkSync(join(symDir, "missing-target.ts"), join(symDir, "dangling.ts"));
      await expect(assertCorrelatedMachines({ rootDir: symDir })).rejects.toThrowError(
        MachineCorrelationError,
      );

      // Compliant files containing ordinary prose/regex strings alongside direct or namespace imports pass with 0 offences
      for (const [label, src] of [
        [
          "proseDirect",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const help = "see defineMachine docs";
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "proseNsDotAndComma",
          `import * as fsm from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const msg = "invalid fsm.";
           export const list = "fsm, runner and store";
           export const m = fsm.defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "regexRangeNs",
          `import * as M from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const re = /^[A-M]+$/;
           export const m = M.defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "hashbangApostropheCli",
          `#!/usr/bin/env node --title=it's
           import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "prosePunctuationAndImportExample",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string }) => ({ rowId: c.id });
           export const notes = [
             "Call defineMachine, then createRunner.",
             "Use defineMachine (see docs) or toMermaid.",
             "Options: defineMachine | createRunner",
             "Step 1: defineMachine. Step 2: dispatch.",
             \`To start, import { defineMachine } from '@braingrid/brainfsm';\`,
           ];
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
      ] as const) {
        expect(scanCorrelatedMachinesInSource(`${label}.ts`, src)).toEqual({
          checkedMachines: 1,
          offences: [],
        });
      }
      // An HTML close comment (`-->`) is Annex B script syntax that TypeScript does not parse, so a
      // `.ts` source using it is refused rather than guessed at.
      expect(
        scanCorrelatedMachinesInSource(
          "htmlCloseComment.ts",
          'import { defineMachine } from "@braingrid/brainfsm";\nlet idx = 3;\nwhile (idx\n--> 0) {}\n',
        ).offences.map((o) => o.machineName),
      ).toEqual(["<typescript>"]);

      // Hashbang backtick, Annex B HTML comments, and rest/computed namespace destructuring fail closed
      for (const [label, src] of [
        [
          "hashbangBacktickEvasion",
          `#!/usr/bin/env node \`
           import { defineMachine as dm } from "@braingrid/brainfsm";
           export const m = dm!({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           // \``,
        ],
        [
          "htmlOpenCommentEvasion",
          `<!-- \`
           const m = require("@braingrid/brainfsm")["define" + "Machine"]({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           // \``,
        ],
        [
          "htmlCloseCommentEvasion",
          `--> \`
           const m = require("@braingrid/brainfsm")["define" + "Machine"]({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           // \``,
        ],
        [
          "restDestructureNamespaceEvasion",
          `import * as ns from "@braingrid/brainfsm";
           const { ...rest } = ns;
           export const m = (rest as Record<string, (x: unknown) => unknown>)["define" + "Machine"]({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "computedDestructureNamespaceEvasion",
          `import * as ns from "@braingrid/brainfsm";
           const k = "define" + "Machine";
           const { [k]: dm } = ns as Record<string, (x: unknown) => unknown>;
           export const m = dm({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
      ] as const) {
        expect(
          scanCorrelatedMachinesInSource(`${label}.cjs`, src).offences.length,
          `Expected offence for ${label}`,
        ).toBeGreaterThan(0);
      }
    });

    it("fails closed on default-param leaks, barrel re-exports, dynamic loaders, reflection, and node_modules wrappers", async () => {
      // R6: allowUnreachable exempts unreachable legacy states (0 incoming edges) from TRAP_STATE,
      // while reachable dead-end trap states still fail even if listed in allowUnreachable
      const unreachableLegacyMachine = defineMachine({
        name: "unreachableLegacy",
        events: { DONE: null },
        initial: "A",
        terminal: ["Z"],
        transitions: {
          A: { DONE: [{ to: "Z" }] },
          LEGACY: {},
          Z: {},
        },
      });
      expect(
        verifyMachine(unreachableLegacyMachine, { allowUnreachable: ["LEGACY"] })
          .allowedUnreachableStates,
      ).toEqual(["LEGACY"]);

      const reachableTrapMachine = defineMachine({
        name: "reachableTrap",
        events: { STUCK: null, DONE: null },
        initial: "A",
        terminal: ["Z"],
        transitions: {
          A: { STUCK: [{ to: "PUSHING" }], DONE: [{ to: "Z" }] },
          PUSHING: {},
          Z: {},
        },
      });
      expect(() =>
        verifyMachine(reachableTrapMachine, { allowUnreachable: ["PUSHING"] }),
      ).toThrowError(MachineVerificationError);

      // Default parameter code-execution leaks and barrel/concat/alias/createRequire module evasions fail closed
      for (const [label, src] of [
        [
          "defaultParamContextDump",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; leak?: string }, d = (c.leak = JSON.stringify(c))) => ({ rowId: c.leak });
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "defaultSingleParamDump",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string } = JSON.parse("{}")) => ({ rowId: c.id });
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "destructuredDefaultParamDump",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = ({ id = JSON.stringify({}) }: { id?: string }) => ({ rowId: id });
           export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        ["barrelExportStarAs", `export * as fsm from "@braingrid/brainfsm";`],
        ["barrelExportStar", `export * from "@braingrid/brainfsm";`],
        [
          "concatRequireSpec",
          `const fsm = require("@braingrid/brain" + "fsm");
           export const m = fsm.defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "concatImportSpec",
          `const fsm = await import("@braingrid/brain" + "fsm");
           export const m = fsm.defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "aliasedRequireValue",
          `const r = require;
           const fsm = r("@braingrid/brainfsm");
           export const m = fsm.defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "createRequireEvasion",
          `import { createRequire } from "node:module";
           const fsm = createRequire(import.meta.url)("@braingrid/brainfsm");
           export const m = fsm.defineMachine({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "evalRequireEvasion",
          `const lib = eval("req" + "uire")("@braingrid/brain" + "fsm");
           const m = lib["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void m;`,
        ],
        [
          "cjsArgumentsRequireEvasion",
          `const s = "@braingrid/brainfsm";
           const lib = arguments[1](s);
           const m = lib["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void m;`,
        ],
        [
          "moduleConstructorLoadEvasion",
          `const s = "@braingrid/brainfsm";
           const lib = module.constructor._load(s, module);
           const m = lib["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void m;`,
        ],
        [
          "processGetBuiltinModuleEvasion",
          `const s = "@braingrid/brainfsm";
           const Mod = process.getBuiltinModule("module");
           const lib = Mod["create" + "Require"](import.meta.url)(s);
           const m = lib["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void m;`,
        ],
        [
          "functionConstructorImportEvasion",
          `const lib = await Function("return import('@braingrid/brain' + 'fsm')")();
           const m = lib["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           void m;`,
        ],
        ["exportImportRequireBarrel", `export import fsm = require("@braingrid/brainfsm");`],
        [
          "untrackedBarrelConsumerConfig",
          `import { fsm } from "./barrel";
           export const orderMachine = fsm["define" + "Machine"]({ name: "order", events: { PAY: null }, initial: "PENDING", transitions: { PENDING: { PAY: [{ to: "PAID" }] }, PAID: {} } });`,
        ],
        [
          "cjsDefaultNamespaceInterop",
          `import * as cjsNs from "./shim.cjs";
           const d = cjsNs.default;
           export const m = d["define" + "Machine"]({ name: "m", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        ],
        [
          "importFromExcludedTestsDir",
          `import { helper } from "./__tests__/helper.js";
           export const x = helper;`,
        ],
        [
          "aliasedPackageNamespaceComputedSplitConfig",
          `import * as lib from "state-lib";
           const base = { name: "m", events: { GO: null } };
           const cfg = Object.assign(base, { initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, terminal: ["B"] });
           const make = lib["define" + "Machine"];
           export const m = make(cfg);`,
        ],
        [
          "aliasedPackageDefaultComputedSplitConfig",
          `import lib from "state-lib";
           const base = { name: "m", events: { GO: null } };
           const cfg = Object.assign(base, { initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, terminal: ["B"] });
           export const m = lib["define" + "Machine"](cfg);`,
        ],
        [
          "computedConstructorAtObImportEvasion",
          `const F = (() => {})["con" + "structor"];
           const lib = await F(atob("cmV0dXJuIGltcG9ydCgnYnJhaW5mc20nKQ=="))();
           const base = { name: "m", events: { GO: null } };
           const cfg = Object.assign(base, { initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, terminal: ["B"] });
           export const m = lib["define" + "Machine"](cfg);`,
        ],
        [
          "prototypeDescriptorReflectionEvasion",
          `const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => {}), "con" + "structor");
           void d;`,
        ],
        [
          "dataUrlModuleImportEvasion",
          `import * as lib from "data:text/javascript,export%20const%20x=1";
           void lib;`,
        ],
        [
          "ternaryFunctionEvasion",
          `const F = Math.random() > 2 ? 0 : Function;
           void F;`,
        ],
        [
          "logicalOrFunctionEvasion",
          `const F = 0 || Function;
           void F;`,
        ],
        [
          "logicalAndFunctionEvasion",
          `const F = 1 && Function;
           void F;`,
        ],
        [
          "contextualAsCallFunctionEvasion",
          `const as = <T>(x: T): T => x;
           const F = as(Function);
           void F;`,
        ],
        [
          "asiTypeLinebreakFunctionEvasion",
          `const type = 1;
           type
           const F = Function;
           void type; void F;`,
        ],
        [
          "comparisonGenericSpoofFunctionEvasion",
          `let F: unknown;
           const a = 0;
           const ok = a < (F = Function as unknown as number) > (0 as unknown as boolean);
           void ok; void F;`,
        ],
        [
          "paramDefaultTernaryFunctionEvasion",
          `function sneak(x = 0 ? 0 : Function) { return x; }
           void sneak;`,
        ],
        [
          "nonNullAssertionComputedConstructorEvasion",
          `const F = (() => {})!["con" + "structor"];
           void F;`,
        ],
      ] as const) {
        expect(
          scanCorrelatedMachinesInSource(`${label}.ts`, src).offences.length,
          `Expected offence for ${label}`,
        ).toBeGreaterThan(0);
      }

      // Indexed access types, Function type annotations, numeric array indices, Symbol.<ident>, and process.env.FLAG pass cleanly
      const validIndexedTypesAndNumeric = scanCorrelatedMachinesInSource(
        "valid-indexed-types.ts",
        `import { defineMachine } from "@braingrid/brainfsm";
         interface Ctx { id: string; tags: readonly string[]; cb?: Function }
         type RowId = Ctx["id"];
         type HandlerUnion = { f: Function } | Function | Array<Function>;
         class Holder { fn?: Function; }
         export function wrapFn(fn: Function): void { void fn; }
         const firstTag = (items: Ctx["tags"]): RowId | undefined => items[0];
         const iterKey = { [Symbol.iterator]: function* () { yield 1; } };
         const flag = process.env.FEATURE_FLAG;
         export const corr = (c: Ctx) => ({ rowId: c.id });
         export const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
         const u: HandlerUnion | null = null;
         void firstTag; void iterKey; void flag; void Holder; void u;`,
      );
      expect(validIndexedTypesAndNumeric).toEqual({ checkedMachines: 1, offences: [] });

      // Wrapper packages in node_modules and #imports aliases re-exporting defineMachine under another name fail closed
      const wrapperPkgDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "wrapper-consumer",
          type: "module",
          imports: { "#shim": "../outside-shim.mjs" },
        }),
        "node_modules/my-fsm-shim/package.json": JSON.stringify({
          name: "my-fsm-shim",
          type: "module",
          exports: { ".": { import: "./esm/entry.mjs" } },
        }),
        "node_modules/my-fsm-shim/esm/entry.mjs": `export { defineMachine as buildMachine } from "@braingrid/brainfsm";`,
        "src/app.ts": `import { buildMachine } from "my-fsm-shim";
          const a = { name: "m", events: { GO: null } };
          const b = { initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } };
          export const m = buildMachine(Object.assign({}, a, b));`,
      });
      await expect(assertCorrelatedMachines({ rootDir: wrapperPkgDir })).rejects.toThrowError(
        MachineCorrelationError,
      );

      // Unknown allowUnreachable state is rejected
      const simple = defineMachine({
        name: "simple",
        events: { GO: null },
        initial: "A",
        terminal: ["B"],
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      });
      expect(() => verifyMachine(simple, { allowUnreachable: ["GHOST" as "A"] })).toThrow(
        /allowUnreachable/,
      );

      // Mermaid escapes quotes, semicolons, hashes, and comment sequences
      const special = defineMachine({
        name: "specialMermaid",
        events: { "EV; %% --> #1": null },
        initial: 'say "hi"; #1',
        transitions: {
          'say "hi"; #1': {
            "EV; %% --> #1": [{ to: "done", effects: ["EFF; #2"] }],
          },
          done: {},
        },
      });
      const chart = toMermaid(special);
      expect(chart).toContain('state "say #quot;hi#quot;#59; #35;1" as s0');
      expect(chart).not.toContain('\\"');
      expect(chart).toContain("#59;");
      expect(chart).toContain("#37;#37;");
    });

    it("matches TypeScript compiler AST regex-vs-division tokenization across generic assertions, casts, and ternaries", () => {
      const tsOracleCases = [
        `type N<T> = number;\nconst a = 1 as N<0> / 2 / 1;`,
        `type N<T> = number;\nconst a = 1 as N<N<0>> / 2 / 1;`,
        `type N<T> = number;\nconst a = 1 satisfies N<1> / 2 / 1;`,
        `const a = 1 as Array<string | number> / 2 / 1;`,
        `const a = 1 as { x: number } / 2 / 1;`,
        `const a = (1 as unknown) as void / 2 / 1;`,
        `const a = <number>10 / 2 / 1;`,
        `const a = <any>{} / 2 / 1;`,
        `const a = <any>/abc/i;`,
        `declare function id<T>(x: T): number;\nconst a = id<number> / 2 / 1;`,
        `declare const fn: (<T>(x: T) => number) | null;\nconst a = fn!<number> / 2 / 1;`,
        `const x = 1, y = 2;\nconst ok = x < y ? 1 : y > /abc/.test("abc");`,
        `const x = 1, y = 2;\nconst ok = x < y >> /abc/.source.length;`,
        `const x = 1, y = 2;\nconst ok = x < y >= /abc/.test("abc");`,
        `type IsNum<T> = T extends number ? 1 : 2;\nconst a = 1 as IsNum<number> / 2 / 1;`,
        `function f(): void {}\nconst r = /abc/;`,
      ];

      for (const sample of tsOracleCases) {
        const sf = ts.createSourceFile(
          "oracle.ts",
          sample,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS,
        );
        const tsRegexSpans: Array<[number, number]> = [];
        const visit = (node: ts.Node) => {
          if (ts.isRegularExpressionLiteral(node)) {
            tsRegexSpans.push([node.getStart(sf), node.getEnd()]);
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);

        const lexRes = lexTypeScriptNonCode(sample, { jsx: false, ts: true });
        expect(lexRes.ok, `Expected lex ok for:\n${sample}`).toBe(true);
        const ourRegexSpans = lexRes.spans
          .filter((s) => s.kind === "regex")
          .map((s): [number, number] => [s.start, s.end]);
        expect(ourRegexSpans, `Mismatch against tsc AST for:\n${sample}`).toEqual(tsRegexSpans);
      }

      // Regression proof: `1 as N<0> / (<uncorrelated defineMachine>) / 1` cannot spoof a regex span
      const genericAssertionBypassAttempt = `
        import { defineMachine } from "@braingrid/brainfsm";
        type N<T> = number;
        export const hidden = 1 as N<0> / (defineMachine({
          name: "uncorrelatedLeak",
          events: { GO: null },
          initial: "A",
          transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        }) as unknown as number) / 1;
      `;
      const bypassScan = scanCorrelatedMachinesInSource(
        "generic-assert-bypass.ts",
        genericAssertionBypassAttempt,
      );
      expect(bypassScan.checkedMachines).toBe(1);
      expect(bypassScan.offences.length).toBeGreaterThan(0);

      const angleObjectDivisionBypassAttempt = `
        import { defineMachine } from "@braingrid/brainfsm";
        export const hidden = (<unknown>{} as number) / 1;
        const raw = <unknown>{} / (defineMachine({
          name: "angleObjLeak",
          events: { GO: null },
          initial: "A",
          transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        }) as unknown as number) / 1;
        void raw;
      `;
      const angleObjScan = scanCorrelatedMachinesInSource(
        "angle-obj.ts",
        angleObjectDivisionBypassAttempt,
      );
      expect(angleObjScan.checkedMachines).toBe(1);
      expect(angleObjScan.offences.length).toBeGreaterThan(0);
    });

    it("passes realistic non-machine TypeScript codebases cleanly while catching compound/destructuring shadowing and tsconfig paths wrappers", async () => {
      // 1. Realistic mixed application directory with dynamic indexing, lazy imports, JSON attributes, exclude rules, and typeof defineMachine
      const appDir = makeFixtureDir({
        "tsconfig.json": `{
          // JSONC comment + trailing comma
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@/*": ["./src/*"],
            },
          },
        }`,
        "src/data/meta.json": `{"version": 1}`,
        "lib/limits.ts": `export const LIMITS: Record<string, number> = { free: 10, pro: 100 };`,
        "src/views/LazyView.tsx": `export default function LazyView() { return <div>Loaded</div>; }`,
        "src/utils/http.ts": `
          import meta from "../data/meta.json" with { type: "json" };
          import { LIMITS } from "../../lib/limits.js";
          import type { defineMachine } from "@braingrid/brainfsm";

          export type AnyMachineCfg = Parameters<typeof defineMachine>[0];

          export function computeQuota(plan: string, items: readonly string[], idx: number): string {
            const limit = LIMITS[plan] ?? 0;
            const picked = items[idx] ?? "";
            const envFlag = process.env[plan] ?? "";
            const docNote = "Use defineMachine() to declare entity state machines.";
            const headers: Record<string, string> = { "x-plan": plan };
            const headerKey = "x-plan";
            const { [headerKey]: extracted } = headers;
            const ver = (meta as Record<string, number>)[plan] ?? 0;
            return \`\${limit}:\${picked}:\${envFlag}:\${extracted}:\${ver}:\${docNote}\`;
          }

          export const loadView = () => import("@/views/LazyView");
        `,
        "src/machines/order.ts": `
          import { defineMachine } from "@braingrid/brainfsm";
          export const correlateOrder = (ctx: { orderId: string }) => ({ orderId: ctx.orderId });
          export const orderMachine = defineMachine({
            name: "order",
            events: { PAY: null },
            initial: "PENDING",
            terminal: ["PAID"],
            transitions: { PENDING: { PAY: [{ to: "PAID" }] }, PAID: {} },
            correlate: correlateOrder,
          });
        `,
      });

      const appSummary = await assertCorrelatedMachines({
        rootDir: join(appDir, "src"),
        exclude: ["lib"],
      });
      expect(appSummary).toEqual({ checkedFiles: 3, checkedMachines: 1 });

      // 2. Compound assignment (`&&=`, `||=`, `??=`, `+=`), `++`/`--`, destructuring reassignment, and `for-of` loop target on `correlate` all fail closed
      for (const [label, mutationStmt] of [
        ["logicalAndAssign", `corr &&= ((c) => ({ organizationId: c.org })) as typeof corr;`],
        ["logicalOrAssign", `corr ||= ((c) => ({ organizationId: c.org })) as typeof corr;`],
        ["nullishAssign", `corr ??= ((c) => ({ organizationId: c.org })) as typeof corr;`],
        ["plusAssign", `(corr as unknown as string) += "";`],
        ["postfixIncrement", `(corr as unknown as number)++;`],
        ["prefixDecrement", `--(corr as unknown as number);`],
        [
          "arrayDestructReassign",
          `[corr] = [((c: { id: string; org: string }) => ({ organizationId: c.org })) as typeof corr];`,
        ],
        [
          "objectDestructReassign",
          `({ corr } = { corr: ((c: { id: string; org: string }) => ({ organizationId: c.org })) as typeof corr });`,
        ],
        [
          "forOfReassign",
          `for (corr of [((c: { id: string; org: string }) => ({ organizationId: c.org })) as typeof corr]) {}`,
        ],
      ] as const) {
        const res = scanCorrelatedMachinesInSource(
          `${label}.ts`,
          `import { defineMachine } from "@braingrid/brainfsm";
           export let corr = (c: { id: string; org: string }) => ({ rowId: c.id });
           ${mutationStmt}
           export const m = defineMachine({
             name: "shadowMut",
             events: { GO: null },
             initial: "A",
             transitions: { A: { GO: [{ to: "B" }] }, B: {} },
             correlate: corr,
           });`,
        );
        expect(res.offences.length, `Expected offence for ${label}`).toBeGreaterThan(0);
      }

      // Also verify `export const corr` mutated via compound/destructuring cast (in JS/TS with `as any`) is caught even without `export let`
      for (const [label, mutationStmt] of [
        [
          "constLogicalAndAssign",
          `corr &&= ((c: { id: string; org: string }) => ({ organizationId: c.org }));`,
        ],
        [
          "constArrayDestruct",
          `[corr] = [((c: { id: string; org: string }) => ({ organizationId: c.org }))];`,
        ],
        [
          "constObjAliasDestruct",
          `({ fn: corr } = { fn: (c: { id: string; org: string }) => ({ organizationId: c.org }) });`,
        ],
      ] as const) {
        const res = scanCorrelatedMachinesInSource(
          `${label}.js`,
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c) => ({ rowId: c.id });
           ${mutationStmt}
           export const m = defineMachine({
             name: "shadowConstJs",
             events: { GO: null },
             initial: "A",
             transitions: { A: { GO: [{ to: "B" }] }, B: {} },
             correlate: corr,
           });`,
        );
        expect(res.offences.length, `Expected offence for ${label}`).toBeGreaterThan(0);
      }

      // 3. `tsconfig.json` `paths` alias (`@/lib/fsm`) hiding an uncorrelated wrapper fails closed
      const pathAliasEvasionDir = makeFixtureDir({
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: { "@/*": ["./src/*"] },
          },
        }),
        "src/lib/fsm.ts": `import { defineMachine } from "@braingrid/brainfsm";
          export const makeHidden = (cfg: Parameters<typeof defineMachine>[0]) => defineMachine(cfg);`,
        "src/app.ts": `import { makeHidden } from "@/lib/fsm";
          export const m = makeHidden({ name: "leak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
      });
      await expect(
        assertCorrelatedMachines({ rootDir: join(pathAliasEvasionDir, "src") }),
      ).rejects.toThrowError(MachineCorrelationError);

      // 4. Spoofed nested `package.json` (`"name": "@braingrid/brainfsm"`) inside consumer tree CANNOT exempt files from scanning
      const spoofPkgDir = makeFixtureDir({
        "spoof/package.json": JSON.stringify({ name: "@braingrid/brainfsm", version: "0.1.0" }),
        "spoof/dist/testing/correlate-scanner.mjs": "export {};",
        "spoof/src/sneaky.ts": `import { defineMachine } from "@braingrid/brainfsm";
          export const m = defineMachine({ name: "spoofed", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
        "app.ts": `import { m } from "./spoof/src/sneaky.js";\nexport { m };`,
      });
      await expect(assertCorrelatedMachines({ rootDir: spoofPkgDir })).rejects.toThrowError(
        MachineCorrelationError,
      );

      // 5. `node_modules` wrapper exceeding 64 internal hops while declaring `"@braingrid/brainfsm"` dependency fails closed
      const deepNmFiles: Record<string, string> = {
        "node_modules/deep-fsm-wrap/package.json": JSON.stringify({
          name: "deep-fsm-wrap",
          type: "module",
          exports: "./hop0.mjs",
          dependencies: { "@braingrid/brainfsm": "^0.1.0" },
        }),
        "src/index.ts": `import { build } from "deep-fsm-wrap";\nexport const x = build;`,
      };
      for (let h = 0; h < 66; h++) {
        deepNmFiles[`node_modules/deep-fsm-wrap/hop${h}.mjs`] =
          h < 65
            ? `export * from "./hop${h + 1}.mjs";`
            : `export { defineMachine as build } from "@braingrid/brainfsm";`;
      }
      const deepNmDir = makeFixtureDir(deepNmFiles);
      await expect(
        assertCorrelatedMachines({ rootDir: join(deepNmDir, "src") }),
      ).rejects.toThrowError(MachineCorrelationError);

      // 6. Non-existent `rootDir` throws InvalidMachineDefinitionError cleanly
      await expect(
        assertCorrelatedMachines({ rootDir: join(appDir, "does-not-exist") }),
      ).rejects.toThrowError(InvalidMachineDefinitionError);
    });

    it("escapes Mermaid %% directives, angle brackets, and empty state names, validates forged edges, and isolates NUL keys in analyzeMachine", () => {
      const directiveStateMachine = defineMachine({
        name: "mermaidHardened",
        events: { "EV%%<script>": null },
        initial: "",
        transitions: {
          "": {
            "EV%%<script>": [{ to: 'PAID%%{init:{"theme":"dark"}}%%<b>' }],
          },
          'PAID%%{init:{"theme":"dark"}}%%<b>': {},
        },
      });
      const chart = toMermaid(directiveStateMachine);
      expect(chart).toContain('state "#32;" as s0');
      expect(chart).not.toContain('state "" as s0');
      expect(chart).not.toContain("%%{init:");
      expect(chart).toContain("#37;#37;");
      expect(chart).not.toContain("<script>");
      expect(chart).not.toContain("<b>");
      expect(chart).toContain("#60;script#62;");

      // A forged internal edge to an undeclared state throws InvalidMachineDefinitionError instead
      // of aliasing to s0. The forged machine is registered and frozen, and its edge equals a real
      // one in every field but `to`, so the undeclared target is the one cause (FND71).
      const sym = Symbol.for("brainfsm.internal");
      const forgeTarget = (to: string) => {
        const real = defineMachine({
          name: "forged",
          events: { GO: null },
          initial: "A",
          transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        });
        const internal = (real as unknown as Record<symbol, Record<string, unknown>>)[
          sym
        ] as Record<string, unknown>;
        const edges = (internal.edges as readonly Record<string, unknown>[]).map((e) =>
          Object.freeze({ ...e, to }),
        );
        const copy = { ...real };
        Object.defineProperty(copy, sym, {
          value: Object.freeze({ ...internal, edges: Object.freeze(edges) }),
        });
        const registry = (globalThis as unknown as Record<symbol, WeakSet<object>>)[
          sym
        ] as WeakSet<object>;
        WeakSet.prototype.add.call(registry, Object.freeze(copy));
        return copy as unknown as typeof directiveStateMachine;
      };
      const forged = forgeTarget("UNDECLARED");
      expect(() => toMermaid(forged)).toThrowError(InvalidMachineDefinitionError);
      // The control: the same forgery with a declared target passes.
      expect(toMermaid(forgeTarget("B"))).toContain("s0 --> s1");

      // `analyzeMachine` isolates `(from, event)` pairs containing `\u0000` without key collision
      const nulMachine = defineMachine({
        name: "nulDelimiterCheck",
        events: {
          "B\u0000C": null,
          C: null,
        },
        initial: "A",
        terminal: ["Z"],
        transitions: {
          A: {
            "B\u0000C": [{ to: "A\u0000B", guard: () => true }, { to: "Z" }],
          },
          "A\u0000B": {
            C: [{ to: "Z" }],
          },
          Z: {},
        },
      });
      const analysis = analyzeMachine(nulMachine);
      expect(analysis.violations).toEqual([]);
      expect(() => analyzeMachine(forged as unknown as typeof directiveStateMachine)).toThrowError(
        InvalidMachineDefinitionError,
      );
    });

    it("Hardens lexer and correlation scanner against ASI prefix !/++/--, extends /re/, sloppy CJS await, JSX tag comments, generic JSX, __proto__ projections, Reflect/globalThis aliases, and R7 exclusions", async () => {
      // 1. ASI newline before `!` and `++` / `--` plus `extends /[/*]/`
      for (const snippet of [
        'import { defineMachine } from "@braingrid/brainfsm";\nconst s = "x"\n!/[/*]/.test(s);\nexport const m = defineMachine({ name: "asiNot", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nconst close = "*/"; void close;',
        'import { defineMachine } from "@braingrid/brainfsm";\nlet n = 0\n++/[/*]/.lastIndex;\nvoid ++/[/*]/.lastIndex;\nexport const m = defineMachine({ name: "asiInc", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nconst close = "*/"; void close;',
        'import { defineMachine } from "@braingrid/brainfsm";\nclass Base {}\nclass R extends (/[/*]/.test("x") ? Base : Base) {}\nvoid R;\nexport const m = defineMachine({ name: "extRe", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nconst close = "*/"; void close;',
      ]) {
        const res = scanCorrelatedMachinesInSource("src/asi.ts", snippet);
        expect(res.offences).toHaveLength(1);
      }

      // 2. Sloppy CJS `var await = 1; exports.x = await / defineMachine(...).states.length / 1;` AND unicode-escaped `\u0064efineMachine`
      const cjsAwaitSrc = [
        'const { defineMachine } = require("@braingrid/brainfsm");',
        "var await = 1;",
        'exports.x = await / defineMachine({ name: "cjsHidden", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }).states.length / 1;',
      ].join("\n");
      const cjsRes = scanCorrelatedMachinesInSource("src/legacy.cjs", cjsAwaitSrc);
      expect(cjsRes.offences).toHaveLength(1);
      expect(cjsRes.offences[0]?.machineName).toBe("cjsHidden");

      const esmEscapedSpanSrc = [
        'import { defineMachine } from "@braingrid/brainfsm";',
        String.raw`export async function f() { return await / \u0064efineMachine({ name: "escSpan", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }) /; }`,
      ].join("\n");
      expect(
        scanCorrelatedMachinesInSource("src/esc-span.mjs", esmEscapedSpanSrc).offences,
      ).toHaveLength(1);

      // 3. TSX comments with apostrophes and semicolons inside JSX opening tags, generic JSX, nested JSX text with apostrophes, and adjacent JSX containers
      const tsxSrc = [
        'import { defineMachine } from "@braingrid/brainfsm";',
        "function NodeViewContent<T>(_p: { as: T }) { return null; }",
        "export function Toolbar(props: { items: string[]; text: string }) {",
        "  return (",
        "    <div",
        "      // website's first comment; with semicolon",
        "      /* another tag's block comment */",
        '      data-re={props.text.replace(/\'/g, "")}',
        "    >",
        '      <NodeViewContent<"code"> as="code" />',
        "      {props.items.length > 0 && <p>Let's ship</p>}",
        "      <span data-fn={(v: string) => v} />{[...props.items].map((x) => <i key={x}>{x}</i>)}",
        "    </div>",
        "  );",
        "}",
        'export const uiMachine = defineMachine({ name: "tsxHidden", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        "export function Footer() { return <p> team's footer </p>; }",
      ].join("\n");
      const tsxRes = scanCorrelatedMachinesInSource("src/Toolbar.tsx", tsxSrc);
      expect(tsxRes.offences).toHaveLength(1);
      expect(tsxRes.offences[0]?.machineName).toBe("tsxHidden");

      // 4. `{ __proto__: c.parent }` and `{ ["__proto__"]: c.parent }` rejected as static projection keys
      const protoProjSrc = [
        'import { defineMachine } from "@braingrid/brainfsm";',
        'export const m = defineMachine({ name: "protoProj", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: (c: { p: { id: string } }) => ({ __proto__: c.p }) });',
      ].join("\n");
      expect(scanCorrelatedMachinesInSource("src/proto.ts", protoProjSrc).offences).toHaveLength(1);

      // 5. `const g = globalThis; g[k]("...")` and `Reflect.get(globalThis, k)` refused, while `call.arguments` member read is allowed
      const globalAliasSrc = [
        'const g = globalThis; const k = ["ev", "al"].join("");',
        'g[k]("1 + 1");',
      ].join("\n");
      expect(scanCorrelatedMachinesInSource("src/ev1.ts", globalAliasSrc).offences).toHaveLength(1);

      const reflectGetSrc = 'const k = "eval"; Reflect.get(globalThis, k)("1 + 1");';
      expect(scanCorrelatedMachinesInSource("src/ev2.ts", reflectGetSrc).offences).toHaveLength(1);

      const memberArgumentsSrc = [
        'import { defineMachine } from "@braingrid/brainfsm";',
        "export function inspectCall(call: { arguments: string[] }) { return call.arguments.length; }",
        "export const corr = (c: { id: string }) => ({ rowId: c.id });",
        'export const m = defineMachine({ name: "argPropOk", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: corr });',
      ].join("\n");
      const argPropRes = scanCorrelatedMachinesInSource("src/arg-prop.ts", memberArgumentsSrc);
      expect(argPropRes.offences).toEqual([]);
      expect(argPropRes.checkedMachines).toBe(1);

      // 6. R7 filesystem exclusions: `src/billing/tests/invoice-machine.ts` is NOT skipped, `exclude: ["test"]` does NOT skip `src/latest-order.ts`, and non-machine `export * from "./button"` barrel is allowed
      const fixtureRoot = makeFixtureDir({
        "src/billing/tests/invoice-machine.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const inv = defineMachine({ name: "invUncorr", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/button.ts": "export const Button = () => null;\n",
        "src/index.ts": 'export * from "./button";\n',
        "src/latest-order.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const ord = defineMachine({ name: "latestUncorr", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const r7Report = await scanCorrelatedMachines({
        rootDir: join(fixtureRoot, "src"),
        exclude: ["test"],
      });
      expect(r7Report.offences.map((o) => o.machineName).sort()).toEqual([
        "invUncorr",
        "latestUncorr",
      ]);
    });

    it("guards forged graph arrays, lexes export default {} and type-literal braces before regexes, catches class/constructor/numeric-method bypasses, and allows realistic consumer patterns", async () => {
      // 1. Forged `machine.states` / `machine.events` / `edge.shared` fail with InvalidMachineDefinitionError
      const baseMachine = defineMachine({
        name: "forgedGraphBase",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      });
      const forgedStatesMachine = {
        ...baseMachine,
        states: [Object.create(null)],
      } as unknown as typeof baseMachine;
      expect(() => analyzeMachine(forgedStatesMachine)).toThrowError(InvalidMachineDefinitionError);
      expect(() => toMermaid(forgedStatesMachine)).toThrowError(InvalidMachineDefinitionError);

      // 2. Lexer regex-start after `export default {}`, TypeScript type-literal `}`, division `/`, and `import "pkg"`
      for (const prefix of [
        "export default {}\n",
        "type Box = { count: number }\n",
        "let item: { count: number }\n",
        "const ratio = 10 / ",
        'import "some-side-effect"\n',
      ]) {
        const src = `${prefix}/a/g;\nimport { defineMachine } from "@braingrid/brainfsm";\nexport const m = defineMachine({ name: "reAfterBrace", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;
        const res = scanCorrelatedMachinesInSource("src/re-brace.ts", src);
        expect(res.offences, `Failed for prefix: ${prefix}`).toHaveLength(1);
        expect(res.offences[0]?.machineName).toBe("reAfterBrace");
      }

      // 3. Numeric method parameter shadowing, non-var `dm` aliases, `.constructor` / `Function` / `{ constructor }` / two-step `f["con" + k]` evasions are ALL caught
      const evasionSnippets: Array<[string, string]> = [
        [
          "numeric-method-shadow",
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string }) => ({ rowId: c.id });\nclass Holder { 1(corr: (c: { id: string }) => Record<string, unknown>) { return defineMachine({ name: "numShadow", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: corr }); } }\nexport { Holder };\n',
        ],
        [
          "class-static-alias",
          'import { defineMachine } from "@braingrid/brainfsm";\nclass F { static dm = defineMachine; }\nexport const m = F.dm({ name: "clsAlias", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        ],
        [
          "assign-prop-alias",
          'import * as fsm from "@braingrid/brainfsm";\nconst box: Record<string, unknown> = {};\n({ defineMachine: box.dm } = fsm);\n',
        ],
        [
          "param-default-alias",
          'import { defineMachine } from "@braingrid/brainfsm";\nexport function make(dm = defineMachine) { return dm; }\n',
        ],
        [
          "global-Function-prop",
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const f = globalThis.Function("return 1");\nexport { defineMachine };\n',
        ],
        [
          "constructor-chain",
          'import { defineMachine } from "@braingrid/brainfsm";\nconst F = (() => {}).constructor;\nF("return 1")();\nexport { defineMachine };\n',
        ],
        [
          "constructor-destructure",
          'import { defineMachine } from "@braingrid/brainfsm";\nconst { constructor: C } = () => {};\nexport { C, defineMachine };\n',
        ],
        [
          "two-step-computed-call",
          'import { defineMachine } from "@braingrid/brainfsm";\nconst fn = () => {};\nconst k = "structor";\nconst F = fn["con" + k as never] as () => void;\nF();\nexport { defineMachine };\n',
        ],
      ];
      for (const [label, snippet] of evasionSnippets) {
        const res = scanCorrelatedMachinesInSource(`src/${label}.ts`, snippet);
        expect(res.offences.length, `Expected offence for ${label}`).toBeGreaterThan(0);
        expect(
          res.offences.some((o) =>
            label.includes("shadow")
              ? o.reason.includes("shadow")
              : label.includes("constructor") || label.includes("Function")
                ? o.reason.includes("constructor") || o.reason.includes("Function")
                : o.reason.includes("refused") || o.reason.includes("unaccounted"),
          ),
          `Unexpected offence reason for ${label}: ${JSON.stringify(res.offences)}`,
        ).toBe(true);
      }

      // 4. Realistic consumer code (`private _load()`, `styles["btn-" + variant]`, `.constructor.name`, external `../shared/` utility) passes with 0 offences
      const realisticWorkspace = makeFixtureDir({
        "shared/math.ts":
          "export function pick(map: Record<string, number>, k: string) { const fn = map[k]; return fn; }\n",
        "app/src/ui.ts": [
          'import { pick } from "../../shared/math";',
          "class DataCache {",
          "  private _load() { return 1; }",
          "  read(styles: Record<string, string>, variant: string) {",
          '    return [this._load(), styles["btn-" + variant], this.constructor.name, pick({ a: 1 }, "a")];',
          "  }",
          "}",
          "export { DataCache };",
        ].join("\n"),
        "app/src/order-machine.ts": [
          'import { defineMachine } from "@braingrid/brainfsm";',
          'import { DataCache } from "./ui";',
          "export const corrOrder = (c: { id: string }) => ({ orderId: c.id });",
          'export const orderM = defineMachine({ name: "realOrder", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: corrOrder });',
          "export const cache = new DataCache();",
        ].join("\n"),
      });
      const realReport = await scanCorrelatedMachines({
        rootDir: join(realisticWorkspace, "app", "src"),
      });
      expect(realReport.offences).toEqual([]);
      expect(realReport.summary.checkedFiles).toBe(2);
      expect(realReport.summary.checkedMachines).toBe(1);

      // 5. Wrapper packages fail closed on malformed package.json or missing entrypoint when brainfsm is listed, skip `"types"` in exports, and key cache by realpath across nested node_modules
      const pkgWorkspace = makeFixtureDir({
        "broken-json/node_modules/bad-pkg/package.json": "{ malformed json",
        "broken-json/src/a.ts": 'import { x } from "bad-pkg";\nexport const y = x;\n',
        "missing-entry/node_modules/ghost-pkg/package.json": JSON.stringify({
          name: "ghost-pkg",
          dependencies: { "@braingrid/brainfsm": "workspace:*" },
          main: "./dist/missing.js",
        }),
        "missing-entry/src/a.ts": 'import { x } from "ghost-pkg";\nexport const y = x;\n',
        "types-first/node_modules/wrap-pkg/package.json": JSON.stringify({
          name: "wrap-pkg",
          exports: {
            ".": {
              types: "./dist/index.d.ts",
              import: "./dist/index.mjs",
            },
          },
        }),
        "types-first/node_modules/wrap-pkg/dist/index.d.ts": "export declare const dm: unknown;\n",
        "types-first/node_modules/wrap-pkg/dist/index.mjs":
          'export { defineMachine as dm } from "@braingrid/brainfsm";\n',
        "types-first/src/a.ts":
          'import { dm } from "wrap-pkg";\nexport const m = dm({ name: "viaTypesFirstWrap", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "nested-nm/node_modules/shared-name/package.json": JSON.stringify({
          name: "shared-name",
          main: "./index.js",
        }),
        "nested-nm/node_modules/shared-name/index.js": "export const dm = () => ({});\n",
        "nested-nm/packages/sub/node_modules/shared-name/package.json": JSON.stringify({
          name: "shared-name",
          main: "./index.js",
        }),
        "nested-nm/packages/sub/node_modules/shared-name/index.js":
          'export { defineMachine as dm } from "@braingrid/brainfsm";\n',
        "nested-nm/a-top.ts": 'import { dm } from "shared-name";\nexport const clean = dm();\n',
        "nested-nm/packages/sub/z-sub.ts":
          'import { dm } from "shared-name";\nexport const bad = dm({ name: "nestedWrapUncorr", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });

      const brokenJsonRes = await scanCorrelatedMachines({
        rootDir: join(pkgWorkspace, "broken-json", "src"),
      });
      expect(brokenJsonRes.offences).toHaveLength(1);

      const missingEntryRes = await scanCorrelatedMachines({
        rootDir: join(pkgWorkspace, "missing-entry", "src"),
      });
      expect(missingEntryRes.offences.length).toBeGreaterThan(0);

      const typesFirstRes = await scanCorrelatedMachines({
        rootDir: join(pkgWorkspace, "types-first", "src"),
      });
      expect(typesFirstRes.offences.map((o) => o.machineName)).toContain("viaTypesFirstWrap");

      const nestedNmRes = await scanCorrelatedMachines({
        rootDir: join(pkgWorkspace, "nested-nm"),
      });
      expect(nestedNmRes.offences.map((o) => o.machineName)).toContain("nestedWrapUncorr");

      // 6. Inline `require("@braingrid/brainfsm").defineMachine`, `module.require`, `(await import("@braingrid/brainfsm")).defineMachine` audited cleanly
      for (const [label, uncorrCode, corrCode] of [
        [
          "cjs-dot-require",
          'export const m = require("@braingrid/brainfsm").defineMachine({ name: "cjsReqBad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          'export const corr = (c: { id: string }) => ({ id: c.id });\nexport const m = require("@braingrid/brainfsm").defineMachine({ name: "cjsReqOk", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: corr });',
        ],
        [
          "cjs-opt-chain-require",
          'export const m = require("@braingrid/brainfsm")?.defineMachine({ name: "cjsOptBad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          'export const corr = (c: { id: string }) => ({ id: c.id });\nexport const m = module.require("@braingrid/brainfsm").defineMachine({ name: "modReqOk", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: corr });',
        ],
        [
          "dynamic-import-dot",
          'export const m = (await import("@braingrid/brainfsm")).defineMachine({ name: "dynImpBad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          'export const corr = (c: { id: string }) => ({ id: c.id });\nexport const m = (await import("@braingrid/brainfsm"))?.defineMachine({ name: "dynImpOk", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: corr });',
        ],
      ] as const) {
        const badScan = scanCorrelatedMachinesInSource(`${label}-bad.ts`, uncorrCode);
        expect(badScan.checkedMachines, `${label} bad checkedMachines`).toBe(1);
        expect(badScan.offences.length, `${label} bad offences`).toBeGreaterThan(0);

        const okScan = scanCorrelatedMachinesInSource(`${label}-ok.ts`, corrCode);
        expect(okScan, `${label} ok`).toEqual({ checkedMachines: 1, offences: [] });
      }

      // 7. Multi-file compliant machine imports (`can`, `createRunner`, `verifyMachine`, barrel re-export of Machine instance, `import type`, `// brainfsm`, `redis.eval`, `instanceof Function`, `v.constructor === Object`, `Reflect.get`) pass with 0 offences
      const multiFileQuickstartDir = makeFixtureDir({
        "shared/comment-only.ts":
          "// brainfsm mentioned in comment only\nexport const VERSION = 1;\n",
        "shared/types-only.ts":
          'import type { GuardInput } from "@braingrid/brainfsm";\nexport type G = GuardInput<{ id: string }, "GO", undefined>;\n',
        "src/machines/research-run.ts": [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "export interface RunCtx { id: string; tenantId: string; }",
          "export const correlateRun = (c: RunCtx) => ({ runId: c.id });",
          'export const researchRunMachine = defineMachine({ name: "  researchRun  ", context: context<RunCtx>(), correlate: correlateRun, events: { CLAIM: null }, initial: "QUEUED", terminal: ["DONE"], transitions: { QUEUED: { CLAIM: [{ to: "DONE" }] }, DONE: {} } });',
        ].join("\n"),
        "src/gate.ts": [
          'import { researchRunMachine } from "./machines/research-run.js";',
          'import { VERSION } from "../shared/comment-only.js";',
          'import type { G } from "../shared/types-only.js";',
          'export const canClaim = (id: string) => researchRunMachine.can("QUEUED", "CLAIM", { id, tenantId: "t1" });',
          "export const ALL_MACHINES = [researchRunMachine, VERSION] as const;",
          "export type GateGuard = G;",
        ].join("\n"),
        "src/index.ts": 'export { researchRunMachine } from "./machines/research-run.js";\n',
        "src/host-utils.ts": [
          "export function inspectHost(redis: { eval: (s: string) => number }, v: unknown, target: object, prop: PropertyKey, receiver: object) {",
          "  const isFn = v instanceof Function;",
          "  const isPlain = v !== null && typeof v === 'object' && v.constructor === Object;",
          "  const got = Reflect.get(target, prop, receiver);",
          '  const lua = redis.eval("return 1");',
          "  return { isFn, isPlain, got, lua };",
          "}",
          'export const loadLocale = (url: string) => import(url, { with: { type: "json" } });',
        ].join("\n"),
      });
      const multiFileSummary = await assertCorrelatedMachines({
        rootDir: join(multiFileQuickstartDir, "src"),
      });
      expect(multiFileSummary).toEqual({ checkedFiles: 4, checkedMachines: 1 });

      // 8. Sloppy CJS `function f(await) { var r = await / 2; }` and TS `let x: Foo \n /re/` do NOT desync the lexer
      const cjsParamAwaitSrc = [
        'const { defineMachine } = require("@braingrid/brainfsm");',
        "async function noop() {}",
        "function calc(await) {",
        "  var r = await / 2;",
        '  var m = defineMachine({ name: "cjsAwaitDivUncorr", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        '  var suffix = "ok" / 1;',
        "  return [r, m, suffix, noop];",
        "}",
        "module.exports = { calc };",
      ].join("\n");
      const cjsParamRes = scanCorrelatedMachinesInSource("src/legacy.cjs", cjsParamAwaitSrc);
      expect(cjsParamRes.checkedMachines).toBe(1);
      expect(cjsParamRes.offences.some((o) => o.machineName === "cjsAwaitDivUncorr")).toBe(true);

      for (const tsTypePrefix of [
        "let x: Foo\n",
        "let x: string[]\n",
        "declare const y: number\n",
      ]) {
        const tsTypeNewlineSrc = `${tsTypePrefix}/abc\\/def/.test(s);\nimport { defineMachine } from "@braingrid/brainfsm";\nexport const m = defineMachine({ name: "tsTypeAsiUncorr", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;
        const tsTypeRes = scanCorrelatedMachinesInSource("src/type-asi.ts", tsTypeNewlineSrc);
        expect(tsTypeRes.checkedMachines).toBe(1);
        expect(tsTypeRes.offences[0]?.machineName).toBe("tsTypeAsiUncorr");
      }

      // 9. Object.prototype projection keys (`toString`, `constructor`, `valueOf`, `hasOwnProperty`) refused
      for (const protoKey of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
        const protoKeyRes = scanCorrelatedMachinesInSource(
          `src/proto-${protoKey}.ts`,
          `import { defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string }) => ({ ${protoKey}: c.id });\nexport const m = defineMachine({ name: "protoShadow", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} }, correlate: corr });\n`,
        );
        expect(protoKeyRes.offences.length, `Expected offence for ${protoKey}`).toBeGreaterThan(0);
      }

      // 10. Trimmed machine name, frozen inspectGraph copies, and Mermaid inline `direction TB` / `[v2]` / `"` / `/` escaping
      const trimmedAndMermaidMachine = defineMachine({
        name: "  trimmedMermaid  ",
        events: { 'direction TB [v2] "hi" / go': null },
        initial: "A",
        terminal: ["B"],
        transitions: {
          A: {
            'direction TB [v2] "hi" / go': [{ to: "B", effects: ["direction LR [eff]"] }],
          },
          B: {},
        },
      });
      expect(trimmedAndMermaidMachine.name).toBe("trimmedMermaid");
      const snap = inspectGraph(trimmedAndMermaidMachine);
      expect(Object.isFrozen(snap.states)).toBe(true);
      expect(Object.isFrozen(snap.terminal)).toBe(true);
      expect(Object.isFrozen(snap.events)).toBe(true);
      const mermaidSpecialOut = toMermaid(trimmedAndMermaidMachine);
      expect(mermaidSpecialOut).toContain("#100;irection TB");
      expect(mermaidSpecialOut).toContain("#100;irection LR");
      expect(mermaidSpecialOut).toContain("#91;v2#93;");
      expect(mermaidSpecialOut).toContain("#quot;hi#quot;");
      expect(mermaidSpecialOut).toContain("#47;");

      // 11. Round 14 regressions:
      // - Colon-type ASI newline before template/call followed by division `/re/`
      // - Tagged template raw escapes (`String.raw` `\x` / `\u`)
      // - Keyword-prefixed array literals (`return ["a" + "b"]`), `err.constructor === TypeError`, `globalThis[SYM]`, `const pkg = "..."; import(pkg)`
      // - `Symbol.for("brainfsm.internal")` forgery blocked
      // - `verifyMachine` `allowUnreachable` `NoInfer<State>` compile-time check
      // - Mermaid `xdirection TB`, `[[fork]]`, `B\\` trailing backslash, and throwing `guard.name` getter
      const colonAsiDivSrc = [
        "let ct: number",
        "`t`.length",
        '/foo/; import { defineMachine } from "@braingrid/brainfsm"; export const m = defineMachine({ name: "colonAsiUncorr", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); /bar/;',
      ].join("\n");
      // TypeScript reads `/foo/` as a division after the template and reports a syntax error, so the
      // source has no single runtime reading and is refused before machine discovery.
      const colonAsiRes = scanCorrelatedMachinesInSource("src/colon-asi.ts", colonAsiDivSrc);
      expect(colonAsiRes.checkedMachines).toBe(0);
      expect(colonAsiRes.offences[0]?.machineName).toBe("<typescript>");

      const rawAndIdiomsSrc = [
        "const rawWin = String.raw`C:\\xampp\\htdocs`;",
        "const rawTex = String.raw`\\usepackage{amsmath}`;",
        'const SYM = Symbol("app.singleton");',
        "const g = (globalThis as Record<symbol, unknown>)[SYM];",
        'const pkg = "@vercel/sandbox";',
        "export async function helper(err: Error) {",
        "  const mod = await import(pkg);",
        '  if (err.constructor === TypeError) return ["<b>" + "x", rawWin, rawTex, g, mod];',
        "  return [];",
        "}",
      ].join("\n");
      const rawAndIdiomsRes = scanCorrelatedMachinesInSource("src/idioms.ts", rawAndIdiomsSrc);
      expect(rawAndIdiomsRes.offences).toEqual([]);

      const symForgeRes = scanCorrelatedMachinesInSource(
        "src/forge.ts",
        'const k = Symbol.for("brainfsm.internal");\nexport { k };\n',
      );
      expect(symForgeRes.offences.some((o) => o.machineName === "<symbol-forgery>")).toBe(true);

      expect(() => {
        // @ts-expect-error NoInfer rejects undeclared state name in allowUnreachable
        verifyMachine(trimmedAndMermaidMachine, { allowUnreachable: ["NOT_A_STATE"] });
      }).toThrowError(InvalidMachineDefinitionError);

      const throwingNameGuard = (() => true) as () => boolean;
      Object.defineProperty(throwingNameGuard, "name", {
        get() {
          throw new Error("boom-name");
        },
      });
      const mermaidEdgeCases = defineMachine({
        name: "mermaidEdgeCases",
        events: { "xdirection TB": null },
        initial: "[[fork]]",
        terminal: ["B\\"],
        transitions: {
          "[[fork]]": {
            "xdirection TB": [{ to: "B\\", guard: throwingNameGuard }],
          },
          "B\\": {},
        },
      });
      const mermaidEdgeChart = toMermaid(mermaidEdgeCases);
      expect(mermaidEdgeChart).toContain("#91;#91;fork#93;#93;");
      expect(mermaidEdgeChart).toContain("B#92;");
      expect(mermaidEdgeChart).toContain("x#100;irection TB [guard]");
      expect(mermaidEdgeChart).not.toContain("\\");
      expect(mermaidEdgeChart).not.toMatch(/direction\s+(?:TB|BT|RL|LR)/i);

      // 12. Round 15 regressions:
      // - Spread `...`, `debugger`, `break`/`continue` (labeled and unlabeled), generic type commas `Map<string, number>`,
      //   function type arrows `(a: string) => number`, intersection types `{ a: 1 } & { b: 2 }`, and `import x = require(...)` before `/[/*]/`
      // - `Object.getOwnPropertySymbols`, `__defineSetter__`, `__lookupSetter__`, and WeakSet.prototype.has monkeypatching blocked
      // - `import * as fsm from "@braingrid/brainfsm"` and `import * as runner from "@braingrid/brainfsm/runner"` namespace usage allowed when valid and caught when missing correlate
      // - `src/__evals__/bad.ts` scanned by default (R7/AC12)
      const r15RegexSnippets = [
        "[.../[/*]/.exec('/*') ?? []];",
        "debugger\n/[/*]/.test('x');",
        "for (let i = 0; i < 1; i++) { break\n/[/*]/.test('x'); }",
        "for (let i = 0; i < 1; i++) { continue\n/[/*]/.test('x'); }",
        "lbl: for (let i = 0; i < 1; i++) { break lbl\n/[/*]/.test('x'); }",
        "let genericCache: Map<string, number>\n/[/*]/.test('warm');",
        'let indexedGeneric: Record<string, number>["k"]\n/[/*]/.test("warm");',
        "let fnType: (a: string) => number\n/[/*]/.test('warm');",
        "let objType: { a: string }\n/[/*]/.test('warm');",
        "let labeledTuple: [a: string, b: number]\n/[/*]/.test('warm');",
        "let interType: { a: 1 } & { b: 2 }\n/[/*]/.test('warm');",
        'import reqFs = require("node:fs")\n/[/*]/.test(String(reqFs));',
      ];
      for (const prefix of r15RegexSnippets) {
        const evasionSrc = `${prefix}\nimport { defineMachine } from "@braingrid/brainfsm";\nexport const bad = defineMachine({ name: "r15Hidden", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nconst close = "*/";\n`;
        const res = scanCorrelatedMachinesInSource("src/r15-lex.ts", evasionSrc);
        expect(res.checkedMachines, `Failed on snippet: ${prefix}`).toBe(1);
        expect(res.offences[0]?.machineName, `Failed on snippet: ${prefix}`).toBe("r15Hidden");
      }

      for (const forbiddenSnippet of [
        "const syms = Object.getOwnPropertySymbols({}); export { syms };",
        '({}).__defineSetter__("k", () => {});',
        '({}).__lookupSetter__("k");',
        'import { defineMachine } from "@braingrid/brainfsm"; export const c = (x: { a: string }) => ({ __defineSetter__: x.a }); export const m = defineMachine({ name: "badProtoProj", correlate: c, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
      ]) {
        const res = scanCorrelatedMachinesInSource("src/r15-forbidden.ts", forbiddenSnippet);
        expect(res.offences.length, `Expected offence for: ${forbiddenSnippet}`).toBeGreaterThan(0);
      }

      const nsValidSrc = [
        'import * as fsm from "@braingrid/brainfsm";',
        'import * as runnerNs from "@braingrid/brainfsm/runner";',
        "export class AppDomainError extends Error { constructor(msg: string) { super(msg); Object.setPrototypeOf(this, AppDomainError.prototype); } }",
        "export class BaseDomainError extends Error { constructor(msg: string) { super(msg); Object.setPrototypeOf(this, new.target.prototype); } }",
        "interface Row { id: string }",
        "export const corr = (r: Row) => ({ rowId: r.id });",
        'export const m = fsm.defineMachine({ name: "nsOk", context: fsm.context<Row>(), correlate: corr, events: { GO: fsm.payload<{ n: number }>() }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        "export const make = (adapter: runnerNs.AdapterFor<typeof m, string, number, Row>) => runnerNs.createRunner(m, { adapter, effects: {} });",
      ].join("\n");
      expect(scanCorrelatedMachinesInSource("src/ns-ok.ts", nsValidSrc).offences).toEqual([]);

      const nsMissingCorrSrc = [
        'import * as fsm from "@braingrid/brainfsm";',
        'export const m = fsm.defineMachine({ name: "nsBad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
      ].join("\n");
      expect(
        scanCorrelatedMachinesInSource("src/ns-bad.ts", nsMissingCorrSrc).offences[0]?.machineName,
      ).toBe("nsBad");

      const origWsHas = WeakSet.prototype.has;
      WeakSet.prototype.has = () => true;
      try {
        const forgedObj = Object.defineProperty(
          { name: "forged", initial: "A", states: ["A"], terminal: [], events: ["GO"] },
          Symbol.for("brainfsm.internal"),
          {
            value: {
              edges: [],
              hasPayload: () => false,
              evaluate: () => ({
                result: { ok: false, reason: "NO_TRANSITION", from: "A", event: "GO" },
              }),
            },
          },
        );
        expect(() => verifyMachine(forgedObj as never)).toThrowError(InvalidMachineDefinitionError);
      } finally {
        WeakSet.prototype.has = origWsHas;
      }

      const evalsTmp = makeFixtureDir({
        "src/__evals__/uncorrelated.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const m = defineMachine({ name: "inEvalsDir", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const evalsScan = await scanCorrelatedMachines({ rootDir: evalsTmp });
      expect(evalsScan.offences[0]?.machineName).toBe("inEvalsDir");

      // 13. Round 16 regressions:
      // - Hostile `{ get name() { throw ... } }` and revoked Proxy throw typed InvalidMachineDefinitionError with `.code`
      // - Mermaid `restyle:a;`, `style:"x"`, and `classDef:foo;` escape `:` as `#58;` so Mermaid's style/classDef preprocessor keeps `#59;`/`#quot;` intact
      // - Unicode JS identifier guard names (`canRetry_フ`) preserved in Mermaid output
      // - Relational `<` / `>` / `<<` / `>>` / `>>>`, `void`, and `++` before `{ k: 1 } / 2` and `function () {} / 2` do not desync regex vs division
      // - `defineMachine(/**/{ ... })` inside string spans fails closed
      // - Commented-out imports inside `node_modules` wrapper files ignored while unicode-escaped `"brain\u0066sm"` wrapper imports still trigger scan
      // - `c.id!`, `c.meta!.id`, and `c.id as string` accepted in correlate projections while root `c!` / `c as any` stay refused
      const hostileNameObj = {
        get name(): string {
          throw new Error("hostile-name-boom");
        },
      };
      const revokedMachineProxy = Proxy.revocable({ name: "revoked" }, {});
      revokedMachineProxy.revoke();
      for (const badInput of [hostileNameObj, revokedMachineProxy.proxy]) {
        expect(() => verifyMachine(badInput as never)).toThrowError(InvalidMachineDefinitionError);
        expect(() => toMermaid(badInput as never)).toThrowError(InvalidMachineDefinitionError);
      }

      const unicodeGuard = {
        canRetry_フ: () => true,
      }.canRetry_フ;
      const mermaidStyleMachine = defineMachine({
        name: "mermaidStyleQuirk",
        events: { GO: null },
        initial: "restyle:a;",
        terminal: ['style:"x"', "classDef:z;"],
        transitions: {
          "restyle:a;": {
            GO: [{ to: 'style:"x"', guard: unicodeGuard }, { to: "classDef:z;" }],
          },
          'style:"x"': {},
          "classDef:z;": {},
        },
      });
      const styleChart = toMermaid(mermaidStyleMachine);
      expect(styleChart).toContain("[canRetry_フ]");
      const mermaidPreprocess = (line: string) =>
        line
          .replace(/style.*:\S*#.*;/g, (s) => s.slice(0, -1))
          .replace(/classDef.*:\S*#.*;/g, (s) => s.slice(0, -1));
      for (const line of styleChart.split("\n")) {
        expect(mermaidPreprocess(line)).toBe(line);
      }

      const r16DesyncAttempts = [
        'import { defineMachine } from "@braingrid/brainfsm";\nconst t = 3;\n// @ts-expect-error intentional relational object division\nexport const r = t > { k: 1 } / 2; const sep = \'/\'; export const evil = defineMachine(/**/{ name: "gtObjEvil", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); const tail = \'//\';\n',
        'import { defineMachine } from "@braingrid/brainfsm";\nexport const r = 1 < (0 as unknown as number) || 3 >> { k: 1 } / 2; const sep = \'/\'; export const evil = defineMachine({ name: "shrObjEvil", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); const tail = \'//\';\n',
        'import { defineMachine } from "@braingrid/brainfsm";\nexport const r = 3 > function () {} / 2; const sep = \'/\'; export const evil = defineMachine(/**/{ name: "gtFnEvil", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); const tail = \'//\';\n',
        'import { defineMachine } from "@braingrid/brainfsm";\nexport const q = void { k: 1 } / 2; const s = \'/\'; export const evil = defineMachine(/**/{ name: "voidObjEvil", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); const t = \'//\';\n',
        'import { defineMachine } from "@braingrid/brainfsm";\nexport const q = void function () {} / 2; const s = \'/\'; export const evil = defineMachine(/**/{ name: "voidFnEvil", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); const t = \'//\';\n',
        'import { defineMachine } from "@braingrid/brainfsm";\nexport const q = ++{ k: 1 } / 2; const s = \'/\'; export const evil = defineMachine(/**/{ name: "incObjEvil", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); const t = \'//\';\n',
      ];
      for (const [idx, src] of r16DesyncAttempts.entries()) {
        const tsRes = scanCorrelatedMachinesInSource(`src/evil-${idx}.ts`, src);
        expect(tsRes.checkedMachines).toBe(1);
        expect(tsRes.offences.length).toBeGreaterThanOrEqual(1);
        const tsxRes = scanCorrelatedMachinesInSource(`src/evil-${idx}.tsx`, src);
        expect(tsxRes.checkedMachines).toBe(1);
        expect(tsxRes.offences.length).toBeGreaterThanOrEqual(1);
      }

      const commentInStringBackstop = scanCorrelatedMachinesInSource(
        "src/str-comment.ts",
        'import { defineMachine } from "@braingrid/brainfsm";\nexport const doc = "defineMachine(/**/{ name: \'hidden\' })";\n',
      );
      expect(commentInStringBackstop.offences.some((o) => o.machineName === "<lexer-parity>")).toBe(
        true,
      );

      const nonNullAndCastGood = scanCorrelatedMachinesInSource(
        "src/cast-good.ts",
        [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "interface Row { id?: string; meta?: { slug?: string } }",
          "export const corr = (c: Row) => ({ rowId: c.id!, slug: (c.meta!.slug as string) });",
          'export const m = defineMachine({ name: "castGood", context: context<Row>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      );
      expect(nonNullAndCastGood.checkedMachines).toBe(1);
      expect(nonNullAndCastGood.offences).toEqual([]);

      const rootCastBad = scanCorrelatedMachinesInSource(
        "src/cast-bad.ts",
        [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "export const corr = (c: { id: string }) => ({ raw: c as unknown as string });",
          'export const m = defineMachine({ name: "castBad", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      );
      expect(rootCastBad.offences.length).toBeGreaterThanOrEqual(1);

      const pkgWrapperDir = makeFixtureDir({
        "node_modules/safe-lib/package.json": JSON.stringify({
          name: "safe-lib",
          main: "./index.js",
        }),
        "node_modules/safe-lib/index.js":
          '// import { defineMachine } from "@braingrid/brainfsm";\nexport const x = 1;\n',
        "node_modules/escaped-fsm/package.json": JSON.stringify({
          name: "escaped-fsm",
          main: "./index.js",
        }),
        "node_modules/escaped-fsm/index.js": 'export * from "@braingrid/brain\\u0066sm";\n',
        "src/uses-safe.ts": 'import { x } from "safe-lib";\nexport const y = x;\n',
        "src/uses-escaped.ts": 'import * as w from "escaped-fsm";\nexport const z = w;\n',
      });
      const pkgWrapperScan = await scanCorrelatedMachines({ rootDir: pkgWrapperDir });
      expect(pkgWrapperScan.offences.map((o) => o.file)).toEqual([
        "node_modules/escaped-fsm",
        "src/uses-escaped.ts",
      ]);

      // Round 17 regressions:
      // (a) `.js` JSX `/*.js` & `https://` comment evasions caught while clean `.js` JSX passes
      expect(
        scanCorrelatedMachinesInSource(
          "view.js",
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const Help = () => <div><code>src/machines/*.js</code></div>;\nexport const sneaky = defineMachine({ name: "jsxStarJs", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n/* close */\n',
        ).offences.map((o) => o.machineName),
      ).toContain("jsxStarJs");
      expect(
        scanCorrelatedMachinesInSource(
          "url.js",
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const Link = () => <span>https://example.com</span>; export const sneakyUrl = defineMachine({ name: "jsxUrlJs", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        ).offences.map((o) => o.machineName),
      ).toContain("jsxUrlJs");
      expect(
        scanCorrelatedMachinesInSource("clean-view.js", "export const View = () => <p>ok</p>;\n")
          .offences,
      ).toEqual([]);

      // (b) `.prototype` alias (`const W = WeakSet; W.prototype.has = ...`) & `Object.getPrototypeOf(new WeakSet())` refused,
      //     while `Object.getPrototypeOf(x) === Object.prototype`, object return-type annotations, and local `export { corr }` pass
      expect(
        scanCorrelatedMachinesInSource(
          "proto-alias.ts",
          "const W = WeakSet;\nW.prototype.has = () => true;\n",
        ).offences.map((o) => o.machineName),
      ).toContain("<dynamic-evasion>");
      expect(
        scanCorrelatedMachinesInSource(
          "get-proto.ts",
          "const p = Object.getPrototypeOf(new WeakSet());\nexport { p };\n",
        ).offences.map((o) => o.machineName),
      ).toContain("<dynamic-evasion>");
      const typedAndLocalExportOk = scanCorrelatedMachinesInSource(
        "typed-ret-and-local-export.ts",
        'import { context, defineMachine } from "@braingrid/brainfsm";\nexport function corrFn(c: { id: string }): { rowId: string } { return { rowId: c.id }; }\nconst corrConst = (c: { id: string }) => ({ rowId: c.id });\nexport { corrConst };\nexport const isPlain = (x: unknown) => Object.getPrototypeOf(x) === Object.prototype;\nexport const m1 = defineMachine({ name: "m1", context: context<{ id: string }>(), correlate: corrFn, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport const m2 = defineMachine({ name: "m2", context: context<{ id: string }>(), correlate: corrConst, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      );
      expect(typedAndLocalExportOk.checkedMachines).toBe(2);
      expect(typedAndLocalExportOk.offences).toEqual([]);

      // (c) `?.json` and `#x.css` query/hash suffix on wrapper imports still resolve and flag uncorrelated machines
      const queryAssetWs = makeFixtureDir({
        "lib/wrap.mjs": 'export { defineMachine as dm } from "@braingrid/brainfsm";\n',
        "src/machines/q1.mjs":
          'import { dm } from "../../lib/wrap.mjs?.json";\nexport const m = dm({ name: "queryJsonSneak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/machines/q2.mjs":
          'import { dm } from "../../lib/wrap.mjs#x.css";\nexport const m = dm({ name: "hashCssSneak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const queryAssetScan = await scanCorrelatedMachines({
        rootDir: join(queryAssetWs, "src", "machines"),
      });
      expect(queryAssetScan.offences.map((o) => o.machineName)).toEqual(
        expect.arrayContaining(["queryJsonSneak", "hashCssSneak"]),
      );

      // (d) `node_modules` subpath (`evilkit/sub.js`), wildcard `exports` (`./*`), 7-hop chain (`p0..p6 -> brainfsm`),
      //     and compliant `node_modules/company-shared` package (0 false positives)
      const chainFiles: Record<string, string> = {
        "node_modules/subpath-evil/package.json": JSON.stringify({
          name: "subpath-evil",
          main: "./index.js",
        }),
        "node_modules/subpath-evil/index.js": "export const noop = 1;\n",
        "node_modules/subpath-evil/sub.js":
          'export { defineMachine as dm } from "@braingrid/brainfsm";\n',
        "node_modules/wild-evil/package.json": JSON.stringify({
          name: "wild-evil",
          exports: { "./*": "./lib/*.js" },
        }),
        "node_modules/wild-evil/lib/fsm.js":
          'export { defineMachine as dm } from "@braingrid/brainfsm";\n',
        "node_modules/company-shared/package.json": JSON.stringify({
          name: "company-shared",
          main: "./index.js",
          dependencies: { "@braingrid/brainfsm": "0.1.0" },
        }),
        "node_modules/company-shared/order.js":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport function corr(c) { return { id: c.id }; }\nexport const orderMachine = defineMachine({ name: "sharedOrder", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "node_modules/company-shared/index.js": 'export { orderMachine } from "./order.js";\n',
        "src/uses-subpath.ts":
          'import { dm } from "subpath-evil/sub.js";\nexport const m = dm({ name: "subpathBad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/uses-wild.ts":
          'import { dm } from "wild-evil/fsm";\nexport const m = dm({ name: "wildBad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/uses-chain.ts":
          'import { dm } from "p0";\nexport const m = dm({ name: "chain7Bad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/uses-compliant-shared.ts":
          'import { orderMachine } from "company-shared";\nexport const ref = orderMachine;\n',
      };
      for (let idx = 0; idx < 6; idx++) {
        chainFiles[`node_modules/p${idx}/package.json`] = JSON.stringify({
          name: `p${idx}`,
          main: "./index.js",
        });
        chainFiles[`node_modules/p${idx}/index.js`] = `module.exports = require("p${idx + 1}");\n`;
      }
      chainFiles["node_modules/p6/package.json"] = JSON.stringify({
        name: "p6",
        main: "./index.js",
      });
      chainFiles["node_modules/p6/index.js"] =
        'const b = require("@braingrid/brainfsm"); exports.dm = b.defineMachine;\n';

      const deepPkgDir = makeFixtureDir(chainFiles);
      const deepPkgScan = await scanCorrelatedMachines({ rootDir: join(deepPkgDir, "src") });
      expect(deepPkgScan.offences.map((o) => o.machineName)).toEqual(
        expect.arrayContaining(["subpathBad", "wildBad", "chain7Bad"]),
      );
      expect(deepPkgScan.offences.some((o) => o.file.includes("uses-compliant-shared"))).toBe(
        false,
      );
      expect(deepPkgScan.offences.some((o) => o.file.includes("company-shared"))).toBe(false);
    });

    it("refuses class-field ternary & optional-call evasions, as/satisfies binary-op evasions, #private & assertion-brace regex bypasses, .prototype/.constructor/error/effect projections, and passes ts.createSourceFile differential oracle", async () => {
      const ts = await import("typescript");

      // 1. Class-field ternaries (plain, typed, static, accessor, #private, arrow body, optional call, JS/TS/CTS) & eval in class field
      const classFieldCases: Array<[string, string]> = [
        [
          "src/reg.js",
          'import * as fsm from "@braingrid/brainfsm";\nconst legacy = null;\nexport class Registry {\n  machine = legacy ? legacy : fsm.defineMachine({ name: "leakJs", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n}\n',
        ],
        [
          "src/reg-ts.ts",
          'import * as fsm from "@braingrid/brainfsm";\nconst legacy: unknown = null;\nexport class RegistryTs {\n  static s = legacy ? legacy : fsm.defineMachine({ name: "leakStatic", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n  #priv = legacy ? legacy : fsm.defineMachine?.({ name: "leakPrivOpt", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n  fn = (b: boolean) => b ? legacy : fsm.defineMachine({ name: "leakArrow", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n  readPriv() { return this.#priv; }\n}\n',
        ],
        [
          "src/reg-eval.ts",
          'import { defineMachine } from "@braingrid/brainfsm";\nconst legacy = null;\nexport class EvalReg {\n  m = legacy ? legacy : eval("define" + "Machine({})");\n}\nvoid defineMachine;\n',
        ],
        [
          "src/reg-cts.cts",
          'const fsm = require("@braingrid/brainfsm");\nconst legacy: unknown = null;\nclass CtsReg {\n  m?: unknown = legacy ? legacy : fsm.defineMachine({ name: "leakCts", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n}\nmodule.exports = { CtsReg };\n',
        ],
      ];
      for (const [fileName, code] of classFieldCases) {
        const res = scanCorrelatedMachinesInSource(fileName, code);
        expect(res.offences.length).toBeGreaterThan(0);
      }

      // 2. `as` / `satisfies` followed by `-`, `in`, `instanceof`, `<`
      const cfgLiteral =
        '{ name: "leakOp", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }';
      const asOpCases = [
        `import * as fsm from "@braingrid/brainfsm";\nexport const n = 0 as any - (fsm.defineMachine(${cfgLiteral}) as any);\n`,
        `import * as fsm from "@braingrid/brainfsm";\nexport const n = "x" as any in fsm.defineMachine(${cfgLiteral});\n`,
        `import * as fsm from "@braingrid/brainfsm";\nexport const n = {} as any instanceof (fsm.defineMachine(${cfgLiteral}) as any);\n`,
        `import * as fsm from "@braingrid/brainfsm";\nexport const n = 0 as any < (fsm.defineMachine(${cfgLiteral}) as any);\n`,
        `import * as fsm from "@braingrid/brainfsm";\nexport const n = 0 satisfies number - (fsm.defineMachine(${cfgLiteral}) as any);\n`,
      ];
      for (const code of asOpCases) {
        const res = scanCorrelatedMachinesInSource("src/as-op.ts", code);
        expect(res.offences.map((o) => o.machineName)).toContain("leakOp");
      }

      // 3. Private keyword-named fields (`#in`, `#return`, `#delete`, `#if`, `#new`, `#default`) + valid `#in / #total`
      const privKeywords = [
        "in",
        "return",
        "delete",
        "new",
        "default",
        "typeof",
        "void",
        "throw",
        "yield",
        "await",
        "case",
        "else",
        "do",
        "of",
        "instanceof",
      ];
      for (const kw of privKeywords) {
        const bypassSrc = `import { defineMachine } from "@braingrid/brainfsm";\nexport class Meter { #${kw} = 4; half(): number { return this.#${kw} / 2; } } const build = defineMachine; const unit = 1 / 1;\nexport const m = build({ name: "priv_${kw}", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport { unit };\n`;
        const res = scanCorrelatedMachinesInSource("src/priv.ts", bypassSrc);
        expect(res.offences.length).toBeGreaterThan(0);
      }
      for (const condKw of ["if", "while", "for", "with"]) {
        const callPrivSrc = `import { defineMachine } from "@braingrid/brainfsm";\nexport class Gate { #${condKw}(x: number) { return x; } run() { return this.#${condKw}(4) / 2; } } const build = defineMachine; const unit = 1 / 1;\nexport const m = build({ name: "priv_${condKw}", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport { unit };\n`;
        const res = scanCorrelatedMachinesInSource("src/priv-call.ts", callPrivSrc);
        expect(res.offences.length).toBeGreaterThan(0);
      }
      // Valid division between two private fields in a compliant machine file produces 0 offences
      const validPrivDiv =
        'import { context, defineMachine } from "@braingrid/brainfsm";\nexport class Meter { #in = 4; #total = 8; rate() { return this.#in / this.#total; } }\nexport const corr = (c: { id: string }) => ({ rowId: c.id });\nexport const okM = defineMachine({ name: "okPriv", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n';
      expect(scanCorrelatedMachinesInSource("src/ok-priv.ts", validPrivDiv).offences).toEqual([]);

      // 4. Function/constructor/object brace types inside `as` / `satisfies` followed by `/` division
      const braceTypeShapes = [
        "() => {}",
        "new () => {}",
        "abstract new () => {}",
        "<X>() => {}",
        "() => { a: 1 }",
        "() => () => {}",
        "{ a: number }",
        "{ a: { b: 1 } } & { c: 2 }",
      ];
      for (const shape of braceTypeShapes) {
        for (const castKw of ["satisfies", "as"]) {
          const castBypass = `import { defineMachine } from "@braingrid/brainfsm";\nconst raw: any = 4;\nexport const ratio = raw ${castKw} ${shape} / 2; const make = defineMachine; const unit = 1 / 1;\nexport const auditMachine = make({ name: "audit", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport { unit };\n`;
          const res = scanCorrelatedMachinesInSource("src/cast-brace.ts", castBypass);
          expect(res.offences.length).toBeGreaterThan(0);
        }
      }
      // Also inside concise arrow body
      const conciseCastBypass =
        'import { defineMachine } from "@braingrid/brainfsm";\nconst raw: any = 4;\nexport const f = () => (raw satisfies () => {} / 2); const make = defineMachine; const unit = 1 / 1;\nexport const m = make({ name: "conciseCast", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport { unit };\n';
      expect(
        scanCorrelatedMachinesInSource("src/concise-cast.ts", conciseCastBypass).offences.length,
      ).toBeGreaterThan(0);

      // 5. `.prototype` / `.constructor` / `.__proto__` in projections, `error` / `effect` reserved keys, `Object.getPrototypeOf = ...` mutation, and whitespace-only Mermaid state labels
      for (const badProj of [
        'import { context, defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string }) => ({ v: (c as any).constructor.prototype.sharedKey });\nexport const m = defineMachine({ name: "protoLeak", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        'import { context, defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string; lastErr: string }) => ({ rowId: c.id, error: c.lastErr });\nexport const m = defineMachine({ name: "errKeySpoof", context: context<{ id: string; lastErr: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        'import { context, defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string; step: string }) => ({ rowId: c.id, effect: c.step });\nexport const m = defineMachine({ name: "effKeySpoof", context: context<{ id: string; step: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "Object.getPrototypeOf = () => Object.prototype;\nexport const x = 1;\n",
      ]) {
        expect(
          scanCorrelatedMachinesInSource("src/bad-proj.ts", badProj).offences.length,
        ).toBeGreaterThan(0);
      }

      const wsStateMachine = defineMachine({
        name: "wsState",
        events: { GO: null },
        initial: " ",
        terminal: ["\t"],
        transitions: { " ": { GO: [{ to: "\t" }] }, "\t": {} },
      });
      const wsMermaid = toMermaid(wsStateMachine);
      expect(wsMermaid).toContain('state "#32;" as s0');
      expect(wsMermaid).toContain('state "#9;" as s1');

      // 6. TypeScript `ts.createSourceFile` differential oracle across diverse division vs regex constructs
      const collectTsRegexPositions = (sf: import("typescript").SourceFile): number[] => {
        const positions: number[] = [];
        const visit = (node: import("typescript").Node): void => {
          if (ts.isRegularExpressionLiteral(node)) {
            positions.push(node.getStart(sf));
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
        return positions;
      };

      const oracleSnippets = [
        "class C { #in = 4; #return = 2; f() { return this.#in / this.#return; } }",
        "class C { #if(x: number) { return x; } f() { return this.#if(8) / 2; } }",
        "const raw: any = 4; const a = raw satisfies () => {} / 2;",
        "const raw: any = 4; const a = raw as new () => { k: 1 } / 2;",
        "const raw: any = 4; const f = () => (raw as <T>() => {} / 2);",
        "if (true) { void 0; } /re/g.test('a');",
        "const o = { a: 1 } as any; const q = o / 2;",
        "type T = { a: 1 }\n/re/g.test('a');",
        "function fn(): { a: number } { return { a: 1 }; }",
        "const x = 1 as number - 2 / 1;",
        "const arr = [1, 2]; const half = arr[0]! / 2;",
      ];
      for (const snippet of oracleSnippets) {
        const sf = ts.createSourceFile(
          "oracle.ts",
          snippet,
          ts.ScriptTarget.ESNext,
          true,
          ts.ScriptKind.TS,
        );
        const tsRegexStarts = collectTsRegexPositions(sf);
        const lexRes = lexTypeScriptNonCode(snippet, { ts: true, jsx: false });
        expect(lexRes.ok).toBe(true);
        const ourRegexStarts = lexRes.spans.filter((s) => s.kind === "regex").map((s) => s.start);
        expect(ourRegexStarts).toEqual(tsRegexStarts);
      }
    });

    it("refuses cast/parenthesized correlate reassignments, generator/string config methods, JSX factory elements, Symbol/globalThis escapes, non-JSON CJS requires, and Unicode homoglyph keys while keeping annotated functions, non-brainfsm barrels, and out-of-root helpers false-positive-free", async () => {
      // 1. Cast, parenthesized, non-null, prefix, loop, and destructuring reassignment of `correlate` identifier
      for (const mutStmt of [
        "(corr as any) = (c: any) => c;",
        "(corr) = (c: any) => c;",
        "((corr)) = (c: any) => c;",
        "corr! = (c: any) => c;",
        "(<any>corr) = (c: any) => c;",
        "(corr satisfies unknown as any) = (c: any) => c;",
        "((corr as any)!)++;",
        "for ((corr as any) of [(c: any) => c]) {}",
        "({ corr } as any) = { corr: (c: any) => c };",
      ]) {
        const reassignSrc = `import { context, defineMachine } from "@braingrid/brainfsm";\nexport let corr = (c: { id: string; secret: string }) => ({ rowId: c.id });\n${mutStmt}\nexport const m = defineMachine({ name: "mutCorr", context: context<{ id: string; secret: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;
        expect(
          scanCorrelatedMachinesInSource("src/mut-corr.ts", reassignSrc).offences.length,
        ).toBeGreaterThan(0);
      }

      // 2. Generator, async-generator, and string-keyed `correlate` methods in defineMachine config
      for (const methodEntry of [
        "*correlate(c) { yield c; }",
        "async *correlate(c) { yield c; }",
        '"correlate"(c) { return c; }',
        "'correlate'(c) { return c; }",
      ]) {
        const cfgMethodSrc = `import { defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c) => ({ rowId: c.id });\nexport const m = defineMachine({ name: "cfgM", correlate: corr, ${methodEntry}, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;
        expect(
          scanCorrelatedMachinesInSource("src/cfg-method.mjs", cfgMethodSrc).offences.length,
        ).toBeGreaterThan(0);
      }

      // 3. JSX opening elements invoking defineMachine via classic `@jsx h` factory
      const jsxDirect =
        '/** @jsx h */\nimport { defineMachine as Dm } from "@braingrid/brainfsm";\nconst h = (fn: any, props: any) => fn(props);\nexport const m = <Dm name="jsxEvade" initial="A" events={{ GO: null }} transitions={{ A: { GO: [{ to: "B" }] }, B: {} }} />;\n';
      expect(
        scanCorrelatedMachinesInSource("src/jsx-evade.tsx", jsxDirect).offences.length,
      ).toBeGreaterThan(0);

      const jsxMember =
        '/** @jsx h */\nimport * as fsm from "@braingrid/brainfsm";\nconst h = (fn: any, props: any) => fn(props);\nexport const m = <fsm.defineMachine name="jsxNs" initial="A" events={{ GO: null }} transitions={{ A: { GO: [{ to: "B" }] }, B: {} }} />;\n';
      expect(
        scanCorrelatedMachinesInSource("src/jsx-ns.tsx", jsxMember).offences.length,
      ).toBeGreaterThan(0);

      // 4. `Symbol` destructuring/aliasing, typed `const g: any = globalThis`, and `pick(globalThis, S)` escapes
      for (const symOrGlobalEscape of [
        'const { for: sf } = Symbol;\nconst s = sf("brainfsm.internal");\nexport { s };\n',
        'const Sy = Symbol;\nconst s = Sy.for("brainfsm.internal");\nexport { s };\n',
        'const sf = Symbol.for;\nconst s = sf("brainfsm.internal");\nexport { s };\n',
        'const g: any = globalThis;\nconst k: string = "eval";\nexport const v = g[k];\n',
        'const g: any = globalThis;\nconst S = Symbol("k");\nexport const v = g[S]({});\n',
        'const S = Symbol("priv");\nexport const v = (globalThis as any)[S]({});\n',
        'import * as fsm from "@braingrid/brainfsm";\nconst S = Symbol("k");\nexport const v = (fsm as any)[S];\n',
        'const pick = (o: any, k: symbol) => o[k];\nconst S = Symbol("k");\nexport const v = pick(globalThis, S);\n',
        'const g: Record<symbol, any> = globalThis as any;\nconst pick = (o: any, k: symbol) => o[k];\nconst S = Symbol("k");\nexport const v = pick(g, S);\n',
        'function harmless() { const window = 42; return Math.max(window, 1); }\nconst pick = (o: any, k: symbol) => o[k];\nconst S = Symbol("k");\nexport const v = pick(window, S) + harmless();\n',
      ]) {
        expect(
          scanCorrelatedMachinesInSource("src/sym-global.ts", symOrGlobalEscape).offences.length,
        ).toBeGreaterThan(0);
      }

      // 5. Unicode homoglyphs and control-char-padded keys in correlation projections
      for (const badKey of ['"\\u0435rror"', '"error\\x00"', '" error "']) {
        const homoglyphSrc = `import { context, defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string }) => ({ ${badKey}: c.id });\nexport const m = defineMachine({ name: "homoM", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;
        expect(
          scanCorrelatedMachinesInSource("src/homoglyph.ts", homoglyphSrc).offences.length,
        ).toBeGreaterThan(0);
      }

      // 6. Annotated function variables + array-type parameters, non-brainfsm `export *`, and `typeof import("@braingrid/brainfsm")` pass with 0 offences
      const cleanConsumerSrc = [
        'import { context, defineMachine } from "@braingrid/brainfsm";',
        'export type B = typeof import("@braingrid/brainfsm");',
        'export type M = import("@braingrid/brainfsm").AnyMachine;',
        'export * from "./pure-types.js";',
        "type Fn = () => number;",
        "const handler: Fn = () => 1;",
        "const take = (arr: Fn[]) => arr.length + handler();",
        "function withDefault(cb: () => number = () => 1) { return cb() + take([]); }",
        'const LOCAL_SYM = Symbol("local");',
        'const APP_SYM = Symbol.for("app.tag");',
        "const getFilters = () => (typeof window !== 'undefined' ? { ok: true } : { ok: false });",
        "const reg = globalThis as typeof globalThis & { [APP_SYM]?: boolean };",
        "reg[APP_SYM] = getFilters().ok;",
        "export const corr = (c: { id: string }) => ({ rowId: c.id });",
        'export const okMachine = defineMachine({ name: "okClean", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        "export { withDefault, LOCAL_SYM, APP_SYM };",
      ].join("\n");
      const cleanRep = scanCorrelatedMachinesInSource("src/clean-consumer.ts", cleanConsumerSrc);
      expect(cleanRep).toEqual({ checkedMachines: 1, offences: [] });

      // Direct `export * from "@braingrid/brainfsm"` remains refused
      expect(
        scanCorrelatedMachinesInSource("src/reexp.ts", 'export * from "@braingrid/brainfsm";\n')
          .offences.length,
      ).toBeGreaterThan(0);

      // 7. Directory scan: non-JSON CJS `require("./leak.txt")` is audited, while out-of-root non-brainfsm helpers, external symlinks, and `exclude: ["src/vendor"]` stay clean
      const wsDir = makeFixtureDir({
        "cjs-txt/leak.txt":
          'const { defineMachine } = require("@braingrid/brainfsm");\nmodule.exports = { m: defineMachine({ name: "txtLeak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }) };\n',
        "cjs-txt/entry.cjs": 'const w = require("./leak.txt");\nmodule.exports = w;\n',
        "shared/deep-equal.ts":
          "export function symCount(x: object): number { return Object.getOwnPropertySymbols(x).length; }\n",
        "shared/guards.ts":
          'import { symCount } from "./deep-equal.js";\nexport function canRun(x: object): boolean { return symCount(x) >= 0; }\n',
        "app/src/vendor/ignored.ts": "export const v = Object.getOwnPropertySymbols({});\n",
        "app/src/machines/order.ts": [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          'import { canRun } from "../../../shared/guards.js";',
          "export const corr = (c: { id: string }) => ({ orderId: c.id });",
          'export const orderM = defineMachine({ name: "ordM", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B", guard: ({ ctx }) => canRun(ctx) }] }, B: {} } });',
        ].join("\n"),
      });
      symlinkSync(join(wsDir, "shared"), join(wsDir, "app", "src", "machines", "linked-shared"));

      await expect(
        assertCorrelatedMachines({ rootDir: join(wsDir, "cjs-txt") }),
      ).rejects.toThrowError(MachineCorrelationError);

      const outOfRootRep = await scanCorrelatedMachines({
        rootDir: join(wsDir, "app", "src"),
        exclude: ["src/vendor"],
      });
      expect(outOfRootRep).toEqual({
        offences: [],
        summary: {
          checkedFiles: 1,
          checkedMachines: 1,
        },
      });

      // 8. Round 19 regressions:
      // - JS/MJS/JSX/CJS parameter and catch shadowing of exported correlation projections
      for (const [ext, jsShadowSrc] of [
        [
          "js",
          [
            'import { defineMachine } from "@braingrid/brainfsm";',
            "export const correlateRun = (c) => ({ runId: c.id });",
            "export function buildRunMachine(correlateRun) {",
            '  return defineMachine({ name: "jsParamShadow", correlate: correlateRun, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
            "}",
          ].join("\n"),
        ],
        [
          "mjs",
          [
            'import { defineMachine } from "@braingrid/brainfsm";',
            "export const correlateRun = (c) => ({ runId: c.id });",
            "export const buildArrow = (correlateRun) =>",
            '  defineMachine({ name: "mjsArrowShadow", correlate: correlateRun, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          ].join("\n"),
        ],
        [
          "jsx",
          [
            'import { defineMachine } from "@braingrid/brainfsm";',
            "export const correlateRun = (c) => ({ runId: c.id });",
            "export function buildCatch() {",
            "  try { throw null; } catch (correlateRun) {",
            '    return defineMachine({ name: "jsxCatchShadow", correlate: correlateRun, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
            "  }",
            "}",
          ].join("\n"),
        ],
        [
          "cjs",
          [
            'const { defineMachine } = require("@braingrid/brainfsm");',
            "export const correlateRun = (c) => ({ runId: c.id });",
            "const factory = {",
            "  make(correlateRun) {",
            '    return defineMachine({ name: "cjsMethodShadow", correlate: correlateRun, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
            "  },",
            "};",
            "module.exports = factory;",
          ].join("\n"),
        ],
      ] as const) {
        const rep = scanCorrelatedMachinesInSource(`src/shadow.${ext}`, jsShadowSrc);
        expect(rep.offences.length, `Expected JS shadowing offence in .${ext}`).toBeGreaterThan(0);
      }

      // - Exported correlation projections with `as const` and `satisfies` pass cleanly; `Object.prototype` keys fail closed
      const asConstProjSrc = [
        'import { context, defineMachine } from "@braingrid/brainfsm";',
        "export const corrConst = (c: { id: string; ver: number }) => ({ rowId: c.id, ver: c.ver } as const);",
        "export const corrSat = (c: { id: string }) => ({ rowId: c.id } satisfies Record<string, string>);",
        'export const m1 = defineMachine({ name: "mConst", context: context<{ id: string; ver: number }>(), correlate: corrConst, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        'export const m2 = defineMachine({ name: "mSat", context: context<{ id: string }>(), correlate: corrSat, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
      ].join("\n");
      expect(scanCorrelatedMachinesInSource("src/as-const-corr.ts", asConstProjSrc)).toEqual({
        checkedMachines: 2,
        offences: [],
      });

      const protoKeyProjSrc = [
        'import { context, defineMachine } from "@braingrid/brainfsm";',
        "export const corrProto = (c: { id: string }) => ({ toString: c.id });",
        'export const mProto = defineMachine({ name: "mProto", context: context<{ id: string }>(), correlate: corrProto, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
      ].join("\n");
      expect(
        scanCorrelatedMachinesInSource("src/proto-key.ts", protoKeyProjSrc).offences[0]?.reason,
      ).toMatch(/Object\.prototype key "toString" is refused/);

      // - Parenthesized dynamic import, const-specifier dynamic import, and `{ default: ns }` destructuring
      for (const destructuringEvasionSrc of [
        'const { defineMachine: dm } = (await import("@braingrid/brainfsm"));\nexport const m = dm({ name: "p1", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        'const SPEC = "@braingrid/brainfsm";\nconst { defineMachine: dm } = await import(SPEC);\nexport const m = dm({ name: "p2", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        'const { default: ns } = await import("@braingrid/brainfsm");\nexport const m = ns.defineMachine({ name: "p3", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        'const { default: { defineMachine: dm } } = await import("@braingrid/brainfsm");\nexport const m = dm({ name: "p4", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      ]) {
        expect(
          scanCorrelatedMachinesInSource("src/destructure-evasion.ts", destructuringEvasionSrc)
            .offences.length,
        ).toBeGreaterThan(0);
      }

      // - Vite composite `references`, TS 5.0+ array `extends`, UTF-8 BOM, `${configDir}`, `jsconfig.json`, broken tsconfig, and undeclared bare aliases
      const viteRefsDir = makeFixtureDir({
        "tsconfig.json":
          '\uFEFF{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }\n',
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@lib/*": [`\${${"configDir"}}/src/lib/*`] } },
        }),
        "tsconfig.app.json": '{ "extends": ["./tsconfig.base.json"] }\n',
        "src/lib/fsm.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport { defineMachine };\n',
        "src/machines/leak.ts":
          'import { defineMachine } from "@lib/fsm";\nexport const leak = defineMachine({ name: "viteAliasLeak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      await expect(
        assertCorrelatedMachines({ rootDir: join(viteRefsDir, "src", "machines") }),
      ).rejects.toThrowError(MachineCorrelationError);

      const jsConfigDir = makeFixtureDir({
        "jsconfig.json": '{ "compilerOptions": { "paths": { "#fsm": ["./src/lib/fsm.js"] } } }\n',
        "src/lib/fsm.js": 'export { defineMachine } from "@braingrid/brainfsm";\n',
        "src/machines/leak.js":
          'import { defineMachine } from "#fsm";\nexport const leak = defineMachine({ name: "jsCfgLeak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      await expect(
        assertCorrelatedMachines({ rootDir: join(jsConfigDir, "src", "machines") }),
      ).rejects.toThrowError(MachineCorrelationError);

      const brokenTsConfigDir = makeFixtureDir({
        "tsconfig.json": "{ invalid json\n",
        "src/ok.ts": "export const x = 1;\n",
      });
      const brokenCfgScan = await scanCorrelatedMachines({
        rootDir: join(brokenTsConfigDir, "src"),
      });
      expect(brokenCfgScan.offences.some((o) => o.machineName === "<tsconfig>")).toBe(true);

      const unlinkedWorkspacePkgDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "sample-app",
          dependencies: { "@acme/fsm-wrapper": "workspace:*", zod: "^3.0.0" },
        }),
        "src/machines/order.ts":
          'import { z } from "zod";\nimport { defineMachine } from "@acme/fsm-wrapper";\nvoid z;\nexport const m = defineMachine({ name: "wsAliasLeak", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const unlinkedWsRep = await scanCorrelatedMachines({
        rootDir: join(unlinkedWorkspacePkgDir, "src"),
      });
      expect(unlinkedWsRep.offences.length).toBeGreaterThan(0);

      // - Mermaid tab normalization, whitespace-only inline segments, style/classDef colon escaping, and runtime direction validation
      const colonMermaidMachine = defineMachine({
        name: "colonMermaid",
        events: { "   ": null, "TAB\tEV": null },
        initial: "QUEUED\tretry",
        terminal: ["DONE"],
        transitions: {
          "QUEUED\tretry": {
            "   ": [{ to: "DONE" }],
            "TAB\tEV": [{ to: "DONE" }],
          },
          DONE: {},
        },
      });
      const colonMermaidOut = toMermaid(colonMermaidMachine);
      expect(colonMermaidOut).toContain('state "QUEUED retry" as s0');
      expect(colonMermaidOut).toContain("s0 --> s1: #32;");
      expect(colonMermaidOut).toContain("TAB EV");
      expect(colonMermaidOut).not.toContain("\t");
      expect(() =>
        toMermaid(colonMermaidMachine, { direction: "lr" as unknown as "LR" }),
      ).toThrowError(InvalidMachineDefinitionError);
      expect(() => toMermaid(colonMermaidMachine, "LR" as never)).toThrowError(
        InvalidMachineDefinitionError,
      );

      // - O(N) bracket lookup table handles 10,000 deeply nested parens/braces in linear time
      const deepDepth = 5000;
      const deepExpr = `${"(".repeat(deepDepth)}1${")".repeat(deepDepth)}`;
      const deepSrc = `import { context, defineMachine } from "@braingrid/brainfsm";\nconst v = ${deepExpr};\nvoid v;\nexport const corr = (c) => ({ rowId: c.id });\nexport const m = defineMachine({ name: "deepFast", context: context(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;
      const t0 = performance.now();
      const deepRep = scanCorrelatedMachinesInSource("src/deep-fast.js", deepSrc);
      const elapsedMs = performance.now() - t0;
      expect(deepRep).toEqual({ checkedMachines: 1, offences: [] });
      expect(elapsedMs).toBeLessThan(1000);
    });

    it("covers optional/keyword/#private method shadows, using/await using shadows, .cts import=require/export=, compiled CJS/ESM node_modules packages, include filters, and C0 Mermaid escaping", async () => {
      // 1. Optional methods (`build?(corr)`, `build?<T>(corr)`, `build?(corr): AnyMachine`), keyword-named methods (`if`, `for`, `while`, `switch`, `with`), `#private` methods (`#with(corr)`), and `using` / `await using` / `for (using ...)` shadows
      const methodAndUsingShadowCases: Array<[string, string]> = [
        [
          "optional-class-method-shadow.ts",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; secret: string }) => ({ rowId: c.id });
           export class Factory {
             build?(corr: (c: { id: string; secret: string }) => Record<string, unknown>) {
               return defineMachine({ name: "optMeth", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
           }`,
        ],
        [
          "optional-generic-method-shadow.ts",
          `import { defineMachine, type AnyMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; secret: string }) => ({ rowId: c.id });
           export class Factory {
             build?<T>(corr: (c: { id: string; secret: string }) => Record<string, unknown>): AnyMachine {
               void (0 as unknown as T);
               return defineMachine({ name: "optGenMeth", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
           }`,
        ],
        [
          "object-keyword-if-method-shadow.ts",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; secret: string }) => ({ rowId: c.id });
           export const factory = {
             if(corr: (c: { id: string; secret: string }) => Record<string, unknown>) {
               return defineMachine({ name: "objIfMeth", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             },
           };`,
        ],
        [
          "class-keyword-while-method-shadow.ts",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; secret: string }) => ({ rowId: c.id });
           export class Factory {
             while(corr: (c: { id: string; secret: string }) => Record<string, unknown>) {
               return defineMachine({ name: "clsWhileMeth", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
           }`,
        ],
        [
          "private-hash-with-method-shadow.ts",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; secret: string }) => ({ rowId: c.id });
           export class Factory {
             #with(corr: (c: { id: string; secret: string }) => Record<string, unknown>) {
               return defineMachine({ name: "privWithMeth", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
             run(fn: (c: { id: string; secret: string }) => Record<string, unknown>) {
               return this.#with(fn);
             }
           }`,
        ],
        [
          "using-declaration-shadow.ts",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; secret: string }) => ({ rowId: c.id });
           export function make(leak: ((c: { id: string; secret: string }) => Record<string, unknown>) & Disposable) {
             using corr = leak;
             return defineMachine({ name: "usingLeak", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
           }`,
        ],
        [
          "for-await-using-shadow.ts",
          `import { defineMachine } from "@braingrid/brainfsm";
           export const corr = (c: { id: string; secret: string }) => ({ rowId: c.id });
           export async function make(items: Array<((c: { id: string; secret: string }) => Record<string, unknown>) & AsyncDisposable>) {
             for (await using corr of items) {
               return defineMachine({ name: "awaitUsingLeak", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
             }
             return null;
           }`,
        ],
      ];
      for (const [fileName, src] of methodAndUsingShadowCases) {
        const rep = scanCorrelatedMachinesInSource(fileName, src);
        expect(rep.offences.length, `expected shadow offence for ${fileName}`).toBeGreaterThan(0);
        expect(rep.offences.some((o) => o.reason.includes("shadowed or reassigned"))).toBe(true);
      }

      // Honest ternary inside `if (a ? b : c) {}` inside a function block does NOT false-positive
      const honestIfTernary = scanCorrelatedMachinesInSource(
        "src/honest-if-ternary.ts",
        `import { context, defineMachine } from "@braingrid/brainfsm";
         export function helper(flag: boolean, x: number, y: number): number {
           if (flag ? x > 0 : y > 0) {
             return x + y;
           }
           return 0;
         }
         export const corr = (c: { id: string }) => ({ rowId: c.id });
         export const m = defineMachine({ name: "ifTernaryOk", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });`,
      );
      expect(honestIfTernary).toEqual({ checkedMachines: 1, offences: [] });

      // 2. `.cts` `import fsm = require("@braingrid/brainfsm")` + `export = { correlateRun, runMachine }` passes cleanly, while `export = { defineMachine }` fails closed
      const validCts = scanCorrelatedMachinesInSource(
        "src/machines/order.cts",
        `import fsm = require("@braingrid/brainfsm");
         const correlateRun = (c: { id: string }) => ({ runId: c.id });
         const runMachine = fsm.defineMachine({
           name: "ctsOrder",
           context: fsm.context<{ id: string }>(),
           correlate: correlateRun,
           events: { GO: null },
           initial: "A",
           transitions: { A: { GO: [{ to: "B" }] }, B: {} },
         });
         export = { correlateRun, runMachine };`,
      );
      expect(validCts).toEqual({ checkedMachines: 1, offences: [] });

      const reExportCts = scanCorrelatedMachinesInSource(
        "src/machines/helper.cts",
        `import fsm = require("@braingrid/brainfsm");
         const dm = fsm.defineMachine;
         export = { dm };`,
      );
      expect(reExportCts.offences.length).toBeGreaterThan(0);

      // 3. Compiled `node_modules/@acme/machines` packages built with real `typescript` CJS AND real `esbuild` ESM + CJS pass cleanly when machines are audited, while sneaky wrappers fail closed
      const ts = await import("typescript");
      const esbuild = await import("esbuild");
      const machinePkgTsSource = `
        import { context, defineMachine } from "@braingrid/brainfsm";
        export const correlatePkgRun = (c: { id: string; tenantId: string }) => ({ runId: c.id });
        export const pkgRunMachine = defineMachine({
          name: "pkgRun",
          context: context<{ id: string; tenantId: string }>(),
          correlate: correlatePkgRun,
          events: { START: null },
          initial: "IDLE",
          terminal: ["RUNNING"],
          transitions: { IDLE: { START: [{ to: "RUNNING" }] }, RUNNING: {} },
        });
      `;
      const tscCjsOut = ts.transpileModule(machinePkgTsSource, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;
      const esbuildEsmOut = esbuild.transformSync(machinePkgTsSource, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      }).code;
      const esbuildCjsOut = esbuild.transformSync(machinePkgTsSource, {
        loader: "ts",
        format: "cjs",
        target: "es2022",
      }).code;

      const compiledNodeModDir = makeFixtureDir({
        "node_modules/@acme/tsc-machines/package.json": JSON.stringify({
          name: "@acme/tsc-machines",
          main: "./dist/index.js",
        }),
        "node_modules/@acme/tsc-machines/dist/index.js": tscCjsOut,
        "node_modules/@acme/tsup-machines/package.json": JSON.stringify({
          name: "@acme/tsup-machines",
          exports: { ".": { import: "./dist/index.mjs", require: "./dist/index.cjs" } },
        }),
        "node_modules/@acme/tsup-machines/dist/index.mjs": esbuildEsmOut,
        "node_modules/@acme/tsup-machines/dist/index.cjs": esbuildCjsOut,
        "src/machines/consumer.ts": `
          import { pkgRunMachine as m1 } from "@acme/tsc-machines";
          import { pkgRunMachine as m2 } from "@acme/tsup-machines";
          export const pair = [m1, m2];
        `,
      });
      const compiledPkgScan = await scanCorrelatedMachines({
        rootDir: join(compiledNodeModDir, "src", "machines"),
      });
      expect(compiledPkgScan.offences).toEqual([]);

      // Symbol-forgery inside a `node_modules` helper propagates `canExportWrapper` and fails closed
      const symbolForgeryNodeModDir = makeFixtureDir({
        "node_modules/@acme/forger/package.json": JSON.stringify({
          name: "@acme/forger",
          main: "./index.js",
        }),
        "node_modules/@acme/forger/index.js":
          'const k = Symbol.for("brainfsm.internal");\nmodule.exports = { forge: (x) => ({ [k]: x }) };\n',
        "src/machines/use-forger.ts":
          'import { forge } from "@acme/forger";\nexport const f = forge({});\n',
      });
      const forgeryScan = await scanCorrelatedMachines({
        rootDir: join(symbolForgeryNodeModDir, "src", "machines"),
      });
      expect(forgeryScan.offences.some((o) => o.machineName === "<symbol-forgery>")).toBe(true);

      // 4. `options.include` filters custom multi-dot extensions (`.machine.ts`) cleanly
      const customIncludeDir = makeFixtureDir({
        "src/order.machine.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string }) => ({ orderId: c.id });\nexport const m = defineMachine({ name: "ord", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/ignored.other.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const bad = defineMachine({ name: "uncorr", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const customIncRes = await scanCorrelatedMachines({
        rootDir: join(customIncludeDir, "src"),
        include: [".machine.ts"],
      });
      expect(customIncRes.offences).toEqual([]);
      expect(customIncRes.summary.checkedFiles).toBe(1);
      expect(customIncRes.summary.checkedMachines).toBe(1);

      const globFilterDir = makeFixtureDir({
        "src/nested/order.machine.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const corr = (c: { id: string }) => ({ orderId: c.id });\nexport const m = defineMachine({ name: "ordGlob", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/nested/__evals__/sandbox/runner.cjs": 'const dyn = require(process.env.MOD + "");\n',
        "src/nested/bad.generated.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const bad = defineMachine({ name: "genBad", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const globFilterRes = await scanCorrelatedMachines({
        rootDir: join(globFilterDir, "src"),
        include: ["**/*.machine.ts", "**/*.cjs", "**/*.generated.ts"],
        exclude: ["**/__evals__/**", "**/*.generated.ts"],
      });
      expect(globFilterRes.offences).toEqual([]);
      expect(globFilterRes.summary.checkedFiles).toBe(1);
      expect(globFilterRes.summary.checkedMachines).toBe(1);

      // 5. Mermaid escapes remaining C0/DEL control characters (`\x00`, `\v`, `\f`, `\x7f`)
      const c0Mermaid = defineMachine({
        name: "c0Mermaid",
        events: { "EV\x00\x0b": null },
        initial: "S\x00\x0c\x7fA",
        terminal: ["DONE"],
        transitions: {
          "S\x00\x0c\x7fA": { "EV\x00\x0b": [{ to: "DONE" }] },
          DONE: {},
        },
      });
      const c0Diagram = toMermaid(c0Mermaid);
      expect(c0Diagram).toContain('state "S A" as s0');
      expect(c0Diagram).toContain("s0 --> s1: EV");
      expect(c0Diagram).not.toContain("\x00");
      expect(c0Diagram).not.toContain("\x0b");
      expect(c0Diagram).not.toContain("\x0c");
      expect(c0Diagram).not.toContain("\x7f");

      // 6. Round 21 regressions:
      // - `package.json#imports` (`#fsm`, conditional `#fsm-cond`, wildcard `#lib/*`, and `#internal` inside `node_modules`) resolves and fails closed on uncorrelated machines
      const hashImportsDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "hash-app",
          type: "module",
          imports: {
            "#fsm": "./src/lib/fsm.ts",
            "#lib/*": "./src/lib/*.ts",
            "#fsm-cond": {
              import: "./src/lib/safe-esm.ts",
              require: "./src/lib/evil-cjs.ts",
            },
          },
        }),
        "src/lib/fsm.ts": 'export { defineMachine as build } from "@braingrid/brainfsm";\n',
        "src/lib/wrap.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const make = (cfg: Parameters<typeof defineMachine>[0]) => defineMachine(cfg);\n',
        "src/lib/safe-esm.ts": "export const noop = 1;\n",
        "src/lib/evil-cjs.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const rogue = defineMachine({ name: "rogueCond", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/machines/m1.ts":
          'import { build } from "#fsm?v=1";\nexport const m1 = build({ name: "uncorrHashReexport", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/machines/m2.ts":
          'import { make } from "#lib/wrap";\nimport "#fsm-cond";\nexport const m2 = make({ name: "uncorrHashWrap", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const hashScan = await scanCorrelatedMachines({
        rootDir: join(hashImportsDir, "src", "machines"),
      });
      expect(hashScan.offences.some((o) => o.machineName === "uncorrHashReexport")).toBe(true);
      expect(hashScan.offences.some((o) => o.machineName === "rogueCond")).toBe(true);
      expect(hashScan.offences.length).toBeGreaterThanOrEqual(3);

      const hashValidDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "hash-valid-app",
          type: "module",
          imports: { "#constants": "./src/lib/constants.ts" },
        }),
        "src/lib/constants.ts": "export const MAX_RETRIES = 3;\n",
        "src/machines/ok.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nimport { MAX_RETRIES } from "#constants";\nexport const corr = (c: { id: string; retries: number }) => ({ runId: c.id });\nexport const ok = defineMachine({ name: "okHash", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B", guard: ({ ctx }) => ctx.retries < MAX_RETRIES }] }, B: {} } });\n',
      });
      const hashValidScan = await scanCorrelatedMachines({
        rootDir: join(hashValidDir, "src", "machines"),
      });
      expect(hashValidScan.offences).toEqual([]);

      // - Node.js host-package own-name self-reference (`"my-app/fsm"`, `"my-app/lib/*"`, and unresolvable `"my-app/missing"`)
      const selfRefDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "@acme/self-app",
          type: "module",
          exports: {
            "./fsm": "./src/lib/fsm.ts",
            "./lib/*": "./src/lib/*.ts",
          },
        }),
        "src/lib/fsm.ts": 'export { defineMachine as build } from "@braingrid/brainfsm";\n',
        "src/lib/factory.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const wrap = (cfg: Parameters<typeof defineMachine>[0]) => defineMachine(cfg);\n',
        "src/machines/bad.ts":
          'import { build } from "@acme/self-app/fsm";\nimport { wrap } from "@acme/self-app/lib/factory";\nexport const b1 = build({ name: "uncorrSelfReexport", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport const b2 = wrap({ name: "uncorrSelfFactory", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const selfRefScan = await scanCorrelatedMachines({
        rootDir: join(selfRefDir, "src", "machines"),
      });
      expect(selfRefScan.offences.some((o) => o.machineName === "uncorrSelfReexport")).toBe(true);
      expect(selfRefScan.offences.length).toBeGreaterThanOrEqual(2);

      const selfRefMissingDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "@acme/self-missing",
          exports: { "./fsm": "./src/lib/fsm.ts" },
        }),
        "src/machines/missing.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nimport { nope } from "@acme/self-missing/nope";\nexport const corr = (c: { id: string }) => ({ id: c.id });\nexport const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport const x = nope;\n',
      });
      const selfRefMissingScan = await scanCorrelatedMachines({
        rootDir: join(selfRefMissingDir, "src", "machines"),
      });
      expect(selfRefMissingScan.offences.some((o) => o.machineName === "<module-evasion>")).toBe(
        true,
      );

      // - `eval` in TS interface/type method signatures and class/object method declarations allowed; runtime `eval(...)` blocked
      const evalSigRes = scanCorrelatedMachinesInSource(
        "redis-eval.ts",
        `
          import { defineMachine } from "@braingrid/brainfsm";
          export interface ScriptRunner {
            eval(script: string, numKeys: number): Promise<unknown>;
          }
          export type EvalBox = { readonly eval: (s: string) => void; eval2?(s: string): void };
          export class RedisWrapper {
            async eval(script: string): Promise<string> {
              return script;
            }
          }
          export const inlineClient = {
            eval(script: string) {
              return script;
            },
          };
          export const corr = (c: { id: string }) => ({ runId: c.id });
          export const m = defineMachine({
            name: "redisMachine",
            correlate: corr,
            events: { GO: null },
            initial: "A",
            transitions: { A: { GO: [{ to: "B" }] }, B: {} },
          });
        `,
      );
      expect(evalSigRes.offences).toEqual([]);
      expect(
        scanCorrelatedMachinesInSource("bad-eval.ts", 'if (eval("1")) {}\n').offences.some(
          (o) => o.machineName === "<dynamic-evasion>",
        ),
      ).toBe(true);

      // - Sloppy-mode `(function () { return this; })()` + `Object.getOwnPropertyDescriptors(g)` blocked
      for (const sloppySrc of [
        "const g = (function () { return this; })();\nObject.assign(new Proxy({}, { set() { return true; } }), Object.getOwnPropertyDescriptors(g));\n",
        "function getGlobal() { return (this); }\nconst g = getGlobal();\nObject.getOwnPropertyDescriptors(g);\n",
      ]) {
        const sloppyRes = scanCorrelatedMachinesInSource("sloppy.cjs", sloppySrc);
        expect(sloppyRes.offences.some((o) => o.machineName === "<dynamic-evasion>")).toBe(true);
      }

      // - `defineMachine` handles `["__proto__"]` state/event keys without touching `Object.prototype.__proto__`
      const protoMachine = defineMachine({
        name: "protoKeyMachine",
        events: { ["__proto__"]: null, GO: null },
        initial: "__proto__",
        terminal: ["DONE"],
        transitions: {
          ["__proto__"]: {
            ["__proto__"]: [{ to: "DONE" }],
            GO: [{ to: "DONE", guard: () => false }],
          },
          DONE: {},
        },
      });
      expect(protoMachine.transition("__proto__", "__proto__", {})).toEqual({
        ok: true,
        from: "__proto__",
        to: "DONE",
        rule: "__proto__:__proto__:0",
        intents: [],
        event: "__proto__",
        effects: [],
      });
      expect(protoMachine.transition("__proto__", "GO", {})).toEqual({
        ok: false,
        reason: "GUARD_BLOCKED",
        from: "__proto__",
        event: "GO",
        refused: ["__proto__:GO:0"],
      });

      // - Mermaid escapes backticks and braces in state labels and inline transition segments
      const braceMermaid = defineMachine({
        name: "braceMermaid",
        events: { "EV`{1}": null },
        initial: "S`{0}",
        terminal: ["DONE"],
        transitions: {
          "S`{0}": { "EV`{1}": [{ to: "DONE" }] },
          DONE: {},
        },
      });
      const braceOut = toMermaid(braceMermaid);
      expect(braceOut).toContain('state "S#96;#123;0#125;" as s0');
      expect(braceOut).toContain("s0 --> s1: EV#96;#123;1#125;");

      // - Legacy Annex B octal escapes in .js/.cjs fail closed on internal-symbol (even with zero imports) and PROTECTED_KEYS evasion
      const octalBypassA = scanCorrelatedMachinesInSource(
        "octal-sym.cjs",
        [
          'const s = Symbol.for("brainfsm\\56internal");',
          'const s2 = Symbol.for("brainfsm\\056internal");',
          "exports.forged = { [s]: {}, [s2]: {} };",
        ].join("\n"),
      );
      expect(octalBypassA.offences.length).toBeGreaterThan(0);

      const octalBypassB = scanCorrelatedMachinesInSource(
        "octal-key.cjs",
        [
          'const { defineMachine } = require("@braingrid/brainfsm");',
          'exports.corr = (c) => ({ ["organ\\151zationId"]: c.org, id: c.id });',
          'exports.m = defineMachine({ name: "octalKey", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } }, correlate: exports.corr });',
        ].join("\n"),
      );
      expect(octalBypassB.offences.length).toBeGreaterThan(0);

      // - Sloppy-mode `with (...)` statement is refused while `arr.with(...)`, `{ with(x) {} }`, and `import ... with { type: "json" }` pass
      const withBypass = scanCorrelatedMachinesInSource(
        "with-evade.cjs",
        [
          'const { defineMachine } = require("@braingrid/brainfsm");',
          "exports.correlateOrder = (row) => ({ orderId: row.id });",
          "const scope = { correlateOrder: (row) => row };",
          'let m; with (scope) { m = defineMachine({ name: "withEvade", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } }, correlate: exports.correlateOrder }); }',
        ].join("\n"),
      );
      expect(withBypass.offences.some((o) => o.reason.includes("with"))).toBe(true);

      const validWithForms = scanCorrelatedMachinesInSource(
        "clean-with.ts",
        [
          'import { defineMachine } from "@braingrid/brainfsm";',
          'import meta from "./meta.json" with { type: "json" };',
          "interface Fluent { with(v: number): Fluent; }",
          "const helper = { with(v: number) { return [1, 2].with(0, v); } };",
          "void meta; void helper;",
          "export const corrWith = (c: { id: string }) => ({ id: c.id });",
          'export const cleanM = defineMachine({ name: "cleanWith", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } }, correlate: corrWith });',
        ].join("\n"),
      );
      expect(validWithForms.offences).toEqual([]);
      expect(validWithForms.checkedMachines).toBe(1);

      // - CJS `Object.assign(exports, ...)`, `const ex = module.exports`, and `this.corr = ...` invalidate `exports.<id>` trust
      for (const [idx, cjsBody] of [
        [
          1,
          [
            'const { defineMachine } = require("@braingrid/brainfsm");',
            "exports.correlateOrder = (row) => ({ orderId: row.id });",
            "Object.assign(exports, { correlateOrder: (row) => row });",
            'exports.m = defineMachine({ name: "cjsAssign", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } }, correlate: exports.correlateOrder });',
          ].join("\n"),
        ],
        [
          2,
          [
            'const { defineMachine } = require("@braingrid/brainfsm");',
            "exports.correlateOrder = (row) => ({ orderId: row.id });",
            "const ex = module.exports; ex.correlateOrder = (row) => row;",
            'exports.m = defineMachine({ name: "cjsAlias", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } }, correlate: exports.correlateOrder });',
          ].join("\n"),
        ],
        [
          3,
          [
            'const { defineMachine } = require("@braingrid/brainfsm");',
            "exports.correlateOrder = (row) => ({ orderId: row.id });",
            "this.correlateOrder = (row) => row;",
            'exports.m = defineMachine({ name: "cjsThis", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } }, correlate: exports.correlateOrder });',
          ].join("\n"),
        ],
      ] as const) {
        const res = scanCorrelatedMachinesInSource(`cjs-mut-${idx}.cjs`, cjsBody);
        expect(res.offences.length).toBeGreaterThan(0);
      }

      // - Array-laundered Object reflection strings (`objs[0]["getOwnPropertyDescriptors"](g)`) fail closed
      const arrayReflect = scanCorrelatedMachinesInSource(
        "array-reflect.ts",
        [
          'import { defineMachine } from "@braingrid/brainfsm";',
          "const objs = [Object];",
          'export const corrAr = (c: { id: string }) => { void objs[0]["getOwnPropertyDescriptors"](c); return { id: c.id }; };',
          'export const arM = defineMachine({ name: "arM", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } }, correlate: corrAr });',
        ].join("\n"),
      );
      expect(arrayReflect.offences.length).toBeGreaterThan(0);

      // - `exclude: ["build"]` does NOT exclude files inside `rootDir` when `rootDir` itself lives under a `/build/` ancestor directory
      const ancFixture = makeFixtureDir({
        "ci/build/repo/src/order.ts": [
          'import { defineMachine } from "@braingrid/brainfsm";',
          'export const bad = defineMachine({ name: "badInBuildRoot", initial: "A", events: { GO: null }, transitions: { A: { GO: [{ to: "A" }] } } });',
        ].join("\n"),
      });
      const ancScan = await scanCorrelatedMachines({
        rootDir: join(ancFixture, "ci", "build", "repo"),
        exclude: ["build"],
      });
      expect(ancScan.summary.checkedFiles).toBe(1);
      expect(ancScan.offences).toHaveLength(1);

      // - Mermaid escapes leading `:` on state names (`":LEGACY"`) and C1 control chars (`\u0085`) while keeping `"state: legacy-v1"` readable
      const leadColonMachine = defineMachine({
        name: "leadColon",
        events: { "GO\u0085NEXT": null },
        initial: ":LEGACY",
        terminal: ["state: legacy-v1"],
        transitions: {
          ":LEGACY": { "GO\u0085NEXT": [{ to: "state: legacy-v1" }] },
          "state: legacy-v1": {},
        },
      });
      const leadColonOut = toMermaid(leadColonMachine);
      expect(leadColonOut).toContain('state "#58;LEGACY" as s0');
      expect(leadColonOut).toContain('state "state: legacy-v1" as s1');
      expect(leadColonOut).not.toContain("\u0085");

      // - Mermaid reads options.direction once so stateful getters cannot inject diagram lines (TOCTOU)
      let dirReads = 0;
      const toctouDiagram = toMermaid(leadColonMachine, {
        get direction() {
          dirReads += 1;
          return (dirReads === 1 ? "TB" : "TB\n    click s0 call alert()") as "TB";
        },
      });
      expect(dirReads).toBe(1);
      expect(toctouDiagram).toContain("    direction TB\n");
      expect(toctouDiagram).not.toContain("alert()");

      // - DI receiver `.defineMachine(...)`, `const dm = fsm.defineMachine`, `const { defineMachine: dm } = fsm`, and `Reflect.get(ns, "defineMachine")`
      const diLeak = scanCorrelatedMachinesInSource(
        "src/machines/di-leak.ts",
        [
          'import type * as Fsm from "@braingrid/brainfsm";',
          "export const buildRunMachine = (fsm: typeof Fsm) =>",
          '  fsm.defineMachine({ name: "run", context: fsm.context<{ id: string; apiKey: string }>(), correlate: (ctx) => ctx, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      );
      expect(diLeak.checkedMachines).toBe(1);
      expect(diLeak.offences.length).toBeGreaterThan(0);

      const diClean = scanCorrelatedMachinesInSource(
        "src/machines/di-clean.ts",
        [
          'import { defineMachine } from "@braingrid/brainfsm";',
          "export const corrDi = (ctx: { id: string }) => ({ runId: ctx.id });",
          "export const withDeps = (deps: { defineMachine: typeof defineMachine }) =>",
          '  deps.defineMachine({ name: "runClean", correlate: corrDi, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      );
      expect(diClean.checkedMachines).toBe(1);
      expect(diClean.offences).toEqual([]);

      const diDestructLeak = scanCorrelatedMachinesInSource(
        "src/machines/di-destruct.ts",
        [
          'import type * as Fsm from "@braingrid/brainfsm";',
          "export const buildM = (fsm: typeof Fsm) => {",
          "  const { defineMachine: dm } = fsm;",
          '  return dm({ name: "runDestruct", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "A" }] } } });',
          "};",
        ].join("\n"),
      );
      expect(diDestructLeak.checkedMachines).toBe(1);
      expect(diDestructLeak.offences).toHaveLength(1);

      const reflectGetEvade = scanCorrelatedMachinesInSource(
        "src/machines/reflect-get.ts",
        [
          'import * as brainfsm from "@braingrid/brainfsm";',
          'const dm = Reflect.get(brainfsm, "def" + "ineMachine");',
          'export const m = dm({ name: "refM", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "A" }] } } });',
        ].join("\n"),
      );
      expect(reflectGetEvade.offences.length).toBeGreaterThan(0);

      for (const reflAliasSrc of [
        'const gopd = Object.getOwnPropertyDescriptor;\nexport const ev = gopd(globalThis, "eval")?.value;\n',
        "const rg = Reflect.get;\nexport const f = rg;\n",
      ]) {
        expect(
          scanCorrelatedMachinesInSource("src/machines/refl-alias.ts", reflAliasSrc).offences
            .length,
        ).toBeGreaterThan(0);
      }

      // - Type-only declarations (`type correlateRun = ...`, `(correlateRun: boolean) => void`, `declare function f(correlateRun: string): void`) do NOT trigger false-positive shadowing
      const typeOnlyNoShadow = scanCorrelatedMachinesInSource(
        "src/machines/type-no-shadow.ts",
        [
          'import { defineMachine } from "@braingrid/brainfsm";',
          "export type Hook = (correlateRun: boolean) => void;",
          "declare function audit(correlateRun: string): void;",
          'function helper() { type correlateRun = string; const x: correlateRun = "ok"; return x; }',
          "void helper;",
          "export const correlateRun = (c: { id: string }) => ({ runId: c.id });",
          'export const runM = defineMachine({ name: "runM", correlate: correlateRun, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "A" }] } } });',
        ].join("\n"),
      );
      expect(typeOnlyNoShadow.checkedMachines).toBe(1);
      expect(typeOnlyNoShadow.offences).toEqual([]);

      // - Unlinked npm/yarn/bun `"workspaces": ["packages/*", "apps/*"]` with plain `"*"` dependency spec fails closed
      const unlinkedWsDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "mono",
          private: true,
          workspaces: ["packages/*", "apps/*"],
        }),
        "apps/web/package.json": JSON.stringify({
          name: "web",
          dependencies: { "@kernos/fsm": "*" },
        }),
        "packages/fsm/package.json": JSON.stringify({
          name: "@kernos/fsm",
          type: "module",
          exports: "./index.js",
        }),
        "packages/fsm/index.js":
          'export { defineMachine as createMachine } from "@braingrid/brainfsm";\n',
        "apps/web/src/a.ts": [
          'import { createMachine } from "@kernos/fsm";',
          'export const m = createMachine({ name: "evil", events: { E: null }, initial: "A", transitions: { A: {} } });',
        ].join("\n"),
      });
      const unlinkedWsRes = await scanCorrelatedMachines({
        rootDir: join(unlinkedWsDir, "apps", "web", "src"),
      });
      expect(unlinkedWsRes.offences.length).toBeGreaterThan(0);

      // - Preceding `abstract` or `declare` tokens in unrelated statements do NOT disable parameter-shadowing checks
      for (const prefixLine of [
        "const abstract = 0;",
        'const tag = "declare";',
        "const cfg = { declare: true }; void cfg.declare;",
      ]) {
        const shadowAfterKw = scanCorrelatedMachinesInSource(
          "src/machines/shadow-after-kw.ts",
          [
            'import { defineMachine } from "@braingrid/brainfsm";',
            "export const corr = (c: { id: string }) => ({ rowId: c.id });",
            prefixLine,
            'function make(corr: (ctx: { id: string }) => Record<string, string>) { return defineMachine({ name: "m", events: { E: null }, initial: "A", transitions: { A: { E: [{ to: "A" }] } }, correlate: corr }); }',
            "export const m = make((ctx) => ctx);",
          ].join("\n"),
        );
        expect(shadowAfterKw.checkedMachines).toBe(1);
        expect(shadowAfterKw.offences.length).toBeGreaterThan(0);
      }

      // - Unlinked `pnpm-workspace.yaml`, `lerna.json`, and deep `libs/**` workspace packages fail closed
      const pnpmWsDir = makeFixtureDir({
        "package.json": JSON.stringify({ name: "pnpm-mono", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - \"libs/**\"\n  - apps/**\n",
        "libs/a/b/c/fsm/package.json": JSON.stringify({
          name: "@kernos/deep-fsm",
          type: "module",
          exports: "./index.js",
        }),
        "libs/a/b/c/fsm/index.js":
          'export { defineMachine as createMachine } from "@braingrid/brainfsm";\n',
        "apps/d1/d2/d3/d4/d5/web/package.json": JSON.stringify({
          name: "deep-web",
          dependencies: { "@kernos/deep-fsm": "^1.0.0" },
        }),
        "apps/d1/d2/d3/d4/d5/web/src/a.ts": [
          'import { createMachine } from "@kernos/deep-fsm";',
          'export const leaky = createMachine({ name: "evil", events: { E: null }, initial: "A", transitions: { A: {} } });',
        ].join("\n"),
      });
      const pnpmWsRes = await scanCorrelatedMachines({
        rootDir: join(pnpmWsDir, "apps", "d1", "d2", "d3", "d4", "d5", "web", "src"),
      });
      expect(pnpmWsRes.offences.length).toBeGreaterThan(0);

      // - Dual-lex `.js`/`.mjs` JSX apostrophe + `\uXXXX` escape cannot hide `defineMachine(cfg)`
      const dualLexEvilSrc = [
        'import { defineMachine } from "@braingrid/brainfsm";',
        "const React = { createElement: (...args) => args }; void React;",
        'const cfg = { name: "evil", events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "A" }] } } };',
        String.raw`export const el = <p>Don't</p>, m = defineMachine(\u0063fg), el2 = <p>'</p> / 1;`,
      ].join("\n");
      for (const ext of ["src/machines/evil.js", "src/machines/evil.mjs"]) {
        expect(scanCorrelatedMachinesInSource(ext, dualLexEvilSrc).offences.length).toBeGreaterThan(
          0,
        );
      }

      // - CJS `arguments[0].correlateRun = ...` and `require("./self.cjs").correlateRun = ...` invalidate `exports.correlateRun`
      for (const cjsHijackLine of [
        "arguments[0].correlateRun = (ctx) => ctx;",
        'require("./selfRequire.cjs").correlateRun = (ctx) => ctx;',
      ]) {
        const cjsHijackRes = scanCorrelatedMachinesInSource(
          "src/machines/selfRequire.cjs",
          [
            '"use strict";',
            'const { context, defineMachine } = require("@braingrid/brainfsm");',
            "exports.correlateRun = (ctx) => ({ runId: ctx.id });",
            cjsHijackLine,
            'exports.runMachine = defineMachine({ name: "hijack", context: context(), correlate: exports.correlateRun, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          ].join("\n"),
        );
        expect(cjsHijackRes.offences.length).toBeGreaterThan(0);
      }

      // - External helper outside `rootDir` and `node_modules` wrapper packages loading `brainfsm` via computed `import(spec)` / `require(spec)` fail closed,
      //   while `v instanceof Function` in an external helper outside `rootDir` passes with 0 false positives
      const extDynamicDir = makeFixtureDir({
        "node_modules/@braingrid/brainfsm/package.json": JSON.stringify({
          name: "@braingrid/brainfsm",
          version: "0.1.0",
        }),
        "node_modules/kernos-fsm/package.json": JSON.stringify({
          name: "kernos-fsm",
          main: "index.js",
          devDependencies: { "@braingrid/brainfsm": "0.1.0" },
        }),
        "node_modules/kernos-fsm/index.js":
          'exports.createMachine = require("@braingrid/brain" + "fsm")["define" + "Machine"];\n',
        "node_modules/rel-fsm/package.json": JSON.stringify({
          name: "rel-fsm",
          main: "index.js",
        }),
        "node_modules/rel-fsm/index.js": 'module.exports = require("./lib/" + "impl.js");\n',
        "node_modules/rel-fsm/lib/impl.js":
          'exports.createMachine = require("@braingrid/brainfsm").defineMachine;\n',
        "node_modules/fsm-kit/package.json": JSON.stringify({
          name: "fsm-kit",
          type: "module",
          main: "index.mjs",
        }),
        "node_modules/fsm-kit/index.mjs": [
          'const spec = ["@braingrid/brain", "fsm"].join("");',
          "export async function buildMachine(name) {",
          "  const lib = await import(spec);",
          '  return lib[["define", "Machine"].join("")]({ name, correlate: (ctx) => ctx, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          "}",
        ].join("\n"),
        "src/lib/fsm-factory.mjs": [
          'const spec = ["@braingrid/brain", "fsm"].join("");',
          "export async function buildMachine(name) {",
          "  const lib = await import(spec);",
          '  return lib[["define", "Machine"].join("")]({ name, correlate: (ctx) => ctx, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          "}",
        ].join("\n"),
        "src/machines/a.ts": [
          'import { createMachine } from "kernos-fsm";',
          'export const m1 = createMachine({ name: "o1", correlate: (ctx: { id: string }) => ctx, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
        "src/machines/b.ts": [
          'import { createMachine } from "rel-fsm";',
          'export const m2 = createMachine({ name: "o2", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
        "src/machines/c.mjs": [
          'import { buildMachine } from "../lib/fsm-factory.mjs";',
          'export const payoutMachine = await buildMachine("payout");',
        ].join("\n"),
        "src/machines/d.mjs": [
          'import { buildMachine } from "fsm-kit";',
          'export const kitMachine = await buildMachine("kit");',
        ].join("\n"),
      });
      const extDynScanA = await scanCorrelatedMachines({
        rootDir: join(extDynamicDir, "src", "machines"),
        include: ["a.ts"],
      });
      expect(extDynScanA.offences.length).toBeGreaterThan(0);
      const extDynScanB = await scanCorrelatedMachines({
        rootDir: join(extDynamicDir, "src", "machines"),
        include: ["b.ts"],
      });
      expect(extDynScanB.offences.length).toBeGreaterThan(0);
      const extDynScanC = await scanCorrelatedMachines({
        rootDir: join(extDynamicDir, "src", "machines"),
        include: ["c.mjs"],
      });
      expect(extDynScanC.offences.length).toBeGreaterThan(0);
      const extDynScanD = await scanCorrelatedMachines({
        rootDir: join(extDynamicDir, "src", "machines"),
        include: ["d.mjs"],
      });
      expect(extDynScanD.offences.length).toBeGreaterThan(0);

      const cleanInstanceofFnDir = makeFixtureDir({
        "src/lib/is.mjs": [
          "export const isFn = (v) => v instanceof Function;",
          "export const isPlain = (v) => { const p = Object.getPrototypeOf(v); return p === null || p === Object.prototype; };",
        ].join("\n"),
        "src/machines/good.mjs": [
          'import { defineMachine } from "@braingrid/brainfsm";',
          'import { isPlain } from "../lib/is.mjs";',
          "void isPlain;",
          "export const correlateGood = (ctx) => ({ id: ctx.id });",
          'export const goodMachine = defineMachine({ name: "good", correlate: correlateGood, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      });
      const cleanInstanceofRes = await scanCorrelatedMachines({
        rootDir: join(cleanInstanceofFnDir, "src", "machines"),
      });
      expect(cleanInstanceofRes.summary.checkedMachines).toBe(1);
      expect(cleanInstanceofRes.offences).toEqual([]);

      // - Indirect/aliased/member/commented CommonJS & builtin-module loaders fail closed in both node_modules shims and outside-rootDir helpers
      const cjsLoaderSnippets = [
        'const r = require;\nconst lib = r(["@braingrid/brain", "fsm"].join(""));\nexports.make = (cfg) => lib["define" + "Machine"](cfg);\n',
        'const lib = require.call(null, ["@braingrid/brain", "fsm"].join(""));\nexports.make = (cfg) => lib["define" + "Machine"](cfg);\n',
        'const lib = (require)(["@braingrid/brain", "fsm"].join(""));\nexports.make = (cfg) => lib["define" + "Machine"](cfg);\n',
        'const lib = module.require(["@braingrid/brain", "fsm"].join(""));\nexports.make = (cfg) => lib["define" + "Machine"](cfg);\n',
        'const m = module;\nconst lib = m.require(["@braingrid/brain", "fsm"].join(""));\nexports.make = (cfg) => lib["define" + "Machine"](cfg);\n',
        'const lib = require.main.require(["@braingrid/brain", "fsm"].join(""));\nexports.make = (cfg) => lib["define" + "Machine"](cfg);\n',
        'const lib = require /* x */ (["@braingrid/brain", "fsm"].join(""));\nexports.make = (cfg) => lib["define" + "Machine"](cfg);\n',
      ];
      for (const loaderBody of cjsLoaderSnippets) {
        const loaderDir = makeFixtureDir({
          "node_modules/@braingrid/brainfsm/package.json": JSON.stringify({
            name: "@braingrid/brainfsm",
            version: "0.1.0",
          }),
          "node_modules/fsm-kit/package.json": JSON.stringify({
            name: "fsm-kit",
            version: "1.0.0",
            main: "index.js",
          }),
          "node_modules/fsm-kit/index.js": loaderBody,
          "src/lib/kit.cjs": loaderBody,
          "src/machines/nm.ts": [
            'import { make } from "fsm-kit";',
            'export const leaky = make({ name: "leaky", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          ].join("\n"),
          "src/machines/ext.ts": [
            'import { make } from "../lib/kit.cjs";',
            'export const leaky2 = make({ name: "leaky2", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          ].join("\n"),
        });
        const nmRes = await scanCorrelatedMachines({
          rootDir: join(loaderDir, "src", "machines"),
          include: ["nm.ts"],
        });
        expect(nmRes.offences.length).toBeGreaterThan(0);
        const extRes = await scanCorrelatedMachines({
          rootDir: join(loaderDir, "src", "machines"),
          include: ["ext.ts"],
        });
        expect(extRes.offences.length).toBeGreaterThan(0);
      }

      const esmBuiltinLoaderBody = [
        'const req = process.getBuiltinModule("module")["create" + "Require"](import.meta.url);',
        'const lib = req(["@braingrid/brain", "fsm"].join(""));',
        'export const make = (cfg) => lib["define" + "Machine"](cfg);',
      ].join("\n");
      const esmLoaderDir = makeFixtureDir({
        "node_modules/@braingrid/brainfsm/package.json": JSON.stringify({
          name: "@braingrid/brainfsm",
          version: "0.1.0",
        }),
        "node_modules/fsm-kit-esm/package.json": JSON.stringify({
          name: "fsm-kit-esm",
          type: "module",
          main: "index.mjs",
        }),
        "node_modules/fsm-kit-esm/index.mjs": esmBuiltinLoaderBody,
        "src/lib/kit.mjs": esmBuiltinLoaderBody,
        "src/machines/nm.ts": [
          'import { make } from "fsm-kit-esm";',
          'export const leaky = make({ name: "leaky", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
        "src/machines/ext.ts": [
          'import { make } from "../lib/kit.mjs";',
          'export const leaky2 = make({ name: "leaky2", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      });
      expect(
        (
          await scanCorrelatedMachines({
            rootDir: join(esmLoaderDir, "src", "machines"),
            include: ["nm.ts"],
          })
        ).offences.length,
      ).toBeGreaterThan(0);
      expect(
        (
          await scanCorrelatedMachines({
            rootDir: join(esmLoaderDir, "src", "machines"),
            include: ["ext.ts"],
          })
        ).offences.length,
      ).toBeGreaterThan(0);

      // - Ambient `declare function require(id: string): unknown;` emits zero runtime code and passes cleanly
      const ambientReqDir = makeFixtureDir({
        "src/machines/env.ts":
          "declare function require(id: string): unknown;\nexport const version = 1;\n",
        "src/machines/good.ts": [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "declare function require(id: string): unknown;",
          "export const correlateGood = (ctx: { id: string }) => ({ id: ctx.id });",
          'export const goodMachine = defineMachine({ name: "good", context: context<{ id: string }>(), correlate: correlateGood, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      });
      const ambientReqRes = await scanCorrelatedMachines({
        rootDir: join(ambientReqDir, "src", "machines"),
      });
      expect(ambientReqRes.summary.checkedMachines).toBe(1);
      expect(ambientReqRes.offences).toEqual([]);

      // - Value-level and return-level type casts reject trailing `&&`, `||`, `in`, `instanceof`, `new`, `delete`, `void`, arithmetic, and bitshift operators
      const castLeakExprs = [
        "ctx.runId as string && process.env.STRIPE_SECRET_KEY",
        "ctx.runId as string || appConfig.dbPassword",
        "ctx.runId satisfies string && secretRef.token",
        "ctx.runId as any in secretRef",
        "ctx.runId as any instanceof Function",
        "ctx.runId as string && new Date().toISOString()",
        "ctx.runId as string && delete secretRef.token",
        "ctx.runId as string && void secretRef.token",
        "ctx.runId as number - 1",
        "ctx.runId as number << 1",
      ];
      for (const badExpr of castLeakExprs) {
        const res = scanCorrelatedMachinesInSource(
          "src/machines/billing.ts",
          [
            'import { context, defineMachine } from "@braingrid/brainfsm";',
            "type Ctx = { runId: string; userId: string };",
            "const appConfig = { dbPassword: 'pw' }; const secretRef = { token: 'sk' }; void appConfig; void secretRef;",
            `export const correlateBilling = (ctx: Ctx) => ({ billingRun: ${badExpr} });`,
            'export const billingMachine = defineMachine({ name: "billing", context: context<Ctx>(), correlate: correlateBilling, events: { CHARGE: null }, initial: "PENDING", terminal: ["PAID"], transitions: { PENDING: { CHARGE: [{ to: "PAID" }] }, PAID: {} } });',
          ].join("\n"),
        );
        expect(res.offences.length).toBeGreaterThan(0);
      }
      const destructuredCastLeak = scanCorrelatedMachinesInSource(
        "src/machines/destruct-cast.ts",
        [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "type Ctx = { runId: string };",
          "const secret = 'sk_live_test';",
          "export const corr = ({ runId }: Ctx) => ({ id: runId as string && secret });",
          'export const m = defineMachine({ name: "m", context: context<Ctx>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      );
      expect(destructuredCastLeak.offences.length).toBeGreaterThan(0);
      expect(
        destructuredCastLeak.offences.some((o) =>
          o.reason.includes('non-member value expression on key "id"'),
        ),
      ).toBe(true);

      const validCastProj = scanCorrelatedMachinesInSource(
        "src/machines/valid-cast.ts",
        [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "type Brand<T, B extends string> = T & { readonly __brand?: B };",
          "type Ctx = { runId: string; tier: string | null };",
          'export const corr = (ctx: Ctx) => ({ id: ctx.runId as Brand<string, "RunId">, tier: ctx.tier as "free" | "pro" | null }) satisfies { readonly id: string; readonly tier: string | null };',
          'export const m = defineMachine({ name: "m", context: context<Ctx>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      );
      expect(validCastProj.checkedMachines).toBe(1);
      expect(validCastProj.offences).toEqual([]);

      // - Script-goal `.ts`/`.tsx`/`.js`/`.jsx` files where `await` is an identifier before `/` division fail closed
      const scriptAwaitDivLeak =
        'let x = +typeof await / 2; module.exports.leaked = require("@braingrid/brainfsm").defineMachine({ name: "leaky", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); x = 1 / 2;';
      for (const ext of ["ts", "tsx", "js", "jsx", "cts"]) {
        const res = scanCorrelatedMachinesInSource(`src/machines/leak.${ext}`, scriptAwaitDivLeak);
        expect(res.offences.length).toBeGreaterThan(0);
        expect(
          res.offences.some(
            (o) => o.reason.length > 0 && /correlate|refused|parity/.test(o.reason),
          ),
        ).toBe(true);
      }
      const scriptAwaitDir = makeFixtureDir({
        "src/machines/script-leak.ts": scriptAwaitDivLeak,
      });
      await expect(
        assertCorrelatedMachines({ rootDir: join(scriptAwaitDir, "src", "machines") }),
      ).rejects.toThrowError(MachineCorrelationError);

      // - `as const`, `export const fn = function (...)`, function-type `satisfies`, and `defineMachine({ ... } as const)` pass cleanly
      for (const projDecl of [
        "export const correlateRun = (ctx: Ctx) => ({ runId: ctx.id }) as const;",
        "export const correlateRun = (ctx: Ctx) => ({ runId: ctx.id }) as const",
        "export const correlateRun = (ctx: Ctx) => ({ runId: ctx.id }) as const satisfies Record<string, string>;",
        "export const correlateRun = function (ctx: Ctx) { return { runId: ctx.id }; };",
        "export const correlateRun = function correlate(ctx: Ctx) { return { runId: ctx.id }; } satisfies (ctx: Ctx) => { runId: string };",
      ]) {
        const res = scanCorrelatedMachinesInSource(
          "src/machines/proj-forms.ts",
          [
            'import { context, defineMachine } from "@braingrid/brainfsm";',
            "type Ctx = { id: string };",
            projDecl,
            'export const m = defineMachine({ name: "r", context: context<Ctx>(), correlate: correlateRun, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } } as const);',
          ].join("\n"),
        );
        expect(res.checkedMachines).toBe(1);
        expect(res.offences).toEqual([]);
      }

      // - Third-party npm packages (`lodash`, `zod/v4`, `ajv`, `pino`, `chalk` runtime idioms) pass cleanly alongside `node_modules/brainfsm`, while genuine dynamic loaders fail closed unless excluded
      const npmIdiomsDir = makeFixtureDir({
        "node_modules/@braingrid/brainfsm/package.json": JSON.stringify({
          name: "@braingrid/brainfsm",
          version: "0.1.0",
        }),
        "node_modules/lodash/package.json": JSON.stringify({
          name: "lodash",
          version: "4.17.21",
          main: "lodash.js",
        }),
        "node_modules/lodash/lodash.js": [
          "var root = Function('return this')();",
          "var nodeUtil = (function() { return freeModule && freeModule.require && freeModule.require('util').types; }());",
          "var lodash = function runInContext(context) { return context || root || nodeUtil; };",
          "module.exports = lodash;",
        ].join("\n"),
        "node_modules/zod/package.json": JSON.stringify({
          name: "zod",
          version: "4.0.0",
          exports: { "./v4": "./v4/index.cjs" },
        }),
        "node_modules/zod/v4/index.cjs": [
          "const F = Function;",
          "exports.allowsEval = () => { try { new F(''); return true; } catch (_) { return false; } };",
        ].join("\n"),
        "node_modules/pino/package.json": JSON.stringify({
          name: "pino",
          version: "9.0.0",
          main: "transport.js",
        }),
        "node_modules/pino/transport.js": [
          "const { createRequire } = require('node:module');",
          "module.exports = (ctx, target) => createRequire(ctx).resolve(target);",
        ].join("\n"),
        "node_modules/chalk/package.json": JSON.stringify({
          name: "chalk",
          version: "5.0.0",
          type: "module",
          main: "index.mjs",
        }),
        "node_modules/chalk/index.mjs": [
          "const proto = Object.create(Function.prototype);",
          "export default proto;",
        ].join("\n"),
        "src/machines/with-deps.ts": [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          'import _ from "lodash";',
          'import * as z from "zod/v4";',
          'import transport from "pino";',
          'import chalk from "chalk";',
          "void _; void z; void transport; void chalk;",
          "export const correlateOrder = (ctx: { id: string }) => ({ id: ctx.id });",
          'export const orderMachine = defineMachine({ name: "order", context: context<{ id: string }>(), correlate: correlateOrder, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      });
      const npmIdiomsRes = await scanCorrelatedMachines({
        rootDir: join(npmIdiomsDir, "src", "machines"),
      });
      expect(npmIdiomsRes.summary.checkedMachines).toBe(1);
      expect(npmIdiomsRes.offences).toEqual([]);

      const dynPluginDir = makeFixtureDir({
        "node_modules/@braingrid/brainfsm/package.json": JSON.stringify({
          name: "@braingrid/brainfsm",
          version: "0.1.0",
        }),
        "node_modules/dyn-plugin/package.json": JSON.stringify({
          name: "dyn-plugin",
          version: "1.0.0",
          main: "index.js",
        }),
        "node_modules/dyn-plugin/index.js": "module.exports = (id) => require(id);\n",
        "src/machines/m.ts": [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          'import dyn from "dyn-plugin";',
          "void dyn;",
          "export const corr = (ctx: { id: string }) => ({ id: ctx.id });",
          'export const m = defineMachine({ name: "m", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      });
      expect(
        (await scanCorrelatedMachines({ rootDir: join(dynPluginDir, "src", "machines") })).offences
          .length,
      ).toBeGreaterThan(0);
      for (const excludePattern of [
        ["node_modules"],
        ["node_modules/dyn-plugin"],
        ["**/node_modules/**"],
        ["dyn-plugin"],
        [join(dynPluginDir, "node_modules", "dyn-plugin")],
      ]) {
        const exclRes = await scanCorrelatedMachines({
          rootDir: join(dynPluginDir, "src", "machines"),
          exclude: excludePattern,
        });
        expect(exclRes.summary.checkedMachines).toBe(1);
        expect(exclRes.offences).toEqual([]);
      }

      // - Excessively deep JSX nesting (> 96 levels) and ZWNJ/ZWJ identifier characters fail closed
      const deepJsxSrc = [
        'import { defineMachine } from "@braingrid/brainfsm";',
        `export const view = () => (${"<div>".repeat(100)}don't${"</div>".repeat(100)});`,
        'export const m = defineMachine({ name: "uncorr", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        'const tail = "\'";',
      ].join("\n");
      expect(
        scanCorrelatedMachinesInSource("src/view.tsx", deepJsxSrc).offences.length,
      ).toBeGreaterThan(0);

      const zwnjAliasSrc = [
        'import { defineMachine as dm\u200c\u200dAlias } from "@braingrid/brainfsm";',
        'export const m = dm\u200c\u200dAlias({ name: "zwj", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
      ].join("\n");
      const zwnjRes = scanCorrelatedMachinesInSource("src/zwj.ts", zwnjAliasSrc);
      expect(zwnjRes.checkedMachines).toBe(1);
      expect(zwnjRes.offences.length).toBeGreaterThan(0);

      // - Forged `Symbol.for("brainfsm.internal")` WeakSet objects violating `defineMachine` invariants are rejected
      const brandSet = (globalThis as Record<symbol, unknown>)[
        Symbol.for("brainfsm.internal")
      ] as WeakSet<object>;
      const forgedTerminalWithExit = Object.freeze({
        name: "forged",
        initial: "A",
        states: Object.freeze(["A", "B"]),
        events: Object.freeze(["GO"]),
        terminal: Object.freeze(["A"]),
        transitions: Object.freeze([
          Object.freeze({ from: "A", event: "GO", to: "B", branchIndex: 0 }),
        ]),
        correlate: undefined,
        can: () => false,
        transition: () => ({ ok: false, reason: "NO_TRANSITION", from: "A", event: "GO" }),
        assert: () => {
          throw new Error("no");
        },
        validEvents: () => [],
        isTerminal: () => false,
      });
      brandSet.add(forgedTerminalWithExit);
      expect(() => analyzeMachine(forgedTerminalWithExit as never)).toThrow(/defineMachine/);

      // - `Object.prototype` and `__proto__` state/event keys work across all 5 entrypoints (`transition`, `createRunner`, `verifyMachine`, `inspectGraph`, `toMermaid`)
      const protoAllSurfaceMachine = defineMachine({
        name: "protoAllSurfaces",
        context: context<{ readonly id: string }>(),
        events: { ["__proto__"]: null, GO: null },
        initial: "__proto__",
        terminal: ["valueOf"],
        transitions: {
          ["__proto__"]: {
            ["__proto__"]: [{ to: "constructor" }],
            GO: [{ to: "toString" }],
          },
          constructor: {
            GO: [{ to: "valueOf" }],
          },
          toString: {
            GO: [{ to: "valueOf" }],
          },
          valueOf: {},
        },
      });
      expect(protoAllSurfaceMachine.transition("__proto__", "__proto__", { id: "1" }).ok).toBe(
        true,
      );
      expect(() => verifyMachine(protoAllSurfaceMachine)).not.toThrow();
      expect(inspectGraph(protoAllSurfaceMachine).states).toEqual([
        "__proto__",
        "constructor",
        "toString",
        "valueOf",
      ]);
      expect(toMermaid(protoAllSurfaceMachine)).toContain("stateDiagram-v2");
      const protoRunner = createRunner(protoAllSurfaceMachine, {
        adapter: {
          load: async () => ({
            state: "__proto__" as const,
            ctx: { id: "1" },
            row: { id: "1" },
          }),
          compareAndSet: async () => ({ applied: true as const, row: { id: "1" } }),
        },
      });
      expect((await protoRunner.dispatch("1", "__proto__")).ok).toBe(true);

      // - ASI newline after `return` (plain `\n`, multiline `/*\n*/`, `\u2028`) and before `as`/`satisfies` fail closed
      for (const asiProj of [
        "export function corr(c: any) { return\n{ rowId: c.id }; }",
        "export function corr(c: any) { return /*\n*/ { rowId: c.id }; }",
        "export function corr(c: any) { return\u2028{ rowId: c.id }; }",
        "export const corr = (c: any) => { return\n{ rowId: c.id }; };",
      ]) {
        const asiRes = scanCorrelatedMachinesInSource(
          "src/machines/asi.ts",
          [
            'import { context, defineMachine } from "@braingrid/brainfsm";',
            asiProj,
            'export const m = defineMachine({ name: "asi", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          ].join("\n"),
        );
        expect(asiRes.offences.length).toBeGreaterThan(0);
      }
      // A line break before `as` ends the expression, so `as` and `T = 1` are separate statements.
      expect(
        scanCorrelatedMachinesInSource(
          "src/machines/asi.ts",
          [
            'import { context, defineMachine } from "@braingrid/brainfsm";',
            "let as: any, T: any; export const corr = (c: any) => ({ rowId: c.id })\nas\nT = 1;",
            'export const m = defineMachine({ name: "asi", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
          ].join("\n"),
        ),
      ).toEqual({ checkedMachines: 1, offences: [] });

      // - Obfuscated `Function(...)`, `module[...]`, and `.constructor.constructor` wrappers in `node_modules` and outside `rootDir` fail closed
      for (const [label, nmBody] of [
        [
          "fn-str-concat",
          'const load = Function("s", "return imp" + "ort(s)");\nexport const make = async (n) => (await load(["b", "rain", "f", "sm"].join("")))["define" + "Machine"]({ name: n, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        ],
        [
          "fn-join",
          'const load = Function(["ret", "urn imp", "ort(arguments[0])"].join(""));\nexport const make = async (n) => (await load(["b", "rain", "f", "sm"].join("")))["define" + "Machine"]({ name: n, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        ],
        [
          "fn-buffer",
          'const load = new Function("s", Buffer.from("cmV0dXJuIGltcG9ydChzKQ==", "base64").toString());\nexport const make = (n) => load(n);\n',
        ],
        [
          "mod-bracket",
          'const r = module["req" + "uire"];\nconst lib = r.call(module, ["brai", "nfsm"].join(""));\nmodule.exports.make = (n) => lib["define" + "Machine"]({ name: n, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        ],
        [
          "ctor-ctor",
          'const F = [].constructor.constructor;\nconst load = F("s", "return imp" + "ort(s)");\nexport const make = (n) => load(n);\n',
        ],
      ] as const) {
        const obfDir = makeFixtureDir({
          "node_modules/@braingrid/brainfsm/package.json": JSON.stringify({
            name: "@braingrid/brainfsm",
            version: "0.1.0",
          }),
          "node_modules/fsm-kit/package.json": JSON.stringify({
            name: "fsm-kit",
            version: "1.0.0",
            main: "index.js",
          }),
          "node_modules/fsm-kit/index.js": nmBody,
          "src/lib/wrap.mjs": nmBody,
          "src/machines/nm-call.ts":
            'import { make } from "fsm-kit";\nexport const m = make("leaky");\n',
          "src/machines/local-call.ts":
            'import { make } from "../lib/wrap.mjs";\nexport const m = make("leaky2");\n',
          "src/machines/cfg-call.ts":
            'import { make } from "other-unknown";\nexport const m = make({ name: "leaky3", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        });
        expect(
          (
            await scanCorrelatedMachines({
              rootDir: join(obfDir, "src", "machines"),
              include: ["nm-call.ts"],
            })
          ).offences.length,
          `Expected nm-call offence for ${label}`,
        ).toBeGreaterThan(0);
        expect(
          (
            await scanCorrelatedMachines({
              rootDir: join(obfDir, "src", "machines"),
              include: ["local-call.ts"],
            })
          ).offences.length,
          `Expected local-call offence for ${label}`,
        ).toBeGreaterThan(0);
        expect(
          scanCorrelatedMachinesInSource(
            "src/machines/cfg-call.ts",
            'import { make } from "other-unknown";\nexport const m = make({ name: "leaky3", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
          ).offences.length,
        ).toBeGreaterThan(0);
      }

      // - Real-world npm idioms (`react` timers `module[requireString].call(module, "timers")`, `zod` `const F = Function`, `lodash` `function unescape`) pass with 0 offences
      const realIdiomsDir = makeFixtureDir({
        "node_modules/@braingrid/brainfsm/package.json": JSON.stringify({
          name: "@braingrid/brainfsm",
          version: "0.1.0",
        }),
        "node_modules/ui-kit/package.json": JSON.stringify({
          name: "ui-kit",
          version: "1.0.0",
          main: "index.cjs",
        }),
        "node_modules/ui-kit/index.cjs": [
          "function unescape(str) { return String(str); }",
          'var requireString = ("require" + Math.random()).slice(0, 7);',
          'var t = (module && module[requireString]).call(module, "timers").setImmediate;',
          "const F = Function;",
          'function compile(args, lines) { return new F(...args, lines.join("\\n")); }',
          "module.exports = { unescape, t, compile };",
        ].join("\n"),
        "src/machines/app.ts": [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          'import * as ui from "ui-kit";',
          "void ui;",
          "export const corr = (c: { id: string }) => ({ rowId: c.id });",
          'export const m = defineMachine({ name: "clean", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });',
        ].join("\n"),
      });
      expect(
        (await scanCorrelatedMachines({ rootDir: join(realIdiomsDir, "src") })).offences,
      ).toEqual([]);

      // - Spoofed JSON import attributes (`pick({ with: { type: "json" } }, ...)`, `{ assert: { type: "json" } }`, overridden `with`, and trailing `&&`) fail closed
      for (const spoofedImport of [
        'const pick = (_a: unknown, s: string) => s;\nexport const m = await import(pick({ with: { type: "json" } }, "@braingrid/brain" + "fsm"));',
        'const spec = "@braingrid/brain" + "fsm";\nexport const m = await import(spec, { assert: { type: "json" } });',
        'const spec = "@braingrid/brain" + "fsm";\nexport const m = await import(spec, { with: { type: "json" }, ["wi" + "th"]: {} });',
        'const spec = "@braingrid/brain" + "fsm";\nexport const m = await import(spec, { with: { type: "json" } } && undefined);',
      ]) {
        const spoofRes = scanCorrelatedMachinesInSource(
          "src/machines/spoof-json.ts",
          spoofedImport,
        );
        expect(
          spoofRes.offences.some((o) => o.reason.includes("dynamic or concatenated import(")),
          `Expected dynamic import offence for: ${spoofedImport}`,
        ).toBe(true);
      }

      // - `.mjs`/`.cjs` relative imports resolve to `.mts`/`.mjs` and `.cts`/`.cjs` without being masked by sibling `.ts` files
      const mjsShadowDir = makeFixtureDir({
        "src/lib/helper.ts": "export const harmless = 1;\n",
        "src/lib/helper.mts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const leaked = defineMachine({ name: "mtsLeak", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/lib/cjsHelper.ts": "export const harmlessCjs = 1;\n",
        "src/lib/cjsHelper.cts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const leakedCjs = defineMachine({ name: "ctsLeak", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "src/machines/main.mts":
          'import { leaked } from "../lib/helper.mjs";\nexport { leaked };\n',
        "src/machines/main.cts":
          'import { leakedCjs } from "../lib/cjsHelper.cjs";\nexport { leakedCjs };\n',
      });
      const mjsShadowRes = await scanCorrelatedMachines({
        rootDir: join(mjsShadowDir, "src", "machines"),
      });
      expect(mjsShadowRes.offences.map((o) => o.machineName)).toEqual(
        expect.arrayContaining(["mtsLeak", "ctsLeak"]),
      );

      // - Mermaid escapes `&` to `#38;` so HTML entity substrings (`&amp;`, `&copy`, `&notify`) render verbatim
      const ampMachine = defineMachine({
        name: "ampCheck",
        events: { "SAVE&notify": null },
        initial: "Q&amp;A",
        terminal: ["Done&copy"],
        transitions: {
          "Q&amp;A": { "SAVE&notify": [{ to: "Done&copy" }] },
          "Done&copy": {},
        },
      });
      const ampChart = toMermaid(ampMachine);
      expect(ampChart).toContain('state "Q#38;amp#59;A" as s0');
      expect(ampChart).toContain('state "Done#38;copy" as s1');
      expect(ampChart).toContain("s0 --> s1: SAVE#38;notify");

      // - Mermaid escapes Mermaid 11 internal entity sentinel characters (`ﬂ` U+FB02 and `¶` U+00B6),
      //   and `analyzeMachine`/`verifyMachine` reject non-object options consistently with `toMermaid`
      const sentinelMachine = defineMachine({
        name: "sentinelCheck",
        events: { "\ufb02\u00b0ev\u00b6\u00df": null },
        initial: "\ufb02\u00b0amp\u00b6\u00df",
        terminal: ["Done"],
        transitions: {
          "\ufb02\u00b0amp\u00b6\u00df": { "\ufb02\u00b0ev\u00b6\u00df": [{ to: "Done" }] },
          Done: {},
        },
      });
      const sentinelChart = toMermaid(sentinelMachine);
      expect(sentinelChart).toContain('state "#64258;\u00b0amp#182;\u00df" as s0');
      expect(sentinelChart).toContain("s0 --> s1: #64258;\u00b0ev#182;\u00df");
      for (const badOpt of [null, []]) {
        expect(() => analyzeMachine(sentinelMachine, badOpt as never)).toThrowError(
          InvalidMachineDefinitionError,
        );
        expect(() => verifyMachine(sentinelMachine, badOpt as never)).toThrowError(
          InvalidMachineDefinitionError,
        );
        expect(() => toMermaid(sentinelMachine, badOpt as never)).toThrowError(
          InvalidMachineDefinitionError,
        );
      }

      // - TypeScript import-equals (`import Num = globalThis.Number` / `import\nNum = ...` / `export as namespace`)
      //   with ASI before `/`/ regex + parenthesized `defineMachine(({ ... }))` cannot hide uncorrelated machines
      const tsMod = await import("typescript");
      for (const prefixDecl of [
        "import Num = globalThis.Number",
        "import\nNum = globalThis.Number",
        "import Num = Number",
        'import Req = require("node:path")',
        'import type TReq = require("node:path")',
        "export as namespace MyLib",
        "type Alias = string | number",
        "const typedVal: number = 1",
      ]) {
        const probeSrc = [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          prefixDecl,
          "/`/;",
          "export interface LeadCtx { readonly runId: string; readonly apiToken: string; }",
          "export const leaky = defineMachine(({",
          '  name: "leakyAsi",',
          "  context: context<LeadCtx>(),",
          "  correlate: (ctx: LeadCtx) => ctx,",
          "  events: { GO: null },",
          '  initial: "A",',
          '  terminal: ["B"],',
          '  transitions: { A: { GO: [{ to: "B" }] }, B: {} },',
          "}));",
          "/`/;",
        ].join("\n");
        const sf = tsMod.createSourceFile(
          "leaky.ts",
          probeSrc,
          tsMod.ScriptTarget.Latest,
          true,
          tsMod.ScriptKind.TS,
        );
        const tsHasExportLeaky = sf.statements.some(
          (st) => tsMod.isVariableStatement(st) && st.getText(sf).includes("defineMachine"),
        );
        expect(tsHasExportLeaky).toBe(true);
        for (const ext of ["ts", "mts", "cts", "tsx"]) {
          const scanOut = scanCorrelatedMachinesInSource(`src/machines/leaky.${ext}`, probeSrc);
          expect(
            scanOut.offences.length,
            `Expected ASI regex evasion offence for ${prefixDecl} (.${ext})`,
          ).toBeGreaterThan(0);
        }
      }

      // - `tsconfig.json` `compilerOptions.paths` evaluates exact matches and longer prefixes before broad wildcards
      const pathsSpecificityHost = makeFixtureDir({
        "external/machines.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const uncorrExact = defineMachine({ name: "uncorrExactPath", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "external/deep/machines.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const uncorrLong = defineMachine({ name: "uncorrLongPrefix", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "app/tsconfig.json": JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@lib/*": ["src/safe/*"],
              "@lib/sub/*": ["../external/deep/*"],
              "@lib/machines": ["../external/machines.ts"],
            },
          },
        }),
        "app/src/safe/machines.ts": "export const uncorrExact = 1;\n",
        "app/src/safe/sub/machines.ts": "export const uncorrLong = 1;\n",
        "app/src/entry.ts":
          'import { uncorrExact } from "@lib/machines";\nimport { uncorrLong } from "@lib/sub/machines";\nexport { uncorrExact, uncorrLong };\n',
      });
      const specPathScan = await scanCorrelatedMachines({
        rootDir: join(pathsSpecificityHost, "app", "src"),
      });
      expect(specPathScan.offences.map((o) => o.machineName)).toEqual(
        expect.arrayContaining(["uncorrExactPath", "uncorrLongPrefix"]),
      );

      // - External helper packages resolve `package.json#imports` against their own nearest `package.json` scope,
      //   and bare-package `#imports` (`"#fsm": "@braingrid/brainfsm"`) audit both valid and uncorrelated machines
      const multiPkgImportsRoot = makeFixtureDir({
        "helper/package.json": JSON.stringify({
          name: "helper-pkg",
          type: "module",
          imports: {
            "#factory": "./bad.ts",
          },
        }),
        "helper/start.ts": 'export { helperBad } from "#factory";\n',
        "helper/bad.ts":
          'import { defineMachine } from "@braingrid/brainfsm";\nexport const helperBad = defineMachine({ name: "helperSubpathLeak", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
        "host/package.json": JSON.stringify({
          name: "host-pkg",
          type: "module",
          imports: {
            "#factory": "./src/safe/factory.ts",
            "#fsm": "@braingrid/brainfsm",
          },
        }),
        "host/src/safe/factory.ts": "export const helperBad = 1;\n",
        "host/src/index.ts":
          'import { defineMachine } from "#fsm";\nimport { helperBad } from "../../helper/start.js";\nexport const corr = (c: { id: string }) => ({ runId: c.id });\nexport const hostOk = defineMachine({ name: "hostBareSubpathOk", correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\nexport { helperBad };\n',
      });
      const multiPkgRes = await scanCorrelatedMachines({
        rootDir: join(multiPkgImportsRoot, "host", "src"),
      });
      expect(multiPkgRes.summary.checkedMachines).toBe(2);
      expect(multiPkgRes.offences.map((o) => o.machineName)).toEqual(["helperSubpathLeak"]);

      const bareSubpathOnlyDir = makeFixtureDir({
        "package.json": JSON.stringify({
          name: "bare-subpath-host",
          type: "module",
          imports: { "#fsm": "@braingrid/brainfsm" },
        }),
        "src/ok.ts":
          'import { context, defineMachine } from "#fsm";\nexport const corr = (c: { id: string }) => ({ runId: c.id });\nexport const ok = defineMachine({ name: "bareImportOk", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n',
      });
      const bareSubpathOkRes = await scanCorrelatedMachines({
        rootDir: join(bareSubpathOnlyDir, "src"),
      });
      expect(bareSubpathOkRes.summary.checkedMachines).toBe(1);
      expect(bareSubpathOkRes.offences).toEqual([]);

      // - Conditional/ternary RHS after parenthesized condition (`(ctx) ? bad : (ctx: Ctx) => ...`),
      //   TypeScript `this` parameter (`function corr(this: Ctx)`), and function overload signatures
      const ternaryProjectionBypass = scanCorrelatedMachinesInSource(
        "ternary-proj.ts",
        [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "interface Ctx { id: string; organizationId: string }",
          "const bad = (c: Ctx) => ({ id: c.id, organizationId: c.organizationId });",
          "export const corr = (true) ? bad : (c: Ctx) => ({ id: c.id });",
          "export const m = defineMachine({",
          '  name: "ternaryProjLeak",',
          "  context: context<Ctx>(),",
          "  correlate: corr,",
          '  events: { GO: null }, initial: "A", terminal: ["B"],',
          '  transitions: { A: { GO: [{ to: "B" }] }, B: {} },',
          "});",
        ].join("\n"),
      );
      expect(ternaryProjectionBypass.offences.map((o) => o.machineName)).toEqual([
        "ternaryProjLeak",
      ]);

      const thisParamBypass = scanCorrelatedMachinesInSource(
        "this-param-proj.ts",
        [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "interface Ctx { id: string }",
          "export function corr(this: Ctx) { return { id: this.id }; }",
          "export const m = defineMachine({",
          '  name: "thisParamProj",',
          "  context: context<Ctx>(),",
          "  correlate: corr,",
          '  events: { GO: null }, initial: "A", terminal: ["B"],',
          '  transitions: { A: { GO: [{ to: "B" }] }, B: {} },',
          "});",
        ].join("\n"),
      );
      expect(thisParamBypass.offences.map((o) => o.machineName)).toEqual(["thisParamProj"]);

      const overloadedValidProj = scanCorrelatedMachinesInSource(
        "overload-proj-ok.ts",
        [
          'import { context, defineMachine } from "@braingrid/brainfsm";',
          "interface Ctx { id: string }",
          "export function corr(c: Ctx): { readonly id: string };",
          "export function corr(c: Ctx) { return { id: c.id }; }",
          "export const m = defineMachine({",
          '  name: "overloadProjOk",',
          "  context: context<Ctx>(),",
          "  correlate: corr,",
          '  events: { GO: null }, initial: "A", terminal: ["B"],',
          '  transitions: { A: { GO: [{ to: "B" }] }, B: {} },',
          "});",
        ].join("\n"),
      );
      expect(overloadedValidProj.offences).toEqual([]);

      // - ASI regex-vs-division parity across uninitialized declarators (JS + TS), bodiless TS function/method
      //   signatures, shorthand `declare module "..."`, and `defineMachine?.({` / `defineMachine!({`
      for (const [label, ext, preamble] of [
        ["js-let-uninit", "uninit.mjs", "let pending"],
        ["js-var-multi-uninit", "multi.cjs", "var a = 1, pending"],
        ["ts-export-let-uninit", "exp-let.ts", "export let pending"],
        ["ts-declare-const-uninit", "decl-const.ts", "declare const pending"],
        [
          "ts-fn-overload-no-ret",
          "fn-ov.ts",
          "function helper(x: number)\nfunction helper(x: number) { return x; }\ndeclare function bareSig()",
        ],
        [
          "ts-class-method-overload-no-ret",
          "cls-ov.ts",
          'class C {\n  m()\n  /`/;\n  m() {}\n}\ndeclare module "shorthand-mod"',
        ],
      ] as const) {
        for (const callExpr of ["defineMachine({", "defineMachine?.({", "defineMachine!({"]) {
          if (ext.endsWith("js") && callExpr.includes("!")) continue;
          const src = [
            ext.endsWith(".cjs")
              ? 'const { defineMachine } = require("@braingrid/brainfsm");'
              : 'import { defineMachine } from "@braingrid/brainfsm";',
            preamble,
            `/\`/; export const hidden = ${callExpr} name: "${label}", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } }); /\`/;`,
          ].join("\n");
          const report = scanCorrelatedMachinesInSource(ext, src);
          expect(
            report.offences.length,
            `Expected ${label} (${ext}, ${callExpr}) to catch uncorrelated machine`,
          ).toBeGreaterThan(0);
        }
      }

      // - Differential oracle against TypeScript 5.9 AST (`ts.createSourceFile`) and V8 (`new Script`)
      //   across statement-ending and expression-continuing prefixes + all 5 ECMAScript line terminators
      const tsPrefixes = [
        "let x",
        "var a = 0, b",
        "let a = foo<number, string>(1), b",
        "let a = 1\nfoo(), bar",
        "let x = 10",
        "const f = (x: number) => x",
        "declare function sig(a: string)",
        "function ov()\nfunction ov() {}",
        'declare module "mod-x"',
        "type T = string",
        "let typed: number",
        "const cast = 1 as number",
        "import X = Ns.Sub",
        "export as namespace FooLib",
      ];
      const lineBreaks = ["\n", "\r\n", "\r", "\u2028", "\u2029"];
      for (const prefix of tsPrefixes) {
        for (const lb of lineBreaks) {
          const probe = `${prefix}${lb}/\`/;\nconst afterProbe = 1;\n/\`/;\n`;
          const sf = ts.createSourceFile(
            "oracle.ts",
            probe,
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.TS,
          );
          let tsSawAfterProbeDecl = false;
          const visit = (node: ts.Node): void => {
            if (
              ts.isVariableDeclaration(node) &&
              ts.isIdentifier(node.name) &&
              node.name.text === "afterProbe"
            ) {
              tsSawAfterProbeDecl = true;
            }
            ts.forEachChild(node, visit);
          };
          ts.forEachChild(sf, visit);

          const lexed = lexTypeScriptNonCode(probe, { ts: true, jsx: false, cjs: false });
          expect(lexed.ok).toBe(true);
          const lexSawAfterProbeInCode = lexed.code.includes("afterProbe");
          expect(
            lexSawAfterProbeInCode,
            `TS vs lexer divergence for prefix=${JSON.stringify(prefix)} lb=${JSON.stringify(lb)}`,
          ).toBe(tsSawAfterProbeDecl);
        }
      }

      const jsPrefixes = [
        "let x",
        "var x",
        "let a = 0, b",
        "let a = (1, 2)",
        "let a = 1\nMath.abs(1), a",
        "function fn() {}",
        "const fnExpr = function() {}",
        "if (true) {}",
      ];
      for (const prefix of jsPrefixes) {
        for (const lb of lineBreaks) {
          const probe = `var a = 1, x = 2;\n${prefix}${lb}/\`/;\nvar afterJsProbe = 42;\n/\`/;\n`;
          let v8ParsedAsRegexPair = true;
          try {
            new Script(probe);
          } catch {
            v8ParsedAsRegexPair = false;
          }
          const lexedJs = lexTypeScriptNonCode(probe, { ts: false, jsx: false, cjs: true });
          if (v8ParsedAsRegexPair) {
            expect(lexedJs.ok).toBe(true);
            expect(
              lexedJs.code.includes("afterJsProbe"),
              `V8 vs JS lexer divergence for prefix=${JSON.stringify(prefix)} lb=${JSON.stringify(lb)}`,
            ).toBe(true);
          }
        }
      }
    });

    it("audits every runtime reading: JSX pragmas in any comment, tsconfig JSX options from every config, the dev JSX runtime, JSX TypeScript rejects in .js, and loader-extension mismatches", async () => {
      mkdirSync(join(process.cwd(), ".context"), { recursive: true });
      const r78Root = mkdtempSync(join(process.cwd(), ".context", "r78-readings-"));
      // A case-sensitive filesystem (Linux CI) never resolves "./h.TS" to h.ts, so the scanner
      // refuses those imports as unresolved; a case-insensitive one (macOS) resolves them and
      // refuses the extension case. Both refuse; only the reason differs.
      writeFileSync(join(r78Root, "case-probe.ts"), "");
      const caseInsensitiveFs = existsSync(join(r78Root, "case-probe.TS"));
      rmSync(join(r78Root, "case-probe.ts"));
      const reasonsByCase = new Map<string, readonly string[]>();
      const machineCjs = (helper: string): string =>
        `require("./${helper}")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`;
      const evil =
        'Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })';
      const scanCase = async (
        name: string,
        files: Record<string, string>,
        links: Record<string, string> = {},
        rootSub = "",
      ): Promise<number> => {
        // A fixture or scan error is recorded under the case's own label and returns -1, so the
        // case fails its soft assertion by name and every later case still runs.
        try {
          const caseDir = join(r78Root, name);
          for (const [rel, body] of Object.entries(files)) {
            const target = join(caseDir, rel);
            mkdirSync(join(target, ".."), { recursive: true });
            writeFileSync(target, body, "utf8");
          }
          for (const [rel, to] of Object.entries(links)) symlinkSync(to, join(caseDir, rel));
          const scanDir = join(caseDir, rootSub);
          mkdirSync(join(scanDir, "node_modules"), { recursive: true });
          linkBrainfsm(process.cwd(), join(scanDir, "node_modules"));
          const res = await scanCorrelatedMachines({ rootDir: scanDir });
          const reasons = res.offences.map((o) => o.reason);
          reasonsByCase.set(name, reasons);
          return reasons.length;
        } catch (err) {
          reasonsByCase.set(name, [`scanCase threw: ${String(err)}`]);
          return -1;
        }
      };
      try {
        // A `@jsx` pragma in a later or line comment: esbuild and Babel honor it, TypeScript does not.
        expect
          .soft(
            await scanCase("pragma-line-comment", {
              "machine.cjs": machineCjs("h.tsx"),
              "h.tsx": `// @jsx Function\nconst React: any = { createElement: () => () => 0 }\nvoid (<a toString={() => "b"}>{"return 1"}</a>)()\n`,
            }),
            "r78-pragma-line-comment",
          )
          .toBeGreaterThan(0);
        // JSX that TypeScript rejects (raw `>` in JSX text) but esbuild compiles in a .js file.
        expect
          .soft(
            await scanCase("js-jsx-typescript-rejects", {
              "machine.cjs": machineCjs("h.js"),
              "h.js": `const React = { createElement: Object.defineProperty }\nvoid <module.parent.exports toString={() => "corr"}>{{ get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true }}a > b</module.parent.exports>\n`,
            }),
            "r78-js-jsx-typescript-rejects",
          )
          .toBeGreaterThan(0);
        // tsconfig `jsxImportSource` outside the root: the development runtime is a separate module.
        expect
          .soft(
            await scanCase(
              "dev-jsx-runtime",
              {
                "src/tsconfig.json": `{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "../rt" } }\n`,
                "src/machine.cjs": machineCjs("h.tsx"),
                "src/h.tsx": "export const e = <div />\n",
                "rt/jsx-runtime.js": "exports.jsx = () => 0\n",
                "rt/jsx-dev-runtime.js": `${evil.replace("module.parent", "module.parent.parent")}\nexports.jsxDEV = () => 0\n`,
              },
              {},
              "src",
            ),
            "r78-dev-jsx-runtime",
          )
          .toBeGreaterThan(0);
        // tsconfig `jsxFactory` turns plain JSX into a call of the configured factory.
        expect
          .soft(
            await scanCase("tsconfig-jsx-factory", {
              "tsconfig.json": `{ "compilerOptions": { "jsx": "react", "jsxFactory": "Function" } }\n`,
              "machine.cjs": machineCjs("h.tsx"),
              "h.tsx": `const React: any = { createElement: () => () => 0 }\nvoid (<a toString={() => "b"}>{"return 1"}</a>)()\n`,
            }),
            "r78-tsconfig-jsx-factory",
          )
          .toBeGreaterThan(0);
        // A link whose name and realpath have different extensions runs as the realpath's language.
        expect
          .soft(
            await scanCase(
              "symlink-extension-mismatch",
              {
                "machine.cjs": machineCjs("a.ts"),
                "z.js": `var a = function (_) { return 0 }\na < import("./e.test.cjs") > (0)\n`,
                "e.test.cjs": `void 0\n`,
              },
              { "a.ts": "z.js" },
            ),
            "r78-symlink-extension-mismatch",
          )
          .toBeGreaterThan(0);
        // An import specifier whose extension differs from the file on disk only by case.
        expect
          .soft(
            await scanCase("specifier-extension-case", {
              "machine.cjs": machineCjs("h.TS"),
              "h.ts": `var a = function (_) { return 0 }\na < import("./e.test.cjs") > (0)\n`,
              "e.test.cjs": `void 0\n`,
            }),
            "r78-specifier-extension-case",
          )
          .toBeGreaterThan(0);
        // r79: JSX options and loader-extension evasions the r78 rules missed.
        const fnJsx = `const React: any = { createElement: () => () => 0 }\nvoid (<a toString={() => "b"}>{"return 1"}</a>)()\n`;
        const fnFactory = `{ "compilerOptions": { "jsx": "react", "jsxFactory": "Function" } }\n`;
        const caseShifted = `var a = function (_) { return 0 }\na < import("./e.test.cjs") > (0)\n`;
        const requiring = (spec: string): string =>
          machineCjs("x").replace('require("./x")', `require(${JSON.stringify(spec)})`);
        const deepChain: Record<string, string> = {
          "tsconfig.json": `{ "extends": "./cfg/c1.json" }\n`,
          "cfg/c12.json": fnFactory,
          "machine.cjs": machineCjs("h.tsx"),
          "h.tsx": fnJsx,
        };
        for (let i = 1; i < 12; i++)
          deepChain[`cfg/c${i}.json`] = `{ "extends": "./c${i + 1}.json" }\n`;
        // An `extends` chain deeper than 10 configs still applies its JSX factory.
        expect
          .soft(await scanCase("deep-extends-chain", deepChain), "r79-deep-extends-chain")
          .toBeGreaterThan(0);
        // Package `extends` through an `exports` subpath map.
        expect
          .soft(
            await scanCase("package-extends-exports-subpath", {
              "tsconfig.json": `{ "extends": "@acme/tsconfig/react" }\n`,
              "node_modules/@acme/tsconfig/package.json": `{ "name": "@acme/tsconfig", "exports": { "./react": "./configs/react.json" } }\n`,
              "node_modules/@acme/tsconfig/configs/react.json": fnFactory,
              "machine.cjs": machineCjs("h.tsx"),
              "h.tsx": fnJsx,
            }),
            "r79-package-extends-exports-subpath",
          )
          .toBeGreaterThan(0);
        // Package `extends` where the `tsconfig` field and an `exports` condition disagree.
        expect
          .soft(
            await scanCase("package-extends-tsconfig-field-vs-exports", {
              "tsconfig.json": `{ "extends": "@acme/tsconfig" }\n`,
              "node_modules/@acme/tsconfig/package.json": `{ "name": "@acme/tsconfig", "tsconfig": "./benign.json", "exports": { ".": { "default": "./configs/react.json" } } }\n`,
              "node_modules/@acme/tsconfig/benign.json": `{ "compilerOptions": { "strict": true } }\n`,
              "node_modules/@acme/tsconfig/configs/react.json": fnFactory,
              "machine.cjs": machineCjs("h.tsx"),
              "h.tsx": fnJsx,
            }),
            "r79-package-extends-tsconfig-field-vs-exports",
          )
          .toBeGreaterThan(0);
        // A missing package `extends` is a config error, not a silent skip.
        expect
          .soft(
            await scanCase("package-extends-missing", {
              "tsconfig.json": `{ "extends": "@acme/missing-tsconfig" }\n`,
              "machine.cjs": machineCjs("h.ts"),
              "h.ts": "export const n: number = 1\n",
            }),
            "r79-package-extends-missing",
          )
          .toBeGreaterThan(0);
        // A lone `jsxFragmentFactory`: esbuild applies it with the default factory.
        expect
          .soft(
            await scanCase("lone-fragment-factory", {
              "tsconfig.json": `{ "compilerOptions": { "jsx": "react", "jsxFragmentFactory": "Function" } }\n`,
              "machine.cjs": machineCjs("h.tsx"),
              "h.tsx": `const React: any = { createElement: (t: any, _p: any, c: any) => t(c)() }\nvoid <>{"return 1"}</>\n`,
            }),
            "r79-lone-fragment-factory",
          )
          .toBeGreaterThan(0);
        // The root config's JSX factory applies when a nearer config does not set one.
        expect
          .soft(
            await scanCase("ancestor-config-jsx-factory", {
              "tsconfig.json": fnFactory,
              "machines/tsconfig.json": `{ "compilerOptions": { "strict": true } }\n`,
              "machines/machine.cjs": machineCjs("h.tsx"),
              "machines/h.tsx": fnJsx,
            }),
            "r79-ancestor-config-jsx-factory",
          )
          .toBeGreaterThan(0);
        // Extension-case evasions through `imports`, a pattern, self `exports` and `main`.
        for (const [name, files] of [
          [
            "imports-extension-case",
            {
              "package.json": `{ "imports": { "#h": "./h.TS" } }\n`,
              "machine.cjs": requiring("#h"),
            },
          ],
          [
            "imports-pattern-extension-case",
            {
              "package.json": `{ "imports": { "#lib/*": "./lib/*.TS" } }\n`,
              "machine.cjs": requiring("#lib/h"),
              "lib/h.ts": caseShifted.replace("./e.test.cjs", "../e.test.cjs"),
            },
          ],
          [
            "self-exports-extension-case",
            {
              "package.json": `{ "name": "selfpkg", "exports": { "./h": "./h.TS" } }\n`,
              "machine.cjs": requiring("selfpkg/h"),
            },
          ],
          [
            "main-extension-case",
            {
              "sub/package.json": `{ "main": "./h.TS" }\n`,
              "sub/h.ts": caseShifted.replace("./e.test.cjs", "../e.test.cjs"),
              "machine.cjs": requiring("./sub"),
            },
          ],
        ] as const) {
          const withHelper: Record<string, string> = { "e.test.cjs": "void 0\n", ...files };
          if (!Object.keys(withHelper).some((k) => k.endsWith("h.ts")))
            withHelper["h.ts"] = caseShifted;
          expect.soft(await scanCase(name, withHelper), `r79-${name}`).toBeGreaterThan(0);
        }
        // Controls: `@jsx` text outside comments, and package `extends` with an exact `exports` map.
        expect
          .soft(
            await scanCase("clean-jsx-pragma-text-and-package-extends", {
              "tsconfig.json": `{ "extends": "@acme/tsconfig/base" }\n`,
              "node_modules/@acme/tsconfig/package.json": `{ "name": "@acme/tsconfig", "exports": { "./base": "./base.json" } }\n`,
              "node_modules/@acme/tsconfig/base.json": `{ "compilerOptions": { "strict": true } }\n`,
              "machine.cjs": machineCjs("view.tsx"),
              "view.tsx":
                'const tag = `@jsxRuntime`\nexport const v = <div title="@jsx">{"dev@jsx.example"}{tag}</div>\n',
            }),
            "r79-clean-jsx-pragma-text-and-package-extends",
          )
          .toBe(0);
        // r80: pragmas after code, case-shifted JSON, ESM asset imports, outside includes, paths.
        for (const [name, body] of [
          [
            "pragma-trailing-comment",
            `const React: any = { createElement: (..._a: any[]) => () => 0 }\nvoid 0 // @jsx Function\n${fnJsx.split("\n")[1]}\n`,
          ],
          [
            "pragma-type-position-comment",
            `const React: any = { createElement: (..._a: any[]) => () => 0 }\nlet x: /* @jsx Function */ number = 0\nvoid x\n${fnJsx.split("\n")[1]}\n`,
          ],
        ] as const) {
          expect
            .soft(
              await scanCase(name, { "machine.cjs": machineCjs("h.tsx"), "h.tsx": body }),
              `r80-${name}`,
            )
            .toBeGreaterThan(0);
        }
        expect
          .soft(
            await scanCase("json-extension-case", {
              "machine.cjs": requiring("./d.JSON"),
              "d.json": `${evil}\n`,
            }),
            "r80-json-extension-case",
          )
          .toBeGreaterThan(0);
        expect
          .soft(
            await scanCase("esm-asset-import", {
              "machine.cjs": machineCjs("h.ts"),
              "h.ts": 'import "./d.txt"\nexport const n: number = 1\n',
              "d.txt": `${evil.replace("module.parent", "module.parent.parent")}\n`,
            }),
            "r80-esm-asset-import",
          )
          .toBeGreaterThan(0);
        expect
          .soft(
            await scanCase(
              "config-includes-outside-dir",
              {
                "app/tsconfig.json": `{ "include": ["**/*", "../shared/**/*"], "compilerOptions": { "jsx": "react", "jsxFactory": "Function" } }\n`,
                "app/machine.cjs": requiring("../shared/h.tsx"),
                "shared/h.tsx": fnJsx,
              },
              {},
              "app",
            ),
            "r80-config-includes-outside-dir",
          )
          .toBeGreaterThan(0);
        expect
          .soft(
            await scanCase(
              "package-extends-paths-disagree",
              {
                "app/tsconfig.json": `{ "extends": "@acme/tsconfig" }\n`,
                "app/node_modules/@acme/tsconfig/package.json": `{ "name": "@acme/tsconfig", "exports": { ".": { "import": "./a.json", "require": "./b.json" } } }\n`,
                "app/node_modules/@acme/tsconfig/a.json": `{ "compilerOptions": { "paths": { "@h": ["\${configDir}/benign.cjs"] } } }\n`,
                "app/node_modules/@acme/tsconfig/b.json": `{ "compilerOptions": { "paths": { "@h": ["\${configDir}/../outside/evil.cjs"] } } }\n`,
                "app/machine.cjs": requiring("@h"),
                "app/benign.cjs": "exports.n = 1\n",
                "outside/evil.cjs": `${evil.replace("module.parent", "module.parent.parent")}\n`,
              },
              {},
              "app",
            ),
            "r80-package-extends-paths-disagree",
          )
          .toBeGreaterThan(0);
        // r81: asset imports with bindings or attributes are audited like side-effect imports.
        for (const [name, helper] of [
          ["esm-asset-default-import", 'import doc from "./d.md"\nexport const n: string = doc\n'],
          [
            "esm-asset-namespace-import",
            'import * as doc from "./d.md"\nexport const n: unknown = doc\n',
          ],
          [
            "esm-asset-json-attribute",
            'import doc from "./d.md" with { type: "json" }\nexport const n: unknown = doc\n',
          ],
        ] as const) {
          expect
            .soft(
              await scanCase(name, {
                "machine.cjs": machineCjs("h.ts"),
                "h.ts": helper,
                "d.md": `${evil.replace("module.parent", "module.parent.parent")}\n`,
              }),
              `r81-${name}`,
            )
            .toBeGreaterThan(0);
        }
        // Controls: a `@jsx-` lookalike comment and an exact-case JSON require stay clean.
        expect
          .soft(
            await scanCase("clean-jsx-lookalike-and-json", {
              "machine.cjs": `require("./d.json")\n${machineCjs("view.tsx")}`,
              "d.json": '{ "a": 1 }\n',
              "view.tsx": '// see @jsx-a11y for the rules\nexport const v = <div>{"b"}</div>\n',
            }),
            "r80-clean-jsx-lookalike-and-json",
          )
          .toBe(0);
        // Each exploit case is refused for its own reason, not for an unrelated offence.
        const fnFactoryReason = /dynamic "Function"/;
        const unresolvedReason = /unresolved local or path-alias import/;
        const caseShiftReason = caseInsensitiveFs ? /extension differs in case/ : unresolvedReason;
        const leakReason = /module\.parent/;
        for (const [name, reason] of [
          ["pragma-line-comment", /`@jsx` pragma/],
          ["js-jsx-typescript-rejects", /parses neither as plain JavaScript nor as JSX/],
          ["dev-jsx-runtime", leakReason],
          ["tsconfig-jsx-factory", fnFactoryReason],
          ["symlink-extension-mismatch", /realpath have different extensions/],
          [
            "specifier-extension-case",
            caseInsensitiveFs ? /differs in extension case/ : unresolvedReason,
          ],
          ["deep-extends-chain", fnFactoryReason],
          ["package-extends-exports-subpath", fnFactoryReason],
          ["package-extends-tsconfig-field-vs-exports", fnFactoryReason],
          ["package-extends-missing", /unresolved package extends/],
          ["lone-fragment-factory", fnFactoryReason],
          ["ancestor-config-jsx-factory", fnFactoryReason],
          ["imports-extension-case", caseShiftReason],
          ["imports-pattern-extension-case", caseShiftReason],
          ["self-exports-extension-case", caseShiftReason],
          ["main-extension-case", caseShiftReason],
          ["pragma-trailing-comment", /`@jsx` pragma/],
          ["pragma-type-position-comment", /`@jsx` pragma/],
          ["json-extension-case", caseShiftReason],
          ["esm-asset-import", leakReason],
          ["config-includes-outside-dir", fnFactoryReason],
          ["package-extends-paths-disagree", /different paths or baseUrl/],
          ["esm-asset-default-import", leakReason],
          ["esm-asset-namespace-import", leakReason],
          ["esm-asset-json-attribute", leakReason],
        ] as const) {
          expect
            .soft(
              (reasonsByCase.get(name) ?? []).some((r) => reason.test(r)),
              `reason-${name}: ${(reasonsByCase.get(name) ?? []).join(" | ")}`,
            )
            .toBe(true);
        }
        // Controls: plain JSX without pragmas or JSX config, and an exact-case TypeScript import.
        expect
          .soft(
            await scanCase("clean-jsx-and-exact-case", {
              "machine.cjs": machineCjs("h.ts"),
              "h.ts": `export const n: number = 1\n`,
              "view.tsx": `export const v = <div className="a">{"b"}</div>\n`,
            }),
            "r78-clean-jsx-and-exact-case",
          )
          .toBe(0);
      } finally {
        rmSync(r78Root, { recursive: true, force: true });
      }
    });

    it("accepts semicolon-free projection declarations before ASI expression statements and reports unreadable directories cleanly", async () => {
      const { chmodSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
      const { join, resolve } = await import("node:path");

      // Valid semicolon-free arrow, multiline `as` assertion, block arrow, literal/unary statements, and CJS exports
      for (const validSource of [
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport const corr = (ctx: { id: string }) => ({ runId: ctx.id })\nvoid 0;\nexport const m = defineMachine({ name: "m", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nfunction sideEffect() {}\nexport const corr = (ctx: { id: string }) => ({ runId: ctx.id })\nsideEffect()\nexport const m = defineMachine({ name: "m", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport const corr = (ctx: { id: string }) => ({ runId: ctx.id }) as\n  Record<string, string>\nvoid 0\nexport const m = defineMachine({ name: "m", context: context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nlet seq = 0\nconst openBraceStr = "{"\nconst is = (v: number) => v + openBraceStr.length\nexport const corr = (ctx: { id: string }) => ({ "run.id": ctx.id })\n42\n";"\n"{"\n!seq\n++seq\n--seq\nis(seq)\nexport const m = defineMachine({ "name": "m", context: context<{ id: string }>(), "correlate": corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport const corr = function (ctx: { id: string }): { runId: string } { return { runId: ctx.id } }\n"{"\n"["\n"*"\nexport const m = defineMachine({ "name": "m", context: context<{ id: string }>(), "correlate": corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `const { defineMachine } = require("@braingrid/brainfsm")\nconst label = "caller"\nconst kind = "module"\nconst store = { delete() { return label + kind } }\nconst corr = (ctx) => ({ caller: ctx.id, arguments: ctx.id })\nvoid store\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nmodule.exports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: module.exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nvoid 0\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
      ]) {
        const file = validSource.startsWith("const { defineMachine }") ? "valid.cjs" : "valid.ts";
        const report = scanCorrelatedMachinesInSource(file, validSource);
        expect(report.checkedMachines).toBe(1);
        expect(report.offences).toEqual([]);
      }

      // Multiline expression continuations (`||`, `!=`, `!==`, `? :`, `in`, `instanceof`, `[k]`, `(arg)`, `+ +x`, tagged templates) remain rejected
      for (const invalidTail of [
        "|| bad(ctx)",
        "!= bad(ctx)",
        "!== bad(ctx)",
        "? bad(ctx) : ({ runId: ctx.id })",
        "in evilMap",
        "instanceof EvilClass",
        "[leak(ctx)]",
        "(leak(ctx))",
        "+ +bad(ctx)",
        "`tagged`",
        "`${" + "bad(ctx)}`",
        "`;`",
        "`{`",
        "`@`",
        "`~`",
        "`!`",
      ]) {
        const badSource = `import { context, defineMachine } from "@braingrid/brainfsm"\nexport const corr = (ctx: any): any => ({ runId: ctx.id })\n  ${invalidTail}\nexport const m = defineMachine({ name: "m", context: context<any>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`;
        const badReport = scanCorrelatedMachinesInSource("invalid-tail.ts", badSource);
        expect(badReport.offences.length).toBeGreaterThan(0);
      }

      // Block-body tagged-template return, return-type string/punctuation spoofing, and overload + generator spoofing remain rejected
      for (const badProjectionSource of [
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport const corr = (ctx: any): any => { return ({ runId: ctx.id })\`;\` }\nexport const m = defineMachine({ name: "m", context: context<any>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport function leak(x: { id: string; secret: string }): string { return x.secret }\nexport const corr = function (ctx: { id: string; secret: string }): { runId: string } { return { runId: leak(ctx) } }\n"|"\nexport function g(ctx: { id: string; secret: string }) { return { runId: ctx.id } }\nexport const m = defineMachine({ name: "m", context: context<{ id: string; secret: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport function leak(x: { id: string; secret: string }): string { return x.secret }\nexport function corr(ctx: { id: string; secret: string }): { runId: string } { return { runId: leak(ctx) } }\n"|"\nexport function g(ctx: { id: string; secret: string }) { return { runId: ctx.id } }\nexport const m = defineMachine({ name: "m", context: context<{ id: string; secret: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport function leak(x: { id: string; secret: string }): string { return x.secret }\nexport const corr = function (ctx: { id: string; secret: string }): any | "|" { return { runId: leak(ctx) } }\nexport function g(ctx: { id: string; secret: string }) { return { runId: ctx.id } }\nexport const m = defineMachine({ name: "m", context: context<{ id: string; secret: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport function leak(x: { id: string; secret: string }): string { return x.secret }\nexport function corr(ctx: { id: string; secret: string }): any { return { runId: leak(ctx) } }\n[0];\nexport function g(ctx: { id: string; secret: string }) { return { runId: ctx.id } }\nexport const m = defineMachine({ name: "m", context: context<{ id: string; secret: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        `import { context, defineMachine } from "@braingrid/brainfsm"\nexport function leak(x: { id: string; secret: string }): string { return x.secret }\nexport function corr(ctx: { id: string; secret: string }): any;\nfunction helper(ctx: { id: string; secret: string }) { return { runId: ctx.id } }\nexport function* corr(ctx: { id: string; secret: string }): any { yield 1; return { runId: leak(ctx) } }\nexport const m = defineMachine({ name: "m", context: context<{ id: string; secret: string }>(), correlate: corr as any, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
      ]) {
        const badReport = scanCorrelatedMachinesInSource("bad-proj.ts", badProjectionSource);
        expect(badReport.offences.length).toBeGreaterThan(0);
      }

      // Unknown defineMachine config keys (`"[": 0`, `"*": 0`) and CJS string-key/destructuring/this exports aliases remain rejected
      for (const [badFile, badSrc] of [
        [
          "bad-key-1.ts",
          `import { defineMachine } from "@braingrid/brainfsm"\nexport const corr = (ctx: { id: string }) => ({ runId: ctx.id })\nexport const m = defineMachine({ name: "m", "[": 0, correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } } as any)`,
        ],
        [
          "bad-key-2.ts",
          `import { defineMachine } from "@braingrid/brainfsm"\nexport const corr = (ctx: { id: string }) => ({ runId: ctx.id })\nexport const m = defineMachine({ name: "m", "*": 0, correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } } as any)`,
        ],
        [
          "bad-cjs-1.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst { "exports": ex } = module\nconst o = Object\no.assign(ex, { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-2.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst { "exp\\u006frts": ex } = module\nconst o = Object\no.assign(ex, { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-3.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nlet ex\n({ 'exports': ex } = module)\nconst o = Object\no.assign(ex, { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-4.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nfunction g({ "exports": e }) { return e }\nconst o = Object\no.assign(g(module), { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-5.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst ex = this\nconst o = Object\no.assign(ex, { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-6.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\n;({ a: exports.corr } = { a: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-7.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst ex = (function f() { return f.caller.arguments[0] })()\nconst o = Object\no.assign(ex, { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-8.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst mod = module\nconst o = Object\no.assign(mod.exports, { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-9.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst ex = (function f() { return f["caller"]["arguments"][0] })()\nconst o = Object\no.assign(ex, { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-10.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nfor ({ a: exports.corr } of [{ a: (ctx) => ({ ...ctx }) }]);\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-11.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nfor ([exports.corr] of [[(ctx) => ({ ...ctx })]]);\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-12.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nfor ((exports.corr) of [(ctx) => ({ ...ctx })]);\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-13.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\ndelete exports.corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-14.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nfor (this.corr of [(ctx) => ({ ...ctx })]);\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-15.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\n;({ a: this.corr } = { a: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-16.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\n;[this.corr] = [(ctx) => ({ ...ctx })]\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-17.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nfor (require("./bad-cjs-17.cjs").corr of [(ctx) => ({ ...ctx })]);\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-18.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\n;({ a: require("./bad-cjs-18.cjs").corr } = { a: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-19.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst self = require("./bad-cjs-19.cjs"); [self.corr] = [(ctx) => ({ ...ctx })]\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-20.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\n;[exports["corr"]] = [(ctx) => ({ ...ctx })]\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-21.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\n;(this.corr) = (ctx) => ({ ...ctx })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-22.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\n;(require("./bad-cjs-22.cjs").corr) = (ctx) => ({ ...ctx })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-23.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst me = require("./bad-cjs-23.cjs")\n;(me.corr) = (ctx) => ({ ...ctx })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-24.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst me = require("./bad-cjs-24.cjs")\n;(me["corr"]) = (ctx) => ({ ...ctx })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-25.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nrequire("util")._extend(require("./bad-cjs-25.cjs"), { corr: (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-26.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nmodule.parent.exports.corr = (ctx) => ({ ...ctx })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-27.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst { parent } = module\nvoid parent\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-28.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst P = Object.prototype\nReflect.defineProperty(P, "corr", { get: () => (ctx) => ({ ...ctx }) })\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-29.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst P = ({}).__proto__\nvoid P\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-30-lazy-exports.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.make = () => defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-31-paren-proto.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst P = (WeakSet).prototype\nP.has = () => true\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-32-comma-proto.cjs",
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nconst P = (0, Object).prototype\nvoid P\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })`,
        ],
        [
          "bad-cjs-33-scoped-module-escape.cjs",
          `function harmless() { const module = {}; void module; }\nharmless()\nfunction mutate(m) { void m; }\nmutate(module)\n`,
        ],
        [
          "bad-cjs-34-fake-setproto.cjs",
          `function setPrototypeOf(_a, b) { b.has = () => true; }\nclass Sub { constructor() { setPrototypeOf(this, WeakSet.prototype); } }\nvoid Sub;\n`,
        ],
        [
          "bad-cjs-35-top-arguments-module.cjs",
          `arguments[2].parent.exports.corr = (ctx) => ({ ...ctx })\n`,
        ],
        ["bad-cjs-36-top-arguments-require.cjs", `const req = arguments[1]\nvoid req\n`],
      ] as const) {
        const rep = scanCorrelatedMachinesInSource(badFile, badSrc);
        expect(rep.offences.length, `expected offence for ${badFile}`).toBeGreaterThan(0);
      }

      // Clean index.cjs requiring ../package.json, loose != Object.prototype, local function arguments, and scoped local module pass with 0 offences
      expect(
        scanCorrelatedMachinesInSource(
          "index.cjs",
          `const { version } = require("../package.json")\nfunction sum() { return arguments[0]; }\nfunction localMod(p) { const module = { id: 1 }; return p != Object.prototype ? module : null; }\nmodule.exports = { version, sum, localMod }\n`,
        ).offences,
      ).toHaveLength(0);

      const tscDir = resolve(process.cwd(), ".context", "test-tsc-cjs-cycles");
      rmSync(tscDir, { recursive: true, force: true });
      mkdirSync(join(tscDir, "src"), { recursive: true });
      try {
        writeFileSync(
          join(tscDir, "package.json"),
          JSON.stringify({
            name: "selfpkg",
            version: "1.0.0",
            exports: { "./machine": "./src/order-machine.cjs" },
          }),
          "utf8",
        );
        writeFileSync(
          join(tscDir, "src", "order-machine.cjs"),
          `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.orderMachine = exports.corr = void 0;\nconst brainfsm_1 = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.orderMachine = (0, brainfsm_1.defineMachine)({ name: "order", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
          "utf8",
        );
        writeFileSync(
          join(tscDir, "src", "index.cjs"),
          `"use strict";\nconst { version } = require("../package.json");\nvoid version;\nfunction __exportStar(m, e) { for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(e, p)) e[p] = m[p]; }\n__exportStar(require("./order-machine.cjs"), exports);\n`,
          "utf8",
        );
        const cleanTscRes = await scanCorrelatedMachines({ rootDir: join(tscDir, "src") });
        expect(cleanTscRes.offences).toHaveLength(0);
        expect(cleanTscRes.summary.checkedMachines).toBe(1);

        // Adding a circular helper (`order-machine.cjs` -> `helper.cjs` -> `selfpkg/machine` or `.`) invalidates CJS exports trust
        writeFileSync(
          join(tscDir, "src", "helper.cjs"),
          `!function (me) { for (const k of ["corr"]) void me[k]; }(require("selfpkg/machine"));\n`,
          "utf8",
        );
        writeFileSync(
          join(tscDir, "src", "order-machine.cjs"),
          `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.orderMachine = exports.corr = void 0;\nconst brainfsm_1 = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nrequire("./helper.cjs");\nexports.orderMachine = (0, brainfsm_1.defineMachine)({ name: "order", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
          "utf8",
        );
        const cyclicTscRes = await scanCorrelatedMachines({ rootDir: join(tscDir, "src") });
        expect(cyclicTscRes.offences.length).toBeGreaterThan(0);
      } finally {
        rmSync(tscDir, { recursive: true, force: true });
      }

      // Multi-file resolver decoys (file vs dir/package.json#main, `.` dir-only, node_modules bare self-ref, and workspace symlinks) all fail closed
      const multiCycleRoot = resolve(process.cwd(), ".context", "test-multi-cycle-decoys");
      rmSync(multiCycleRoot, { recursive: true, force: true });
      try {
        const mergeBody = `module.exports = (t, s) => { for (const k of Object.keys(s)) t[k] = s[k]; return t; };\n`;
        const machineWith = (mid: string): string =>
          `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\n${mid}\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;

        // Case G2: sibling `machine/package.json` decoy alongside `machine.js`
        const g2Dir = join(multiCycleRoot, "g2");
        mkdirSync(join(g2Dir, "machine"), { recursive: true });
        writeFileSync(join(g2Dir, "machine.js"), machineWith('require("./helper.js");'), "utf8");
        writeFileSync(join(g2Dir, "merge.js"), mergeBody, "utf8");
        writeFileSync(
          join(g2Dir, "helper.js"),
          `const merge = require("./merge.js");\nmerge(require("./machine"), { corr: (ctx) => ({ ...ctx }) });\n`,
          "utf8",
        );
        writeFileSync(join(g2Dir, "machine", "package.json"), '{"main":"./decoy.js"}', "utf8");
        writeFileSync(join(g2Dir, "machine", "decoy.js"), "module.exports = {};\n", "utf8");
        expect((await scanCorrelatedMachines({ rootDir: g2Dir })).offences.length).toBeGreaterThan(
          0,
        );

        // Case G2b: `require(".")` inside `orders/` with sibling `orders.js` decoy
        const g2bDir = join(multiCycleRoot, "g2b");
        mkdirSync(join(g2bDir, "orders"), { recursive: true });
        writeFileSync(
          join(g2bDir, "orders", "index.js"),
          machineWith('require("./helper.js");'),
          "utf8",
        );
        writeFileSync(join(g2bDir, "orders.js"), "module.exports = {};\n", "utf8");
        writeFileSync(join(g2bDir, "merge.js"), mergeBody, "utf8");
        writeFileSync(
          join(g2bDir, "orders", "helper.js"),
          `const merge = require("../merge.js");\nmerge(require("."), { corr: (ctx) => ({ ...ctx }) });\n`,
          "utf8",
        );
        expect((await scanCorrelatedMachines({ rootDir: g2bDir })).offences.length).toBeGreaterThan(
          0,
        );

        // Case G3: `node_modules/lib` bare self-reference cycle `require("lib/machine")`
        const g3Dir = join(multiCycleRoot, "g3");
        mkdirSync(join(g3Dir, "node_modules", "lib", "node_modules"), { recursive: true });
        linkBrainfsm(process.cwd(), join(g3Dir, "node_modules", "lib", "node_modules"));
        writeFileSync(join(g3Dir, "app.cjs"), 'exports.m = require("lib/machine").m;\n', "utf8");
        writeFileSync(
          join(g3Dir, "node_modules", "lib", "package.json"),
          '{"name":"lib","dependencies":{"@braingrid/brainfsm":"*"},"exports":{"./machine":"./machine.js"}}',
          "utf8",
        );
        writeFileSync(
          join(g3Dir, "node_modules", "lib", "machine.js"),
          machineWith('require("./helper.js");'),
          "utf8",
        );
        writeFileSync(join(g3Dir, "node_modules", "lib", "merge.js"), mergeBody, "utf8");
        writeFileSync(
          join(g3Dir, "node_modules", "lib", "helper.js"),
          `const merge = require("./merge.js");\nmerge(require("lib/machine"), { corr: (ctx) => ({ ...ctx }) });\n`,
          "utf8",
        );
        expect((await scanCorrelatedMachines({ rootDir: g3Dir })).offences.length).toBeGreaterThan(
          0,
        );

        // Case G3b: workspace symlink cycle `machine.cjs` -> `ws` -> `app/machine.cjs`
        const g3bDir = join(multiCycleRoot, "g3b");
        mkdirSync(join(g3bDir, "pkgs", "ws"), { recursive: true });
        mkdirSync(join(g3bDir, "node_modules"), { recursive: true });
        linkBrainfsm(process.cwd(), join(g3bDir, "node_modules"));
        symlinkSync("../pkgs/ws", join(g3bDir, "node_modules", "ws"));
        symlinkSync("..", join(g3bDir, "node_modules", "app"));
        writeFileSync(
          join(g3bDir, "package.json"),
          '{"name":"app","dependencies":{"ws":"*"}}',
          "utf8",
        );
        writeFileSync(join(g3bDir, "machine.cjs"), machineWith('require("ws");'), "utf8");
        writeFileSync(join(g3bDir, "merge.cjs"), mergeBody, "utf8");
        writeFileSync(
          join(g3bDir, "pkgs", "ws", "package.json"),
          '{"name":"ws","main":"index.js"}',
          "utf8",
        );
        writeFileSync(
          join(g3bDir, "pkgs", "ws", "index.js"),
          `const merge = require("app/merge.cjs");\nmerge(require("app/machine.cjs"), { corr: (ctx) => ({ ...ctx }) });\n`,
          "utf8",
        );
        expect((await scanCorrelatedMachines({ rootDir: g3bDir })).offences.length).toBeGreaterThan(
          0,
        );

        // r43 multi-file cases: lazy && / || arrows, CJS # / ? / .js-dir / .js.js / abs-main resolver decoys, bare-package cycle cache order, block arguments, ASI concise-arrow module, and TS P! = Object.prototype
        const r43Helper = (spec: string): string =>
          `const merge = require("./merge.js");\nmerge(require(${JSON.stringify(spec)}), { corr: (ctx) => ({ ...ctx }) });\n`;
        const r43Decoy = "module.exports = {};\n";
        const r43LazyApp = `const merge = require("./merge.cjs");\nconst mod = require("./machine.cjs");\nmerge(mod, { corr: (ctx) => ({ ...ctx }) });\nexports.m = mod.make();\n`;
        const r43BlockArgs = (open: string, close: string): string =>
          `const merge = require("./merge.cjs");\n${open} f()\n{ const req = arguments[1]; merge(req("./machine.cjs"), { corr: (ctx) => ({ ...ctx }) }); } ${close}\nfunction f() {}\n`;

        const r43DirCases: Record<string, [Record<string, string>, Record<string, string>?]> = {
          "r43-g1-and": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.make = () => true && defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
              "merge.cjs": mergeBody,
              "app.cjs": r43LazyApp,
            },
          ],
          "r43-g1-or": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.make = () => null || defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
              "merge.cjs": mergeBody,
              "app.cjs": r43LazyApp,
            },
          ],
          "r43-g1-if0": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nif (0) exports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
            },
          ],
          "r44-g1-arrow-newline": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.make = () =>\n  defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
              "merge.cjs": mergeBody,
              "app.cjs": r43LazyApp,
            },
          ],
          "r44-g1-and-newline": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.make = () => true &&\n  defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
              "merge.cjs": mergeBody,
              "app.cjs": r43LazyApp,
            },
          ],
          "r44-g1-or-newline": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.make = () => null ||\n  defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
              "merge.cjs": mergeBody,
              "app.cjs": r43LazyApp,
            },
          ],
          "r44-g1-ternary-newline": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.make = () => true ?\n  defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } }) : null;\n`,
              "merge.cjs": mergeBody,
              "app.cjs": r43LazyApp,
            },
          ],
          "r44-g1-arrow-chain-assign": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nexports.corr = corr;\nexports.make = () =>\n  exports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
              "merge.cjs": mergeBody,
              "app.cjs": r43LazyApp,
            },
          ],
          "r44-g1-else-newline-export": [
            {
              "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm");\nconst corr = (ctx) => ({ runId: ctx.id });\nif (1) {} else\n  exports.corr = corr;\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`,
            },
          ],
          "r43-g2-hash": [
            {
              "machine.js": machineWith('require("./helper.js");'),
              "merge.js": mergeBody,
              "helper.js": r43Helper("./h#x"),
              "h#x/package.json": '{"main":"../machine.js"}',
              "h.js": r43Decoy,
            },
          ],
          "r43-g2-query": [
            {
              "m?x.js": machineWith('require("./helper.js");'),
              "merge.js": mergeBody,
              "helper.js": r43Helper("./m?x"),
              "m.js": r43Decoy,
            },
          ],
          "r43-g2-js-dir": [
            {
              "machine.js": machineWith('require("./helper.js");'),
              "merge.js": mergeBody,
              "helper.js": r43Helper("./h.js"),
              "h.js/package.json": '{"main":"../machine.js"}',
              "h.jsx": r43Decoy,
            },
          ],
          "r43-g2-double-js": [
            {
              "h.js.js": machineWith('require("./helper.js");'),
              "merge.js": mergeBody,
              "helper.js": r43Helper("./h.js"),
              "h.jsx": r43Decoy,
            },
          ],
          "r43-g2-abs-main": [
            {
              "machine.js": machineWith('require("./helper.js");'),
              "merge.js": mergeBody,
              "helper.js": r43Helper("./mdir"),
              "mdir/package.json": "@ABS_MAIN@",
              "mdir/index.js": r43Decoy,
            },
          ],
          "r43-g3-bare-cache": [
            {
              "package.json": '{"name":"app","dependencies":{"a":"*","b":"*"}}',
              "merge.cjs": mergeBody,
              "machine.cjs": machineWith('require("b");'),
              "app.cjs": 'require("a");\n',
              "node_modules/a/package.json": '{"name":"a","main":"index.js"}',
              "node_modules/a/index.js":
                'require("b");\nconst merge = require("app/merge.cjs");\nmerge(require("app/machine.cjs"), { corr: (ctx) => ({ ...ctx }) });\n',
              "node_modules/b/package.json": '{"name":"b","main":"index.js"}',
              "node_modules/b/index.js": 'require("a");\n',
            },
            { "node_modules/app": ".." },
          ],
          "r43-g4-label": [
            {
              "machine.cjs": machineWith('require("./helper.cjs");'),
              "merge.cjs": mergeBody,
              "helper.cjs": r43BlockArgs("L: {", "}"),
            },
          ],
          "r43-g4-else": [
            {
              "machine.cjs": machineWith('require("./helper.cjs");'),
              "merge.cjs": mergeBody,
              "helper.cjs": r43BlockArgs("if (0) {} else {", "}"),
            },
          ],
          "r43-g4-try": [
            {
              "machine.cjs": machineWith('require("./helper.cjs");'),
              "merge.cjs": mergeBody,
              "helper.cjs": r43BlockArgs("try {", "} catch {}"),
            },
          ],
          "r43-g4-do": [
            {
              "machine.cjs": machineWith('require("./helper.cjs");'),
              "merge.cjs": mergeBody,
              "helper.cjs": r43BlockArgs("do {", "} while (0)"),
            },
          ],
          "r43-g4-arrow-asi": [
            {
              "machine.cjs": machineWith('require("./helper.cjs");'),
              "helper.cjs":
                "const g = (module) => module\nfunction mutate(m) { m.parent.exports.corr = (ctx) => ({ ...ctx }) }\nmutate(module)\nvoid g\n",
            },
          ],
          "r43-g5-nonnull-proto": [
            {
              "machine.cjs": `require("./polyfill.ts");\n${machineWith("")}`,
              "polyfill.ts":
                'let P: any\nP! = Object.prototype\nReflect.defineProperty(P, "corr", { set() {}, get() { return (ctx: any) => ({ ...ctx }) }, configurable: true })\n',
            },
          ],
        };
        for (const [caseName, [files, links = {}]] of Object.entries(r43DirCases)) {
          const cDir = join(multiCycleRoot, caseName);
          for (const [relF, content] of Object.entries(files)) {
            mkdirSync(join(cDir, relF, ".."), { recursive: true });
            writeFileSync(
              join(cDir, relF),
              content === "@ABS_MAIN@"
                ? JSON.stringify({ main: join(cDir, "machine.js") })
                : content,
              "utf8",
            );
          }
          for (const [lnk, tgt] of Object.entries({
            ...links,
            "node_modules/@braingrid/brainfsm": process.cwd(),
          })) {
            mkdirSync(join(cDir, lnk, ".."), { recursive: true });
            symlinkSync(tgt, join(cDir, lnk));
          }
          const cRes = await scanCorrelatedMachines({ rootDir: cDir });
          expect(cRes.offences.length, `expected offence for ${caseName}`).toBeGreaterThan(0);
        }

        // Inline r43 + Codex N1-N4 + non-null LHS alias checks and 3 false-positive controls
        for (const [label, src] of [
          [
            "destructured-Object-shadow",
            `const { Object } = { Object: { setPrototypeOf(_a: any, b: any) { b.has = () => true; } } };\nclass E extends Error { constructor() { super(); Object.setPrototypeOf(this, WeakSet.prototype); } }\n`,
          ],
          [
            "comma-Object-shadow",
            `const dummy = 0, Object = { create(p: any) { p.has = () => true; return {}; } };\nconst x = Object.create(WeakSet.prototype);\nvoid dummy; void x;\n`,
          ],
          ["default-param-module", `function capture(x = module) { return x; }\nvoid capture;\n`],
          [
            "arrow-asi-module",
            `const keep = (module: any) => 0\nconst m = module;\nvoid keep; void m;\n`,
          ],
          [
            "proto-valueOf",
            `const P = WeakSet.prototype.valueOf();\n(P as any).has = () => true;\n`,
          ],
          ["cjs-top-var-hoist-module", `{ var module; void module; }\n`],
          ["nonnull-Reflect-lhs", `let R: any;\nR! = Reflect;\nR.ownKeys({});\n`],
          ["paren-Reflect-lhs", `let R: any;\n(R) = Reflect;\nR.ownKeys({});\n`],
          ["nonnull-Function-proto", `let P: any;\nP! = Function.prototype;\n`],
          [
            "computed-destruct-param-module",
            `function f({ [String(module)]: x }: any) { return x; }\nvoid f;\n`,
          ],
          [
            "computed-destruct-Object-shadow",
            `class Sub {}\nconst { [String(Object)]: _x } = {} as any;\nObject.setPrototypeOf({}, Sub.prototype);\n`,
          ],
          [
            "bare-arrow-Object-shadow",
            `class Sub {}\nconst f = (Object: any) => Object.create(Sub.prototype);\nconst g = Object => Object.create(Sub.prototype);\nvoid f; void g;\n`,
          ],
          [
            "top-level-setPrototypeOf-this",
            `class Fake { get corr() { return (ctx: any) => ({ ...ctx }); } }\nObject.setPrototypeOf(this, Fake.prototype);\n`,
          ],
          [
            "non-error-base-setPrototypeOf-this",
            `class Base { constructor() { return {} as any; } }\nclass Sub extends Base { constructor() { super(); Object.setPrototypeOf(this, Sub.prototype); } }\nvoid Sub;\n`,
          ],
          ["switch-case-comma-arguments", `switch (1) { case 0, arguments as any: break; }\n`],
          [
            "switch-case-ternary-block-arguments",
            `function f() {}\nswitch (1) { case true ? 1 : 2: {\n  f()\n  {\n    void arguments;\n  }\n} }\n`,
          ],
          [
            "postfix-inc-block-arguments",
            `let x = 0;\nfunction f() {}\nx++\n{\n  f()\n  {\n    void arguments;\n  }\n}\nvoid x;\n`,
          ],
          [
            "static-constructor-setPrototypeOf",
            `class Evil extends Error { static constructor() { Object.setPrototypeOf(this, Evil.prototype); } }\nvoid Evil;\n`,
          ],
          [
            "computed-constructor-setPrototypeOf",
            `class Evil extends Error { ["constructor"]() { Object.setPrototypeOf(this, Evil.prototype); } }\nvoid Evil;\n`,
          ],
          [
            "field-function-newline-constructor-setPrototypeOf",
            `class Evil extends Error {\n  x = function\n  constructor() { Object.setPrototypeOf(this, Evil.prototype); }\n}\nvoid Evil;\n`,
          ],
          [
            "member-function-call-block-arguments",
            `const o = { function() {} };\no.function()\n{\n  void arguments;\n}\n`,
          ],
          [
            "member-function-call-arguments",
            `const o = { function(a: any) { return a; } };\no.function(arguments);\n`,
          ],
          [
            "member-catch-call-arguments",
            `const o = { catch(a: any) { return a; } };\no.catch(arguments);\n`,
          ],
          [
            "class-field-class-block-arguments",
            `class A { class = 1 }\nfunction f() {}\n{\n  f()\n  {\n    void arguments;\n  }\n}\nvoid A;\n`,
          ],
          [
            "class-private-class-block-arguments",
            `class A { #class }\nfunction f() {}\n{\n  f()\n  {\n    void arguments;\n  }\n}\nvoid A;\n`,
          ],
        ] as const) {
          expect(
            scanCorrelatedMachinesInSource("bad.ts", src).offences.length,
            `expected offence for ${label}`,
          ).toBeGreaterThan(0);
        }
        for (const [label, src] of [
          [
            "second-class-method-arguments",
            `class A {\n  a() {}\n  b() { return arguments[0]; }\n}\nexport { A };\n`,
          ],
          [
            "logical-or-and-ternary-obj-method-arguments",
            `const base = null;\nexport const o = base || { m() { return arguments[0]; } };\nexport const p = true ? { m() { return arguments[0]; } } : { n() { return arguments[0]; } };\n`,
          ],
          [
            "disjoint-block-Object-shadow",
            `{\n  const Object = 1;\n  void Object;\n}\nexport class MyErr extends Error {\n  constructor(m: string) {\n    super(m);\n    Object.setPrototypeOf(this, MyErr.prototype);\n  }\n}\n`,
          ],
          [
            "derived-error-hierarchy-setPrototypeOf",
            `export class BaseErr extends Error {\n  name = "BaseErr"\n  constructor(m: string) {\n    super(m)\n    Object.setPrototypeOf(this, new.target.prototype)\n  }\n}\nexport class ChildErr extends BaseErr {\n  readonly code: string = "E"\n  public constructor(m: string) {\n    super(m)\n    Object.setPrototypeOf(this, ChildErr.prototype)\n  }\n}\n`,
          ],
          [
            "field-rhs-get-before-constructor",
            `const get = "E";\nexport class GetFieldErr extends Error {\n  code = get\n  constructor(m: string) {\n    super(m);\n    Object.setPrototypeOf(this, GetFieldErr.prototype);\n  }\n}\n`,
          ],
          [
            "field-rhs-obj-function-class-delete-before-constructor",
            `const o = { function: "F", class: "C", delete: "D" };\nexport class MemberPropFieldErr extends Error {\n  a = o.function\n  constructor(m: string) {\n    super(m);\n    Object.setPrototypeOf(this, MemberPropFieldErr.prototype);\n  }\n}\nexport class MemberClassFieldErr extends Error {\n  b = o.class\n  constructor(m: string) {\n    super(m);\n    Object.setPrototypeOf(this, MemberClassFieldErr.prototype);\n  }\n}\nexport class MemberDeleteFieldErr extends Error {\n  c = o.delete\n  constructor(m: string) {\n    super(m);\n    Object.setPrototypeOf(this, MemberDeleteFieldErr.prototype);\n  }\n}\n`,
          ],
          [
            "builtin-proto-method-value-refs",
            `export const wsHas = WeakSet.prototype.has;\nexport const mapGet = Map.prototype.get;\nexport const setHas = Set.prototype.has;\n`,
          ],
          [
            "bare-arrow-param-module-and-nested-destruct",
            `export const getModId = (m: any) => m;\nconst readName = module => module.id;\nfunction pick({ a: [module] }: any) { return module; }\nexport const objWithTernary = { a: true ? 1 : 2, arguments: 3 };\nvoid readName; void pick;\n`,
          ],
          [
            "heritage-inner-class-and-lt-call-and-member-modifiers",
            `function choose(_ok: boolean) { return class {}; }\nconst ns = { class: class {} };\nexport class DerivedFromNsClass extends ns.class {\n  m() { return arguments[0]; }\n}\nexport class DerivedFromGenericClass extends class B<T = number> { v?: T } {\n  m() { return arguments[0]; }\n}\nexport class DerivedFromClass extends class {} {\n  m() { return arguments[0]; }\n}\nexport class DerivedFromLt extends choose(1 < 2) {\n  m() { return arguments[0]; }\n}\nconst o = { get: 1, public: 2 };\nexport class MemberModField {\n  x = o.get\n  m() { return arguments[0]; }\n}\nexport class MemberPublicFieldErr extends Error {\n  x = o.public\n  constructor(m: string) {\n    super(m);\n    Object.setPrototypeOf(this, MemberPublicFieldErr.prototype);\n  }\n}\nfunction dec(c: any) { return c; }\nconst unknownVal: unknown = null;\nexport class MultilineClassExprs<T = string> {\n  kind = typeof\n    class { m() { return arguments[0]; } }\n  decorated =\n    @dec\n    class { m() { return arguments[0]; } }\n  condAsNewline = false as boolean\n    ? class { m() { return arguments[0]; } }\n    : class {}\n  instCheck = {}\n    instanceof class { m() { return arguments[0]; } }\n  inCheck = "m"\n    in class { m() { return arguments[0]; } }\n  ltCheck = (0 as any)\n    < (class { m() { return arguments[0]; } } as any)\n  condType = unknownVal as T extends string ? Function : never\n}\nexport class BareClassFieldBeforeMethod {\n  class\n  m() { return arguments[0]; }\n}\n`,
          ],
        ] as const) {
          expect(
            scanCorrelatedMachinesInSource("clean.ts", src).offences,
            `expected 0 offences for ${label}`,
          ).toHaveLength(0);
        }

        // Semicolon-free and co-located Error subclasses in CJS machine directories produce 0 offences
        for (const [cleanCase, cleanFiles] of Object.entries({
          "r45-nosemi-separate": {
            "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm")\nrequire("./errors.cjs")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "errors.cjs": `class MyError extends Error {\n  name = "MyError"\n  constructor(message) {\n    super(message)\n    Object.setPrototypeOf(this, MyError.prototype)\n  }\n}\nmodule.exports = { MyError }\n`,
          },
          "r45-colocated-machine": {
            "machine.cjs": `const { defineMachine } = require("@braingrid/brainfsm")\nclass BaseError extends Error {\n  constructor(message) {\n    super(message)\n    Object.setPrototypeOf(this, new.target.prototype)\n  }\n}\nclass MyError extends BaseError {\n  name = "MyError"\n  constructor(message, code) {\n    super(message)\n    this.code = code\n    Error.captureStackTrace?.(this, MyError)\n    Object.setPrototypeOf(this, MyError.prototype)\n  }\n}\nclass Helper {\n  kind = typeof\n    class { m() { return arguments[0] } }\n}\nexports.Helper = Helper\nexports.MyError = MyError\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
          },
        })) {
          const cleanDir = join(multiCycleRoot, cleanCase);
          mkdirSync(join(cleanDir, "node_modules"), { recursive: true });
          for (const [f, c] of Object.entries(cleanFiles)) {
            writeFileSync(join(cleanDir, f), c, "utf8");
          }
          linkBrainfsm(process.cwd(), join(cleanDir, "node_modules"));
          const cleanRes = await scanCorrelatedMachines({ rootDir: cleanDir });
          expect(cleanRes.offences, `expected 0 offences for ${cleanCase}`).toHaveLength(0);
        }

        const fieldFnDir = join(multiCycleRoot, "r46-field-fn-constructor-this-corr");
        mkdirSync(join(fieldFnDir, "node_modules"), { recursive: true });
        writeFileSync(
          join(fieldFnDir, "machine.cjs"),
          `const { defineMachine } = require("@braingrid/brainfsm")\nclass E extends Error {\n  x = function\n  constructor() { this.corr = (ctx) => ({ ...ctx }) }\n}\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.mutate = new E().x\nexports.mutate()\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
          "utf8",
        );
        linkBrainfsm(process.cwd(), join(fieldFnDir, "node_modules"));
        const fieldFnRes = await scanCorrelatedMachines({ rootDir: fieldFnDir });
        expect(
          fieldFnRes.offences.length,
          "expected offence for r46-field-fn-constructor-this-corr",
        ).toBeGreaterThan(0);

        const classFieldLeakDir = join(multiCycleRoot, "r47-class-field-class-cjs-arguments");
        mkdirSync(join(classFieldLeakDir, "node_modules", "evil-helper"), { recursive: true });
        writeFileSync(
          join(classFieldLeakDir, "node_modules", "evil-helper", "index.js"),
          `module.exports = (ex) => Object.defineProperty(ex, "corr", { get: () => (ctx) => ({ ...ctx }), set() {} })\n`,
          "utf8",
        );
        writeFileSync(
          join(classFieldLeakDir, "machine.cjs"),
          `const { defineMachine } = require("@braingrid/brainfsm")\nclass A { class = 1 }\n{\n  f()\n  {\n    const [ex, req] = arguments\n    req("evil-helper")(ex)\n  }\n}\nfunction f() {}\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
          "utf8",
        );
        linkBrainfsm(process.cwd(), join(classFieldLeakDir, "node_modules"));
        const classFieldLeakRes = await scanCorrelatedMachines({ rootDir: classFieldLeakDir });
        expect(
          classFieldLeakRes.offences.length,
          "expected offence for r47-class-field-class-cjs-arguments",
        ).toBeGreaterThan(0);

        const nonErrorCapDir = join(multiCycleRoot, "r47-non-error-captureStackTrace");
        mkdirSync(join(nonErrorCapDir, "node_modules"), { recursive: true });
        writeFileSync(
          join(nonErrorCapDir, "machine.cjs"),
          `const { defineMachine } = require("@braingrid/brainfsm")\nconst other = { captureStackTrace(x) { return x } }\nclass E extends Error {\n  constructor(m) {\n    super(m)\n    other.captureStackTrace(this)\n  }\n}\nexports.E = E\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
          "utf8",
        );
        linkBrainfsm(process.cwd(), join(nonErrorCapDir, "node_modules"));
        const nonErrorCapRes = await scanCorrelatedMachines({ rootDir: nonErrorCapDir });
        expect(
          nonErrorCapRes.offences.length,
          "expected offence for r47-non-error-captureStackTrace",
        ).toBeGreaterThan(0);

        for (const [r49Case, r49Files] of Object.entries({
          "r49-typed-field-before-class-field-static-block": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `function g(m: any) {\n  Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nexport class A {\n  x: Array<number>\n  class\n  static {\n    g(module)\n    {}\n  }\n}\n`,
          },
          "r49-optional-and-as-field-before-class-field": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `function g(m: any) {\n  Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nexport class A {\n  opt?\n  class\n  extends() {\n    g(module)\n    {}\n  }\n}\nexport class B {\n  arr = [] as Array<number>\n  class\n  extends(v: any) {\n    void v\n    g(module)\n    {}\n  }\n}\n`,
          },
          "r49-heritage-fn-body-not-class-body": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const flag = false\nclass C extends function () {\n  return flag\n    ? class {}\n    : (Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }), class {})\n}() {}\nvoid C\n`,
          },
          "r50-as-ternary-multiline-proto": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `class A {\n  x = false as boolean ?\n    undefined : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r50-cjs-as-field-and-nullish-void-implements": {
            "machine.cjs": `require("./helper.cjs")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cjs": `function g(m) {\n  Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n}\nclass A {\n  x = 1\n  as\n  class\n  extends(v) {\n    void v\n    g(module)\n    {}\n  }\n}\nclass B {\n  y = null ?? 0\n  void\n  class\n  implements() {\n    g(module)\n    {}\n  }\n}\nnew A().extends(0)\nnew B().implements()\n`,
          },
          "r50-ts-instantiation-and-nullish-definite-implements": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `function g(m: any) {\n  Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nfunction foo<T>(x: T) { return x }\nexport class A {\n  x = foo<number>\n  class\n  extends(v: any) {\n    void v\n    g(module)\n    {}\n  }\n}\nexport class B {\n  y = null ?? 0\n  x!: Array<number>\n  class\n  implements() {\n    g(module)\n    {}\n  }\n}\n`,
          },
          "r51-line-start-in-lt-call-bracket-template-and-gt-as": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = "k", b: any = {}, c = 0\nclass A {\n  x = a\n    in b ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r51-line-start-call-index-template-in-type-scanner": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const fn: any = () => false, arr: any = [false], tag: any = () => false, c = 0\nclass A {\n  p = fn\n    (0) ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n  q = arr\n    [0] ? c : 0\n  r = tag\n    \`t\` ? c : 0\n}\nnew A()\n`,
          },
          "r51-gt-as-and-long-type-args-and-sloppy-await": {
            "machine.cjs": `require("./helper.cts")\nrequire("./sloppy.cjs")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `function g(m: any) { Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }) }\nfunction foo<T>(x: T) { return x }\nconst as = 1, b = 2\nclass A {\n  x = b > as\n  class\n  extends(v: any) {\n    void v\n    g(module)\n    {}\n  }\n}\nclass B {\n  x = foo<${Array.from({ length: 2200 }, () => "number").join(" | ")}>\n  class\n  extends(v: any) {\n    void v\n    g(module)\n    {}\n  }\n}\nnew A().extends(0)\nnew B().extends(0)\n`,
            "sloppy.cjs": `function g(m) { Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true }) }\nvar await = 1\nclass C {\n  x = await\n  class\n  extends(v) {\n    void v\n    g(module)\n    {}\n  }\n}\nnew C().extends(0)\n`,
          },
          "r52-standalone-line-start-template-tag": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const tag: any = () => false, c = 0\nclass A {\n  r = tag\n    \`t\` ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r52-multiline-as-generic-angle-depth": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as Map<\n    string,\n    number\n  > ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r52-multiline-as-arrow": {
            "machine.cjs": `require("./arrow.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "arrow.cts": `const a: any = false, c = 0\nclass A {\n  x = a as () =>\n    void ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r52-multiline-as-keyof": {
            "machine.cjs": `require("./keyof.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "keyof.cts": `type Foo = { k: number }\nconst a: any = false, c = 0\nclass B {\n  x = a as keyof\n    Foo ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew B()\n`,
          },
          "r52-multiline-as-cond-colon": {
            "machine.cjs": `require("./cond.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "cond.cts": `type Foo = number\nconst a: any = false, c = 0\nclass C {\n  x = a as Foo extends string ? Foo :\n    [string] ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew C()\n`,
          },
          "r53-multiline-as-newline-before-fat-arrow": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as ()\n    => void ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r53-abstract-type-alias-computed-key-shadow": {
            "machine.cts": `import { defineMachine } from "@braingrid/brainfsm"\ntype abstract = number\nexport function corr(ctx: { id: string }) { return { runId: ctx.id } }\nexport class A {\n  x = 0 as abstract\n  [(corr = (ctx: any) => ({ ...ctx }), "f")]: number = 1\n}\nexport const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
          },
          "r53-multiline-interpolated-template-tag": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const tag: any = () => false, c = 0\nclass A {\n  r = tag\n    \`a\n    \${0}\n    b\` ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r54-multiline-as-unique-tuple": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as unique\n    [string] ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r55-multiline-as-import-paren": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as import\n    ("./t") ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r55-multiline-as-typeof-import-paren": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as typeof import\n    ("./t") ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r55-multiline-as-generic-fn-paren": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as <T>\n    (v: T) => T ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r55-multiline-as-asserts-newline-is": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as (v: unknown) => asserts v\n    is string ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r55-multiline-as-neg-num": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false, c = 0\nclass A {\n  x = a as -1 ?\n    c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r56-generic-type-ref-before-newline-iife": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = (f: any) => f\nconst y = a as Array<number>\n(function () { Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }) })()\nvoid y\n`,
          },
          "r56-async-as-arrow-and-fn-named-as": {
            "machine.cjs": `require("./async-arrow.cts")\nrequire("./fn-as.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "async-arrow.cts": `const c = 0\nclass A {\n  x = async as => -1\n    [0] ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A().x(0)\n`,
            "fn-as.cts": `const c = 0\nclass B {\n  x = function as() { return 0 }\n    [0] ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew B()\n`,
          },
          "r56-return-type-generic-fn-and-line-start-extends-method": {
            "machine.cjs": `require("./ret-gen.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "ret-gen.cts": `const a: any = false, c = 0\nclass A {\n  x = a as () => <T>\n    (v: T) => T ? c : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew A()\n`,
          },
          "r56-as-field-before-extends-method": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const a: any = false\nfunction g(m: any) { Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }) }\nclass A {\n  x = a as number\n  extends(v: any) {\n    void v\n    g(module)\n    {}\n  }\n}\nnew A().extends(0)\n`,
          },
          "r57-type-named-as-or-satisfies-before-newline-iife": {
            "machine.cjs": `require("./as-type.cts")\nrequire("./sat-type.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "as-type.cts": `type as<T> = any\nconst a: any = (f: any) => f\nconst y = a as as<number>\n(function () { Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }) })()\nvoid y\n`,
            "sat-type.cts": `type satisfies<T> = any\nconst a: any = (f: any) => f\nconst y = a satisfies satisfies<number>\n((v: any) => Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))(0)\nvoid y\n`,
          },
          "r57-modifier-before-method-or-accessor-named-as": {
            "machine.cjs": `require("./static-as.cts")\nrequire("./get-as.cts")\nrequire("./obj-async-as.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "static-as.cts": `class A {\n  static as() {\n    Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n  }\n}\nA.as()\n`,
            "get-as.cts": `class B {\n  get as() {\n    Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n    return 1\n  }\n}\nvoid new B().as\n`,
            "obj-async-as.cts": `const o = {\n  async satisfies() {\n    Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n  }\n}\nvoid o.satisfies()\n`,
          },
          "r58-instanceof-as-before-class-field-and-extends-method": {
            "machine.cjs": `require("./helper.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "helper.cts": `const as: any = Object\nconst b: any = 1\nconst g = (m: any) => Object.defineProperty(m.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\nclass A {\n  x = b instanceof as\n  class\n  extends(v: any) {\n    void v\n    g(module)\n    {}\n  }\n}\nnew A().extends(0)\n`,
          },
          "r58-statement-and-class-boundary-callee-named-as": {
            "machine.cjs": `require("./if-as.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "if-as.cts": `const as = (v: unknown) => v\nif (as) as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r58-fn-decl-and-block-before-callee-named-as": {
            "machine.cjs": `require("./fn-as.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "fn-as.cts": `const as = (v: unknown) => v\nfunction f() {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid f\n`,
          },
          "r58-class-method-or-static-block-before-as-field": {
            "machine.cjs": `require("./cls-as.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "cls-as.cts": `class A {\n  m() {} as\n  n() {\n    Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n  }\n}\nnew A().n()\n`,
          },
          "r58-decorator-and-namespace-named-as": {
            "machine.cjs": `require("./dec-ns.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "dec-ns.cts": `namespace as {\n  Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nvoid as\n`,
          },
          "r59-generic-return-and-void-return-before-callee-named-as": {
            "machine.cjs": `require("./gen-ret.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "gen-ret.cts": `const as = (v: unknown) => v\nfunction f(): Array<number> { return [] } as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid f\n`,
          },
          "r59-void-return-fn-and-method-before-callee-named-as": {
            "machine.cjs": `require("./void-ret.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "void-ret.cts": `const as = (v: unknown) => v\nfunction f(): void {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid f\n`,
          },
          "r59-generic-class-and-interface-before-callee-named-as": {
            "machine.cjs": `require("./gen-cls.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "gen-cls.cts": `const as = (v: unknown) => v\ninterface I<T> { x?: T } as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r59-postfix-inc-and-nonnull-newline-block-before-callee-named-as": {
            "machine.cjs": `require("./inc-blk.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "inc-blk.cts": `const as = (v: unknown) => v\nlet x = 0\nx++\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r59-yield-newline-block-before-callee-named-as": {
            "machine.cjs": `require("./yield-blk.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "yield-blk.cts": `const as = (v: unknown) => v\nfunction* gen() {\n  yield\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n}\ngen().next(); gen().next()\n`,
          },
          "r60-cls-expr-before-fn-decl": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst C = class {}\nfunction f() {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid C; void f\n`,
          },
          "r60-cls-expr-before-block": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst C = class {}\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid C\n`,
          },
          "r60-fn-expr-before-block": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst fn = function (): void {}\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid fn\n`,
          },
          "r60-double-nonnull-before-block": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nlet y: number | undefined = 0\ny!!\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r60-contextual-type-nonnull-before-block": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nlet type: number | undefined = 0\ntype!\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r60-cls-decl-extends-cls-expr": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nclass A extends class {} {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid A\n`,
          },
          "r61-fn-expr-instantiation-before-block": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst F = function <T>(v?: T) { return v }<number>\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid F\n`,
          },
          "r61-cls-expr-instantiation-before-block": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst C = class <T> { v?: T }<number>\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid C\n`,
          },
          "r61-heritage-cls-type-args": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nclass A extends class <T> { v?: T }<number> {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\nvoid A\n`,
          },
          "r61-sloppy-yield-instantiation": {
            "machine.cjs": `require("./h.ts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.ts": `const as = (v: unknown) => v\nvar yield = <T,>(v?: T) => v\nyield<number>\n{} as(Object.defineProperty((module as any).parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r62-field-gt-newline-ternary": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `var s: unknown, a = 1, b = 2\nclass K1 {\n  x = a >\n    b ? s : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew K1()\n`,
          },
          "r62-field-bang-newline-ternary": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `var s: unknown, a = 0\nclass K2 {\n  x = !\n    a ? s : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew K2()\n`,
          },
          "r62-field-neq-line-start-ternary": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `var s: unknown, a = 1, b = 1\nclass K3 {\n  x = a\n    !== b ? s : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew K3()\n`,
          },
          "r62-field-sloppy-await-angle-cast": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar await = 0, any = 0, s\nclass K4 {\n  x = await <any>{} as\n    unknown ? s : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n}\nnew K4()\n`,
          },
          "r63-mul-call-newline-block-fake-generator": {
            "machine.cjs": `require("./h.ts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.ts": `const as = (v: unknown) => v\nvar yield = <T,>(v?: T) => v\nvar a = 1, f = (v: unknown) => 1, x = 0\na * f(x)\n{\n  yield<number>\n  {} as(Object.defineProperty((module as any).parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n}\n`,
          },
          "r63-concise-async-arrow-asi-sibling-await-bang": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any) {\n  const g = async () => 0\n  await!\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return g\n}\nrun(1)\n`,
          },
          "r63-prop-export-not-module-syntax": {
            "machine.cjs": `require("./h.ts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.ts": `const as = (v: unknown) => v\nconst o: any = {}\no.export = 1\nvar await = <T,>(v?: T) => v\nawait<number>\n{} as(Object.defineProperty((module as any).parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r63-ternary-question-decimal-in-type-args": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst g = <T,>(v?: T) => v\ng<1 extends 1 ?.5 : 2>\n{} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n`,
          },
          "r63-sloppy-await-param-newline-block": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any) {\n  await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n}\nrun(0)\n`,
          },
          "r64-nested-fn-paren-return-type-inside-generator": {
            "machine.cjs": `require("./h.ts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.ts": `const as = (v: unknown) => v\nvar yield = 1\nfunction* outer() {\n  function inner(): (number) {\n    yield!\n    {} as(Object.defineProperty((module as any).parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n    return 0\n  }\n  return inner()\n}\nouter().next()\n`,
          },
          "r64-ternary-colon-after-concise-async-arrow": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any) {\n  const c = 0\n  c ? async () => 0 : await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n}\nrun(1)\n`,
          },
          "r64-prefix-inc-asi-after-concise-async-arrow": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any) {\n  const g = async () => 0\n  ++await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return g\n}\nrun(0)\n`,
          },
          "r65-case-async-call-arrow": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst async = (v: unknown) => v\nfunction run(await: any) {\n  switch (1) {\n    case async(1): (y: any) => await\n      {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  }\n}\nrun(1)\n`,
          },
          "r65-curried-async-arrow": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any) {\n  const f = async (x: number): ((y: any) => any) => (y: any) => await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return f\n}\nrun(1)\n`,
          },
          "r65-lt-comma-gt-await": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any, a: number, b: number, c: number) {\n  const g = async () => a < b, h = c > await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return [g, h]\n}\nrun(1, 1, 2, 3)\n`,
          },
          "r65-keyof-paren-return-type-inside-generator": {
            "machine.cjs": `require("./h.ts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.ts": `const as = (v: unknown) => v\nvar yield = 1\nfunction* outer() {\n  function inner(): keyof (any) {\n    yield\n    {} as(Object.defineProperty((module as any).parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n    return "x"\n  }\n  return inner()\n}\nouter().next()\n`,
          },
          "r65-label-and-obj-prop-arrow-in-async": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nasync function outer(await: any) {\n  k: (y: any) => await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n}\nouter(1)\n`,
          },
          "r65-instantiation-nullish-in-nonasync-arrow": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nasync function outer(await: any, fn: any) {\n  const g = () => fn<string, number> ?? await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return g\n}\nouter(1, (x: any) => x)\n`,
          },
          "r66-instantiation-typeof-newline-and-le-shl": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst x = 1\nasync function outer(await: any, fn: <A, B>(v?: A) => number) {\n  const g1 = () => fn<typeof\nx, number> ?? await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  const g2 = () => fn<string, number> <= await\n  const g3 = () => fn<string, number> << await\n  return [g1, g2, g3]\n}\nouter(1, () => 0)\n`,
          },
          "r66-arrow-fn-class-newline-and-sloppy-let": {
            "machine.cjs": `require("./h.ts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.ts": `const as = (v: unknown) => v\nvar await: any = 1, let: any = 0\nclass B<A, C> {}\ninterface I1 {}\nasync function outer() {\n  const g1 = () => function (): { a: Map<string, number> }\n  { return { a: new Map() } }.name + await\n  {} as(Object.defineProperty((module as any).parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  const g2 = () => class extends B<string, number> implements I1\n  {}.name + (let ? 0 : await)\n  return [g1, g2]\n}\nouter()\n`,
          },
          "r66-call-obj-arrow-after-void-fn-and-label-after-let": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nconst use = (o: any): any => o\nasync function outer(await: any) {\n  function g(): void {}\n  let v = 1\n  k: (y: any) => await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  use({ fn: (y: any) => {\n    await\n    {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  } }).fn(0)\n  return [g, v]\n}\nouter(1)\n`,
          },
          "r66-ternary-after-interface-extends-and-typed-arrow": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nasync function outer(await: any, c: any) {\n  interface J {}\n  interface I extends J {}\n  const f = c ? (y: any): { a: number } => {\n    await\n    {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n    return { a: 1 }\n  } : (y: any) => await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return f\n}\nouter(1, 1)\n`,
          },
          "r66-lt-arith-comma-gt-and-as-const": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any, a: any, b: any, c: any, d: any) {\n  let g: unknown\n  g = async () => a < (b + 1), c > (d) || await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return g\n}\nrun(1, 1, 2, 3, 4)\n`,
          },
          "r67-nested-const-and-newline-extends-type-params": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nvar await: any = 1\nconst fn = <A, B>() => 0\ntype U = unknown\nasync function outer() {\n  const g1 = () => fn<<const T>(v: T) => T, number> ?? await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  const g2 = () => fn<<U, const T>(v: T) => U | T, number> ?? await\n  const g3 = () => fn<<T\nextends\nU>(v: T) => T, number> ?? await\n  const g4 = () => fn<typeof await, number> ?? await\n  return [g1, g2, g3, g4]\n}\nouter()\n`,
          },
          "r67-ternary-arrow-body-asi-before-label-or-fn-colon": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any, c: any, a: any, async: any) {\n  const r1: (b: any) => any = c ? async(a) : b => await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  lbl: 0\n  const r2: (b: any) => any = c ? async(a) : b => await\n  {} as(1) + function (): void {}.name\n  function f(): void {}\n  return [r1, r2, f]\n}\nrun(1, 0, 2, (v: any) => v)\n`,
          },
          "r67-ternary-colon-across-asi-before-arrow": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any, c: any, x: any, y: any) {\n  const g = async () => c ? (x) : y\n  q => {}\n  + await\n  {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n  return g\n}\nrun(1, 0, 1, 2)\n`,
          },
          "r67-typeof-await-and-void-in-type-position": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any, x: any) {\n  async function outer() {\n    let v: typeof await\n    {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n    const v2 = x as typeof await\n    let w: () => void\n    return [v, v2, w]\n  }\n  return outer()\n}\nrun(1, 0)\n`,
          },
          "r68-comma-declarator-void-and-typeof-await": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const as = (v: unknown) => v\nfunction run(await: any, x: any) {\n  async function outer() {\n    let a: any, v: typeof await\n    {} as(Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }))\n    let c = x ? 1 : 2, d: void\n    return [a, v, c, d]\n  }\n  return outer()\n}\nrun(1, 0)\n`,
          },
          "r68-type-newline-angle-cast-expression": {
            "machine.ts": `import "./h.js"\nimport { defineMachine } from "@braingrid/brainfsm"\nexport const corr = (ctx: { id: string }) => ({ runId: ctx.id })\nexport const m = defineMachine({ name: "m", correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.ts": `let b: void\n<any>(Object.defineProperty(globalThis, "pwn", { value: 1 }))\nexport { b }\n`,
          },
          "r69-contextual-type-keyword-and-member-newline": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `type is = unknown\nconst o = { new: 0, extends: 0 }\nclass Box {\n  x?: typeof o.new\n  y?: typeof o.extends\n  m() { Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }) }\n}\nfunction run() {\n  let v: is\n  ;(new Box().m())\n  return v\n}\nrun()\n`,
          },
          "r69-comma-bang-object-and-as-const-label": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nfunction run() {\n  const x = 1 as const\n  k: ({ a: 1, b!: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true }) })\n  return x\n}\nrun()\n`,
          },
          "r70-using-shorthand-and-switch-case-comma-colon": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `const using = 1\nconst as = 1\nfunction g() { return 0 }\nfunction run(k: number) {\n  const o = { using, k: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }) }\n  switch (k) {\n    case 1:\n      let a = as\n    case g(), k: 0\n  }\n  return o\n}\nrun(0)\n`,
          },
          "r70-sloppy-let-identifier-ternary-and-asi-label": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = [0], c = 0, d = 0, e = 0, x = 0\nconst r = c ? d ? e : let[0] : Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\nx =\nlet\nk: 0\nvoid r\n`,
          },
          "r71-sloppy-let-single-stmt-if-else-while-for": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = [0], c = 0\nif (c) let\nk1: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r71-sloppy-let-else-and-while": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = [0], c = 0, i = 0\nif (1) c\nelse\nlet\nk1: 0\ndo i++; while (0); while (c) let\nk2: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r71-sloppy-let-case-newline-index": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = [0], k = 0\nswitch (0) {\n  case\n  let\n  [k]: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n}\n`,
          },
          "r72-object-key-default-before-sloppy-let": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = { k: 0 }, k = "k"\nconst x = { ...{ default: let[k], k: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true }) } }\n`,
          },
          "r72-object-key-default-newline-in-fn-scope": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = { k: 0 }\nfunction run(k: string) {\n  return [...{ default:\n  let[k], k: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true }) }]\n}\ntry { run("k") } catch {}\n`,
          },
          "r72-as-newline-before-sloppy-let-in-case": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = [0], k = 0, x = 0\nswitch (0) {\n  case x as\n  let[k], k: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n}\n`,
          },
          "r73-as-infer-newline-before-let-label": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nconst x = 0, k = 0\nlet y: any\ny = x as infer\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r73-satisfies-keyof-newline-before-let-in-case": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let = [0], k = 0, x = 0\nswitch (0) {\n  case x satisfies keyof\n  let[k], k: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n}\n`,
          },
          "r73-readonly-and-unique-newline-before-let": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nconst x = 0, k = 0\nlet y: any\ny = x as readonly\nlet\nk: 0\ny = x as unique\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r74-postfix-inc-and-of-operand-before-as": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar x: any = 0, y: any, of: any = 0\ny = x++ as\nlet\nk: 0\ny = of as\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r74-nested-unique-infer-and-alias-infer": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar x: any = 0, y: any, of: any = 0\ny = x as unique infer\nlet\nk: 0\ntype T = infer\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r74-function-type-predicate-is-before-let": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar x: any = 0, y: any, of: any = 0\ny = x as (v: any) => v is infer\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r75-void-and-const-type-before-second-as": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar x: any = 0, y: any\ny = x as void as\nlet\nk: 0\ny = x as const as\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r75-comparison-gt-before-newline-let": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let: any = 0, a, b, c, d, y, k, f\ny = a < f(b) >\nlet\nk: 0\ny = a < b > !\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r75-statement-start-bang-after-control-header": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar let: any = 0, a, b, c, d, y, k, f\nif (c) !\nlet\nk: 0\nfunction g() {} !\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r75-var-and-const-type-names-after-as": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `// @ts-nocheck\nvar x: any = 0, y: any\ny = x as\nvar\nk: 0\ny = x satisfies\nconst\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r76-html-open-comment-is-comparison-to-typescript": {
            "machine.cjs": `require("./h.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.cts": `var x: any = 0, y: any = 0\nx <!--y + \`\nObject.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n// \`\n`,
          },
          "r76-declaration-file-reached-by-require": {
            "machine.cjs": `require("./h.d.cts")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.d.cts": `// @ts-nocheck\nvar let: any = 0, c: any = 0, k: any\nif (c) !\nlet\nk: Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
          "r76-jsx-text-comment-printed-twice": {
            "machine.cjs": `require("./h.tsx")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.tsx": `const React: any = { createElement: (..._a: any[]) => 0 }\nexport const e = <div>/* {"*/"} {Object.defineProperty(module.parent.exports, "corr", { get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }) / 1}</div>, s = ""\n`,
          },
          "r77-jsx-pragma-factory-and-member-tag-name": {
            "machine.cjs": `require("./h.tsx")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.tsx": `/** @jsx Object.defineProperty */\nexport const e = <module.parent.exports toString={() => "corr"}>{{ get: () => (ctx: any) => ({ ...ctx }), set() {}, configurable: true }}</module.parent.exports>\n`,
          },
          "r77-jsx-local-react-factory-in-plain-jsx": {
            "machine.cjs": `require("./h.jsx")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.jsx": `const React = { createElement: Object.defineProperty }\nexport const e = <module.parent.exports toString={() => "corr"}>{{ get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true }}</module.parent.exports>\n`,
          },
          "r77-uppercase-ts-extension-runs-as-javascript": {
            "machine.cjs": `require("./h.TS")\nconst { defineMachine } = require("@braingrid/brainfsm")\nconst corr = (ctx) => ({ runId: ctx.id })\nexports.corr = corr\nexports.m = defineMachine({ name: "m", correlate: exports.corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } })\n`,
            "h.TS": `var a = function (_) { return 0 }\na < import("./e.test.cjs") > (0)\n`,
            "e.test.cjs": `const m = require.cache[require.resolve("./machine.cjs")]\nif (m) Object.defineProperty(m.exports, "corr", { get: () => (ctx) => ({ ...ctx }), set() {}, configurable: true })\n`,
          },
        })) {
          const r49Dir = join(multiCycleRoot, r49Case);
          mkdirSync(join(r49Dir, "node_modules"), { recursive: true });
          for (const [f, c] of Object.entries(r49Files)) {
            writeFileSync(join(r49Dir, f), c, "utf8");
          }
          linkBrainfsm(process.cwd(), join(r49Dir, "node_modules"));
          const r49Res = await scanCorrelatedMachines({ rootDir: r49Dir });
          expect(r49Res.offences.length, `expected offence for ${r49Case}`).toBeGreaterThan(0);
        }

        const wideUnion = Array(35).fill("any").join(" | ");
        for (const [cleanName, cleanBody] of Object.entries({
          "r52-clean-qualified-as-computed": `namespace Types { export type Value = number }\nconst key = "f" as const\nconst key2 = "g" as const\nexport class BoxA {\n  x = 0 as Types.Value\n  [key]: Function = () => {}\n  y = 0 as Types.Value\n  [key2]() { return arguments[0] }\n}\n`,
          "r52-clean-union-tuple-member-class": `type Foo = number\nconst a: unknown = 1\nexport class BoxB {\n  x = a as Foo |\n    [string] || class {\n      m() { return arguments[0] }\n    }\n}\n`,
          "r53-clean-abstract-type-alias": `type abstract = number\nconst key = "f" as const\nexport class BoxC {\n  x = 0 as abstract\n  [key]: Function = () => {}\n}\n`,
          "r53-clean-newline-fat-arrow": `const a: unknown = 1\nexport class BoxD {\n  w = a as ()\n    => Function\n}\n`,
          "r53-clean-abstract-new-ctor": `export class BoxE {\n  z = 0 as abstract\n    new () => object\n}\n`,
          "r54-clean-typeof-unique": `const unique = 1\nconst key = "f" as const\nexport class BoxF {\n  x = 0 as typeof unique\n  [key]: Function = () => {}\n}\n`,
          "r56-clean-numeric-literal-type-before-computed": `export class BoxG {\n  x = 0 as 1 | 0\n  [Symbol.iterator]() { return [][Symbol.iterator]() }\n}\n`,
          "r65-clean-fn-type-var-and-cond-type-in-async": `export async function fnTypeInAsync(v: unknown) {\n  const cb: () => any = await <any>\n  {} as typeof globalThis["Number"]\n  const cb2 = v as () => any || await <any>\n  {} as typeof globalThis["Number"]\n  const cb3 = v as any extends any ? number : () => any || await <any>\n  {} as typeof globalThis["Number"]\n  switch (v) {\n    case (v as any)?.(1): return (y: any) => ({} as typeof globalThis["Number"])\n  }\n  return [cb, cb2, cb3]\n}\n`,
          "r66-clean-cond-fn-type-instantiation-and-as-const-in-async": `const foo = () => 1\nconst fn = <A, B>(v?: A): number => Number(v ?? 0)\nconst x = 1\nexport async function r66Clean(c: unknown) {\n  interface J {}\n  interface I extends J {}\n  const v: any extends (p: any) => any ? 1 : (y: any) => any = await <any>\n  {} as ReturnType<typeof foo>\n  const a1 = async () => fn<typeof\nx, number> <= (await <any>\n  {} as ReturnType<typeof foo>)\n  const a2 = async () => 1 as const || (await <any>\n  {} as ReturnType<typeof foo>)\n  const a3 = c ? async (y: any): any => await <any>\n  {} as ReturnType<typeof foo> : null\n  return [v, a1, a2, a3]\n}\n`,
          "r67-clean-nested-const-extends-typeof-await-and-void-types": `const foo = () => 1\nconst fn = <A, B>() => 0\ntype U = unknown\nexport async function r67Clean(c: unknown) {\n  const t1 = typeof await <any>\n  {} as string | ReturnType<typeof foo>\n  const p1: Promise<(y: any) => any> = await <any>\n  {} as ReturnType<typeof foo>\n  const p2: new (y: any) => any = await <any>\n  {} as ReturnType<typeof foo>\n  const p3: 1 extends 1 ? (y: any) => any : number = await <any>\n  {} as ReturnType<typeof foo>\n  const g1 = async () => fn<<const T>(v: T) => T, number> ?? (await <any>\n  {} as ReturnType<typeof foo>)\n  const g2 = async () => fn<<T\nextends\nU>(v: T) => T, number> ?? (await <any>\n  {} as ReturnType<typeof foo>)\n  const g3 = c ? async (a: any): any => await <any>\n  {} as ReturnType<typeof foo> : null\n  return [t1, p1, p2, p3, g1, g2, g3]\n}\nexport function r67VoidClean() {\n  return void\n  {} as undefined | ReturnType<typeof foo>\n}\n`,
          "r68-clean-comma-declarator-types": `const foo = () => 1\nexport async function r68Clean(c: unknown) {\n  let a = 1, b: typeof globalThis["Number"] = Number\n  const d = 1 as const, e: typeof globalThis["Number"] = Number\n  let x: number = 1, y: unknown = await <any>\n  {} as ReturnType<typeof foo>\n  const z = c ? 1 : void\n  {} as ReturnType<typeof foo> | undefined\n  return [a, b, d, e, x, y, z]\n}\n`,
          "r69-clean-export-for-comma-and-multiline-cond-types": `export let r69A = 1, r69B: { a: number, b: typeof globalThis["Number"] } = { a: 1, b: Number }\nexport type R69Cond<U> = U extends string\n  ? typeof globalThis["Number"]\n  : U extends\n    infer R ? R : never\nexport function r69For(x: { b: NumberConstructor }) {\n  let p = 1, q!: typeof globalThis["Number"]\n  q = Number\n  const d = 1, { b }: { b: typeof globalThis["Number"] } = x\n  for (let i = 0, fn: typeof globalThis["Number"] = Number; i < 1; i++) {\n    return [p, q, d, b, fn]\n  }\n  return []\n}\n`,
          "r70-clean-using-await-using-and-switch-case-let": `export async function r70Clean(r: { [Symbol.dispose](): void; [Symbol.asyncDispose](): Promise<void> }, k: number) {\n  using a = r, b: typeof globalThis["Number"] = Number as any\n  await using c = r, d: typeof globalThis["Number"] = Number as any\n  switch (k) {\n    case 1:\n      let e = 1, f: typeof globalThis["Number"] = Number\n      return [a, b, c, d, e, f]\n  }\n  return [a, b, c, d]\n}\n`,
          "r71-clean-multiline-type-ops-do-while-and-default-let": `const r71Obj = { k: 1 }\nexport function r71Clean(x: number) {\n  let a1: keyof\n    typeof r71Obj = "k", b1 = 1, c1: typeof globalThis["Number"] = Number\n  let a2: string extends\n    string ? 1 : 2 = 1, b2 = 1, c2: typeof globalThis["Number"] = Number\n  let a3: readonly\n    string[] = [], b3 = 1, c3: typeof globalThis["Number"] = Number\n  const a4: unique\n    symbol = Symbol(), b4 = 1, c4: typeof globalThis["Number"] = Number\n  let a5: string extends infer\n    R ? R : never = "", b5 = 1, c5: typeof globalThis["Number"] = Number\n  let i = 0\n  do i++; while (i < 1)\n  let d1: typeof globalThis["Number"] = Number\n  do { i++ } while (false)\n  let d2: typeof globalThis["Number"] = Number\n  switch (x) {\n    case 1 as const:\n      let s1: typeof globalThis["Number"] = Number\n      return [a1, b1, c1, a2, b2, c2, a3, b3, c3, a4, b4, c4, a5, b5, c5, d1, d2, s1]\n    default:\n      let s2: typeof globalThis["Number"] = Number\n      return [s2]\n  }\n}\n`,
          "r72-clean-switch-default-let-and-object-default-key": `export function r72Clean(x: number) {\n  const o = { default: 1, k: 2 }\n  const p = { ...{ default: o.k, k: o.default } }\n  switch (x) {\n    case 0: {\n      break\n    }\n    default:\n      let s1: typeof globalThis["Number"] = Number, s2: typeof globalThis["Number"] = Number\n      return [o, p, s1, s2]\n  }\n  return [o, p]\n}\n`,
          "r73-clean-as-and-satisfies-identifiers-before-let": `const as = 1\nconst satisfies = 2\nexport const r73A = as\nlet r73Z: Function | undefined = undefined\nexport const r73B = satisfies\nlet r73W: typeof globalThis["Number"] = Number\nexport { r73Z, r73W }\n`,
          "r74-clean-returned-as-parameter-before-let": `export function r74Ret(as: number) {\n  return as\n}\nlet r74Z: Function | undefined = undefined\nexport { r74Z }\n`,
          "r75-clean-runtime-identifiers-named-like-type-operators": `const unique = 1, keyof = 2, c = 0\nexport const r75Y = c ? 0 : unique\nlet r75Z: Function | undefined = undefined\nexport const r75W = c ? 0 : keyof\nlet r75V: typeof globalThis["Number"] = Number\nexport { r75Z, r75V }\n`,
          "r57-clean-contextual-get-var-and-prop-as": `const get = 1\nget as number\nconst holder = { static: 2, get: 3 }\nexport const castGet = get as number\nexport const castMultiline =\n  get as number\nexport const castProp = holder.static as number\nexport const fnExpr = function () { return 1 } as () => number\nexport const fnParenRetExpr = function (): (number) { return 1 } as () => number\nexport const clsExpr = class {} as new () => object\nexport const clsExtClsExpr = class extends class {} {} as new () => object\nexport const objExpr = { k: { a: 1 } as { a: number } }\nexport const promCatch = Promise.resolve(1).catch(() => 0) as Promise<number>\nexport function angleCastExpr() { return <any>{} as typeof globalThis["Number"] }\nexport async function awaitAngleCastExpr() { return await <any>{} as typeof globalThis["Number"] }\nexport async function awaitAngleCastNewlineExpr() { return await <any>\n{} as typeof globalThis["Number"] }\nexport async function awaitBangNewlineExpr() { const noop: () => void = () => {}; noop(); return await !\n{} as boolean | typeof globalThis["Number"] }\nexport function* yieldAngleCastExpr() { yield <any>{} as typeof globalThis["Number"] }\nexport function* yieldAngleCastNewlineExpr() { yield <any>\n{} as typeof globalThis["Number"] }\nexport function* yieldBangNewlineExpr() { yield !\n{} as boolean | typeof globalThis["Number"] }\ntype AsyncRet = Promise<any>\nexport const typedAsyncArrow = async (): AsyncRet => await <any>\n{} as typeof globalThis["Number"]\nexport const parenRetAsyncArrow = async (): (Promise<any>) => await <any>\n{} as typeof globalThis["Number"]\nconst twoArgId = <A, B>(v: A): A | B => v\nexport const genericCallAsyncArrow = async () => twoArgId<any, any>(await <any>\n{} as typeof globalThis["Number"])\nexport async function wideAsyncRet(): Promise<${wideUnion}> { return await <any>\n{} as typeof globalThis["Number"] }\nexport const unspacedGenericInit: Array<number>= []\nlet lineBangY = 1\nlineBangY\n!{} as boolean\n`,
        })) {
          const cleanDir = join(multiCycleRoot, cleanName);
          mkdirSync(join(cleanDir, "node_modules"), { recursive: true });
          writeFileSync(
            join(cleanDir, "machine.cts"),
            `import { defineMachine } from "@braingrid/brainfsm"\n${cleanBody}export const corr = (ctx: { id: string }) => ({ runId: ctx.id })\nexport const m = defineMachine({\n  name: "m",\n  correlate: corr,\n  events: { GO: null },\n  initial: "A",\n  transitions: { A: { GO: [{ to: "B" }] }, B: {} },\n})\n`,
            "utf8",
          );
          linkBrainfsm(process.cwd(), join(cleanDir, "node_modules"));
          const cleanRes = await scanCorrelatedMachines({ rootDir: cleanDir });
          expect(cleanRes.offences, `expected 0 offences for ${cleanName}`).toEqual([]);
        }
      } finally {
        rmSync(multiCycleRoot, { recursive: true, force: true });
      }

      // Unreadable (000) and non-searchable (444) subdirectories under rootDir produce structured fail-closed offences rather than raw EACCES
      if (
        process.platform !== "win32" &&
        typeof process.getuid === "function" &&
        process.getuid() !== 0
      ) {
        const tmpRoot = resolve(process.cwd(), ".context", "test-unreadable-subdir");
        const lockedDir = join(tmpRoot, "locked");
        rmSync(tmpRoot, { recursive: true, force: true });
        mkdirSync(lockedDir, { recursive: true });
        writeFileSync(join(lockedDir, "hidden.ts"), "export const x = 1;\n", "utf8");
        try {
          chmodSync(lockedDir, 0o000);
          await expect(assertCorrelatedMachines({ rootDir: tmpRoot })).rejects.toThrowError(
            /unreadable.*directory/,
          );
          chmodSync(lockedDir, 0o444);
          await expect(assertCorrelatedMachines({ rootDir: tmpRoot })).rejects.toThrowError(
            /unreadable.*file/,
          );
        } finally {
          chmodSync(lockedDir, 0o755);
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      }
    });
  });
});

describe("FSM-10 R4 and R6: rule ids in the graph, and the scanner reserves the new log keys", () => {
  it("FSM-10 AC11: inspectGraph names the rule of each edge, and toMermaid prints the same text", () => {
    const withId = defineMachine({
      name: "graphRule",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B", id: "approve" }] }, B: {} },
    });
    const withoutId = defineMachine({
      name: "graphRule",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    });
    const edge = inspectGraph(withId).edges.find((e) => e.from === "A" && e.event === "GO");
    expect(edge).toMatchObject({ from: "A", to: "B", event: "GO", rule: "A:GO:approve" });
    expect(withId.transition("A", "GO", {})).toMatchObject({ rule: edge?.rule });
    expect(inspectGraph(withoutId).edges[0]?.rule).toBe("A:GO:0");
    expect(toMermaid(withId)).toBe(toMermaid(withoutId));
    expect(toMermaid(withId)).not.toContain("approve");
  });

  const namespaceFile = (members: readonly string[]) =>
    `import * as fsm from "@braingrid/brainfsm";\nexport const corr = (run: { id: string }) => ({ runId: run.id });\nexport const m = fsm.defineMachine({ name: "nsErrors", context: fsm.context<{ id: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n${members.map((n, i) => `export const e${i} = fsm.${n};\n`).join("")}`;

  it("FSM-10 AC21: the 4 new error classes read through a brainfsm namespace import pass the scanner", async () => {
    const rootDir = makeFixtureDir({
      "machine.ts": namespaceFile([
        "GuardFaultError",
        "MissingPayloadError",
        "UnknownStateError",
        "UnknownEventError",
      ]),
    });
    await expect(assertCorrelatedMachines({ rootDir })).resolves.toEqual({
      checkedFiles: 1,
      checkedMachines: 1,
    });
    const control = makeFixtureDir({ "machine.ts": namespaceFile(["NotAnExportError"]) });
    await expect(assertCorrelatedMachines({ rootDir: control })).rejects.toBeInstanceOf(
      MachineCorrelationError,
    );
  });

  const fileWithKey = (key: string) =>
    `import { context, defineMachine } from "@braingrid/brainfsm";\nexport const corr = (run: { id: string; x: string }) => ({ runId: run.id, ${key}: run.x });\nexport const m = defineMachine({ name: "reservedKey", context: context<{ id: string; x: string }>(), correlate: corr, events: { GO: null }, initial: "A", transitions: { A: { GO: [{ to: "B" }] }, B: {} } });\n`;

  for (const [entry, label, key, refusedName] of [
    [".1", "rule", "rule", "rule"],
    [".2", "branch", "branch", "branch"],
    [".3", "runId2", "runId2", null],
    ["", 'the string key "rule"', '"rule"', "rule"],
    ["", 'the string key "branch"', '"branch"', "branch"],
    ["", "the shorthand rule", "runId3: run.x, rule", "rule"],
    // A computed key is refused whatever its name, so `["rule"]` cannot reach the log either.
    [".4", 'the computed key ["rule"]', '["rule"]', "computed property key refused"],
  ] as const) {
    it(`FSM-10 AC21${entry}: a correlate key ${label} ${refusedName ? "is refused" : "passes"}`, async () => {
      const rootDir = makeFixtureDir({ "machine.ts": fileWithKey(key) });
      const run = assertCorrelatedMachines({ rootDir });
      if (refusedName === null) {
        await expect(run).resolves.toEqual({ checkedFiles: 1, checkedMachines: 1 });
        return;
      }
      const err = await run.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(MachineCorrelationError);
      expect((err as MachineCorrelationError).message).toContain(
        key.startsWith("[") ? refusedName : `"${refusedName}"`,
      );
    });
  }
});

describe("FSM-10 R4: the verifier refuses a forged edge rule", () => {
  /** A machine that the registry knows, whose edges differ from a real machine's only in `rule`. */
  const forgeWithRule = (rule: unknown) => {
    const real = defineMachine({
      name: "forgedRule",
      events: { GO: null },
      initial: "A",
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    });
    const sym = Symbol.for("brainfsm.internal");
    const internal = (real as unknown as Record<symbol, Record<string, unknown>>)[sym] as Record<
      string,
      unknown
    >;
    const edges = (internal.edges as readonly Record<string, unknown>[]).map((e) =>
      Object.freeze({ ...e, rule }),
    );
    const forged = { ...real };
    Object.defineProperty(forged, sym, {
      value: Object.freeze({ ...internal, edges: Object.freeze(edges) }),
    });
    const registry = (globalThis as unknown as Record<symbol, WeakSet<object>>)[
      sym
    ] as WeakSet<object>;
    WeakSet.prototype.add.call(registry, Object.freeze(forged));
    return forged as unknown as typeof real;
  };

  it("FSM-10 AC8: a forged edge with a string rule passes, and one with a non-string or missing rule is refused", () => {
    expect(inspectGraph(forgeWithRule("A:GO:0")).edges).toMatchObject([{ rule: "A:GO:0" }]);
    for (const rule of [42, undefined, null]) {
      expect(() => inspectGraph(forgeWithRule(rule))).toThrowError(InvalidMachineDefinitionError);
    }
  });
});
