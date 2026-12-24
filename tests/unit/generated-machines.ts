/**
 * Small machines generated as data, for the differential tests (FSM-35 R17, R18).
 *
 * A generated machine has 2 to 4 states `S0`..`S3`, 1 to 3 events `E0`..`E2` (each with or
 * without a payload `{ k }`), a context `{ n }`, own cells and `shared` blocks. Guards, updates
 * and effects come from closed tables, so a branch is plain data the reference can read.
 * Updates keep `n` in 0..2, so the configuration space of a machine is finite and small.
 *
 * `referenceStep` is the oracle: a linear scan of the data's branch lists in the order the
 * definition gives them. It never reads the compiled table of `defineMachine`.
 */
import * as fc from "fast-check";
import { context, defineMachine, payload } from "../../src/index.js";

/** K6: the run count of each property, and the size limits of a generated case. */
export const RUNS = 200;
export const MAX_SEQUENCE = 6;
export const BRUTE_FORCE_LENGTH = 5;

export type GuardKey = "even" | "small" | "bigPayload" | "never" | "throws" | "notBoolean";
export type UpdateKey = "inc" | "add" | "reset" | "throws" | "undefined";

export interface BranchData {
  readonly to: number;
  readonly guard: GuardKey | null;
  readonly update: UpdateKey | null;
  readonly effects: readonly string[];
}

export interface MachineData {
  readonly states: number;
  readonly payloadEvents: readonly boolean[];
  readonly terminal: readonly number[];
  /** Own cells: state, event and branches. At most one cell per state and event. */
  readonly own: readonly {
    readonly s: number;
    readonly e: number;
    readonly branches: readonly BranchData[];
  }[];
  /** Shared blocks: source states and one branch list per event. */
  readonly shared: readonly {
    readonly from: readonly number[];
    readonly on: readonly { readonly e: number; readonly branches: readonly BranchData[] }[];
  }[];
}

export interface Ctx {
  readonly n: number;
}

export interface Input {
  readonly e: number;
  /** The payload, or undefined for an event called without one. */
  readonly payload: { readonly k: number } | undefined;
}

export const stateName = (i: number) => `S${i}`;
export const eventName = (i: number) => `E${i}`;

/** The value a guard key gives, or the fault it raises. */
export const guardValue = (
  key: GuardKey,
  ctx: Ctx,
  p: { readonly k: number } | undefined,
): boolean | "throws" | "notBoolean" => {
  switch (key) {
    case "even":
      return ctx.n % 2 === 0;
    case "small":
      return ctx.n < 2;
    case "bigPayload":
      return (p?.k ?? 0) > 1;
    case "never":
      return false;
    case "throws":
      return "throws";
    case "notBoolean":
      return "notBoolean";
  }
};

/** The next context an update key gives, or the fault it raises. */
export const updateValue = (
  key: UpdateKey,
  ctx: Ctx,
  p: { readonly k: number } | undefined,
): Ctx | "throws" | "undefined" => {
  switch (key) {
    case "inc":
      return { n: (ctx.n + 1) % 3 };
    case "add":
      return { n: (ctx.n + (p?.k ?? 0)) % 3 };
    case "reset":
      return { n: 0 };
    case "throws":
      return "throws";
    case "undefined":
      return "undefined";
  }
};

const branchArb: fc.Arbitrary<BranchData> = fc.record({
  to: fc.nat({ max: 3 }),
  guard: fc.constantFrom<GuardKey | null>(
    null,
    "even",
    "small",
    "bigPayload",
    "never",
    "throws",
    "notBoolean",
  ),
  update: fc.constantFrom<UpdateKey | null>(null, "inc", "add", "reset", "throws", "undefined"),
  effects: fc.array(fc.constantFrom("a", "b", "c"), { maxLength: 2 }),
});

const branchesArb = fc.array(branchArb, { minLength: 1, maxLength: 3 });

const rawArb = fc.record({
  states: fc.integer({ min: 2, max: 4 }),
  payloadEvents: fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
  terminal: fc.array(fc.nat({ max: 3 }), { maxLength: 2 }),
  own: fc.array(
    fc.record({ s: fc.nat({ max: 3 }), e: fc.nat({ max: 2 }), branches: branchesArb }),
    {
      maxLength: 8,
    },
  ),
  shared: fc.array(
    fc.record({
      from: fc.array(fc.nat({ max: 3 }), { minLength: 1, maxLength: 3 }),
      on: fc.array(fc.record({ e: fc.nat({ max: 2 }), branches: branchesArb }), {
        minLength: 1,
        maxLength: 2,
      }),
    }),
    { maxLength: 2 },
  ),
});

/**
 * Folds raw numbers into a valid machine: indices wrap to the counts, state 0 is the initial
 * state and never terminal, a terminal state has no cell, and a cell that an earlier own cell or
 * shared block holds is dropped, as `defineMachine` refuses a duplicate.
 */
type Raw = typeof rawArb extends fc.Arbitrary<infer T> ? T : never;

