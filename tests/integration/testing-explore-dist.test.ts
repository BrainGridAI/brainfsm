/**
 * FSM-35 AC15: the built package explores the guarded copy, from ESM and from CommonJS.
 * FSM-35 AC16: the built core and flow closures reach no file of dist/testing.
 */
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const requireFromTest = createRequire(import.meta.url);

interface Built {
  readonly core: {
    defineMachine: (config: unknown) => unknown;
    context: () => unknown;
    payload: () => unknown;
  };
  readonly testing: {
    exploreMachine: (
      machine: unknown,
      options: unknown,
    ) => {
      coverage: string;
      configurations: number;
      issues: readonly { kind: string; state?: string; ctx?: unknown; trace?: unknown }[];
    };
    verifyMachine: (machine: unknown, options: unknown) => unknown;
    MachineVerificationError: new (...args: never[]) => Error;
  };
  readonly flow: { replay: (machine: unknown, start: unknown, entries: unknown) => unknown };
}

const guardedCopy = ({ core }: Built) =>
  core.defineMachine({
    name: "payment",
    context: core.context(),
    events: { AUTHORIZE: core.payload(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
    initial: "PENDING",
    terminal: ["CAPTURED", "FAILED"],
    transitions: {
      PENDING: {
        AUTHORIZE: [
          {
            id: "authorize",
            to: "AUTHORIZED",
            update: ({ ctx, payload }: { ctx: object; payload: { amount: number } }) => ({
              ...ctx,
              amount: payload.amount,
            }),
          },
        ],
        DECLINE: [
          {
            id: "retry",
            to: "PENDING",
            guard: ({ ctx }: { ctx: { attempts: number } }) => ctx.attempts < 2,
            update: ({ ctx }: { ctx: { attempts: number; amount: number } }) => ({
              ...ctx,
              attempts: ctx.attempts + 1,
            }),
          },
          { id: "give-up", to: "FAILED" },
        ],
        TIMEOUT: [{ to: "FAILED" }],
      },
      AUTHORIZED: {
        CAPTURE: [
          {
            id: "capture",
            to: "CAPTURED",
            guard: ({ ctx }: { ctx: { attempts: number } }) => ctx.attempts < 2,
          },
        ],
      },
      CAPTURED: {},
      FAILED: {},
    },
  });

const domain = {
  start: [{ ctx: { attempts: 0, amount: 0 } }],
  payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }] },
};

const check = (built: Built) => {
  const machine = guardedCopy(built);
  const result = built.testing.exploreMachine(machine, domain);
  expect(result.coverage).toBe("complete");
  const deadlocks = result.issues.filter((i) => i.kind === "DEADLOCK");
  expect(deadlocks.map((i) => i.ctx)).toEqual([
    { attempts: 2, amount: 1 },
    { attempts: 2, amount: 4200 },
  ]);
  const trace = deadlocks[0]?.trace as { start: unknown; entries: readonly unknown[] };
  expect(built.flow.replay(machine, trace.start, trace.entries)).toMatchObject({
    ok: true,
    state: "AUTHORIZED",
    ctx: { attempts: 2, amount: 1 },
  });
  let thrown: unknown;
  try {
    built.testing.verifyMachine(machine, { explore: domain });
  } catch (error) {
    thrown = error;
  }
  // The error is the class of this build, with the exploration on it.
  expect(thrown).toBeInstanceOf(built.testing.MachineVerificationError);
  expect((thrown as Error).message).toMatch(/DEADLOCK/);
  expect(
    (thrown as { exploration?: { issues: readonly unknown[] } }).exploration?.issues,
  ).toHaveLength(2);
};

describe("FSM-35 R12: the built package explores the guarded copy", () => {
  it("FSM-35 AC15: the ESM build finds both deadlocks, and the trace replays", async () => {
    const load = (p: string) => import(pathToFileURL(join(ROOT, "dist", p)).href);
    check({
      core: await load("index.mjs"),
      testing: await load("testing/index.mjs"),
      flow: await load("flow/index.mjs"),
    });
  });

  it("FSM-35 AC15: the CommonJS build finds both deadlocks, and the trace replays", () => {
    const load = (p: string) => requireFromTest(join(ROOT, "dist", p));
    check({
      core: load("index.cjs"),
      testing: load("testing/index.cjs"),
      flow: load("flow/index.cjs"),
    });
  });
});

describe("FSM-35 R12: the explorer stays out of the core and flow builds", () => {
  it("FSM-35 AC16: the built core and flow closures reach no file of dist/testing", async () => {
    // The build's own walker reads every static import and re-export, in any quote style.
    const build = (await import(pathToFileURL(join(ROOT, "scripts", "build.mjs")).href)) as {
      measureTransitiveMjsClosureGzip: (entry: string) => { files: string[] };
    };
    const closure = (entry: string) =>
      build.measureTransitiveMjsClosureGzip(join(ROOT, entry)).files.map((f) => relative(ROOT, f));
    // The walker finds the explorer where it is, so an empty result below is not a blind walker.
    expect(closure("dist/testing/index.mjs")).toContain("dist/testing/explore.mjs");
    for (const entry of ["dist/index.mjs", "dist/flow/index.mjs"]) {
      const files = closure(entry);
      expect(files, entry).toContain(entry);
      expect(files.length, entry).toBeGreaterThan(1);
      expect(
        files.filter((f) => f.startsWith("dist/testing")),
        entry,
      ).toEqual([]);
    }
  });
});
