[
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1.1: protected keys from logContext join the committed line beside correlate",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 18,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1.2: a logContext field named like a runner field never replaces it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 37,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1.3: error, effect and branch from logContext are dropped where the line has none",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 66,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1.4: a logContext field wins over the correlate field of the same name",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 82,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1.5: the guard fault line carries the host fields, with error and rule from the runner",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 92,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1.6: the deferEffects registration failure line carries the host fields",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 109,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1.7: the effect failure line carries the host fields, with effect from the runner",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 125,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: a dispatch adds host fields to its log lines > FSM-39 AC1: every other line of one dispatch carries the host fields",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 147,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: two concurrent dispatches keep their own fields > FSM-39 AC3.1: interleaved dispatches of two tenants keep their own organizationId",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 274,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: two concurrent dispatches keep their own fields > FSM-39 AC3.2: a retry of one dispatch and a deferred commit of the other keep their own fields",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 304,
      column: 3,
    },
  },
  {
    name: "FSM-39 R1: two concurrent dispatches keep their own fields > FSM-39 AC3: a machine with no correlate still gets the host fields",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-log-context.test.ts",
    projectName: "integration",
    location: {
      line: 346,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.1: maxAttempts 1, no isOwned, another writer moved the row: CONFLICT",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 70,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.2: maxAttempts 1, no isOwned, another writer deleted the row: NOT_FOUND",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 91,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.3: maxAttempts 1, isOwned refuses the new row: OWNERSHIP_LOST",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 102,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.4: maxAttempts 2, every write loses: CONFLICT after 2 writes and 3 loads",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 115,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.5: the reload throws: the dispatch rejects with its error and logs Adapter failed",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 135,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.6: current null still gives NOT_FOUND with no reload",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 157,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.7: the reload gives an undeclared state: the dispatch rejects with UnknownStateError",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 168,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.7: the reload gives a snapshot with no row: TypeError, Adapter failed, and no further write",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 183,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8.8: isOwned throws on the new row: the dispatch rejects with that error",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 215,
      column: 3,
    },
  },
  {
    name: "FSM-39 R5: a lost write with no current reloads one time > FSM-39 AC8: a current snapshot still needs no reload",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/integration/runner-lost-write-reload.test.ts",
    projectName: "integration",
    location: {
      line: 231,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs code block of a new API equals its example source > FSM-10 AC24.1: each of the 13 names has one block equal to its one region",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 82,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs code block of a new API equals its example source > FSM-10 AC24.2: deleting both markers of \\"refused\\" fails, naming it as missing',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 86,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs code block of a new API equals its example source > FSM-10 AC24.3: a second region \\"intents\\" fails, naming it as duplicated',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 94,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs code block of a new API equals its example source > FSM-10 AC24.4: a region \\"rule on success\\" with no #endregion fails, naming it as unpaired',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 99,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs code block of a new API equals its example source > FSM-10 AC24.5: one changed line of the \\"GUARD_FAULT\\" block fails, naming it as different',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 104,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.1: rule on success gives ok, to \\"PAID\\", rule \\"PLACED:PAY:card\\"',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 114,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.2: refused gives GUARD_BLOCKED with both rules",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 118,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.3: GUARD_FAULT gives rule \\"PLACED:PAY:card\\", branch 0, cause \\"card service down\\"',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 126,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.4: MISSING_PAYLOAD for PAY with no payment",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 138,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.5: UNKNOWN_STATE for the stored status \\"LOST\\"',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 142,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.6: UNKNOWN_EVENT for \\"REFUND_ALL\\"',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 146,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.7: intents hold the receipt intent with its id and data",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 154,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.8: the SEND_RECEIPT handler gets intent id \\"PLACED:PAY:card#0\\" and token \\"3\\"',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 160,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.9: the outbox row key is the JSON array of the tuple",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 164,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.10: assert throws the four new error classes",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 168,
      column: 3,
    },
  },
  {
    name: 'FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.11: the edge PLACED to PAID on PAY carries rule \\"PLACED:PAY:card\\"',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 177,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.12: dispatch of PAY on order-17 is ok with the rule and its intents",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 186,
      column: 3,
    },
  },
  {
    name: "FSM-10 R11: each docs example runs and gives the result the docs state > FSM-10 AC23.13: dispatch of PAY with a declined card gives GUARD_BLOCKED with both rules",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 195,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each docs block of a context update equals its example source > FSM-27 AC19.1: each payment example has one block equal to its one region",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 215,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each payment example runs and gives the result the docs state > FSM-27 AC19.1: DECLINE retries with nextCtx { attempts: 1, amount: 0 }",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 224,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each payment example runs and gives the result the docs state > FSM-27 AC19.1: an update that throws is UPDATE_FAULT, and assert throws UpdateFaultError",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 235,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each payment example runs and gives the result the docs state > FSM-27 AC19.1: the adapter writes nextCtx, and dispatch returns it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 250,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each payment example runs and gives the result the docs state > FSM-27 AC19.1: the stored events rebuild CAPTURED, and CAPTURE in PENDING stops at 1",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 259,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each docs block of transitionAll equals its example source > FSM-27 AC19.2: each order-cancel example has one block equal to its one region",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 281,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each docs block of transitionAll equals its example source > FSM-27 AC19.2: the example cancels kernos:o-1 and both lines in one commit",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 286,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each docs block of deadlines equals its example source > FSM-27 AC19.3: each deadline example has one block equal to its one region",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 310,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each docs block of deadlines equals its example source > FSM-27 AC19.3: of, due and the fired deadline give the values the docs print",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 315,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each docs block of deadlines equals its example source > FSM-27 AC19.3: fireDeadline checks the token it was called with, not a later change",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 327,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: each docs block of deadlines equals its example source > FSM-27 AC19.3: fireDeadline moves the row of the key it was called with, not a later change (FND27)",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 345,
      column: 3,
    },
  },
  {
    name: "FSM-27 R13: every new API has a worked example > FSM-27 AC19.${Object.keys(EXAMPLE_APIS).indexOf(file) + 1}: the regions of ${file} call each of its APIs, and the docs link the file",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 384,
      column: 5,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC8: the adapter contract names the one load after the last lost write, as Pattern 1 does",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 428,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC4: every region of the example is in the adapters guide, and every marker names one",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 434,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC4: a region missing from the docs fails, naming it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 443,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC4: a closing fence with text after the backticks fails, naming the block",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 448,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC4: a second marker of an example with no block of its own fails, naming it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 456,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC4: a docs marker that names no region fails, naming it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 461,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC4: a docs marker followed by a typescript fence fails, naming it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 466,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: each docs block of the set-based move equals its example source > FSM-39 AC4: one changed line of a block fails, naming it as different",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 476,
      column: 3,
    },
  },
  {
    name: "FSM-35 R14: the explore example in the docs equals its source and gives the stated result > FSM-35 AC18: each explore block of docs/testing.md equals its one region, and the docs link the file",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 491,
      column: 3,
    },
  },
  {
    name: "FSM-35 R14: the explore example in the docs equals its source and gives the stated result > FSM-35 AC18: the payment machine explores clean, over 18 configurations",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 497,
      column: 3,
    },
  },
  {
    name: "FSM-35 R14: the explore example in the docs equals its source and gives the stated result > FSM-35 AC18: the guarded copy deadlocks in AUTHORIZED, and its trace replays to GUARD_BLOCKED",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 508,
      column: 3,
    },
  },
  {
    name: "FSM-35 R14: the explore example in the docs equals its source and gives the stated result > FSM-35 AC18: verifyMachine with explore throws the message the docs show",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 528,
      column: 3,
    },
  },
  {
    name: "FSM-35 R15: the new copy says explore and check, and claims no more > FSM-35 AC19: no file of the scope claims more than explore and check",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/docs-examples.test.ts",
    projectName: "unit",
    location: {
      line: 566,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.1: two due PENDING rows and no other writer: both move",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 70,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.2: a CONFIRMED row between two PENDING rows refuses, the others move",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 80,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.3: another writer confirms o2 before the update: only o1 moves",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 95,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.4: no due row: nothing moves, and no update runs",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 110,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.5: 500 due PENDING rows move with one update",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 119,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.5: 200,000 due PENDING rows in one group move with one update and no stack error",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 136,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.6: a CANCELLED and a CONFIRMED row both refuse, and no update runs",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 146,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.1: each effect runs after the commit",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 162,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.5: rows of one group at different versions each move with their own version",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 169,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.7: another writer changes the context of o2 and adds 1 to its version: only o1 moves",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 183,
      column: 3,
    },
  },
  {
    name: "FSM-39 R2: the set-based move moves, skips and reports the right rows > FSM-39 AC4.8: the transaction rolls back after the update: nothing moves and nothing is logged",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/flow-expire-many.test.ts",
    projectName: "unit",
    location: {
      line: 198,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.1: with no settled state, ACTIVE and PAUSED are traps",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 68,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.2: settled ACTIVE clears both traps, and the reachable states are the same",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 72,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.3: settled PAUSED clears both traps",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 80,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.4: settled ACTIVE leaves LOCKED a trap, since LOCKED reaches no end",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 84,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.5: with no terminal state, a settled B needs no edge to another state",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 90,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.6: with no terminal state and no settled state, B is a trap",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 94,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.7: an empty settled list changes nothing",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 98,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5.8: a terminal state in settled changes nothing",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 102,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5: a settled state that nothing reaches stays unreachable, and allowUnreachable still exempts it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 106,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: a settled state is a valid end > FSM-39 AC5: a settled state keeps its edges: what it reaches stays reachable",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 124,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: the settled cases the owner confirmed > FSM-39 AC5: with terminal states, the end set is terminal plus settled",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 131,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: the settled cases the owner confirmed > FSM-39 AC5: with no terminal state, a state with no exit that is not settled is still a trap",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 139,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: the settled cases the owner confirmed > FSM-39 AC5: a cycle of two settled states with no path to a terminal state passes",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 149,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: the settled cases the owner confirmed > FSM-39 AC5: the owner's example passes: A and B settled, A GO to B, END to Z, B BACK to A",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 154,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: the settled cases the owner confirmed > FSM-39 AC5: a settled state stays non-terminal: deadlines() accepts it and refuses a terminal state",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 171,
      column: 3,
    },
  },
  {
    name: 'FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC6.1: a string throws \\"settled must be an array\\"',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 182,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC6.2: an undeclared state throws, naming it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 191,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC6.3: an object entry throws InvalidMachineDefinitionError, with no call of its conversion",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 200,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC7.3: the graph check and the explorer name a null or a symbol entry the same way",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 219,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC6.2: the graph check reads the entries of settled by index, never its iterator",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 231,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC6.1: a list proxy with a length no array can have is refused, and its length is read once",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 250,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC7.4: verifyMachine refuses array options that carry explore, as analyzeMachine does",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 269,
      column: 3,
    },
  },
  {
    name: "FSM-39 R3: settled is validated as allowUnreachable is > FSM-39 AC6.3: a number throws, naming it",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 277,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.1: settled ACTIVE gives no CANNOT_FINISH issue, and PAUSED is reached",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 289,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.2: with no settled state, ACTIVE and PAUSED each give a CANNOT_FINISH issue",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 298,
      column: 3,
    },
  },
  {
    name: 'FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.3: an undeclared state throws settled state \\"NOPE\\" missing from transitions',
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 303,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.4: verifyMachine with top-level settled and explore returns with no violation and no issue",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 309,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.5: a nested settled with a top-level list throws pass settled at the top level",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 315,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.6: a nested settled with no top-level list throws pass settled at the top level",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 326,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.7: with no terminal state, settled changes no issue",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 333,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.8: the list check of the explorer refuses a getter entry, a hole and a non-array",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 338,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.8: neither entry point calls a getter entry before it refuses the list",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 353,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.4: an inherited settled list is used by neither check, as an inherited explore is not",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 367,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.5: an options variable with a nested settled does not compile",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 384,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7.9: verifyMachine reads the top-level list one time and both checks use that copy",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 391,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7: a settled state with no enabled event is still a DEADLOCK",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 409,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7: with a terminal state, a settled state whose guard refuses is a DEADLOCK and not CANNOT_FINISH",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 421,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7: with settled ACTIVE, LOCKED still gives CANNOT_FINISH, since it reaches no end",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 444,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7: a cycle of two settled states with no path to a terminal state passes",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 451,
      column: 3,
    },
  },
  {
    name: "FSM-39 R4: exploreMachine accepts settled states > FSM-39 AC7: the owner's example explores clean with A and B settled",
    file: "/Users/nico/orca/workspaces/brainfsm/stickleback/tests/unit/testing-settled.test.ts",
    projectName: "unit",
    location: {
      line: 455,
      column: 3,
    },
  },
];
