#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { createStore } from "@xstate/store";
import { createMachine as createZagMachine, findTransition } from "@zag-js/core";
import { buildSync } from "esbuild";
import {
  createMachine as createRobotMachine,
  interpret,
  guard as robotGuard,
  state as robotState,
  transition as robotTransition,
} from "robot3";
import { match } from "ts-pattern";
import { SyncStateMachine, t } from "typescript-fsm";
import {
  createActor,
  createMachine as createXStateMachine,
  transition as xstateTransition,
} from "xstate";

if (typeof globalThis.gc !== "function") {
  const relaunched = spawnSync(process.execPath, ["--expose-gc", ...process.argv.slice(1)], {
    stdio: "inherit",
    cwd: process.cwd(),
    env: process.env,
  });
  process.exit(relaunched.status ?? 1);
}

const ROOT = process.cwd();
const { context, defineMachine } = await import(join(ROOT, "dist", "index.mjs"));

function readInstalledVersion(pkgName) {
  if (pkgName === "@braingridai/brainfsm") {
    return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  }
  if (pkgName === "node:worker_threads") {
    return process.versions.node;
  }
  const pkgJsonPath = join(ROOT, "node_modules", pkgName, "package.json");
  return JSON.parse(readFileSync(pkgJsonPath, "utf8")).version;
}

function measurePackageEntryClosureGzipBytes(packageName) {
  const res = buildSync({
    stdin: {
      contents: `export * from ${JSON.stringify(packageName)};`,
      resolveDir: ROOT,
      sourcefile: "closure-entry.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    treeShaking: false,
    write: false,
  });
  return gzipSync(res.outputFiles[0].contents, { level: 9 }).byteLength;
}

function measureTreeShakenBundle(importSnippet) {
  const res = buildSync({
    stdin: {
      contents: importSnippet,
      resolveDir: ROOT,
      sourcefile: "bench-entry.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    treeShaking: true,
    write: false,
  });
  const code = res.outputFiles[0].contents;
  return {
    minifiedBytes: code.byteLength,
    gzipBytes: gzipSync(code, { level: 9 }).byteLength,
  };
}

// ============================================================================
// Shared 8-state researchRun domain workload across all contenders
// ============================================================================

const benchCtx = Object.freeze({ runId: "run-bench-1", synthAttempts: 1 });

const brainResearchMachine = defineMachine({
  name: "researchRun",
  context: context(),
  events: {
    ENQUEUE: null,
    CLAIMED: null,
    PROVIDERS_STARTED: null,
    ALL_PROVIDERS_DONE: null,
    SYNTH_OK: null,
    SYNTH_FAILED: null,
    CANCEL: null,
  },
  initial: "DRAFT",
  terminal: ["COMPLETED", "FAILED", "CANCELLED"],
  transitions: {
    DRAFT: { ENQUEUE: [{ to: "QUEUED", effects: ["ENQUEUE_JOB"] }] },
    QUEUED: { CLAIMED: [{ to: "DISPATCHING", effects: ["START_PROVIDERS"] }] },
    DISPATCHING: { PROVIDERS_STARTED: [{ to: "RUNNING" }] },
    RUNNING: { ALL_PROVIDERS_DONE: [{ to: "SYNTHESIZING", effects: ["START_SYNTHESIS"] }] },
    SYNTHESIZING: {
      SYNTH_OK: [{ to: "COMPLETED", effects: ["PUBLISH_REPORT"] }],
      SYNTH_FAILED: [
        {
          to: "SYNTHESIZING",
          guard: ({ ctx }) => ctx.synthAttempts < 3,
          effects: ["RETRY_SYNTHESIS"],
        },
        { to: "FAILED", effects: ["RECORD_SYNTH_FAILURE"] },
      ],
    },
    COMPLETED: {},
    FAILED: {},
    CANCELLED: {},
  },
  shared: [
    {
      from: ["DRAFT", "QUEUED", "DISPATCHING", "RUNNING", "SYNTHESIZING"],
      on: { CANCEL: [{ to: "CANCELLED", effects: ["ABORT_PROVIDERS"] }] },
    },
  ],
  correlate: (ctx) => ({ runId: ctx.runId }),
});

const xstateResearchMachine = createXStateMachine({
  id: "researchRun",
  initial: "DRAFT",
  context: { runId: "run-bench-1", synthAttempts: 1 },
  states: {
    DRAFT: {
      on: {
        ENQUEUE: { target: "QUEUED" },
        CANCEL: { target: "CANCELLED" },
      },
    },
    QUEUED: {
      on: {
        CLAIMED: { target: "DISPATCHING" },
        CANCEL: { target: "CANCELLED" },
      },
    },
    DISPATCHING: {
      on: {
        PROVIDERS_STARTED: { target: "RUNNING" },
        CANCEL: { target: "CANCELLED" },
      },
    },
    RUNNING: {
      on: {
        ALL_PROVIDERS_DONE: { target: "SYNTHESIZING" },
        CANCEL: { target: "CANCELLED" },
      },
    },
    SYNTHESIZING: {
      on: {
        SYNTH_OK: { target: "COMPLETED" },
        SYNTH_FAILED: [
          { target: "SYNTHESIZING", guard: ({ context: c }) => c.synthAttempts < 3 },
          { target: "FAILED" },
        ],
        CANCEL: { target: "CANCELLED" },
      },
    },
    COMPLETED: { type: "final" },
    FAILED: { type: "final" },
    CANCELLED: { type: "final" },
  },
});

const xstateDraftSnapshot = xstateResearchMachine.resolveState({
  value: "DRAFT",
  context: benchCtx,
});
const xstateEvents = [
  Object.freeze({ type: "ENQUEUE" }),
  Object.freeze({ type: "CLAIMED" }),
  Object.freeze({ type: "PROVIDERS_STARTED" }),
  Object.freeze({ type: "ALL_PROVIDERS_DONE" }),
  Object.freeze({ type: "SYNTH_OK" }),
];

const buildRobotFromDraft = createRobotMachine(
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
        robotGuard((ctx) => ctx.synthAttempts < 3),
      ),
      robotTransition("SYNTH_FAILED", "FAILED"),
      robotTransition("CANCEL", "CANCELLED"),
    ),
    COMPLETED: robotState(),
    FAILED: robotState(),
    CANCELLED: robotState(),
  },
  (initialCtx) => initialCtx,
);
const noopRobotOnChange = () => {};

