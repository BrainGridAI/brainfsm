/**
 * Worked examples for the context updates of `brainfsm` 0.3.0, on a payment that retries.
 *
 * Each `// #region <name>` block is copied word for word into docs/api.md under
 * `<!-- example: <name> -->`, and tests/unit/docs-examples.test.ts runs this file and checks each
 * result against the value the docs print. Apps import from "@braingrid/brainfsm" and
 * "@braingrid/brainfsm/runner" and "@braingrid/brainfsm/flow"; this file imports the sources so the
 * tests run this tree.
 */

import { type ReplayEntry, replay } from "../../src/flow/index.js";
import { context, defineMachine, payload, UpdateFaultError } from "../../src/index.js";
import { createRunner } from "../../src/runner/index.js";

export interface Payment {
  readonly attempts: number;
  readonly amount: number;
}

export type PaymentState = "PENDING" | "AUTHORIZED" | "CAPTURED" | "FAILED";

// #region payment machine
export const paymentMachine = defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [
        {
          id: "authorize",
          to: "AUTHORIZED",
          update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }),
          effects: ["NOTIFY"],
        },
      ],
      DECLINE: [
        {
          id: "retry",
          to: "PENDING",
          guard: ({ ctx }) => ctx.attempts < 2,
          update: ({ ctx }) => ({ ...ctx, attempts: ctx.attempts + 1 }),
        },
        { id: "give-up", to: "FAILED" },
      ],
      TIMEOUT: [{ to: "FAILED" }],
    },
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
    CAPTURED: {},
    FAILED: {},
  },
});
// #endregion

const fresh: Payment = { attempts: 0, amount: 0 };

// #region update and nextCtx
export const retried = paymentMachine.transition("PENDING", "DECLINE", fresh);
// retried: { ok: true, to: "PENDING", rule: "PENDING:DECLINE:retry", nextCtx: { attempts: 1, amount: 0 } }
// fresh is still { attempts: 0, amount: 0 }: the update returns a new object.

export const gaveUp = paymentMachine.transition("PENDING", "DECLINE", { attempts: 2, amount: 0 });
// gaveUp: { ok: true, to: "FAILED", rule: "PENDING:DECLINE:give-up" }, and no nextCtx key
// #endregion

/** The same machine with an update that cannot reach its rate service. */
const brokenRates = defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: { DECLINE: null },
  initial: "PENDING",
  terminal: ["FAILED"],
  transitions: {
    PENDING: {
      DECLINE: [
        {
          id: "retry",
          to: "PENDING",
          update: (): Payment => {
            throw new Error("rate service down");
          },
        },
        { id: "give-up", to: "FAILED" },
      ],
    },
    FAILED: {},
  },
});

// #region update faults
export const updateFault = brokenRates.transition("PENDING", "DECLINE", fresh);
// updateFault: { ok: false, reason: "UPDATE_FAULT", rule: "PENDING:DECLINE:retry", branch: 0, cause: Error("rate service down") }
// The give-up branch did not run: a fault is never a refusal.

let thrown: unknown;
try {
  brokenRates.assert("PENDING", "DECLINE", fresh);
} catch (err) {
  thrown = err;
}
export const assertThrew = thrown instanceof UpdateFaultError;
// assertThrew: true
// #endregion

/** One payment row per tenant and id, kept in memory in place of a database for this example. */
const db = new Map<string, { status: PaymentState; version: number; payment: Payment }>([
  ['["kernos","pay-1"]', { status: "PENDING", version: 1, payment: fresh }],
]);

// #region nextCtx in compareAndSet
const runner = createRunner(paymentMachine, {
  adapter: {
    async load(key: { tenantId: string; paymentId: string }) {
      const row = db.get(JSON.stringify([key.tenantId, key.paymentId]));
      return row ? { state: row.status, ctx: row.payment, token: row.version, row } : null;
    },
    async compareAndSet(input) {
      const id = JSON.stringify([input.key.tenantId, input.key.paymentId]);
      const row = db.get(id);
      if (!row || row.status !== input.from || row.version !== input.token) {
        return { applied: false as const };
      }
      // Write the next context the branch computed, with the new status, in one write.
      const next = { status: input.to, version: row.version + 1, payment: input.nextCtx };
      db.set(id, next);
      return { applied: true as const, row: next };
    },
  },
  effects: { NOTIFY: () => {}, RECEIPT: () => {} },
});

export const authorized = await runner.dispatch(
  { tenantId: "kernos", paymentId: "pay-1" },
  "AUTHORIZE",
  { payload: { amount: 4200 } },
);
// authorized: { ok: true, to: "AUTHORIZED", nextCtx: { attempts: 0, amount: 4200 }, ... }
// The row now holds { attempts: 0, amount: 4200 }.
// #endregion

export const storedPayment = db.get('["kernos","pay-1"]')?.payment;

// #region replay
/** The events stored for pay-2, oldest first, as the host's event table returns them. */
const storedEvents: ReplayEntry<typeof paymentMachine>[] = [
  { event: "DECLINE" },
  { event: "AUTHORIZE", payload: { amount: 4200 } },
  { event: "CAPTURE" },
];
export const rebuilt = replay(paymentMachine, { state: "PENDING", ctx: fresh }, storedEvents);
// rebuilt: { ok: true, state: "CAPTURED", ctx: { attempts: 1, amount: 4200 }, steps: [3 steps] }

export const stopped = replay(paymentMachine, { state: "PENDING", ctx: fresh }, [
  { event: "DECLINE" },
  { event: "CAPTURE" },
]);
// stopped: { ok: false, at: 1, failure: { reason: "NO_TRANSITION", ... }, state: "PENDING", ctx: { attempts: 1, amount: 0 } }
// No effect ran: replay calls no handler, no correlate and no logger.
// #endregion
