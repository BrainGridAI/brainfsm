import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Records and reads `results-0.2.0.json` (FSM-27 R10). With `BRAINFSM_RECORD=1` a test writes its
 * section from the tree it runs on; this was run once on the 0.2.0 source before any 0.3.0 change.
 */
export const ROOT = resolve(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests", "fixtures", "results-0.2.0.json");
/** Read on each call, so a test can turn record mode on and off. */
const isRecording = () => process.env.BRAINFSM_RECORD === "1";

/**
 * A stable JSON form of any value: `undefined`, a function and an error get a marker, so a deep
 * comparison sees them. An error keeps its class name, code, message, cause and own enumerable
 * fields, and drops `stack`, which depends on the machine that ran it.
 */
export const encode = (v: unknown, seen = new Set<unknown>()): unknown => {
  if (v === undefined) return { $undefined: true };
  if (typeof v === "function") return { $function: true };
  if (v === null || typeof v !== "object") {
    return typeof v === "number" && !Number.isFinite(v) ? { $number: String(v) } : v;
  }
  if (seen.has(v)) return { $cycle: true };
  seen.add(v);
  try {
    if (v instanceof Error) {
      const fields: Record<string, unknown> = {};
      for (const k of Object.keys(v)) if (k !== "stack") fields[k] = encode((v as never)[k], seen);
      return { $error: v.name, message: v.message, cause: encode(v.cause, seen), fields };
    }
    if (Array.isArray(v)) return v.map((x) => encode(x, seen));
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) out[k] = encode((v as Record<string, unknown>)[k], seen);
    return out;
  } finally {
    seen.delete(v);
  }
};

/** The version that `package.json` names on the tree the tests run on. */
const treeVersion = (): unknown =>
  (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version?: unknown }).version;

/**
 * Reads the fixture, or writes one section of it in record mode. Record mode runs only on a tree
 * whose `package.json` names `0.2.0`: on any other tree it would write that tree's output over
 * the 0.2.0 baseline, and each comparison would check the output against itself.
 */
export const fixtureSection = (name: string, actual: unknown): unknown => {
  const all = existsSync(FIXTURE)
    ? (JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>)
    : {};
  if (isRecording()) {
    // Read from the tree itself: no caller can name the version it records on.
    const version = treeVersion();
    if (version !== "0.2.0") {
      throw new Error(
        `BRAINFSM_RECORD=1 records results-0.2.0.json only on the 0.2.0 tree, not on ${String(version)}`,
      );
    }
    all[name] = actual;
    writeFileSync(FIXTURE, `${JSON.stringify(all, null, 1)}\n`);
  }
  return all[name];
};
