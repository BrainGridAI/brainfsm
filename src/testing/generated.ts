/**
 * Generated inputs for a machine: the developer's fast-check makes the event histories or the
 * explorer domains, and `replay` or `exploreMachine` runs each case. This file never loads
 * fast-check: the caller passes its namespace as `fc`, and the types below read it by shape.
 */
import type { AnyMachine, MachineCtx, MachineEvent, MachineState } from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";
import { type ReplayEntry, replay } from "../flow/replay.js";
import {
  checkBounds,
  type ExploreIssue,
  type ExploreOptions,
  type ExplorePoint,
  type ExploreTrace,
  exploreMachine,
  formatPayload,
  formOf,
  type PayloadDomain,
} from "./explore.js";

const freeze = Object.freeze;
const hasOwn = Object.hasOwn;
const ownKeys = Reflect.ownKeys;
const getProto = Object.getPrototypeOf;
const isArray = Array.isArray;
const isSafeInteger = Number.isSafeInteger;
const OBJECT_PROTO = Object.prototype;

/** A fast-check arbitrary, read by shape: `generate`, `shrink` and a typed `map`. */
export interface ArbitraryLike<T> {
  readonly generate: (...args: never[]) => unknown;
  readonly shrink: (...args: never[]) => unknown;
  readonly canShrinkWithoutContext: (...args: never[]) => unknown;
  readonly map: <U>(mapper: (value: T) => U) => ArbitraryLike<U>;
}

/** The fast-check namespace, as `import * as fc` gives it. */
export interface FastCheckLike {
  readonly assert: (...args: never[]) => unknown;
  readonly property: (...args: never[]) => unknown;
  readonly array: (...args: never[]) => unknown;
  readonly oneof: (...args: never[]) => unknown;
  readonly constant: (...args: never[]) => unknown;
  readonly record: (...args: never[]) => unknown;
}

/** A start point: `state` defaults to `machine.initial`. */
export type StartPoint<M extends AnyMachine> = {
  readonly state?: MachineState<M>;
  readonly ctx: MachineCtx<M>;
};

/** One arbitrary per event declared with `payload()`, keyed like `PayloadDomain<M>`. */
export type PayloadArbitraries<M extends AnyMachine> = {
  readonly [E in keyof PayloadDomain<M>]: ArbitraryLike<PayloadDomain<M>[E][number]>;
};

/** `payloads` is required when the machine has a payload event, as in `ExploreOptions`. */
type PayloadsField<M extends AnyMachine> = [keyof PayloadDomain<M>] extends [never]
  ? { readonly payloads?: Readonly<Record<string, never>> | undefined }
  : { readonly payloads: PayloadArbitraries<M> };

type Invariants<M extends AnyMachine> = Readonly<
  Record<string, (point: ExplorePoint<M>) => boolean>
>;

/** The options of `replayGenerated`. */
export type ReplayGeneratedOptions<M extends AnyMachine> = {
  /** The fast-check namespace of the caller. */
  readonly fc: FastCheckLike;
  /** The start point of each history, or an arbitrary of start points. */
  readonly start: StartPoint<M> | ArbitraryLike<StartPoint<M>>;
  /** The most entries in one history, from 0 to 100. Default 10. */
  readonly maxEvents?: number | undefined;
  /** Named rules that each point of a history must keep, the start included. */
  readonly invariants?: Invariants<M> | undefined;
  /** The number of generated cases, 1 or more. Default 100. */
  readonly numRuns?: number | undefined;
  /** The seed of the run. Default: a random seed, given back in the report. */
  readonly seed?: number | undefined;
} & (
  | ({
      readonly entry?: undefined;
      /** The events a history draws from. Default: every event of the machine. */
      readonly events?: readonly MachineEvent<M>[] | undefined;
    } & PayloadsField<M>)
  | {
      /** An arbitrary of whole entries, in place of `events` and `payloads`. */
      readonly entry: ArbitraryLike<ReplayEntry<M>>;
      readonly events?: undefined;
      readonly payloads?: undefined;
    }
);

