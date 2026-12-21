import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Records and reads `results-0.2.0.json` (FSM-27 R10). With `BRAINFSM_RECORD=1` a test writes its
 * section from the tree it runs on; this was run once on the 0.2.0 source before any 0.3.0 change.
 */
export const ROOT = resolve(import.meta.dirname, "..", "..");
const FIXTURE = join(ROOT, "tests", "fixtures", "results-0.2.0.json");
const RECORD = process.env.BRAINFSM_RECORD === "1";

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

/** Reads the fixture, or writes one section of it in record mode. */
export const fixtureSection = (name: string, actual: unknown): unknown => {
  const all = existsSync(FIXTURE)
    ? (JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>)
    : {};
  if (RECORD) {
    all[name] = actual;
    writeFileSync(FIXTURE, `${JSON.stringify(all, null, 1)}\n`);
  }
  return all[name];
};
