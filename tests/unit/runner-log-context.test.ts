import { describe, expect, it } from "vitest";
import { InvalidRunnerConfigError } from "../../src/runner/index.js";
import {
  type LogLine,
  makeOrder,
  orderRunner,
  orderStore,
  pending,
  recordingLogger,
} from "../support/order-runner.js";

const KEY = "kernos:order-1";

const committed = (lines: readonly LogLine[]) => {
  const line = lines.find((l) => l.message.includes("Transition committed"));
  if (!line) throw new Error("no Transition committed line");
  return line.meta;
};

/** Expires `kernos:order-1` with `logContext`, and returns the committed line and the result. */
const expireWith = async (
  logContext: unknown,
  machine = makeOrder(),
): Promise<{ meta: Record<string, unknown>; ok: boolean }> => {
  const store = orderStore({ [KEY]: pending("kernos", "order-1") });
  const { lines, logger } = recordingLogger();
  const runner = orderRunner(store, { logger, machine });
  const res = await runner.dispatch(KEY, "EXPIRE", { logContext } as never);
  return { meta: committed(lines), ok: res.ok };
};

const refusedBeforeLoad = async (logContext: unknown) => {
  const store = orderStore({ [KEY]: pending("kernos", "order-1") });
  const { logger } = recordingLogger();
  const runner = orderRunner(store, { logger });
  await expect(runner.dispatch(KEY, "EXPIRE", { logContext } as never)).rejects.toBeInstanceOf(
    InvalidRunnerConfigError,
  );
  expect(store.loads(KEY)).toBe(0);
};

