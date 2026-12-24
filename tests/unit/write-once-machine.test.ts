import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { report, upload } from "../../docs/examples/upload-write-once.js";
import { defineMachine, InvalidMachineDefinitionError } from "../../src/index.js";
import { createRunner, UnknownEventError } from "../../src/runner/index.js";
import { analyzeMachine, exploreMachine, verifyMachine } from "../../src/testing/index.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const CTX = { fileId: "f-1", bytes: 10 };

/** An adapter that counts its calls and holds one processed upload. */
const countingAdapter = () => {
  let loads = 0;
  let writes = 0;
  return {
    loads: () => loads,
    writes: () => writes,
    adapter: {
      async load() {
        loads += 1;
        return { state: "PROCESSED" as const, ctx: CTX, token: undefined, row: {} };
      },
      async compareAndSet() {
        writes += 1;
        return { applied: false as const };
      },
    },
  };
};

describe("FSM-39 R7: a write-once machine with no events", () => {
  it("FSM-39 AC10.1: defineMachine accepts no events when the one state is initial and terminal", () => {
    expect(upload.events).toEqual([]);
    expect(upload.states).toEqual(["PROCESSED"]);
    expect(upload.isTerminal("PROCESSED")).toBe(true);
  });

  it("FSM-39 AC10.2: every other machine with no events still throws empty events", () => {
    const bad = [
      // A second state.
      { initial: "PROCESSED", terminal: ["PROCESSED"], transitions: { PROCESSED: {}, OTHER: {} } },
      // An initial state that is not terminal.
      { initial: "PROCESSED", transitions: { PROCESSED: {} } },
      // A terminal state that is not the initial one.
      { initial: "NEW", terminal: ["DONE"], transitions: { NEW: {}, DONE: {} } },
      // A state named with the empty string, not terminal.
      { initial: "", terminal: [], transitions: { "": {} } },
    ];
    for (const shape of bad) {
      const define = () => defineMachine({ name: "upload", events: {}, ...shape } as never);
      expect(define).toThrow(InvalidMachineDefinitionError);
      expect(define).toThrow("empty events");
    }
  });

  it("FSM-39 AC10.1: a repeated terminal name of the one state is still a write-once machine", () => {
    const twice = defineMachine({
      name: "upload",
      events: {},
      initial: "S",
      terminal: ["S", "S"],
      transitions: { S: {} },
    });
    expect(twice.isTerminal("S")).toBe(true);
  });

  it("FSM-39 AC10.2: a machine with no events and another problem is refused with the error of that problem", () => {
    const bad: Array<[object, string]> = [
      [{ initial: "NEW", transitions: {} }, "empty transitions"],
      [
        { initial: "PROCESSED", terminal: ["OTHER"], transitions: { OTHER: {} } },
        'unknown state "PROCESSED"',
      ],
      [{ initial: "NEW", terminal: ["OTHER"], transitions: { NEW: {} } }, 'unknown state "OTHER"'],
      [
        { initial: "NEW", terminal: ["NEW", "OTHER"], transitions: { NEW: {} } },
        'unknown state "OTHER"',
      ],
    ];
    for (const [shape, message] of bad) {
      const define = () => defineMachine({ name: "upload", events: {}, ...shape } as never);
      expect(define).toThrow(InvalidMachineDefinitionError);
      expect(define).toThrow(message);
    }
  });

  it("FSM-39 AC10.2: the docs and the changelog promise empty events only for the shapes that throw it", () => {
    const api = readFileSync(join(ROOT, "docs/api.md"), "utf8");
    expect(api).toContain(
      "a machine with no events and a\nsecond state, or whose initial state is not terminal, still throws",
    );
    const entry = readFileSync(
      join(ROOT, "changelog/entries/2026-12-24-01-log-context-set-move-settled-states.ts"),
      "utf8",
    );
    expect(entry).toContain(
      "a second state, or an initial state that is not terminal, throws `empty events`",
    );
    expect(entry).not.toContain("Any other machine with no events still throws");
  });

  it("FSM-39 AC10.3: verifyMachine and analyzeMachine pass it with no unused-event or trap issue", () => {
    expect(report.violations).toEqual([]);
    expect(() => verifyMachine(upload)).not.toThrow();
    expect(analyzeMachine(upload)).toMatchObject({
      reachableStates: ["PROCESSED"],
      violations: [],
    });
  });

  it("FSM-39 AC10.4: can is false, validEvents is [], and transition refuses with UNKNOWN_EVENT", () => {
    expect(upload.can("PROCESSED", "SHIP" as never, CTX)).toBe(false);
    expect(upload.validEvents("PROCESSED")).toEqual([]);
    expect(upload.validEvents("PROCESSED", CTX)).toEqual([]);
    expect(upload.transition("PROCESSED", "SHIP" as never, CTX)).toMatchObject({
      ok: false,
      reason: "UNKNOWN_EVENT",
    });
  });

  it("FSM-39 AC10.5: a runner refuses every dispatch as for an undeclared event, before the row is read", async () => {
    const store = countingAdapter();
    const runner = createRunner(upload, { adapter: store.adapter as never });
    await expect(runner.dispatch("kernos:f-1", "SHIP" as never)).rejects.toBeInstanceOf(
      UnknownEventError,
    );
    await expect(runner.dispatchOrThrow("kernos:f-1", "SHIP" as never)).rejects.toBeInstanceOf(
      UnknownEventError,
    );
    expect(store.loads()).toBe(0);
    expect(store.writes()).toBe(0);
    // The same refusal as an undeclared event of a machine that has events.
    const other = defineMachine({
      name: "file",
      events: { PROCESS: null },
      initial: "NEW",
      terminal: ["PROCESSED"],
      transitions: { NEW: { PROCESS: [{ to: "PROCESSED" }] }, PROCESSED: {} },
    });
    const otherRunner = createRunner(other, { adapter: countingAdapter().adapter as never });
    const [a, b] = await Promise.all([
      runner.dispatch("kernos:f-1", "SHIP" as never).catch((e: unknown) => e),
      otherRunner.dispatch("kernos:f-1", "SHIP" as never).catch((e: unknown) => e),
    ]);
    expect((a as UnknownEventError).code).toBe((b as UnknownEventError).code);
  });

  it("FSM-39 AC10.6: the types accept the machine, and a dispatch of any event does not compile", () => {
    const runner = createRunner(upload, { adapter: countingAdapter().adapter as never });
    const typed = (): void => {
      // @ts-expect-error a write-once machine has no event to dispatch
      void runner.dispatch("kernos:f-1", "SHIP");
    };
    expect(typeof typed).toBe("function");
    const events: readonly never[] = upload.events;
    expect(events).toEqual([]);
  });

  it("FSM-39 AC10.7: the docs block equals its example region", () => {
    const source = readFileSync(join(ROOT, "docs/examples/upload-write-once.ts"), "utf8");
    const docs = readFileSync(join(ROOT, "docs/api.md"), "utf8");
    const region = /^\/\/ #region write-once upload\n([\s\S]*?)\n\/\/ #endregion$/m.exec(
      source,
    )?.[1];
    const block = /<!-- example: write-once upload -->\n+```ts\n([\s\S]*?)\n```/.exec(docs)?.[1];
    expect(region).toBeDefined();
    expect(block).toBe(region);
    expect(docs).toContain("(./examples/upload-write-once.ts)");
  });

  it("FSM-39 AC10.8: exploreMachine reports one configuration and no issue", () => {
    const x = exploreMachine(upload, { start: [{ ctx: CTX }] });
    expect(x.coverage).toBe("complete");
    expect(x.configurations).toBe(1);
    expect(x.probes).toBe(0);
    expect(x.issues).toEqual([]);
    expect(
      verifyMachine(upload, { explore: { start: [{ ctx: CTX }] } }).exploration.issues,
    ).toEqual([]);
  });
});
