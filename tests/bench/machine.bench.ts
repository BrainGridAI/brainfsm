import { createStore } from "@xstate/store";
import { createMachine as createZagMachine, findTransition } from "@zag-js/core";
import {
  createMachine as createRobotMachine,
  interpret,
  state as robotState,
  transition as robotTransition,
} from "robot3";
import { match } from "ts-pattern";
import { type SyncCallback, SyncStateMachine, t } from "typescript-fsm";
import { describe, expect, test } from "vitest";
import {
  createActor,
  createMachine as createXStateMachine,
  transition as xstateTransition,
} from "xstate";
import { researchRunMachine } from "../fixtures/production-machines.js";

const benchCtx = Object.freeze({ runId: "run-bench-1", synthAttempts: 1 });

const xstateMachine = createXStateMachine({
  id: "researchRun",
  initial: "DRAFT",
  context: { runId: "run-bench-1", synthAttempts: 1 },
  states: {
    DRAFT: { on: { ENQUEUE: "QUEUED", CANCEL: "CANCELLED" } },
    QUEUED: { on: { CLAIMED: "DISPATCHING", CANCEL: "CANCELLED" } },
    DISPATCHING: { on: { PROVIDERS_STARTED: "RUNNING", CANCEL: "CANCELLED" } },
    RUNNING: { on: { ALL_PROVIDERS_DONE: "SYNTHESIZING", CANCEL: "CANCELLED" } },
    SYNTHESIZING: {
      on: {
        SYNTH_OK: "COMPLETED",
        SYNTH_FAILED: [
          { target: "SYNTHESIZING", guard: ({ context: c }) => c.synthAttempts < 3 },
          { target: "FAILED" },
        ],
        CANCEL: "CANCELLED",
      },
    },
    COMPLETED: { type: "final" },
    FAILED: { type: "final" },
    CANCELLED: { type: "final" },
  },
});
const xstateDraft = xstateMachine.resolveState({ value: "DRAFT", context: benchCtx });
const xstateEvents = [
  Object.freeze({ type: "ENQUEUE" } as const),
  Object.freeze({ type: "CLAIMED" } as const),
  Object.freeze({ type: "PROVIDERS_STARTED" } as const),
  Object.freeze({ type: "ALL_PROVIDERS_DONE" } as const),
  Object.freeze({ type: "SYNTH_OK" } as const),
];

const robotMachine = createRobotMachine("DRAFT", {
  DRAFT: robotState(robotTransition("ENQUEUE", "QUEUED")),
  QUEUED: robotState(robotTransition("CLAIMED", "DISPATCHING")),
  DISPATCHING: robotState(robotTransition("PROVIDERS_STARTED", "RUNNING")),
  RUNNING: robotState(robotTransition("ALL_PROVIDERS_DONE", "SYNTHESIZING")),
  SYNTHESIZING: robotState(robotTransition("SYNTH_OK", "COMPLETED")),
  COMPLETED: robotState(),
  FAILED: robotState(),
  CANCELLED: robotState(),
});

const zagMachine = createZagMachine({
  initialState: () => "DRAFT",
  states: {
    DRAFT: { on: { ENQUEUE: { target: "QUEUED" } } },
    QUEUED: { on: { CLAIMED: { target: "DISPATCHING" } } },
    DISPATCHING: { on: { PROVIDERS_STARTED: { target: "RUNNING" } } },
    RUNNING: { on: { ALL_PROVIDERS_DONE: { target: "SYNTHESIZING" } } },
    SYNTHESIZING: { on: { SYNTH_OK: { target: "COMPLETED" } } },
    COMPLETED: {},
    FAILED: {},
    CANCELLED: {},
  },
});

function zagStep(state: string, event: string): string {
  const found = findTransition(zagMachine, state, event);
  if (!found) return state;
  const tx = Array.isArray(found.transitions) ? found.transitions[0] : found.transitions;
  return tx?.target ?? state;
}

const tfsmEdges = [
  t<string, string, SyncCallback>("DRAFT", "ENQUEUE", "QUEUED"),
  t<string, string, SyncCallback>("QUEUED", "CLAIMED", "DISPATCHING"),
  t<string, string, SyncCallback>("DISPATCHING", "PROVIDERS_STARTED", "RUNNING"),
  t<string, string, SyncCallback>("RUNNING", "ALL_PROVIDERS_DONE", "SYNTHESIZING"),
  t<string, string, SyncCallback>("SYNTHESIZING", "SYNTH_OK", "COMPLETED"),
];
const silentLogger = { error() {} };

