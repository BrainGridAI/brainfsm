/**
 * Worked examples for the transition diagnostics and effect intents of `brainfsm` 0.2.0.
 *
 * Each `// #region <name>` block is copied word for word into docs/api.md under
 * `<!-- example: <name> -->`, and tests/unit/docs-examples.test.ts runs this file and checks each
 * result against the value the docs print. Apps import from "@braingrid/brainfsm" and
 * "@braingrid/brainfsm/runner"; this file imports the sources so the tests run this tree.
 */
import {
  context,
  defineMachine,
  GuardFaultError,
  MissingPayloadError,
  payload,
  UnknownEventError,
  UnknownStateError,
} from "../../src/index.js";
import { inspectGraph } from "../../src/mermaid/index.js";
import { createRunner } from "../../src/runner/index.js";

interface Payment {
  readonly method: "card" | "invoice";
  readonly authorization?: "approved" | "declined" | "unavailable";
}

interface Order {
  readonly orderId: string;
  readonly creditApproved: boolean;
}

type OrderState = "PLACED" | "PAID" | "CANCELLED";

/** Asks the card service; throws when the service cannot answer. */
const cardApproved = (payment: Payment): boolean => {
  if (payment.authorization === "unavailable") throw new Error("card service down");
  return payment.authorization === "approved";
};

// #region order machine
export const orderMachine = defineMachine({
  name: "order",
  context: context<Order>(),
  events: { PAY: payload<Payment>(), CANCEL: null },
  initial: "PLACED",
  terminal: ["CANCELLED"],
  transitions: {
    PLACED: {
      PAY: [
        {
          id: "card",
          to: "PAID",
          guard: ({ payload: p }) => p.method === "card" && cardApproved(p),
          effects: [{ type: "SEND_RECEIPT", data: { template: "receipt" } }],
        },
        {
          id: "invoice",
          to: "PAID",
          guard: ({ ctx, payload: p }) => p.method === "invoice" && ctx.creditApproved,
          effects: [{ type: "SEND_RECEIPT", data: { template: "invoice" } }],
        },
      ],
      CANCEL: [{ to: "CANCELLED" }],
    },
    PAID: { CANCEL: [{ to: "CANCELLED", effects: ["REFUND"] }] },
    CANCELLED: {},
  },
});
// #endregion

const order: Order = { orderId: "order-17", creditApproved: false };

// #region rule on success
export const paid = orderMachine.transition("PLACED", "PAY", order, {
  method: "card",
  authorization: "approved",
});
// paid: { ok: true, to: "PAID", rule: "PLACED:PAY:card", ... }
// #endregion

// #region refused
export const declined = orderMachine.transition("PLACED", "PAY", order, {
  method: "card",
  authorization: "declined",
});
// declined: { ok: false, reason: "GUARD_BLOCKED", refused: ["PLACED:PAY:card", "PLACED:PAY:invoice"] }
// #endregion

// #region GUARD_FAULT
export const fault = orderMachine.transition("PLACED", "PAY", order, {
  method: "card",
  authorization: "unavailable",
});
// fault: { ok: false, reason: "GUARD_FAULT", rule: "PLACED:PAY:card", branch: 0, cause: Error("card service down") }
// The invoice branch did not run: a fault is never a refusal.
// #endregion

// #region MISSING_PAYLOAD
const body: { payment?: Payment } = JSON.parse("{}");
export const missing = orderMachine.transition("PLACED", "PAY", order, body.payment as Payment);
// missing: { ok: false, reason: "MISSING_PAYLOAD" }, and no guard ran
// #endregion

// #region UNKNOWN_STATE
const storedRow = { status: "LOST" };
export const unknownState = orderMachine.transition(
  storedRow.status as OrderState,
  "CANCEL",
  order,
);
// unknownState: { ok: false, reason: "UNKNOWN_STATE", from: "LOST" }
// #endregion

// #region UNKNOWN_EVENT
const requested = "REFUND_ALL";
export const unknownEvent = orderMachine.transition("PLACED", requested as "CANCEL", order);
// unknownEvent: { ok: false, reason: "UNKNOWN_EVENT", event: "REFUND_ALL" }
// #endregion

// #region intents
export const intents = paid.ok ? paid.intents : [];
// intents: [{ type: "SEND_RECEIPT", id: "PLACED:PAY:card#0", data: { template: "receipt" } }]
// #endregion

