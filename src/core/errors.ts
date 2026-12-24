export type BrainFsmErrorCode =
  | "INVALID_MACHINE_DEFINITION"
  | "INVALID_RUNNER_CONFIG"
  | "NO_TRANSITION"
  | "GUARD_BLOCKED"
  | "GUARD_FAULT"
  | "UPDATE_FAULT"
  | "MISSING_PAYLOAD"
  | "UNKNOWN_STATE"
  | "UNKNOWN_EVENT"
  | "ENTITY_NOT_FOUND"
  | "TRANSITION_CONFLICT"
  | "OWNERSHIP_LOST"
  | "EFFECTS_FAILED"
  | "MACHINE_VERIFICATION_FAILED"
  | "MACHINE_CORRELATION_FAILED";

export interface EffectFailure<Effect extends string = string> {
  readonly effect: Effect;
  readonly error: unknown;
}

export interface GraphViolation<State extends string = string, Event extends string = string> {
  readonly kind: "UNREACHABLE_STATE" | "TRAP_STATE" | "SHADOWED_BRANCH" | "UNUSED_EVENT";
  readonly state?: State | undefined;
  readonly event?: Event | undefined;
  readonly branchIndex?: number | undefined;
  readonly message: string;
}

export interface CorrelationOffenceRecord {
  readonly file: string;
  readonly machineName: string;
  readonly reason: string;
}

const s = (v: unknown): string => {
  try {
    return String(v);
  } catch {
    return "[object]";
  }
};

export class BrainFsmError<Code extends BrainFsmErrorCode = BrainFsmErrorCode> extends Error {
  declare readonly code: Code;
  constructor(code: Code, message: unknown, scope?: unknown, cause?: unknown) {
    const m = scope === undefined ? scope : s(scope);
    super((m === undefined ? "" : `[${m}] `) + s(message), cause === undefined ? cause : { cause });
    this.code = code;
    // Maps `MACHINE_VERIFICATION_FAILED` -> `MachineVerificationError` and
    // `MACHINE_CORRELATION_FAILED` -> `MachineCorrelationError` (ending in `ION_FAILED`),
    // while preserving `EFFECTS_FAILED` -> `EffectsFailedError` (ending in `TS_FAILED`).
    this.name =
      new.target === BrainFsmError
        ? "BrainFsmError"
        : `${code
            .replace(/N_FAILED$/, "N")
            .toLowerCase()
            .replace(/(?:^|_)(.)/g, (_, c: string) => c.toUpperCase())}Error`;
    // Assigned here when `scope` is passed so subclasses can type `declare readonly machineName: string`.
    if (m !== undefined) (this as { machineName?: string }).machineName = m;
  }
}

export class InvalidMachineDefinitionError extends BrainFsmError<"INVALID_MACHINE_DEFINITION"> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  constructor(machineName: string, detail: string) {
    super("INVALID_MACHINE_DEFINITION", detail, machineName);
  }
}

export class InvalidRunnerConfigError extends BrainFsmError<"INVALID_RUNNER_CONFIG"> {
  constructor(detail: string) {
    super("INVALID_RUNNER_CONFIG", detail);
  }
}

export class NoTransitionError extends BrainFsmError<"NO_TRANSITION"> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly from: string;
  declare readonly event: string;
  declare readonly validEvents: readonly string[];
  constructor(
    machineName: string,
    from: string,
    event: string,
    validEvents: readonly string[] = [],
  ) {
    const f = s(from);
    const ev = s(event);
    const list = Array.isArray(validEvents) ? validEvents.map(s) : [];
    super(
      "NO_TRANSITION",
      `No transition from "${f}" on "${ev}" (valid: ${list.join(", ") || "none"})`,
      machineName,
    );
    this.from = f;
    this.event = ev;
    this.validEvents = list;
  }
}

export class GuardBlockedError extends BrainFsmError<"GUARD_BLOCKED"> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly from: string;
  declare readonly event: string;
  constructor(machineName: string, from: string, event: string, cause?: unknown) {
    const f = s(from);
    const ev = s(event);
    super("GUARD_BLOCKED", `Guard blocked "${ev}" from "${f}"`, machineName, cause);
    this.from = f;
    this.event = ev;
  }
}

export class GuardFaultError extends BrainFsmError<"GUARD_FAULT"> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly from: string;
  declare readonly event: string;
  declare readonly rule: string;
  declare readonly branch: number;
  constructor(
    machineName: string,
    from: string,
    event: string,
    rule: string,
    branch: number,
    cause: unknown,
  ) {
    const f = s(from);
    const ev = s(event);
    const r = s(rule);
    super("GUARD_FAULT", `Guard fault "${r}" on "${ev}" from "${f}"`, machineName, cause);
    this.from = f;
    this.event = ev;
    this.rule = r;
    this.branch = branch;
  }
}

