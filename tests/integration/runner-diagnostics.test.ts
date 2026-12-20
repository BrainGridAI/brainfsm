import { describe, expect, it } from "vitest";
import { defineMachine, payload } from "../../src/index.js";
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
