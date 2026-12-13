# Implementation Plan: Inference Resource Tracking

## Overview

Implements the Inference Tracker domain service and all integration points: contracts, ports, settings extension, Ollama and generic probe adapters, service wiring, MCP tools, panel routes, and tests.

## Tasks

- [x] 1. Define contracts and DTOs
  - Create `src/inference/contracts.ts` with all exported interfaces: `OllamaProbeResult`, `GenericProbeResult`, `ProbeResult`, `ProbeError`, `LiveSessionState`, `InferenceStatus`, `ActualRecord`, `InferenceStatusResult`, `InferenceActualsInput`, `InferenceActualsResult`, `InferenceAnnotation`
  - No external dependencies; pure TypeScript types only
  - _Requirements: 1.1, 1.2, 2.1, 2.2, 2.3, 2.4, 3.1, 3.2, 4.1, 5.3, 7.1, 7.4_

- [x] 2. Extend settings schema
  - **Depends on:** Task 1
  - [x] 2.1 Add optional `inferenceActuals` field to `StoredSettings` in `src/config.ts`
    - Type: `Record<string, ActualRecord>` imported from `./inference/contracts.js`
    - _Requirements: 3.3_
  - [x] 2.2 Implement `sanitizeInferenceActuals` in `src/config.ts` following the `sanitizeModelNotes` pattern
    - Export `MAX_INFERENCE_ACTUALS = 500` and `ACTUAL_KEY_MAX_LENGTH = 300`
    - Parse each entry with `parseActualRecord`, sort by `lastSeen` descending, cap at 500
    - _Requirements: 3.5_
  - [ ]* 2.3 Write unit tests for `sanitizeInferenceActuals` in `src/config.test.ts`
    - Test a map of exactly 501 records; verify count = 500 and oldest is evicted
    - Test empty input, non-object input, and malformed entries
    - _Requirements: 3.5_

- [x] 3. Define port interfaces
  - **Depends on:** Task 1
  - [x] 3.1 Create `src/inference/ports.ts` with `ProbePort`, `ProcessPort`, `InferenceSettingsPort`, `RuntimeDiscoveryPort`, `InferenceTrackerPorts`
    - `InferenceTrackerPorts.now` defaults to `Date.now`; `intervalMs` defaults to 5000
    - Import `LifecyclePort` from `../modelfarm/ports.js`
    - _Requirements: 1.3, 1.4, 1.5_

- [x] 4. Implement domain service — session management
  - **Depends on:** Task 1, Task 3
  - [x] 4.1 Create `src/inference/tracker.ts` with `createInferenceTracker` factory and `InferenceTracker` interface
    - Implement session start detection: when probe returns non-null model name and no session is active, open a new `LiveSessionState`
    - Implement session end detection: when probe returns null model name or a different model, close the current session
    - Implement `getLiveStatus()` returning `InferenceStatusResult` from cached state
    - Implement `close()` flushing any in-progress session and stopping the poller interval
    - Wire `setInterval` / `clearInterval` to `LifecyclePort` AbortSignal
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_
  - [ ]* 4.2 Write unit tests for session transitions in `test/inference/tracker.test.ts`
    - Test session start with concrete probe payload, session end on idle probe, flush on `close()`
    - _Requirements: 1.1, 1.2, 1.5_

- [x] 5. Implement domain service — metric accumulation
  - **Depends on:** Task 4
  - [x] 5.1 Extend `src/inference/tracker.ts` with metric accumulation logic
    - RAM sampling: update `ramBytes` and `peakRamBytes` on every successful probe
    - VRAM sampling (Ollama only): update `vramBytes` and `peakVramBytes`; keep null for `GenericProbeResult`
    - Tokens/sec: accumulate `totalTokens += evalTokensDelta` and `totalEvalMs += evalDurationNs / 1_000_000`; compute `tokensPerSec = totalTokens / (totalEvalMs / 1000)` when `totalEvalMs > 0`
    - TTFT mean: arithmetic mean of all `promptEvalDurationNs / 1_000_000` samples; update `meanTtftMs` and `ttftSampleCount`
    - Consecutive-failure counter: increment on `ProbeError`, reset on success; end session with `error = true` when counter reaches 3
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6_
  - [ ]* 5.2 Write unit tests for metric accumulation in `test/inference/tracker.test.ts`
    - Test consecutive-failure counter increment and session-end-on-3 behavior
    - Verify `vramBytes` is null for a `GenericProbeResult`
    - _Requirements: 2.1, 2.2, 2.5, 2.6_

