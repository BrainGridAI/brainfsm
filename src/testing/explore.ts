import { InvalidMachineDefinitionError } from "../core/errors.js";
import type {
  AnyMachine,
  EventPayloadTag,
  IntersectEventPayloads,
  MachineCtx,
  MachineEvent,
  MachineEventsMap,
  MachineState,
  TransitionResult,
} from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";
import type { ReplayEntry } from "../flow/replay.js";

const freeze = Object.freeze;
const hasOwn = Object.hasOwn;
const ownKeys = Reflect.ownKeys;
const getProto = Object.getPrototypeOf;
const isArray = Array.isArray;
const OBJECT_PROTO = Object.prototype;
const ARRAY_PROTO = Array.prototype;
const isSafeInteger = Number.isSafeInteger;
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const gpd = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};

/** The most steps one canonical form may take, so a value that shares objects cannot hang. */
const MAX_KEY_STEPS = 10_000_000;
/** The most characters one canonical form may hold. */
const MAX_KEY_CHARS = 50_000_000;

/** The default of `maxConfigurations`. */
const DEFAULT_MAX_CONFIGURATIONS = 10_000;

/** A configuration: a state and a context. */
export interface ExplorePoint<M extends AnyMachine> {
  readonly state: MachineState<M>;
  readonly ctx: MachineCtx<M>;
}

/** The events of a machine that are declared with `payload()`. */
type PayloadEvent<M extends AnyMachine> = {
  [E in MachineEvent<M>]: [EventPayloadTag<MachineEventsMap<M>, E>] extends ["none"] ? never : E;
}[MachineEvent<M>];

/** One list of payload samples per event declared with `payload()`. Other events take no key. */
export type PayloadDomain<M extends AnyMachine> = {
  readonly [E in PayloadEvent<M>]: readonly IntersectEventPayloads<MachineEventsMap<M>, E>[];
};

/** The rule ids and states that may stay unused or stuck in this domain. */
export interface ExploreAllow<M extends AnyMachine> {
  readonly unfiredRules?: readonly string[] | undefined;
  readonly deadlocks?: readonly MachineState<M>[] | undefined;
  readonly unreachedStates?: readonly MachineState<M>[] | undefined;
}

/** The domain of one exploration: where it starts, which inputs it tries, and its limits. */
export type ExploreOptions<M extends AnyMachine> = {
  /** One or more start points. `state` defaults to `machine.initial`. Add stored rows here. */
  readonly start: readonly { readonly state?: MachineState<M>; readonly ctx: MachineCtx<M> }[];
  /** Named rules that each visited configuration must keep. */
  readonly invariants?: Readonly<Record<string, (point: ExplorePoint<M>) => boolean>> | undefined;
  /** Stop adding configurations at this number. Default 10,000. */
  readonly maxConfigurations?: number | undefined;
  /** Stop adding configurations past this trace length. No default. */
  readonly maxDepth?: number | undefined;
  /** Replaces the context in the visit key. The result then has `exact: false`. */
  readonly abstract?: ((point: ExplorePoint<M>) => unknown) | undefined;
  readonly allow?: ExploreAllow<M> | undefined;
  /**
   * States that are valid places to stop although they have edges out. The cannot-finish check
   * counts a configuration in one as one that can finish; the search still follows its edges.
   * A settled state with no enabled event is still a `DEADLOCK`.
   */
  readonly settled?: readonly MachineState<M>[] | undefined;
} & ([PayloadEvent<M>] extends [never]
  ? { readonly payloads?: Readonly<Record<string, never>> | undefined }
  : { readonly payloads: PayloadDomain<M> });

/** A start point and the entries from it: `replay(machine, start, entries)` reproduces an issue. */
export interface ExploreTrace<M extends AnyMachine> {
  readonly start: ExplorePoint<M>;
  readonly entries: readonly ReplayEntry<M>[];
}

/** One defect or one gap of an exploration. */
export type ExploreIssue<M extends AnyMachine> =
  | {
      readonly kind: "DEADLOCK";
      readonly state: MachineState<M>;
      readonly ctx: MachineCtx<M>;
      /** The rules whose guards refused this configuration. */
      readonly refused: readonly string[];
      readonly trace: ExploreTrace<M>;
    }
  | {
      readonly kind: "CANNOT_FINISH";
      readonly state: MachineState<M>;
      readonly ctx: MachineCtx<M>;
      readonly trace: ExploreTrace<M>;
    }
  | {
      readonly kind: "INVARIANT";
      readonly name: string;
      readonly state: MachineState<M>;
      readonly ctx: MachineCtx<M>;
      /** What the invariant threw, or a `TypeError` when it returned a value that is not a boolean. */
      readonly cause?: unknown;
      readonly trace: ExploreTrace<M>;
    }
  | {
      readonly kind: "FAULT";
      readonly reason: "GUARD_FAULT" | "UPDATE_FAULT";
      readonly rule: string;
      readonly cause: unknown;
      readonly trace: ExploreTrace<M>;
    }
  | { readonly kind: "UNSTABLE"; readonly rule: string; readonly trace: ExploreTrace<M> }
  | { readonly kind: "CONTEXT_NOT_PLAIN"; readonly path: string; readonly trace: ExploreTrace<M> }
  | { readonly kind: "RULE_NEVER_FIRED"; readonly rule: string }
  | { readonly kind: "STATE_NEVER_REACHED"; readonly state: MachineState<M> };

