/**
 * Worked examples of the generated-input helpers: `replayGenerated` and `exploreGenerated` take
 * fast-check arbitraries for the payloads, generate the event histories or the explorer domains,
 * and run `replay` or `exploreMachine` on each case of a stock of items that can be reserved.
 *
 * fast-check is a development dependency of the app (`pnpm add -D fast-check`), and the app passes
 * it to the helper as `fc`. Each `// #region <name>` block is copied word for word into
 * docs/testing.md under `<!-- example: <name> -->`, and tests/unit/docs-examples.test.ts runs this
 * file and checks each result against the value the docs print. Apps import from
 * "@braingrid/brainfsm" and "@braingrid/brainfsm/testing"; this file imports the sources so the
 * tests run this tree.
 */

import * as fc from "fast-check";
import { context, defineMachine, payload } from "../../src/index.js";
import { exploreGenerated, replayGenerated } from "../../src/testing/index.js";

export interface Stock {
  readonly onHand: number;
  readonly reserved: number;
}

// #region stock machine
/** The most items the stock holds. */
const CAPACITY = 10;

export const stock = defineMachine({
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
          guard: ({ ctx, payload: p }) => ctx.onHand + p.qty <= CAPACITY,
          update: ({ ctx, payload: p }) => ({ ...ctx, onHand: ctx.onHand + p.qty }),
        },
      ],
      RESERVE: [
        {
          id: "reserve",
          to: "OPEN",
          guard: ({ ctx, payload: p }) => ctx.reserved + p.qty <= ctx.onHand,
          update: ({ ctx, payload: p }) => ({ ...ctx, reserved: ctx.reserved + p.qty }),
        },
      ],
      CANCEL: [{ id: "cancel", to: "OPEN", update: ({ ctx }) => ({ ...ctx, reserved: 0 }) }],
      CLOSE: [{ id: "close", to: "CLOSED", guard: ({ ctx }) => ctx.reserved === 0 }],
    },
    CLOSED: {},
  },
});

/** The rule the stock keeps at every point. */
export const invariants = {
  "reserved never exceeds onHand": ({ ctx }: { ctx: Stock }) => ctx.reserved <= ctx.onHand,
};

/** Any quantity from 1 to 5, for each event that takes one. */
export const payloads = {
  RESTOCK: fc.record({ qty: fc.integer({ min: 1, max: 5 }) }),
  RESERVE: fc.record({ qty: fc.integer({ min: 1, max: 5 }) }),
};

/** The start of each history: an open stock with nothing on hand. */
const empty = { state: "OPEN" as const, ctx: { onHand: 0, reserved: 0 } };
// #endregion

/** The same stock with a RESERVE guard that forgets what is already reserved. */
export const leakyStock = defineMachine({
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
          guard: ({ ctx, payload: p }) => ctx.onHand + p.qty <= CAPACITY,
          update: ({ ctx, payload: p }) => ({ ...ctx, onHand: ctx.onHand + p.qty }),
        },
      ],
      RESERVE: [
        {
          id: "reserve",
          to: "OPEN",
          guard: ({ ctx, payload: p }) => p.qty <= ctx.onHand,
          update: ({ ctx, payload: p }) => ({ ...ctx, reserved: ctx.reserved + p.qty }),
        },
      ],
      CANCEL: [{ id: "cancel", to: "OPEN", update: ({ ctx }) => ({ ...ctx, reserved: 0 }) }],
      CLOSE: [{ id: "close", to: "CLOSED", guard: ({ ctx }) => ctx.reserved === 0 }],
    },
    CLOSED: {},
  },
});

// #region replay generated histories
// 200 histories of up to 10 events each, from an empty stock. Each one stops at its first
// refused event, and the invariant holds at every point.
export const passed = await replayGenerated(stock, {
  fc,
  start: empty,
  payloads,
  invariants,
  numRuns: 200,
  seed: 42,
});
// passed: { ok: true, runs: 200, seed: 42 }
// #endregion

// #region the shortest failing history
// leakyStock is the same stock with the RESERVE guard `p.qty <= ctx.onHand`: it forgets what is
// already reserved, so a second RESERVE can take an item that a first one holds.
export const leaked = await replayGenerated(leakyStock, {
  fc,
  start: empty,
  payloads,
  invariants,
  numRuns: 200,
  seed: 42,
});
// leaked.ok: false, leaked.shortest: true
// leaked.issue.kind: "INVARIANT", leaked.issue.name: "reserved never exceeds onHand"
// leaked.issue.trace.entries: RESTOCK { qty: 1 }, RESERVE { qty: 1 }, RESERVE { qty: 1 }
// In a test: expect(leaked.ok, leaked.ok ? "" : leaked.message).toBe(true)
// #endregion

// #region explore generated domains
// 30 domains: each holds 1 to 3 quantities per event and the empty stock as its start point.
export const explored = await exploreGenerated(stock, {
  fc,
  start: [empty],
  payloads,
  invariants,
  numRuns: 30,
  seed: 42,
});
// explored: { ok: true, runs: 30, seed: 42 }

export const leakyDomain = await exploreGenerated(leakyStock, {
  fc,
  start: [empty],
  payloads,
  invariants,
  numRuns: 30,
  seed: 42,
});
// leakyDomain.issue.kind: "INVARIANT", with the shortest trace in its shrunk domain
// leakyDomain.domain.payloads: one RESTOCK quantity and one RESERVE quantity
// #endregion