- [x] 6. Implement domain service — annotation and query
  - **Depends on:** Task 4, Task 2
  - [x] 6.1 Implement `mergeActualRecord` helper in `src/inference/tracker.ts`
    - Apply merge rules: `max` for peak values, weighted mean for `meanTokensPerSec` and `meanTtftMs`, increment `sessionCount`, set `lastSeen = incoming.endedAt`
    - _Requirements: 3.4_
  - [x] 6.2 Implement `queryActuals` on `InferenceTracker`
    - No `repo` param → return all records from `InferenceSettingsPort.getActuals()`
    - With `repo` param → return records whose `repoId` starts with the prefix (case-insensitive)
    - _Requirements: 5.1, 5.2, 5.3, 5.4_
  - [x] 6.3 Implement `annotateScore` on `InferenceTracker`
    - Look up `ActualRecord` for `repoId`; return null fields when absent
    - `estimateDeviation = (measuredRamBytes - estimatedRamBytes) / estimatedRamBytes` when `estimatedRamBytes > 0`, else null
    - `overfit_warning = measuredRamBytes > estimatedRamBytes * 1.2`
    - `underfit_hint = measuredRamBytes < estimatedRamBytes * 0.8`
    - _Requirements: 7.1, 7.2, 7.3, 7.4_
  - [ ]* 6.4 Write unit tests for `mergeActualRecord` and `annotateScore` in `test/inference/contracts.test.ts`
    - Merge two records with known field values, verify peak and weighted-mean arithmetic
    - `annotateScore` with zero estimated RAM (division guard), exact boundary values for 20% and 80%
    - _Requirements: 3.4, 7.1, 7.2, 7.3_

- [x] 7. Implement Ollama probe adapter
  - **Depends on:** Task 1
  - [x] 7.1 Create `src/inference/ollama-probe.ts` implementing `ProbePort`
    - `GET {baseUrl}/api/ps`; parse `OllamaPsResponse`; map `models[0]` to `OllamaProbeResult`
    - Return `OllamaProbeResult` with `modelName = null` when `models` is empty
    - Return `ProbeError` on network or parse failure
    - _Requirements: 1.1, 1.2, 2.2, 2.3, 2.4_

- [x] 8. Implement generic probe and process adapters
  - **Depends on:** Task 1
  - [x] 8.1 Create `src/inference/generic-probe.ts` implementing `ProbePort` for LM Studio and other runtimes
    - `GET {baseUrl}/v1/models`; map first model name to `GenericProbeResult.modelName`; return `ProbeError` on failure
    - _Requirements: 1.1, 1.2_
  - [x] 8.2 Create `src/inference/process-port.ts` implementing `ProcessPort`
    - Read resident-set size via `/proc/{pid}/status` on Linux or `process.memoryUsage().rss` fallback
    - Return null when PID cannot be found or platform does not support it
    - _Requirements: 2.1_

