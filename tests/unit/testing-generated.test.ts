import * as fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  invariants,
  leakyStock,
  payloads,
  type Stock,
  stock,
} from "../../docs/examples/stock-generated.js";
import { type ReplayEntry, replay } from "../../src/flow/index.js";
import { context, defineMachine, payload } from "../../src/index.js";
import {
  exploreGenerated,
  exploreMachine,
  type FastCheckLike,
  type GeneratedReport,
  replayGenerated,
} from "../../src/testing/index.js";
import { build, eventName, type MachineData, machineDataArb } from "./generated-machines.js";

// The explorer's exploreMachine behind a spy that calls through, so a test can compare an error
// that exploreGenerated rethrows with the object the explorer threw.
vi.mock("../../src/testing/explore.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/testing/explore.js")>();
  return { ...mod, exploreMachine: vi.fn(mod.exploreMachine) };
});

const INVARIANT_NAME = "reserved never exceeds onHand";
const empty = { state: "OPEN" as const, ctx: { onHand: 0, reserved: 0 } };

interface StockParts {
  readonly reserveGuard?: (ctx: Stock, qty: number) => boolean;
  readonly cancelUpdate?: (ctx: Stock) => Stock;
  readonly noCancel?: boolean;
}

/** The stock of the worked example, with the parts a row of a scenario replaces. */
const stockWith = (parts: StockParts) =>
  defineMachine({
    name: "stock",
    context: context<Stock>(),
    events: {
      RESTOCK: payload<{ qty: number }>(),
      RESERVE: payload<{ qty: number }>(),
      CANCEL: null,
      CLOSE: null,
    },
    initial: "OPEN",
    terminal: ["CLOSED"],
    transitions: {
      OPEN: {
        RESTOCK: [
          {
            id: "restock",
            to: "OPEN",
            guard: ({ ctx, payload: p }) => ctx.onHand + p.qty <= 10,
            update: ({ ctx, payload: p }) => ({ ...ctx, onHand: ctx.onHand + p.qty }),
          },
        ],
        RESERVE: [
          {
            id: "reserve",
            to: "OPEN",
            guard: ({ ctx, payload: p }) =>
              parts.reserveGuard
                ? parts.reserveGuard(ctx, p.qty)
                : ctx.reserved + p.qty <= ctx.onHand,
            update: ({ ctx, payload: p }) => ({ ...ctx, reserved: ctx.reserved + p.qty }),
          },
        ],
        ...(parts.noCancel
          ? {}
          : {
              CANCEL: [
                {
                  id: "cancel",
                  to: "OPEN" as const,
                  update: ({ ctx }: { ctx: Stock }) =>
                    parts.cancelUpdate ? parts.cancelUpdate(ctx) : { ...ctx, reserved: 0 },
                },
              ],
            }),
        CLOSE: [{ id: "close", to: "CLOSED", guard: ({ ctx }) => ctx.reserved === 0 }],
      },
      CLOSED: {},
    },
  });

/** fast-check with a count of the cases the helper ran, to prove a rejection came first. */
const countingFc = () => {
  const seen = { cases: 0 };
  const wrapped: FastCheckLike = {
    ...fc,
    property: ((arb: fc.Arbitrary<unknown>, predicate: (v: unknown) => boolean) =>
      fc.property(arb, (v) => {
        seen.cases++;
        return predicate(v);
      })) as never,
  };
  return { fc: wrapped, seen };
};

const failed = <M extends Parameters<typeof replayGenerated>[0]>(r: GeneratedReport<M>) => {
  if (r.ok) throw new Error("expected a failure report");
  return r;
};

afterEach(() => {
  fc.resetConfigureGlobal();
});

