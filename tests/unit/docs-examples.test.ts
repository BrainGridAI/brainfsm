import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const EXAMPLES_FILE = "docs/examples/order-workflow.ts";
const DOCS_FILE = "docs/api.md";

/** The 13 worked examples of FSM-10 R11, one per new public API. */
const EXAMPLE_NAMES = [
  "rule on success",
  "refused",
  "GUARD_FAULT",
  "MISSING_PAYLOAD",
  "UNKNOWN_STATE",
  "UNKNOWN_EVENT",
  "intents",
  "handler intent and token",
  "intents in compareAndSet",
  "error classes",
  "inspectGraph rule",
  "dispatch rule and intents",
  "dispatch refused",
] as const;

/** Each `// #region <name>` ... `// #endregion` of the source, or a problem line. */
const readRegions = (source: string) => {
  const regions = new Map<string, string[]>();
  const problems: string[] = [];
  let open: { name: string; lines: string[] } | null = null;
  for (const line of source.split("\n")) {
    const start = /^\/\/ #region (.+)$/.exec(line);
    if (start) {
      if (open) problems.push(`"${open.name}" is unpaired`);
      open = { name: start[1] as string, lines: [] };
      continue;
    }
    if (line === "// #endregion") {
      if (!open) {
        problems.push("an #endregion has no #region");
        continue;
      }
      regions.set(open.name, [...(regions.get(open.name) ?? []), open.lines.join("\n")]);
      open = null;
      continue;
    }
    open?.lines.push(line);
  }
  if (open) problems.push(`"${open.name}" is unpaired`);
  return { regions, problems };
};

/** Each `<!-- example: <name> -->` block of the docs: the fenced ts code that follows it. */
const readDocBlocks = (docs: string) => {
  const blocks = new Map<string, string[]>();
  const re = /<!-- example: (.+?) -->\n+```ts\n([\s\S]*?)\n```(?=\n|$)/g;
  for (const m of docs.matchAll(re)) {
    const name = m[1] as string;
    blocks.set(name, [...(blocks.get(name) ?? []), m[2] as string]);
  }
  return blocks;
};

/** Problems where the docs and the example source disagree, by example name. */
const compareExamples = (source: string, docs: string, names: readonly string[]): string[] => {
  const { regions, problems } = readRegions(source);
  const blocks = readDocBlocks(docs);
  for (const name of names) {
    const r = regions.get(name) ?? [];
    const b = blocks.get(name) ?? [];
    if (r.length === 0 || b.length === 0) problems.push(`"${name}" is missing`);
    else if (r.length > 1 || b.length > 1) problems.push(`"${name}" is duplicated`);
    else if (r[0] !== b[0]) problems.push(`"${name}" is different`);
  }
  return problems;
};

const source = readFileSync(join(ROOT, EXAMPLES_FILE), "utf8");
const docs = readFileSync(join(ROOT, DOCS_FILE), "utf8");