/** The options of `exploreGenerated`. */
export type ExploreGeneratedOptions<M extends AnyMachine> = {
  /** The fast-check namespace of the caller. */
  readonly fc: FastCheckLike;
  /** The start points of each search, or an arbitrary of lists of start points. */
  readonly start: readonly StartPoint<M>[] | ArbitraryLike<readonly StartPoint<M>[]>;
  /** The most payload samples per payload event in one domain, from 1 to 100. Default 3. */
  readonly samples?: number | undefined;
  /** The number of generated domains, 1 or more. Default 20. */
  readonly numRuns?: number | undefined;
  /** The seed of the run. Default: a random seed, given back in the report. */
  readonly seed?: number | undefined;
} & Pick<ExploreOptions<M>, "invariants" | "allow" | "settled" | "maxConfigurations" | "maxDepth"> &
  PayloadsField<M>;

/** An issue that fails a generated case: each kind has a trace that `replay` reproduces. */
export type GeneratedIssue<M extends AnyMachine> = Exclude<
  ExploreIssue<M>,
  { readonly kind: "RULE_NEVER_FIRED" | "STATE_NEVER_REACHED" }
>;

/** The result of a generated run: every case passed, or the first failure, shrunk. */
export type GeneratedReport<M extends AnyMachine> =
  | { readonly ok: true; readonly runs: number; readonly seed: number }
  | {
      readonly ok: false;
      /** The cases that ran, through the first failure. Shrink attempts do not count. */
      readonly runs: number;
      readonly seed: number;
      readonly issue: GeneratedIssue<M>;
      /** replayGenerated: true when the search for the shortest trace finished. */
      readonly shortest?: boolean;
      /** replayGenerated, when shortest is true: the distinct entries the search used. */
      readonly inputs?: readonly ReplayEntry<M>[];
      /** exploreGenerated: the shrunk domain. */
      readonly domain?: {
        readonly start: readonly StartPoint<M>[];
        readonly payloads: PayloadDomain<M>;
      };
      /** The issue, the seed and the entries of its trace, for a test failure. */
      readonly message: string;
    };

/** The fast-check functions this file calls, read from the caller's namespace. */
interface Fc {
  assert(property: unknown, params: object): unknown;
  property(arb: unknown, predicate: (value: never) => boolean): unknown;
  array(arb: unknown, constraints: object): Arb;
  oneof(...arbs: unknown[]): Arb;
  constant(value: unknown): Arb;
  record(model: Record<string, unknown>): Arb;
}
interface Arb {
  map(mapper: (value: never) => unknown): Arb;
}

/** The most configurations the shortest search keeps before it gives the shrunk trace. */
const SHORTEST_LIMIT = 10_000;
const MAX_EVENTS_LIMIT = 100;
const SAMPLES_LIMIT = 100;
const FC_FUNCTIONS = ["assert", "property", "array", "oneof", "constant", "record"] as const;

type Who = "replayGenerated" | "exploreGenerated";

/**
 * A value in its canonical form for a message, or a marker when that form fails: a value too large
 * for it, or one whose reads throw (a revoked Proxy). A report or an error that names such a value
 * still reaches the caller.
 */
const display = (v: unknown): string => {
  try {
    return formatPayload(v);
  } catch (err) {
    return err instanceof RangeError ? "[too large to show]" : "[cannot show]";
  }
};

/** The canonical form of a value, or null when it has none or the form throws. */
const formOrNull = (v: unknown): string | null => {
  try {
    return formOf(v);
  } catch {
    return null;
  }
};

const typeError = (who: Who, detail: string): never => {
  throw new TypeError(`${who}: ${detail}`);
};

const isPlainObject = (v: unknown): v is object => {
  if (v === null || typeof v !== "object") return false;
  const proto: unknown = getProto(v);
  return proto === OBJECT_PROTO || proto === null;
};

/** An own data property, or undefined. A getter is refused, so no caller code runs here. */
const field = (who: Who, obj: object, key: string, where: string): unknown => {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  if (!d) return undefined;
  if (!hasOwn(d, "value")) typeError(who, `${where}${key} must be a data property, not a getter`);
  return d.value;
};

/** A plain object whose keys are all in `allowed` (any key when `allowed` is null). */
const objectOf = (who: Who, v: unknown, allowed: readonly string[] | null, label: string) => {
  if (!isPlainObject(v)) return typeError(who, `${label} must be a plain object`);
  for (const key of ownKeys(v)) {
    if (typeof key !== "string") typeError(who, `${label} has a symbol key`);
    if (allowed !== null && !allowed.includes(key as string)) {
      typeError(who, `unknown option "${label === "options" ? "" : `${label}.`}${String(key)}"`);
    }
  }
  return v;
};

