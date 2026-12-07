export type BrainFsmErrorCode =
  | "INVALID_MACHINE_DEFINITION"
  | "INVALID_RUNNER_CONFIG"
  | "NO_TRANSITION"
  | "GUARD_BLOCKED"
  | "ENTITY_NOT_FOUND"
  | "TRANSITION_CONFLICT"
  | "OWNERSHIP_LOST"
  | "EFFECTS_FAILED"
  | "MACHINE_VERIFICATION_FAILED"
  | "MACHINE_CORRELATION_FAILED";

export interface EffectFailureRecord<Effect extends string = string> {
  readonly effect: Effect;
  readonly error: unknown;
}

export interface GraphViolationRecord {
  readonly kind: "UNREACHABLE_STATE" | "TRAP_STATE" | "SHADOWED_BRANCH" | "UNUSED_EVENT";
  readonly state?: string | undefined;
  readonly event?: string | undefined;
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
  constructor(code: Code, name: string, message: string, cause?: unknown, scope?: unknown) {
    const m = scope !== undefined ? s(scope) : undefined;
    super(
      m !== undefined ? `[${m}] ${message}` : message,
      cause !== undefined ? { cause } : undefined,
    );
    this.code = code;
    this.name = `${name}Error`;
    if (m !== undefined) (this as { machineName?: string }).machineName = m;
  }
}

export class InvalidMachineDefinitionError extends BrainFsmError<"INVALID_MACHINE_DEFINITION"> {
  declare readonly machineName: string;
  constructor(machineName: string, detail: string) {
    super(
      "INVALID_MACHINE_DEFINITION",
      "InvalidMachineDefinition",
      s(detail),
      undefined,
      machineName,
    );
  }
}

export class InvalidRunnerConfigError extends BrainFsmError<"INVALID_RUNNER_CONFIG"> {
  constructor(detail: string) {
    super("INVALID_RUNNER_CONFIG", "InvalidRunnerConfig", s(detail));
  }
}

export class NoTransitionError extends BrainFsmError<"NO_TRANSITION"> {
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
      "NoTransition",
      `No transition from "${f}" on "${ev}" (valid: ${list.join(", ") || "none"})`,
      undefined,
      machineName,
    );
    this.from = f;
    this.event = ev;
    this.validEvents = list;
  }
}

export class GuardBlockedError extends BrainFsmError<"GUARD_BLOCKED"> {
  declare readonly machineName: string;
  declare readonly from: string;
  declare readonly event: string;
  constructor(machineName: string, from: string, event: string, cause?: unknown) {
    const f = s(from);
    const ev = s(event);
    super("GUARD_BLOCKED", "GuardBlocked", `Guard blocked "${ev}" from "${f}"`, cause, machineName);
    this.from = f;
    this.event = ev;
  }
}

export class RunnerAttemptError<
  Code extends "ENTITY_NOT_FOUND" | "TRANSITION_CONFLICT" | "OWNERSHIP_LOST",
> extends BrainFsmError<Code> {
  declare readonly machineName: string;
  declare readonly event: string;
  declare readonly attempts: number;
  constructor(code: Code, name: string, machineName: string, event: string, attempts = 1) {
    const ev = s(event);
    super(code, name, `${code} on "${ev}" after ${attempts} attempt(s)`, undefined, machineName);
    this.event = ev;
    this.attempts = attempts;
  }
}

export class EntityNotFoundError extends RunnerAttemptError<"ENTITY_NOT_FOUND"> {
  constructor(machineName: string, event: string, attempts = 1) {
    super("ENTITY_NOT_FOUND", "EntityNotFound", machineName, event, attempts);
  }
}

export class TransitionConflictError extends RunnerAttemptError<"TRANSITION_CONFLICT"> {
  constructor(machineName: string, event: string, attempts = 1) {
    super("TRANSITION_CONFLICT", "TransitionConflict", machineName, event, attempts);
  }
}

export class OwnershipLostError extends RunnerAttemptError<"OWNERSHIP_LOST"> {
  constructor(machineName: string, event: string, attempts = 1) {
    super("OWNERSHIP_LOST", "OwnershipLost", machineName, event, attempts);
  }
}

export class EffectsFailedError<Result = unknown> extends BrainFsmError<"EFFECTS_FAILED"> {
  declare readonly machineName: string;
  declare readonly result: Result;
  declare readonly errors: readonly EffectFailureRecord[];
  constructor(machineName: string, result: Result, errors: readonly EffectFailureRecord[] = []) {
    super(
      "EFFECTS_FAILED",
      "EffectsFailed",
      `Committed, post-commit effect(s) failed: ${errors.map((e) => s(e.effect)).join(", ")}`,
      undefined,
      machineName,
    );
    this.result = result;
    this.errors = errors;
  }
}

export class MachineVerificationError extends BrainFsmError<"MACHINE_VERIFICATION_FAILED"> {
  declare readonly machineName: string;
  declare readonly violations: readonly GraphViolationRecord[];
  constructor(machineName: string, violations: readonly GraphViolationRecord[]) {
    super(
      "MACHINE_VERIFICATION_FAILED",
      "MachineVerification",
      violations.map((v) => s(v.message)).join("; "),
      undefined,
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
      "MachineCorrelation",
      offences.map((o) => `${s(o.file)} [${s(o.machineName)}]: ${s(o.reason)}`).join("; "),
    );
    this.offences = offences;
  }
}