describe("FSM-48 R1: generate and replay event histories", () => {
  const base = { fc, start: empty, payloads, invariants, seed: 42, numRuns: 200 };

  it("FSM-48 AC1.1: the stock passes 200 histories", async () => {
    expect(await replayGenerated(stock, base)).toEqual({ ok: true, runs: 200, seed: 42 });
  });

  it("FSM-48 AC1.2: the leaky stock breaks the invariant", async () => {
    const r = failed(await replayGenerated(leakyStock, base));
    expect(r.issue.kind).toBe("INVARIANT");
    expect(r.issue.kind === "INVARIANT" && r.issue.name).toBe(INVARIANT_NAME);
    expect(Object.isFrozen(r)).toBe(true);
  });

  it("FSM-48 AC1.3: a RESERVE guard that throws is a GUARD_FAULT", async () => {
    const m = stockWith({
      reserveGuard: () => {
        throw new Error("no stock service");
      },
    });
    const r = failed(await replayGenerated(m, base));
    expect(r.issue).toMatchObject({
      kind: "FAULT",
      reason: "GUARD_FAULT",
      rule: "OPEN:RESERVE:reserve",
    });
  });

  it("FSM-48 AC1.4: a CANCEL update that throws is an UPDATE_FAULT", async () => {
    const m = stockWith({
      cancelUpdate: () => {
        throw new Error("no ledger");
      },
    });
    const r = failed(await replayGenerated(m, base));
    expect(r.issue).toMatchObject({
      kind: "FAULT",
      reason: "UPDATE_FAULT",
      rule: "OPEN:CANCEL:cancel",
    });
  });

  it('FSM-48 AC1.5: an invariant that returns "yes" fails at the start with a TypeError', async () => {
    const r = failed(
      await replayGenerated(stock, { ...base, invariants: { yes: () => "yes" as never } }),
    );
    expect(r.issue.kind).toBe("INVARIANT");
    expect(r.issue.kind === "INVARIANT" && r.issue.cause).toBeInstanceOf(TypeError);
    expect(r.issue.trace.entries).toEqual([]);
  });

  it("FSM-48 AC1.6: an entry arbitrary of CANCEL only replays CANCEL only", async () => {
    const events: string[] = [];
    const entry = fc.constant({ event: "CANCEL" as const }).map((e) => {
      events.push(e.event);
      return e;
    });
    const r = await replayGenerated(stock, {
      fc,
      start: empty,
      entry,
      invariants,
      seed: 42,
      numRuns: 200,
    });
    expect(r.ok).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    expect(new Set(events)).toEqual(new Set(["CANCEL"]));
  });

  it("FSM-48 AC1.7: a machine with no events gives empty histories that still check the start", async () => {
    const still = defineMachine({
      name: "still",
      context: context<{ n: number }>(),
      events: {},
      initial: "DONE",
      terminal: ["DONE"],
      transitions: { DONE: {} },
    });
    let checks = 0;
    const r = await replayGenerated(still, {
      fc,
      start: { ctx: { n: 1 } },
      maxEvents: 5,
      invariants: { counted: () => ++checks > 0 },
      seed: 42,
      numRuns: 50,
    });
    expect(r).toEqual({ ok: true, runs: 50, seed: 42 });
    expect(checks).toBe(50);
  });

  it("FSM-48 AC1.8: events [] and a start that breaks the invariant fail with 0 entries", async () => {
    const r = failed(
      await replayGenerated(stock, {
        ...base,
        events: [],
        start: { state: "OPEN", ctx: { onHand: 0, reserved: 1 } },
      }),
    );
    expect(r.issue.kind).toBe("INVARIANT");
    expect(r.issue.trace.entries).toEqual([]);
    expect(r.shortest).toBe(true);
  });

  /** A malformed option: the call rejects before a case runs, with an error that names it. */
  const malformed =
    (change: Record<string, unknown>, kind: ErrorConstructor, name: RegExp) => async () => {
      const { fc: counted, seen } = countingFc();
      const call = replayGenerated(stock, { ...base, fc: counted, ...change } as never);
      await expect(call).rejects.toThrow(kind);
      await expect(call).rejects.toThrow(name);
      expect(seen.cases).toBe(0);
    };

  it(
    "FSM-48 AC1.9: a start state that is not declared rejects naming start.state",
    malformed({ start: { state: "LOST", ctx: empty.ctx } }, TypeError, /start\.state/),
  );
  it(
    'FSM-48 AC1.10: events ["RESERVE", "RESERVE"] rejects naming events',
    malformed({ events: ["RESERVE", "RESERVE"] }, TypeError, /events/),
  );
  it(
    "FSM-48 AC1.11: payloads missing RESTOCK rejects naming payloads.RESTOCK",
    malformed({ payloads: { RESERVE: payloads.RESERVE } }, TypeError, /payloads\.RESTOCK/),
  );
  it("FSM-48 AC1.12: maxEvents -1 or 101 rejects naming maxEvents", async () => {
    await malformed({ maxEvents: -1 }, RangeError, /maxEvents/)();
    await malformed({ maxEvents: 101 }, RangeError, /maxEvents/)();
  });
  it(
    "FSM-48 AC1.13: numRuns 0 rejects naming numRuns",
    malformed({ numRuns: 0 }, RangeError, /numRuns/),
  );
  it(
    "FSM-48 AC1.14: payloads.RESTOCK as a plain array of payloads rejects naming payloads.RESTOCK",
    malformed({ payloads: { ...payloads, RESTOCK: [{ qty: 1 }] } }, TypeError, /payloads\.RESTOCK/),
  );
  it("FSM-48 R1: each other malformed option rejects before a case runs, naming the option", async () => {
    await malformed({ maxEvent: 3 }, TypeError, /maxEvent/)();
    await malformed({ seed: 1.5 }, RangeError, /seed/)();
    await malformed({ events: ["SHIP"] }, TypeError, /events/)();
    await malformed(
      { payloads: { ...payloads, CANCEL: payloads.RESERVE } },
      TypeError,
      /payloads\.CANCEL/,
    )();
    await malformed(
      { entry: fc.constant({ event: "CANCEL" }), events: ["CANCEL"] },
      TypeError,
      /entry/,
    )();
  });

  it("FSM-48 AC1.15: a generated start with an undeclared state rejects naming start.state", async () => {
    const start = fc.constant({ state: "LOST" as never, ctx: empty.ctx });
    await expect(replayGenerated(stock, { ...base, start })).rejects.toThrow(
      expect.objectContaining({
        name: "TypeError",
        message: expect.stringMatching(/start\.state/),
      }),
    );
  });

  it("FSM-48 AC1.16: a start of { ctx } only starts at OPEN", async () => {
    const states: string[] = [];
    const r = await replayGenerated(stock, {
      ...base,
      start: { ctx: empty.ctx },
      maxEvents: 0,
      invariants: { recorded: ({ state }) => states.push(state) > 0 },
    });
    expect(r.ok).toBe(true);
    expect(new Set(states)).toEqual(new Set(["OPEN"]));
  });

  it("FSM-48 AC1.17: a global examples setting adds no history and no start", async () => {
    fc.configureGlobal({
      examples: [[[{ state: "CLOSED", ctx: { onHand: 9, reserved: 9 } }, [{ event: "CANCEL" }]]]],
    } as never);
    const points: string[] = [];
    const fixed = { state: "OPEN" as const, ctx: { onHand: 3, reserved: 0 } };
    const r = await replayGenerated(stock, {
      ...base,
      events: [],
      start: fixed,
      numRuns: 20,
      invariants: { recorded: (p) => points.push(JSON.stringify(p)) > 0 },
    });
    expect(r).toEqual({ ok: true, runs: 20, seed: 42 });
    expect(points).toEqual(Array(20).fill(JSON.stringify(fixed)));
  });

  it("FSM-48 R1: a history refused part way ends at the refused entry and passes", async () => {
    // RESERVE before any RESTOCK is refused, so the RESERVE after it never runs.
    const entry = fc.constant({ event: "RESERVE" as const, payload: { qty: 1 } });
    const r = await replayGenerated(leakyStock, {
      fc,
      start: empty,
      entry,
      invariants,
      seed: 42,
      numRuns: 50,
    });
    expect(r.ok).toBe(true);
  });
});

/** Every sequence of 0 to `length` entries over `inputs`. */
const allUpTo = <T>(inputs: readonly T[], length: number): T[][] => {
  const out: T[][] = [[]];
  let layer: T[][] = [[]];
  for (let d = 1; d <= length; d++) {
    layer = layer.flatMap((s) => inputs.map((i) => [...s, i]));
    out.push(...layer);
  }
  return out;
};

describe("FSM-48 R2: report the shortest event sequence that replays", () => {
  it("FSM-48 AC2: the leaky stock fails on the three events that break it", async () => {
    const r = failed(
      await replayGenerated(leakyStock, {
        fc,
        start: empty,
        payloads,
        invariants,
        seed: 42,
        numRuns: 200,
      }),
    );
    expect(r.shortest).toBe(true);
    const entries = r.issue.trace.entries as ReplayEntry<typeof leakyStock>[];
    expect(entries.map((e) => e.event)).toEqual(["RESTOCK", "RESERVE", "RESERVE"]);
    const end = replay(leakyStock, r.issue.trace.start, entries);
    expect(end.ok).toBe(true);
    expect(end.ctx.reserved).toBeGreaterThan(end.ctx.onHand);
    // No sequence of 0 to 2 entries over the inputs breaks the invariant.
    const inputs = r.inputs as ReplayEntry<typeof leakyStock>[];
    for (const seq of allUpTo(inputs, 2)) {
      const res = replay(leakyStock, empty, seq);
      const points = [empty.ctx, ...pointsOf(leakyStock, empty, seq)];
      expect(
        points.every((c) => c.reserved <= c.onHand),
        JSON.stringify(seq),
      ).toBe(true);
      expect(res.ok || res.ctx.reserved <= res.ctx.onHand).toBe(true);
    }
    expect(r.message).toContain(INVARIANT_NAME);
    expect(r.message).toContain("seed 42");
    expect(r.message).toContain("RESERVE");
  });
});

/** The context after each applied entry of a sequence. */
const pointsOf = (
  m: typeof leakyStock,
  start: { state: "OPEN" | "CLOSED"; ctx: Stock },
  seq: readonly ReplayEntry<typeof leakyStock>[],
): Stock[] => {
  const out: Stock[] = [];
  let point = start;
  for (const e of seq) {
    const r = replay(m, point, [e]);
    if (!r.ok) break;
    out.push(r.ctx);
    point = { state: r.state, ctx: r.ctx };
  }
  return out;
};

type Loose = ReturnType<typeof build>;
type Point = { state: string; ctx: { n: number } };
type Entry = { event: string; payload?: { k: number } };