- [x] 9. Checkpoint — core domain logic complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 10. Wire into createServices
  - **Depends on:** Task 2, Task 4, Task 5, Task 6, Task 7, Task 8
  - [x] 10.1 Instantiate `createInferenceTracker` inside `src/services.ts` with real ports
    - Construct `ProbePort` from Ollama and generic probe adapters, dispatching by runtime type
    - Construct `ProcessPort` from `process-port.ts`
    - Construct `InferenceSettingsPort` reading from and writing through `commitSettings`
    - Construct `RuntimeDiscoveryPort` wrapping the existing runtime detection logic
    - Pass the existing `AbortSignal` from `createShutdown` as `LifecyclePort`
    - Expose `inferenceTracker` on the returned services object
    - _Requirements: 1.3, 1.4, 1.5, 3.3_
  - [x] 10.2 Add `inferenceActuals` to the `commitSettings` mutation path in `src/services.ts`
    - Apply `sanitizeInferenceActuals` before writing
    - _Requirements: 3.3, 3.5_

- [x] 11. Register MCP tools
  - **Depends on:** Task 10
  - [x] 11.1 Register `llamafarm_inference_status` in `src/catalog.ts`
    - Input schema: no required fields
    - Output: `InferenceStatusResult` fields documented in catalog
    - _Requirements: 4.1, 4.2, 4.3_
  - [x] 11.2 Register `llamafarm_inference_actuals` in `src/catalog.ts`
    - Input schema: optional `repo` string field
    - Output: `InferenceActualsResult` fields documented in catalog
    - _Requirements: 5.1, 5.2, 5.3, 5.4_
  - [x] 11.3 Add dispatch handlers for both tools in `src/index.ts`
    - `llamafarm_inference_status`: call `services.inferenceTracker.getLiveStatus()`
    - `llamafarm_inference_actuals`: call `services.inferenceTracker.queryActuals(input)`
    - _Requirements: 4.1, 4.3, 5.1, 5.4_

- [x] 12. Add panel API routes
  - **Depends on:** Task 10
  - [x] 12.1 Add `GET /api/inference/status` route in `src/panel.ts`
    - Return `InferenceStatusResult` JSON (always 200) from `services.inferenceTracker.getLiveStatus()`
    - _Requirements: 6.1, 6.2, 6.3_
  - [x] 12.2 Add `GET /api/inference/actuals` route in `src/panel.ts`
    - Accept optional `?repo=` query parameter; call `services.inferenceTracker.queryActuals({ repo })`
    - Return `InferenceActualsResult` JSON (always 200)
    - _Requirements: 6.4_

- [x] 13. Checkpoint — integration complete
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 14. Write unit tests
  - **Depends on:** Task 4, Task 5, Task 6, Task 2
  - [ ]* 14.1 Write edge-case unit tests in `test/inference/tracker.test.ts`
    - `processProbeResult`: session start/stop transitions with concrete probe payloads
    - `buildStorageKey`: a few repo+runtime pairs verifying the `@`-separated format
    - _Requirements: 1.1, 1.2, 3.3_
  - [ ]* 14.2 Write edge-case unit tests in `test/inference/contracts.test.ts`
    - `mergeActualRecord`: two records with known fields, verify peak and weighted-mean arithmetic
    - `sanitizeInferenceActuals`: 501-entry map → 500 retained, oldest evicted
    - `annotateScore`: zero estimated RAM division guard, exact 20%/80% boundary values
    - _Requirements: 3.4, 3.5, 7.1, 7.2, 7.3_

