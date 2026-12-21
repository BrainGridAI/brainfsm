export interface ContextMarker<Ctx> {
  readonly __context?: ((ctx: Ctx) => Ctx) | undefined;
}

export interface PayloadMarker<P> {
  readonly __payload: true;
  readonly __type?: (() => P) | undefined;
}

export type EventsRecord = Record<string, PayloadMarker<unknown> | null>;

type IsAny<T> = 0 extends 1 & T ? true : false;

export type EventPayloadTag<EventsMap, E> = E extends keyof EventsMap
  ? IsAny<EventsMap[E]> extends true
    ? "none"
    : [Extract<EventsMap[E], PayloadMarker<unknown>>] extends [never]
      ? "none"
      : [EventsMap[E]] extends [PayloadMarker<unknown>]
        ? "payload"
        : "mixed"
  : "none";

export type EventPayload<EventsMap, E> = E extends keyof EventsMap
  ? IsAny<EventsMap[E]> extends true
    ? undefined
    : EventsMap[E] extends PayloadMarker<infer P>
      ? P
      : undefined
  : undefined;

export type IntersectEventPayloads<EventsMap, E> = (
  E extends keyof EventsMap
    ? IsAny<EventsMap[E]> extends true
      ? never
      : EventsMap[E] extends PayloadMarker<infer P>
        ? (arg: P) => void
        : never
    : never
) extends (arg: infer I) => void
  ? I
  : never;

export type PayloadArgs<EventsMap, E> = [EventPayloadTag<EventsMap, E>] extends ["none"]
  ? []
  : [EventPayloadTag<EventsMap, E>] extends ["payload"]
    ? [payload: IntersectEventPayloads<EventsMap, E>]
    : [payload: never];

export interface GuardInput<Event extends string, Ctx, Payload> {
  readonly ctx: Ctx;
  readonly event: Event;
  readonly payload: Payload;
}

/**
 * Data an effect intent may carry: a string, a finite number, a boolean, `null`, a dense array of
 * plain data, or a plain object of plain data. `defineMachine` copies it and freezes the copy.
 */
export type PlainData =
  | string
  | number
  | boolean
  | null
  | readonly PlainData[]
  | { readonly [key: string]: PlainData };

/** An effect of a branch: its tag, or an object with the tag as `type` and optional `data`. */
export type EffectEntry<Effect extends string> =
  | Effect
  | { readonly type: Effect; readonly data?: PlainData | undefined };

/** One effect of a committed transition, with a stable id per rule and position. */
export interface EffectIntent<Effect extends string = string> {
  readonly type: Effect;
  /** `<rule>#<position>`: the rule id of the branch and the position of the entry in its list. */
  readonly id: string;
  readonly data?: PlainData | undefined;
}

export interface TransitionBranch<
  State extends string,
  Event extends string,
  Ctx,
  Payload,
  Effect extends string,
> {
  readonly to: State;
  /**
   * Stable name of this branch inside its cell: 1 to 64 ASCII characters, a letter or `_` first,
   * then letters, digits, `_`, `.` or `-`. The branch's rule id is `<from>:<event>:<id>`, or
   * `<from>:<event>:<index>` when `id` is absent.
   */
  readonly id?: string | undefined;
  readonly guard?: ((input: GuardInput<Event, Ctx, Payload>) => boolean) | undefined;
  /**
   * Computes the next context, after the guard returns `true` (or at once with no guard). It must
   * be pure and synchronous and must not change `ctx`: a replay calls it again. The success carries
   * its value as `nextCtx`. A throw, `undefined` or a promise is `UPDATE_FAULT`.
   */
  readonly update?: ((input: GuardInput<Event, Ctx, Payload>) => Ctx) | undefined;
  readonly effects?: readonly EffectEntry<Effect>[] | undefined;
}

export interface SharedTransitionBlock<
  State extends string,
  EventsMap extends EventsRecord,
  Ctx,
  Effect extends string,
> {
  readonly from: readonly NoInfer<State>[];
  readonly on: {
    readonly [E in Extract<keyof EventsMap, string>]?:
      | readonly TransitionBranch<
          NoInfer<State>,
          E,
          NoInfer<Ctx>,
          EventPayload<EventsMap, E>,
          Effect
        >[]
      | undefined;
  };
}

type NonBuiltinCorrelationShape = {
  readonly [Symbol.iterator]?: never;
  readonly [Symbol.toStringTag]?: never;
  readonly [Symbol.toPrimitive]?: never;
  readonly [Symbol.match]?: never;
  readonly [Symbol.hasInstance]?: never;
  readonly toFixed?: never;
};