/** The reference check of one history: the identity of its first failure, or null. */
const firstFailure = (
  m: Loose,
  bad: string,
  start: Point,
  entries: readonly Entry[],
): { id: string; at: number } | null => {
  if (start.state === bad) return { id: "INVARIANT", at: 0 };
  let point = start;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as Entry;
    const res = m.transition(point.state, e.event, point.ctx, e.payload);
    if (!res.ok) {
      if (res.reason === "GUARD_FAULT" || res.reason === "UPDATE_FAULT") {
        return { id: `FAULT ${res.reason} ${res.rule}`, at: i + 1 };
      }
      return null;
    }
    point = { state: res.to, ctx: res.nextCtx ?? point.ctx };
    if (point.state === bad) return { id: "INVARIANT", at: i + 1 };
  }
  return null;
};

const identity = (issue: { kind: string; reason?: string; rule?: string }) =>
  issue.kind === "FAULT" ? `FAULT ${issue.reason} ${issue.rule}` : issue.kind;

/** The configurations each depth reaches with no failure, and whether `id` fails before `depth`. */
const failsShorter = (
  m: Loose,
  bad: string,
  start: Point,
  inputs: readonly Entry[],
  depth: number,
  id: string,
) => {
  let layer = [start];
  const seen = new Set([JSON.stringify(start)]);
  for (let d = 1; d < depth; d++) {
    const next: Point[] = [];
    for (const p of layer) {
      for (const e of inputs) {
        const f = firstFailure(m, bad, p, [e]);
        if (f !== null && f.at === 1) {
          if (f.id === id) return true;
          continue;
        }
        const res = m.transition(p.state, e.event, p.ctx, e.payload);
        if (!res.ok) continue;
        const q = { state: res.to, ctx: res.nextCtx ?? p.ctx };
        const key = JSON.stringify(q);
        if (seen.has(key)) continue;
        seen.add(key);
        next.push(q);
      }
    }
    layer = next;
  }
  return false;
};

const SAMPLES = [0, 1, 2, 3].map((k) => ({ k }));

describe("FSM-48 R2: each failure gives the shortest trace that replays to it", () => {
  const setup = (data: MachineData) => {
    const m = build(data);
    const bad = `S${data.states - 1}`;
    const payloadArbs: Record<string, fc.Arbitrary<{ k: number }>> = {};
    data.payloadEvents.forEach((p, i) => {
      if (p) payloadArbs[eventName(i)] = fc.constantFrom(...SAMPLES);
    });
    const inv = { [`never ${bad}`]: ({ state }: { state: string }) => state !== bad };
    return { m, bad, payloadArbs, inv };
  };

  interface Run {
    readonly m: Loose;
    readonly bad: string;
    readonly report: GeneratedReport<never>;
    /** The first case that failed, before any shrink. */
    readonly first: unknown;
    /** The explorer over the same samples found an INVARIANT or a FAULT. */
    readonly explorerDefect: boolean;
  }
  let runs: Run[] = [];

  beforeAll(async () => {
    const machines = await fc.sample(machineDataArb, { numRuns: 100, seed: 7 });
    runs = [];
    for (const data of machines) {
      const { m, bad, payloadArbs, inv } = setup(data);
      const start = { state: "S0", ctx: { n: 0 } };
      let first: unknown;
      const spy: FastCheckLike = {
        ...fc,
        property: ((arb: fc.Arbitrary<unknown>, pred: (v: unknown) => boolean) =>
          fc.property(arb, (v) => {
            const out = pred(v);
            if (!out && first === undefined) first = v;
            return out;
          })) as never,
      };
      const report = await replayGenerated(m as never, {
        fc: spy,
        start: start as never,
        payloads: payloadArbs as never,
        invariants: inv,
        seed: 42,
        numRuns: 40,
      });
      const explored = exploreMachine(m as never, {
        start: [start] as never,
        payloads: Object.fromEntries(Object.keys(payloadArbs).map((e) => [e, SAMPLES])) as never,
        invariants: inv,
      });
      const explorerDefect = explored.issues.some(
        (i) => i.kind === "INVARIANT" || i.kind === "FAULT",
      );
      runs.push({ m, bad, report: report as GeneratedReport<never>, first, explorerDefect });
    }
  }, 60_000);

  const failures = () => runs.flatMap((r) => (r.report.ok ? [] : [{ ...r, report: r.report }]));

  it("FSM-48 AC3.1: each failure replays to an issue of its identity, and a shortest one has no shorter trace", () => {
    const list = failures();
    expect(list.length).toBeGreaterThan(10);
    for (const { m, bad, report } of list) {
      const id = identity(report.issue as never);
      const entries = report.issue.trace.entries as unknown as Entry[];
      const replayed = replay(m as never, report.issue.trace.start as never, entries as never);
      if (report.issue.kind === "INVARIANT") {
        expect(replayed.ok).toBe(true);
        expect(replayed.state).toBe(bad);
      } else {
        expect(replayed).toMatchObject({ ok: false, at: entries.length - 1 });
      }
      expect(report.shortest).toBe(true);
      const inputs = report.inputs as unknown as Entry[];
      expect(
        failsShorter(m, bad, report.issue.trace.start as Point, inputs, entries.length, id),
      ).toBe(false);
    }
  });

  it("FSM-48 AC3.2: each machine where the explorer over the same samples finds no INVARIANT and no FAULT passes", () => {
    const clean = runs.filter((r) => !r.explorerDefect);
    expect(clean.length).toBeGreaterThan(10);
    for (const r of clean) expect(r.report.ok).toBe(true);
    // The other side: each failure is a defect that the explorer sees too.
    for (const r of failures()) expect(r.explorerDefect).toBe(true);
  });

  it("FSM-48 AC3.3: each failure keeps the identity of the first failing case", () => {
    for (const { m, bad, report, first } of failures()) {
      const [firstStart, firstHistory] = first as [Point, Entry[]];
      expect(firstFailure(m, bad, firstStart, firstHistory)?.id).toBe(
        identity(report.issue as never),
      );
    }
  });

  it("FSM-48 AC3.4: each trace reaches no other failure before its last entry", () => {
    for (const { m, bad, report } of failures()) {
      const entries = report.issue.trace.entries as unknown as Entry[];
      const f = firstFailure(m, bad, report.issue.trace.start as Point, entries);
      expect(f).toEqual({ id: identity(report.issue as never), at: entries.length });
    }
  });

  it("FSM-48 AC3.5: a CANCEL-only history whose CANCEL update throws gives a 1-entry FAULT trace", async () => {
    const m = stockWith({
      cancelUpdate: () => {
        throw new Error("no ledger");
      },
    });
    let sampled = 0;
    const never = fc.record({ qty: fc.constant(1) }).map((p) => {
      sampled++;
      return p;
    });
    const r = failed(
      await replayGenerated(m, {
        fc,
        start: empty,
        events: ["CANCEL"],
        payloads: { RESTOCK: never, RESERVE: never },
        seed: 42,
        numRuns: 50,
      }),
    );
    expect(r.issue).toMatchObject({ kind: "FAULT", reason: "UPDATE_FAULT" });
    expect(r.issue.trace.entries).toEqual([{ event: "CANCEL" }]);
    expect(r.shortest).toBe(true);
    expect(sampled).toBe(0);
  });

  /** A context of `depth` levels where each level holds the next twice: 2^depth steps to walk. */
  const shared = (depth: number): unknown => {
    let node: unknown = { leaf: true };
    for (let i = 0; i < depth; i++) node = { a: node, b: node };
    return node;
  };

  const huge = defineMachine({
    name: "huge",
    context: context<{ big: unknown }>(),
    events: { GROW: null, STOP: null, POKE: payload<{ ref: unknown }>() },
    initial: "A",
    terminal: ["C"],
    transitions: {
      A: {
        GROW: [{ to: "B", update: () => ({ big: shared(26) }) }],
        POKE: [{ to: "B" }],
      },
      B: { STOP: [{ to: "C" }] },
      C: {},
    },
  });
  const notC = { "never C": ({ state }: { state: string }) => state !== "C" };

  it("FSM-48 AC3.6: a context too large for the canonical form gives shortest false and no RangeError", async () => {
    const r = failed(
      await replayGenerated(huge, {
        fc,
        start: { ctx: { big: null } },
        events: ["GROW", "STOP"],
        payloads: { POKE: fc.constant({ ref: 1 }) },
        invariants: notC,
        seed: 42,
        numRuns: 100,
      }),
    );
    expect(r.shortest).toBe(false);
    expect(r.inputs).toBeUndefined();
    expect(r.issue.trace.entries.map((e) => e.event)).toEqual(["GROW", "STOP"]);
  }, 30_000);

  it("FSM-48 AC3.6: a payload with a cycle gives shortest false and no RangeError", async () => {
    const cyclic: { ref: unknown } = { ref: null };
    cyclic.ref = cyclic;
    const entry = fc.oneof(
      fc.constant({ event: "POKE" as const, payload: cyclic }),
      fc.constant({ event: "STOP" as const }),
    );
    const r = failed(
      await replayGenerated(huge, {
        fc,
        start: { ctx: { big: null } },
        entry,
        invariants: notC,
        seed: 42,
        numRuns: 100,
      }),
    );
    expect(r.shortest).toBe(false);
    const end = replay(huge, r.issue.trace.start, r.issue.trace.entries);
    expect(end).toMatchObject({ ok: true, state: "C" });
  });

  it("FSM-48 AC3.7: a search past 10,000 configurations gives shortest false and the cut shrunk trace", async () => {
    // Each history is its own context, so the search meets 5 + 25 + ... configurations per depth.
    const log = defineMachine({
      name: "log",
      context: context<{ log: readonly number[] }>(),
      events: { ADD: payload<{ k: number }>() },
      initial: "RUN",
      transitions: {
        RUN: {
          ADD: [{ to: "RUN", update: ({ ctx, payload: p }) => ({ log: [...ctx.log, p.k] }) }],
        },
      },
    });
    const full = ({ ctx }: { ctx: { log: readonly number[] } }) =>
      ctx.log.length >= 8 && new Set(ctx.log).size >= 5;
    const r = failed(
      await replayGenerated(log, {
        fc,
        start: { ctx: { log: [] } },
        payloads: { ADD: fc.record({ k: fc.integer({ min: 1, max: 5 }) }) },
        invariants: { "not a full log": (p) => !full(p) },
        seed: 42,
        numRuns: 500,
      }),
    );
    expect(r.shortest).toBe(false);
    expect(r.inputs).toBeUndefined();
    const end = replay(log, r.issue.trace.start, r.issue.trace.entries);
    expect(end.ok && full(end)).toBe(true);
    // Cut after its failing entry: one entry less keeps the invariant.
    const before = replay(log, r.issue.trace.start, r.issue.trace.entries.slice(0, -1));
    expect(full(before)).toBe(false);
  }, 30_000);
});