/** The result of one exploration. */
export interface Exploration<M extends AnyMachine> {
  /** "complete": every reachable configuration of this domain was visited. "bounded": a limit stopped the search. */
  readonly coverage: "complete" | "bounded";
  /** False when `abstract` was supplied. */
  readonly exact: boolean;
  readonly configurations: number;
  readonly probes: number;
  /** The greatest trace length of a visited configuration. */
  readonly depth: number;
  /** Real in both coverage modes. An empty list shows absence only when coverage is complete. */
  readonly issues: readonly ExploreIssue<M>[];
}

type Input = { readonly event: string; readonly payload?: unknown };
type Probe = (
  state: string,
  event: string,
  ctx: unknown,
  payload: unknown,
) => TransitionResult<string, string, string, unknown>;

const isPlainObject = (v: unknown): v is object => {
  if (v === null || typeof v !== "object") return false;
  const proto: unknown = getProto(v);
  return proto === OBJECT_PROTO || proto === null;
};

const fail = (detail: string): never => {
  throw new TypeError(`exploreMachine: ${detail}`);
};

/** An own data property, or undefined. A getter is refused. */
const field = (obj: object, key: string, where: string): unknown => {
  const d = gpd(obj, key);
  if (!d) return undefined;
  if (!hasOwn(d, "value")) fail(`${where}${key} must be a data property, not a getter`);
  return d.value;
};

/** Refuses an object that is not plain, or that has a key outside `allowed`. */
const objectOf = (v: unknown, allowed: readonly string[] | null, where: string): object => {
  const label = where.endsWith(".") ? where.slice(0, -1) : where || "options";
  if (!isPlainObject(v)) return fail(`${label} must be a plain object`);
  for (const key of ownKeys(v)) {
    if (typeof key !== "string") return fail(`${label} has a symbol key`);
    if (allowed !== null && !allowed.includes(key)) {
      return fail(`unknown option "${where}${key}"`);
    }
  }
  return v;
};

/** The items of an array, each read as an own data property. */
const listOf = (v: unknown, where: string): unknown[] => {
  // FND6: an array with another prototype (null, or a subclass) is refused.
  if (!isArray(v) || getProto(v) !== ARRAY_PROTO) return fail(`${where} must be an array`);
  const n: unknown = gpd(v, "length")?.value;
  if (!isSafeInteger(n) || (n as number) < 0) return fail(`${where} must be an array`);
  const out: unknown[] = [];
  for (let i = 0; i < (n as number); i++) {
    const d = gpd(v, i);
    if (!d || !hasOwn(d, "value")) return fail(`${where}[${i}] must be a data item`);
    out.push(d.value);
  }
  return out;
};

/**
 * The entries of a `settled` list, read with the list check of the explorer: a non-array, a
 * hole or an accessor entry throws `TypeError`. The names are checked by the caller.
 */
export const settledList = (v: unknown): readonly unknown[] => freeze(listOf(v, "settled"));

const IDENT = /^[A-Za-z_$][\w$]*$/;

/** A value for an error message, with no call of caller code: a string as JSON, else its type. */
const describe = (v: unknown): string =>
  typeof v === "string" ? JSON.stringify(v) : `a value of type ${v === null ? "null" : typeof v}`;
/** The longest key that a path holds in full: a longer key is cut, with a count of the rest. */
const MAX_PATH_KEY = 1000;

const childPath = (path: string, key: string): string => {
  if (key.length > MAX_PATH_KEY) {
    const cut = JSON.stringify(key.slice(0, MAX_PATH_KEY)).slice(0, -1);
    return `${path}[${cut}..." (${key.length - MAX_PATH_KEY} more characters)]`;
  }
  return IDENT.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
};

/** A path that is built only when it is read: the root text, or a key under a parent path. */
type PathNode = string | { readonly up: PathNode; readonly key: string | number };

const pathText = (node: PathNode): string => {
  const keys: Array<string | number> = [];
  let p = node;
  while (typeof p !== "string") {
    keys.push(p.key);
    p = p.up;
  }
  let text = p;
  for (let i = keys.length - 1; i >= 0; i--) {
    const k = keys[i] as string | number;
    text = typeof k === "number" ? `${text}[${k}]` : childPath(text, k);
  }
  return text;
};

/**
 * One step of the encoder: a value, a slot of a container, a text, an object key, or the end of a
 * container. A key holds no escaped text and a slot holds no path string until the step is read,
 * so the steps that wait on the stack take no memory beyond their references.
 */
type Step =
  | { readonly t: 0; readonly v: unknown; readonly path: string }
  | { readonly t: 1; readonly of: object; readonly key: string | number; readonly up: PathNode }
  | { readonly t: 2; readonly text: string }
  | { readonly t: 3; readonly of: object; readonly text: string }
  | { readonly t: 4; readonly key: string; readonly comma: boolean };

/**
 * Writes the canonical form of plain data to `out`, or returns the path of the first value that is
 * not plain data. Object keys are sorted, `-0` stays apart from `0`, and a repeated value that is
 * not a cycle is plain. It walks an explicit stack, so a deep value cannot exhaust the call stack,
 * and it reads each slot in the order of a depth-first walk.
 */
