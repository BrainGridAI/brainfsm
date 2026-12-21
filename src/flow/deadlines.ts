import { InvalidMachineDefinitionError } from "../core/errors.js";
import type { AnyMachine, MachineEvent, MachineState } from "../core/types.js";
import { unwrapDefinedMachine } from "../core/verify-internal.js";

const freeze = Object.freeze;
/** An own property descriptor with no prototype: `value` and `get` are read from it alone. */
const gpd = (o: unknown, k: PropertyKey): PropertyDescriptor | undefined => {
  const d = Object.getOwnPropertyDescriptor(o as object, k);
  return d && Object.setPrototypeOf(d, null);
};
const getProto = Object.getPrototypeOf;
const ownKeys = Reflect.ownKeys;
const OBJECT_PROTO = Object.prototype;
const isFiniteNumber = Number.isFinite;
const isSafeInteger = Number.isSafeInteger;

/** One deadline: after `after` milliseconds in the state, send the event `send`. */
export interface Deadline<Event extends string = string> {
  readonly after: number;
  readonly send: Event;
}

/** The deadlines of a machine, by state. */
export type DeadlineRecord<M extends AnyMachine> = {
  readonly [S in MachineState<M>]?: Deadline<MachineEvent<M>>;
};

/** A frozen deadline table, checked against its machine. It reads no clock. */
export interface DeadlineTable<M extends AnyMachine> {
  /** The frozen deadline of a state, or `undefined` when the state has none. */
  of(state: MachineState<M>): Deadline<MachineEvent<M>> | undefined;
  /**
   * The event to send when the state's deadline has passed (`now - enteredAt >= after`), else
   * `undefined`. Pass both times from a clock you observed; the table never reads one.
   *
   * @throws RangeError when `enteredAt` or `now` is not a finite number.
   */
  due(state: MachineState<M>, enteredAt: number, now: number): MachineEvent<M> | undefined;
}

/** The own, enumerable, string-keyed data properties of a plain object, or null. */
const plainEntries = (v: unknown): Array<[string, unknown]> | null => {
  if (v === null || typeof v !== "object") return null;
  const proto: unknown = getProto(v);
  if (proto !== OBJECT_PROTO && proto !== null) return null;
  const out: Array<[string, unknown]> = [];
  for (const key of ownKeys(v)) {
    if (typeof key !== "string") return null;
    const d = gpd(v, key);
    if (!d?.enumerable || !("value" in d)) return null;
    out.push([key, d.value]);
  }
  return out;
};

/**
 * Declares a deadline per state of a machine, checked against the machine: each state is declared
 * and not terminal, and each event is declared with no payload and has an edge from that state.
 *
 * @throws InvalidMachineDefinitionError when the machine was not made by `defineMachine`, or an
 * entry fails a check: an `after` that is not an integer from 1 to `Number.MAX_SAFE_INTEGER`, a
 * key other than `after` and `send`, a getter, or a record or entry that is not a plain object.
 */
export function deadlines<M extends AnyMachine>(
  machine: M,
  table: DeadlineRecord<M>,
): DeadlineTable<M> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;
  const bundle = unwrapDefinedMachine(
    machine,
    (name) =>
      new InvalidMachineDefinitionError(name, "deadlines needs a machine made by defineMachine"),
  );
  const name = bundle.name;
  const terminal = new Set<string>(bundle.terminal);
  const entries = new Map<string, Deadline<Event>>();
  let bad = "";
  try {
    const record = plainEntries(table);
    if (!record) {
      bad = "the deadline record";
      throw 0;
    }
    for (const [state, raw] of record) {
      bad = `the deadline of "${state}"`;
      if (!bundle.declaredStates.has(state) || terminal.has(state)) throw 0;
      const fields = plainEntries(raw);
      if (fields?.length !== 2) throw 0;
      const f = new Map(fields);
      const after = f.get("after");
      const send = f.get("send");
      if (typeof after !== "number" || !isSafeInteger(after) || after < 1) throw 0;
      if (typeof send !== "string" || !bundle.declaredEvents.has(send)) throw 0;
      if (bundle.internal.hasPayload(send as Event)) throw 0;
      if (!machine.validEvents(state as State).includes(send)) throw 0;
      entries.set(state, freeze({ after, send: send as Event }));
    }
  } catch {
    throw new InvalidMachineDefinitionError(name, `invalid ${bad || "deadline record"}`);
  }
  return freeze({
    of: (state: State) => entries.get(state),
    due: (state: State, enteredAt: number, now: number) => {
      if (!isFiniteNumber(enteredAt) || !isFiniteNumber(now)) {
        throw new RangeError("due needs finite enteredAt and now");
      }
      const entry = entries.get(state);
      return entry && now - enteredAt >= entry.after ? entry.send : undefined;
    },
  });
}