const zagResearchMachine = createZagMachine({
  initialState() {
    return "DRAFT";
  },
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
          { target: "SYNTHESIZING", guard: (ctx) => ctx.synthAttempts < 3 },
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

function zagStep(currentState, eventName, ctx) {
  const found = findTransition(zagResearchMachine, currentState, eventName);
  if (!found?.transitions) return currentState;
  const txs = Array.isArray(found.transitions) ? found.transitions : [found.transitions];
  for (let i = 0; i < txs.length; i++) {
    const tx = txs[i];
    if (!tx.guard || tx.guard(ctx)) {
      return tx.target ?? currentState;
    }
  }
  return currentState;
}

function evaluateXStateStoreLifecycle() {
  const store = createStore({
    context: { status: "DRAFT", synthAttempts: 1 },
    on: {
      ENQUEUE: (c) => (c.status === "DRAFT" ? { ...c, status: "QUEUED" } : c),
      CLAIMED: (c) => (c.status === "QUEUED" ? { ...c, status: "DISPATCHING" } : c),
      PROVIDERS_STARTED: (c) => (c.status === "DISPATCHING" ? { ...c, status: "RUNNING" } : c),
      ALL_PROVIDERS_DONE: (c) => (c.status === "RUNNING" ? { ...c, status: "SYNTHESIZING" } : c),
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
  return store.getSnapshot().context.status;
}

const noopTfsmCb = () => {};
const tfsmTransitions = [
  t("DRAFT", "ENQUEUE", "QUEUED", noopTfsmCb),
  t("DRAFT", "CANCEL", "CANCELLED", noopTfsmCb),
  t("QUEUED", "CLAIMED", "DISPATCHING", noopTfsmCb),
  t("QUEUED", "CANCEL", "CANCELLED", noopTfsmCb),
  t("DISPATCHING", "PROVIDERS_STARTED", "RUNNING", noopTfsmCb),
  t("DISPATCHING", "CANCEL", "CANCELLED", noopTfsmCb),
  t("RUNNING", "ALL_PROVIDERS_DONE", "SYNTHESIZING", noopTfsmCb),
  t("RUNNING", "CANCEL", "CANCELLED", noopTfsmCb),
  t("SYNTHESIZING", "SYNTH_OK", "COMPLETED", noopTfsmCb),
  t("SYNTHESIZING", "SYNTH_FAILED_RETRY", "SYNTHESIZING", noopTfsmCb),
  t("SYNTHESIZING", "SYNTH_FAILED", "FAILED", noopTfsmCb),
  t("SYNTHESIZING", "CANCEL", "CANCELLED", noopTfsmCb),
];
const silentTfsmLogger = { error() {} };
function dispatchTfsm(fsm, eventName, ctx) {
  const routed =
    eventName === "SYNTH_FAILED" && ctx.synthAttempts < 3 ? "SYNTH_FAILED_RETRY" : eventName;
  fsm.syncDispatch(routed);
  return fsm.getState();
}

function evaluateTsPattern(currentState, currentEvent, ctx) {
  return match([currentState, currentEvent])
    .with(["DRAFT", "ENQUEUE"], () => ({ ok: true, to: "QUEUED", effects: ["ENQUEUE_JOB"] }))
    .with(["QUEUED", "CLAIMED"], () => ({
      ok: true,
      to: "DISPATCHING",
      effects: ["START_PROVIDERS"],
    }))
    .with(["DISPATCHING", "PROVIDERS_STARTED"], () => ({ ok: true, to: "RUNNING", effects: [] }))
    .with(["RUNNING", "ALL_PROVIDERS_DONE"], () => ({
      ok: true,
      to: "SYNTHESIZING",
      effects: ["START_SYNTHESIS"],
    }))
    .with(["SYNTHESIZING", "SYNTH_OK"], () => ({
      ok: true,
      to: "COMPLETED",
      effects: ["PUBLISH_REPORT"],
    }))
    .with(["SYNTHESIZING", "SYNTH_FAILED"], () =>
      ctx.synthAttempts < 3
        ? { ok: true, to: "SYNTHESIZING", effects: ["RETRY_SYNTHESIS"] }
        : { ok: true, to: "FAILED", effects: ["RECORD_SYNTH_FAILURE"] },
    )
    .with(
      ["DRAFT", "CANCEL"],
      ["QUEUED", "CANCEL"],
      ["DISPATCHING", "CANCEL"],
      ["RUNNING", "CANCEL"],
      ["SYNTHESIZING", "CANCEL"],
      () => ({
        ok: true,
        to: "CANCELLED",
        effects: ["ABORT_PROVIDERS"],
      }),
    )
    .otherwise(() => ({ ok: false, reason: "NO_TRANSITION" }));
}

function runSyncBench(fn, warmupCount, iterations, opsPerIter = 1) {
  if (typeof globalThis.gc !== "function") {
    throw new Error("scripts/bench-report.mjs requires --expose-gc");
  }
  const runGc = globalThis.gc;
  let sink = 0;
  for (let i = 0; i < warmupCount; i++) {
    if (fn()) sink++;
  }
  runGc();
  runGc();
  const heapBefore = process.memoryUsage().heapUsed;
  const passIterations = Math.max(1, Math.floor(iterations / 5));
  const samples = [];
  for (let pass = 0; pass < 5; pass++) {
    const startNs = process.hrtime.bigint();
    for (let i = 0; i < passIterations; i++) {
      if (fn()) sink++;
    }
    const elapsedNs = Number(process.hrtime.bigint() - startNs);
    samples.push(elapsedNs / (passIterations * opsPerIter));
  }
  runGc();
  runGc();
  const heapAfter = process.memoryUsage().heapUsed;
  if (sink === 0) throw new Error("Dead-code guard tripped");

  samples.sort((a, b) => a - b);
  const medianNs = samples[2];
  const nsPerOp = Number(medianNs.toFixed(2));
  const opsPerSec = Math.round(1_000_000_000 / medianNs);
  const rawHeapDeltaBytes = heapAfter - heapBefore;
  const heapDeltaBytes = Math.max(0, rawHeapDeltaBytes);
  return { nsPerOp, opsPerSec, heapDeltaBytes, rawHeapDeltaBytes };
}

function assertContenderGraphParity() {
  const retryCtx = Object.freeze({ runId: "r-1", synthAttempts: 1 });
  const failCtx = Object.freeze({ runId: "r-2", synthAttempts: 3 });

  const evalStepByContender = {
    brainfsm: (s, ev, ctx) => {
      const r = brainResearchMachine.transition(s, ev, ctx);
      return r.ok ? r.to : s;
    },
    xstateTransition: (s, ev, ctx) => {
      const snap = xstateResearchMachine.resolveState({ value: s, context: ctx });
      return xstateTransition(xstateResearchMachine, snap, { type: ev })[0].value;
    },
    xstateActor: (s, ev, ctx) => {
      const snap = xstateResearchMachine.resolveState({ value: s, context: ctx });
      const actor = createActor(xstateResearchMachine, { snapshot: snap });
      actor.start();
      actor.send({ type: ev });
      const next = actor.getSnapshot().value;
      actor.stop();
      return next;
    },
    robot3: (s, ev, ctx) => {
      const m = createRobotMachine(
        s,
        {
          DRAFT: robotState(
            robotTransition("ENQUEUE", "QUEUED"),
            robotTransition("CANCEL", "CANCELLED"),
          ),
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
              robotGuard((c) => c.synthAttempts < 3),
            ),
            robotTransition("SYNTH_FAILED", "FAILED"),
            robotTransition("CANCEL", "CANCELLED"),
          ),
          COMPLETED: robotState(),
          FAILED: robotState(),
          CANCELLED: robotState(),
        },
        (initialCtx) => initialCtx,
      );
      const svc = interpret(m, noopRobotOnChange, ctx);
      svc.send(ev);
      return svc.machine.current;
    },
    zagCore: (s, ev, ctx) => zagStep(s, ev, ctx),
    xstateStore: (s, ev, ctx) => {
      const store = createStore({
        context: { status: s, synthAttempts: ctx.synthAttempts },
        on: {
          ENQUEUE: (c) => (c.status === "DRAFT" ? { ...c, status: "QUEUED" } : c),
          CLAIMED: (c) => (c.status === "QUEUED" ? { ...c, status: "DISPATCHING" } : c),
          PROVIDERS_STARTED: (c) => (c.status === "DISPATCHING" ? { ...c, status: "RUNNING" } : c),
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
      store.send({ type: ev });
      return store.getSnapshot().context.status;
    },
    typescriptFsm: (s, ev, ctx) => {
      const fsm = new SyncStateMachine(s, tfsmTransitions, silentTfsmLogger);
      return dispatchTfsm(fsm, ev, ctx);
    },
    tsPattern: (s, ev, ctx) => {
      const r = evaluateTsPattern(s, ev, ctx);
      return r.ok ? r.to : s;
    },
  };

  const cases = [
    ["DRAFT", "ENQUEUE", retryCtx, "QUEUED"],
    ["QUEUED", "CLAIMED", retryCtx, "DISPATCHING"],
    ["DISPATCHING", "PROVIDERS_STARTED", retryCtx, "RUNNING"],
    ["RUNNING", "ALL_PROVIDERS_DONE", retryCtx, "SYNTHESIZING"],
    ["SYNTHESIZING", "SYNTH_OK", retryCtx, "COMPLETED"],
    ["SYNTHESIZING", "SYNTH_FAILED", retryCtx, "SYNTHESIZING"],
    ["SYNTHESIZING", "SYNTH_FAILED", failCtx, "FAILED"],
    ["QUEUED", "CANCEL", retryCtx, "CANCELLED"],
    ["RUNNING", "CANCEL", retryCtx, "CANCELLED"],
    ["SYNTHESIZING", "CANCEL", retryCtx, "CANCELLED"],
  ];

  for (const [name, evalFn] of Object.entries(evalStepByContender)) {
    for (const [from, ev, ctx, expected] of cases) {
      const actual = evalFn(from, ev, ctx);
      if (actual !== expected) {
        throw new Error(
          `Contender graph mismatch in ${name}: (${from}, ${ev}, attempts=${ctx.synthAttempts}) => ${actual}, expected ${expected}`,
        );
      }
    }
  }
}

async function runWorkerMessageChannelBench(warmupCount, iterations) {
  const workerScript = `
    const { parentPort } = require("node:worker_threads");
    function step(state, event, synthAttempts) {
      if (
        event === "CANCEL" &&
        state !== "COMPLETED" &&
        state !== "FAILED" &&
        state !== "CANCELLED"
      ) {
        return { ok: true, to: "CANCELLED" };
      }
      switch (state) {
        case "DRAFT":
          return event === "ENQUEUE" ? { ok: true, to: "QUEUED" } : { ok: false, to: state };
        case "QUEUED":
          return event === "CLAIMED" ? { ok: true, to: "DISPATCHING" } : { ok: false, to: state };
        case "DISPATCHING":
          return event === "PROVIDERS_STARTED"
            ? { ok: true, to: "RUNNING" }
            : { ok: false, to: state };
        case "RUNNING":
          return event === "ALL_PROVIDERS_DONE"
            ? { ok: true, to: "SYNTHESIZING" }
            : { ok: false, to: state };
        case "SYNTHESIZING":
          if (event === "SYNTH_OK") return { ok: true, to: "COMPLETED" };
          if (event === "SYNTH_FAILED") {
            return { ok: true, to: synthAttempts < 3 ? "SYNTHESIZING" : "FAILED" };
          }
          return { ok: false, to: state };
        default:
          return { ok: false, to: state };
      }
    }
    parentPort.on("message", ({ port }) => {
      port.on("message", (msg) => {
        port.postMessage(step(msg.state, msg.event, msg.synthAttempts));
      });
    });
  `;
  const worker = new Worker(workerScript, { eval: true });
  const { port1, port2 } = new MessageChannel();
  worker.postMessage({ port: port2 }, [port2]);

  const sendStep = (state, event, synthAttempts) =>
    new Promise((resolvePromise) => {
      port1.once("message", (reply) => resolvePromise(reply.to));
      port1.postMessage({ state, event, synthAttempts });
    });

  const runFiveStepLifecycle = async () => {
    const s1 = await sendStep("DRAFT", "ENQUEUE", 1);
    const s2 = await sendStep(s1, "CLAIMED", 1);
    const s3 = await sendStep(s2, "PROVIDERS_STARTED", 1);
    const s4 = await sendStep(s3, "ALL_PROVIDERS_DONE", 1);
    return sendStep(s4, "SYNTH_OK", 1);
  };

  try {
    const runGc = typeof globalThis.gc === "function" ? globalThis.gc : () => {};
    const warmupLifecycles = Math.max(1, Math.floor(warmupCount / 5));
    let liveGuard = 0;
    for (let i = 0; i < warmupLifecycles; i++) {
      const doneState = await runFiveStepLifecycle();
      if (doneState === "COMPLETED") liveGuard++;
    }
    runGc();
    runGc();
    const heapBefore = process.memoryUsage().heapUsed;
    const passLifecycles = Math.max(1, Math.floor(iterations / 25));
    const samples = [];
    for (let pass = 0; pass < 5; pass++) {
      const startNs = process.hrtime.bigint();
      for (let i = 0; i < passLifecycles; i++) {
        const doneState = await runFiveStepLifecycle();
        if (doneState === "COMPLETED") liveGuard++;
      }
      const elapsedNs = Number(process.hrtime.bigint() - startNs);
      samples.push(elapsedNs / (passLifecycles * 5));
    }
    runGc();
    runGc();
    const heapAfter = process.memoryUsage().heapUsed;
    if (liveGuard === 0) {
      throw new Error("worker_threads benchmark failed to reach COMPLETED");
    }

    samples.sort((a, b) => a - b);
    const medianNs = samples[2];
    const nsPerOp = Number(medianNs.toFixed(2));
    const opsPerSec = Math.round(1_000_000_000 / medianNs);
    const heapDeltaBytes = Math.max(0, heapAfter - heapBefore);
    return { nsPerOp, opsPerSec, heapDeltaBytes };
  } finally {
    port1.close();
    await worker.terminate();
  }
}

assertContenderGraphParity();

// Promote OS thread from efficiency core to steady P-core frequency before timing
{
  const rampEnd = process.hrtime.bigint() + 150_000_000n;
  let rampAcc = 0;
  while (process.hrtime.bigint() < rampEnd) {
    rampAcc = (rampAcc + 1) | 0;
  }
  if (rampAcc === -1) process.stdout.write("");
}

const brainUnguardedPerf = runSyncBench(
  () => {
    const r1 = brainResearchMachine.transition("DRAFT", "ENQUEUE", benchCtx);
    if (!r1.ok) return false;
    const r2 = brainResearchMachine.transition(r1.to, "CLAIMED", benchCtx);
    if (!r2.ok) return false;
    const r3 = brainResearchMachine.transition(r2.to, "PROVIDERS_STARTED", benchCtx);
    if (!r3.ok) return false;
    const r4 = brainResearchMachine.transition(r3.to, "ALL_PROVIDERS_DONE", benchCtx);
    if (!r4.ok) return false;
    const r5 = brainResearchMachine.transition(r4.to, "SYNTH_OK", benchCtx);
    return r5.ok && r5.to === "COMPLETED";
  },
  25_000,
  200_000,
  5,
);
const brainGuardedPerf = runSyncBench(
  () => brainResearchMachine.transition("SYNTHESIZING", "SYNTH_FAILED", benchCtx).ok,
  25_000,
  500_000,
  1,
);
const brainValidEventsPerf = runSyncBench(
  () => brainResearchMachine.validEvents("RUNNING").length === 2,
  25_000,
  500_000,
  1,
);

const xstateStatelessPerf = runSyncBench(
  () => {
    let snap = xstateDraftSnapshot;
    for (let j = 0; j < 5; j++) {
      snap = xstateTransition(xstateResearchMachine, snap, xstateEvents[j])[0];
    }
    return snap.value === "COMPLETED";
  },
  25_000,
  10_000,
  5,
);
const xstateActorPerf = runSyncBench(
  () => {
    const actor = createActor(xstateResearchMachine, { snapshot: xstateDraftSnapshot });
    actor.start();
    for (let j = 0; j < 5; j++) {
      actor.send(xstateEvents[j]);
    }
    const val = actor.getSnapshot().value;
    actor.stop();
    return val === "COMPLETED";
  },
  25_000,
  10_000,
  5,
);
const robotPerf = runSyncBench(
  () => {
    const svc = interpret(buildRobotFromDraft, noopRobotOnChange, benchCtx);
    svc.send("ENQUEUE");
    svc.send("CLAIMED");
    svc.send("PROVIDERS_STARTED");
    svc.send("ALL_PROVIDERS_DONE");
    svc.send("SYNTH_OK");
    return svc.machine.current === "COMPLETED";
  },
  25_000,
  30_000,
  5,
);
const zagPerf = runSyncBench(
  () => {
    const s1 = zagStep("DRAFT", "ENQUEUE", benchCtx);
    const s2 = zagStep(s1, "CLAIMED", benchCtx);
    const s3 = zagStep(s2, "PROVIDERS_STARTED", benchCtx);
    const s4 = zagStep(s3, "ALL_PROVIDERS_DONE", benchCtx);
    const s5 = zagStep(s4, "SYNTH_OK", benchCtx);
    return s5 === "COMPLETED";
  },
  25_000,
  80_000,
  5,
);
const xstateStorePerf = runSyncBench(
  () => evaluateXStateStoreLifecycle() === "COMPLETED",
  25_000,
  20_000,
  5,
);
const tfsmPerf = runSyncBench(
  () => {
    const fsm = new SyncStateMachine("DRAFT", tfsmTransitions, silentTfsmLogger);
    dispatchTfsm(fsm, "ENQUEUE", benchCtx);
    dispatchTfsm(fsm, "CLAIMED", benchCtx);
    dispatchTfsm(fsm, "PROVIDERS_STARTED", benchCtx);
    dispatchTfsm(fsm, "ALL_PROVIDERS_DONE", benchCtx);
    dispatchTfsm(fsm, "SYNTH_OK", benchCtx);
    return fsm.getState() === "COMPLETED";
  },
  25_000,
  80_000,
  5,
);
const tsPatternPerf = runSyncBench(
  () => {
    const r1 = evaluateTsPattern("DRAFT", "ENQUEUE", benchCtx);
    const r2 = evaluateTsPattern(r1.to, "CLAIMED", benchCtx);
    const r3 = evaluateTsPattern(r2.to, "PROVIDERS_STARTED", benchCtx);
    const r4 = evaluateTsPattern(r3.to, "ALL_PROVIDERS_DONE", benchCtx);
    const r5 = evaluateTsPattern(r4.to, "SYNTH_OK", benchCtx);
    return r5.ok && r5.to === "COMPLETED";
  },
  25_000,
  80_000,
  5,
);
const workerPerf = await runWorkerMessageChannelBench(200, 1_500);

const brainBundle = measureTreeShakenBundle(`
  import { context, defineMachine } from "./dist/index.mjs";
  const m = defineMachine({
    name: "r",
    context: context<{ a: number }>(),
    events: { GO: null },
    initial: "A",
    transitions: { A: { GO: [{ to: "B" }] }, B: {} },
  });
  export default m;
`);
const brainClosureGzip = measurePackageEntryClosureGzipBytes("./dist/index.mjs");

const xstateTransitionBundle = measureTreeShakenBundle(`
  import { createMachine, transition } from "xstate";
  const m = createMachine({ id: "r", initial: "A", states: { A: { on: { GO: "B" } }, B: {} } });
  export default (s: unknown) => transition(m, m.resolveState({ value: "A", context: {} }), { type: "GO" });
`);
const xstateActorBundle = measureTreeShakenBundle(`
  import { createActor, createMachine } from "xstate";
  const m = createMachine({ id: "r", initial: "A", states: { A: { on: { GO: "B" } }, B: {} } });
  export default () => createActor(m).start();
`);
const xstateClosureGzip = measurePackageEntryClosureGzipBytes("xstate");

const robotBundle = measureTreeShakenBundle(`
  import { createMachine, interpret, state, transition } from "robot3";
  const m = createMachine("A", { A: state(transition("GO", "B")), B: state() });
  export default () => interpret(m, () => {});
`);
const robotClosureGzip = measurePackageEntryClosureGzipBytes("robot3");

const zagBundle = measureTreeShakenBundle(`
  import { createMachine, findTransition } from "@zag-js/core";
  const m = createMachine({ initialState: () => "A", states: { A: { on: { GO: { target: "B" } } }, B: {} } });
  export default () => findTransition(m, "A", "GO");
`);
const zagClosureGzip = measurePackageEntryClosureGzipBytes("@zag-js/core");

const xstateStoreBundle = measureTreeShakenBundle(`
  import { createStore } from "@xstate/store";
  export default () => createStore({ context: { s: "A" }, on: { GO: (c) => ({ ...c, s: "B" }) } });
`);
const xstateStoreClosureGzip = measurePackageEntryClosureGzipBytes("@xstate/store");

const tfsmBundle = measureTreeShakenBundle(`
  import { SyncStateMachine, t } from "typescript-fsm";
  export default () => new SyncStateMachine("A", [t("A", "GO", "B")]);
`);
const tfsmClosureGzip = measurePackageEntryClosureGzipBytes("typescript-fsm");

const tsPatternBundle = measureTreeShakenBundle(`
  import { match } from "ts-pattern";
  export default (s: string, e: string) => match([s, e]).with(["A", "GO"], () => "B").otherwise(() => s);
`);
const tsPatternClosureGzip = measurePackageEntryClosureGzipBytes("ts-pattern");

const contenders = [
  {
    id: "brainfsm-transition",
    label: "brainfsm (transition, unguarded)",
    packageName: "@braingridai/brainfsm",
    version: readInstalledVersion("@braingridai/brainfsm"),
    ...brainUnguardedPerf,
    treeShakenMinifiedBytes: brainBundle.minifiedBytes,
    treeShakenGzipBytes: brainBundle.gzipBytes,
    packageClosureGzipBytes: brainClosureGzip,
  },
  {
    id: "xstate-transition",
    label: "xstate v5 (stateless transition)",
    packageName: "xstate",
    version: readInstalledVersion("xstate"),
    ...xstateStatelessPerf,
    treeShakenMinifiedBytes: xstateTransitionBundle.minifiedBytes,
    treeShakenGzipBytes: xstateTransitionBundle.gzipBytes,
    packageClosureGzipBytes: xstateClosureGzip,
  },
  {
    id: "xstate-actor",
    label: "xstate v5 (createActor + snapshot)",
    packageName: "xstate",
    version: readInstalledVersion("xstate"),
    ...xstateActorPerf,
    treeShakenMinifiedBytes: xstateActorBundle.minifiedBytes,
    treeShakenGzipBytes: xstateActorBundle.gzipBytes,
    packageClosureGzipBytes: xstateClosureGzip,
  },
  {
    id: "robot3",
    label: "robot3 (interpret + send)",
    packageName: "robot3",
    version: readInstalledVersion("robot3"),
    ...robotPerf,
    treeShakenMinifiedBytes: robotBundle.minifiedBytes,
    treeShakenGzipBytes: robotBundle.gzipBytes,
    packageClosureGzipBytes: robotClosureGzip,
  },
  {
    id: "zag-core",
    label: "@zag-js/core (findTransition)",
    packageName: "@zag-js/core",
    version: readInstalledVersion("@zag-js/core"),
    ...zagPerf,
    treeShakenMinifiedBytes: zagBundle.minifiedBytes,
    treeShakenGzipBytes: zagBundle.gzipBytes,
    packageClosureGzipBytes: zagClosureGzip,
  },
  {
    id: "xstate-store",
    label: "@xstate/store (createStore + send)",
    packageName: "@xstate/store",
    version: readInstalledVersion("@xstate/store"),
    ...xstateStorePerf,
    treeShakenMinifiedBytes: xstateStoreBundle.minifiedBytes,
    treeShakenGzipBytes: xstateStoreBundle.gzipBytes,
    packageClosureGzipBytes: xstateStoreClosureGzip,
  },
  {
    id: "typescript-fsm",
    label: "typescript-fsm (SyncStateMachine)",
    packageName: "typescript-fsm",
    version: readInstalledVersion("typescript-fsm"),
    ...tfsmPerf,
    treeShakenMinifiedBytes: tfsmBundle.minifiedBytes,
    treeShakenGzipBytes: tfsmBundle.gzipBytes,
    packageClosureGzipBytes: tfsmClosureGzip,
  },
  {
    id: "ts-pattern",
    label: "ts-pattern (match([state, event]))",
    packageName: "ts-pattern",
    version: readInstalledVersion("ts-pattern"),
    ...tsPatternPerf,
    treeShakenMinifiedBytes: tsPatternBundle.minifiedBytes,
    treeShakenGzipBytes: tsPatternBundle.gzipBytes,
    packageClosureGzipBytes: tsPatternClosureGzip,
  },
  {
    id: "worker-threads",
    label: "node:worker_threads (MessageChannel IPC)",
    packageName: "node:worker_threads",
    version: readInstalledVersion("node:worker_threads"),
    ...workerPerf,
    treeShakenMinifiedBytes: 0,
    treeShakenGzipBytes: 0,
    packageClosureGzipBytes: 0,
  },
];

const report = {
  environment: {
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  },
  workload:
    "8-state researchRun full 5-step lifecycle (DRAFT -> COMPLETED, normalized per transition)",
  contenders,
  supplementary: {
    brainfsmGuarded: {
      label: "brainfsm (transition, guarded SYNTH_FAILED)",
      ...brainGuardedPerf,
    },
    brainfsmValidEvents: {
      label: "brainfsm (validEvents, cached tuple)",
      ...brainValidEventsPerf,
    },
  },
};

const K5_MAX_NS_PER_OP = 250;
const K5_MAX_HEAP_DELTA_BYTES = 65_536;
if (brainUnguardedPerf.nsPerOp > K5_MAX_NS_PER_OP) {
  throw new Error(
    `K5 latency ceiling exceeded: brainfsm unguarded transition is ${brainUnguardedPerf.nsPerOp} ns/op (max ${K5_MAX_NS_PER_OP} ns/op)`,
  );
}
if (brainUnguardedPerf.rawHeapDeltaBytes > K5_MAX_HEAP_DELTA_BYTES) {
  throw new Error(
    `K5 heap ceiling exceeded: brainfsm retained ${brainUnguardedPerf.rawHeapDeltaBytes} B (max ${K5_MAX_HEAP_DELTA_BYTES} B)`,
  );
}
// Direct zero-allocation gate without intermediate GC: verify frozen singleton identity and < 0.33 B/op uncollected heap delta across 100,000 calls.
{
  const sA = brainResearchMachine.transition("QUEUED", "CLAIMED", benchCtx);
  const sB = brainResearchMachine.transition("QUEUED", "CLAIMED", benchCtx);
  if (!Object.is(sA, sB) || !Object.isFrozen(sA)) {
    throw new Error("Unguarded transition did not return a frozen pre-allocated singleton");
  }
  globalThis.gc();
  globalThis.gc();
  const allocBefore = process.memoryUsage().heapUsed;
  let allocSink = 0;
  for (let i = 0; i < 100_000; i++) {
    if (brainResearchMachine.transition("QUEUED", "CLAIMED", benchCtx).ok) allocSink++;
  }
  const allocDelta = process.memoryUsage().heapUsed - allocBefore;
  if (allocSink !== 100_000 || allocDelta > 32_768) {
    throw new Error(
      `Per-op allocation regression detected: 100,000 unguarded transitions allocated ${allocDelta} B without GC`,
    );
  }
}

if (process.argv.includes("--json")) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(
    `BrainFSM Head-to-Head Benchmark (Node ${report.environment.node} on ${report.environment.platform}/${report.environment.arch})\n`,
  );
  process.stdout.write(
    `${"Contender".padEnd(42)} ${"Version".padEnd(10)} ${"ns/op".padStart(10)} ${"ops/sec".padStart(14)} ${"Heap +B".padStart(10)} ${"Gzip B".padStart(9)} ${"Closure B".padStart(10)}\n`,
  );
  process.stdout.write(`${"-".repeat(111)}\n`);
  for (const row of contenders) {
    process.stdout.write(
      `${row.label.padEnd(42)} ${row.version.padEnd(10)} ${String(row.nsPerOp).padStart(10)} ${row.opsPerSec.toLocaleString("en-US").padStart(14)} ${String(row.heapDeltaBytes).padStart(10)} ${String(row.treeShakenGzipBytes).padStart(9)} ${String(row.packageClosureGzipBytes).padStart(10)}\n`,
    );
  }
}