const normalize = (raw: Raw): MachineData => {
  const S = raw.states;
  const E = raw.payloadEvents.length;
  const terminal = [...new Set(raw.terminal.map((t) => t % S))].filter((t) => t !== 0).sort();
  const isTerminal = (s: number) => terminal.includes(s);
  const fix = (branches: readonly BranchData[]) => branches.map((b) => ({ ...b, to: b.to % S }));
  const taken = new Set<string>();
  const own: { s: number; e: number; branches: BranchData[] }[] = [];
  for (const cell of raw.own) {
    const s = cell.s % S;
    const e = cell.e % E;
    if (isTerminal(s) || taken.has(`${s}:${e}`)) continue;
    taken.add(`${s}:${e}`);
    own.push({ s, e, branches: fix(cell.branches) });
  }
  const shared: { from: number[]; on: { e: number; branches: BranchData[] }[] }[] = [];
  for (const block of raw.shared) {
    const on: { e: number; branches: BranchData[] }[] = [];
    for (const item of block.on) {
      const e = item.e % E;
      if (!on.some((o) => o.e === e)) on.push({ e, branches: fix(item.branches) });
    }
    const from = [...new Set(block.from.map((f) => f % S))].filter(
      (s) => !isTerminal(s) && on.every((o) => !taken.has(`${s}:${o.e}`)),
    );
    if (from.length === 0) continue;
    for (const s of from) for (const o of on) taken.add(`${s}:${o.e}`);
    shared.push({ from, on });
  }
  return { states: S, payloadEvents: raw.payloadEvents, terminal, own, shared };
};

export const machineDataArb: fc.Arbitrary<MachineData> = rawArb.map(normalize);

export const inputsArb = fc.array(
  fc.record({
    e: fc.nat({ max: 2 }),
    payload: fc.option(fc.record({ k: fc.nat({ max: 3 }) }), { nil: undefined }),
  }),
  { maxLength: MAX_SEQUENCE },
);

/** A generated case: a machine and a sequence, with event indices wrapped to the machine. */
export const caseArb = fc.tuple(machineDataArb, inputsArb).map(([data, inputs]) => ({
  data,
  inputs: inputs.map((i) => ({ e: i.e % data.payloadEvents.length, payload: i.payload })),
}));

/** The loose surface the tests read on a generated machine. */
export interface LooseMachine {
  readonly name: string;
  readonly initial: string;
  readonly events: readonly string[];
  transition(state: string, event: string, ctx: Ctx, p?: unknown): LooseResult;
}

export type LooseResult =
  | {
      readonly ok: true;
      readonly to: string;
      readonly rule: string;
      readonly effects: readonly string[];
      readonly nextCtx?: Ctx;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly rule?: string;
      readonly branch?: number;
      readonly refused?: readonly string[];
    };

const toDefinition = (branches: readonly BranchData[]) =>
  branches.map((b) => {
    const branch: Record<string, unknown> = { to: stateName(b.to) };
    if (b.effects.length > 0) branch.effects = [...b.effects];
    const guard = b.guard;
    if (guard !== null) {
      branch.guard = ({ ctx, payload: p }: { ctx: Ctx; payload?: { k: number } }) => {
        const v = guardValue(guard, ctx, p);
        if (v === "throws") throw new Error("generated guard fault");
        return v === "notBoolean" ? 1 : v;
      };
    }
    const update = b.update;
    if (update !== null) {
      branch.update = ({ ctx, payload: p }: { ctx: Ctx; payload?: { k: number } }) => {
        const v = updateValue(update, ctx, p);
        if (v === "throws") throw new Error("generated update fault");
        return v === "undefined" ? undefined : v;
      };
    }
    return branch;
  });

/** The `defineMachine` form of the data. */
export const build = (data: MachineData): LooseMachine => {
  const events: Record<string, unknown> = {};
  data.payloadEvents.forEach((p, i) => {
    events[eventName(i)] = p ? payload<{ k: number }>() : null;
  });
  const transitions: Record<string, Record<string, unknown>> = {};
  for (let s = 0; s < data.states; s++) transitions[stateName(s)] = {};
  for (const cell of data.own) {
    (transitions[stateName(cell.s)] as Record<string, unknown>)[eventName(cell.e)] = toDefinition(
      cell.branches,
    );
  }
  const shared = data.shared.map((block) => ({
    from: block.from.map(stateName),
    on: Object.fromEntries(block.on.map((o) => [eventName(o.e), toDefinition(o.branches)])),
  }));
  const definition: Record<string, unknown> = {
    name: "generated",
    context: context<Ctx>(),
    events,
    initial: stateName(0),
    transitions,
  };
  if (data.terminal.length > 0) definition.terminal = data.terminal.map(stateName);
  if (shared.length > 0) definition.shared = shared;
  return defineMachine(definition as never) as unknown as LooseMachine;
};

