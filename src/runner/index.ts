import { safeCorrelate } from "../core/correlate.js";
import {
  EffectsFailedError,
  EntityNotFoundError,
  GuardBlockedError,
  InvalidRunnerConfigError,
  NoTransitionError,
  OwnershipLostError,
  TransitionConflictError,
} from "../core/errors.js";
import type {
  AnyMachine,
  EventPayload,
  MachineCtx,
  MachineEffect,
  MachineEvent,
  MachineEventsMap,
  MachineInternal,
  MachineState,
  PayloadMarker,
} from "../core/types.js";

export {
  EffectsFailedError,
  EntityNotFoundError,
  GuardBlockedError,
  InvalidRunnerConfigError,
  NoTransitionError,
  OwnershipLostError,
  TransitionConflictError,
} from "../core/errors.js";

export const MAX_RUNNER_ATTEMPTS = 16;

const INTERNAL_KEY = Symbol.for("brainfsm.internal");
const freeze = Object.freeze;
const EMPTY_FAILURES: readonly never[] = freeze([]);

export interface FsmLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface LoadedSnapshot<State extends string, Ctx, Token, Row> {
  readonly state: State;
  readonly ctx: Ctx;
  readonly token?: Token;
  readonly row: Row;
}

export type CasWriteResult<State extends string, Ctx, Token, Row> =
  | { readonly applied: true; readonly row: Row }
  | { readonly applied: false; readonly current?: LoadedSnapshot<State, Ctx, Token, Row> | null };

export interface BrainFsmAdapter<
  State extends string,
  Event extends string,
  Ctx,
  Effect extends string,
  Key,
  Token,
  Row,
  EventsMap,
> {
  load(key: Key): Promise<LoadedSnapshot<State, Ctx, Token, Row> | null>;
  compareAndSet<E extends Event>(input: {
    readonly key: Key;
    readonly from: State;
    readonly to: State;
    readonly token: Token | undefined;
    readonly event: E;
    readonly effects: readonly Effect[];
    readonly ctx: Ctx;
    readonly payload: EventPayload<EventsMap, E>;
    readonly row: Row;
    readonly attempt: number;
  }): Promise<CasWriteResult<State, Ctx, Token, Row>>;
}

export type AdapterFor<
  M extends AnyMachine,
  Key,
  Token = undefined,
  Row = MachineCtx<M>,
> = BrainFsmAdapter<
  MachineState<M>,
  MachineEvent<M>,
  MachineCtx<M>,
  MachineEffect<M>,
  Key,
  Token,
  Row,
  MachineEventsMap<M>
>;

export interface EffectFailure<Effect extends string> {
  readonly effect: Effect;
  readonly error: unknown;
}

export type EffectHandler<
  State extends string,
  Event extends string,
  Ctx,
  Key,
  Row,
  EventsMap,
> = (input: {
  readonly key: Key;
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly ctx: Ctx;
  readonly payload: EventPayload<EventsMap, Event>;
  readonly row: Row;
  readonly attempts: number;
}) => Promise<void> | void;

export type RunnerConfig<M extends AnyMachine, Key, Token, Row> = {
  readonly adapter: BrainFsmAdapter<
    MachineState<M>,
    MachineEvent<M>,
    MachineCtx<M>,
    MachineEffect<M>,
    Key,
    Token,
    Row,
    MachineEventsMap<M>
  >;
  readonly maxAttempts?: number;
  readonly logger?: FsmLogger;
} & ([MachineEffect<M>] extends [never]
  ? { readonly effects?: undefined }
  : {
      readonly effects: {
        readonly [K in MachineEffect<M>]: EffectHandler<
          MachineState<M>,
          MachineEvent<M>,
          MachineCtx<M>,
          Key,
          Row,
          MachineEventsMap<M>
        >;
      };
    });

export type DispatchOptions<State extends string, Ctx, Token, Row, EventsMap, E> = {
  readonly isOwned?: (snapshot: LoadedSnapshot<State, Ctx, Token, Row>) => boolean;
  readonly deferEffects?: (runPostCommit: () => Promise<void>) => void;
} & (E extends keyof EventsMap
  ? EventsMap[E] extends PayloadMarker<infer P>
    ? { readonly payload: P }
    : { readonly payload?: undefined }
  : { readonly payload?: undefined });

export type DispatchSuccess<
  State extends string,
  Event extends string,
  Effect extends string,
  Row,
> = {
  readonly ok: true;
  readonly from: State;
  readonly to: State;
  readonly event: Event;
  readonly effects: readonly Effect[];
  readonly row: Row;
  readonly attempts: number;
  readonly effectErrors: readonly EffectFailure<Effect>[];
};