describe("FSM-48 R3: fast-check stays the developer's package", () => {
  it("FSM-48 AC4.5: a call with no fc, or an fc with no record, rejects and says to pass fast-check as fc", async () => {
    const { record: _record, ...noRecord } = fc;
    for (const bad of [undefined, noRecord]) {
      await expect(
        replayGenerated(stock, { fc: bad, start: empty, payloads } as never),
      ).rejects.toThrow(/pass fast-check as fc/);
      await expect(
        exploreGenerated(stock, { fc: bad, start: [empty], payloads } as never),
      ).rejects.toThrow(/pass fast-check as fc/);
      await expect(
        replayGenerated(stock, { fc: bad, start: empty, payloads } as never),
      ).rejects.toBeInstanceOf(TypeError);
    }
  });
});

describe("FSM-48 R4: generate and explore domains", () => {
  const base = { fc, start: [empty], payloads, invariants, seed: 42, numRuns: 30, samples: 3 };

  it("FSM-48 AC5.1: the stock passes 30 domains", async () => {
    expect(await exploreGenerated(stock, base)).toEqual({ ok: true, runs: 30, seed: 42 });
  });

  it("FSM-48 AC5.2: the leaky stock breaks the invariant in a domain of one sample per event", async () => {
    const r = failed(await exploreGenerated(leakyStock, base));
    expect(r.issue.kind).toBe("INVARIANT");
    expect(r.domain?.payloads.RESTOCK).toHaveLength(1);
    expect(r.domain?.payloads.RESERVE).toHaveLength(1);
    expect(r.shortest).toBeUndefined();
  });

  it("FSM-48 AC5.3: the stock with CANCEL removed deadlocks or cannot finish", async () => {
    const r = failed(await exploreGenerated(stockWith({ noCancel: true }), base));
    // A full stock with every item reserved can take no event: a DEADLOCK in OPEN.
    expect(r.issue).toMatchObject({ kind: "DEADLOCK", state: "OPEN" });
  });

  /** A malformed option: the call rejects before a case runs, with an error that names it. */
  const malformed =
    (change: Record<string, unknown>, kind: ErrorConstructor, name: RegExp) => async () => {
      const { fc: counted, seen } = countingFc();
      const call = exploreGenerated(stock, { ...base, fc: counted, ...change } as never);
      await expect(call).rejects.toThrow(kind);
      await expect(call).rejects.toThrow(name);
      expect(seen.cases).toBe(0);
    };

  it(
    "FSM-48 AC5.4: an option maxDepht rejects naming maxDepht, before any case runs",
    malformed({ maxDepht: 3 }, TypeError, /maxDepht/),
  );

  it("FSM-48 AC5.5: maxConfigurations 0 rejects with the RangeError of exploreMachine, before any case runs", async () => {
    let explorerError: unknown;
    try {
      exploreMachine(stock, {
        start: [empty],
        payloads: { RESTOCK: [{ qty: 1 }], RESERVE: [{ qty: 1 }] },
        maxConfigurations: 0,
      });
    } catch (err) {
      explorerError = err;
    }
    expect(explorerError).toBeInstanceOf(RangeError);
    await malformed(
      { maxConfigurations: 0 },
      RangeError,
      new RegExp((explorerError as Error).message),
    )();
  });

  it("FSM-48 AC5.6: samples 0, samples 1.5 or numRuns 0 rejects naming samples or numRuns, before any case runs", async () => {
    await malformed({ samples: 0 }, RangeError, /samples/)();
    await malformed({ samples: 1.5 }, RangeError, /samples/)();
    await malformed({ numRuns: 0 }, RangeError, /numRuns/)();
  });

  it("FSM-48 R4: a seed that is not a safe integer, or a start that is not a list, rejects", async () => {
    await malformed({ seed: "42" }, RangeError, /seed/)();
    await expect(
      exploreGenerated(stock, { ...base, start: { ctx: empty.ctx } } as never),
    ).rejects.toThrow(/exploreMachine: start must be an array/);
  });

  it("FSM-48 AC5.7: a start arbitrary of [] rejects with the explorer's own TypeError object", async () => {
    let explorerError: unknown;
    try {
      exploreMachine(stock, {
        start: [],
        payloads: { RESTOCK: [{ qty: 1 }], RESERVE: [{ qty: 1 }] },
      });
    } catch (err) {
      explorerError = err;
    }
    const spy = vi.mocked(exploreMachine);
    spy.mockClear();
    let thrown: unknown;
    try {
      await exploreGenerated(stock, { ...base, start: fc.constant([]) });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe((explorerError as Error).message);
    // The same object: the helper rethrows what exploreMachine threw, with no wrapper.
    const throws = spy.mock.results.filter((r) => r.type === "throw");
    expect(throws).toHaveLength(1);
    expect(thrown).toBe(throws[0]?.value);
  });

  it("FSM-48 AC5.8: an alternating RESERVE guard is UNSTABLE in rule RESERVE", async () => {
    let flip = false;
    const m = stockWith({
      reserveGuard: (ctx, qty) => {
        flip = !flip;
        return flip && ctx.reserved + qty <= ctx.onHand;
      },
    });
    const r = failed(await exploreGenerated(m, base));
    expect(r.issue).toMatchObject({ kind: "UNSTABLE", rule: "OPEN:RESERVE:reserve" });
  });
});

describe("FSM-48 R4: the trace of a generated domain replays to its issue", () => {
  const base = { fc, start: [empty], payloads, invariants, seed: 42, numRuns: 30, samples: 3 };

  it("FSM-48 AC6.1: the leaky stock trace replays to a point where reserved exceeds onHand", async () => {
    const r = failed(await exploreGenerated(leakyStock, base));
    const end = replay(leakyStock, r.issue.trace.start, r.issue.trace.entries);
    expect(end.ok).toBe(true);
    expect(end.ctx.reserved).toBeGreaterThan(end.ctx.onHand);
  });

  it("FSM-48 AC6.2: the stock with CANCEL removed replays to the state and ctx of its issue", async () => {
    const m = stockWith({ noCancel: true });
    const r = failed(await exploreGenerated(m, base));
    const end = replay(m, r.issue.trace.start, r.issue.trace.entries);
    expect(end.ok).toBe(true);
    if (r.issue.kind !== "DEADLOCK" && r.issue.kind !== "CANNOT_FINISH")
      throw new Error(r.issue.kind);
    expect(end.state).toBe(r.issue.state);
    expect(end.ctx).toEqual(r.issue.ctx);
  });
});

/** A case the helper ran, with the answer of its property, recorded before any shrink. */
const recordingFc = () => {
  const cases: Array<{ value: unknown; passed: boolean }> = [];
  let failed = false;
  const wrapped: FastCheckLike = {
    ...fc,
    property: ((arb: fc.Arbitrary<unknown>, predicate: (v: unknown) => boolean) =>
      fc.property(arb, (v) => {
        const passed = predicate(v);
        if (!failed) cases.push({ value: v, passed });
        if (!passed) failed = true;
        return passed;
      })) as never,
  };
  return { fc: wrapped, cases };
};

describe("FSM-48 R1: a refused history ends at the refused entry and passes", () => {
  /** A machine where BOOM always faults, so a BOOM that runs after a refusal fails the case. */
  const door = defineMachine({
    name: "door",
    context: context<{ n: number }>(),
    events: { PAY: payload<{ n: number }>(), PING: null, BLOCK: null, BOOM: null },
    initial: "OPEN",
    transitions: {
      OPEN: {
        PAY: [{ to: "OPEN" }],
        BLOCK: [{ to: "OPEN", guard: () => false }],
        BOOM: [
          {
            to: "OPEN",
            update: () => {
              throw new Error("boom");
            },
          },
        ],
      },
    },
  });
  const start = { ctx: { n: 0 } };
  const rows: Array<[string, unknown]> = [
    ["NO_TRANSITION", { event: "PING" }],
    ["GUARD_BLOCKED", { event: "BLOCK" }],
    ["UNKNOWN_EVENT", { event: "NOPE" }],
    ["MISSING_PAYLOAD", { event: "PAY" }],
    ["INVALID_ENTRY", { event: 5 }],
  ];
  for (const [reason, refused] of rows) {
    it(`FSM-48 R1: ${reason} ends the history, and the BOOM after it never runs`, async () => {
      expect(replay(door, { state: "OPEN", ctx: start.ctx }, [refused as never])).toMatchObject({
        ok: false,
        at: 0,
        failure: { reason },
      });
      const { fc: recorded, cases } = recordingFc();
      const entry = fc.oneof(fc.constant(refused), fc.constant({ event: "BOOM" as const }));
      const r = failed(
        await replayGenerated(door, {
          fc: recorded,
          start,
          entry: entry as never,
          seed: 42,
          numRuns: 100,
        }),
      );
      // Each case that starts with the refused entry passed, BOOM after it or not.
      const afterRefusal = cases.filter(
        (c) => ((c.value as [unknown, unknown[]])[1][0] as unknown) === refused,
      );
      expect(afterRefusal.length).toBeGreaterThan(0);
      expect(afterRefusal.every((c) => c.passed)).toBe(true);
      expect(
        afterRefusal.some((c) =>
          (c.value as [unknown, Array<{ event?: unknown }>])[1].some((e) => e.event === "BOOM"),
        ),
      ).toBe(true);
      // The failure is BOOM alone, as the first entry.
      expect(r.issue).toMatchObject({ kind: "FAULT", reason: "UPDATE_FAULT" });
      expect(r.issue.trace.entries).toEqual([{ event: "BOOM" }]);
    });
  }
});

describe("FSM-48 R1 and R4: more failures and more malformed options", () => {
  it("FSM-48 R1: an invariant that throws fails with the thrown error as its cause", async () => {
    const thrown = new Error("no stock count");
    const throwing = {
      counted: () => {
        throw thrown;
      },
    };
    const replayed = failed(
      await replayGenerated(stock, {
        fc,
        start: empty,
        payloads,
        invariants: throwing,
        seed: 42,
        numRuns: 10,
      }),
    );
    expect(replayed.issue).toMatchObject({ kind: "INVARIANT", name: "counted", cause: thrown });
    expect(replayed.issue.trace.entries).toEqual([]);
    const explored = failed(
      await exploreGenerated(stock, {
        fc,
        start: [empty],
        payloads,
        invariants: throwing,
        seed: 42,
        numRuns: 5,
      }),
    );
    expect(explored.issue).toMatchObject({ kind: "INVARIANT", name: "counted", cause: thrown });
  });

  it("FSM-48 R1: an entry, a start or an events list of the wrong shape rejects before a case runs", async () => {
    const base = { start: empty, payloads, seed: 42, numRuns: 10 };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [
        { start: empty, entry: [{ event: "CANCEL" }], payloads: undefined },
        /entry must be a fast-check arbitrary/,
      ],
      [{ start: [empty] }, /start must be a plain object/],
      [{ [Symbol("x")]: 1 }, /symbol key/],
      [
        Object.defineProperty({}, "maxEvents", { get: () => 3, enumerable: true }),
        /maxEvents must be a data property/,
      ],
    ];
    for (const [change, name] of cases) {
      const { fc: counted, seen } = countingFc();
      const options: Record<string, unknown> = { ...base, fc: counted };
      // Copy the descriptors, so a getter stays a getter and a symbol key stays a key.
      Object.defineProperties(options, Object.getOwnPropertyDescriptors(change));
      if ("entry" in change) delete options.payloads;
      await expect(replayGenerated(stock, options as never)).rejects.toThrow(TypeError);
      await expect(replayGenerated(stock, options as never)).rejects.toThrow(name);
      expect(seen.cases).toBe(0);
    }
  });

  it("FSM-48 R1: an events list with a getter item rejects naming events, and the getter never runs", async () => {
    let ran = false;
    const events: string[] = [];
    Object.defineProperty(events, "0", {
      get() {
        ran = true;
        throw new Error("events getter");
      },
      enumerable: true,
    });
    await expect(
      replayGenerated(stock, { fc, start: empty, payloads, events: events as never }),
    ).rejects.toThrow(/events\[0\] must be a data item/);
    expect(ran).toBe(false);
  });

  it("FSM-48 R4: a missing or wrong payload arbitrary rejects before a case runs", async () => {
    for (const [p, name] of [
      [{ RESERVE: payloads.RESERVE }, /payloads\.RESTOCK is missing/],
      [{ ...payloads, RESTOCK: [{ qty: 1 }] }, /payloads\.RESTOCK must be a fast-check arbitrary/],
    ] as const) {
      const { fc: counted, seen } = countingFc();
      await expect(
        exploreGenerated(stock, { fc: counted, start: [empty], payloads: p as never }),
      ).rejects.toThrow(name);
      expect(seen.cases).toBe(0);
    }
  });

  it("FSM-48 R4: a global examples setting adds no domain", async () => {
    fc.configureGlobal({ examples: [[{ start: [], payloads: {} }]] } as never);
    const { fc: recorded, cases } = recordingFc();
    const r = await exploreGenerated(stock, {
      fc: recorded,
      start: [empty],
      payloads,
      seed: 42,
      numRuns: 5,
    });
    expect(r).toEqual({ ok: true, runs: 5, seed: 42 });
    expect(cases).toHaveLength(5);
  });

  it("FSM-48 R4: samples 1 gives one payload per event in each domain", async () => {
    const { fc: recorded, cases } = recordingFc();
    const r = await exploreGenerated(stock, {
      fc: recorded,
      start: [empty],
      payloads,
      samples: 1,
      seed: 42,
      numRuns: 20,
    });
    expect(r.ok).toBe(true);
    expect(cases).toHaveLength(20);
    for (const c of cases) {
      const { payloads: lists } = c.value as { payloads: Record<string, unknown[]> };
      expect(lists.RESTOCK).toHaveLength(1);
      expect(lists.RESERVE).toHaveLength(1);
    }
  });

  it("FSM-48 R4: a guard that throws in a generated domain is a FAULT with its rule", async () => {
    const m = stockWith({
      reserveGuard: () => {
        throw new Error("no stock service");
      },
    });
    const r = failed(
      await exploreGenerated(m, { fc, start: [empty], payloads, seed: 42, numRuns: 10 }),
    );
    expect(r.issue).toMatchObject({
      kind: "FAULT",
      reason: "GUARD_FAULT",
      rule: "OPEN:RESERVE:reserve",
    });
    const end = replay(m, r.issue.trace.start, r.issue.trace.entries);
    expect(end).toMatchObject({ ok: false, failure: { reason: "GUARD_FAULT" } });
  });

  it("FSM-48 R4: a context that is not plain data in a generated domain is CONTEXT_NOT_PLAIN", async () => {
    const dated = defineMachine({
      name: "dated",
      context: context<{ at: unknown }>(),
      events: { STAMP: payload<{ n: number }>() },
      initial: "OPEN",
      terminal: ["DONE"],
      transitions: {
        OPEN: { STAMP: [{ to: "DONE", update: () => ({ at: new Date(0) }) }] },
        DONE: {},
      },
    });
    const r = failed(
      await exploreGenerated(dated, {
        fc,
        start: [{ ctx: { at: null } }],
        payloads: { STAMP: fc.record({ n: fc.integer({ min: 0, max: 3 }) }) },
        seed: 42,
        numRuns: 5,
      }),
    );
    expect(r.issue.kind).toBe("CONTEXT_NOT_PLAIN");
  });

  it("FSM-48 R4: a payload event named __proto__ gets its own sample list", async () => {
    const odd = defineMachine({
      name: "odd",
      context: context<{ n: number }>(),
      events: Object.defineProperty({}, "__proto__", {
        value: payload<{ k: number }>(),
        enumerable: true,
      }),
      initial: "OPEN",
      terminal: ["DONE"],
      transitions: {
        OPEN: Object.defineProperty({}, "__proto__", { value: [{ to: "DONE" }], enumerable: true }),
        DONE: {},
      },
    } as never);
    const p: Record<string, unknown> = {};
    Object.defineProperty(p, "__proto__", {
      value: fc.record({ k: fc.integer({ min: 0, max: 3 }) }),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const r = await exploreGenerated(odd as never, {
      fc,
      start: [{ ctx: { n: 0 } }] as never,
      payloads: p as never,
      seed: 42,
      numRuns: 3,
    });
    expect(r).toEqual({ ok: true, runs: 3, seed: 42 });
  });
});

describe("FSM-48 R1 to R4: the scope lines of each rule", () => {
  it("FSM-48 R1: maxEvents 0 gives empty histories, and maxEvents 1 at most one entry", async () => {
    const zero = recordingFc();
    expect(
      await replayGenerated(stock, {
        fc: zero.fc,
        start: empty,
        payloads,
        maxEvents: 0,
        seed: 42,
        numRuns: 30,
      }),
    ).toEqual({ ok: true, runs: 30, seed: 42 });
    expect(zero.cases.every((c) => (c.value as [unknown, unknown[]])[1].length === 0)).toBe(true);
    const one = recordingFc();
    await replayGenerated(stock, {
      fc: one.fc,
      start: empty,
      payloads,
      maxEvents: 1,
      seed: 42,
      numRuns: 30,
    });
    const lengths = one.cases.map((c) => (c.value as [unknown, unknown[]])[1].length);
    expect(Math.max(...lengths)).toBe(1);
    expect(lengths).toContain(0);
  });

  it("FSM-48 R1: a generated start with no state starts at OPEN, and one with a state starts there", async () => {
    const seen: string[] = [];
    const record = {
      recorded: (p: { state: string; ctx: Stock }) => seen.push(JSON.stringify(p)) > 0,
    };
    const noState = fc.record({
      ctx: fc.record({ onHand: fc.integer({ min: 0, max: 4 }), reserved: fc.constant(0) }),
    });
    const r = await replayGenerated(stock, {
      fc,
      start: noState,
      payloads,
      maxEvents: 0,
      invariants: record,
      seed: 42,
      numRuns: 30,
    });
    expect(r.ok).toBe(true);
    const points = seen.map((s) => JSON.parse(s) as { state: string; ctx: Stock });
    expect(new Set(points.map((p) => p.state))).toEqual(new Set(["OPEN"]));
    expect(new Set(points.map((p) => p.ctx.onHand)).size).toBeGreaterThan(1);
    seen.length = 0;
    const closed = fc.constant({ state: "CLOSED" as const, ctx: { onHand: 2, reserved: 0 } });
    await replayGenerated(stock, {
      fc,
      start: closed,
      payloads,
      maxEvents: 0,
      invariants: record,
      seed: 42,
      numRuns: 5,
    });
    expect(new Set(seen)).toEqual(
      new Set([JSON.stringify({ state: "CLOSED", ctx: { onHand: 2, reserved: 0 } })]),
    );
  });

  it("FSM-48 R1: entry given with payloads rejects naming entry", async () => {
    const { fc: counted, seen } = countingFc();
    await expect(
      replayGenerated(stock, {
        fc: counted,
        start: empty,
        entry: fc.constant({ event: "CANCEL" }),
        payloads,
      } as never),
    ).rejects.toThrow(/entry replaces events and payloads/);
    expect(seen.cases).toBe(0);
  });

  it("FSM-48 R2: an invariant broken by the first entry gives a 1-entry shortest trace", async () => {
    const r = failed(
      await replayGenerated(stock, {
        fc,
        start: empty,
        payloads: { ...payloads, RESTOCK: fc.record({ qty: fc.integer({ min: 3, max: 5 }) }) },
        invariants: { "under 3 on hand": ({ ctx }) => ctx.onHand < 3 },
        seed: 42,
        numRuns: 100,
      }),
    );
    expect(r.shortest).toBe(true);
    expect(r.issue.trace.entries).toEqual([{ event: "RESTOCK", payload: { qty: 3 } }]);
  });

  it("FSM-48 R2: a context that is not plain data on the way gives shortest false and no error", async () => {
    const dated = defineMachine({
      name: "dated",
      context: context<{ at: unknown }>(),
      events: { STAMP: null, GO: null },
      initial: "A",
      terminal: ["C"],
      transitions: {
        A: { STAMP: [{ to: "B", update: () => ({ at: new Date(0) }) }] },
        B: { GO: [{ to: "C" }] },
        C: {},
      },
    });
    const r = failed(
      await replayGenerated(dated, {
        fc,
        start: { ctx: { at: null } },
        invariants: { "never C": ({ state }) => state !== "C" },
        seed: 42,
        numRuns: 100,
      }),
    );
    expect(r.shortest).toBe(false);
    expect(r.issue.trace.entries).toEqual([{ event: "STAMP" }, { event: "GO" }]);
  });

  it("FSM-48 R3: an fc that lacks any one of the six functions rejects", async () => {
    for (const name of ["assert", "property", "array", "oneof", "constant", "record"] as const) {
      const partial: Record<string, unknown> = { ...fc };
      delete partial[name];
      await expect(
        replayGenerated(stock, { fc: partial as never, start: empty, payloads }),
        name,
      ).rejects.toThrow(/pass fast-check as fc/);
      await expect(
        exploreGenerated(stock, { fc: partial as never, start: [empty], payloads }),
        name,
      ).rejects.toThrow(/pass fast-check as fc/);
    }
  });

  it("FSM-48 R4: a domain that cannot finish fails as CANNOT_FINISH with its state", async () => {
    const loop = defineMachine({
      name: "loop",
      context: context<{ n: number }>(),
      events: { FINISH: null, TRAP: null, SPIN: null },
      initial: "OPEN",
      terminal: ["DONE"],
      transitions: {
        OPEN: { FINISH: [{ to: "DONE" }], TRAP: [{ to: "LOOP" }] },
        LOOP: { SPIN: [{ to: "LOOP" }] },
        DONE: {},
      },
    });
    const r = failed(
      await exploreGenerated(loop, { fc, start: [{ ctx: { n: 0 } }], seed: 42, numRuns: 3 }),
    );
    expect(r.issue).toMatchObject({ kind: "CANNOT_FINISH", state: "LOOP" });
  });

  it("FSM-48 R4: samples 3 draws 1 to 3 payloads per event", async () => {
    const { fc: recorded, cases } = recordingFc();
    await exploreGenerated(stock, {
      fc: recorded,
      start: [empty],
      payloads,
      samples: 3,
      seed: 42,
      numRuns: 30,
    });
    const lengths = cases.flatMap((c) =>
      Object.values((c.value as { payloads: Record<string, unknown[]> }).payloads).map(
        (l) => l.length,
      ),
    );
    expect(Math.min(...lengths)).toBe(1);
    expect(Math.max(...lengths)).toBe(3);
  });

  it("FSM-48 R4: an arbitrary of start lists runs each generated list", async () => {
    const { fc: recorded, cases } = recordingFc();
    const starts = fc.array(
      fc.record({
        ctx: fc.record({ onHand: fc.integer({ min: 0, max: 3 }), reserved: fc.constant(0) }),
      }),
      { minLength: 1, maxLength: 2 },
    );
    const r = await exploreGenerated(stock, {
      fc: recorded,
      start: starts,
      payloads,
      invariants,
      seed: 42,
      numRuns: 20,
    });
    expect(r).toEqual({ ok: true, runs: 20, seed: 42 });
    const lengths = new Set(cases.map((c) => (c.value as { start: unknown[] }).start.length));
    expect(lengths).toEqual(new Set([1, 2]));
  });

  it("FSM-48 R4: maxDepth -1 and samples 101 reject before a case runs", async () => {
    let explorerError: unknown;
    try {
      exploreMachine(stock, {
        start: [empty],
        payloads: { RESTOCK: [{ qty: 1 }], RESERVE: [{ qty: 1 }] },
        maxDepth: -1,
      });
    } catch (err) {
      explorerError = err;
    }
    for (const [change, kind, message] of [
      [{ maxDepth: -1 }, RangeError, (explorerError as Error).message],
      [
        { samples: 101 },
        RangeError,
        "exploreGenerated: samples must be a safe integer from 1 to 100",
      ],
    ] as const) {
      const { fc: counted, seen } = countingFc();
      const call = exploreGenerated(stock, {
        fc: counted,
        start: [empty],
        payloads,
        ...change,
      } as never);
      await expect(call).rejects.toThrow(kind);
      await expect(call).rejects.toThrow(message);
      expect(seen.cases).toBe(0);
    }
  });

  it("FSM-48 R4: an error that exploreMachine throws in a case rejects as the same object", async () => {
    const sentinel = new Error("a start that cannot be read");
    const unreadable = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw sentinel;
        },
      },
    );
    let thrown: unknown;
    try {
      await exploreGenerated(stock, { fc, start: fc.constant([unreadable as never]), payloads });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBe(sentinel);
    // A malformed allow list rejects with the explorer's own TypeError.
    let explorerError: unknown;
    try {
      exploreMachine(stock, {
        start: [empty],
        payloads: { RESTOCK: [{ qty: 1 }], RESERVE: [{ qty: 1 }] },
        allow: { deadlocks: ["LOST" as never] },
      });
    } catch (err) {
      explorerError = err;
    }
    await expect(
      exploreGenerated(stock, {
        fc,
        start: [empty],
        payloads,
        allow: { deadlocks: ["LOST" as never] },
      }),
    ).rejects.toThrow((explorerError as Error).message);
  });

  it("FSM-48 R4: a shrunk domain keeps the first defect: its own first defect has the reported identity", async () => {
    // A domain with ESCAPE {k: 5} reaches V first (INVARIANT); one without it deadlocks in E first.
    const fork = defineMachine({
      name: "fork",
      context: context<Record<string, never>>(),
      events: { GO_E: null, GO_U: null, FINISH: null, ESCAPE: payload<{ k: number }>() },
      initial: "S",
      terminal: ["T", "V"],
      transitions: {
        S: { GO_E: [{ to: "E" }], GO_U: [{ to: "U" }] },
        E: { ESCAPE: [{ to: "T", guard: ({ payload: p }) => p.k === 5 }] },
        U: { FINISH: [{ to: "V" }] },
        T: {},
        V: {},
      },
    });
    const notV = { "not V": ({ state }: { state: string }) => state !== "V" };
    const kinds = new Set<string>();
    for (const seed of [4, 6, 10, 1, 2]) {
      const r = failed(
        await exploreGenerated(fork, {
          fc,
          start: [{ ctx: {} }],
          payloads: { ESCAPE: fc.record({ k: fc.integer({ min: 1, max: 5 }) }) },
          invariants: notV,
          seed,
          numRuns: 20,
        }),
      );
      kinds.add(r.issue.kind);
      const again = exploreMachine(fork, {
        start: r.domain?.start as never,
        payloads: r.domain?.payloads as never,
        invariants: notV,
      });
      const first = again.issues.find(
        (i) => i.kind !== "RULE_NEVER_FIRED" && i.kind !== "STATE_NEVER_REACHED",
      );
      expect(first?.kind, `seed ${seed}`).toBe(r.issue.kind);
    }
    expect(kinds).toEqual(new Set(["INVARIANT", "DEADLOCK"]));
  });
});