/** An update threw, or returned `undefined` or a promise. `cause` holds the thrown value or a `TypeError`. */
export class UpdateFaultError extends BrainFsmError<"UPDATE_FAULT"> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly from: string;
  declare readonly event: string;
  declare readonly rule: string;
  declare readonly branch: number;
  constructor(
    machineName: string,
    from: string,
    event: string,
    rule: string,
    branch: number,
    cause: unknown,
  ) {
    const f = s(from);
    const ev = s(event);
    const r = s(rule);
    super("UPDATE_FAULT", `Update fault "${r}" on "${ev}" from "${f}"`, machineName, cause);
    this.from = f;
    this.event = ev;
    this.rule = r;
    this.branch = branch;
  }
}

/** Shared shape of the errors for a bad call: the event, and the state when it is known. */
class CallError<
  Code extends "MISSING_PAYLOAD" | "UNKNOWN_STATE" | "UNKNOWN_EVENT",
> extends BrainFsmError<Code> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly event: string;
  declare readonly from: string | undefined;
  constructor(code: Code, machineName: string, event: unknown, from: unknown) {
    const ev = s(event);
    const f = from === undefined ? from : s(from);
    super(code, `${code} "${code === "UNKNOWN_STATE" ? f : ev}"`, machineName);
    this.event = ev;
    this.from = f;
  }
}

/** A payload event was called without its payload (`undefined`, or no `payload` option). */
export class MissingPayloadError extends CallError<"MISSING_PAYLOAD"> {
  /** `from` is the state when known: the runner refuses before it reads the row. */
  constructor(machineName: string, event: string, from?: string) {
    super("MISSING_PAYLOAD", machineName, event, from);
  }
}

/** The state is not a declared state of the machine (a call, or a stored row). */
export class UnknownStateError extends CallError<"UNKNOWN_STATE"> {
  /** The undeclared state, as a string. */
  declare readonly from: string;
  constructor(machineName: string, state: unknown, event: unknown) {
    super("UNKNOWN_STATE", machineName, event, s(state));
  }
}

/** The event is not a declared event of the machine. */
export class UnknownEventError extends CallError<"UNKNOWN_EVENT"> {
  constructor(machineName: string, event: unknown, from?: unknown) {
    super("UNKNOWN_EVENT", machineName, event, from);
  }
}

export class RunnerAttemptError<
  Code extends "ENTITY_NOT_FOUND" | "TRANSITION_CONFLICT" | "OWNERSHIP_LOST",
> extends BrainFsmError<Code> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly event: string;
  declare readonly attempts: number;
  constructor(code: Code, machineName: string, event: string, attempts = 1) {
    const ev = s(event);
    super(code, `${code} on "${ev}" (${attempts})`, machineName);
    this.event = ev;
    this.attempts = attempts;
  }
}

export class EntityNotFoundError extends RunnerAttemptError<"ENTITY_NOT_FOUND"> {
  constructor(machineName: string, event: string, attempts?: number) {
    super("ENTITY_NOT_FOUND", machineName, event, attempts);
  }
}

export class TransitionConflictError extends RunnerAttemptError<"TRANSITION_CONFLICT"> {
  constructor(machineName: string, event: string, attempts?: number) {
    super("TRANSITION_CONFLICT", machineName, event, attempts);
  }
}

export class OwnershipLostError extends RunnerAttemptError<"OWNERSHIP_LOST"> {
  constructor(machineName: string, event: string, attempts?: number) {
    super("OWNERSHIP_LOST", machineName, event, attempts);
  }
}

export class EffectsFailedError<Result = unknown> extends BrainFsmError<"EFFECTS_FAILED"> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly result: Result;
  declare readonly errors: readonly EffectFailure[];
  constructor(machineName: string, result: Result, errors: readonly EffectFailure[] = []) {
    super(
      "EFFECTS_FAILED",
      `Committed; failed: ${errors.map((e) => s(e.effect)).join(", ")}`,
      machineName,
    );
    this.result = result;
    this.errors = errors;
  }
}

export class MachineVerificationError extends BrainFsmError<"MACHINE_VERIFICATION_FAILED"> {
  /** Assigned by BrainFsmError constructor via `scope`. */
  declare readonly machineName: string;
  declare readonly violations: readonly GraphViolation[];
  /**
   * The exploration that `verifyMachine` ran with `explore`, or `undefined`. Read its issues with
   * the `Exploration` type of the testing entrypoint.
   */
  declare readonly exploration?:
    | {
        readonly coverage: "complete" | "bounded";
        readonly exact: boolean;
        readonly configurations: number;
        readonly probes: number;
        readonly depth: number;
        readonly issues: readonly { readonly kind: string }[];
      }
    | undefined;
  constructor(machineName: string, violations: readonly GraphViolation[]) {
    super(
      "MACHINE_VERIFICATION_FAILED",
      violations.map((v) => s(v.message)).join("; "),
      machineName,
    );
    this.violations = violations;
  }
}

export class MachineCorrelationError extends BrainFsmError<"MACHINE_CORRELATION_FAILED"> {
  declare readonly offences: readonly CorrelationOffenceRecord[];
  constructor(offences: readonly CorrelationOffenceRecord[]) {
    super(
      "MACHINE_CORRELATION_FAILED",
      offences.map((o) => `${s(o.file)} [${s(o.machineName)}]: ${s(o.reason)}`).join("; "),
    );
    this.offences = offences;
  }
}
