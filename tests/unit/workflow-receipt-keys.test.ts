import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
/** The npm package name, read from package.json, that the recipe imports. */
const PACKAGE = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string })
  .name;

interface Receipt {
  stepId: string;
  version: number;
  effects: readonly string[];
  token?: string;
  intentIds?: readonly string[];
  machine?: string;
}

type ExecuteSteps = (
  step: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> },
  adapter: unknown,
  key: { tenantId: string; id: string },
  leaseToken: number,
) => Promise<void>;

/** Builds the durable-workflow recipe of docs/adapters.md against this tree's sources. */
const loadRecipe = (): ExecuteSteps => {
  const adapters = readFileSync(join(ROOT, "docs", "adapters.md"), "utf8");
  const source = /```ts snippet="adapter-workflow"\n([\s\S]*?)```/.exec(adapters)?.[1];
  if (!source) throw new Error('docs/adapters.md has no snippet "adapter-workflow"');
  const out = buildSync({
    stdin: {
      contents: source
        .replace(`from "${PACKAGE}"`, 'from "./src/index.ts"')
        .replace(`from "${PACKAGE}/runner"`, 'from "./src/runner/index.ts"'),
      resolveDir: ROOT,
      sourcefile: "adapter-workflow-recipe.ts",
      loader: "ts",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
  });
  const mod = { exports: {} as { executeWorkflowSteps: ExecuteSteps } };
  new Function("require", "module", "exports", out.outputFiles[0]?.text ?? "")(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports.executeWorkflowSteps;
};

/** Replays the effect steps of one stored receipt and returns the key each effect step sent. */
const replayReceipt = async (receipt: Receipt) => {
  const row = {
    id: "run-1",
    tenantId: "t-1",
    status: "RUNNING",
    version: 1,
    leaseToken: 7,
    lastReceipt: receipt,
  };
  let writes = 0;
  const adapter = {
    load: async () => ({ state: row.status, ctx: row, token: row.version, row }),
    compareAndSet: async () => {
      writes += 1;
      return { applied: false };
    },
  };
  const sent: string[] = [];
  const step = {
    run: async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
      const out = await fn();
      if (id.startsWith("effect-")) sent.push(String(out));
      return out;
    },
  };
  await loadRecipe()(step, adapter, { tenantId: "t-1", id: "run-1" }, 7);
  return { sent, writes };
};

describe("FSM-27 RR4 fixes: each stored receipt replays with the key of the recipe that stored it", () => {
  const base = { stepId: "cas-queued-to-running", version: 1, effects: ["EMIT_STARTED"] };

  it("FSM-27 AC19: a 0.3.0 receipt keys its effect on the machine name (FND28, FND51)", async () => {
    const out = await replayReceipt({
      ...base,
      token: "0",
      intentIds: ["QUEUED:START:0#0"],
      machine: "workflowEntity",
    });
    expect(out).toEqual({
      sent: [JSON.stringify(["workflowEntity", "t-1", "run-1", "0", "QUEUED:START:0#0"])],
      writes: 0,
    });
  });

  it("FSM-27 AC19: a 0.2.x receipt keeps the 0.2.x key, so the effect is not sent twice (FND28, FND51)", async () => {
    const out = await replayReceipt({ ...base, token: "0", intentIds: ["QUEUED:START:0#0"] });
    expect(out).toEqual({
      sent: [JSON.stringify(["t-1", "run-1", "0", "QUEUED:START:0#0"])],
      writes: 0,
    });
  });

  it("FSM-27 AC19: a 0.1.x receipt keeps the 0.1.x key (FND51)", async () => {
    const out = await replayReceipt(base);
    expect(out).toEqual({ sent: ["run-1:EMIT_STARTED:1"], writes: 0 });
  });
});
