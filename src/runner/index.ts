import { safeCorrelate } from "../core/correlate.js";
import {
  type EffectFailureRecord,
  EffectsFailedError,
  EntityNotFoundError,
  GuardBlockedError,
  InvalidRunnerConfigError,
  NoTransitionError,
  OwnershipLostError,
  TransitionConflictError,
} from "../core/errors.js";
import {
  type AnyMachine,
  type EventPayload,
  INTERNAL_SYMBOL,
  type MachineCtx,
  type MachineEffect,
  type MachineEvent,
  type MachineEventsMap,
  type MachineInternal,
  type MachineState,
  type PayloadMarker,
} from "../core/types.js";

export {
  type EffectFailureRecord,
  EffectsFailedError,
  EntityNotFoundError,
  GuardBlockedError,
  InvalidRunnerConfigError,
  NoTransitionError,
  OwnershipLostError,
  RunnerAttemptError,
  TransitionConflictError,
} from "../core/errors.js";

export const MAX_RUNNER_ATTEMPTS = 16;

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
  load(key: Key): Promise<LoadedSnapshot<State, Ctx, Token, Row> | null | undefined>;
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

export type EffectFailure<Effect extends string = string> = EffectFailureRecord<Effect>;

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
          NoInfer<Key>,
          NoInfer<Row>,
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
  try {
    if (err instanceof Error) return String(err.message);
    return String(err);
  } catch {
    return "[unprintable thrown value]";
  }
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

  const internal = (machine as unknown as Record<symbol, unknown> | null)?.[INTERNAL_SYMBOL] as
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
      `maxAttempts must be an integer between 1 and ${MAX_RUNNER_ATTEMPTS} (got ${formatErr(config.maxAttempts)})`,
    );
  }

  const rawEffects = (config as { readonly effects?: Record<string, unknown> }).effects;
  const handlerTable: Record<
    string,
    EffectHandler<State, Event, Ctx, Key, Row, EventsMap> | undefined
  > = Object.create(null);

  for (const edge of internal.edges) {
    for (const ef of edge.effects) {
      const candidate =
        rawEffects !== null && typeof rawEffects === "object" && Object.hasOwn(rawEffects, ef)
          ? rawEffects[ef]
          : undefined;
      if (typeof candidate !== "function") {
        throw new InvalidRunnerConfigError(`[${machine.name}] missing effect handler for "${ef}"`);
      }
      handlerTable[ef] = candidate as EffectHandler<State, Event, Ctx, Key, Row, EventsMap>;
    }
  }
  freeze(handlerTable);

  const { adapter, logger } = config;

  const safeLog = (
    level: "info" | "warn" | "error",
    message: string,
    meta: Record<string, unknown>,
  ): void => {
    if (!logger) return;
    const cleanMessage = message.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]+/gu, " ");
    try {
      const maybePromise = logger[level](cleanMessage, meta) as unknown;
      if (
        maybePromise !== null &&
        (typeof maybePromise === "object" || typeof maybePromise === "function")
      ) {
        const thenFn = (maybePromise as { then?: unknown }).then;
        if (typeof thenFn === "function") {
          thenFn.call(maybePromise, undefined, () => {});
        }
      }
    } catch {
      // Never allow a throwing or async-rejecting log sink to abort CAS retries or committed effects.
    }
  };

  const checkOwnedStrict = (
    ownedFn: ((snapshot: LoadedSnapshot<State, Ctx, Token, Row>) => boolean) | undefined,
    snap: LoadedSnapshot<State, Ctx, Token, Row>,
  ): boolean => {
    if (!ownedFn) return true;
    const ownedRes = ownedFn(snap) as unknown;
    if (ownedRes !== null && (typeof ownedRes === "object" || typeof ownedRes === "function")) {
      try {
        const thenFn = (ownedRes as { then?: unknown }).then;
        if (typeof thenFn === "function") {
          thenFn.call(ownedRes, undefined, () => {});
        }
      } catch {
        // Ignore hostile .then getter; non-boolean return still fails closed below.
      }
    }
    return ownedRes === true;
  };

  const logCorrelated = (
    level: "info" | "warn" | "error",
    message: string,
    ctx: Ctx,
    fields: Record<string, unknown>,
  ): void => {
    if (!logger) return;
    const corr = safeCorrelate(internal.correlate, ctx);
    safeLog(level, message, {
      ...corr,
      machineName: machine.name,
      ...fields,
    });
  };

  const failSimple = <Ev extends Event>(
    reason: "NOT_FOUND" | "CONFLICT" | "OWNERSHIP_LOST",
    event: Ev,
    attempts: number,
  ): DispatchFailure<State, Ev> =>
    freeze({
      ok: false as const,
      reason,
      event,
      attempts,
    });

  const failOwnershipLost = <Ev extends Event>(
    ctx: Ctx,
    from: State,
    event: Ev,
    attempts: number,
  ): DispatchFailure<State, Ev> => {
    logCorrelated("warn", `[${machine.name}] Ownership lost on "${event}"`, ctx, {
      from,
      event,
      attempts,
    });
    return failSimple("OWNERSHIP_LOST", event, attempts);
  };

  const failConflictExhausted = <Ev extends Event>(
    ctx: Ctx,
    from: State,
    event: Ev,
    attempts: number,
  ): DispatchFailure<State, Ev> => {
    logCorrelated("warn", `[${machine.name}] Transition conflict exhausted`, ctx, {
      from,
      event,
      attempts,
    });
    return failSimple("CONFLICT", event, attempts);
  };

  const loadSafe = async <Ev extends Event>(
    key: Key,
    event: Ev,
    attempt: number,
  ): Promise<LoadedSnapshot<State, Ctx, Token, Row> | null> => {
    try {
      const loaded = await adapter.load(key);
      return loaded ?? null;
    } catch (err) {
      safeLog("error", `[${machine.name}] Adapter failed`, {
        machineName: machine.name,
        event,
        attempts: attempt,
        error: formatErr(err),
      });
      throw err;
    }
  };

  const dispatchCore = async <Ev extends Event>(
    key: Key,
    event: Ev,
    optionArgs: DispatchOptionArgs<M, Token, Row, Ev>,
  ): Promise<{
    readonly outcome: DispatchSuccess<State, Ev, Effect, Row> | DispatchFailure<State, Ev>;
    readonly hasGuardError: boolean;
    readonly guardError?: unknown;
  }> => {
    const opts = optionArgs[0];
    const isOwned = opts?.isOwned;
    const deferEffects = opts?.deferEffects;
    if (isOwned !== undefined && typeof isOwned !== "function") {
      throw new InvalidRunnerConfigError("isOwned must be a function when provided");
    }
    if (deferEffects !== undefined && typeof deferEffects !== "function") {
      throw new InvalidRunnerConfigError("deferEffects must be a function when provided");
    }
    if (
      internal.hasPayload(event) &&
      (opts === undefined || opts === null || typeof opts !== "object" || !("payload" in opts))
    ) {
      throw new InvalidRunnerConfigError(
        `Event "${String(event)}" on machine "${machine.name}" requires a { payload } option`,
      );
    }
    const payloadVal = opts?.payload as EventPayload<EventsMap, Ev>;

    let attempt = 1;
    const initialSnapshot = await loadSafe(key, event, attempt);
    if (initialSnapshot === null) {
      return { outcome: failSimple("NOT_FOUND", event, 1), hasGuardError: false };
    }
    let snapshot: LoadedSnapshot<State, Ctx, Token, Row> = initialSnapshot;
    let alreadyCheckedOwned = false;

    while (true) {
      if (isOwned && !alreadyCheckedOwned && !checkOwnedStrict(isOwned, snapshot)) {
        return {
          outcome: failOwnershipLost(snapshot.ctx, snapshot.state, event, attempt),
          hasGuardError: false,
        };
      }
      alreadyCheckedOwned = false;

      const evalOutcome = internal.evaluate(snapshot.state, event, snapshot.ctx, payloadVal);
      const evalRes = evalOutcome.result;

      if (!evalRes.ok) {
        const hasGuardError = "guardError" in evalOutcome;
        if (evalRes.reason === "NO_TRANSITION") {
          logCorrelated(
            attempt > 1 ? "info" : "warn",
            `[${machine.name}] NoTransition from "${snapshot.state}" on "${event}"`,
            snapshot.ctx,
            { from: snapshot.state, event, attempts: attempt },
          );
        } else {
          logCorrelated(
            "warn",
            `[${machine.name}] Guard blocked from "${snapshot.state}" on "${event}"`,
            snapshot.ctx,
            {
              from: snapshot.state,
              event,
              attempts: attempt,
              ...(hasGuardError ? { guardError: formatErr(evalOutcome.guardError) } : {}),
            },
          );
        }
        return {
          outcome: freeze({
            ok: false as const,
            reason: evalRes.reason,
            from: snapshot.state,
            event,
            attempts: attempt,
          }),
          hasGuardError,
          ...(hasGuardError ? { guardError: evalOutcome.guardError } : {}),
        };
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
        safeLog("error", `[${machine.name}] Adapter failed`, {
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
          logCorrelated(
            "info",
            `[${machine.name}] Transition committed: ${committedFrom} ->(${event})-> ${committedTo}`,
            committedCtx,
            {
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

          for (const effectTag of committedEffects) {
            const handler = handlerTable[effectTag] as EffectHandler<
              State,
              Event,
              Ctx,
              Key,
              Row,
              EventsMap
            >;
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
              logCorrelated(
                "error",
                `[${machine.name}] Effect failed: ${effectTag}`,
                committedCtx,
                {
                  from: committedFrom,
                  to: committedTo,
                  event,
                  effect: effectTag,
                  attempts: committedAttempts,
                  error: formatErr(err),
                },
              );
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

          let alreadyRan = false;
          let abortedRegistration = false;
          const onDeferRegFailure = (deferErr: unknown): void => {
            if (abortedRegistration) return;
            abortedRegistration = true;
            alreadyRan = true;
            logCorrelated(
              "warn",
              `[${machine.name}] deferEffects registration failed after CAS write`,
              committedCtx,
              {
                from: committedFrom,
                to: committedTo,
                event,
                attempts: committedAttempts,
                error: formatErr(deferErr),
              },
            );
          };
          try {
            const regResult: unknown = deferEffects(() => {
              const deferredPromise = (async () => {
                await Promise.resolve();
                await Promise.resolve();
                if (abortedRegistration || alreadyRan) return;
                alreadyRan = true;
                emitCommittedLog();
                const failures = await runHandlers();
                if (failures.length > 0) {
                  const failedResult: DispatchSuccess<State, Ev, Effect, Row> = freeze({
                    ...immediateResult,
                    effectErrors: freeze(failures),
                  });
                  throw new EffectsFailedError(machine.name, failedResult, failures);
                }
              })();
              deferredPromise.catch(() => {});
              return deferredPromise;
            });
            if (
              regResult !== null &&
              (typeof regResult === "object" || typeof regResult === "function")
            ) {
              let thenFn: unknown;
              try {
                thenFn = (regResult as { then?: unknown }).then;
              } catch (getterErr) {
                onDeferRegFailure(getterErr);
                throw getterErr;
              }
              if (typeof thenFn === "function") {
                try {
                  (
                    thenFn as (
                      onFulfilled: undefined,
                      onRejected: (reason: unknown) => void,
                    ) => unknown
                  ).call(regResult, undefined, onDeferRegFailure);
                } catch (attachErr) {
                  onDeferRegFailure(attachErr);
                }
              }
            }
          } catch (deferErr) {
            onDeferRegFailure(deferErr);
            throw deferErr;
          }

          return { outcome: immediateResult, hasGuardError: false };
        }

        emitCommittedLog();
        const failures = await runHandlers();
        return {
          outcome: freeze({
            ok: true as const,
            from: committedFrom,
            to: committedTo,
            event,
            effects: committedEffects,
            row: committedRow,
            attempts: committedAttempts,
            effectErrors: failures.length > 0 ? freeze(failures) : EMPTY_FAILURES,
          }),
          hasGuardError: false,
        };
      }

      if (casRes.current === null) {
        return { outcome: failSimple("NOT_FOUND", event, attempt), hasGuardError: false };
      }

      if (casRes.current !== undefined) {
        if (isOwned && !checkOwnedStrict(isOwned, casRes.current)) {
          return {
            outcome: failOwnershipLost(casRes.current.ctx, casRes.current.state, event, attempt),
            hasGuardError: false,
          };
        }
        if (attempt >= maxAttempts) {
          return {
            outcome: failConflictExhausted(
              casRes.current.ctx,
              casRes.current.state,
              event,
              attempt,
            ),
            hasGuardError: false,
          };
        }
        logCorrelated(
          "warn",
          `[${machine.name}] Retryable CAS contention on "${event}"`,
          casRes.current.ctx,
          { from: casRes.current.state, event, attempts: attempt },
        );
        snapshot = casRes.current;
        alreadyCheckedOwned = Boolean(isOwned);
        attempt += 1;
        continue;
      }

      if (attempt < maxAttempts) {
        logCorrelated(
          "warn",
          `[${machine.name}] Retryable CAS contention on "${event}"`,
          snapshot.ctx,
          { from: snapshot.state, event, attempts: attempt },
        );
        attempt += 1;
        const reloaded = await loadSafe(key, event, attempt);
        if (reloaded === null) {
          return { outcome: failSimple("NOT_FOUND", event, attempt), hasGuardError: false };
        }
        snapshot = reloaded;
        continue;
      }

      if (isOwned) {
        const reloaded = await loadSafe(key, event, attempt);
        if (reloaded === null) {
          return { outcome: failSimple("NOT_FOUND", event, attempt), hasGuardError: false };
        }
        if (!checkOwnedStrict(isOwned, reloaded)) {
          return {
            outcome: failOwnershipLost(reloaded.ctx, reloaded.state, event, attempt),
            hasGuardError: false,
          };
        }
        return {
          outcome: failConflictExhausted(reloaded.ctx, reloaded.state, event, attempt),
          hasGuardError: false,
        };
      }

      return {
        outcome: failConflictExhausted(snapshot.ctx, snapshot.state, event, attempt),
        hasGuardError: false,
      };
    }
  };

  const dispatch = async <Ev extends Event>(
    key: Key,
    event: Ev,
    ...optionArgs: DispatchOptionArgs<M, Token, Row, Ev>
  ): Promise<DispatchSuccess<State, Ev, Effect, Row> | DispatchFailure<State, Ev>> => {
    const { outcome } = await dispatchCore(key, event, optionArgs);
    return outcome;
  };

  const dispatchOrThrow = async <Ev extends Event>(
    key: Key,
    event: Ev,
    ...optionArgs: DispatchOptionArgs<M, Token, Row, Ev>
  ): Promise<DispatchSuccess<State, Ev, Effect, Row>> => {
    const opts = optionArgs[0];
    const { outcome: res, hasGuardError, guardError } = await dispatchCore(key, event, optionArgs);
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
        throw new GuardBlockedError(
          machine.name,
          res.from,
          event,
          hasGuardError ? guardError : undefined,
        );
    }
  };

  return freeze({
    dispatch,
    dispatchOrThrow,
  });
}