/** The items of an array, each read as an own data property, so no getter runs. */
const itemsOf = (who: Who, v: unknown, where: string): unknown[] => {
  if (!isArray(v) || getProto(v) !== Array.prototype) typeError(who, `${where} must be an array`);
  const n: unknown = Object.getOwnPropertyDescriptor(v, "length")?.value;
  if (!isSafeInteger(n) || (n as number) < 0) typeError(who, `${where} must be an array`);
  const out: unknown[] = [];
  for (let i = 0; i < (n as number); i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (!d || !hasOwn(d, "value")) typeError(who, `${where}[${i}] must be a data item`);
    out.push((d as PropertyDescriptor).value);
  }
  return out;
};

const isArbitrary = (v: unknown): boolean => {
  if (v === null || typeof v !== "object") return false;
  const a = v as Record<string, unknown>;
  return (
    typeof a.generate === "function" &&
    typeof a.shrink === "function" &&
    typeof a.canShrinkWithoutContext === "function" &&
    typeof a.map === "function"
  );
};

const arbitraryOf = (who: Who, v: unknown, where: string): Arb => {
  if (!isArbitrary(v)) typeError(who, `${where} must be a fast-check arbitrary`);
  return v as Arb;
};

const fcOf = (who: Who, v: unknown): Fc => {
  const ok =
    v !== null &&
    (typeof v === "object" || typeof v === "function") &&
    FC_FUNCTIONS.every((name) => typeof (v as Record<string, unknown>)[name] === "function");
  if (!ok) {
    typeError(
      who,
      "pass fast-check as fc (the namespace of the fast-check package, with assert, property, array, oneof, constant and record)",
    );
  }
  return v as Fc;
};

