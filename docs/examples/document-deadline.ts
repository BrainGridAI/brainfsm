/**
 * Worked example for `deadlines` of `brainfsm` 0.3.0: a document draft that expires after 7 days.
 *
 * Each `// #region <name>` block is copied word for word into docs/api.md under
 * `<!-- example: <name> -->`, and the test suite runs this file. Apps import from
 * "@braingrid/brainfsm", "@braingrid/brainfsm/runner" and "@braingrid/brainfsm/flow"; this file
 * imports the sources so the tests run this tree.
 */
import { deadlines } from "../../src/flow/index.js";
import { defineMachine } from "../../src/index.js";
import { createRunner } from "../../src/runner/index.js";

// #region document deadline
export const documentMachine = defineMachine({
  name: "document",
  events: { SUBMIT: null, EXPIRE: null },
  initial: "DRAFT",
  terminal: ["SUBMITTED", "EXPIRED"],
  transitions: {
    DRAFT: { SUBMIT: [{ to: "SUBMITTED" }], EXPIRE: [{ to: "EXPIRED" }] },
    SUBMITTED: {},
    EXPIRED: {},
  },
});

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
export const documentDeadlines = deadlines(documentMachine, {
  DRAFT: { after: SEVEN_DAYS, send: "EXPIRE" },
});

export const draftDeadline = documentDeadlines.of("DRAFT");
// draftDeadline: { after: 604800000, send: "EXPIRE" }
export const notYet = documentDeadlines.due("DRAFT", 0, SEVEN_DAYS - 1);
// notYet: undefined
export const expire = documentDeadlines.due("DRAFT", 0, SEVEN_DAYS);
// expire: "EXPIRE"
// #endregion

/** A document row: its status, a version that each write adds 1 to, and when it entered it. */
export interface DocumentRow {
  readonly status: "DRAFT" | "SUBMITTED" | "EXPIRED";
  readonly version: number;
  readonly enteredAt: number;
}

/** The document rows by tenant and id, kept in memory in place of a database for this example. */
export const rows = new Map<string, DocumentRow>([
  ['["kernos","doc-1"]', { status: "DRAFT", version: 3, enteredAt: 0 }],
]);
const rowId = (key: { tenantId: string; documentId: string }) =>
  JSON.stringify([key.tenantId, key.documentId]);

// #region fire a due deadline
const runner = createRunner(documentMachine, {
  adapter: {
    async load(key: { tenantId: string; documentId: string }) {
      const row = rows.get(rowId(key));
      return row ? { state: row.status, ctx: {}, token: row.version, row } : null;
    },
    async compareAndSet(input) {
      const row = rows.get(rowId(input.key));
      if (!row || row.status !== input.from || row.version !== input.token) {
        return { applied: false as const };
      }
      // A new state starts its own deadline: keep enteredAt only when the state stays the same.
      const enteredAt = input.to === row.status ? row.enteredAt : Date.now();
      const next = { status: input.to, version: row.version + 1, enteredAt };
      rows.set(rowId(input.key), next);
      return { applied: true as const, row: next };
    },
  },
});

/** Fires the deadline of one row from the times and the token the host observed. */
export async function fireDeadline(
  key: { tenantId: string; documentId: string },
  observed: { status: "DRAFT" | "SUBMITTED" | "EXPIRED"; version: number; enteredAt: number },
  now: number,
) {
  // Copy the key and read the token once, with the times, so a later change to `key` or
  // `observed` by the caller changes nothing.
  const row = { tenantId: key.tenantId, documentId: key.documentId };
  const token = observed.version;
  const event = documentDeadlines.due(observed.status, observed.enteredAt, now);
  if (!event) return undefined;
  // Move the row only while it still holds the token the deadline was computed from: a row that
  // left the state, or left and came back, has a new token, and is not moved.
  return runner.dispatch(row, event, {
    isOwned: (snapshot) => snapshot.token !== undefined && snapshot.token === token,
  });
}

export const fired = await fireDeadline(
  { tenantId: "kernos", documentId: "doc-1" },
  { status: "DRAFT", version: 3, enteredAt: 0 },
  SEVEN_DAYS,
);
// fired: { ok: true, to: "EXPIRED", ... }
export const staleAgain = await fireDeadline(
  { tenantId: "kernos", documentId: "doc-1" },
  { status: "DRAFT", version: 3, enteredAt: 0 },
  SEVEN_DAYS,
);
// staleAgain: { ok: false, reason: "OWNERSHIP_LOST" }: the row is at token 4 now
// #endregion
