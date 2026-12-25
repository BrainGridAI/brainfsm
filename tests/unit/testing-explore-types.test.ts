/**
 * FSM-35 Contracts: the types of exploreMachine and of verifyMachine with explore.
 */
import { describe, expectTypeOf, it } from "vitest";
import { paymentMachine } from "../../docs/examples/payment-retry.js";
import { context, defineMachine } from "../../src/index.js";
import {
  type Exploration,
  type ExploreIssue,
  type ExploreOptions,
  exploreMachine,
  type PayloadDomain,
  verifyMachine,
} from "../../src/testing/index.js";

const noPayload = defineMachine({
  name: "door",
  context: context<{ opened: number }>(),
  events: { OPEN: null },
  initial: "CLOSED",
  terminal: ["OPEN"],
  transitions: { CLOSED: { OPEN: [{ to: "OPEN" }] }, OPEN: {} },
});

describe("FSM-35 contracts: the explore types", () => {
  it("FSM-35 AC1: payloads has one key per payload event, typed by its payload", () => {
    expectTypeOf<PayloadDomain<typeof paymentMachine>>().toEqualTypeOf<{
      readonly AUTHORIZE: readonly { amount: number }[];
    }>();
    const run = () =>
      exploreMachine(paymentMachine, {
        start: [{ ctx: { attempts: 0, amount: 0 } }],
        payloads: { AUTHORIZE: [{ amount: 1 }] },
      });
    expectTypeOf(run).returns.toEqualTypeOf<Exploration<typeof paymentMachine>>();
  });

  it("FSM-35 AC1: a machine with no payload event needs no payloads", () => {
    const options: ExploreOptions<typeof noPayload> = { start: [{ ctx: { opened: 0 } }] };
    expectTypeOf(exploreMachine(noPayload, options)).toEqualTypeOf<Exploration<typeof noPayload>>();
  });

  it("FSM-35 AC1: a missing sample list, a wrong payload or an unknown state does not compile", () => {
    const check = () => {
      // @ts-expect-error AUTHORIZE needs a sample list
      exploreMachine(paymentMachine, { start: [{ ctx: { attempts: 0, amount: 0 } }] });
      exploreMachine(paymentMachine, {
        start: [{ ctx: { attempts: 0, amount: 0 } }],
        // @ts-expect-error amount is a number
        payloads: { AUTHORIZE: [{ amount: "1" }] },
      });
      exploreMachine(paymentMachine, {
        // @ts-expect-error LOST is not a state of the machine
        start: [{ state: "LOST", ctx: { attempts: 0, amount: 0 } }],
        payloads: { AUTHORIZE: [{ amount: 1 }] },
      });
    };
    expectTypeOf(check).toBeFunction();
  });

  it("FSM-35 AC14: verifyMachine with explore returns the exploration, without it does not", () => {
    const withExplore = verifyMachine(paymentMachine, {
      explore: {
        start: [{ ctx: { attempts: 0, amount: 0 } }],
        payloads: { AUTHORIZE: [{ amount: 1 }] },
      },
    });
    expectTypeOf(withExplore.exploration).toEqualTypeOf<Exploration<typeof paymentMachine>>();
    const without = verifyMachine(paymentMachine);
    expectTypeOf(without).not.toHaveProperty("exploration");
  });

  it("FSM-35 AC2: an issue narrows by its kind", () => {
    const narrow = (issue: ExploreIssue<typeof paymentMachine>) => {
      if (issue.kind === "DEADLOCK") {
        expectTypeOf(issue.state).toEqualTypeOf<"PENDING" | "AUTHORIZED" | "CAPTURED" | "FAILED">();
        expectTypeOf(issue.refused).toEqualTypeOf<readonly string[]>();
      }
      if (issue.kind === "FAULT") {
        expectTypeOf(issue.reason).toEqualTypeOf<"GUARD_FAULT" | "UPDATE_FAULT">();
      }
    };
    expectTypeOf(narrow).toBeFunction();
  });
});
