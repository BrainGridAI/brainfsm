# API Reference

The [README](../README.md#api-summary) lists the functions most apps call. This page lists every export.

## Exports by Entrypoint

| Subpath | Runtime Exports & Key Types |
| --- | --- |
| `@braingridai/brainfsm` | `defineMachine`, `context`, `payload`, `PROTECTED_KEYS`, `MAX_CORRELATION_KEYS`, `safeCorrelate`, `BrainFsmError`, `InvalidMachineDefinitionError`, `InvalidRunnerConfigError`, `NoTransitionError`, `GuardBlockedError`, `RunnerAttemptError`, `EntityNotFoundError`, `TransitionConflictError`, `OwnershipLostError`, `EffectsFailedError`, `MachineVerificationError`, `MachineCorrelationError`; types `Machine`, `MachineBase`, `AnyMachine`, `MachineConfig`, `CorrelationObject`, `SharedTransitionBlock`, `TransitionBranch`, `GuardInput`, `ContextMarker`, `PayloadMarker`, `EventsRecord`, `EventPayload`, `EventPayloadTag`, `IntersectEventPayloads`, `PayloadArgs`, `MachineState`, `MachineEvent`, `MachineCtx`, `MachineEffect`, `MachineTerminal`, `MachineEventsMap`, `TransitionResult`, `TransitionSuccess`, `TransitionFailure`, `TransitionFailureReason`, `CorrelationPrimitive`, `ProtectedCorrelationKey`, `BrainFsmErrorCode`, `EffectFailure`, `GraphViolation`, `CorrelationOffenceRecord` |
| `@braingridai/brainfsm/runner` | `createRunner`, `MAX_RUNNER_ATTEMPTS`, `BrainFsmError`, `RunnerAttemptError`, `EntityNotFoundError`, `TransitionConflictError`, `OwnershipLostError`, `EffectsFailedError`, `InvalidRunnerConfigError`, `NoTransitionError`, `GuardBlockedError`; types `AdapterFor`, `EffectsFor`, `BrainFsmAdapter`, `LoadedSnapshot`, `CasWriteResult`, `Runner`, `RunnerConfig`, `DispatchOptions`, `DispatchOptionArgs`, `NonPromiseDeferReturn`, `DispatchResult`, `DispatchSuccess`, `DispatchFailure`, `DispatchFailureReason`, `EffectHandler`, `EffectFailure`, `FsmLogger`, `BrainFsmErrorCode` |
| `@braingridai/brainfsm/testing` | `analyzeMachine`, `verifyMachine`, `lexTypeScriptNonCode`, `scanCorrelatedMachines`, `scanCorrelatedMachinesInSource`, `assertCorrelatedMachines`, `BrainFsmError`, `MachineVerificationError`, `MachineCorrelationError`; types `MachineAnalysis`, `VerifyMachineOptions`, `GraphViolation`, `CorrelatedMachinesOptions`, `CorrelatedMachinesSummary`, `CorrelatedMachinesScanReport`, `CorrelationOffenceRecord`, `LexResult`, `LexedSpan`, `BrainFsmErrorCode` |
| `@braingridai/brainfsm/mermaid` | `inspectGraph`, `toMermaid`; types `GraphSnapshot`, `GraphEdge`, `MermaidOptions`, `MermaidDirection` |

## Usage Notes

- **Error codes.** Every `BrainFsmError` subclass has a stable `err.code` string (`BrainFsmErrorCode`) next to `instanceof`. When a mixed ESM and CJS build loads two copies of the package, `instanceof` can fail, so check the code: `typeof err === "object" && err !== null && "code" in err`, then compare `err.code === "TRANSITION_CONFLICT"` or `err.code === "EFFECTS_FAILED"`.
- **Events that need a payload.** `machine.validEvents(state, ctx)` runs context-only guards and keeps events declared with `payload<T>()` in the list, because their payload is not known yet. Once you have the payload, call `machine.can(state, event, ctx, eventPayload)`. To throw `NoTransitionError` or `GuardBlockedError` instead of getting a result object, call `machine.assert(state, event, ctx, eventPayload)`.
- **Typing adapters and effects.** Type adapters with `AdapterFor<typeof machine, Key, Token, Row>` and effect handler maps with `EffectsFor<typeof machine, Key, Row>`. An `EffectHandler` gets `payload: undefined` for events declared as `null`. Use `CorrelationObject` to annotate a `correlate` return type.
- **Declaration files.** Every entrypoint ships `.d.mts` (ESM) and `.d.cts` (CJS) declarations for `moduleResolution` `"bundler"`, `"nodenext"`, or `"node16"`.
- **Old database states.** `verifyMachine(machine, { allowUnreachable })` accepts historical states that no transition reaches from `initial`. It still flags any reachable state that cannot finish.