const encodeInto = (root: unknown, rootPath: string, out: string[]): string | null => {
  const open = new Set<object>();
  const stack: Step[] = [{ t: 0, v: root, path: rootPath }];
  let steps = 0;
  let size = 0;
  // A value that shares objects is walked once per reference, so its form can grow fast: stop it
  // at a step and a character limit, before it can take the memory of the process.
  const tooLarge = (what: string) =>
    new RangeError(
      `exploreMachine: the canonical form of ${rootPath} passed ${what}; a context that shares objects is walked once per reference, so narrow it or set abstract`,
    );
  // Charge a lower bound of a text before it is built, so a long text is refused before it exists.
  const charge = (n: number) => {
    if (size + n > MAX_KEY_CHARS) throw tooLarge(`${MAX_KEY_CHARS} characters`);
  };
  const emit = (text: string) => {
    size += text.length;
    if (size > MAX_KEY_CHARS) throw tooLarge(`${MAX_KEY_CHARS} characters`);
    out.push(text);
  };
  while (stack.length > 0) {
    if (++steps > MAX_KEY_STEPS) throw tooLarge(`${MAX_KEY_STEPS} steps`);
    const step = stack.pop() as Step;
    if (step.t === 2) {
      emit(step.text);
      continue;
    }
    if (step.t === 4) {
      charge(step.key.length + 3);
      emit(`${step.comma ? "," : ""}${JSON.stringify(step.key)}:`);
      continue;
    }
    if (step.t === 3) {
      emit(step.text);
      open.delete(step.of);
      continue;
    }
    let v: unknown;
    let path: PathNode;
    if (step.t === 1) {
      path = { up: step.up, key: step.key };
      const d = gpd(step.of, step.key);
      if (!d || !hasOwn(d, "value") || !d.enumerable) return pathText(path);
      v = d.value;
    } else {
      v = step.v;
      path = step.path;
    }
    switch (typeof v) {
      case "string":
        charge(v.length + 2);
        emit(JSON.stringify(v));
        continue;
      case "number":
        if (!Number.isFinite(v)) return pathText(path);
        emit(Object.is(v, -0) ? "-0" : String(v));
        continue;
      case "boolean":
        emit(v ? "t" : "f");
        continue;
      case "object":
        break;
      default:
        return pathText(path);
    }
    if (v === null) {
      emit("n");
      continue;
    }
    const obj = v as object;
    if (open.has(obj)) return pathText(path);
    open.add(obj);
    const keys = ownKeys(obj);
    const children: Step[] = [];
    if (isArray(obj)) {
      if (getProto(obj) !== ARRAY_PROTO) return pathText(path);
      const n: unknown = gpd(obj, "length")?.value;
      if (!isSafeInteger(n) || keys.length !== (n as number) + 1) {
        for (let i = 0; i < (n as number); i++)
          if (!gpd(obj, i)) return pathText({ up: path, key: i });
        return pathText(path);
      }
      emit("[");
      for (let i = 0; i < (n as number); i++) {
        if (i > 0) children.push({ t: 2, text: "," });
        children.push({ t: 1, of: obj, key: i, up: path });
      }
      children.push({ t: 3, of: obj, text: "]" });
    } else {
      const proto: unknown = getProto(obj);
      if (proto !== OBJECT_PROTO && proto !== null) return pathText(path);
      // An own `constructor` that is locked to a value that is no object can be a native promise
      // whose brand only `then` sees, and `then` fails on it: such a value is not followed.
      const ctor = gpd(obj, "constructor");
      if (
        ctor &&
        hasOwn(ctor, "value") &&
        !ctor.writable &&
        !ctor.configurable &&
        ctor.value !== undefined &&
        (typeof ctor.value !== "object" || ctor.value === null) &&
        typeof ctor.value !== "function"
      ) {
        return pathText(path);
      }
      const names: string[] = [];
      for (const key of keys) {
        if (typeof key !== "string") return pathText(path);
        names.push(key);
      }
      names.sort();
      emit("{");
      for (let i = 0; i < names.length; i++) {
        const key = names[i] as string;
        children.push({ t: 4, key, comma: i > 0 });
        children.push({ t: 1, of: obj, key, up: path });
      }
      children.push({ t: 3, of: obj, text: "}" });
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as Step);
  }
  return null;
};

/** The canonical form of plain data, or `{ path }` of the first value that is not plain data. */
const encode = (v: unknown, path: string): string | { readonly path: string } => {
  const out: string[] = [];
  const bad = encodeInto(v, path, out);
  return bad === null ? out.join("") : { path: bad };
};

const ignore = () => {};
const PROMISE_THEN = Promise.prototype.then;

/**
 * Puts `Promise` on `key` of the first object, from `start` up to the one that holds `key`, that
 * takes it: any of them shadows the old value. Returns the way back, or `undefined` when none
 * takes it.
 */
const standIn = (start: object, key: PropertyKey): (() => void) | undefined => {
  const targets: object[] = [];
  for (let o: object | null = start, n = MAX_KEY_STEPS; o && n > 0; o = getProto(o), n--) {
    targets.push(o);
    if (gpd(o, key)) break;
  }
  for (const target of targets) {
    const own = gpd(target, key);
    try {
      Object.defineProperty(target, key, { value: Promise, configurable: true, writable: true });
      return () => {
        if (own) Object.defineProperty(target, key, own);
        else delete (target as Record<PropertyKey, unknown>)[key];
      };
    } catch {
      // An own key that is writable but not configurable takes the stand-in by value.
      if (own && hasOwn(own, "value") && own.writable) {
        try {
          (target as Record<PropertyKey, unknown>)[key] = Promise;
          return () => {
            (target as Record<PropertyKey, unknown>)[key] = own.value;
          };
        } catch {
          // This target takes no stand-in: try the next one.
        }
      }
    }
  }
  return undefined;
};

