import { MessageChannel, Worker } from "node:worker_threads";
import { createStore } from "@xstate/store";
import { createMachine as createZagMachine, findTransition } from "@zag-js/core";
import {
  createMachine as createRobotMachine,
  interpret,
  guard as robotGuard,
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

const robotMachine = createRobotMachine(
  "DRAFT",
  {
    DRAFT: robotState(robotTransition("ENQUEUE", "QUEUED"), robotTransition("CANCEL", "CANCELLED")),
    QUEUED: robotState(
      robotTransition("CLAIMED", "DISPATCHING"),
      robotTransition("CANCEL", "CANCELLED"),
    ),
    DISPATCHING: robotState(
      robotTransition("PROVIDERS_STARTED", "RUNNING"),
      robotTransition("CANCEL", "CANCELLED"),
    ),
    RUNNING: robotState(
      robotTransition("ALL_PROVIDERS_DONE", "SYNTHESIZING"),
      robotTransition("CANCEL", "CANCELLED"),
    ),
    SYNTHESIZING: robotState(
      robotTransition("SYNTH_OK", "COMPLETED"),
      robotTransition(
        "SYNTH_FAILED",
        "SYNTHESIZING",
        robotGuard((ctx: { synthAttempts: number }) => ctx.synthAttempts < 3),
      ),
      robotTransition("SYNTH_FAILED", "FAILED"),
      robotTransition("CANCEL", "CANCELLED"),
    ),
    COMPLETED: robotState(),
    FAILED: robotState(),
    CANCELLED: robotState(),
  },
  (initialCtx: { runId: string; synthAttempts: number }) => initialCtx,
);

const zagMachine = createZagMachine({
  initialState: () => "DRAFT",
  states: {
    DRAFT: { on: { ENQUEUE: { target: "QUEUED" }, CANCEL: { target: "CANCELLED" } } },
    QUEUED: { on: { CLAIMED: { target: "DISPATCHING" }, CANCEL: { target: "CANCELLED" } } },
    DISPATCHING: {
      on: { PROVIDERS_STARTED: { target: "RUNNING" }, CANCEL: { target: "CANCELLED" } },
    },
    RUNNING: {
      on: { ALL_PROVIDERS_DONE: { target: "SYNTHESIZING" }, CANCEL: { target: "CANCELLED" } },
    },
    SYNTHESIZING: {
      on: {
        SYNTH_OK: { target: "COMPLETED" },
        SYNTH_FAILED: [
          {
            target: "SYNTHESIZING",
            guard: (ctx?: unknown) =>
              (ctx as { synthAttempts: number } | undefined)?.synthAttempts !== undefined &&
              (ctx as { synthAttempts: number }).synthAttempts < 3,
          },
          { target: "FAILED" },
        ],
        CANCEL: { target: "CANCELLED" },
      },
    },
    COMPLETED: {},
    FAILED: {},
    CANCELLED: {},
  },
});

function zagStep(state: string, event: string, ctx: { synthAttempts: number }): string {
  const found = findTransition(zagMachine, state, event);
  if (!found?.transitions) return state;
  const txs = Array.isArray(found.transitions) ? found.transitions : [found.transitions];
  for (const tx of txs) {
    const guardFn = (tx as { guard?: ((c: unknown) => boolean) | string }).guard;
    if (typeof guardFn !== "function" || guardFn(ctx)) {
      return tx?.target ?? state;
    }
  }
  return state;
}

const noopCb: SyncCallback = () => {};
const tfsmEdges = [
  t<string, string, SyncCallback>("DRAFT", "ENQUEUE", "QUEUED", noopCb),
  t<string, string, SyncCallback>("DRAFT", "CANCEL", "CANCELLED", noopCb),
  t<string, string, SyncCallback>("QUEUED", "CLAIMED", "DISPATCHING", noopCb),
  t<string, string, SyncCallback>("QUEUED", "CANCEL", "CANCELLED", noopCb),
  t<string, string, SyncCallback>("DISPATCHING", "PROVIDERS_STARTED", "RUNNING", noopCb),
  t<string, string, SyncCallback>("DISPATCHING", "CANCEL", "CANCELLED", noopCb),
  t<string, string, SyncCallback>("RUNNING", "ALL_PROVIDERS_DONE", "SYNTHESIZING", noopCb),
  t<string, string, SyncCallback>("RUNNING", "CANCEL", "CANCELLED", noopCb),
  t<string, string, SyncCallback>("SYNTHESIZING", "SYNTH_OK", "COMPLETED", noopCb),
  t<string, string, SyncCallback>("SYNTHESIZING", "SYNTH_FAILED_RETRY", "SYNTHESIZING", noopCb),
  t<string, string, SyncCallback>("SYNTHESIZING", "SYNTH_FAILED", "FAILED", noopCb),
  t<string, string, SyncCallback>("SYNTHESIZING", "CANCEL", "CANCELLED", noopCb),
];
const silentLogger = { error() {} };
function dispatchTfsm(
  fsm: SyncStateMachine<string, string, Record<string, SyncCallback>>,
  event: string,
  ctx: { synthAttempts: number },
): void {
  fsm.syncDispatch(
    event === "SYNTH_FAILED" && ctx.synthAttempts < 3 ? "SYNTH_FAILED_RETRY" : event,
  );
}

function tsPatternStep(state: string, event: string, ctx: { synthAttempts: number }): string {
  return match([state, event] as [string, string])
    .with(["DRAFT", "ENQUEUE"], () => "QUEUED")
    .with(["QUEUED", "CLAIMED"], () => "DISPATCHING")
    .with(["DISPATCHING", "PROVIDERS_STARTED"], () => "RUNNING")
    .with(["RUNNING", "ALL_PROVIDERS_DONE"], () => "SYNTHESIZING")
    .with(["SYNTHESIZING", "SYNTH_OK"], () => "COMPLETED")
    .with(["SYNTHESIZING", "SYNTH_FAILED"], () =>
      ctx.synthAttempts < 3 ? "SYNTHESIZING" : "FAILED",
    )
    .with(
      ["DRAFT", "CANCEL"],
      ["QUEUED", "CANCEL"],
      ["DISPATCHING", "CANCEL"],
      ["RUNNING", "CANCEL"],
      ["SYNTHESIZING", "CANCEL"],
      () => "CANCELLED",
    )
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
      bench("brainfsm (transition guarded SYNTH_FAILED)", () => {
        researchRunMachine.transition("SYNTHESIZING", "SYNTH_FAILED", benchCtx);
      }),
      bench("brainfsm (validEvents)", () => {
        researchRunMachine.validEvents("RUNNING");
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
        const svc = interpret(robotMachine, () => {}, benchCtx);
        svc.send("ENQUEUE");
        svc.send("CLAIMED");
        svc.send("PROVIDERS_STARTED");
        svc.send("ALL_PROVIDERS_DONE");
        svc.send("SYNTH_OK");
      }),
      bench("@zag-js/core (findTransition)", () => {
        const s1 = zagStep("DRAFT", "ENQUEUE", benchCtx);
        const s2 = zagStep(s1, "CLAIMED", benchCtx);
        const s3 = zagStep(s2, "PROVIDERS_STARTED", benchCtx);
        const s4 = zagStep(s3, "ALL_PROVIDERS_DONE", benchCtx);
        zagStep(s4, "SYNTH_OK", benchCtx);
      }),
      bench("@xstate/store (createStore + send)", () => {
        const store = createStore({
          context: { status: "DRAFT", synthAttempts: 1 },
          on: {
            ENQUEUE: (c) => (c.status === "DRAFT" ? { ...c, status: "QUEUED" } : c),
            CLAIMED: (c) => (c.status === "QUEUED" ? { ...c, status: "DISPATCHING" } : c),
            PROVIDERS_STARTED: (c) =>
              c.status === "DISPATCHING" ? { ...c, status: "RUNNING" } : c,
            ALL_PROVIDERS_DONE: (c) =>
              c.status === "RUNNING" ? { ...c, status: "SYNTHESIZING" } : c,
            SYNTH_OK: (c) => (c.status === "SYNTHESIZING" ? { ...c, status: "COMPLETED" } : c),
            SYNTH_FAILED: (c) =>
              c.status === "SYNTHESIZING"
                ? { ...c, status: c.synthAttempts < 3 ? "SYNTHESIZING" : "FAILED" }
                : c,
            CANCEL: (c) =>
              c.status !== "COMPLETED" && c.status !== "FAILED" && c.status !== "CANCELLED"
                ? { ...c, status: "CANCELLED" }
                : c,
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
        dispatchTfsm(fsm, "ENQUEUE", benchCtx);
        dispatchTfsm(fsm, "CLAIMED", benchCtx);
        dispatchTfsm(fsm, "PROVIDERS_STARTED", benchCtx);
        dispatchTfsm(fsm, "ALL_PROVIDERS_DONE", benchCtx);
        dispatchTfsm(fsm, "SYNTH_OK", benchCtx);
      }),
      bench("ts-pattern (match([state, event]))", () => {
        const s1 = tsPatternStep("DRAFT", "ENQUEUE", benchCtx);
        const s2 = tsPatternStep(s1, "CLAIMED", benchCtx);
        const s3 = tsPatternStep(s2, "PROVIDERS_STARTED", benchCtx);
        const s4 = tsPatternStep(s3, "ALL_PROVIDERS_DONE", benchCtx);
        tsPatternStep(s4, "SYNTH_OK", benchCtx);
      }),
      { time: 150, warmupTime: 50 },
    );

    const brain = results.get("brainfsm (transition, 5-step lifecycle)");
    const xstateStateless = results.get("xstate v5 (stateless transition)");
    expect(brain).toBeFasterThan(xstateStateless);
    // 800,000 5-step lifecycles/sec = 4,000,000 individual transitions/sec (K5 floor: <= 250 ns/op)
    expect(brain?.throughput.mean).toBeGreaterThan(800_000);
  });

  test("compares brainfsm against Node worker_threads MessageChannel IPC on 5-step lifecycle", async ({
    bench,
  }) => {
    const workerScript = `
      const { parentPort } = require("node:worker_threads");
      function step(state, event, synthAttempts) {
        if (event === "CANCEL" && state !== "COMPLETED" && state !== "FAILED" && state !== "CANCELLED") {
          return { ok: true, to: "CANCELLED" };
        }
        switch (state) {
          case "DRAFT": return event === "ENQUEUE" ? { ok: true, to: "QUEUED" } : { ok: false, to: state };
          case "QUEUED": return event === "CLAIMED" ? { ok: true, to: "DISPATCHING" } : { ok: false, to: state };
          case "DISPATCHING": return event === "PROVIDERS_STARTED" ? { ok: true, to: "RUNNING" } : { ok: false, to: state };
          case "RUNNING": return event === "ALL_PROVIDERS_DONE" ? { ok: true, to: "SYNTHESIZING" } : { ok: false, to: state };
          case "SYNTHESIZING":
            if (event === "SYNTH_OK") return { ok: true, to: "COMPLETED" };
            if (event === "SYNTH_FAILED") return { ok: true, to: synthAttempts < 3 ? "SYNTHESIZING" : "FAILED" };
            return { ok: false, to: state };
          default: return { ok: false, to: state };
        }
      }
      parentPort.on("message", ({ port }) => {
        port.on("message", (msg) => port.postMessage(step(msg.state, msg.event, msg.synthAttempts)));
      });
    `;
    const worker = new Worker(workerScript, { eval: true });
    const { port1, port2 } = new MessageChannel();
    worker.postMessage({ port: port2 }, [port2]);
    const sendStep = (state: string, event: string) =>
      new Promise<string>((resolvePromise) => {
        port1.once("message", (reply: { to: string }) => resolvePromise(reply.to));
        port1.postMessage({ state, event, synthAttempts: 1 });
      });

    try {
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
        bench("node:worker_threads (MessageChannel, 5-step lifecycle)", async () => {
          const s1 = await sendStep("DRAFT", "ENQUEUE");
          const s2 = await sendStep(s1, "CLAIMED");
          const s3 = await sendStep(s2, "PROVIDERS_STARTED");
          const s4 = await sendStep(s3, "ALL_PROVIDERS_DONE");
          await sendStep(s4, "SYNTH_OK");
        }),
        { time: 120, warmupTime: 40 },
      );

      const brain = results.get("brainfsm (transition, 5-step lifecycle)");
      const workerIpc = results.get("node:worker_threads (MessageChannel, 5-step lifecycle)");
      expect(brain).toBeFasterThan(workerIpc);
    } finally {
      port1.close();
      await worker.terminate();
    }
  });
});
