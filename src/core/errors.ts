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
  readonly state?: string;
  readonly event?: string;
  readonly branchIndex?: number;
  readonly message: string;
}

export interface CorrelationOffenceRecord {
  readonly file: string;
  readonly machineName: string;
  readonly reason: string;
}

export class BrainFsmError<Code extends BrainFsmErrorCode = BrainFsmErrorCode> extends Error {
  readonly code: Code;
  constructor(code: Code, name: string, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.code = code;
    this.name = name;
  }
}

export class InvalidMachineDefinitionError extends BrainFsmError<"INVALID_MACHINE_DEFINITION"> {
  readonly machineName: string;
  constructor(machineName: string, detail: string) {
    super(
      "INVALID_MACHINE_DEFINITION",
      "InvalidMachineDefinitionError",
      `[${machineName}] ${detail}`,
    );
    this.machineName = machineName;
  }
}

export class InvalidRunnerConfigError extends BrainFsmError<"INVALID_RUNNER_CONFIG"> {
  constructor(detail: string) {
    super("INVALID_RUNNER_CONFIG", "InvalidRunnerConfigError", detail);
  }
}

export class NoTransitionError extends BrainFsmError<"NO_TRANSITION"> {
  readonly machineName: string;
  readonly from: string;
  readonly event: string;
  readonly validEvents: readonly string[];
  constructor(
    machineName: string,
    from: string,
    event: string,
    validEvents: readonly string[] = [],
  ) {
    super("NO_TRANSITION", "NoTransitionError", `[${machineName}] ${from} -> ${event}`);
    this.machineName = machineName;
    this.from = from;
    this.event = event;
    this.validEvents = validEvents;
  }
}

export class GuardBlockedError extends BrainFsmError<"GUARD_BLOCKED"> {
  readonly machineName: string;
  readonly from: string;
  readonly event: string;
  constructor(machineName: string, from: string, event: string, cause?: unknown) {
    super("GUARD_BLOCKED", "GuardBlockedError", `[${machineName}] ${from} -> ${event}`, cause);
    this.machineName = machineName;
    this.from = from;
    this.event = event;
  }
}

class AttemptErr<
  C extends "ENTITY_NOT_FOUND" | "TRANSITION_CONFLICT" | "OWNERSHIP_LOST",
> extends BrainFsmError<C> {
  readonly machineName: string;
  readonly event: string;
  readonly attempts: number;
  constructor(code: C, name: string, machineName: string, event: string, attempts = 1) {
    super(code, name, `[${machineName}] ${code} on ${event} (${attempts})`);
    this.machineName = machineName;
    this.event = event;
    this.attempts = attempts;
  }
}

export class EntityNotFoundError extends AttemptErr<"ENTITY_NOT_FOUND"> {
  constructor(m: string, e: string, a = 1) {
    super("ENTITY_NOT_FOUND", "EntityNotFoundError", m, e, a);
  }
}

export class TransitionConflictError extends AttemptErr<"TRANSITION_CONFLICT"> {
  constructor(m: string, e: string, a = 1) {
    super("TRANSITION_CONFLICT", "TransitionConflictError", m, e, a);
  }
}

export class OwnershipLostError extends AttemptErr<"OWNERSHIP_LOST"> {
  constructor(m: string, e: string, a = 1) {
    super("OWNERSHIP_LOST", "OwnershipLostError", m, e, a);
  }
}

export class EffectsFailedError<Result = unknown> extends BrainFsmError<"EFFECTS_FAILED"> {
  readonly machineName: string;
  readonly result: Result;
  readonly errors: readonly EffectFailureRecord[];
  constructor(machineName: string, result: Result, errors: readonly EffectFailureRecord[] = []) {
    super(
      "EFFECTS_FAILED",
      "EffectsFailedError",
      `[${machineName}] ${errors.map((e) => e.effect).join(",")}`,
    );
    this.machineName = machineName;
    this.result = result;
    this.errors = errors;
  }
}

export class MachineVerificationError extends BrainFsmError<"MACHINE_VERIFICATION_FAILED"> {
  readonly machineName: string;
  readonly violations: readonly GraphViolationRecord[];
  constructor(machineName: string, violations: readonly GraphViolationRecord[]) {
    super(
      "MACHINE_VERIFICATION_FAILED",
      "MachineVerificationError",
      `[${machineName}] ${violations.map((v) => v.message).join("; ")}`,
    );
    this.machineName = machineName;
    this.violations = violations;
  }
}

export class MachineCorrelationError extends BrainFsmError<"MACHINE_CORRELATION_FAILED"> {
  readonly offences: readonly CorrelationOffenceRecord[];
  constructor(offences: readonly CorrelationOffenceRecord[]) {
    super(
      "MACHINE_CORRELATION_FAILED",
      "MachineCorrelationError",
      offences.map((o) => `${o.file} [${o.machineName}]: ${o.reason}`).join("; "),
    );
    this.offences = offences;
  }
}
