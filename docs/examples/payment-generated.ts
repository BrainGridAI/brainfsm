/**
 * Worked examples of generated inputs: fast-check, in the tests of your own app, makes the events,
 * the payloads and the start rows, and `replay` and `exploreMachine` run each case on the payment
 * that retries of payment-retry.ts.
 *
 * `replayGenerated` and `exploreGenerated` (stock-generated.ts) do this work for you and give the
 * shortest failing trace; this file shows the manual form, for a property of your own. fast-check is
 * a development dependency of the app (`pnpm add -D fast-check`), and brainfsm calls it only through
 * the `fc` you pass to the helpers. Each `// #region <name>` block is copied word for word into
 * docs/testing.md under `<!-- example: <name> -->`, and tests/unit/docs-examples.test.ts runs this
 * file and checks each result against the value the docs print. Apps import from "@braingrid/brainfsm/flow" and
 * "@braingrid/brainfsm/testing"; this file imports the sources so the tests run this tree.
 */

import * as fc from "fast-check";
import { type ReplayEntry, replay } from "../../src/flow/index.js";
import { exploreMachine } from "../../src/testing/index.js";
import { guardedPayment } from "./payment-explore.js";
import { type Payment, paymentMachine } from "./payment-retry.js";

// #region generate events
/** Any one stored event of a payment, with any amount from 1 to 1,000,000. */
const entry: fc.Arbitrary<ReplayEntry<typeof paymentMachine>> = fc.oneof(
  fc.constant({ event: "DECLINE" as const }),
  fc.constant({ event: "CAPTURE" as const }),
  fc.constant({ event: "TIMEOUT" as const }),
  fc.record({
    event: fc.constant("AUTHORIZE" as const),
    payload: fc.record({ amount: fc.integer({ min: 1, max: 1_000_000 }) }),
  }),
);
/** A history of up to 8 events, in any order, valid or not. */
const history = fc.array(entry, { maxLength: 8 });
const fresh = { state: "PENDING" as const, ctx: { attempts: 0, amount: 0 } };

// Each history stops at its first refused event, and the payment it leaves keeps the rule.
await fc.assert(
  fc.property(history, (events) => {
    const end = replay(paymentMachine, fresh, events);
    return end.ctx.attempts >= 0 && end.ctx.attempts <= 2;
  }),
  { numRuns: 500, seed: 42 },
);
// passes: 500 generated histories, no counterexample
// #endregion

// #region shrink a stuck payment
/** The property: a payment that reaches AUTHORIZED can still be captured. */
const canCapture = fc.property(history, (events) => {
  const end = replay(guardedPayment, fresh, events);
  return !end.ok || end.state !== "AUTHORIZED" || guardedPayment.can(end.state, "CAPTURE", end.ctx);
});

// In a test, await fc.assert(canCapture): the test fails with the shrunk counterexample. Here the
// file catches the error, so it can show the message.
let report = "";
try {
  await fc.assert(canCapture, { numRuns: 1000, seed: 42 });
} catch (err) {
  report = err instanceof Error ? err.message : String(err);
}
export const shrunk = report;
// shrunk: Property failed after 720 tests (seed 42), shrunk to the three events that strand it:
// Counterexample: [[{"event":"DECLINE"},{"event":"DECLINE"},{"event":"AUTHORIZE","payload":{"amount":1}}]]
// #endregion

// #region generate the explorer's inputs
/** Up to 4 amounts, and a start row at 0 or 1 attempts (a start at 2 leaves the retry rule unused). */
const domainInputs = fc.record({
  amounts: fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 1, maxLength: 4 }),
  attempts: fc.integer({ min: 0, max: 1 }),
});

// Each generated domain explores complete and clean: no deadlock, no fault, no broken invariant.
await fc.assert(
  fc.property(domainInputs, ({ amounts, attempts }) => {
    const result = exploreMachine(paymentMachine, {
      start: [{ ctx: { attempts, amount: 0 } }],
      payloads: { AUTHORIZE: amounts.map((amount) => ({ amount })) },
      invariants: {
        "attempts stay in 0 to 2": ({ ctx }: { ctx: Payment }) =>
          ctx.attempts >= 0 && ctx.attempts <= 2,
      },
    });
    return result.coverage === "complete" && result.exact && result.issues.length === 0;
  }),
  { numRuns: 50, seed: 42 },
);
// passes: 50 generated domains, each complete and exact with no issue
// #endregion