describe("FSM-39 R1: logContext keeps the limits of correlate", () => {
  it("FSM-39 AC2.1: an object of 40 string keys gives the first 32", async () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 40; i++) big[`k${i}`] = `v${i}`;
    const { meta } = await expireWith(big);
    for (let i = 0; i < 32; i++) expect(meta[`k${i}`]).toBe(`v${i}`);
    for (let i = 32; i < 40; i++) expect(Object.hasOwn(meta, `k${i}`)).toBe(false);
  });

  it("FSM-39 AC2.2: a finite number, a boolean and null are kept, and both infinities are dropped", async () => {
    const { meta } = await expireWith({
      count: 0,
      ratio: -1.5,
      enabled: false,
      parent: null,
      up: Number.POSITIVE_INFINITY,
      down: Number.NEGATIVE_INFINITY,
    });
    expect(meta).toMatchObject({ count: 0, ratio: -1.5, enabled: false, parent: null });
    expect(Object.hasOwn(meta, "up")).toBe(false);
    expect(Object.hasOwn(meta, "down")).toBe(false);
  });

  it("FSM-39 AC2.2: a nested object, a function, NaN and a bigint are dropped", async () => {
    const { meta } = await expireWith({ nested: { a: 1 }, fn: () => 1, n: Number.NaN, big: 1n });
    for (const k of ["nested", "fn", "n", "big"]) expect(Object.hasOwn(meta, k)).toBe(false);
  });

  it("FSM-39 AC2.3: a throwing getter is isolated and the dispatch commits", async () => {
    const value = {
      ok: "a",
      get bad(): string {
        throw new Error("getter");
      },
    };
    const { meta, ok } = await expireWith(value);
    expect(ok).toBe(true);
    expect(meta.ok).toBe("a");
    expect(Object.hasOwn(meta, "bad")).toBe(false);
  });

  it("FSM-39 AC2.3: the runner never calls a getter, and a getter that returns a primitive adds no field", async () => {
    let calls = 0;
    const value = {
      ok: "a",
      get bad(): string {
        calls += 1;
        throw new Error("getter");
      },
      get good(): string {
        calls += 1;
        return "b";
      },
    };
    const { meta, ok } = await expireWith(value);
    expect(ok).toBe(true);
    expect(calls).toBe(0);
    expect(meta.ok).toBe("a");
    expect(Object.hasOwn(meta, "good")).toBe(false);
  });

  it("FSM-39 AC2.15: a proxy whose descriptor trap throws for one key gives no field at all", async () => {
    // The read of a succeeds and the read of b throws, in whatever order the runner reads them.
    const value = new Proxy(
      { a: "1", b: "2" },
      {
        getOwnPropertyDescriptor(t, k) {
          if (k === "b") throw new Error("trap");
          return Reflect.getOwnPropertyDescriptor(t, k);
        },
      },
    );
    const { meta, ok } = await expireWith(value);
    expect(ok).toBe(true);
    expect(Object.hasOwn(meta, "a")).toBe(false);
    expect(Object.hasOwn(meta, "b")).toBe(false);
  });

  it("FSM-39 AC2.15: a proxy whose prototype trap throws gives no field, and the dispatch commits", async () => {
    const value = new Proxy(
      { a: "1" },
      {
        getPrototypeOf() {
          throw new Error("trap");
        },
      },
    );
    const { meta, ok } = await expireWith(value);
    expect(ok).toBe(true);
    expect(Object.hasOwn(meta, "a")).toBe(false);
  });

  it("FSM-39 AC2.14: a proxy whose prototype is a custom object is refused before the row is read", async () => {
    let innerCalls = 0;
    const inner = new Proxy(
      {},
      {
        getPrototypeOf() {
          innerCalls += 1;
          throw new Error("trap");
        },
      },
    );
    await refusedBeforeLoad(new Proxy({ a: "1" }, { getPrototypeOf: () => inner }));
    expect(innerCalls).toBe(0);
  });

  it("FSM-39 AC2.15: a trap that throws InvalidRunnerConfigError itself still gives no field, and the dispatch commits", async () => {
    const value = new Proxy(
      { a: "1" },
      {
        getPrototypeOf() {
          throw new InvalidRunnerConfigError("from the trap");
        },
      },
    );
    const { meta, ok } = await expireWith(value);
    expect(ok).toBe(true);
    expect(Object.hasOwn(meta, "a")).toBe(false);
  });

  it("FSM-39 AC2.3: a non-enumerable data property is not read", async () => {
    const value = Object.defineProperty({ ok: "a" }, "hidden", {
      value: "private",
      enumerable: false,
    });
    const { meta } = await expireWith(value);
    expect(meta.ok).toBe("a");
    expect(Object.hasOwn(meta, "hidden")).toBe(false);
  });

  it("FSM-39 AC2.4: __proto__, an Object.prototype name and a non-ASCII key are dropped", async () => {
    const value = JSON.parse('{"__proto__": "x", "toString": "y", "ten\\u0430nt": "cyrillic a"}');
    const { meta } = await expireWith(value);
    expect(Object.values(meta)).not.toContain("x");
    expect(Object.values(meta)).not.toContain("y");
    expect(Object.values(meta)).not.toContain("cyrillic a");
  });

  it("FSM-39 AC2.5: null is refused before the row is read", async () => {
    await refusedBeforeLoad(null);
  });

  it("FSM-39 AC2.6: an array is refused before the row is read", async () => {
    await refusedBeforeLoad(["a"]);
  });

  it("FSM-39 AC2.7: a string is refused before the row is read", async () => {
    await refusedBeforeLoad("tenant");
  });

  it("FSM-39 AC2.8: a change of the caller's object after dispatch starts changes no line", async () => {
    const store = orderStore({ [KEY]: pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    const runner = orderRunner(store, { logger });
    const host: Record<string, string> = { requestId: "r-1" };
    const done = runner.dispatch(KEY, "EXPIRE", { logContext: host });
    host.requestId = "r-2";
    host.added = "late";
    await done;
    expect(committed(lines).requestId).toBe("r-1");
    expect(Object.hasOwn(committed(lines), "added")).toBe(false);
  });

  it("FSM-39 AC2.9: a value has no control character", async () => {
    const { meta } = await expireWith({ requestId: "line\nbreak" });
    expect(meta.requestId).toBe("line break");
  });

  it("FSM-39 AC2.10: a key that names a runner field once cleaned is dropped", async () => {
    const { meta } = await expireWith({ "from\n": "x", " rule": "y" });
    expect(meta.from).toBe("PENDING");
    expect(meta.rule).toBe("PENDING:EXPIRE:0");
    expect(Object.values(meta)).not.toContain("x");
    expect(Object.values(meta)).not.toContain("y");
  });

  it("FSM-39 AC2.11: an empty or whitespace-only key is dropped", async () => {
    const { meta } = await expireWith({ "": "x", "  ": "y" });
    expect(Object.values(meta)).not.toContain("x");
    expect(Object.values(meta)).not.toContain("y");
  });

  it("FSM-39 AC2.12: a host field keeps its cleaned name over a correlate field that cleans to it", async () => {
    const { meta } = await expireWith(
      { "request id": "host" },
      makeOrder(() => ({ "request\nid": "ctx" })),
    );
    expect(meta["request id"]).toBe("host");
    expect(meta["request id#2"]).toBe("ctx");
  });

  it("FSM-39 AC2.13: a suffixed host name is never taken by a correlate field", async () => {
    const { meta } = await expireWith(
      { "a b#2": "host" },
      makeOrder(() => ({ "a\nb": "c1", "a b": "c2" })),
    );
    expect(meta["a b#2"]).toBe("host");
    expect(Object.values(meta)).toContain("c1");
    expect(Object.values(meta)).toContain("c2");
  });

  it("FSM-39 AC2.14: a custom prototype with a null parent and an own __proto__ getter is refused", async () => {
    const proto = Object.defineProperty(Object.create(null), "__proto__", { get() {} });
    await refusedBeforeLoad(Object.assign(Object.create(proto), { id: "1" }));
  });

  it("FSM-39 AC2.14: an object of another realm, and a class named Object over a null parent, are refused", async () => {
    const { runInNewContext } = await import("node:vm");
    await refusedBeforeLoad(runInNewContext('({ requestId: "r-1" })'));
    // biome-ignore lint/suspicious/noShadowRestrictedNames: a class named Object is the case under test
    const Custom = class Object extends null {
      get __proto__() {
        return null;
      }
    };
    await refusedBeforeLoad(
      globalThis.Object.assign(globalThis.Object.create(Custom.prototype), { requestId: "r" }),
    );
  });

  it("FSM-39 AC2.3: a descriptor that turns non-enumerable when its value is read gives no field", async () => {
    let reads = 0;
    const value = new Proxy(
      { a: "public" },
      {
        getOwnPropertyDescriptor(t, k) {
          reads += 1;
          if (reads === 1) return Reflect.getOwnPropertyDescriptor(t, k);
          return { value: "hidden", configurable: true, enumerable: false, writable: true };
        },
      },
    );
    const { meta, ok } = await expireWith(value);
    expect(ok).toBe(true);
    expect(Object.values(meta)).not.toContain("hidden");
  });

  it("FSM-39 AC2.14: a Map is refused before the row is read", async () => {
    await refusedBeforeLoad(new Map([["a", 1]]));
  });

  it("FSM-39 AC2.15: a proxy whose ownKeys trap throws gives no field, and the dispatch commits", async () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("trap");
        },
      },
    );
    const { meta, ok } = await expireWith(hostile);
    expect(ok).toBe(true);
    expect(Object.keys(meta).sort()).toEqual(
      [
        "attempts",
        "effects",
        "event",
        "from",
        "machineName",
        "orderId",
        "rule",
        "tenantId",
        "to",
      ].sort(),
    );
  });

  it("FSM-39 R1: with no logger the runner reads no more than the type of logContext", async () => {
    let read = 0;
    const spy = new Proxy(
      { organizationId: "kernos" },
      {
        ownKeys(target) {
          read += 1;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, k) {
          read += 1;
          return Reflect.getOwnPropertyDescriptor(target, k);
        },
        get(target, k, receiver) {
          read += 1;
          return Reflect.get(target, k, receiver);
        },
      },
    );
    const store = orderStore({ [KEY]: pending("kernos", "order-1") });
    const runner = orderRunner(store);
    const res = await runner.dispatch(KEY, "EXPIRE", { logContext: spy });
    expect(res.ok).toBe(true);
    expect(read).toBe(0);
    await expect(
      orderRunner(orderStore({})).dispatch(KEY, "EXPIRE", { logContext: null as never }),
    ).rejects.toBeInstanceOf(InvalidRunnerConfigError);
  });

  it("FSM-39 AC2.8: the runner reads the logContext option one time", async () => {
    const store = orderStore({ [KEY]: pending("kernos", "order-1") });
    const { lines, logger } = recordingLogger();
    let calls = 0;
    const opts = {
      get logContext() {
        calls += 1;
        if (calls > 1) throw new Error("read twice");
        return { requestId: "r-1" };
      },
    };
    const res = await orderRunner(store, { logger }).dispatch(KEY, "EXPIRE", opts);
    expect(res.ok).toBe(true);
    expect(calls).toBe(1);
    expect(committed(lines).requestId).toBe("r-1");
  });

  it("FSM-39 AC2.14: a null-prototype record is read", async () => {
    const { meta, ok } = await expireWith(Object.assign(Object.create(null), { requestId: "r-1" }));
    expect(ok).toBe(true);
    expect(meta.requestId).toBe("r-1");
  });

  it("FSM-39 R1: protected keys are kept from logContext", async () => {
    const { meta } = await expireWith({
      organizationId: "kernos",
      userId: "u-1",
      requestId: "r-1",
      level: "x",
      message: "m",
    });
    expect(meta).toMatchObject({
      organizationId: "kernos",
      userId: "u-1",
      requestId: "r-1",
      level: "x",
      message: "m",
    });
  });
});