/**
 * Marks a native promise handled, so its rejection cannot end the process. The check is the
 * brand check of `then`, so a promise with a changed prototype is found, and an object that only
 * inherits `Promise.prototype` is not a promise. `then` reads `constructor` after its brand check,
 * so a `constructor` of `Promise`, or a species of `Promise` on a locked constructor object,
 * stands in while it attaches, and the old value comes back.
 */
const handlePromise = (v: unknown): boolean => {
  if ((typeof v !== "object" && typeof v !== "function") || v === null) return false;
  // `then` reads the first `constructor` on the chain, then its `Symbol.species`.
  let restore = standIn(v as object, "constructor");
  if (restore === undefined) {
    // The `constructor` is locked. When it is an object, put the stand-in on its species.
    let holder: object | null = v as object;
    for (let n = MAX_KEY_STEPS; holder && n > 0 && !gpd(holder, "constructor"); n--) {
      holder = getProto(holder);
    }
    const d = holder ? gpd(holder, "constructor") : undefined;
    const ctor: unknown = d && hasOwn(d, "value") ? d.value : undefined;
    if ((typeof ctor === "object" || typeof ctor === "function") && ctor !== null) {
      restore = standIn(ctor, Symbol.species);
    }
  }
  try {
    // A fulfillment handler too: with none, the value goes on to a promise that no code holds,
    // and a `then` getter on that value could reject it.
    PROMISE_THEN.call(v, ignore, ignore);
    return true;
  } catch {
    // Not a native promise, or one whose `constructor` or species no code can replace.
    return false;
  } finally {
    restore?.();
  }
};

/**
 * A copy of a value that `encode` showed is plain data, with the same prototypes, the same
 * attributes on each key, the same sharing of objects, and the same frozen, sealed or
 * non-extensible state, so a guard or an
 * update that reads that state sees what it would see on the value itself. Each key is defined,
 * never assigned, so a key named `__proto__` stays a key.
 */
const clonePlain = (root: unknown): unknown => {
  const box: Record<string, unknown> = Object.create(null);
  const stack: Array<[unknown, object, PropertyKey, PropertyDescriptor | undefined]> = [
    [root, box, "v", undefined],
  ];
  // The copy of each object, so a shared object has one copy. `encode` showed there is no cycle.
  const copies = new Map<object, object>();
  // Containers to lock after all keys are in, in the order they were made.
  const locks: Array<[object, object]> = [];
  while (stack.length > 0) {
    const [value, into, key, from] = stack.pop() as [
      unknown,
      object,
      PropertyKey,
      PropertyDescriptor | undefined,
    ];
    let copy: unknown = value;
    const known = typeof value === "object" && value !== null ? copies.get(value) : undefined;
    if (known !== undefined) {
      // A shared object is copied once, so the copy shares it as the value does, and a value
      // with a few objects shared many times stays a few objects.
      copy = known;
    } else if (typeof value === "object" && value !== null) {
      const array = isArray(value);
      copy = array ? [] : Object.create(getProto(value));
      for (const k of ownKeys(value)) {
        if (array && k === "length") continue;
        const d = gpd(value, k);
        stack.push([d?.value, copy as object, k, d]);
      }
      copies.set(value, copy as object);
      locks.push([value, copy as object]);
    }
    Object.defineProperty(into, key, {
      value: copy,
      enumerable: from ? from.enumerable === true : true,
      writable: from ? from.writable === true : true,
      configurable: from ? from.configurable === true : true,
    });
  }
  for (let i = locks.length - 1; i >= 0; i--) {
    const [value, copy] = locks[i] as [object, object];
    if (isArray(value) && gpd(value, "length")?.writable === false) {
      Object.defineProperty(copy, "length", { writable: false });
    }
    if (!Object.isExtensible(value)) Object.preventExtensions(copy);
  }
  return box.v;
};

/** A frozen replay entry with no prototype, so no inherited `payload` can reach `replay`. */
const entryOf = (event: string, withPayload: boolean, payload: unknown): Input => {
  const entry: { event: string; payload?: unknown } = Object.create(null);
  entry.event = event;
  if (withPayload) entry.payload = payload;
  return freeze(entry);
};

/**
 * The canonical form of a value, or null when it is not plain data. Two values are one input, or
 * one context, of a search when their forms are equal. Package-internal: `generated.ts` keys its
 * shortest search with it.
 *
 * @throws RangeError when the form passes its size limit.
 */
export const formOf = (v: unknown): string | null => {
  const k = encode(v, "");
  return typeof k === "string" ? k : null;
};

/** A value in its canonical form, or `[not plain data]`. Runs no code of the value's. */
export const formatPayload = (v: unknown): string => {
  const k = encode(v, "");
  return typeof k === "string" ? k : "[not plain data]";
};