export type CorrelationObject =
  | ({ readonly [key: string]: unknown } & NonBuiltinCorrelationShape)
  | (object & NonBuiltinCorrelationShape);

export interface MachineConfig<
  Ctx,
  EventsMap extends EventsRecord,
  State extends string,
  Effect extends string,
  Terminal extends State,
> {
  readonly name: string;
  readonly context?: ContextMarker<Ctx> | undefined;
  readonly events: EventsMap;
  readonly initial: NoInfer<State>;
  readonly terminal?: readonly Terminal[] | undefined;
  readonly transitions: {
    readonly [S in State]: {
      readonly [E in Extract<keyof EventsMap, string>]?:
        | readonly TransitionBranch<NoInfer<State>, E, Ctx, EventPayload<EventsMap, E>, Effect>[]
        | undefined;
    };
  };
  readonly shared?: readonly SharedTransitionBlock<State, EventsMap, Ctx, Effect>[] | undefined;
  readonly correlate?: ((ctx: Ctx) => CorrelationObject) | undefined;
}

export type TransitionSuccess<
  State extends string,
  Event extends string,
  Effect extends string,
  Ctx = unknown,
> = {
  readonly ok: true;
  readonly from: State;
  readonly event: Event;
  readonly to: State;
  readonly effects: readonly Effect[];
  /** Rule id of the branch taken: `<from>:<event>:<id|index>`, with `\\` and `:` in names escaped. */
  readonly rule: string;
  /** One intent per entry of `effects`, in order, each frozen with its data. */
  readonly intents: readonly EffectIntent<Effect>[];
  /** The value the branch's `update` returned. Present only when the branch has `update`. */
  readonly nextCtx?: Ctx;
};

export type TransitionFailureReason =
  | "NO_TRANSITION"
  | "GUARD_BLOCKED"
  | "GUARD_FAULT"
  | "UPDATE_FAULT"
  | "MISSING_PAYLOAD"
  | "UNKNOWN_STATE"
  | "UNKNOWN_EVENT";

export type TransitionFailure<State extends string, Event extends string> =
  | {
      readonly ok: false;
      readonly from: State;
      readonly event: Event;
      /** The state and the event are declared, and the cell has no edge. */
      readonly reason: "NO_TRANSITION";
    }
  | {
      readonly ok: false;
      readonly from: State;
      readonly event: Event;
      /** The event is declared with `payload()` and the payload is `undefined`. No guard ran. */
      readonly reason: "MISSING_PAYLOAD";
    }
  | {
      readonly ok: false;
      /** The caller's value, echoed as given. */
      readonly from: State;
      readonly event: Event;
      /** The state is not declared. Checked first. */
      readonly reason: "UNKNOWN_STATE";
    }
  | {
      readonly ok: false;
      readonly from: State;
      /** The caller's value, echoed as given. */
      readonly event: Event;
      /** The state is declared and the event is not. */
      readonly reason: "UNKNOWN_EVENT";
    }
  | {
      readonly ok: false;
      readonly from: State;
      readonly event: Event;
      /** Each branch has a guard, and each guard returned `false`. */
      readonly reason: "GUARD_BLOCKED";
      /** Rule ids of the branches evaluated, in order. */
      readonly refused: readonly string[];
    }
  | {
      readonly ok: false;
      readonly from: State;
      readonly event: Event;
      /** A guard threw, or returned a value that is not a boolean. No later branch ran. */
      readonly reason: "GUARD_FAULT";
      /** Rule id of the faulting branch. */
      readonly rule: string;
      /** Index of the faulting branch in its cell. */
      readonly branch: number;
      /** The thrown value, or a `TypeError` for a non-boolean result. Not copied and not frozen. */
      readonly cause: unknown;
    }
  | {
      readonly ok: false;
      readonly from: State;
      readonly event: Event;
      /** An update threw, or returned `undefined` or a promise. No later branch ran. */
      readonly reason: "UPDATE_FAULT";
      /** Rule id of the faulting branch. */
      readonly rule: string;
      /** Index of the faulting branch in its cell. */
      readonly branch: number;
      /** The thrown value, or a `TypeError` for an invalid return. Not copied and not frozen. */
      readonly cause: unknown;
    };

export type TransitionResult<
  State extends string,
  Event extends string,
  Effect extends string,
  Ctx = unknown,
> = TransitionSuccess<State, Event, Effect, Ctx> | TransitionFailure<State, Event>;

export interface MachineBase<
  State extends string,
  Event extends string,
  Ctx,
  Effect extends string,
  Terminal extends State,
  EventsMap,
