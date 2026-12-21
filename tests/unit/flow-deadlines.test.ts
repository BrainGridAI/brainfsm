import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paymentMachine } from "../../docs/examples/payment-retry.js";
import { deadlines } from "../../src/flow/index.js";
import { InvalidMachineDefinitionError } from "../../src/index.js";

/** Makes every clock throw, so a test proves no clock is read. */
const stopClocks = () => {
  const boom = () => {
    throw new Error("a clock was read");
  };
  vi.spyOn(Date, "now").mockImplementation(boom);
  vi.spyOn(performance, "now").mockImplementation(boom);
  vi.stubGlobal(
    "Date",
    new Proxy(Date, {
      construct: () => boom(),
    }),
  );
};

describe("FSM-27 R6: a deadline is due only from an observed time", () => {
  beforeEach(stopClocks);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const rows: Array<[string, number, number, string | undefined | typeof RangeError]> = [
    ["PENDING", 0, 1_799_999, undefined],
    ["PENDING", 0, 1_800_000, "TIMEOUT"],
    ["PENDING", 1000, 999, undefined],
    ["AUTHORIZED", 0, 9_000_000_000_000, undefined],
    ["PENDING", Number.NaN, 1_800_000, RangeError],
    ["PENDING", 0, Number.POSITIVE_INFINITY, RangeError],
  ];
  rows.forEach(([state, enteredAt, now, result], i) => {
    it(`FSM-27 AC11.${i + 1}: due("${state}", ${enteredAt}, ${now}) is ${result === RangeError ? "RangeError" : String(result)}`, () => {
      const table = deadlines(paymentMachine, { PENDING: { after: 1_800_000, send: "TIMEOUT" } });
      const call = () => table.due(state as "PENDING", enteredAt, now);
      if (result === RangeError) expect(call).toThrowError(RangeError);
      else expect(call()).toBe(result);
    });
  });

  it("FSM-27 AC11: due throws RangeError for a time that is not a number, even with no deadline", () => {
    const table = deadlines(paymentMachine, { PENDING: { after: 1, send: "TIMEOUT" } });
    expect(() => table.due("AUTHORIZED", "0" as unknown as number, 1)).toThrowError(RangeError);
  });
});

describe("FSM-27 R6: a deadline is checked against the machine", () => {
  it("FSM-27 AC12.1: { PENDING: { after: 1800000, send: TIMEOUT } } gives a frozen table", () => {
    const input = { PENDING: { after: 1_800_000, send: "TIMEOUT" as const } };
    const table = deadlines(paymentMachine, input);
    expect(Object.isFrozen(table)).toBe(true);
    const entry = table.of("PENDING");
    expect(entry).toEqual({ after: 1_800_000, send: "TIMEOUT" });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(entry).not.toBe(input.PENDING);
    (input.PENDING as { after: number }).after = 1;
    expect(table.of("PENDING")?.after).toBe(1_800_000);
    expect(table.of("AUTHORIZED")).toBeUndefined();
  });

  const getterEntry = {
    get after() {
      throw new Error("ran");
    },
    send: "TIMEOUT",
  };
  const inheritedSend = Object.assign(Object.create({ send: "TIMEOUT" }), { after: 1000 });
  const getterRecord = {
    get PENDING() {
      throw new Error("ran");
    },
  };
  const symbolRecord = { PENDING: { after: 1000, send: "TIMEOUT" }, [Symbol("x")]: 1 };
  const hiddenRecord = Object.defineProperty({}, "PENDING", {
    value: { after: 1000, send: "TIMEOUT" },
    enumerable: false,
  });

  const refused: Array<[string, unknown, unknown?]> = [
    [
      '{ ARCHIVED: { after: 1000, send: "TIMEOUT" } }',
      { ARCHIVED: { after: 1000, send: "TIMEOUT" } },
    ],
    [
      '{ CAPTURED: { after: 1000, send: "TIMEOUT" } }',
      { CAPTURED: { after: 1000, send: "TIMEOUT" } },
    ],
    ['{ PENDING: { after: 1000, send: "REFUND" } }', { PENDING: { after: 1000, send: "REFUND" } }],
    [
      '{ PENDING: { after: 1000, send: "CAPTURE" } }',
      { PENDING: { after: 1000, send: "CAPTURE" } },
    ],
    [
      '{ PENDING: { after: 1000, send: "AUTHORIZE" } }',
      { PENDING: { after: 1000, send: "AUTHORIZE" } },
    ],
    ['{ PENDING: { after: 0, send: "TIMEOUT" } }', { PENDING: { after: 0, send: "TIMEOUT" } }],
    ['{ PENDING: { after: 1.5, send: "TIMEOUT" } }', { PENDING: { after: 1.5, send: "TIMEOUT" } }],
    [
      '{ PENDING: { after: "30m", send: "TIMEOUT" } }',
      { PENDING: { after: "30m", send: "TIMEOUT" } },
    ],
    [
      '{ PENDING: { after: 1000, send: "TIMEOUT", at: 5 } }',
      { PENDING: { after: 1000, send: "TIMEOUT", at: 5 } },
    ],
    ["{ PENDING: an entry whose after is a getter }", { PENDING: getterEntry }],
    ["{ PENDING: null }", { PENDING: null }],
    ["{ PENDING: { after: 1000 } }", { PENDING: { after: 1000 } }],
    ["{ PENDING: an entry whose send is inherited }", { PENDING: inheritedSend }],
    ["a record whose PENDING is a getter", getterRecord],
    ["a record with a symbol key", symbolRecord],
    ["a record with a non-enumerable PENDING", hiddenRecord],
    [
      "an object that is not a defined machine, as machine",
      { PENDING: { after: 1, send: "TIMEOUT" } },
      {},
    ],
  ];
  refused.forEach(([label, record, machine], i) => {
    it(`FSM-27 AC12.${i + 2}: ${label} gives InvalidMachineDefinitionError`, () => {
      expect(() =>
        deadlines((machine ?? paymentMachine) as typeof paymentMachine, record as never),
      ).toThrowError(InvalidMachineDefinitionError);
    });
  });

  it("FSM-27 AC12: an after above Number.MAX_SAFE_INTEGER, a class entry and a throwing proxy are refused", () => {
    class Entry {
      after = 1000;
      send = "TIMEOUT";
    }
    const trap = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("trap");
        },
      },
    );
    for (const record of [
      { PENDING: { after: Number.MAX_SAFE_INTEGER + 2, send: "TIMEOUT" } },
      { PENDING: new Entry() },
      trap,
      { PENDING: trap },
    ]) {
      expect(() => deadlines(paymentMachine, record as never)).toThrowError(
        InvalidMachineDefinitionError,
      );
    }
    expect(
      deadlines(paymentMachine, {
        PENDING: { after: Number.MAX_SAFE_INTEGER, send: "TIMEOUT" },
      }).of("PENDING"),
    ).toEqual({ after: Number.MAX_SAFE_INTEGER, send: "TIMEOUT" });
  });

  it("FSM-27 AC12: a null-prototype record and entry are accepted, and an empty record has no deadline", () => {
    const entry = Object.assign(Object.create(null), { after: 5, send: "TIMEOUT" });
    const record = Object.assign(Object.create(null), { PENDING: entry });
    expect(deadlines(paymentMachine, record).due("PENDING", 0, 5)).toBe("TIMEOUT");
    expect(deadlines(paymentMachine, {}).due("PENDING", 0, 1e12)).toBeUndefined();
  });
});