/**
 * Explores every configuration that the domain reaches: from each start point, it tries each event
 * with no payload and each payload sample, through the machine's own `transition`, breadth first.
 * It names each deadlock, each configuration that cannot reach a terminal state, each guard or
 * update fault, each broken invariant, each unstable guard or update, each context that is not
 * plain data, and, when the search is complete, each rule that never fired and each state never
 * reached. Each issue with a trace carries the shortest one. The result holds for the supplied
 * start points and payloads, and for no others.
 *
 * Runs only guards, updates, invariants and `abstract`: no effect handler, no `correlate`, no
 * logger and no clock.
 *
 * @throws InvalidMachineDefinitionError when the machine was not made by `defineMachine`.
 * @throws TypeError when an option is malformed.
 * @throws RangeError when `maxConfigurations` or `maxDepth` is out of range.
 */
export function exploreMachine<M extends AnyMachine>(
  machine: M,
  options: ExploreOptions<NoInfer<M>>,
): Exploration<M> {
  return explore(machine, options).exploration;
}

/**
 * The range checks of `maxConfigurations` and `maxDepth`, with the errors of `exploreMachine`.
 * Package-internal: `exploreGenerated` runs them before its first case.
 *
 * @throws RangeError when a limit is out of range.
 */
export const checkBounds = (maxConfigurations: unknown, maxDepth: unknown): void => {
  if (
    maxConfigurations !== undefined &&
    (!isSafeInteger(maxConfigurations) || (maxConfigurations as number) < 1)
  ) {
    throw new RangeError("exploreMachine: maxConfigurations must be a safe integer of 1 or more");
  }
  if (maxDepth !== undefined && (!isSafeInteger(maxDepth) || (maxDepth as number) < 0)) {
    throw new RangeError("exploreMachine: maxDepth must be a safe integer of 0 or more");
  }
};

/** What left a configuration out of a search, for the message of `verifyMachine`. */
export interface ExploreBounds {
  /** The configuration limit left one out, and the developer did not set it. */
  readonly defaultLimit: number | undefined;
}

