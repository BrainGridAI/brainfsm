import { describe, expect, it } from "vitest";
import {
  type LogLine,
  makeOrder,
  orderRunner,
  orderStore,
  pending,
  recordingLogger,
} from "../support/order-runner.js";

const committed = (lines: readonly LogLine[]) => {
  const line = lines.find((l) => l.message.includes("Transition committed"));
  if (!line) throw new Error("no Transition committed line");
  return line.meta;
};

describe("FSM-39 R1: a dispatch adds host fields to its log lines", () => {
  it("FSM-39 AC1.1: protected keys from logContext join the committed line beside correlate", async () => {
    const store = orderStore({ "kernos:order-1": pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    const res = await runner.dispatch("kernos:order-1", "EXPIRE", {
      logContext: { organizationId: "kernos", requestId: "r-1" },
    });
    expect(res.ok).toBe(true);
    expect(lines).toHaveLength(1);
    expect(committed(lines)).toMatchObject({
      organizationId: "kernos",
      requestId: "r-1",
      tenantId: "kernos",
      orderId: "order-1",
      from: "PENDING",
      to: "EXPIRED",
    });
  });

  it("FSM-39 AC1.2: a logContext field named like a runner field never replaces it", async () => {
    const store = orderStore({ "kernos:order-1": pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    await runner.dispatch("kernos:order-1", "EXPIRE", {
      logContext: {
        from: "X",
        event: "Y",
        to: "Z",
        machineName: "m",
        attempts: 9,
        rule: "r",
        effects: "e",
      },
    });
    const meta = committed(lines);
    expect(meta).toMatchObject({
      from: "PENDING",
      event: "EXPIRE",
      to: "EXPIRED",
      machineName: "order",
      attempts: 1,
      effects: ["NOTIFY_EXPIRED"],
    });
    expect(meta.rule).not.toBe("r");
    expect(Object.values(meta)).not.toContain("X");
    expect(Object.values(meta)).not.toContain("m");
  });

  it("FSM-39 AC1.3: error, effect and branch from logContext are dropped where the line has none", async () => {
    const store = orderStore({ "kernos:order-1": pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    await runner.dispatch("kernos:order-1", "EXPIRE", {
      logContext: { error: "x", effect: "y", branch: 7 },
    });
    const meta = committed(lines);
    expect(Object.keys(meta)).not.toContain("error");
    expect(Object.keys(meta)).not.toContain("effect");
    expect(Object.keys(meta)).not.toContain("branch");
    expect(Object.keys(meta).some((k) => k.startsWith("error#") || k.startsWith("branch#"))).toBe(
      false,
    );
  });

  it("FSM-39 AC1.4: a logContext field wins over the correlate field of the same name", async () => {
    const store = orderStore({ "kernos:order-1": pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    await runner.dispatch("kernos:order-1", "EXPIRE", { logContext: { tenantId: "override" } });
    const meta = committed(lines);
    expect(meta.tenantId).toBe("override");
    expect(Object.values(meta)).not.toContain("kernos");
  });

  it("FSM-39 AC1.5: the guard fault line carries the host fields, with error and rule from the runner", async () => {
    const store = orderStore({ "kernos:order-x": pending("kernos", "explode") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    const res = await runner.dispatch("kernos:order-x", "CONFIRM", {
      logContext: { organizationId: "kernos", error: "spoof", rule: "spoof" },
    });
    expect(res).toMatchObject({ ok: false, reason: "GUARD_FAULT" });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.message).toContain("guard fault");
    expect(lines[0]?.meta).toMatchObject({
      organizationId: "kernos",
      error: "guard exploded",
      rule: "PENDING:CONFIRM:0",
    });
  });

  it("FSM-39 AC1.6: the deferEffects registration failure line carries the host fields", async () => {
    const store = orderStore({ "kernos:order-1": pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    await expect(
      runner.dispatch("kernos:order-1", "EXPIRE", {
        logContext: { organizationId: "kernos" },
        deferEffects: () => {
          throw new Error("no transaction");
        },
      }),
    ).rejects.toThrow("no transaction");
    const line = lines.find((l) => l.message.includes("deferEffects registration failed"));
    expect(line?.meta).toMatchObject({ organizationId: "kernos", error: "no transaction" });
  });

  it("FSM-39 AC1.7: the effect failure line carries the host fields, with effect from the runner", async () => {
    const store = orderStore({ "kernos:order-1": pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, {
      logger,
      onExpired: () => {
        throw new Error("mail down");
      },
    });
    const res = await runner.dispatch("kernos:order-1", "EXPIRE", {
      logContext: { organizationId: "kernos", effect: "spoof" },
    });
    expect(res.ok).toBe(true);
    const line = lines.find((l) => l.message.includes("Effect failed"));
    expect(line?.meta).toMatchObject({
      organizationId: "kernos",
      effect: "NOTIFY_EXPIRED",
      error: "mail down",
    });
    expect(committed(lines).organizationId).toBe("kernos");
  });

  it("FSM-39 AC1: every other line of one dispatch carries the host fields", async () => {
    const host = { organizationId: "kernos" };
    const owned = () => false;
    const cases: Array<() => Promise<LogLine[]>> = [
      // NoTransition
      async () => {
        const store = orderStore({ "kernos:o": { ...pending("kernos", "o"), state: "EXPIRED" } });
        const { lines, logger } = recordingLogger();
        await orderRunner(store, { logger }).dispatch("kernos:o", "CANCEL", { logContext: host });
        return lines;
      },
      // Ownership lost
      async () => {
        const store = orderStore({ "kernos:o": pending("kernos", "o") });
        const { lines, logger } = recordingLogger();
        await orderRunner(store, { logger }).dispatch("kernos:o", "EXPIRE", {
          logContext: host,
          isOwned: owned,
        });
        return lines;
      },
      // Ownership check threw
      async () => {
        const store = orderStore({ "kernos:o": pending("kernos", "o") });
        const { lines, logger } = recordingLogger();
        await orderRunner(store, { logger })
          .dispatch("kernos:o", "EXPIRE", {
            logContext: host,
            isOwned: () => {
              throw new Error("lease read failed");
            },
          })
          .catch(() => undefined);
        return lines;
      },
      // Retryable contention, then conflict exhausted
      async () => {
        const store = orderStore(
          { "kernos:o": pending("kernos", "o") },
          {
            beforeWrite: (key) => {
              const row = store.table.get(key);
              if (row) store.table.set(key, { ...row, version: row.version + 1 });
            },
          },
        );
        const { lines, logger } = recordingLogger();
        await orderRunner(store, { logger, maxAttempts: 2 }).dispatch("kernos:o", "EXPIRE", {
          logContext: host,
        });
        return lines;
      },
      // Guard blocked
      async () => {
        const store = orderStore({ "kernos:blocked": pending("kernos", "blocked") });
        const { lines, logger } = recordingLogger();
        const res = await orderRunner(store, { logger }).dispatch("kernos:blocked", "CONFIRM", {
          logContext: host,
        });
        expect(res).toMatchObject({ ok: false, reason: "GUARD_BLOCKED" });
        expect(lines.some((l) => l.message.includes("Guard blocked"))).toBe(true);
        return lines;
      },
      // Update fault
      async () => {
        const store = orderStore({ "kernos:badupdate": pending("kernos", "badupdate") });
        const { lines, logger } = recordingLogger();
        const res = await orderRunner(store, { logger }).dispatch("kernos:badupdate", "CANCEL", {
          logContext: host,
        });
        expect(res).toMatchObject({ ok: false, reason: "UPDATE_FAULT" });
        expect(lines.some((l) => l.message.includes("update fault"))).toBe(true);
        return lines;
      },
      // dispatchOrThrow commits with the host fields
      async () => {
        const store = orderStore({ "kernos:o": pending("kernos", "o") });
        const { lines, logger } = recordingLogger();
        await orderRunner(store, { logger }).dispatchOrThrow("kernos:o", "EXPIRE", {
          logContext: host,
        });
        expect(lines.some((l) => l.message.includes("Transition committed"))).toBe(true);
        return lines;
      },
      // Adapter failed with no loaded row, and with one
      async () => {
        const store = orderStore(
          {},
          {
            beforeLoad: () => {
              throw new Error("db down");
            },
          },
        );
        const { lines, logger } = recordingLogger();
        await orderRunner(store, { logger })
          .dispatch("kernos:o", "EXPIRE", { logContext: host })
          .catch(() => undefined);
        return lines;
      },
      async () => {
        const store = orderStore(
          { "kernos:o": pending("kernos", "o") },
          {
            beforeWrite: () => {
              throw new Error("db down");
            },
          },
        );
        const { lines, logger } = recordingLogger();
        await orderRunner(store, { logger })
          .dispatch("kernos:o", "EXPIRE", { logContext: host })
          .catch(() => undefined);
        return lines;
      },
    ];
    for (const run of cases) {
      const lines = await run();
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.meta.organizationId, line.message).toBe("kernos");
      }
    }
  });
});

describe("FSM-39 R1: two concurrent dispatches keep their own fields", () => {
  it("FSM-39 AC3.1: interleaved dispatches of two tenants keep their own organizationId", async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((r) => {
      openGate = r;
    });
    let waiting = 0;
    const store = orderStore(
      {
        "kernos:order-1": pending("kernos", "order-1"),
        "rival:order-1": pending("rival", "order-1"),
      },
      {
        beforeWrite: async () => {
          waiting += 1;
          if (waiting === 2) openGate();
          await gate;
        },
      },
    );
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    const [a, b] = await Promise.all([
      runner.dispatch("kernos:order-1", "EXPIRE", { logContext: { organizationId: "kernos" } }),
      runner.dispatch("rival:order-1", "EXPIRE", { logContext: { organizationId: "rival" } }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.meta.organizationId).toBe(line.meta.tenantId);
  });

  it("FSM-39 AC3.2: a retry of one dispatch and a deferred commit of the other keep their own fields", async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((r) => {
      openGate = r;
    });
    const store = orderStore(
      {
        "kernos:order-1": pending("kernos", "order-1"),
        "rival:order-1": pending("rival", "order-1"),
      },
      {
        beforeWrite: async (key, n) => {
          if (key === "kernos:order-1" && n === 1) {
            // Another writer adds 1 to the version, so the first write loses and retries.
            const row = store.table.get(key);
            if (row) store.table.set(key, { ...row, version: row.version + 1 });
            openGate();
          }
          if (key === "rival:order-1") await gate;
        },
      },
    );
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger, maxAttempts: 2 });
    let post: (() => Promise<void>) | undefined;
    const [a, b] = await Promise.all([
      runner.dispatch("kernos:order-1", "EXPIRE", { logContext: { organizationId: "kernos" } }),
      runner.dispatch("rival:order-1", "EXPIRE", {
        logContext: { organizationId: "rival" },
        deferEffects: (run) => {
          post = run;
        },
      }),
    ]);
    await post?.();
    expect(a).toMatchObject({ ok: true, attempts: 2 });
    expect(b.ok).toBe(true);
    expect(lines.some((l) => l.message.includes("Retryable CAS contention"))).toBe(true);
    expect(lines.filter((l) => l.message.includes("Transition committed"))).toHaveLength(2);
    for (const line of lines) expect(line.meta.organizationId).toBe(line.meta.tenantId);
  });

  it("FSM-39 AC3: a machine with no correlate still gets the host fields", async () => {
    const store = orderStore({ "kernos:order-1": pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger, machine: makeOrder(() => ({})) });
    await runner.dispatch("kernos:order-1", "EXPIRE", { logContext: { organizationId: "kernos" } });
    expect(committed(lines)).toMatchObject({ organizationId: "kernos", machineName: "order" });
  });
});