describe("FSM-10 R11: each docs code block of a new API equals its example source", () => {
  it("FSM-10 AC24.1: each of the 13 names has one block equal to its one region", () => {
    expect(compareExamples(source, docs, EXAMPLE_NAMES)).toEqual([]);
  });

  it('FSM-10 AC24.2: deleting both markers of "refused" fails, naming it as missing', () => {
    const src = source
      .replace("// #region refused\n", "")
      .replace(/(\/\/ declined: .*\n)\/\/ #endregion\n/, "$1");
    const doc = docs.replace("<!-- example: refused -->", "");
    expect(compareExamples(src, doc, EXAMPLE_NAMES)).toContain('"refused" is missing');
  });

  it('FSM-10 AC24.3: a second region "intents" fails, naming it as duplicated', () => {
    const src = `${source}\n// #region intents\nconst again = 1;\n// #endregion\n`;
    expect(compareExamples(src, docs, EXAMPLE_NAMES)).toContain('"intents" is duplicated');
  });

  it('FSM-10 AC24.4: a region "rule on success" with no #endregion fails, naming it as unpaired', () => {
    const src = source.replace(/(\/\/ paid: .*\n)\/\/ #endregion\n/, "$1");
    expect(compareExamples(src, docs, EXAMPLE_NAMES)).toContain('"rule on success" is unpaired');
  });

  it('FSM-10 AC24.5: one changed line of the "GUARD_FAULT" block fails, naming it as different', () => {
    const doc = docs.replace('authorization: "unavailable",', 'authorization: "down",');
    expect(doc).not.toBe(docs);
    expect(compareExamples(source, doc, EXAMPLE_NAMES)).toEqual(['"GUARD_FAULT" is different']);
  });
});

describe("FSM-10 R11: each docs example runs and gives the result the docs state", async () => {
  const ex = await import("../../docs/examples/order-workflow.js");

  it('FSM-10 AC23.1: rule on success gives ok, to "PAID", rule "PLACED:PAY:card"', () => {
    expect(ex.paid).toMatchObject({ ok: true, to: "PAID", rule: "PLACED:PAY:card" });
  });

  it("FSM-10 AC23.2: refused gives GUARD_BLOCKED with both rules", () => {
    expect(ex.declined).toMatchObject({
      ok: false,
      reason: "GUARD_BLOCKED",
      refused: ["PLACED:PAY:card", "PLACED:PAY:invoice"],
    });
  });

  it('FSM-10 AC23.3: GUARD_FAULT gives rule "PLACED:PAY:card", branch 0, cause "card service down"', () => {
    expect(ex.fault).toMatchObject({
      ok: false,
      reason: "GUARD_FAULT",
      rule: "PLACED:PAY:card",
      branch: 0,
    });
    const cause =
      ex.fault.ok === false && ex.fault.reason === "GUARD_FAULT" ? ex.fault.cause : null;
    expect((cause as Error).message).toBe("card service down");
  });

  it("FSM-10 AC23.4: MISSING_PAYLOAD for PAY with no payment", () => {
    expect(ex.missing).toMatchObject({ ok: false, reason: "MISSING_PAYLOAD", event: "PAY" });
  });

  it('FSM-10 AC23.5: UNKNOWN_STATE for the stored status "LOST"', () => {
    expect(ex.unknownState).toMatchObject({ ok: false, reason: "UNKNOWN_STATE", from: "LOST" });
  });

  it('FSM-10 AC23.6: UNKNOWN_EVENT for "REFUND_ALL"', () => {
    expect(ex.unknownEvent).toMatchObject({
      ok: false,
      reason: "UNKNOWN_EVENT",
      event: "REFUND_ALL",
    });
  });

  it("FSM-10 AC23.7: intents hold the receipt intent with its id and data", () => {
    expect(ex.intents).toEqual([
      { type: "SEND_RECEIPT", id: "PLACED:PAY:card#0", data: { template: "receipt" } },
    ]);
  });

  it('FSM-10 AC23.8: the SEND_RECEIPT handler gets intent id "PLACED:PAY:card#0" and token "3"', () => {
    expect(ex.receipts).toEqual([{ intentId: "PLACED:PAY:card#0", token: "3" }]);
  });

  it("FSM-10 AC23.9: the outbox row key is the JSON array of the tuple", () => {
    expect(ex.outboxKeys).toEqual(['["order","kernos","order-17","3","PLACED:PAY:card#0"]']);
  });

  it("FSM-10 AC23.10: assert throws the four new error classes", () => {
    expect(ex.assertErrors).toEqual([
      "GuardFaultError",
      "MissingPayloadError",
      "UnknownStateError",
      "UnknownEventError",
    ]);
  });

  it('FSM-10 AC23.11: the edge PLACED to PAID on PAY carries rule "PLACED:PAY:card"', () => {
    expect(ex.paidByCard).toMatchObject({
      from: "PLACED",
      to: "PAID",
      event: "PAY",
      rule: "PLACED:PAY:card",
    });
  });

  it("FSM-10 AC23.12: dispatch of PAY on order-17 is ok with the rule and its intents", () => {
    expect(ex.dispatched).toMatchObject({
      ok: true,
      to: "PAID",
      rule: "PLACED:PAY:card",
      intents: [{ type: "SEND_RECEIPT", id: "PLACED:PAY:card#0", data: { template: "receipt" } }],
    });
  });

  it("FSM-10 AC23.13: dispatch of PAY with a declined card gives GUARD_BLOCKED with both rules", () => {
    expect(ex.dispatchDeclined).toMatchObject({
      ok: false,
      reason: "GUARD_BLOCKED",
      refused: ["PLACED:PAY:card", "PLACED:PAY:invoice"],
    });
  });
});

const PAYMENT_FILE = "docs/examples/payment-retry.ts";
/** The worked examples of FSM-27 R13 for context updates, one per new API. */
const PAYMENT_EXAMPLES = [
  "payment machine",
  "update and nextCtx",
  "update faults",
  "nextCtx in compareAndSet",
  "replay",
] as const;

describe("FSM-27 R13: each docs block of a context update equals its example source", () => {
  it("FSM-27 AC19.1: each payment example has one block equal to its one region", () => {
    const paymentSource = readFileSync(join(ROOT, PAYMENT_FILE), "utf8");
    expect(compareExamples(paymentSource, docs, PAYMENT_EXAMPLES)).toEqual([]);
  });
});

describe("FSM-27 R13: each payment example runs and gives the result the docs state", async () => {
  const ex = await import("../../docs/examples/payment-retry.js");

  it("FSM-27 AC19.1: DECLINE retries with nextCtx { attempts: 1, amount: 0 }", () => {
    expect(ex.retried).toMatchObject({
      ok: true,
      to: "PENDING",
      rule: "PENDING:DECLINE:retry",
      nextCtx: { attempts: 1, amount: 0 },
    });
    expect(ex.gaveUp).toMatchObject({ ok: true, to: "FAILED", rule: "PENDING:DECLINE:give-up" });
    expect("nextCtx" in ex.gaveUp).toBe(false);
  });

  it("FSM-27 AC19.1: an update that throws is UPDATE_FAULT, and assert throws UpdateFaultError", () => {
    expect(ex.updateFault).toMatchObject({
      ok: false,
      reason: "UPDATE_FAULT",
      rule: "PENDING:DECLINE:retry",
      branch: 0,
    });
    const cause =
      ex.updateFault.ok === false && ex.updateFault.reason === "UPDATE_FAULT"
        ? ex.updateFault.cause
        : null;
    expect((cause as Error).message).toBe("rate service down");
    expect(ex.assertThrew).toBe(true);
  });

  it("FSM-27 AC19.1: the adapter writes nextCtx, and dispatch returns it", () => {
    expect(ex.authorized).toMatchObject({
      ok: true,
      to: "AUTHORIZED",
      nextCtx: { attempts: 0, amount: 4200 },
    });
    expect(ex.storedPayment).toEqual({ attempts: 0, amount: 4200 });
  });

  it("FSM-27 AC19.1: the stored events rebuild CAPTURED, and CAPTURE in PENDING stops at 1", () => {
    expect(ex.rebuilt).toMatchObject({
      ok: true,
      state: "CAPTURED",
      ctx: { attempts: 1, amount: 4200 },
    });
    expect(ex.rebuilt.steps).toHaveLength(3);
    expect(ex.stopped).toMatchObject({
      ok: false,
      at: 1,
      failure: { reason: "NO_TRANSITION" },
      state: "PENDING",
      ctx: { attempts: 1, amount: 0 },
    });
  });
});

const ORDER_CANCEL_FILE = "docs/examples/order-cancel-all.ts";
/** The worked examples of FSM-27 R13 for transitionAll. */
const ORDER_CANCEL_EXAMPLES = ["order and line machines", "cancel all or none"] as const;

describe("FSM-27 R13: each docs block of transitionAll equals its example source", () => {
  it("FSM-27 AC19.2: each order-cancel example has one block equal to its one region", () => {
    const orderSource = readFileSync(join(ROOT, ORDER_CANCEL_FILE), "utf8");
    expect(compareExamples(orderSource, docs, ORDER_CANCEL_EXAMPLES)).toEqual([]);
  });

  it("FSM-27 AC19.2: the example cancels kernos:o-1 and both lines in one commit", async () => {
    const ex = await import("../../docs/examples/order-cancel-all.js");
    const store = ex.createStore([
      { tenantId: "kernos", id: "o-1", status: "OPEN", version: 1 },
      { tenantId: "kernos", id: "l-1", status: "PICKING", version: 1, orderId: "o-1" },
      { tenantId: "kernos", id: "l-2", status: "PICKING", version: 1, orderId: "o-1" },
    ]);
    expect(ex.cancelOrder(store, "kernos", "o-1")).toMatchObject({ ok: true });
    expect(store.commits()).toBe(1);
    expect(["o-1", "l-1", "l-2"].map((id) => store.read("kernos", id)?.status)).toEqual([
      "CANCELLED",
      "CANCELLED",
      "CANCELLED",
    ]);
  });
});

const DEADLINE_FILE = "docs/examples/document-deadline.ts";
/** The worked examples of FSM-27 R13 for deadlines. */
const DEADLINE_EXAMPLES = ["document deadline", "fire a due deadline"] as const;

describe("FSM-27 R13: each docs block of deadlines equals its example source", async () => {
  const ex = await import("../../docs/examples/document-deadline.js");

  it("FSM-27 AC19.3: each deadline example has one block equal to its one region", () => {
    const deadlineSource = readFileSync(join(ROOT, DEADLINE_FILE), "utf8");
    expect(compareExamples(deadlineSource, docs, DEADLINE_EXAMPLES)).toEqual([]);
  });

  it("FSM-27 AC19.3: of, due and the fired deadline give the values the docs print", () => {
    expect(ex.draftDeadline).toEqual({ after: 604_800_000, send: "EXPIRE" });
    expect(ex.notYet).toBeUndefined();
    expect(ex.expire).toBe("EXPIRE");
    expect(ex.fired).toMatchObject({ ok: true, to: "EXPIRED" });
    expect(ex.staleAgain).toMatchObject({ ok: false, reason: "OWNERSHIP_LOST" });
    const row = ex.rows.get('["kernos","doc-1"]');
    expect(row).toMatchObject({ status: "EXPIRED", version: 4 });
    // The write starts the EXPIRED state, so the row keeps the time of that write (FND3).
    expect(row?.enteredAt).toBeGreaterThan(0);
  });

  it("FSM-27 AC19.3: fireDeadline checks the token it was called with, not a later change", async () => {
    ex.rows.set('["kernos","doc-2"]', { status: "DRAFT", version: 7, enteredAt: 0 });
    const observed = { status: "DRAFT" as const, version: 6, enteredAt: 0 };
    const pending = ex.fireDeadline(
      { tenantId: "kernos", documentId: "doc-2" },
      observed,
      604_800_000,
    );
    // The caller changes its object after the call starts and before the row is loaded.
    observed.version = 7;
    await expect(pending).resolves.toMatchObject({ ok: false, reason: "OWNERSHIP_LOST" });
    expect(ex.rows.get('["kernos","doc-2"]')).toEqual({
      status: "DRAFT",
      version: 7,
      enteredAt: 0,
    });
  });

  it("FSM-27 AC19.3: fireDeadline moves the row of the key it was called with, not a later change (FND27)", async () => {
    ex.rows.set('["kernos","doc-3"]', { status: "DRAFT", version: 3, enteredAt: 0 });
    ex.rows.set('["rival","doc-3"]', { status: "DRAFT", version: 3, enteredAt: 0 });
    const key = { tenantId: "kernos", documentId: "doc-3" };
    const pending = ex.fireDeadline(
      key,
      { status: "DRAFT", version: 3, enteredAt: 0 },
      604_800_000,
    );
    // The caller changes its key after the call starts and before the row is loaded.
    key.tenantId = "rival";
    await expect(pending).resolves.toMatchObject({ ok: true, to: "EXPIRED" });
    expect(ex.rows.get('["kernos","doc-3"]')).toMatchObject({ status: "EXPIRED", version: 4 });
    expect(ex.rows.get('["rival","doc-3"]')).toEqual({
      status: "DRAFT",
      version: 3,
      enteredAt: 0,
    });
  });
});

/** The APIs each example file's regions must call (FSM-27 AC19), by file. */
const EXAMPLE_APIS: Record<string, readonly RegExp[]> = {
  "docs/examples/payment-retry.ts": [
    /\bupdate: /,
    /\bnextCtx\b/,
    /"UPDATE_FAULT"/,
    /\bUpdateFaultError\b/,
    /\breplay\(/,
  ],
  "docs/examples/order-cancel-all.ts": [/\bsubject\(/, /\btransitionAll\(/],
  "docs/examples/document-deadline.ts": [/\bdeadlines\(/, /\.of\(/, /\.due\(/],
  "docs/examples/order-workflow.ts": [
    /\[orderMachine\.name, tenantId, orderId, input\.token, intent\.id\]/,
  ],
};

describe("FSM-27 R13: every new API has a worked example", () => {
  for (const [file, apis] of Object.entries(EXAMPLE_APIS)) {
    it(`FSM-27 AC19.${Object.keys(EXAMPLE_APIS).indexOf(file) + 1}: the regions of ${file} call each of its APIs, and the docs link the file`, () => {
      const { regions, problems } = readRegions(readFileSync(join(ROOT, file), "utf8"));
      expect(problems).toEqual([]);
      const text = [...regions.values()].flat().join("\n");
      for (const api of apis) expect(text, String(api)).toMatch(api);
      const name = file.replace("docs/", "./");
      if (file !== EXAMPLES_FILE) expect(docs).toContain(`(${name})`);
    });
  }
});

const EXPIRE_FILE = "docs/examples/order-expire-many.ts";
const ADAPTERS_FILE = "docs/adapters.md";

/**
 * Problems where a docs file and its example source disagree, over every name either side holds:
 * a region missing from the docs, a docs marker that names no region, and a docs marker that no
 * fenced `ts` block follows.
 */
const compareAllExamples = (source: string, doc: string): string[] => {
  const { regions, problems } = readRegions(source);
  const blocks = readDocBlocks(doc);
  const markers = [...doc.matchAll(/<!-- example: (.+?) -->/g)].map((m) => m[1] as string);
  const markerCount = new Map<string, number>();
  for (const name of markers) markerCount.set(name, (markerCount.get(name) ?? 0) + 1);
  for (const [name, count] of markerCount) {
    // Each marker needs its own block: a second marker of a name is a problem too.
    if (!blocks.has(name)) problems.push(`"${name}" has no ts block`);
    else if (count > 1) problems.push(`"${name}" has ${count} markers`);
    if (!regions.has(name)) problems.push(`"${name}" names no region`);
  }
  for (const [name, r] of regions) {
    const b = blocks.get(name) ?? [];
    if (b.length === 0) problems.push(`"${name}" is missing`);
    else if (r.length > 1 || b.length > 1) problems.push(`"${name}" is duplicated`);
    else if (r[0] !== b[0]) problems.push(`"${name}" is different`);
  }
  return problems;
};

describe("FSM-39 R2: each docs block of the set-based move equals its example source", () => {
  const expireSource = readFileSync(join(ROOT, EXPIRE_FILE), "utf8");
  const adapters = readFileSync(join(ROOT, ADAPTERS_FILE), "utf8");

  it("FSM-39 AC8: the adapter contract names the one load after the last lost write, as Pattern 1 does", () => {
    const contract = adapters.split("\n").find((l) => l.includes("If `0` rows updated")) ?? "";
    expect(contract).toContain("also after the last attempt, at `maxAttempts: 1` too");
    expect(contract).not.toContain("whenever `options.isOwned` is set");
  });

  it("FSM-39 AC4: every region of the example is in the adapters guide, and every marker names one", () => {
    expect(compareAllExamples(expireSource, adapters)).toEqual([]);
    expect(adapters).toContain("(./examples/order-expire-many.ts)");
    const { regions } = readRegions(expireSource);
    const text = [...regions.values()].flat().join("\n");
    expect(text).toMatch(/\btransitionAll\(/);
    expect(text).toMatch(/\bsubject\(/);
  });

  it("FSM-39 AC4: a region missing from the docs fails, naming it", () => {
    const doc = adapters.replace("<!-- example: order machine -->", "");
    expect(compareAllExamples(expireSource, doc)).toContain('"order machine" is missing');
  });

  it("FSM-39 AC4: a closing fence with text after the backticks fails, naming the block", () => {
    const at = adapters.indexOf("<!-- example: order machine -->");
    const close = adapters.indexOf("\n```\n", adapters.indexOf("```ts", at) + 5);
    const fence = "```";
    const doc = `${adapters.slice(0, close)}\n${fence}oops\n${adapters.slice(close + 5)}`;
    expect(compareAllExamples(expireSource, doc)).not.toEqual([]);
  });

  it("FSM-39 AC4: a second marker of an example with no block of its own fails, naming it", () => {
    const doc = `${adapters}\n<!-- example: order machine -->\n`;
    expect(compareAllExamples(expireSource, doc)).toContain('"order machine" has 2 markers');
  });

  it("FSM-39 AC4: a docs marker that names no region fails, naming it", () => {
    const doc = `${adapters}\n<!-- example: unknown sweep -->\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n`;
    expect(compareAllExamples(expireSource, doc)).toContain('"unknown sweep" names no region');
  });

  it("FSM-39 AC4: a docs marker followed by a typescript fence fails, naming it", () => {
    const doc = adapters.replace(
      "<!-- example: expire due orders -->\n\n```ts",
      "<!-- example: expire due orders -->\n\n```typescript",
    );
    expect(doc).not.toBe(adapters);
    const problems = compareAllExamples(expireSource, doc);
    expect(problems).toContain('"expire due orders" has no ts block');
  });

  it("FSM-39 AC4: one changed line of a block fails, naming it as different", () => {
    const doc = adapters.replace('message: "Order expired"', 'message: "Order gone"');
    expect(doc).not.toBe(adapters);
    expect(compareAllExamples(expireSource, doc)).toEqual(['"expire due orders" is different']);
  });
});

/** The explore examples of docs/testing.md (FSM-35 R14). */
const EXPLORE_FILE = "docs/examples/payment-explore.ts";
const EXPLORE_EXAMPLES = ["explore payment", "explore guarded", "verify with explore"] as const;

describe("FSM-35 R14: the explore example in the docs equals its source and gives the stated result", async () => {
  const testingDocs = readFileSync(join(ROOT, "docs", "testing.md"), "utf8");
  const ex = await import("../../docs/examples/payment-explore.js");

  it("FSM-35 AC18: each explore block of docs/testing.md equals its one region, and the docs link the file", () => {
    const source = readFileSync(join(ROOT, EXPLORE_FILE), "utf8");
    expect(compareExamples(source, testingDocs, EXPLORE_EXAMPLES)).toEqual([]);
    expect(testingDocs).toContain("(./examples/payment-explore.ts)");
  });

  it("FSM-35 AC18: the payment machine explores clean, over 18 configurations", () => {
    expect(ex.clean).toEqual({
      coverage: "complete",
      exact: true,
      configurations: 18,
      probes: 45,
      depth: 4,
      issues: [],
    });
  });

  it("FSM-35 AC18: the guarded copy deadlocks in AUTHORIZED, and its trace replays to GUARD_BLOCKED", () => {
    expect(
      ex.stuck.issues.filter((i) => i.kind === "DEADLOCK").map((i) => ("ctx" in i ? i.ctx : null)),
    ).toEqual([
      { attempts: 2, amount: 1 },
      { attempts: 2, amount: 4200 },
    ]);
    expect(ex.stuck.issues[0]).toMatchObject({
      kind: "DEADLOCK",
      state: "AUTHORIZED",
      ctx: { attempts: 2, amount: 1 },
      refused: ["AUTHORIZED:CAPTURE:capture"],
    });
    expect(ex.replayed).toMatchObject({
      ok: false,
      at: 3,
      failure: { reason: "GUARD_BLOCKED", refused: ["AUTHORIZED:CAPTURE:capture"] },
    });
  });

  it("FSM-35 AC18: verifyMachine with explore throws the message the docs show", () => {
    expect(ex.verifyMessage).toContain(
      '[payment] DEADLOCK in "AUTHORIZED" with {"amount":1,"attempts":2}: no input of the domain is accepted (refused: AUTHORIZED:CAPTURE:capture)\n' +
        '   start: PENDING {"amount":0,"attempts":0}\n' +
        "   1. DECLINE\n" +
        "   2. DECLINE\n" +
        '   3. AUTHORIZE {"amount":1}',
    );
  });
});

/** The generated-input recipe of docs/testing.md: fast-check in the app's own tests (FSM-39 R8). */
const GENERATED_FILE = "docs/examples/payment-generated.ts";
const GENERATED_EXAMPLES = [
  "generate events",
  "shrink a stuck payment",
  "generate the explorer's inputs",
] as const;

describe("FSM-39 R8: the fast-check recipe in the docs equals its source and gives the stated result", async () => {
  const testingDocs = readFileSync(join(ROOT, "docs", "testing.md"), "utf8");
  // The import runs the two passing properties: a counterexample would reject it.
  const ex = await import("../../docs/examples/payment-generated.js");

  it("FSM-39 AC11.1: each block of the recipe equals its one region, and the docs link the file", () => {
    const source = readFileSync(join(ROOT, GENERATED_FILE), "utf8");
    expect(compareExamples(source, testingDocs, GENERATED_EXAMPLES)).toEqual([]);
    expect(testingDocs).toContain("(./examples/payment-generated.ts)");
    expect(testingDocs).toContain("`pnpm add -D fast-check`");
  });

  it("FSM-39 AC11.2: fast-check shrinks the stuck payment to the three events the docs show", () => {
    expect(ex.shrunk).toContain("Property failed after 720 tests");
    expect(ex.shrunk).toContain(
      'Counterexample: [[{"event":"DECLINE"},{"event":"DECLINE"},{"event":"AUTHORIZE","payload":{"amount":1}}]]',
    );
    const source = readFileSync(join(ROOT, GENERATED_FILE), "utf8");
    expect(source).toContain("// shrunk: Property failed after 720 tests (seed 42)");
  });

  it("FSM-39 AC11.3: the generated histories and explorer domains pass, each search complete and exact", () => {
    // The import above ran both properties and would have rejected on a counterexample.
    expect(ex.shrunk).not.toBe("");
    const source = readFileSync(join(ROOT, GENERATED_FILE), "utf8");
    expect(source).toContain("{ numRuns: 500, seed: 42 }");
    expect(source).toContain(
      'return result.coverage === "complete" && result.exact && result.issues.length === 0;',
    );
    expect(source).toContain("{ numRuns: 50, seed: 42 }");
  });

  it("FSM-39 AC11.4, as FSM-48 D1 changed it: no runtime dependency, fast-check an optional peer that no src file loads", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
    expect(pkg.peerDependencies?.["fast-check"]).toBe("^5.0.0");
    expect(pkg.peerDependenciesMeta?.["fast-check"]?.optional).toBe(true);
    expect(pkg.devDependencies?.["fast-check"]).toBeDefined();
    // The helper takes fast-check from the caller as fc: no src file names the module in quotes.
    const quoted = /["'`]fast-check["'`]/;
    const inSrc = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((d) =>
        d.isDirectory()
          ? inSrc(join(dir, d.name))
          : quoted.test(readFileSync(join(ROOT, dir, d.name), "utf8"))
            ? [join(dir, d.name)]
            : [],
      );
    expect(inSrc("src")).toEqual([]);
  });
});

/** The helper section of docs/testing.md and its worked example (FSM-48 R5). */
const STOCK_FILE = "docs/examples/stock-generated.ts";
const STOCK_EXAMPLES = [
  "stock machine",
  "replay generated histories",
  "the shortest failing history",
  "explore generated domains",
] as const;
/** The sentences that said brainfsm has no fast-check API (FSM-48 D10). */
const STALE_PHRASES = [
  "adds no API",
  "does not depend on fast-check",
  "the published package does not use",
] as const;

describe("FSM-48 R5: the docs show what the example does", async () => {
  const testingDocs = readFileSync(join(ROOT, "docs", "testing.md"), "utf8");
  // The import runs every helper call of the example.
  const ex = await import("../../docs/examples/stock-generated.js");

  it("FSM-48 AC7.1: each docs block of the new section equals its region, and the docs link the example", () => {
    const source = readFileSync(join(ROOT, STOCK_FILE), "utf8");
    expect(compareExamples(source, testingDocs, STOCK_EXAMPLES)).toEqual([]);
    expect(testingDocs).toContain("(./examples/stock-generated.ts)");
    expect(testingDocs).toContain("## Battle-test with generated inputs");
    expect(testingDocs).toContain("`shortest: true` holds under equal plain data");
  });

  it("FSM-48 AC7.2: each printed result of the example equals the value the docs print", () => {
    const source = readFileSync(join(ROOT, STOCK_FILE), "utf8");
    expect(ex.passed).toEqual({ ok: true, runs: 200, seed: 42 });
    expect(source).toContain("// passed: { ok: true, runs: 200, seed: 42 }");
    if (ex.leaked.ok) throw new Error("the leaky stock passed");
    expect(ex.leaked.shortest).toBe(true);
    expect(source).toContain("// leaked.ok: false, leaked.shortest: true");
    expect(ex.leaked.issue).toMatchObject({
      kind: "INVARIANT",
      name: "reserved never exceeds onHand",
    });
    expect(source).toContain(
      '// leaked.issue.kind: "INVARIANT", leaked.issue.name: "reserved never exceeds onHand"',
    );
    expect(ex.leaked.issue.trace.entries).toEqual([
      { event: "RESTOCK", payload: { qty: 1 } },
      { event: "RESERVE", payload: { qty: 1 } },
      { event: "RESERVE", payload: { qty: 1 } },
    ]);
    expect(source).toContain(
      "// leaked.issue.trace.entries: RESTOCK { qty: 1 }, RESERVE { qty: 1 }, RESERVE { qty: 1 }",
    );
    expect(ex.explored).toEqual({ ok: true, runs: 30, seed: 42 });
    expect(source).toContain("// explored: { ok: true, runs: 30, seed: 42 }");
    if (ex.leakyDomain.ok) throw new Error("the leaky domain passed");
    expect(ex.leakyDomain.issue.kind).toBe("INVARIANT");
    expect(ex.leakyDomain.domain?.payloads).toEqual({
      RESTOCK: [{ qty: 1 }],
      RESERVE: [{ qty: 1 }],
    });
    expect(source).toContain(
      "// leakyDomain.domain.payloads: one RESTOCK quantity and one RESERVE quantity",
    );
  });

  it("FSM-48 AC7.3: README.md and docs/api.md each name replayGenerated and exploreGenerated", () => {
    for (const file of ["README.md", "docs/api.md"]) {
      const text = readFileSync(join(ROOT, file), "utf8");
      expect(text, file).toContain("`replayGenerated`");
      expect(text, file).toContain("`exploreGenerated`");
    }
    const api = readFileSync(join(ROOT, "docs", "api.md"), "utf8");
    expect(api).toContain("function replayGenerated<M extends AnyMachine>(");
    expect(api).toContain("function exploreGenerated<M extends AnyMachine>(");
  });

  it("FSM-48 AC7.4: no file of docs, docs/examples or changelog/entries holds a stale phrase", () => {
    const files = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? files(join(dir, d.name)) : [join(dir, d.name)],
      );
    // A released entry keeps the text it shipped with, and docs/changelog.md renders the released
    // entries only, so both are history and out of scope.
    const releases = JSON.parse(readFileSync(join(ROOT, "changelog", "releases.json"), "utf8")) as {
      entries: string[];
    }[];
    const released = new Set(
      releases.flatMap((r) => r.entries.map((e) => join("changelog", "entries", `${e}.ts`))),
    );
    const generated = new Set([join("docs", "changelog.md")]);
    // The entry of this feature stays in scope once it shipped: it never held a stale phrase.
    const own = join("changelog", "entries", "2026-12-24-03-battle-test-with-fast-check.ts");
    const scope = [...files("docs"), ...files("changelog/entries")].filter(
      (file) => file === own || (!released.has(file) && !generated.has(file)),
    );
    expect(scope).toContain(own);
    const hits = scope.flatMap((file) => {
      const text = readFileSync(join(ROOT, file), "utf8");
      return STALE_PHRASES.filter((p) => text.includes(p)).map((p) => `${file}: ${p}`);
    });
    expect(hits).toEqual([]);
  });

  it("FSM-48 AC7.5: the words guard lists the new test files and reads the new example and entry", () => {
    const words = readFileSync(
      join(ROOT, "tests", "unit", "general-purpose-words.test.ts"),
      "utf8",
    );
    for (const file of [
      "tests/unit/testing-generated.test.ts",
      "tests/unit/testing-generated-types.test.ts",
      "tests/unit/testing-generated-no-peer.test.ts",
    ]) {
      expect(words, file).toContain(`"${file}"`);
    }
    // docs/ and changelog/entries/ are guarded folders: the example and the entry are in them.
    expect(words).toContain('const GUARDED_DIRS = ["src", "docs", "changelog/entries"];');
  });
});

/** The files of FSM-35 whose copy must say "explore" and "check", and claim no more (R15). */
const PROOF_SCOPE = [
  "README.md",
  "docs/testing.md",
  "docs/api.md",
  "docs/architecture.md",
  "src/testing/analyze.ts",
  "src/testing/index.ts",
  "src/testing/scanner-rules.ts",
  "src/testing/explore.ts",
  "src/core/errors.ts",
  "docs/examples/payment-explore.ts",
  "changelog/entries/2026-12-24-01-explore-a-machine.ts",
  "tests/unit/package-surface.test.ts",
  "tests/unit/testing-explore.test.ts",
  "tests/unit/testing-explore-types.test.ts",
  "tests/unit/generated-machines.ts",
  "tests/unit/core-differential.test.ts",
  "tests/unit/explore-generated.test.ts",
  "tests/integration/testing-explore-dist.test.ts",
  "tests/unit/testing-explore-rr1.test.ts",
  "tests/unit/testing-explore-rr2.test.ts",
  "tests/unit/testing-explore-gaps.test.ts",
  "tests/unit/docs-examples.test.ts",
] as const;

describe("FSM-35 R15: the new copy says explore and check, and claims no more", () => {
  it("FSM-35 AC19: no file of the scope claims more than explore and check", () => {
    // Built from parts, so this file does not hold the words it looks for.
    const words = ["pro" + "ve", "pro" + "ves", "pro" + "ven", "pro" + "of"];
    const claim = new RegExp(`\\b(?:${words.join("|")})\\b|\\bformally\\s+verified\\b`, "i");
    const hits = PROOF_SCOPE.filter((file) => claim.test(readFileSync(join(ROOT, file), "utf8")));
    expect(hits).toEqual([]);
  });
});