/** The exploration, and what bounded it. */
export function explore<M extends AnyMachine>(
  machine: M,
  options: ExploreOptions<NoInfer<M>>,
  // verifyMachine passes its checked top-level list here, and refuses a nested one.
  topSettled?: readonly unknown[],
): { readonly exploration: Exploration<M>; readonly bounds: ExploreBounds } {
  type State = MachineState<M>;
  type Ctx = MachineCtx<M>;
  type Issue = ExploreIssue<M>;
  type Trace = ExploreTrace<M>;

  const bundle = unwrapDefinedMachine(
    machine,
    (name) =>
      new InvalidMachineDefinitionError(
        name,
        "exploreMachine requires a machine created by defineMachine",
      ),
  );
  const { states, events, declaredStates, internal } = bundle;
  const terminalSet = new Set<string>(bundle.terminal);
  // A state is keyed by its number, so a state name of any length adds a few characters to a key.
  const stateNumber = new Map<string, number>();
  for (const st of states) if (!stateNumber.has(st)) stateNumber.set(st, stateNumber.size);
  const ruleFrom = new Map<string, string>();
  for (const edge of internal.edges)
    if (!ruleFrom.has(edge.rule)) ruleFrom.set(edge.rule, edge.from);

  // 1. Read every option before any guard runs.
  const opts = objectOf(options, OPTION_KEYS, "");
  const rawStart = field(opts, "start", "");
  if (rawStart === undefined) fail("start needs at least one start point");
  const startItems = listOf(rawStart, "start");
  if (startItems.length === 0) fail("start needs at least one start point");
  const starts: ExplorePoint<M>[] = startItems.map((item, i) => {
    const o = objectOf(item, ["state", "ctx"], `start[${i}].`);
    if (!hasOwn(o, "ctx")) fail(`start[${i}] needs a ctx`);
    const given = hasOwn(o, "state") ? field(o, "state", `start[${i}].`) : undefined;
    const state = given === undefined ? bundle.initial : given;
    if (typeof state !== "string" || !declaredStates.has(state)) {
      fail(`start[${i}].state ${describe(state)} is not a state of the machine`);
    }
    return freeze({ state: state as State, ctx: field(o, "ctx", `start[${i}].`) as Ctx });
  });

  const eventNames: readonly string[] = events;
  const payloadEvents: readonly string[] = events.filter((e) => internal.hasPayload(e));
  const payloadEventSet = new Set<string>(payloadEvents);
  const eventNameSet = new Set<string>(eventNames);
  const rawPayloads = field(opts, "payloads", "");
  const samples = new Map<string, unknown[]>();
  if (rawPayloads !== undefined) {
    const p = objectOf(rawPayloads, null, "payloads.");
    for (const key of ownKeys(p) as string[]) {
      if (!payloadEventSet.has(key)) {
        fail(
          eventNameSet.has(key)
            ? `payloads names "${key}", which takes no payload`
            : `payloads names "${key}", which the machine does not declare`,
        );
      }
      const list = listOf(field(p, key, "payloads."), `payloads.${key}`);
      if (list.some((v) => v === undefined)) fail(`payloads.${key} holds undefined`);
      samples.set(key, list);
    }
  }
  for (const event of payloadEvents) {
    if (!samples.get(event)?.length) fail(`payloads needs at least one sample for "${event}"`);
  }

  const invariantList: Array<[string, (point: ExplorePoint<M>) => unknown]> = [];
  const rawInvariants = field(opts, "invariants", "");
  if (rawInvariants !== undefined) {
    const inv = objectOf(rawInvariants, null, "invariants.");
    for (const name of ownKeys(inv) as string[]) {
      const fn = field(inv, name, "invariants.");
      if (typeof fn !== "function") fail(`invariants.${name} must be a function`);
      invariantList.push([name, fn as (point: ExplorePoint<M>) => unknown]);
    }
  }

  const rawMax = field(opts, "maxConfigurations", "");
  const maxConfigurations = rawMax === undefined ? DEFAULT_MAX_CONFIGURATIONS : rawMax;
  const maxDepth = field(opts, "maxDepth", "");
  checkBounds(maxConfigurations, maxDepth);
  const abstract = field(opts, "abstract", "");
  if (abstract !== undefined && typeof abstract !== "function") fail("abstract must be a function");

  const allowRules = new Set<string>();
  const allowDeadlocks = new Set<string>();
  const allowUnreached = new Set<string>();
  const rawAllow = field(opts, "allow", "");
  if (rawAllow !== undefined) {
    const a = objectOf(rawAllow, ["unfiredRules", "deadlocks", "unreachedStates"], "allow.");
    const read = (key: string, into: Set<string>, known: (v: string) => boolean, what: string) => {
      const raw = field(a, key, "allow.");
      if (raw === undefined) return;
      for (const v of listOf(raw, `allow.${key}`)) {
        if (typeof v !== "string" || !known(v)) {
          fail(`allow.${key} names ${describe(v)}, which is not ${what} of the machine`);
        }
        into.add(v as string);
      }
    };
    read("unfiredRules", allowRules, (v) => ruleFrom.has(v), "a rule");
    read("deadlocks", allowDeadlocks, (v) => declaredStates.has(v), "a state");
    read("unreachedStates", allowUnreached, (v) => declaredStates.has(v), "a state");
  }
  const settledSet = new Set<string>();
  const rawSettled = topSettled ?? field(opts, "settled", "");
  if (rawSettled !== undefined) {
    for (const v of topSettled ?? listOf(rawSettled, "settled")) {
      if (typeof v !== "string" || !declaredStates.has(v)) {
        const shown =
          typeof v === "object" || typeof v === "function" || typeof v === "symbol"
            ? describe(v)
            : String(v);
        throw new InvalidMachineDefinitionError(
          bundle.name,
          `settled state "${shown}" missing from transitions`,
        );
      }
      settledSet.add(v);
    }
  }

  const inputs: Input[] = [];
  for (const event of events) {
    const list = samples.get(event);
    if (list === undefined) {
      inputs.push(entryOf(event, false, undefined));
    } else {
      for (const payload of list) {
        inputs.push(entryOf(event, true, payload));
      }
    }
  }

  // 2. Breadth-first search. Each configuration is one slot of the parallel arrays below.
  const probe = machine.transition as Probe;
  const abstractFn = abstract as ((point: ExplorePoint<M>) => unknown) | undefined;
  const slotState: string[] = [];
  const slotCtx: unknown[] = [];
  const parent: number[] = [];
  const via: number[] = [];
  const depthOf: number[] = [];
  const startOf: number[] = [];
  const preds: number[][] = [];
  const index = new Map<string, number>();
  const issues: Issue[] = [];
  const fired = new Set<string>();
  // The rules checked for each mark. A set per mark keeps each rule name as the core gave it, so
  // a long name is hashed once and never joined to a mark.
  const checked: Record<string, Set<string>> = {
    "+": new Set(),
    "-": new Set(),
    g: new Set(),
    u: new Set(),
  };
  const reached = new Set<string>();
  const stuck = new Set<number>();
  const faultedSlots = new Set<number>();
  const ends: number[] = [];
  const reportedFaults = new Set<string>();
  const reportedPaths = new Set<string>();
  const reportedInvariants = new Set<string>();
  let probes = 0;
  let depth = 0;
  let bounded = false;
  let defaultLimitHit = false;
  const limitHit = () => {
    bounded = true;
    if (rawMax === undefined) defaultLimitHit = true;
  };

  /** The shortest trace to a slot, and the input tried there when `extra` is given. */
  const traceOf = (slot: number, extra?: number): Trace => {
    const entries: Input[] = extra === undefined ? [] : [inputs[extra] as Input];
    let s = slot;
    for (; (parent[s] as number) !== -1; s = parent[s] as number)
      entries.push(inputs[via[s] as number] as Input);
    entries.reverse();
    return freeze({
      start: starts[startOf[slot] as number] as ExplorePoint<M>,
      entries: freeze(entries) as unknown as readonly ReplayEntry<M>[],
    });
  };

  const keyOf = (state: string, ctx: unknown): string | { readonly path: string } => {
    const n = stateNumber.get(state);
    const head = n === undefined ? JSON.stringify(state) : `${n}:`;
    const k = encode(ctx, "ctx");
    if (typeof k !== "string" || abstractFn === undefined) {
      return typeof k === "string" ? head + k : k;
    }
    let value: unknown;
    try {
      value = abstractFn(freeze({ state: state as State, ctx: ctx as Ctx }));
    } catch (cause) {
      throw new TypeError("exploreMachine: abstract threw", { cause });
    }
    // A promise is not plain data, also with a changed prototype.
    if (handlePromise(value)) return { path: "abstract" };
    const a = encode(value, "abstract");
    return typeof a === "string" ? head + a : a;
  };

  const notPlain = (path: string, trace: () => Trace) => {
    // The configuration is left out, so the search cannot show an absence.
    bounded = true;
    if (reportedPaths.has(path)) return;
    reportedPaths.add(path);
    issues.push(freeze({ kind: "CONTEXT_NOT_PLAIN" as const, path, trace: trace() }));
  };

  const addSlot = (
    state: string,
    ctx: unknown,
    key: string,
    from: number,
    input: number,
    start: number,
  ) => {
    const slot = slotState.length;
    slotState.push(state);
    slotCtx.push(ctx);
    parent.push(from);
    via.push(input);
    const d = from === -1 ? 0 : (depthOf[from] as number) + 1;
    depthOf.push(d);
    if (d > depth) depth = d;
    startOf.push(start);
    preds.push([]);
    index.set(key, slot);
    reached.add(state);
    // A settled state is an end for the cannot-finish check, and its edges are still followed.
    if (terminalSet.has(state) || settledSet.has(state)) ends.push(slot);
    if (invariantList.length > 0) {
      const point = freeze({ state: state as State, ctx: ctx as Ctx });
      for (let j = 0; j < invariantList.length; j++) {
        const [name, fn] = invariantList[j] as (typeof invariantList)[number];
        // Numbers, not names, so a long name adds a few characters to this key.
        const once = `${j}:${stateNumber.get(state) ?? JSON.stringify(state)}`;
        if (reportedInvariants.has(once)) continue;
        let cause: unknown;
        let held = false;
        try {
          const r = fn(point);
          // A promise is not a boolean: mark it handled, so its rejection cannot end the process.
          handlePromise(r);
          if (typeof r === "boolean") held = r;
          else cause = new TypeError(`invariant "${name}" returned ${typeof r}, not a boolean`);
        } catch (err) {
          cause = err === undefined ? new TypeError(`invariant "${name}" threw undefined`) : err;
        }
        if (held) continue;
        reportedInvariants.add(once);
        const base = { kind: "INVARIANT" as const, name, state: state as State, ctx: ctx as Ctx };
        issues.push(
          freeze(
            cause === undefined
              ? { ...base, trace: traceOf(slot) }
              : { ...base, cause, trace: traceOf(slot) },
          ),
        );
      }
    }
    return slot;
  };

  for (let i = 0; i < starts.length; i++) {
    const sp = starts[i] as ExplorePoint<M>;
    const key = keyOf(sp.state, sp.ctx);
    if (typeof key !== "string") {
      // Each start is its own row: each one that is not plain data gets its own issue.
      bounded = true;
      issues.push(
        freeze({
          kind: "CONTEXT_NOT_PLAIN" as const,
          path: key.path,
          trace: freeze({ start: sp, entries: freeze([]) }),
        }),
      );
      continue;
    }
    if (index.has(key)) continue;
    if (slotState.length >= (maxConfigurations as number)) {
      limitHit();
      continue;
    }
    addSlot(sp.state, sp.ctx, key, -1, -1, i);
  }

  /** The outcome of a probe as one string, for the stability check. */
  // An outcome is a list of parts, compared part by part, so a long refused list of long rule
  // names is never joined into one string that could pass what a string can hold.
  const outcomeOf = (res: TransitionResult<string, string, string, unknown>): readonly string[] => {
    if (!res.ok) {
      // Only own fields: a failure that has no rule or refused list reads none from a prototype.
      const r = res as { reason: string; rule?: string; refused?: readonly string[] };
      const rule = hasOwn(r, "rule") ? r.rule : "";
      const refused = hasOwn(r, "refused") ? (r.refused as readonly string[]) : [];
      return [r.reason, String(rule), ...refused.map(String)];
    }
    if (!hasOwn(res, "nextCtx")) return ["ok", res.to, res.rule];
    const k = encode(res.nextCtx, "nextCtx");
    return ["ok", res.to, res.rule, typeof k === "string" ? k : `!${k.path}`];
  };
  const sameOutcome = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((part, i) => part === b[i]);

  for (let head = 0; head < slotState.length; head++) {
    const state = slotState[head] as string;
    if (terminalSet.has(state)) continue;
    const ctx = slotCtx[head];
    let enabled = false;
    let faulted = false;
    const refused: string[] = [];
    const refusedSet = new Set<string>();
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i] as Input;
      probes++;
      const ctxBefore = formOf(ctx);
      const payloadBefore = input.payload === undefined ? "" : formOf(input.payload);
      let res = probe(state, input.event, ctx, input.payload);
      let unstable = false;
      // The next context of the first run, kept as a copy when the second run may overwrite it.
      let firstNext: { readonly value: unknown } | undefined;
      const touched: readonly string[] = res.ok
        ? [res.rule]
        : res.reason === "GUARD_FAULT" || res.reason === "UPDATE_FAULT"
          ? [res.rule]
          : res.reason === "GUARD_BLOCKED"
            ? res.refused
            : [];
      // A rule has four marks: its first success, refusal, guard fault and update fault.
      const mark = res.ok
        ? "+"
        : res.reason === "GUARD_BLOCKED"
          ? "-"
          : res.reason === "GUARD_FAULT"
            ? "g"
            : "u";
      const marked = checked[mark] as Set<string>;
      if (touched.some((r) => !marked.has(r))) {
        for (const r of touched) marked.add(r);
        const ctxAfter = formOf(ctx);
        const payloadAfter = input.payload === undefined ? "" : formOf(input.payload);
        // Encode the first outcome now: the second run can change an object the first returned.
        const first = outcomeOf(res);
        // Copy a plain next context now, so the second run cannot overwrite the first outcome.
        if (
          res.ok &&
          hasOwn(res, "nextCtx") &&
          typeof encode(res.nextCtx, "nextCtx") === "string"
        ) {
          firstNext = { value: clonePlain(res.nextCtx) };
        }
        const again = probe(state, input.event, ctx, input.payload);
        // A context or a payload that a probe changed is a guard or an update that is not pure.
        const moved =
          ctxAfter !== ctxBefore ||
          formOf(ctx) !== ctxAfter ||
          payloadAfter !== payloadBefore ||
          (input.payload !== undefined && formOf(input.payload) !== payloadAfter);
        if (moved || !sameOutcome(first, outcomeOf(again))) {
          issues.push(
            freeze({
              kind: "UNSTABLE" as const,
              rule: touched[0] as string,
              trace: traceOf(head, i),
            }),
          );
          // A guard that changes its answer can hide a configuration, so the search cannot show
          // an absence. Later probes of this rule run one time.
          bounded = true;
          unstable = true;
        }
        // Go on with a third run when a run changed the context or the payload, else with the
        // first run, whose next context may since have been overwritten by the second.
        if (moved) {
          res = probe(state, input.event, ctx, input.payload);
          firstNext = undefined;
        }
      }
      if (res.ok) {
        enabled = true;
        fired.add(res.rule);
        // After a second run, the copy is the first outcome even when both outcomes look equal:
        // the second run can change the object the first returned and return a fresh equal one.
        const next =
          firstNext !== undefined ? firstNext.value : hasOwn(res, "nextCtx") ? res.nextCtx : ctx;
        const key = keyOf(res.to, next);
        if (typeof key !== "string") {
          notPlain(key.path, () => traceOf(head, i));
          continue;
        }
        let child = index.get(key);
        if (child === undefined) {
          if (maxDepth !== undefined && (depthOf[head] as number) + 1 > (maxDepth as number)) {
            bounded = true;
            continue;
          }
          if (slotState.length >= (maxConfigurations as number)) {
            limitHit();
            continue;
          }
          child = addSlot(res.to, next, key, head, i, startOf[head] as number);
        }
        (preds[child] as number[]).push(head);
      } else if (res.reason === "GUARD_FAULT" || res.reason === "UPDATE_FAULT") {
        faulted = true;
        faultedSlots.add(head);
        if (!reportedFaults.has(res.rule)) {
          reportedFaults.add(res.rule);
          issues.push(
            freeze({
              kind: "FAULT" as const,
              reason: res.reason,
              rule: res.rule,
              cause: res.cause,
              trace: traceOf(head, i),
            }),
          );
        }
      } else if (res.reason === "GUARD_BLOCKED") {
        for (const r of res.refused) {
          if (refusedSet.has(r)) continue;
          refusedSet.add(r);
          refused.push(r);
        }
      }
    }
    if (enabled) continue;
    stuck.add(head);
    if (faulted) continue;
    if (allowDeadlocks.has(state)) {
      ends.push(head);
      continue;
    }
    issues.push(
      freeze({
        kind: "DEADLOCK" as const,
        state: state as State,
        ctx: ctx as Ctx,
        refused: freeze(refused),
        trace: traceOf(head),
      }),
    );
  }

  // 3. Checks of absence: only a complete and exact search can show them.
  if (!bounded && abstractFn === undefined) {
    if (terminalSet.size > 0) {
      const canFinish = new Uint8Array(slotState.length);
      const queue = [...ends];
      for (const s of queue) canFinish[s] = 1;
      for (let q = 0; q < queue.length; q++) {
        for (const p of preds[queue[q] as number] as number[]) {
          if (canFinish[p] === 0) {
            canFinish[p] = 1;
            queue.push(p);
          }
        }
      }
      const shown = new Set<string>();
      for (let s = 0; s < slotState.length; s++) {
        const state = slotState[s] as string;
        if (canFinish[s] === 1 || stuck.has(s) || faultedSlots.has(s) || shown.has(state)) continue;
        shown.add(state);
        issues.push(
          freeze({
            kind: "CANNOT_FINISH" as const,
            state: state as State,
            ctx: slotCtx[s] as Ctx,
            trace: traceOf(s),
          }),
        );
      }
    }
    for (const [rule, from] of ruleFrom) {
      // A rule that faulted has its FAULT: one defect gives one issue.
      if (
        reached.has(from) &&
        !fired.has(rule) &&
        !reportedFaults.has(rule) &&
        !allowRules.has(rule)
      ) {
        issues.push(freeze({ kind: "RULE_NEVER_FIRED" as const, rule }));
      }
    }
    for (const state of states) {
      if (!reached.has(state) && !allowUnreached.has(state)) {
        issues.push(freeze({ kind: "STATE_NEVER_REACHED" as const, state: state as State }));
      }
    }
  }

  const exploration: Exploration<M> = freeze({
    coverage: bounded ? ("bounded" as const) : ("complete" as const),
    exact: abstractFn === undefined,
    configurations: slotState.length,
    probes,
    depth,
    issues: freeze(issues),
  });
  return freeze({
    exploration,
    bounds: freeze({ defaultLimit: defaultLimitHit ? DEFAULT_MAX_CONFIGURATIONS : undefined }),
  });
}

const OPTION_KEYS: readonly string[] = [
  "start",
  "payloads",
  "invariants",
  "maxConfigurations",
  "maxDepth",
  "abstract",
  "allow",
  "settled",
];