- [ ] 15. Write property-based tests
  - **Depends on:** Task 14
  - [ ]* 15.1 Write Property 1 test in `test/inference/tracker.pbt.test.ts`
    - **Property 1: Session start on new active model**
    - **Validates: Requirements 1.1**
  - [ ]* 15.2 Write Property 2 test in `test/inference/tracker.pbt.test.ts`
    - **Property 2: Session end on idle probe**
    - **Validates: Requirements 1.2**
  - [ ]* 15.3 Write Property 3 test in `test/inference/tracker.pbt.test.ts`
    - **Property 3: Flush on shutdown produces a valid Actual Record**
    - **Validates: Requirements 1.5, 3.1**
  - [ ]* 15.4 Write Property 4 test in `test/inference/tracker.pbt.test.ts`
    - **Property 4: RAM sample count equals probe count**
    - **Validates: Requirements 2.1**
  - [ ]* 15.5 Write Property 5 test in `test/inference/tracker.pbt.test.ts`
    - **Property 5: VRAM is null for non-Ollama probes**
    - **Validates: Requirements 2.2**
  - [ ]* 15.6 Write Property 6 test in `test/inference/tracker.pbt.test.ts`
    - **Property 6: Tokens/sec equals total tokens over total duration**
    - **Validates: Requirements 2.3**
  - [ ]* 15.7 Write Property 7 test in `test/inference/tracker.pbt.test.ts`
    - **Property 7: TTFT mean equals arithmetic mean of all samples**
    - **Validates: Requirements 2.4**
  - [ ]* 15.8 Write Property 8 test in `test/inference/tracker.pbt.test.ts`
    - **Property 8: Session survives fewer than 3 consecutive failures**
    - **Validates: Requirements 2.5**
  - [ ]* 15.9 Write Property 9 test in `test/inference/tracker.pbt.test.ts`
    - **Property 9: Session ends with error on 3 consecutive failures**
    - **Validates: Requirements 2.6, 3.2**
  - [ ]* 15.10 Write Property 10 test in `test/inference/tracker.pbt.test.ts`
    - **Property 10: Merge keeps peak values and weighted mean**
    - **Validates: Requirements 3.4**
  - [ ]* 15.11 Write Property 11 test in `test/inference/tracker.pbt.test.ts`
    - **Property 11: Sanitize caps at 500 and evicts oldest**
    - **Validates: Requirements 3.5**
  - [ ]* 15.12 Write Property 12 test in `test/inference/tracker.pbt.test.ts`
    - **Property 12: Actuals prefix query returns all and only matching records**
    - **Validates: Requirements 5.2**
  - [ ]* 15.13 Write Property 13 test in `test/inference/tracker.pbt.test.ts`
    - **Property 13: Estimate deviation formula is correct**
    - **Validates: Requirements 7.1, 7.2, 7.3**

- [ ] 16. Write integration tests
  - **Depends on:** Task 10, Task 11, Task 12, Task 14
  - [ ]* 16.1 Extend `test/services.test.ts` with services wiring verification
    - After `createServices`, returned object exposes `inferenceTracker` with correct shape
    - `commitSettings` for `inferenceActuals` round-trips correctly through `sanitizeInferenceActuals`
    - _Requirements: 3.3, 3.5_
  - [ ]* 16.2 Extend `test/panel.test.ts` with panel route tests
    - `GET /api/inference/status` returns JSON matching `InferenceStatusResult` when no session is active
    - `GET /api/inference/actuals` with and without `?repo=` query param returns correct shapes
    - _Requirements: 4.1, 4.2, 5.1, 5.4, 6.1, 6.3_

- [x] 17. Final checkpoint — all tests pass
  - Ensure all tests pass, ask the user if questions arise.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1", "2.2", "3.1", "7.1", "8.1", "8.2"] },
    { "id": 2, "tasks": ["2.3", "4.1"] },
    { "id": 3, "tasks": ["4.2", "5.1"] },
    { "id": 4, "tasks": ["5.2", "6.1", "6.2", "6.3"] },
    { "id": 5, "tasks": ["6.4"] },
    { "id": 6, "tasks": ["9"] },
    { "id": 7, "tasks": ["10.1", "10.2"] },
    { "id": 8, "tasks": ["11.1", "11.2", "12.1", "12.2"] },
    { "id": 9, "tasks": ["11.3"] },
    { "id": 10, "tasks": ["13"] },
    { "id": 11, "tasks": ["14.1", "14.2"] },
    { "id": 12, "tasks": ["15.1", "15.2", "15.3", "15.4", "15.5", "15.6", "15.7", "15.8", "15.9", "15.10", "15.11", "15.12", "15.13"] },
    { "id": 13, "tasks": ["16.1", "16.2"] },
    { "id": 14, "tasks": ["17"] }
  ]
}
```
