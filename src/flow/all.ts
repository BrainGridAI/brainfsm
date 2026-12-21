import type {
  AnyMachine,
  MachineCtx,
  MachineState,
  TransitionFailure,
  TransitionResult,
  TransitionSuccess,
} from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";

const freeze = Object.freeze;
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const gpd = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};
/** The subjects that `subject` made: no other object passes `transitionAll`. */
const MADE = new WeakSet<object>();

/** One record to check: a machine, the record's state and context, and an optional key. */
export interface Subject<M extends AnyMachine = AnyMachine> {
  readonly machine: M;
  readonly state: MachineState<M>;
  readonly ctx: MachineCtx<M>;
  readonly key?: string;
}

/** Every subject accepted the event, or the first one that refused and why. */
export type TransitionAllResult =
  | {
      readonly ok: true;
      /** One success per subject, in the order of the list. */
      readonly results: readonly TransitionSuccess<string, string, string>[];
    }
  | {
      readonly ok: false;
      /** The position of the subject that refused. */
      readonly at: number;
      readonly key: string | undefined;
      readonly failure: TransitionFailure<string, string>;
    };

/**
 * Makes a frozen subject for `transitionAll`.
 *
 * @throws TypeError when the machine was not made by `defineMachine`, or `key` is neither a
 * string nor absent.
 */
export function subject<M extends AnyMachine>(
  machine: M,
  state: MachineState<M>,
  ctx: MachineCtx<M>,
  key?: string,
): Subject<M> {
  unwrapDefinedMachine(
    machine,
    (name) => new TypeError(`subject needs a machine made by defineMachine, got "${name}"`),
  );
  if (key !== undefined && typeof key !== "string") {
    throw new TypeError("a subject key must be a string");
  }
  const made = freeze(key === undefined ? { machine, state, ctx } : { machine, state, ctx, key });
  MADE.add(made);
  return made;
}

/**
 * Checks one event against several subjects, in order, through each subject's own machine. Returns
 * every success, or stops at the first refusal and names its position and key. Writes nothing:
 * write every success in one transaction of your own store, or none.
 *
 * @throws TypeError when `subjects` is not an array, an item was not made by `subject` or is a
 * hole or an accessor, or two subjects have the same key. No guard runs before this check.
 */
export function transitionAll(
  subjects: readonly Subject[],
  event: string,
  payload?: unknown,
): TransitionAllResult {
  const list: Subject[] = [];
  try {
    if (!Array.isArray(subjects)) throw 0;
    // The own length, read as data: a `length` get through a proxy can run caller code.
    const length = gpd(subjects, "length")?.value;
    if (!Number.isSafeInteger(length) || length < 0) throw 0;
    const keys = new Set<string>();
    for (let i = 0; i < length; i++) {
      const d = gpd(subjects, i);
      const item: unknown = d && "value" in d ? d.value : undefined;
      if (typeof item !== "object" || item === null || !MADE.has(item)) throw 0;
      const s = item as Subject;
      // A subject without a key has no own key: an inherited one is never read.
      const key = Object.hasOwn(s, "key") ? s.key : undefined;
      if (key !== undefined) {
        if (keys.has(key)) throw 0;
        keys.add(key);
      }
      list.push(s);
    }
  } catch {
    throw new TypeError(
      "transitionAll needs an array of subjects made by subject, with no key used twice",
    );
  }
  const results: TransitionSuccess<string, string, string>[] = [];
  for (let at = 0; at < list.length; at++) {
    const s = list[at] as Subject;
    const res = (
      s.machine.transition as (
        st: string,
        e: string,
        c: unknown,
        p: unknown,
      ) => TransitionResult<string, string, string>
    )(s.state, event, s.ctx, payload);
    if (!res.ok) {
      const key = Object.hasOwn(s, "key") ? s.key : undefined;
      return freeze({ ok: false as const, at, key, failure: res });
    }
    results.push(res);
  }
  return freeze({ ok: true as const, results: freeze(results) });
}