/** The step the definition means, read from the data's branch lists alone. */
export interface ReferenceStep {
  readonly ok: boolean;
  readonly reason?: string;
  readonly rule?: string;
  readonly branch?: number;
  readonly refused?: readonly string[];
  readonly to?: string;
  readonly nextCtx?: Ctx;
  readonly effects?: readonly string[];
  /** Where the cell came from, for the coverage counts. */
  readonly cell: "own" | "shared" | "none";
  /** For a guard fault: whether a later branch of the cell has no guard. */
  readonly fallbackAfter?: boolean;
}

/** The branch list of a state and event, and whether a shared block holds it. */
export const cellOf = (
  data: MachineData,
  s: number,
  e: number,
): { readonly branches: readonly BranchData[]; readonly cell: "own" | "shared" } | undefined => {
  const own = data.own.find((c) => c.s === s && c.e === e);
  if (own) return { branches: own.branches, cell: "own" };
  for (const block of data.shared) {
    if (!block.from.includes(s)) continue;
    const item = block.on.find((o) => o.e === e);
    if (item) return { branches: item.branches, cell: "shared" };
  }
  return undefined;
};

export const referenceStep = (
  data: MachineData,
  s: number,
  input: Input,
  ctx: Ctx,
  options: { readonly skipGuards?: boolean } = {},
): ReferenceStep => {
  const found = cellOf(data, s, input.e);
  if (!found) return { ok: false, reason: "NO_TRANSITION", cell: "none" };
  const { branches, cell } = found;
  if (data.payloadEvents[input.e] && input.payload === undefined) {
    return { ok: false, reason: "MISSING_PAYLOAD", cell };
  }
  const ruleOf = (b: number) => `${stateName(s)}:${eventName(input.e)}:${b}`;
  for (let b = 0; b < branches.length; b++) {
    const branch = branches[b] as BranchData;
    const g =
      branch.guard === null || options.skipGuards
        ? true
        : guardValue(branch.guard, ctx, input.payload);
    if (g === "throws" || g === "notBoolean") {
      const fallbackAfter = branches.slice(b + 1).some((x) => x.guard === null);
      return { ok: false, reason: "GUARD_FAULT", rule: ruleOf(b), branch: b, cell, fallbackAfter };
    }
    if (g === false) continue;
    const base = {
      ok: true,
      to: stateName(branch.to),
      rule: ruleOf(b),
      effects: branch.effects,
      cell,
    };
    if (branch.update === null) return base;
    const next = updateValue(branch.update, ctx, input.payload);
    if (next === "throws" || next === "undefined") {
      return { ok: false, reason: "UPDATE_FAULT", rule: ruleOf(b), branch: b, cell };
    }
    return { ...base, nextCtx: next };
  }
  return { ok: false, reason: "GUARD_BLOCKED", refused: branches.map((_, b) => ruleOf(b)), cell };
};

/** The fields of a core result that the reference also gives, for a deep comparison. */
export const coreView = (r: LooseResult) =>
  r.ok
    ? {
        ok: true,
        to: r.to,
        rule: r.rule,
        effects: [...r.effects],
        ...(Object.hasOwn(r, "nextCtx") ? { nextCtx: r.nextCtx } : {}),
      }
    : {
        ok: false,
        reason: r.reason,
        ...(r.rule === undefined ? {} : { rule: r.rule }),
        ...(r.branch === undefined ? {} : { branch: r.branch }),
        ...(r.refused === undefined ? {} : { refused: [...r.refused] }),
      };

export const referenceView = (r: ReferenceStep) =>
  r.ok
    ? {
        ok: true,
        to: r.to,
        rule: r.rule,
        effects: [...(r.effects ?? [])],
        ...(r.nextCtx === undefined ? {} : { nextCtx: r.nextCtx }),
      }
    : {
        ok: false,
        reason: r.reason,
        ...(r.rule === undefined ? {} : { rule: r.rule }),
        ...(r.branch === undefined ? {} : { branch: r.branch }),
        ...(r.refused === undefined ? {} : { refused: [...r.refused] }),
      };

/** The outcome class of a reference step, for the coverage counts of AC28. */
export const outcomeClass = (r: ReferenceStep): readonly string[] => {
  const out: string[] = [];
  if (!r.ok && r.cell === "shared") out.push(`${r.reason} on a shared cell`);
  if (r.ok) {
    out.push(r.cell === "shared" ? "a success on a shared cell" : "a success on an own cell");
    if ((r.effects?.length ?? 0) >= 2) out.push("a success with two effects in order");
  } else if (r.reason === "GUARD_BLOCKED") out.push("GUARD_BLOCKED with every guard false");
  else if (r.reason === "GUARD_FAULT") {
    if (r.fallbackAfter) out.push("GUARD_FAULT before an unguarded fallback");
  } else out.push(r.reason as string);
  return out;
};

/** The replay entry of an input: no `payload` key when the input has none. */
export const entryOf = (input: Input) =>
  input.payload === undefined
    ? { event: eventName(input.e) }
    : { event: eventName(input.e), payload: input.payload };
