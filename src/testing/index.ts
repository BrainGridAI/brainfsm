export {
  BrainFsmError,
  type BrainFsmErrorCode,
  type CorrelationOffenceRecord,
  type GraphViolation,
  MachineCorrelationError,
  MachineVerificationError,
} from "../core/errors.js";
export {
  analyzeMachine,
  type MachineAnalysis,
  type VerifyMachineOptions,
  verifyMachine,
} from "./analyze.js";
export {
  assertCorrelatedMachines,
  type CorrelatedMachinesOptions,
  type CorrelatedMachinesScanReport,
  type CorrelatedMachinesSummary,
  scanCorrelatedMachines,
  scanCorrelatedMachinesInSource,
} from "./correlate-scanner.js";
export { type LexedSpan, type LexResult, lexTypeScriptNonCode } from "./lex.js";