const intOption = (
  who: Who,
  opts: object,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number => {
  const raw = field(who, opts, key, "");
  if (raw === undefined) return fallback;
  if (!isSafeInteger(raw) || (raw as number) < min || (raw as number) > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `of ${min} or more` : `from ${min} to ${max}`;
    throw new RangeError(`${who}: ${key} must be a safe integer ${range}`);
  }
  return raw as number;
};

const seedOption = (who: Who, opts: object): number => {
  const raw = field(who, opts, "seed", "");
  if (raw === undefined) return (Math.random() * 0x100000000) | 0;
  if (!isSafeInteger(raw)) throw new RangeError(`${who}: seed must be a safe integer`);
  return raw as number;
};

/** The payload arbitraries: one per payload event, and no other key. */
const payloadArbitraries = (
  who: Who,
  opts: object,
  payloadEvents: readonly string[],
  events: readonly string[],
): Map<string, Arb> => {
  const out = new Map<string, Arb>();
  const raw = field(who, opts, "payloads", "");
  if (raw !== undefined) {
    const p = objectOf(who, raw, null, "payloads");
    for (const key of ownKeys(p) as string[]) {
      if (!payloadEvents.includes(key)) {
        typeError(
          who,
          events.includes(key)
            ? `payloads.${key} names an event that takes no payload`
            : `payloads.${key} names an event the machine does not declare`,
        );
      }
      out.set(key, arbitraryOf(who, field(who, p, key, "payloads."), `payloads.${key}`));
    }
  }
  for (const event of payloadEvents) {
    if (!out.has(event)) typeError(who, `payloads.${event} is missing: pass one arbitrary for it`);
  }
  return out;
};

type Invariant = readonly [string, (point: never) => unknown];

const invariantList = (who: Who, opts: object): readonly Invariant[] => {
  const raw = field(who, opts, "invariants", "");
  if (raw === undefined) return [];
  const inv = objectOf(who, raw, null, "invariants");
  return (ownKeys(inv) as string[]).map((name) => {
    const fn = field(who, inv, name, "invariants.");
    if (typeof fn !== "function") typeError(who, `invariants.${name} must be a function`);
    return [name, fn as (point: never) => unknown] as const;
  });
};

/** A start point checked against the machine: a plain object with `ctx`, and a declared state. */
const startPointOf = (
  who: Who,
  v: unknown,
  initial: string,
  declared: ReadonlySet<string>,
): { readonly state: string; readonly ctx: unknown } => {
  const o = objectOf(who, v, ["state", "ctx"], "start");
  if (!hasOwn(o, "ctx")) typeError(who, "start needs a ctx");
  const given = field(who, o, "state", "start.");
  const state = given === undefined ? initial : given;
  if (typeof state !== "string" || !declared.has(state)) {
    typeError(who, `start.state ${display(state)} is not a state of the machine`);
  }
  return freeze({ state: state as string, ctx: field(who, o, "ctx", "start.") });
};

/** The identity of a failure: what shrinking keeps, so a smaller case fails the same way. */
const identityOf = (issue: { readonly kind: string } & Record<string, unknown>): string => {
  switch (issue.kind) {
    case "INVARIANT":
      return `INVARIANT\u0000${String(issue.name)}`;
    case "FAULT":
      return `FAULT\u0000${String(issue.reason)}\u0000${String(issue.rule)}`;
    case "DEADLOCK":
    case "CANNOT_FINISH":
      return `${issue.kind}\u0000${String(issue.state)}`;
    case "UNSTABLE":
      return `UNSTABLE\u0000${String(issue.rule)}`;
    default:
      return issue.kind;
  }
};

/** A promise is not a boolean: mark it handled, so its rejection cannot end the process. */
const handled = (r: unknown) => {
  if (r instanceof Promise) r.then(undefined, () => {});
};

/** The first invariant that a point breaks, as an issue with this trace, or null. */
const brokenAt = (
  invariants: readonly Invariant[],
  state: string,
  ctx: unknown,
  trace: () => ExploreTrace<AnyMachine>,
): Record<string, unknown> | null => {
  if (invariants.length === 0) return null;
  const point = freeze({ state, ctx });
  for (const [name, fn] of invariants) {
    let cause: unknown;
    let held = false;
    try {
      const r = fn(point as never);
      handled(r);
      if (typeof r === "boolean") held = r;
      else cause = new TypeError(`invariant "${name}" returned ${typeof r}, not a boolean`);
    } catch (err) {
      cause = err === undefined ? new TypeError(`invariant "${name}" threw undefined`) : err;
    }
    if (held) continue;
    const base = { kind: "INVARIANT" as const, name, state, ctx };
    return freeze(
      cause === undefined ? { ...base, trace: trace() } : { ...base, cause, trace: trace() },
    );
  }
  return null;
};

type Point = { readonly state: string; readonly ctx: unknown };
type Step =
  | { readonly kind: "next"; readonly point: Point }
  | { readonly kind: "stop" }
  | { readonly kind: "fail"; readonly issue: Record<string, unknown> };

/** One entry from a point: the next point, a refusal that ends the history, or a failure. */
const stepOf = (
  machine: AnyMachine,
  invariants: readonly Invariant[],
  from: Point,
  entry: unknown,
  trace: () => ExploreTrace<AnyMachine>,
): Step => {
  const res = replay(machine, from as never, [entry] as never);
  if (!res.ok) {
    const f = res.failure as { reason: string; rule?: string; cause?: unknown };
    if (f.reason === "GUARD_FAULT" || f.reason === "UPDATE_FAULT") {
      return {
        kind: "fail",
        issue: freeze({
          kind: "FAULT" as const,
          reason: f.reason,
          rule: f.rule as string,
          cause: f.cause,
          trace: trace(),
        }),
      };
    }
    return { kind: "stop" };
  }
  const point = { state: res.state as string, ctx: res.ctx as unknown };
  const broken = brokenAt(invariants, point.state, point.ctx, trace);
  return broken ? { kind: "fail", issue: broken } : { kind: "next", point };
};

const traceOf = (start: Point, entries: readonly unknown[]): ExploreTrace<AnyMachine> =>
  freeze({ start, entries: freeze([...entries]) }) as unknown as ExploreTrace<AnyMachine>;

/** The first failure of one history, or null when the history passes. */
const runHistory = (
  machine: AnyMachine,
  invariants: readonly Invariant[],
  start: Point,
  history: readonly unknown[],
): Record<string, unknown> | null => {
  const atStart = brokenAt(invariants, start.state, start.ctx, () => traceOf(start, []));
  if (atStart) return atStart;
  let point = start;
  for (let i = 0; i < history.length; i++) {
    const step = stepOf(machine, invariants, point, history[i], () =>
      traceOf(start, history.slice(0, i + 1)),
    );
    if (step.kind === "fail") return step.issue;
    if (step.kind === "stop") return null;
    point = step.point;
  }
  return null;
};

/**
 * The shortest trace from `start` over the distinct entries of `history` that fails with
 * `identity` and passes no other failure, by a breadth-first search. Null when the search did not
 * finish: its limit, a context or an entry that is not plain data, a value too large for the
 * canonical form or whose reads throw, or no failure of that identity.
 */
const shortestTrace = (
  machine: AnyMachine,
  invariants: readonly Invariant[],
  start: Point,
  history: readonly unknown[],
  identity: string,
): { readonly issue: Record<string, unknown>; readonly inputs: readonly unknown[] } | null => {
  try {
    const inputs: unknown[] = [];
    const seenInputs = new Set<string>();
    for (const entry of history) {
      const form = formOrNull(entry);
      if (form === null) return null;
      if (seenInputs.has(form)) continue;
      seenInputs.add(form);
      inputs.push(entry);
    }
    const found = (issue: Record<string, unknown> | null) =>
      issue !== null && identityOf(issue as never) === identity;
    const keyOf = (p: Point): string | null => {
      const form = formOrNull(p.ctx);
      return form === null ? null : `${JSON.stringify(p.state)}${form}`;
    };
    const rootIssue = brokenAt(invariants, start.state, start.ctx, () => traceOf(start, []));
    if (rootIssue) return found(rootIssue) ? { issue: rootIssue, inputs } : null;
    const rootKey = keyOf(start);
    if (rootKey === null) return null;
    const points: Point[] = [start];
    const parent: number[] = [-1];
    const via: number[] = [-1];
    const seen = new Set<string>([rootKey]);
    const pathTo = (slot: number, last: number): unknown[] => {
      const out = [inputs[last]];
      for (let s = slot; (parent[s] as number) !== -1; s = parent[s] as number) {
        out.push(inputs[via[s] as number]);
      }
      return out.reverse();
    };
    for (let head = 0; head < points.length; head++) {
      const from = points[head] as Point;
      for (let i = 0; i < inputs.length; i++) {
        const step = stepOf(machine, invariants, from, inputs[i], () =>
          traceOf(start, pathTo(head, i)),
        );
        if (step.kind === "stop") continue;
        if (step.kind === "fail") {
          // A failure of another identity ends this branch: a trace never passes one.
          if (found(step.issue)) return { issue: step.issue, inputs };
          continue;
        }
        const key = keyOf(step.point);
        if (key === null) return null;
        if (seen.has(key)) continue;
        if (points.length >= SHORTEST_LIMIT) return null;
        seen.add(key);
        points.push(step.point);
        parent.push(head);
        via.push(i);
      }
    }
    return null;
  } catch (err) {
    // A value too large for the canonical form stops the search; the shrunk trace stays.
    if (err instanceof RangeError) return null;
    throw err;
  }
};

/** One entry as text: its event, and its payload in canonical form. */
const entryText = (entry: unknown): string => {
  try {
    return entryParts(entry);
  } catch {
    // An entry whose reads throw (a revoked Proxy) still gets a line.
    return "[cannot show]";
  }
};

const entryParts = (entry: unknown): string => {
  if (isPlainObject(entry)) {
    const e = Object.getOwnPropertyDescriptor(entry, "event");
    const p = Object.getOwnPropertyDescriptor(entry, "payload");
    if (e && hasOwn(e, "value") && typeof e.value === "string") {
      if (!p) return e.value;
      if (hasOwn(p, "value")) return `${e.value} ${display(p.value)}`;
    }
  }
  return display(entry);
};

const issueText = (issue: Record<string, unknown>): string => {
  switch (issue.kind) {
    case "INVARIANT":
      return `INVARIANT "${String(issue.name)}" broken in state ${String(issue.state)}`;
    case "FAULT":
      return `FAULT ${String(issue.reason)} in rule ${String(issue.rule)}`;
    case "DEADLOCK":
    case "CANNOT_FINISH":
      return `${String(issue.kind)} in state ${String(issue.state)}`;
    case "UNSTABLE":
      return `UNSTABLE rule ${String(issue.rule)}`;
    default:
      return `${String(issue.kind)} at ${String(issue.path)}`;
  }
};

const messageOf = (
  who: Who,
  issue: Record<string, unknown>,
  seed: number,
  runs: number,
  note: string,
): string => {
  const trace = issue.trace as ExploreTrace<AnyMachine>;
  const lines = [
    `${who}: ${issueText(issue)} after ${runs} ${runs === 1 ? "case" : "cases"} (seed ${seed})`,
    `start: ${String(trace.start.state)} ${display(trace.start.ctx)}`,
    `${trace.entries.length} ${trace.entries.length === 1 ? "entry" : "entries"}${note}:`,
    ...trace.entries.map((entry, i) => `  ${i + 1}. ${entryText(entry)}`),
  ];
  return lines.join("\n");
};

/** fast-check parameters that run exactly the cases of this call. */
const runParams = (seed: number, numRuns: number) =>
  freeze({
    seed,
    numRuns,
    examples: [],
    path: "",
    endOnFailure: false,
    noGlobalPlugins: true,
    plugins: [],
  });

/**
 * A run of a property that keeps the first failure and its identity through shrinking: a later
 * candidate that fails another way counts as a pass, so fast-check shrinks toward the same
 * defect. An error thrown inside a case stops the run and is rethrown as is.
 */
const runCases = async <Case, Failure>(
  fc: Fc,
  arb: Arb,
  seed: number,
  numRuns: number,
  check: (value: Case) => Failure | null,
  identityOfFailure: (f: Failure) => string,
): Promise<
  | { readonly ok: true; readonly runs: number }
  | { readonly ok: false; readonly runs: number; readonly last: Failure }
> => {
  let runs = 0;
  let identity: string | undefined;
  let last: Failure | undefined;
  let thrown: { readonly error: unknown } | undefined;
  const property = fc.property(arb, (value: never) => {
    if (thrown !== undefined) return true;
    if (identity === undefined) runs++;
    let failure: Failure | null;
    try {
      failure = check(value as Case);
    } catch (error) {
      thrown = { error };
      return true;
    }
    if (failure === null) return true;
    const id = identityOfFailure(failure);
    if (identity === undefined) identity = id;
    else if (id !== identity) return true;
    last = failure;
    return false;
  });
  let rejected: { readonly error: unknown } | undefined;
  try {
    await fc.assert(property, runParams(seed, numRuns));
  } catch (error) {
    rejected = { error };
  }
  if (thrown !== undefined) throw thrown.error;
  if (last !== undefined) return { ok: false, runs, last };
  if (rejected !== undefined) throw rejected.error;
  return { ok: true, runs };
};

const REPLAY_KEYS = [
  "fc",
  "start",
  "maxEvents",
  "invariants",
  "numRuns",
  "seed",
  "entry",
  "events",
  "payloads",
];

/**
 * Generates event histories with the caller's fast-check and replays each one from its start
 * through `replay`, checking each invariant at the start and after each applied entry. A history
 * that the machine refuses part way ends at the refused entry and passes; a guard or update fault
 * and a broken invariant fail it. On a failure the report holds the shortest trace, over the start
 * and the distinct entries of the shrunk case, that replays to the same failure.
 *
 * Runs only guards, updates and invariants: no effect handler, no `correlate`, no logger and no
 * clock. fast-check is the caller's: pass its namespace as `fc`.
 *
 * @throws TypeError (as a rejection) when the machine was not made by `defineMachine`, `fc` is not
 * fast-check, or an option is malformed; RangeError when a number is out of range.
 */
export async function replayGenerated<M extends AnyMachine>(
  machine: M,
  options: ReplayGeneratedOptions<NoInfer<M>>,
): Promise<GeneratedReport<M>> {
  const who: Who = "replayGenerated";
  const bundle = unwrapDefinedMachine(
    machine,
    (name) => new TypeError(`${who} needs a machine made by defineMachine, got "${name}"`),
  );
  const opts = objectOf(who, options, REPLAY_KEYS, "options");
  const fc = fcOf(who, field(who, opts, "fc", ""));
  const maxEvents = intOption(who, opts, "maxEvents", 10, 0, MAX_EVENTS_LIMIT);
  const numRuns = intOption(who, opts, "numRuns", 100, 1, Number.MAX_SAFE_INTEGER);
  const seed = seedOption(who, opts);
  const invariants = invariantList(who, opts);
  const initial = bundle.initial as string;
  const declared = bundle.declaredStates;
  const machineEvents = bundle.events as readonly string[];
  const payloadEvents = machineEvents.filter((e) => bundle.internal.hasPayload(e as never));

  const rawStart = field(who, opts, "start", "");
  if (rawStart === undefined) typeError(who, "start is missing");
  const startArb: Arb = isArbitrary(rawStart)
    ? (rawStart as Arb)
    : fc.constant(startPointOf(who, rawStart, initial, declared));

  const rawEntry = field(who, opts, "entry", "");
  let entryArb: Arb | null;
  if (rawEntry !== undefined) {
    if (
      field(who, opts, "payloads", "") !== undefined ||
      field(who, opts, "events", "") !== undefined
    ) {
      typeError(who, "entry replaces events and payloads: pass entry alone");
    }
    entryArb = arbitraryOf(who, rawEntry, "entry");
  } else {
    const payloads = payloadArbitraries(who, opts, payloadEvents, machineEvents);
    const rawEvents = field(who, opts, "events", "");
    let events = machineEvents;
    if (rawEvents !== undefined) {
      const list: string[] = [];
      for (const v of itemsOf(who, rawEvents, "events")) {
        if (typeof v !== "string" || !machineEvents.includes(v)) {
          typeError(who, `events names ${display(v)}, which the machine does not declare`);
        }
        if (list.includes(v as string)) typeError(who, `events names "${String(v)}" twice`);
        list.push(v as string);
      }
      events = list;
    }
    const arbs = events.map((event) => {
      const p = payloads.get(event);
      return p === undefined
        ? fc.constant(freeze({ event }))
        : p.map((payload: never) => freeze({ event, payload }));
    });
    entryArb = arbs.length === 0 ? null : arbs.length === 1 ? (arbs[0] as Arb) : fc.oneof(...arbs);
  }
  const historyArb =
    entryArb === null || maxEvents === 0
      ? fc.constant(freeze([]))
      : fc.array(entryArb, { maxLength: maxEvents });

  type Case = readonly [unknown, readonly unknown[]];
  type Failure = {
    readonly start: Point;
    readonly history: readonly unknown[];
    readonly issue: Record<string, unknown>;
  };
  const caseArb = fc
    .record({ start: startArb, history: historyArb })
    .map(
      (c: never) =>
        [(c as { start: unknown }).start, (c as { history: unknown[] }).history] as Case,
    );
  const result = await runCases<Case, Failure>(
    fc,
    caseArb,
    seed,
    numRuns,
    ([rawPoint, history]) => {
      const start = startPointOf(who, rawPoint, initial, declared);
      const issue = runHistory(machine, invariants, start, history);
      return issue === null ? null : { start, history, issue };
    },
    (f) => identityOf(f.issue as never),
  );
  if (result.ok) return freeze({ ok: true as const, runs: result.runs, seed });

  const { start, history, issue } = result.last;
  const best = shortestTrace(machine, invariants, start, history, identityOf(issue as never));
  const shown = best === null ? issue : best.issue;
  const note =
    best === null ? ", the shrunk history (the shortest search did not finish)" : ", shortest";
  const report = {
    ok: false as const,
    runs: result.runs,
    seed,
    issue: shown as unknown as GeneratedIssue<M>,
    shortest: best !== null,
    ...(best === null
      ? {}
      : { inputs: freeze([...best.inputs]) as unknown as readonly ReplayEntry<M>[] }),
    message: messageOf(who, shown, seed, result.runs, note),
  };
  return freeze(report);
}

const EXPLORE_KEYS = [
  "fc",
  "start",
  "samples",
  "numRuns",
  "seed",
  "payloads",
  "invariants",
  "allow",
  "settled",
  "maxConfigurations",
  "maxDepth",
];

/** The issue kinds that fail a generated domain. Coverage gaps have no trace and do not. */
const DEFECTS: ReadonlySet<string> = new Set([
  "DEADLOCK",
  "CANNOT_FINISH",
  "INVARIANT",
  "FAULT",
  "UNSTABLE",
  "CONTEXT_NOT_PLAIN",
]);

/**
 * Generates explorer domains with the caller's fast-check: per payload event a list of 1 to
 * `samples` payloads, and the start points as given or generated. Runs `exploreMachine` on each
 * domain and fails a domain on a defect: a deadlock, a configuration that cannot finish, a broken
 * invariant, a fault, an unstable rule or a context that is not plain data. On a failure the
 * report holds the shrunk domain and its defect, whose trace is the shortest in that domain.
 *
 * fast-check is the caller's: pass its namespace as `fc`.
 *
 * @throws TypeError (as a rejection) when `fc` is not fast-check or an option is malformed;
 * RangeError when a number is out of range; and the error `exploreMachine` throws for a domain.
 */
export async function exploreGenerated<M extends AnyMachine>(
  machine: M,
  options: ExploreGeneratedOptions<NoInfer<M>>,
): Promise<GeneratedReport<M>> {
  const who: Who = "exploreGenerated";
  const bundle = unwrapDefinedMachine(
    machine,
    (name) => new TypeError(`${who} needs a machine made by defineMachine, got "${name}"`),
  );
  const opts = objectOf(who, options, EXPLORE_KEYS, "options");
  const fc = fcOf(who, field(who, opts, "fc", ""));
  const samples = intOption(who, opts, "samples", 3, 1, SAMPLES_LIMIT);
  const numRuns = intOption(who, opts, "numRuns", 20, 1, Number.MAX_SAFE_INTEGER);
  const seed = seedOption(who, opts);
  const machineEvents = bundle.events as readonly string[];
  const payloadEvents = machineEvents.filter((e) => bundle.internal.hasPayload(e as never));
  const payloads = payloadArbitraries(who, opts, payloadEvents, machineEvents);

  // The explorer's own range checks, with its own errors, before any case runs.
  checkBounds(field(who, opts, "maxConfigurations", ""), field(who, opts, "maxDepth", ""));
  const passOn: Record<string, unknown> = {};
  for (const key of ["invariants", "allow", "settled", "maxConfigurations", "maxDepth"]) {
    const v = field(who, opts, key, "");
    if (v !== undefined) passOn[key] = v;
  }

  const rawStart = field(who, opts, "start", "");
  if (rawStart === undefined) typeError(who, "start is missing");
  const startArb: Arb = isArbitrary(rawStart) ? (rawStart as Arb) : fc.constant(rawStart);
  // The record keys are positions, so an event name such as __proto__ is never a key of a
  // plain object here; each list is then defined as an own key of the domain's payloads.
  const events = [...payloads.keys()];
  const model: Record<string, unknown> = {};
  events.forEach((event, i) => {
    model[`p${i}`] = fc.array(payloads.get(event), { minLength: 1, maxLength: samples });
  });
  const domainArb = fc.record({ start: startArb, lists: fc.record(model) }).map((value: never) => {
    const { start, lists } = value as { start: unknown; lists: Record<string, unknown> };
    const byEvent: Record<string, unknown> = {};
    events.forEach((event, i) => {
      Object.defineProperty(byEvent, event, {
        value: lists[`p${i}`],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });
    return { start, payloads: byEvent };
  });

  type Domain = { readonly start: readonly StartPoint<M>[]; readonly payloads: PayloadDomain<M> };
  type Failure = { readonly domain: Domain; readonly issue: GeneratedIssue<M> };
  const result = await runCases<Domain, Failure>(
    fc,
    domainArb,
    seed,
    numRuns,
    (domain) => {
      const exploration = exploreMachine(machine, {
        ...passOn,
        start: domain.start,
        payloads: domain.payloads,
      } as never);
      // The first defect of the domain decides: runCases counts a later domain whose first
      // defect has another identity as a pass, so the shrink keeps the first identity.
      const first = exploration.issues.find((issue) => DEFECTS.has(issue.kind));
      return first === undefined ? null : { domain, issue: first as GeneratedIssue<M> };
    },
    (f) => identityOf(f.issue as never),
  );
  if (result.ok) return freeze({ ok: true as const, runs: result.runs, seed });
  const { domain, issue } = result.last;
  return freeze({
    ok: false as const,
    runs: result.runs,
    seed,
    issue,
    domain: freeze({ start: domain.start, payloads: domain.payloads }),
    message: messageOf(who, issue as never, seed, result.runs, ""),
  });
}