describe("FSM-48 R1 and R4: the defaults", () => {
  it("FSM-48 R1: with no maxEvents, histories hold 0 to 10 entries", async () => {
    const { fc: recorded, cases } = recordingFc();
    await replayGenerated(stock, { fc: recorded, start: empty, payloads, seed: 42, numRuns: 200 });
    const lengths = cases.map((c) => (c.value as [unknown, unknown[]])[1].length);
    expect(Math.min(...lengths)).toBe(0);
    expect(Math.max(...lengths)).toBe(10);
  });

  it("FSM-48 R4: with no samples, each domain holds 1 to 3 payloads per event", async () => {
    const { fc: recorded, cases } = recordingFc();
    await exploreGenerated(stock, {
      fc: recorded,
      start: [empty],
      payloads,
      seed: 42,
      numRuns: 30,
    });
    const lengths = cases.flatMap((c) =>
      Object.values((c.value as { payloads: Record<string, unknown[]> }).payloads).map(
        (l) => l.length,
      ),
    );
    expect(Math.min(...lengths)).toBe(1);
    expect(Math.max(...lengths)).toBe(3);
  });

  it("FSM-48 R4: a malformed settled list rejects with the error exploreMachine throws for it", async () => {
    let explorerError: unknown;
    try {
      exploreMachine(stock, {
        start: [empty],
        payloads: { RESTOCK: [{ qty: 1 }], RESERVE: [{ qty: 1 }] },
        settled: ["LOST" as never],
      });
    } catch (err) {
      explorerError = err;
    }
    let thrown: unknown;
    try {
      await exploreGenerated(stock, { fc, start: [empty], payloads, settled: ["LOST" as never] });
    } catch (err) {
      thrown = err;
    }
    expect(explorerError).toBeInstanceOf(Error);
    expect((thrown as Error).constructor).toBe((explorerError as Error).constructor);
    expect((thrown as Error).message).toBe((explorerError as Error).message);
    expect((thrown as Error).cause).toBeUndefined();
  });
});

