import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const VIRTUAL_DIR = join(ROOT, "tests", "unit", "__context_update_types__");

/** The plan's payment machine, its context type and a runner, as each snippet starts. */
const PRELUDE = `
import { context, defineMachine, payload } from "${ROOT}/src/index.js";
import { replay } from "${ROOT}/src/flow/index.js";
import { createRunner } from "${ROOT}/src/runner/index.js";

type Payment = { attempts: number; amount: number };
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const expectType = <T extends true>(_: T) => _;

const payment = defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: { AUTHORIZE: payload<{ amount: number }>(), DECLINE: null, CAPTURE: null, TIMEOUT: null },
  initial: "PENDING",
  terminal: ["CAPTURED", "FAILED"],
  transitions: {
    PENDING: {
      AUTHORIZE: [
        { id: "authorize", to: "AUTHORIZED", update: ({ ctx, payload: p }) => ({ ...ctx, amount: p.amount }), effects: ["NOTIFY"] },
      ],
      DECLINE: [
        { id: "retry", to: "PENDING", guard: ({ ctx }) => ctx.attempts < 2, update: ({ ctx }) => ({ ...ctx, attempts: ctx.attempts + 1 }) },
        { id: "give-up", to: "FAILED" },
      ],
      TIMEOUT: [{ to: "FAILED" }],
    },
    AUTHORIZED: { CAPTURE: [{ to: "CAPTURED", effects: ["RECEIPT"] }] },
    CAPTURED: {},
    FAILED: {},
  },
});
const ctx: Payment = { attempts: 0, amount: 0 };
const start = { state: "PENDING" as const, ctx };
const runner = createRunner(payment, {
  adapter: {
    load: async (_key: string) => ({ state: "PENDING" as const, ctx, token: 1, row: {} }),
    compareAndSet: async () => ({ applied: true as const, row: {} }),
  },
  effects: { NOTIFY: () => {}, RECEIPT: () => {} },
});
export { expectType, payment, replay, runner, start };
`;

/** The diagnostics of one snippet compiled after the prelude, as "<line>: <message>". */
const compile = (snippet: string): string[] => {
  const file = join(VIRTUAL_DIR, "snippet.ts");
  const text = `${PRELUDE}\n${snippet}\n`;
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2022.d.ts"],
    types: [],
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) =>
    resolve(name) === file
      ? ts.createSourceFile(name, text, version, true)
      : getSourceFile(name, version, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => resolve(name) === file || fileExists(name);
  const program = ts.createProgram([file], options, host);
  const preludeLines = PRELUDE.split("\n").length;
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file && resolve(d.file.fileName) === file)
    .map((d) => {
      const { line } = (d.file as ts.SourceFile).getLineAndCharacterOfPosition(d.start ?? 0);
      return `${line + 1 - preludeLines}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`;
    });
};

describe("FSM-27 R1: the next context has the machine's context type", () => {
  it("FSM-27 AC21.0: the prelude itself compiles", { timeout: 60_000 }, () => {
    expect(compile("")).toEqual([]);
    // A control: a wrong expected type must fail, so a passing check means the type is right.
    const wrong = compile(
      'const w = payment.assert("PENDING", "DECLINE", start.ctx);\nexpectType<Equal<typeof w.nextCtx, string>>(true);',
    );
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toMatch(/^2: /);
  });

  it("FSM-27 AC21.1: transition(...).nextCtx?.attempts is the context type", {
    timeout: 60_000,
  }, () => {
    const snippet = `
const r = payment.transition("PENDING", "DECLINE", start.ctx);
if (r.ok) {
  expectType<Equal<typeof r.nextCtx, Payment | undefined>>(true);
  expectType<Equal<typeof r.nextCtx extends infer N ? N extends Payment ? N["attempts"] : never : never, number>>(true);
}`;
    expect(compile(snippet)).toEqual([]);
  });

  it('FSM-27 AC21.2: an update that returns { attempts: "one" } fails with a type error on the update', {
    timeout: 60_000,
  }, () => {
    const snippet = `
defineMachine({
  name: "payment",
  context: context<Payment>(),
  events: { DECLINE: null },
  initial: "PENDING",
  transitions: {
    PENDING: { DECLINE: [{ to: "PENDING", update: ({ ctx }) => ({ ...ctx, attempts: "one" }) }] },
  },
});`;
    const problems = compile(snippet);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join("\n")).toMatch(/attempts/);
    expect(problems.every((p) => p.startsWith("8:"))).toBe(true);
  });

  it("FSM-27 AC21.3: replay(payment, start, entries).ctx.amount is the context type", {
    timeout: 60_000,
  }, () => {
    const snippet = `
const result = replay(payment, start, [{ event: "DECLINE" }, { event: "AUTHORIZE", payload: { amount: 4200 } }]);
expectType<Equal<typeof result.ctx, Payment>>(true);
expectType<Equal<typeof result.ctx.amount, number>>(true);
// @ts-expect-error AUTHORIZE needs its payload
replay(payment, start, [{ event: "AUTHORIZE" }]);
// @ts-expect-error REFUND is not an event of payment
replay(payment, start, [{ event: "REFUND" }]);`;
    expect(compile(snippet)).toEqual([]);
  });

  it("FSM-27 AC21.4: assert(...).nextCtx?.attempts is the context type", {
    timeout: 60_000,
  }, () => {
    const snippet = `
const s = payment.assert("PENDING", "DECLINE", start.ctx);
expectType<Equal<typeof s.nextCtx, Payment | undefined>>(true);`;
    expect(compile(snippet)).toEqual([]);
  });

  it("FSM-27 AC21.5: a dispatch success has nextCtx of the context type", {
    timeout: 60_000,
  }, () => {
    const snippet = `
async function check() {
  const d = await runner.dispatch("kernos:pay-1", "DECLINE");
  if (d.ok) {
    expectType<Equal<typeof d.nextCtx, Payment>>(true);
    const attempts: number = d.nextCtx.attempts;
    return attempts;
  }
  return 0;
}
void check;`;
    expect(compile(snippet)).toEqual([]);
  });
});
