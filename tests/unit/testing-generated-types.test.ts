/**
 * FSM-48 Contracts: the types of replayGenerated and exploreGenerated, with real fast-check 5.
 */
import * as fc from "fast-check";
import { describe, expectTypeOf, it } from "vitest";
import { payloads, stock } from "../../docs/examples/stock-generated.js";
import { context, defineMachine } from "../../src/index.js";
import {
  type ArbitraryLike,
  exploreGenerated,
  type FastCheckLike,
  type GeneratedReport,
  type PayloadArbitraries,
  replayGenerated,
} from "../../src/testing/index.js";

const door = defineMachine({
  name: "door",
  context: context<{ opened: number }>(),
  events: { OPEN: null },
  initial: "CLOSED",
  terminal: ["OPEN"],
  transitions: { CLOSED: { OPEN: [{ to: "OPEN" }] }, OPEN: {} },
});

const empty = { ctx: { onHand: 0, reserved: 0 } };

describe("FSM-48 contracts: the generated-input types", () => {
  it("FSM-48 AC4.2: the fast-check namespace and its arbitraries fit the structural types", () => {
    expectTypeOf(fc).toExtend<FastCheckLike>();
    expectTypeOf<fc.Arbitrary<{ qty: number }>>().toExtend<ArbitraryLike<{ qty: number }>>();
    expectTypeOf<PayloadArbitraries<typeof stock>>().toEqualTypeOf<{
      readonly RESTOCK: ArbitraryLike<{ qty: number }>;
      readonly RESERVE: ArbitraryLike<{ qty: number }>;
    }>();
    const run = () => replayGenerated(stock, { fc, start: empty, payloads });
    expectTypeOf(run).returns.toEqualTypeOf<Promise<GeneratedReport<typeof stock>>>();
    const explore = () => exploreGenerated(stock, { fc, start: [empty], payloads });
    expectTypeOf(explore).returns.toEqualTypeOf<Promise<GeneratedReport<typeof stock>>>();
  });

  it("FSM-48 AC4.2: a machine with no payload event needs no payloads", () => {
    const run = () => replayGenerated(door, { fc, start: { ctx: { opened: 0 } } });
    expectTypeOf(run).returns.toEqualTypeOf<Promise<GeneratedReport<typeof door>>>();
  });

  it("FSM-48 AC4.2: a missing or wrong payload arbitrary, an unknown state or entry with events does not compile", () => {
    const check = () => {
      // @ts-expect-error RESTOCK needs an arbitrary
      replayGenerated(stock, { fc, start: empty, payloads: { RESERVE: payloads.RESERVE } });
      replayGenerated(stock, {
        fc,
        start: empty,
        // @ts-expect-error qty is a number
        payloads: { ...payloads, RESTOCK: fc.record({ qty: fc.string() }) },
      });
      // @ts-expect-error LOST is not a state of the machine
      replayGenerated(stock, { fc, start: { state: "LOST", ctx: empty.ctx }, payloads });
      replayGenerated(stock, {
        fc,
        start: empty,
        entry: fc.constant({ event: "CANCEL" as const }),
        // @ts-expect-error entry replaces events
        events: ["CANCEL"],
      });
      // @ts-expect-error SHIP is not an event of the machine
      replayGenerated(stock, { fc, start: empty, payloads, events: ["SHIP"] });
      // @ts-expect-error samples is a number
      exploreGenerated(stock, { fc, start: [empty], payloads, samples: "3" });
    };
    expectTypeOf(check).toBeFunction();
  });
});