> {
  readonly name: string;
  readonly initial: State;
  readonly states: readonly State[];
  readonly terminal: readonly Terminal[];
  readonly events: readonly Event[];
  /**
   * Returns events declared from `state` in definition order.
   * When `ctx` is supplied, events whose branches all carry context-only guards that fail against `ctx` are excluded;
   * payload-requiring events remain included until checked with `can(state, event, ctx, payload)`.
   */
  validEvents(state: State, ctx?: Ctx | undefined): readonly Event[];
  isTerminal(state: State): state is Terminal;
  /** Phantom type carrier; never set at runtime. Preserves MachineState/MachineEvent/etc. extractors across ESM and CJS boundaries. */
  readonly __machineTypes?:
    | {
        readonly state: State;
        readonly event: Event;
        readonly ctx: Ctx;
        readonly effect: Effect;
        readonly terminal: Terminal;
        readonly eventsMap: EventsMap;
      }
    | undefined;
}

export interface Machine<
  State extends string,
  Event extends string,
  Ctx,
  Effect extends string,
  Terminal extends State,
  EventsMap,
> extends MachineBase<State, Event, Ctx, Effect, Terminal, EventsMap> {
  transition<E extends Event>(
    state: State,
    event: E,
    ctx: Ctx,
    ...payload: PayloadArgs<EventsMap, E>
  ): TransitionResult<State, E, Effect, Ctx>;
  assert<E extends Event>(
    state: State,
    event: E,
    ctx: Ctx,
    ...payload: PayloadArgs<EventsMap, E>
  ): TransitionSuccess<State, E, Effect, Ctx>;
  can<E extends Event>(
    state: State,
    event: E,
    ctx: Ctx,
    ...payload: PayloadArgs<EventsMap, E>
  ): boolean;
}

// biome-ignore lint/suspicious/noExplicitAny: structural variance base shared across ESM (.d.mts) and CJS (.d.cts)
export interface AnyMachine extends MachineBase<any, any, any, any, any, any> {
  // biome-ignore lint/suspicious/noExplicitAny: untyped escape-hatch signature compatible across ESM and CJS boundaries
  transition(state: any, event: any, ctx?: any, ...payload: any[]): TransitionResult<any, any, any>;
  // biome-ignore lint/suspicious/noExplicitAny: untyped escape-hatch signature compatible across ESM and CJS boundaries
  assert(state: any, event: any, ctx?: any, ...payload: any[]): TransitionSuccess<any, any, any>;
  // biome-ignore lint/suspicious/noExplicitAny: untyped escape-hatch signature compatible across ESM and CJS boundaries
  can(state: any, event: any, ctx?: any, ...payload: any[]): boolean;
}
// biome-ignore lint/suspicious/noExplicitAny: conditional type extractor
export type MachineState<M> = M extends MachineBase<infer S, any, any, any, any, any> ? S : never;
// biome-ignore lint/suspicious/noExplicitAny: conditional type extractor
export type MachineEvent<M> = M extends MachineBase<any, infer E, any, any, any, any> ? E : never;
// biome-ignore lint/suspicious/noExplicitAny: conditional type extractor
export type MachineCtx<M> = M extends MachineBase<any, any, infer C, any, any, any> ? C : never;
export type MachineEffect<M> =
  // biome-ignore lint/suspicious/noExplicitAny: conditional type extractor
  M extends MachineBase<any, any, any, infer Ef, any, any> ? Ef : never;
export type MachineTerminal<M> =
  // biome-ignore lint/suspicious/noExplicitAny: conditional type extractor
  M extends MachineBase<any, any, any, any, infer T, any> ? T : never;
export type MachineEventsMap<M> =
  // biome-ignore lint/suspicious/noExplicitAny: conditional type extractor
  M extends MachineBase<any, any, any, any, any, infer EM> ? EM : never;

export interface InternalEdgeDescriptor {
  readonly from: string;
  readonly to: string;
  readonly event: string;
  readonly branchIndex: number;
  readonly rule: string;
  readonly guard: ((input: never) => boolean) | null;
  readonly effects: readonly string[];
  readonly shared: boolean;
}

export interface MachineInternal<
  State extends string,
  Event extends string,
  Ctx,
  Effect extends string,
> {
  readonly correlate: ((ctx: Ctx) => object) | undefined;
  readonly edges: readonly InternalEdgeDescriptor[];
  hasPayload(event: Event): boolean;
  evaluate<E extends Event>(
    state: State,
    event: E,
    ctx: Ctx,
    payload: unknown,
  ): TransitionResult<State, E, Effect, Ctx>;
}
