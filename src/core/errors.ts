export type BrainFsmErrorCode =
  | "INVALID_MACHINE_DEFINITION"
  | "INVALID_RUNNER_CONFIG"
  | "NO_TRANSITION"
  | "GUARD_BLOCKED"
  | "GUARD_FAULT"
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
    super("GUARD_FAULT", `Guard fault in rule "${r}" on "${ev}" from "${f}"`, machineName, cause);
    this.from = f;
    this.event = ev;
    this.rule = r;
    this.branch = branch;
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