export type DispatchFailure<State extends string, Event extends string> =
  | {
      readonly ok: false;
      readonly reason: "NOT_FOUND" | "CONFLICT" | "OWNERSHIP_LOST";
      readonly event: Event;
      readonly attempts: number;
    }
  | {
      readonly ok: false;
      readonly reason: "NO_TRANSITION" | "GUARD_BLOCKED";
      readonly from: State;
      readonly event: Event;
      readonly attempts: number;
    };

type DispatchOptionArgs<
  M extends AnyMachine,
  Token,
  Row,
  E extends MachineEvent<M>,
> = E extends keyof MachineEventsMap<M>
  ? MachineEventsMap<M>[E] extends PayloadMarker<unknown>
    ? [options: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>]
    : [
        options?: DispatchOptions<
          MachineState<M>,
          MachineCtx<M>,
          Token,
          Row,
          MachineEventsMap<M>,
          E
        >,
      ]
  : [options?: DispatchOptions<MachineState<M>, MachineCtx<M>, Token, Row, MachineEventsMap<M>, E>];

export interface Runner<M extends AnyMachine, Key, Token, Row> {
  dispatch<E extends MachineEvent<M>>(
    key: Key,
    event: E,
    ...options: DispatchOptionArgs<M, Token, Row, E>
  ): Promise<
    DispatchSuccess<MachineState<M>, E, MachineEffect<M>, Row> | DispatchFailure<MachineState<M>, E>
  >;
  dispatchOrThrow<E extends MachineEvent<M>>(
    key: Key,
    event: E,
    ...options: DispatchOptionArgs<M, Token, Row, E>
  ): Promise<DispatchSuccess<MachineState<M>, E, MachineEffect<M>, Row>>;
}

function formatErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createRunner<M extends AnyMachine, Key, Token = undefined, Row = unknown>(
  machine: M,
  config: RunnerConfig<M, Key, Token, Row>,
): Runner<M, Key, Token, Row> {
  type State = MachineState<M>;
  type Event = MachineEvent<M>;
  type Ctx = MachineCtx<M>;
  type Effect = MachineEffect<M>;
  type EventsMap = MachineEventsMap<M>;

  const internal = (machine as unknown as Record<symbol, unknown> | null)?.[INTERNAL_KEY] as
    | MachineInternal<State, Event, Ctx, Effect>
    | undefined;
  if (!internal || typeof internal.evaluate !== "function") {
    throw new InvalidRunnerConfigError("machine must be created with defineMachine");
  }

  if (
    !config ||
    typeof config.adapter?.load !== "function" ||
    typeof config.adapter?.compareAndSet !== "function"
  ) {
    throw new InvalidRunnerConfigError("adapter must provide load and compareAndSet functions");
  }

  const maxAttempts = config.maxAttempts ?? 1;
  if (
    typeof maxAttempts !== "number" ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > MAX_RUNNER_ATTEMPTS
  ) {
    throw new InvalidRunnerConfigError(
      `maxAttempts must be an integer between 1 and ${MAX_RUNNER_ATTEMPTS} (got ${String(config.maxAttempts)})`,
    );
  }

  const effectHandlers = (config as { readonly effects?: Record<string, unknown> }).effects;
  for (const edge of internal.edges) {
    for (const ef of edge.effects) {
      if (typeof effectHandlers?.[ef] !== "function") {
        throw new InvalidRunnerConfigError(`[${machine.name}] missing effect handler for "${ef}"`);
      }
    }
  }

  const { adapter, logger } = config;

  const loadSafe = async <Ev extends Event>(
    key: Key,
    event: Ev,
    attempt: number,
  ): Promise<LoadedSnapshot<State, Ctx, Token, Row> | null> => {
    try {
      return await adapter.load(key);
    } catch (err) {
      logger?.error(`[${machine.name}] Adapter failed`, {
        machineName: machine.name,
        event,
        attempts: attempt,
        error: formatErr(err),
      });
      throw err;
    }
  };

  const dispatch = async <Ev extends Event>(
    key: Key,
    event: Ev,
    ...optionArgs: DispatchOptionArgs<M, Token, Row, Ev>
  ): Promise<DispatchSuccess<State, Ev, Effect, Row> | DispatchFailure<State, Ev>> => {
    const opts = optionArgs[0];
    const isOwned = opts?.isOwned;
    const deferEffects = opts?.deferEffects;
    const payloadVal = opts?.payload as EventPayload<EventsMap, Ev>;

    let attempt = 1;
    const initialSnapshot: LoadedSnapshot<State, Ctx, Token, Row> | null = await loadSafe(
      key,
      event,
      attempt,
    );
    if (initialSnapshot === null) {
      return freeze({
        ok: false as const,
        reason: "NOT_FOUND" as const,
        event,
        attempts: 1,
      });
    }
    let snapshot: LoadedSnapshot<State, Ctx, Token, Row> = initialSnapshot;

    while (true) {
      if (isOwned && !isOwned(snapshot)) {
        if (logger) {
          const corr = safeCorrelate(internal.correlate, snapshot.ctx);
          logger.warn(`[${machine.name}] Ownership lost on "${event}"`, {
            ...corr,
            machineName: machine.name,
            from: snapshot.state,
            event,
            attempts: attempt,
          });
        }
        return freeze({
          ok: false as const,
          reason: "OWNERSHIP_LOST" as const,
          event,
          attempts: attempt,
        });
      }

      const { result: evalRes, guardError } = internal.evaluate(
        snapshot.state,
        event,
        snapshot.ctx,
        payloadVal,
      );

      if (!evalRes.ok) {
        if (logger) {
          const corr = safeCorrelate(internal.correlate, snapshot.ctx);
          if (evalRes.reason === "NO_TRANSITION") {
            const logFn = attempt > 1 ? logger.info.bind(logger) : logger.warn.bind(logger);
            logFn(`[${machine.name}] NoTransition from "${snapshot.state}" on "${event}"`, {
              ...corr,
              machineName: machine.name,
              from: snapshot.state,
              event,
              attempts: attempt,
            });
          } else {
            logger.warn(`[${machine.name}] Guard blocked from "${snapshot.state}" on "${event}"`, {
              ...corr,
              machineName: machine.name,
              from: snapshot.state,
              event,
              attempts: attempt,
              ...(guardError !== undefined ? { guardError: formatErr(guardError) } : {}),
            });
          }
        }
        return freeze({
          ok: false as const,
          reason: evalRes.reason,
          from: snapshot.state,
          event,
          attempts: attempt,
        });
      }

      let casRes: CasWriteResult<State, Ctx, Token, Row>;
      try {
        casRes = await adapter.compareAndSet({
          key,
          from: evalRes.from,
          to: evalRes.to,
          token: snapshot.token,
          event,
          effects: evalRes.effects,
          ctx: snapshot.ctx,
          payload: payloadVal,
          row: snapshot.row,
          attempt,
        });
      } catch (err) {
        logger?.error(`[${machine.name}] Adapter failed`, {
          machineName: machine.name,
          from: evalRes.from,
          to: evalRes.to,
          event,
          attempts: attempt,
          error: formatErr(err),
        });
        throw err;
      }

      if (casRes.applied) {
        const committedCtx = snapshot.ctx;
        const committedRow = casRes.row;
        const committedAttempts = attempt;
        const committedFrom = evalRes.from;
        const committedTo = evalRes.to;
        const committedEffects = evalRes.effects;

        const emitCommittedLog = (): void => {
          if (!logger) return;
          const corr = safeCorrelate(internal.correlate, committedCtx);
          logger.info(
            `[${machine.name}] Transition committed: ${committedFrom} ->(${event})-> ${committedTo}`,
            {
              ...corr,
              machineName: machine.name,
              from: committedFrom,
              to: committedTo,
              event,
              effects: committedEffects,
              attempts: committedAttempts,
            },
          );
        };

        const runHandlers = async (): Promise<EffectFailure<Effect>[]> => {
          const failures: EffectFailure<Effect>[] = [];
          const typedHandlers = effectHandlers as
            | Record<string, EffectHandler<State, Event, Ctx, Key, Row, EventsMap>>
            | undefined;

          for (const effectTag of committedEffects) {
            const handler = typedHandlers?.[effectTag];
            if (!handler) continue;
            try {
              await handler({
                key,
                from: committedFrom,
                to: committedTo,
                event,
                ctx: committedCtx,
                payload: payloadVal as EventPayload<EventsMap, Event>,
                row: committedRow,
                attempts: committedAttempts,
              });
            } catch (err) {
              if (logger) {
                const corr = safeCorrelate(internal.correlate, committedCtx);
                logger.error(`[${machine.name}] Effect failed: ${effectTag}`, {
                  ...corr,
                  machineName: machine.name,
                  from: committedFrom,
                  to: committedTo,
                  event,
                  effect: effectTag,
                  attempts: committedAttempts,
                  error: formatErr(err),
                });
              }
              failures.push(freeze({ effect: effectTag, error: err }));
            }
          }
          return failures;
        };

        if (deferEffects) {
          const immediateResult: DispatchSuccess<State, Ev, Effect, Row> = freeze({
            ok: true as const,
            from: committedFrom,
            to: committedTo,
            event,
            effects: committedEffects,
            row: committedRow,
            attempts: committedAttempts,
            effectErrors: EMPTY_FAILURES,
          });

          deferEffects(async () => {
            emitCommittedLog();
            const failures = await runHandlers();
            if (failures.length > 0) {
              const failedResult: DispatchSuccess<State, Ev, Effect, Row> = freeze({
                ...immediateResult,
                effectErrors: freeze(failures),
              });
              throw new EffectsFailedError(machine.name, failedResult, failures);
            }
          });

          return immediateResult;
        }

        emitCommittedLog();
        const failures = await runHandlers();
        return freeze({
          ok: true as const,
          from: committedFrom,
          to: committedTo,
          event,
          effects: committedEffects,
          row: committedRow,
          attempts: committedAttempts,
          effectErrors: failures.length > 0 ? freeze(failures) : EMPTY_FAILURES,
        });
      }

      if (casRes.current === null) {
        return freeze({
          ok: false as const,
          reason: "NOT_FOUND" as const,
          event,
          attempts: attempt,
        });
      }

      if (casRes.current !== undefined) {
        if (isOwned && !isOwned(casRes.current)) {
          if (logger) {
            const corr = safeCorrelate(internal.correlate, casRes.current.ctx);
            logger.warn(`[${machine.name}] Ownership lost on "${event}"`, {
              ...corr,
              machineName: machine.name,
              from: casRes.current.state,
              event,
              attempts: attempt,
            });
          }
          return freeze({
            ok: false as const,
            reason: "OWNERSHIP_LOST" as const,
            event,
            attempts: attempt,
          });
        }
        if (attempt >= maxAttempts) {
          if (logger) {
            const corr = safeCorrelate(internal.correlate, casRes.current.ctx);
            logger.warn(`[${machine.name}] Transition conflict exhausted`, {
              ...corr,
              machineName: machine.name,
              from: casRes.current.state,
              event,
              attempts: attempt,
            });
          }
          return freeze({
            ok: false as const,
            reason: "CONFLICT" as const,
            event,
            attempts: attempt,
          });
        }
        snapshot = casRes.current;
        attempt += 1;
        continue;
      }

      if (attempt < maxAttempts) {
        attempt += 1;
        const reloaded = await loadSafe(key, event, attempt);
        if (reloaded === null) {
          return freeze({
            ok: false as const,
            reason: "NOT_FOUND" as const,
            event,
            attempts: attempt,
          });
        }
        snapshot = reloaded;
        continue;
      }

      if (isOwned) {
        const reloaded = await loadSafe(key, event, attempt);
        if (reloaded === null) {
          return freeze({
            ok: false as const,
            reason: "NOT_FOUND" as const,
            event,
            attempts: attempt,
          });
        }
        if (!isOwned(reloaded)) {
          if (logger) {
            const corr = safeCorrelate(internal.correlate, reloaded.ctx);
            logger.warn(`[${machine.name}] Ownership lost on "${event}"`, {
              ...corr,
              machineName: machine.name,
              from: reloaded.state,
              event,
              attempts: attempt,
            });
          }
          return freeze({
            ok: false as const,
            reason: "OWNERSHIP_LOST" as const,
            event,
            attempts: attempt,
          });
        }
      }

      if (logger) {
        const corr = safeCorrelate(internal.correlate, snapshot.ctx);
        logger.warn(`[${machine.name}] Transition conflict exhausted`, {
          ...corr,
          machineName: machine.name,
          from: snapshot.state,
          event,
          attempts: attempt,
        });
      }
      return freeze({
        ok: false as const,
        reason: "CONFLICT" as const,
        event,
        attempts: attempt,
      });
    }
  };

  const dispatchOrThrow = async <Ev extends Event>(
    key: Key,
    event: Ev,
    ...optionArgs: DispatchOptionArgs<M, Token, Row, Ev>
  ): Promise<DispatchSuccess<State, Ev, Effect, Row>> => {
    const opts = optionArgs[0];
    const res = await dispatch(key, event, ...optionArgs);
    if (res.ok) {
      if (!opts?.deferEffects && res.effectErrors.length > 0) {
        throw new EffectsFailedError(machine.name, res, res.effectErrors);
      }
      return res;
    }

    switch (res.reason) {
      case "NOT_FOUND":
        throw new EntityNotFoundError(machine.name, event, res.attempts);
      case "CONFLICT":
        throw new TransitionConflictError(machine.name, event, res.attempts);
      case "OWNERSHIP_LOST":
        throw new OwnershipLostError(machine.name, event, res.attempts);
      case "NO_TRANSITION":
        throw new NoTransitionError(machine.name, res.from, event, machine.validEvents(res.from));
      case "GUARD_BLOCKED":
        throw new GuardBlockedError(machine.name, res.from, event);
    }
  };

  return freeze({
    dispatch,
    dispatchOrThrow,
  });
}
