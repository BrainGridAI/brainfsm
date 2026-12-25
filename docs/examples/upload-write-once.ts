/**
 * Worked example for a write-once machine of `brainfsm` 0.4.0: an uploaded file is stored as
 * processed in one insert, with no step after it. The machine has no events, and its one state is
 * the initial state and terminal.
 *
 * Each `// #region <name>` block is copied word for word into docs/api.md under
 * `<!-- example: <name> -->`, and the test suite runs this file. Apps import the package
 * entrypoints; this file imports the sources so the tests run this tree.
 */
import { context, defineMachine } from "../../src/index.js";
import { verifyMachine } from "../../src/testing/index.js";

// #region write-once upload
export const upload = defineMachine({
  name: "upload",
  context: context<{ readonly fileId: string; readonly bytes: number }>(),
  events: {},
  initial: "PROCESSED",
  terminal: ["PROCESSED"],
  transitions: { PROCESSED: {} },
});

// The verifier passes it: no unused event, and no trap state.
export const report = verifyMachine(upload);

// Nothing can move a processed upload.
export const nextEvents = upload.validEvents("PROCESSED"); // []
export const finished = upload.isTerminal("PROCESSED"); // true
// #endregion
