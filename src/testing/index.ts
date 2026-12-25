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
  type VerifyAndExploreOptions,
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
export {
  type Exploration,
  type ExploreAllow,
  type ExploreIssue,
  type ExploreOptions,
  type ExplorePoint,
  type ExploreTrace,
  exploreMachine,
  type PayloadDomain,
} from "./explore.js";
export {
  type ArbitraryLike,
  type ExploreGeneratedOptions,
  exploreGenerated,
  type FastCheckLike,
  type GeneratedIssue,
  type GeneratedReport,
  type PayloadArbitraries,
  type ReplayGeneratedOptions,
  replayGenerated,
  type StartPoint,
} from "./generated.js";
export { type LexedSpan, type LexResult, lexTypeScriptNonCode } from "./lex.js";