describe("FSM-48 R2: a value too large for the canonical form", () => {
  /** One string past the 50,000,000-character limit of the canonical form. */
  const huge = (): unknown => "x".repeat(50_000_001);

  it("FSM-48 R2: a start context too large to show still gives a report, with a marker in its message", async () => {
    const r = failed(
      await replayGenerated(stock, {
        fc,
        start: { ctx: huge() as never },
        events: [],
        payloads,
        invariants: { never: () => false },
        seed: 1,
        numRuns: 1,
      }),
    );
    expect(r.issue.kind).toBe("INVARIANT");
    expect(r.message).toContain("[too large to show]");
  }, 30_000);

  it("FSM-48 R1: a start state or an events item too large to show rejects with a TypeError that names it", async () => {
    await expect(
      replayGenerated(stock, { fc, start: { state: huge() as never, ctx: empty.ctx }, payloads }),
    ).rejects.toThrow(/start\.state \[too large to show\]/);
    await expect(
      replayGenerated(stock, { fc, start: empty, payloads, events: [huge() as never] }),
    ).rejects.toThrow(/events names \[too large to show\]/);
  }, 30_000);
});

describe("FSM-48 R5: a value whose reads throw", () => {
  /** A revoked Proxy: every read of its prototype, keys or descriptors throws a TypeError. */
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };

  const poke = defineMachine({
    name: "poke",
    context: context<{ n: number }>(),
    events: { POKE: payload<{ ref: unknown }>(), STOP: null },
    initial: "A",
    terminal: ["C"],
    transitions: {
      A: { POKE: [{ to: "B" }] },
      B: { STOP: [{ to: "C" }] },
      C: {},
    },
  });

  it("FSM-48 R5: a start context that is a revoked Proxy still gives a report, with a marker", async () => {
    const r = failed(
      await replayGenerated(stock, {
        fc,
        start: { ctx: revoked() as never },
        events: [],
        payloads,
        invariants: { never: () => false },
        seed: 1,
        numRuns: 1,
      }),
    );
    expect(r.issue.kind).toBe("INVARIANT");
    expect(r.message).toContain("start: OPEN [cannot show]");
  });

  it("FSM-48 R5: an entry payload that is a revoked Proxy gives shortest false and a marker line", async () => {
    const ref = revoked();
    const entry = fc.oneof(
      fc.constant({ event: "POKE" as const, payload: { ref } }),
      fc.constant({ event: "STOP" as const }),
    );
    const r = failed(
      await replayGenerated(poke, {
        fc,
        start: { ctx: { n: 0 } },
        entry,
        invariants: { "never C": ({ state }) => state !== "C" },
        seed: 42,
        numRuns: 100,
      }),
    );
    expect(r.issue.kind).toBe("INVARIANT");
    expect(r.shortest).toBe(false);
    expect(r.message).toContain("POKE [cannot show]");
    expect(r.issue.trace.entries.map((e) => e.event)).toEqual(["POKE", "STOP"]);
  });
});