// #region error classes
const errorName = (call: () => unknown): string => {
  try {
    call();
    return "none";
  } catch (err) {
    return err instanceof Error ? err.name : "unknown";
  }
};
export const assertErrors = [
  errorName(() =>
    orderMachine.assert("PLACED", "PAY", order, { method: "card", authorization: "unavailable" }),
  ),
  errorName(() => orderMachine.assert("PLACED", "PAY", order, body.payment as Payment)),
  errorName(() => orderMachine.assert(storedRow.status as OrderState, "CANCEL", order)),
  errorName(() => orderMachine.assert("PLACED", requested as "CANCEL", order)),
];
// assertErrors: ["GuardFaultError", "MissingPayloadError", "UnknownStateError", "UnknownEventError"]
// #endregion

// #region inspectGraph rule
export const paidByCard = inspectGraph(orderMachine).edges.find(
  (edge) => edge.from === "PLACED" && edge.to === "PAID" && edge.event === "PAY",
);
// paidByCard: { from: "PLACED", to: "PAID", event: "PAY", rule: "PLACED:PAY:card", ... }
// #endregion

/** A row is found by its tenant and its order id, never by the order id alone. */
interface OrderKey {
  readonly tenantId: string;
  readonly orderId: string;
}
const rowId = (key: OrderKey) => JSON.stringify([key.tenantId, key.orderId]);

/** The order rows and their outbox, kept in memory in place of a database for this example. */
const db = {
  orders: new Map([
    [
      rowId({ tenantId: "kernos", orderId: "order-17" }),
      { status: "PLACED" as OrderState, version: 3, order },
    ],
  ]),
  outbox: new Map<string, { type: string; id: string; data?: unknown }>(),
};

// #region intents in compareAndSet
const adapter = {
  async load(key: OrderKey) {
    const row = db.orders.get(rowId(key));
    return row ? { state: row.status, ctx: row.order, token: String(row.version), row } : null;
  },
  async compareAndSet(input: {
    key: OrderKey;
    from: OrderState;
    to: OrderState;
    token: string | undefined;
    intents: readonly { type: string; id: string; data?: unknown }[];
  }) {
    // One transaction: the status write and the outbox rows commit together, or neither does.
    const row = db.orders.get(rowId(input.key));
    if (!row || row.status !== input.from || String(row.version) !== input.token) {
      return { applied: false as const };
    }
    const next = { ...row, status: input.to, version: row.version + 1 };
    db.orders.set(rowId(input.key), next);
    for (const intent of input.intents) {
      // The same key for each delivery of one commit: an injective encoding of the whole tuple,
      // machine name and tenant included.
      const { tenantId, orderId } = input.key;
      const outboxKey = [orderMachine.name, tenantId, orderId, input.token, intent.id];
      db.outbox.set(JSON.stringify(outboxKey), intent);
    }
    return { applied: true as const, row: next };
  },
};
// outbox key: ["order","kernos","order-17","3","PLACED:PAY:card#0"]
// #endregion

// #region handler intent and token
export const receipts: { intentId: string; token: string | undefined }[] = [];
const runner = createRunner(orderMachine, {
  adapter,
  effects: {
    SEND_RECEIPT: ({ intent, token }) => {
      receipts.push({ intentId: intent.id, token });
    },
    REFUND: () => {},
  },
});
// After the dispatch below: receipts [{ intentId: "PLACED:PAY:card#0", token: "3" }]
// #endregion

// #region dispatch rule and intents
export const dispatched = await runner.dispatch(
  { tenantId: "kernos", orderId: "order-17" },
  "PAY",
  {
    payload: { method: "card", authorization: "approved" },
  },
);
// dispatched: { ok: true, to: "PAID", rule: "PLACED:PAY:card", intents: [{ type: "SEND_RECEIPT", ... }] }
// #endregion

export const outboxKeys = [...db.outbox.keys()];

db.orders.set(rowId({ tenantId: "kernos", orderId: "order-18" }), {
  status: "PLACED",
  version: 1,
  order: { ...order, orderId: "order-18" },
});

// #region dispatch refused
export const dispatchDeclined = await runner.dispatch(
  { tenantId: "kernos", orderId: "order-18" },
  "PAY",
  {
    payload: { method: "card", authorization: "declined" },
  },
);
// dispatchDeclined: { ok: false, reason: "GUARD_BLOCKED", refused: ["PLACED:PAY:card", "PLACED:PAY:invoice"] }
// #endregion

export const errorClasses = {
  GuardFaultError,
  MissingPayloadError,
  UnknownStateError,
  UnknownEventError,
};