function tsPatternStep(state: string, event: string): string {
  return match([state, event] as [string, string])
    .with(["DRAFT", "ENQUEUE"], () => "QUEUED")
    .with(["QUEUED", "CLAIMED"], () => "DISPATCHING")
    .with(["DISPATCHING", "PROVIDERS_STARTED"], () => "RUNNING")
    .with(["RUNNING", "ALL_PROVIDERS_DONE"], () => "SYNTHESIZING")
    .with(["SYNTHESIZING", "SYNTH_OK"], () => "COMPLETED")
    .otherwise(() => state);
}

describe("8-state researchRun full 5-step lifecycle benchmark", () => {
  test("compares brainfsm against all synchronous JS/TS FSM contenders", async ({ bench }) => {
    const results = await bench.compare(
      bench("brainfsm (transition, 5-step lifecycle)", () => {
        const r1 = researchRunMachine.transition("DRAFT", "ENQUEUE", benchCtx);
        if (!r1.ok) return;
        const r2 = researchRunMachine.transition(r1.to, "CLAIMED", benchCtx);
        if (!r2.ok) return;
        const r3 = researchRunMachine.transition(r2.to, "PROVIDERS_STARTED", benchCtx);
        if (!r3.ok) return;
        const r4 = researchRunMachine.transition(r3.to, "ALL_PROVIDERS_DONE", benchCtx);
        if (!r4.ok) return;
        researchRunMachine.transition(r4.to, "SYNTH_OK", benchCtx);
      }),
      bench("xstate v5 (stateless transition)", () => {
        let snap = xstateDraft;
        for (const ev of xstateEvents) {
          snap = xstateTransition(xstateMachine, snap, ev)[0];
        }
      }),
      bench("xstate v5 (createActor + snapshot)", () => {
        const actor = createActor(xstateMachine, { snapshot: xstateDraft });
        actor.start();
        for (const ev of xstateEvents) {
          actor.send(ev);
        }
        actor.stop();
      }),
      bench("robot3 (interpret + send)", () => {
        const svc = interpret(robotMachine, () => {});
        svc.send("ENQUEUE");
        svc.send("CLAIMED");
        svc.send("PROVIDERS_STARTED");
        svc.send("ALL_PROVIDERS_DONE");
        svc.send("SYNTH_OK");
      }),
      bench("@zag-js/core (findTransition)", () => {
        const s1 = zagStep("DRAFT", "ENQUEUE");
        const s2 = zagStep(s1, "CLAIMED");
        const s3 = zagStep(s2, "PROVIDERS_STARTED");
        const s4 = zagStep(s3, "ALL_PROVIDERS_DONE");
        zagStep(s4, "SYNTH_OK");
      }),
      bench("@xstate/store (createStore + send)", () => {
        const store = createStore({
          context: { status: "DRAFT" },
          on: {
            ENQUEUE: (c) => (c.status === "DRAFT" ? { status: "QUEUED" } : c),
            CLAIMED: (c) => (c.status === "QUEUED" ? { status: "DISPATCHING" } : c),
            PROVIDERS_STARTED: (c) => (c.status === "DISPATCHING" ? { status: "RUNNING" } : c),
            ALL_PROVIDERS_DONE: (c) => (c.status === "RUNNING" ? { status: "SYNTHESIZING" } : c),
            SYNTH_OK: (c) => (c.status === "SYNTHESIZING" ? { status: "COMPLETED" } : c),
          },
        });
        store.send({ type: "ENQUEUE" });
        store.send({ type: "CLAIMED" });
        store.send({ type: "PROVIDERS_STARTED" });
        store.send({ type: "ALL_PROVIDERS_DONE" });
        store.send({ type: "SYNTH_OK" });
      }),
      bench("typescript-fsm (SyncStateMachine)", () => {
        const fsm = new SyncStateMachine("DRAFT", tfsmEdges, silentLogger);
        fsm.syncDispatch("ENQUEUE");
        fsm.syncDispatch("CLAIMED");
        fsm.syncDispatch("PROVIDERS_STARTED");
        fsm.syncDispatch("ALL_PROVIDERS_DONE");
        fsm.syncDispatch("SYNTH_OK");
      }),
      bench("ts-pattern (match([state, event]))", () => {
        const s1 = tsPatternStep("DRAFT", "ENQUEUE");
        const s2 = tsPatternStep(s1, "CLAIMED");
        const s3 = tsPatternStep(s2, "PROVIDERS_STARTED");
        const s4 = tsPatternStep(s3, "ALL_PROVIDERS_DONE");
        tsPatternStep(s4, "SYNTH_OK");
      }),
      { time: 150, warmupTime: 50 },
    );

    const brain = results.get("brainfsm (transition, 5-step lifecycle)");
    const xstateStateless = results.get("xstate v5 (stateless transition)");
    expect(brain).toBeFasterThan(xstateStateless);
    // 800,000 5-step lifecycles/sec = 4,000,000 individual transitions/sec (K5 floor: <= 250 ns/op)
    expect(brain?.throughput.mean).toBeGreaterThan(800_000);
  });
});
