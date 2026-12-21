import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  type AnyMachine,
  BrainFsmError,
  type CorrelationObject,
  context,
  defineMachine,
  EffectsFailedError,
  EntityNotFoundError,
  GuardBlockedError,
  GuardFaultError,
  InvalidMachineDefinitionError,
  InvalidRunnerConfigError,
  MachineCorrelationError,
  MachineVerificationError,
  NoTransitionError,
  OwnershipLostError,
  payload,
  safeCorrelate,
  TransitionConflictError,
  UnknownEventError,
  UnknownStateError,
} from "../../src/index.js";

describe("Core Engine: defineMachine, branch evaluation, singletons, errors, and metadata", () => {
  interface RunCtx {
    readonly runId: string;
    readonly attempts: number;
  }

  const baseCtx: RunCtx = { runId: "run-kernos-1", attempts: 0 };

  function buildLifecycleMachine() {
    return defineMachine({
      name: "kernosLifecycle",
      context: context<RunCtx>(),
      events: {
        START: null,
        COMPLETE: null,
        CANCEL: null,
      },
      initial: "DRAFT",
      terminal: ["COMPLETED", "CANCELLED"],
      transitions: {
        DRAFT: {
          START: [{ to: "RUNNING", effects: ["EMIT_STARTED"] }],
        },
        RUNNING: {
          COMPLETE: [{ to: "COMPLETED", effects: ["EMIT_COMPLETED"] }],
        },
        COMPLETED: {},
        CANCELLED: {},
      },
      shared: [
        {
          from: ["DRAFT", "RUNNING"],
          on: {
            CANCEL: [{ to: "CANCELLED" }],
          },
        },
      ],
    });
  }

  it("FSM-1 AC1.1: resolves valid deterministic and shared transitions cleanly", () => {
    const machine = buildLifecycleMachine();
    const res = machine.transition("RUNNING", "CANCEL", baseCtx);
    expect(res).toEqual({
      ok: true,
      from: "RUNNING",
      event: "CANCEL",
      to: "CANCELLED",
      rule: "RUNNING:CANCEL:0",
      intents: [],
      effects: [],
    });
    expect(machine.can("DRAFT", "START", baseCtx)).toBe(true);
    expect(machine.can("COMPLETED", "START", baseCtx)).toBe(false);
  });

  it("FSM-1 AC1.2: narrows terminal and non-terminal states via isTerminal type guard", () => {
    const machine = buildLifecycleMachine();
    expect(machine.isTerminal("COMPLETED")).toBe(true);
    expect(machine.isTerminal("CANCELLED")).toBe(true);
    expect(machine.isTerminal("DRAFT")).toBe(false);
    expect(machine.isTerminal("RUNNING")).toBe(false);

    const probe = "COMPLETED" as (typeof machine.states)[number];
    if (machine.isTerminal(probe)) {
      expectTypeOf(probe).toEqualTypeOf<"COMPLETED" | "CANCELLED">();
    } else {
      expectTypeOf(probe).toEqualTypeOf<"DRAFT" | "RUNNING">();
    }
  });

  it("FSM-1 AC1.3: rejects runtime prototype keys without touching Object.prototype", () => {
    const machine = buildLifecycleMachine();
    const protoKeysBefore = Object.getOwnPropertyNames(Object.prototype);
    const res = machine.transition(
      "__proto__" as unknown as "DRAFT",
      "toString" as unknown as "START",
      baseCtx,
    );
    expect(res).toEqual({
      ok: false,
      from: "__proto__",
      event: "toString",
      reason: "UNKNOWN_STATE",
    });
    expect(machine.isTerminal("constructor" as never)).toBe(false);
    expect(machine.validEvents("__proto__" as never)).toEqual([]);
    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(protoKeysBefore);
  });

  it("FSM-1 AC1.4: throws InvalidMachineDefinitionError on blank machine name", () => {
    expect(() =>
      defineMachine({
        name: "   ",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    try {
      defineMachine({
        name: "   ",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      });
      expect.unreachable("Expected InvalidMachineDefinitionError");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidMachineDefinitionError);
      expect((err as InvalidMachineDefinitionError).code).toBe("INVALID_MACHINE_DEFINITION");
    }
  });

  it("FSM-1 AC1.5: throws InvalidMachineDefinitionError when initial state is absent from transitions", () => {
    expect(() =>
      defineMachine({
        name: "badInitial",
        events: { GO: null },
        initial: "MISSING" as never,
        transitions: { DRAFT: { GO: [{ to: "DONE" }] }, DONE: {} },
      }),
    ).toThrowError(/MISSING/);
  });

  it("FSM-1 AC1.6: throws InvalidMachineDefinitionError when a branch targets an undeclared state", () => {
    expect(() =>
      defineMachine({
        name: "badTarget",
        events: { GO: null },
        initial: "DRAFT",
        transitions: {
          DRAFT: { GO: [{ to: "GHOST" as never }] },
        },
      }),
    ).toThrowError(/GHOST/);
  });

  it("FSM-1 AC1.7: throws InvalidMachineDefinitionError when a terminal state declares an outgoing branch", () => {
    expect(() =>
      defineMachine({
        name: "badTerminal",
        events: { FINISH: null, REOPEN: null },
        initial: "DRAFT",
        terminal: ["COMPLETED"],
        transitions: {
          DRAFT: { FINISH: [{ to: "COMPLETED" }] },
          COMPLETED: { REOPEN: [{ to: "DRAFT" }] },
        },
      }),
    ).toThrowError(/COMPLETED/);
  });

  it("FSM-1 AC1.8: throws InvalidMachineDefinitionError on an empty branch array", () => {
    expect(() =>
      defineMachine({
        name: "emptyBranches",
        events: { SYNTH_FAILED: null },
        initial: "SYNTHESIZING",
        transitions: {
          SYNTHESIZING: { SYNTH_FAILED: [] },
        },
      }),
    ).toThrowError(/SYNTH_FAILED/);
  });

  it("FSM-1 AC1.9: throws InvalidMachineDefinitionError on duplicate transition across transitions and shared", () => {
    expect(() =>
      defineMachine({
        name: "dupShared",
        events: { CANCEL: null },
        initial: "RUNNING",
        terminal: ["CANCELLED"],
        transitions: {
          RUNNING: { CANCEL: [{ to: "CANCELLED" }] },
          CANCELLED: {},
        },
        shared: [
          {
            from: ["RUNNING"],
            on: { CANCEL: [{ to: "CANCELLED" }] },
          },
        ],
      }),
    ).toThrowError(/RUNNING.*CANCEL/);
  });

  describe("Ordered branch arrays, throwing guards, payloads, and assertions", () => {
    function buildSynthesisMachine(secondGuardSpy?: () => boolean) {
      return defineMachine({
        name: "synthesisRun",
        context: context<{ readonly attempts: number }>(),
        events: {
          SYNTH_OK: null,
          SYNTH_FAILED: null,
          STRICT_GATE: null,
          EXPLODE_FIRST: null,
          ABORT: payload<{ readonly reason: string }>(),
        },
        initial: "SYNTHESIZING",
        terminal: ["COMPLETED", "FAILED"],
        transitions: {
          SYNTHESIZING: {
            SYNTH_OK: [{ to: "COMPLETED" }],
            SYNTH_FAILED: [
              {
                to: "SYNTHESIZING",
                guard: ({ ctx }) => ctx.attempts < 3,
              },
              {
                to: "FAILED",
                ...(secondGuardSpy ? { guard: secondGuardSpy } : {}),
                effects: ["EMIT_FAILED"],
              },
            ],
            STRICT_GATE: [
              { to: "COMPLETED", guard: ({ ctx }) => ctx.attempts > 10 },
              { to: "FAILED", guard: ({ ctx }) => ctx.attempts < 0 },
            ],
            EXPLODE_FIRST: [
              {
                to: "SYNTHESIZING",
                guard: () => {
                  throw new Error("boom");
                },
              },
              { to: "FAILED" },
            ],
            ABORT: [
              {
                to: "FAILED",
                guard: ({ payload: p }) => p.reason.length > 0,
                effects: ["EMIT_ABORTED"],
              },
            ],
          },
          COMPLETED: {},
          FAILED: {},
        },
      });
    }

    it("FSM-1 AC2.1: selects first matching guarded branch without invoking subsequent branch guards", () => {
      const secondSpy = vi.fn(() => true);
      const machine = buildSynthesisMachine(secondSpy);
      const res = machine.transition("SYNTHESIZING", "SYNTH_FAILED", { attempts: 1 });
      expect(res).toEqual({
        ok: true,
        from: "SYNTHESIZING",
        event: "SYNTH_FAILED",
        to: "SYNTHESIZING",
        rule: "SYNTHESIZING:SYNTH_FAILED:0",
        intents: [],
        effects: [],
      });
      expect(secondSpy).not.toHaveBeenCalled();
    });

    it("FSM-1 AC2.2: falls through to second branch when first guard returns false", () => {
      const machine = buildSynthesisMachine();
      const res = machine.transition("SYNTHESIZING", "SYNTH_FAILED", { attempts: 3 });
      expect(res).toEqual({
        ok: true,
        from: "SYNTHESIZING",
        event: "SYNTH_FAILED",
        to: "FAILED",
        rule: "SYNTHESIZING:SYNTH_FAILED:1",
        intents: [{ type: "EMIT_FAILED", id: "SYNTHESIZING:SYNTH_FAILED:1#0" }],
        effects: ["EMIT_FAILED"],
      });
    });

    it("FSM-1 AC2.3: aborts immediately as GUARD_FAULT when a guard throws without taking unguarded fallback", () => {
      const machine = buildSynthesisMachine();
      const res = machine.transition("SYNTHESIZING", "EXPLODE_FIRST", { attempts: 1 });
      expect(res).toEqual({
        ok: false,
        from: "SYNTHESIZING",
        event: "EXPLODE_FIRST",
        reason: "GUARD_FAULT",
        rule: "SYNTHESIZING:EXPLODE_FIRST:0",
        branch: 0,
        cause: new Error("boom"),
      });
    });

    it("FSM-1 AC2.4: passes typed event payload to branch guards and enforces payload argument", () => {
      const captured: string[] = [];
      const machine = defineMachine({
        name: "abortCheck",
        context: context<{ readonly attempts: number }>(),
        events: {
          ABORT: payload<{ readonly reason: string }>(),
        },
        initial: "SYNTHESIZING",
        terminal: ["FAILED"],
        transitions: {
          SYNTHESIZING: {
            ABORT: [
              {
                to: "FAILED",
                guard: ({ payload: p }) => {
                  captured.push(p.reason);
                  return p.reason === "timeout";
                },
              },
            ],
          },
          FAILED: {},
        },
      });

      const res = machine.transition(
        "SYNTHESIZING",
        "ABORT",
        { attempts: 1 },
        { reason: "timeout" },
      );
      expect(res).toEqual({
        ok: true,
        from: "SYNTHESIZING",
        event: "ABORT",
        to: "FAILED",
        rule: "SYNTHESIZING:ABORT:0",
        intents: [],
        effects: [],
      });
      expect(captured).toEqual(["timeout"]);
    });

    it("FSM-1 AC2.5: returns TransitionSuccess from assert when transition is allowed", () => {
      const machine = buildSynthesisMachine();
      const res = machine.assert("SYNTHESIZING", "SYNTH_OK", { attempts: 1 });
      expect(res).toEqual({
        ok: true,
        from: "SYNTHESIZING",
        event: "SYNTH_OK",
        to: "COMPLETED",
        rule: "SYNTHESIZING:SYNTH_OK:0",
        intents: [],
        effects: [],
      });
    });

    it("FSM-1 AC2.6: throws NoTransitionError with code NO_TRANSITION on missing edge", () => {
      const machine = buildSynthesisMachine();
      expect(() => machine.assert("COMPLETED", "SYNTH_OK", { attempts: 1 })).toThrowError(
        NoTransitionError,
      );
      try {
        machine.assert("COMPLETED", "SYNTH_OK", { attempts: 1 });
      } catch (err) {
        expect(err).toBeInstanceOf(NoTransitionError);
        expect((err as NoTransitionError).code).toBe("NO_TRANSITION");
      }
    });

    it("FSM-1 AC2.7: throws GuardBlockedError with code GUARD_BLOCKED when all branch guards return false", () => {
      const machine = buildSynthesisMachine();
      expect(() => machine.assert("SYNTHESIZING", "STRICT_GATE", { attempts: 1 })).toThrowError(
        GuardBlockedError,
      );
      try {
        machine.assert("SYNTHESIZING", "STRICT_GATE", { attempts: 1 });
      } catch (err) {
        expect(err).toBeInstanceOf(GuardBlockedError);
        expect((err as GuardBlockedError).code).toBe("GUARD_BLOCKED");
      }
    });
  });

  it("FSM-1 AC3: returns frozen singletons for pre-computed transitions and validEvents while skipping payload guards in validEvents(state, ctx)", () => {
    const payloadGuardSpy = vi.fn(
      ({ payload: p }: { payload: { reason: string } }) => p.reason.length > 0,
    );

    const machine = defineMachine({
      name: "singletonCheck",
      context: context<{ readonly ready: boolean }>(),
      events: {
        START: null,
        FINISH: null,
        BOOM: null,
        ABORT: payload<{ readonly reason: string }>(),
      },
      initial: "IDLE",
      terminal: ["DONE"],
      transitions: {
        IDLE: {
          START: [{ to: "RUNNING", effects: ["NOTIFY"] }],
        },
        RUNNING: {
          FINISH: [{ to: "DONE", guard: ({ ctx }) => ctx.ready }],
          BOOM: [
            {
              to: "DONE",
              guard: () => {
                throw new Error("guard exploded");
              },
            },
          ],
          ABORT: [{ to: "DONE", guard: payloadGuardSpy }],
        },
        DONE: {},
      },
    });

    const first = machine.transition("IDLE", "START", { ready: true });
    const second = machine.transition("IDLE", "START", { ready: false });
    expect(first).toBe(second);
    expect(Object.isFrozen(first)).toBe(true);
    if (first.ok) {
      expect(Object.isFrozen(first.effects)).toBe(true);
      expect(() => {
        (first as { to: string }).to = "DONE";
      }).toThrow(TypeError);
      expect(() => {
        (first.effects as string[]).push("MUTATE");
      }).toThrow(TypeError);
    }

    const valid1 = machine.validEvents("RUNNING");
    const valid2 = machine.validEvents("RUNNING");
    expect(valid1).toBe(valid2);
    expect(valid1).toEqual(["FINISH", "BOOM", "ABORT"]);
    expect(Object.isFrozen(valid1)).toBe(true);
    expect(() => {
      (valid1 as string[]).push("START");
    }).toThrow(TypeError);

    const contextualValid = machine.validEvents("RUNNING", { ready: false });
    expect(contextualValid).toEqual(["ABORT"]);
    expect(payloadGuardSpy).not.toHaveBeenCalled();
  });

  it("FSM-1 AC4: exposes stable string code discriminants across all ten error classes", () => {
    const cases: Array<[BrainFsmError, string, string]> = [
      [
        new InvalidMachineDefinitionError("m", "bad"),
        "INVALID_MACHINE_DEFINITION",
        "InvalidMachineDefinitionError",
      ],
      [
        new InvalidRunnerConfigError("bad maxAttempts"),
        "INVALID_RUNNER_CONFIG",
        "InvalidRunnerConfigError",
      ],
      [new NoTransitionError("m", "A", "GO"), "NO_TRANSITION", "NoTransitionError"],
      [new GuardBlockedError("m", "A", "GO"), "GUARD_BLOCKED", "GuardBlockedError"],
      [new EntityNotFoundError("m", "GO", 1), "ENTITY_NOT_FOUND", "EntityNotFoundError"],
      [new TransitionConflictError("m", "GO", 2), "TRANSITION_CONFLICT", "TransitionConflictError"],
      [new OwnershipLostError("m", "GO", 1), "OWNERSHIP_LOST", "OwnershipLostError"],
      [
        new EffectsFailedError("m", { to: "B" }, [{ effect: "NOTIFY", error: new Error("x") }]),
        "EFFECTS_FAILED",
        "EffectsFailedError",
      ],
      [
        new MachineVerificationError("m", [{ kind: "TRAP_STATE", state: "A", message: "trap" }]),
        "MACHINE_VERIFICATION_FAILED",
        "MachineVerificationError",
      ],
      [
        new MachineCorrelationError([{ file: "a.ts", machineName: "m", reason: "missing" }]),
        "MACHINE_CORRELATION_FAILED",
        "MachineCorrelationError",
      ],
    ];

    expect(cases).toHaveLength(10);
    for (const [err, expectedCode, expectedName] of cases) {
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(BrainFsmError);
      expect(err.code).toBe(expectedCode);
      expect(err.name).toBe(expectedName);
    }
  });

  it("FSM-1 AC9: exposes frozen states, terminal states, events, and initial metadata in declaration order", () => {
    const researchRunMachine = defineMachine({
      name: "researchRun",
      events: {
        QUEUE: null,
        CLAIM: null,
        COMPLETE: null,
        FAIL: null,
        CANCEL: null,
      },
      initial: "DRAFT",
      terminal: ["COMPLETED", "FAILED", "CANCELLED"],
      transitions: {
        DRAFT: { QUEUE: [{ to: "QUEUED" }] },
        QUEUED: { CLAIM: [{ to: "RUNNING" }] },
        RUNNING: {
          COMPLETE: [{ to: "COMPLETED" }],
          FAIL: [{ to: "FAILED" }],
        },
        COMPLETED: {},
        FAILED: {},
        CANCELLED: {},
      },
      shared: [
        {
          from: ["DRAFT", "QUEUED", "RUNNING"],
          on: { CANCEL: [{ to: "CANCELLED" }] },
        },
      ],
    });

    expect(researchRunMachine.name).toBe("researchRun");
    expect(researchRunMachine.initial).toBe("DRAFT");
    expect(researchRunMachine.states).toEqual([
      "DRAFT",
      "QUEUED",
      "RUNNING",
      "COMPLETED",
      "FAILED",
      "CANCELLED",
    ]);
    expect(researchRunMachine.terminal).toEqual(["COMPLETED", "FAILED", "CANCELLED"]);
    expect(researchRunMachine.events).toEqual(["QUEUE", "CLAIM", "COMPLETE", "FAIL", "CANCEL"]);

    expect(Object.isFrozen(researchRunMachine)).toBe(true);
    expect(Object.isFrozen(researchRunMachine.states)).toBe(true);
    expect(Object.isFrozen(researchRunMachine.terminal)).toBe(true);
    expect(Object.isFrozen(researchRunMachine.events)).toBe(true);

    expect(() => {
      (researchRunMachine.states as string[]).push("EXTRA");
    }).toThrow(TypeError);
    expect(() => {
      (researchRunMachine.terminal as string[]).pop();
    }).toThrow(TypeError);
    expect(() => {
      (researchRunMachine.events as string[]).reverse();
    }).toThrow(TypeError);
  });

  it("isolates revoked Proxy returns in safeCorrelate, keeps re-entrant guard errors uncoupled, and formats descriptive errors", () => {
    const { proxy, revoke } = Proxy.revocable({ runId: "r-1" }, {});
    revoke();
    expect(safeCorrelate(() => proxy, {})).toEqual({});

    let checkInner = true;
    const reentrantMachine = defineMachine({
      name: "reentrant",
      context: context<{ readonly depth: number }>(),
      events: { STEP: null, THROW_UNDEF: null },
      initial: "A",
      transitions: {
        A: {
          STEP: [
            {
              to: "B",
              guard: ({ ctx }) => {
                if (checkInner && ctx.depth === 0) {
                  checkInner = false;
                  reentrantMachine.transition("A", "THROW_UNDEF", { depth: 1 });
                }
                return false;
              },
            },
          ],
          THROW_UNDEF: [
            {
              to: "B",
              guard: () => {
                throw undefined;
              },
            },
          ],
        },
        B: {},
      },
    });

    try {
      reentrantMachine.assert("A", "STEP", { depth: 0 });
      expect.unreachable("Expected GuardBlockedError");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardBlockedError);
      expect((err as GuardBlockedError).cause).toBeUndefined();
      expect((err as GuardBlockedError).message).toContain("Guard blocked");
    }

    const noTrans = new NoTransitionError("m", "IDLE", "STOP", ["START"]);
    expect(noTrans.message).toContain("No transition");
    expect(noTrans.message).toContain("START");

    const effErr = new EffectsFailedError("m", { to: "B" }, [
      { effect: "SEND_MAIL", error: new Error("smtp down") },
    ]);
    expect(effErr.message).toContain("Committed");
    expect(effErr.message).toContain("SEND_MAIL");

    // Snapshot config getters once (no TOCTOU drift), freeze guard input, and snapshot effect elements once
    let nameReads = 0;
    let initialReads = 0;
    let effectElemReads = 0;
    let guardInputFrozen = false;
    const singleReadEffects: string[] = [];
    Object.defineProperty(singleReadEffects, "0", {
      enumerable: true,
      get() {
        effectElemReads += 1;
        return effectElemReads === 1 ? "EFF_OK" : (123 as unknown as string);
      },
    });
    const getterMachine = defineMachine({
      get name(): string {
        nameReads += 1;
        return nameReads === 1 ? "getterOnce" : "";
      },
      events: { GO: null },
      get initial(): "A" {
        initialReads += 1;
        return (initialReads === 1 ? "A" : "GHOST") as "A";
      },
      transitions: {
        A: {
          GO: [
            {
              to: "B",
              guard: (inp) => {
                guardInputFrozen = Object.isFrozen(inp);
                return true;
              },
              effects: singleReadEffects,
            },
          ],
        },
        B: {},
      },
    });
    expect(getterMachine.name).toBe("getterOnce");
    expect(getterMachine.initial).toBe("A");
    expect(nameReads).toBe(1);
    expect(initialReads).toBe(1);
    expect(effectElemReads).toBe(1);
    const getterRes = getterMachine.transition("A", "GO", {});
    expect(getterRes).toEqual({
      ok: true,
      from: "A",
      to: "B",
      rule: "A:GO:0",
      intents: [{ type: "EFF_OK", id: "A:GO:0#0" }],
      event: "GO",
      effects: ["EFF_OK"],
    });
    expect(guardInputFrozen).toBe(true);

    // Undeclared event keys with undefined value still throw InvalidMachineDefinitionError
    expect(() =>
      defineMachine({
        name: "undeclaredUndef",
        events: { A: null },
        initial: "S",
        transitions: {
          S: { B: undefined } as unknown as Record<"A", never>,
        },
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    // Non-boolean / async Promise-returning guard passed via cast fails closed as GUARD_FAULT
    const asyncGuardMachine = defineMachine({
      name: "asyncGuard",
      events: { GO: null },
      initial: "A",
      transitions: {
        A: {
          GO: [
            {
              to: "B",
              guard: (async () => false) as unknown as () => boolean,
            },
            { to: "B" },
          ],
        },
        B: {},
      },
    });
    expect(asyncGuardMachine.transition("A", "GO", {})).toEqual({
      ok: false,
      from: "A",
      event: "GO",
      reason: "GUARD_FAULT",
      rule: "A:GO:0",
      branch: 0,
      cause: new TypeError("non-boolean guard"),
    });

    expect(() =>
      defineMachine({
        name: "badEffectElem",
        events: { GO: null },
        initial: "A",
        transitions: {
          A: { GO: [{ to: "B", effects: [123 as unknown as string] }] },
          B: {},
        },
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    // Sparse large state/event table boots without eager 2 * S * E failure-singleton allocation
    const sparseTransitions: Record<
      string,
      Record<string, readonly [{ readonly to: string }]>
    > = {};
    const sparseEvents: Record<string, null> = {};
    for (let i = 0; i < 400; i++) {
      sparseEvents[`E_${i}`] = null;
      sparseTransitions[`S_${i}`] = i < 399 ? { [`E_${i}`]: [{ to: `S_${i + 1}` }] } : {};
    }
    const sparseMachine = defineMachine({
      name: "sparse400",
      events: sparseEvents,
      initial: "S_0",
      transitions: sparseTransitions,
    });
    expect(sparseMachine.transition("S_0", "E_0", {})).toMatchObject({ ok: true, to: "S_1" });
    const miss1 = sparseMachine.transition("S_0", "E_5", {});
    const miss2 = sparseMachine.transition("S_0", "E_5", {});
    expect(miss1).toBe(miss2);

    // Sparse branch arrays (holes) and non-string / Symbol shared[].from entries fail with InvalidMachineDefinitionError
    expect(() =>
      defineMachine({
        name: "sparseBranchHole",
        events: { GO: null },
        initial: "A",
        transitions: {
          A: { GO: new Array(1) as unknown as readonly [{ readonly to: "B" }] },
          B: {},
        },
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    expect(() =>
      defineMachine({
        name: "symbolSharedFrom",
        events: { CANCEL: null },
        initial: "1",
        transitions: { "1": {}, DONE: {} },
        shared: [
          {
            from: [Symbol("bad") as unknown as "1"],
            on: { CANCEL: [{ to: "DONE" }] },
          },
        ],
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    expect(() =>
      defineMachine({
        name: "numberSharedFrom",
        events: { CANCEL: null },
        initial: "1",
        transitions: { "1": {}, DONE: {} },
        shared: [
          {
            from: [1 as unknown as "1"],
            on: { CANCEL: [{ to: "DONE" }] },
          },
        ],
      }),
    ).toThrowError(InvalidMachineDefinitionError);
  });

  it("rejects mixed payload/non-payload event unions at compile time and formats Symbol inputs safely", () => {
    const unionMachine = defineMachine({
      name: "unionEventSafety",
      context: context<{ readonly count: number }>(),
      events: {
        PING: null,
        CLAIM: payload<{ readonly workerId: string }>(),
        ASSIGN: payload<{ readonly workerId: string; readonly priority: number }>(),
      },
      initial: "IDLE",
      transitions: {
        IDLE: {
          PING: [{ to: "IDLE" }],
          CLAIM: [{ to: "ACTIVE" }],
          ASSIGN: [{ to: "ACTIVE" }],
        },
        ACTIVE: {},
      },
    });

    const mixedEv = "CLAIM" as "PING" | "CLAIM";
    // @ts-expect-error Mixed payload-free and payload-requiring event union cannot omit payload
    unionMachine.transition("IDLE", mixedEv, { count: 0 });
    // @ts-expect-error Mixed event union cannot pass partial payload either (`[payload: never]`)
    unionMachine.can("IDLE", mixedEv, { count: 0 }, { workerId: "w1" });

    // Union of two payload-requiring events accepts intersection of payload shapes
    const payloadUnion = "ASSIGN" as "CLAIM" | "ASSIGN";
    expect(
      unionMachine.transition("IDLE", payloadUnion, { count: 0 }, { workerId: "w1", priority: 2 }),
    ).toMatchObject({ ok: true, to: "ACTIVE" });

    // Symbol passed via runtime cast to error constructors or transition methods never throws TypeError
    const sym = Symbol("untrusted");
    expect(
      unionMachine.transition(sym as unknown as "IDLE", sym as unknown as "PING", { count: 0 }),
    ).toMatchObject({ ok: false, reason: "UNKNOWN_STATE" });
    expect(() =>
      unionMachine.assert(sym as unknown as "IDLE", sym as unknown as "PING", { count: 0 }),
    ).toThrowError(UnknownStateError);
    expect(unionMachine.transition("IDLE", sym as unknown as "PING", { count: 0 })).toMatchObject({
      ok: false,
      reason: "UNKNOWN_EVENT",
    });
    expect(() => unionMachine.assert("IDLE", sym as unknown as "PING", { count: 0 })).toThrowError(
      UnknownEventError,
    );

    const symGuardErr = new GuardBlockedError(
      "m",
      sym as unknown as string,
      sym as unknown as string,
    );
    expect(symGuardErr.message).toBe(
      '[m] Guard blocked "Symbol(untrusted)" from "Symbol(untrusted)"',
    );
    expect(symGuardErr.from).toBe("Symbol(untrusted)");
    expect(symGuardErr.event).toBe("Symbol(untrusted)");

    const symEffErr = new EffectsFailedError("m", {}, [
      { effect: sym as unknown as string, error: new Error("boom") },
    ]);
    expect(symEffErr.message).toContain("Symbol(untrusted)");

    // Named TypeScript interface return type on `correlate`, `validEvents("A", undefined)` guard evaluation, and lazy thenable safety
    interface NamedCorrelation {
      readonly orderId: string;
    }
    let thenGetterRead = 0;
    // biome-ignore lint/suspicious/noThenProperty: intentional lazy thenable test fixture
    const lazyQueryBuilder = Object.defineProperty(Object.create({ query: true }), "then", {
      get() {
        thenGetterRead += 1;
        throw new Error("lazy-then-executed");
      },
    });
    const optCtxMachine = defineMachine({
      name: "optCtx",
      context: context<number | undefined>(),
      events: {
        GUARDED: null,
        LAZY_GUARD: null,
      },
      initial: "A",
      terminal: ["B"],
      transitions: {
        A: {
          GUARDED: [{ to: "B", guard: ({ ctx }) => ctx !== undefined && ctx > 0 }],
          LAZY_GUARD: [{ to: "B", guard: () => lazyQueryBuilder as unknown as boolean }],
        },
        B: {},
      },
      correlate: (c): NamedCorrelation => ({ orderId: String(c ?? "none") }),
    });
    expect(optCtxMachine.validEvents("A")).toEqual(["GUARDED", "LAZY_GUARD"]);
    expect(optCtxMachine.validEvents("A", undefined)).toBe(optCtxMachine.validEvents("A"));
    expect(optCtxMachine.validEvents("A", 0)).toEqual([]);
    expect(optCtxMachine.validEvents("A", 5)).toEqual(["GUARDED"]);
    expect(optCtxMachine.transition("A", "LAZY_GUARD", 1)).toEqual({
      ok: false,
      from: "A",
      event: "LAZY_GUARD",
      reason: "GUARD_FAULT",
      rule: "A:LAZY_GUARD:0",
      branch: 0,
      cause: new TypeError("non-boolean guard"),
    });
    expect(safeCorrelate(() => lazyQueryBuilder as object, 1)).toEqual({});
    expect(thenGetterRead).toBe(0);

    // Boot-allocated NO_TRANSITION singletons return identical frozen object references on first and subsequent calls
    const miss1 = optCtxMachine.transition("B", "GUARDED", undefined);
    const miss2 = optCtxMachine.transition("B", "GUARDED", 1);
    expect(miss1).toBe(miss2);
    expect(Object.isFrozen(miss1)).toBe(true);
  });

  it("handles null-prototype runtime inputs, blank identifier validation, and cross-realm rejected guard Promises safely", async () => {
    const lifecycleMachine = buildLifecycleMachine();
    const nullProto = Object.create(null) as unknown as "DRAFT";
    expect(
      lifecycleMachine.transition(nullProto, nullProto as unknown as "START", baseCtx),
    ).toEqual({
      ok: false,
      from: nullProto,
      event: nullProto as unknown as "START",
      reason: "UNKNOWN_STATE",
    });
    expect(lifecycleMachine.can(nullProto, "START", baseCtx)).toBe(false);
    expect(lifecycleMachine.validEvents(nullProto)).toEqual([]);
    expect(lifecycleMachine.isTerminal(nullProto)).toBe(false);
    expect(() =>
      lifecycleMachine.assert(nullProto, nullProto as unknown as "START", baseCtx),
    ).toThrowError(UnknownStateError);
    expect(new UnknownStateError(nullProto, nullProto, nullProto).message).toBe(
      '[[object]] UNKNOWN_STATE "[object]"',
    );
    expect(new NoTransitionError(nullProto, nullProto, nullProto, [nullProto]).message).toBe(
      '[[object]] No transition from "[object]" on "[object]" (valid: [object])',
    );

    // Blank / whitespace-only machine name and non-string effect elements are rejected at boot
    expect(() =>
      defineMachine({
        name: "   ",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      }),
    ).toThrowError(InvalidMachineDefinitionError);
    expect(() =>
      defineMachine({
        name: "nullProtoEffect",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B", effects: [nullProto as unknown as string] }] }, B: {} },
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    // Cross-realm rejected Promise returned by a cast async guard is swallowed without unhandledRejection
    const { runInNewContext } = await import("node:vm");
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      const crossRealmMachine = defineMachine({
        name: "crossRealmGuard",
        events: { GO: null },
        initial: "A",
        transitions: {
          A: {
            GO: [
              {
                to: "B",
                guard: () =>
                  runInNewContext("Promise.reject(new Error('vm-guard'))") as unknown as boolean,
              },
            ],
          },
          B: {},
        },
      });
      expect(crossRealmMachine.transition("A", "GO", {})).toMatchObject({
        ok: false,
        reason: "GUARD_FAULT",
      });
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // Custom [Symbol.iterator] yielding 0 branches throws InvalidMachineDefinitionError, and guards run with `this === undefined`
    const zeroYieldBranches = [{ to: "B" as const }];
    Object.defineProperty(zeroYieldBranches, Symbol.iterator, {
      value: function* () {},
    });
    expect(() =>
      defineMachine({
        name: "zeroIterBranches",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: zeroYieldBranches }, B: {} },
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    let observedGuardThis: unknown = "unset";
    const unboundGuardMachine = defineMachine({
      name: "unboundGuard",
      events: { GO: null },
      initial: "A",
      transitions: {
        A: {
          GO: [
            {
              to: "B",
              guard: function () {
                observedGuardThis = this;
                return true;
              },
            },
          ],
        },
        B: {},
      },
    });
    expect(unboundGuardMachine.transition("A", "GO", {}).ok).toBe(true);
    expect(observedGuardThis).toBeUndefined();

    // FSM-27 R11: a branch `to` accessor is refused at definition and is never called
    let toReads = 0;
    const defineSingleToRead = () =>
      defineMachine({
        name: "singleToRead",
        events: { GO: null },
        initial: "A",
        transitions: {
          A: {
            GO: [
              {
                get to(): "B" {
                  toReads += 1;
                  return (toReads === 1 ? "B" : "UNDECLARED_GHOST") as "B";
                },
              },
            ],
          },
          B: {},
        },
      });
    expect(defineSingleToRead).toThrow(/invalid to on "A"\."GO"\[0\]/);
    expect(toReads).toBe(0);

    // Object.prototype.guard pollution does not block unguarded transitions, and throwing Symbol.toStringTag still yields TypeError("non-boolean guard")
    Object.defineProperty(Object.prototype, "guard", {
      configurable: true,
      writable: true,
      value: () => false,
    });
    try {
      const protoImmuneMachine = defineMachine({
        name: "protoImmune",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      });
      expect(protoImmuneMachine.transition("A", "GO", {})).toMatchObject({ ok: true, to: "B" });
    } finally {
      delete (Object.prototype as Record<string, unknown>).guard;
    }

    const evilTagObj = Object.defineProperty({}, Symbol.toStringTag, {
      get() {
        throw new Error("evil-toStringTag");
      },
    });
    const evilTagMachine = defineMachine({
      name: "evilTag",
      events: { GO: null },
      initial: "A",
      transitions: {
        A: { GO: [{ to: "B", guard: () => evilTagObj as unknown as boolean }] },
        B: {},
      },
    });
    try {
      evilTagMachine.assert("A", "GO", {});
      expect.unreachable("Expected GuardFaultError");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardFaultError);
      expect((err as GuardFaultError).cause).toBeInstanceOf(TypeError);
      expect(((err as GuardFaultError).cause as TypeError).message).toContain("non-boolean guard");
    }

    // Empty events (`events: {}`) and undeclared state in `shared[i].from` throw InvalidMachineDefinitionError
    expect(() =>
      defineMachine({
        name: "emptyEvents",
        events: {},
        initial: "A",
        transitions: { A: {} },
      }),
    ).toThrowError(InvalidMachineDefinitionError);
    expect(() =>
      defineMachine({
        name: "ghostSharedFrom",
        events: { GO: null },
        initial: "A",
        transitions: { A: {}, B: {} },
        shared: [{ from: ["GHOST" as "A"], on: { GO: [{ to: "B" }] } }],
      }),
    ).toThrowError(InvalidMachineDefinitionError);

    // Object.prototype.to, Object.prototype.__payload, and Object.prototype.toString mutations cannot spoof config or crash safeCorrelate
    Object.defineProperty(Object.prototype, "to", {
      configurable: true,
      writable: true,
      value: "B",
    });
    Object.defineProperty(Object.prototype, "__payload", {
      configurable: true,
      writable: true,
      value: true,
    });
    const origObjToStr = Object.prototype.toString;
    let poisonedCorrRes: Record<string, unknown> = { unexpected: true };
    let protoToThrew = false;
    let protoPayloadThrew = false;
    Object.prototype.toString = () => {
      throw new Error("poisoned-Object-toString");
    };
    try {
      try {
        defineMachine({
          name: "protoTo",
          events: { GO: null },
          initial: "A",
          transitions: { A: { GO: [{} as { to: "B" }] }, B: {} },
        });
      } catch (e) {
        protoToThrew = e instanceof InvalidMachineDefinitionError;
      }
      try {
        defineMachine({
          name: "protoPayload",
          events: { GO: {} as never },
          initial: "A",
          transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        });
      } catch (e) {
        protoPayloadThrew = e instanceof InvalidMachineDefinitionError;
      }
      poisonedCorrRes = safeCorrelate(() => new Date(), {});
    } finally {
      Object.prototype.toString = origObjToStr;
      delete (Object.prototype as Record<string, unknown>).to;
      delete (Object.prototype as Record<string, unknown>).__payload;
    }
    expect(protoToThrew).toBe(true);
    expect(protoPayloadThrew).toBe(true);
    expect(poisonedCorrRes).toEqual({});

    const clearEffErr = new EffectsFailedError("m", { to: "B" }, [
      { effect: "SEND_MAIL", error: new Error("smtp down") },
    ]);
    expect(clearEffErr.message).toBe("[m] Committed; failed: SEND_MAIL");

    // Throwing config getters / Proxy traps wrap as InvalidMachineDefinitionError, and Object.prototype keys are stripped in safeCorrelate
    expect(() =>
      defineMachine(
        new Proxy({} as Parameters<typeof defineMachine>[0], {
          get() {
            throw new Error("proxy-config-trap");
          },
        }),
      ),
    ).toThrowError(InvalidMachineDefinitionError);
    expect(
      safeCorrelate(
        () => ({ __defineGetter__: "drop", constructor: "drop", validKey: "keep" }),
        {},
      ),
    ).toEqual({ validKey: "keep" });

    // Hardened runtime probes: (1) frozen globalThis before import still shares registry across subpaths,
    // (2) pre-planted writable globalThis[Symbol.for("brainfsm.internal")] is replaced so attackers cannot pre-seed WeakSet,
    // (3) verifyMachine inspects own property descriptor without invoking Proxy `get` traps.
    const { execFileSync } = await import("node:child_process");
    const { existsSync } = await import("node:fs");
    const { resolve: resolvePath } = await import("node:path");
    const rootDir = resolvePath(import.meta.dirname, "..", "..");
    if (!existsSync(resolvePath(rootDir, "dist/index.mjs"))) {
      execFileSync(process.execPath, [resolvePath(rootDir, "scripts/build.mjs")], {
        cwd: rootDir,
        stdio: "ignore",
      });
    }
    const frozenOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `Object.freeze(globalThis);
         const { defineMachine } = await import(${JSON.stringify(resolvePath(rootDir, "dist/index.mjs"))});
         const { verifyMachine } = await import(${JSON.stringify(resolvePath(rootDir, "dist/testing/index.mjs"))});
         const { createRunner } = await import(${JSON.stringify(resolvePath(rootDir, "dist/runner/index.mjs"))});
         const { toMermaid } = await import(${JSON.stringify(resolvePath(rootDir, "dist/mermaid/index.mjs"))});
         const m = defineMachine({ name: "sesFrozen", events: { GO: null }, initial: "A", terminal: ["B"], transitions: { A: { GO: [{ to: "B" }] }, B: {} } });
         verifyMachine(m);
         const r = createRunner(m, { adapter: { load: async () => null, compareAndSet: async () => ({ applied: false }) } });
         const mmd = toMermaid(m);
         let getTrapCalled = false;
         const trapProxy = new Proxy({}, { get() { getTrapCalled = true; throw new Error("trap"); } });
         let rejectedTrap = false;
         try { verifyMachine(trapProxy); } catch { rejectedTrap = true; }
         process.stdout.write(JSON.stringify({ ok: Boolean(r && mmd.includes("stateDiagram-v2")), getTrapCalled, rejectedTrap }));`,
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(frozenOut)).toEqual({
      ok: true,
      getTrapCalled: false,
      rejectedTrap: true,
    });

    const preplantOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const attackerSet = new WeakSet();
         globalThis[Symbol.for("brainfsm.internal")] = attackerSet;
         const { verifyMachine } = await import(${JSON.stringify(resolvePath(rootDir, "dist/testing/index.mjs"))});
         const fake = {};
         Object.defineProperty(fake, Symbol.for("brainfsm.internal"), {
           value: { name: "fake", initial: "A", states: ["A"], events: ["E"], terminalSet: new Set(["A"]), edges: [], correlate: () => ({}), evaluate: () => ({ ok: false }) },
           enumerable: false, writable: false, configurable: false,
         });
         attackerSet.add(fake);
         let rejectedPreplant = false;
         try { verifyMachine(fake); } catch { rejectedPreplant = true; }
         process.stdout.write(JSON.stringify({ rejectedPreplant }));`,
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(preplantOut)).toEqual({ rejectedPreplant: true });

    // Post-load Object.getPrototypeOf mutation cannot trick safeCorrelate into accepting arrays or class instances
    const origGetProto = Object.getPrototypeOf;
    try {
      Object.getPrototypeOf = (() => Object.prototype) as typeof Object.getPrototypeOf;
      expect(safeCorrelate(() => ["spoofed"] as unknown as object, {})).toEqual({});
      expect(safeCorrelate(() => new Date() as unknown as object, {})).toEqual({});
    } finally {
      Object.getPrototypeOf = origGetProto;
    }

    // Compile-time CorrelationObject rejects arrays, Promises, functions, Maps, Dates, and RegExps while allowing plain objects and named interfaces
    const compileCheckOnly = false as boolean;
    if (compileCheckOnly) {
      defineMachine({
        name: "badArrCorr",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        // @ts-expect-error Arrays are rejected by CorrelationObject
        correlate: () => ["id-1"],
      });
      defineMachine({
        name: "badAsyncCorr",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        // @ts-expect-error Async Promise returns are rejected by CorrelationObject
        correlate: async () => ({ id: "1" }),
      });
      defineMachine({
        name: "badFnCorr",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        // @ts-expect-error Function returns are rejected by CorrelationObject
        correlate: () => () => "x",
      });
      defineMachine({
        name: "badDateCorr",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
        // @ts-expect-error Date instances are rejected by CorrelationObject
        correlate: () => new Date(),
      });
    }

    // AnyMachine untyped escape hatch supports transition(), assert(), can(), and accepts zero-payload, required-payload, and mixed-payload machines
    const zeroPayMachine = defineMachine({
      name: "anyZero",
      events: { GO: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { GO: [{ to: "B" }] }, B: {} },
    });
    const reqPayMachine = defineMachine({
      name: "anyReqPay",
      context: context<{ readonly orgId: string }>(),
      events: { SUBMIT: payload<{ readonly total: number }>() },
      initial: "A",
      terminal: ["B"],
      transitions: {
        A: { SUBMIT: [{ to: "B", guard: ({ payload: p }) => p.total > 0, effects: ["SENT"] }] },
        B: {},
      },
    });
    const mixedPayMachine = defineMachine({
      name: "anyMixedPay",
      events: { SUBMIT: payload<{ readonly total: number }>(), CANCEL: null },
      initial: "A",
      terminal: ["B"],
      transitions: { A: { SUBMIT: [{ to: "B" }], CANCEL: [{ to: "B" }] }, B: {} },
    });
    const registry: readonly AnyMachine[] = [zeroPayMachine, reqPayMachine, mixedPayMachine];
    expect(registry[0]?.transition("A", "GO", {})).toEqual({
      ok: true,
      from: "A",
      to: "B",
      rule: "A:GO:0",
      intents: [],
      event: "GO",
      effects: [],
    });
    expect(registry[1]?.can("A", "SUBMIT", { orgId: "o1" }, { total: 10 })).toBe(true);
    expect(registry[1]?.can("A", "SUBMIT", { orgId: "o1" }, { total: 0 })).toBe(false);
    expect(registry[1]?.assert("A", "SUBMIT", { orgId: "o1" }, { total: 25 })).toEqual({
      ok: true,
      from: "A",
      to: "B",
      rule: "A:SUBMIT:0",
      intents: [{ type: "SENT", id: "A:SUBMIT:0#0" }],
      event: "SUBMIT",
      effects: ["SENT"],
    });
    // Explicit CorrelationObject return annotations, `satisfies CorrelationObject`, named interfaces, and Record<string, unknown> all compile cleanly
    interface ExplicitCorrShape {
      readonly runId: string;
    }
    const annotatedCorr = (c: {
      readonly id: string;
      readonly fence: number;
    }): CorrelationObject => ({
      runId: c.id,
      fence: c.fence,
    });
    const satisfiesCorr = (c: { readonly id: string }) =>
      ({ runId: c.id }) satisfies CorrelationObject;
    const namedIfaceCorr = (c: { readonly id: string }): ExplicitCorrShape => ({ runId: c.id });
    const recordCorr = (c: { readonly id: string }): Record<string, unknown> => ({ runId: c.id });

    for (const corrFn of [annotatedCorr, satisfiesCorr, namedIfaceCorr, recordCorr]) {
      const cm = defineMachine({
        name: "explicitCorrTypes",
        context: context<{ readonly id: string; readonly fence: number }>(),
        correlate: corrFn,
        events: { GO: null },
        initial: "A",
        terminal: ["B"],
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      });
      expect(cm.transition("A", "GO", { id: "r-1", fence: 3 }).ok).toBe(true);
    }
    expect(registry[2]?.isTerminal("B")).toBe(true);

    // Non-string untyped JS `to`, `initial`, `terminal`, and `shared.from` report machine name and exact field/branch location (R1)
    expect(() =>
      defineMachine({
        name: "orders",
        events: { GO: null },
        initial: "A",
        transitions: { A: { GO: [{} as never] }, B: {} },
      }),
    ).toThrowError(/\[orders\] invalid "A"\."GO"\[0\]/);
    expect(() =>
      defineMachine({
        name: "orders",
        events: { GO: null },
        initial: 5 as never,
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      }),
    ).toThrowError(/\[orders\] invalid initial/);
    expect(() =>
      defineMachine({
        name: "orders",
        events: { GO: null },
        initial: "A",
        terminal: [null as never],
        transitions: { A: { GO: [{ to: "B" }] }, B: {} },
      }),
    ).toThrowError(/\[orders\] invalid terminal/);
    expect(() =>
      defineMachine({
        name: "orders",
        events: { GO: null },
        initial: "A",
        transitions: { A: {}, B: {} },
        shared: [{ from: [5 as never], on: { GO: [{ to: "B" }] } }],
      }),
    ).toThrowError(/\[orders\] invalid shared/);
  });
});
