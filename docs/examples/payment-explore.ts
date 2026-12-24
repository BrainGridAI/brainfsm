/**
 * Worked examples for `exploreMachine` and the `explore` option of `verifyMachine`, on the payment
 * that retries of payment-retry.ts.
 *
 * Each `// #region <name>` block is copied word for word into docs/testing.md under
 * `<!-- example: <name> -->`, and tests/unit/docs-examples.test.ts runs this file and checks each
 * result against the value the docs print. Apps import from "@braingrid/brainfsm",
 * "@braingrid/brainfsm/flow" and "@braingrid/brainfsm/testing"; this file imports the sources so
 * the tests run this tree.
 */

import { replay } from "../../src/flow/index.js";
import { context, defineMachine, MachineVerificationError, payload } from "../../src/index.js";
import { exploreMachine, verifyMachine } from "../../src/testing/index.js";
import { type Payment, paymentMachine } from "./payment-retry.js";

// #region explore payment
const domain = {
  // Where an order can start: a new payment. Add stored rows here.
  start: [{ ctx: { attempts: 0, amount: 0 } }],
  // One list per event declared with payload(). DECLINE, CAPTURE and TIMEOUT need none.
  payloads: { AUTHORIZE: [{ amount: 1 }, { amount: 4200 }] },
  invariants: {
    "attempts stay in 0 to 2": ({ ctx }: { ctx: Payment }) =>
      ctx.attempts >= 0 && ctx.attempts <= 2,
  },
};

export const clean = exploreMachine(paymentMachine, domain);
// clean: { coverage: "complete", exact: true, configurations: 18, probes: 45, depth: 4, issues: [] }
// #endregion

// #region explore guarded
/** The payment machine with one more guard: a capture needs fewer than 2 declines. */
export const guardedPayment = defineMachine({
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
    AUTHORIZED: {
      CAPTURE: [{ id: "capture", to: "CAPTURED", guard: ({ ctx }) => ctx.attempts < 2 }],
    },
    CAPTURED: {},
    FAILED: {},
  },
});

export const stuck = exploreMachine(guardedPayment, domain);
// stuck.issues[0]: {
//   kind: "DEADLOCK", state: "AUTHORIZED", ctx: { attempts: 2, amount: 1 },
//   refused: ["AUTHORIZED:CAPTURE:capture"],
//   trace: { start: { state: "PENDING", ctx: { attempts: 0, amount: 0 } },
//            entries: [{ event: "DECLINE" }, { event: "DECLINE" }, { event: "AUTHORIZE", payload: { amount: 1 } }] },
// }
// stuck.issues[1] is the same DEADLOCK with amount 4200.

const [first] = stuck.issues;
export const replayed =
  first?.kind === "DEADLOCK"
    ? replay(guardedPayment, first.trace.start, [...first.trace.entries, { event: "CAPTURE" }])
    : undefined;
// replayed: { ok: false, at: 3, failure: { reason: "GUARD_BLOCKED", refused: ["AUTHORIZED:CAPTURE:capture"] }, ... }
// #endregion

// #region verify with explore
// In CI, call it at the top level: a thrown MachineVerificationError fails the run.
// The payment machine passes, so this line throws nothing:
verifyMachine(paymentMachine, { explore: domain });
// The guarded machine throws, with this message:
export const verifyPayment = () => verifyMachine(guardedPayment, { explore: domain });
// [payment] DEADLOCK in "AUTHORIZED" with {"amount":1,"attempts":2}: no input of the domain is accepted (refused: AUTHORIZED:CAPTURE:capture)
//    start: PENDING {"amount":0,"attempts":0}
//    1. DECLINE
//    2. DECLINE
//    3. AUTHORIZE {"amount":1}
// DEADLOCK in "AUTHORIZED" with {"amount":4200,"attempts":2}: ...
// #endregion

/** The message the docs show, read for the docs test. Any other error is thrown again. */
let message = "";
try {
  verifyPayment();
} catch (err) {
  if (!(err instanceof MachineVerificationError)) throw err;
  message = err.message;
}
export const verifyMessage = message;
