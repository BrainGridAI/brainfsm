import { describe, expect, it } from "vitest";
import {
  context,
  defineMachine,
  GuardBlockedError,
  GuardFaultError,
  payload,
} from "../../src/index.js";
import { createRunner, type FsmLogger } from "../../src/runner/index.js";

interface Row {
  readonly key: string;
  readonly state: string;
  readonly version: number;
}

const createMemoryStore = (rows: readonly Row[]) => {
  const table = new Map(rows.map((r) => [r.key, r]));
  return {
    table,
    adapter: {
      async load(key: string) {
        const row = table.get(key);
        return row ? { state: row.state as never, ctx: {}, token: row.version, row } : null;
      },
      async compareAndSet(input: {
        key: string;
        from: string;
        to: string;
        token: number | undefined;
      }) {
        const row = table.get(input.key);
        if (!row) return { applied: false as const, current: null };
        if (row.state !== input.from || row.version !== input.token)
          return { applied: false as const };
        const next = { ...row, state: input.to, version: row.version + 1 };
        table.set(input.key, next);
        return { applied: true as const, row: next };
      },
    },
  };
};

const createLogSink = () => {
  const records: Array<{
    level: string;
    message: string;
    meta: Record<string, unknown> | undefined;
  }> = [];
  const logger: FsmLogger = {
    info: (message, meta) => records.push({ level: "info", message, meta }),
    warn: (message, meta) => records.push({ level: "warn", message, meta }),
    error: (message, meta) => records.push({ level: "error", message, meta }),
  };
  return { records, logger };
};

describe("FSM-10 R4: the runner reports the rule it committed", () => {
  it("FSM-10 AC10: dispatch is ok with the rule, and the commit log carries it", async () => {
    const machine = defineMachine({
      name: "probe",
      events: { GO: payload<Record<string, unknown>>() },
      initial: "A",
      transitions: { A: { GO: [{ to: "B", id: "approve" }] }, B: {} },
    });
    const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }]);
    const { records, logger } = createLogSink();
    const runner = createRunner(machine, { adapter: store.adapter, logger });

    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });

    expect(result).toMatchObject({ ok: true, from: "A", to: "B", rule: "A:GO:approve" });
    const committed = records.filter((r) => r.message.includes("Transition committed"));
    expect(committed).toHaveLength(1);
    expect(committed[0]?.meta).toMatchObject({ rule: "A:GO:approve" });
    expect(store.table.get("kernos:row-1")).toEqual({
      key: "kernos:row-1",
      state: "B",
      version: 1,
    });
  });
});

const guardedMachine = (guard: () => boolean) =>
  defineMachine({
    name: "probe",
    context: context<Record<string, string>>(),
    events: { GO: payload<Record<string, unknown>>() },
    initial: "A",
    transitions: { A: { GO: [{ to: "B", guard, effects: ["SAVE"] }] }, B: {} },
    correlate: () => ({ organizationId: "kernos", runId: "r1", rule: "x" }),
  });

const countingRunner = (guard: () => boolean, logger?: FsmLogger) => {
  const store = createMemoryStore([{ key: "kernos:row-1", state: "A", version: 0 }]);
  let casCalls = 0;
  let saveCalls = 0;
  const runner = createRunner(guardedMachine(guard), {
    adapter: {
      load: store.adapter.load,
      compareAndSet: (input: Parameters<typeof store.adapter.compareAndSet>[0]) => {
        casCalls += 1;
        return store.adapter.compareAndSet(input);
      },
    },
    effects: {
      SAVE: () => {
        saveCalls += 1;
      },
    },
    ...(logger ? { logger } : {}),
  });
  return { runner, casCalls: () => casCalls, saveCalls: () => saveCalls };
};

describe("FSM-10 R1: the runner tells a guard fault from a guard refusal", () => {
  it("FSM-10 AC2.1: a throwing guard gives GUARD_FAULT, no write, and GuardFaultError from dispatchOrThrow", async () => {
    const boom = new Error("boom");
    const { runner, casCalls, saveCalls } = countingRunner(() => {
      throw boom;
    });
    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(result).toEqual({
      ok: false,
      reason: "GUARD_FAULT",
      from: "A",
      event: "GO",
      attempts: 1,
      rule: "A:GO:0",
      branch: 0,
      cause: boom,
    });
    expect(casCalls()).toBe(0);
    expect(saveCalls()).toBe(0);
    const err = await runner.dispatchOrThrow("kernos:row-1", "GO", { payload: {} }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GuardFaultError);
    expect(((err as GuardFaultError).cause as Error).message).toBe("boom");
  });

  it("FSM-10 AC2.2: a guard that returns false gives GUARD_BLOCKED with refused, and GuardBlockedError", async () => {
    const { runner, casCalls, saveCalls } = countingRunner(() => false);
    const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
    expect(result).toEqual({
      ok: false,
      reason: "GUARD_BLOCKED",
      from: "A",
      event: "GO",
      attempts: 1,
      refused: ["A:GO:0"],
    });
    expect(casCalls()).toBe(0);
    expect(saveCalls()).toBe(0);
    await expect(
      runner.dispatchOrThrow("kernos:row-1", "GO", { payload: {} }),
    ).rejects.toBeInstanceOf(GuardBlockedError);
  });
});

describe("FSM-10 R6: a guard fault leaves one clean error record", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const hostileMessage = new Error("hidden");
  Object.defineProperty(hostileMessage, "message", {
    get() {
      throw new Error("getter");
    },
  });

  for (const [label, thrown, text] of [
    ['Error("boom")', new Error("boom"), "boom"],
    ['the string "x"', "x", "x"],
    ["an object with a cycle", cyclic, "[object Object]"],
    ["an Error whose message getter throws", hostileMessage, null],
  ] as const) {
    it(`FSM-10 AC18: a guard that throws ${label} logs one error record with its rule`, async () => {
      const { records, logger } = createLogSink();
      const { runner } = countingRunner(() => {
        throw thrown;
      }, logger);
      const result = await runner.dispatch("kernos:row-1", "GO", { payload: {} });
      expect(result).toMatchObject({ ok: false, reason: "GUARD_FAULT" });
      const errors = records.filter((r) => r.level === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toContain("Transition guard fault");
      const meta = errors[0]?.meta ?? {};
      expect(meta).toMatchObject({
        from: "A",
        event: "GO",
        rule: "A:GO:0",
        branch: 0,
        runId: "r1",
      });
      expect(typeof meta.error).toBe("string");
      if (text !== null) expect(meta.error).toBe(text);
      expect("organizationId" in meta).toBe(false);
      expect(records.filter((r) => r.message.includes("Transition committed"))).toHaveLength(0);
    });
  }
});
