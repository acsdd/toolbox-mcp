# Design Document

## Overview

Inference Resource Tracking adds a background service — the **Inference Tracker** — to toolbox-mcp that probes running local model runtimes on a fixed interval, detects when a model starts and stops serving requests, accumulates live metrics (RAM, VRAM, tokens/sec, TTFT), and persists peak values per model per runtime in the existing settings file. Those measurements are exposed through two new MCP tools and a live card in the ops panel, and are fed back into the Model Farm's fit scorer so static estimates are annotated with real deviation percentages.

The design follows every existing architectural convention in the codebase:

- Pure domain logic in an injectable-port service, never importing Node I/O directly.
- Settings mutations through `commitSettings` to maintain atomicity and queue ordering.
- Background polling via `setInterval` / `clearInterval`, wired to the shutdown `AbortSignal` from `createShutdown`.
- New types added to a dedicated `src/inference/contracts.ts` and new ports to `src/inference/ports.ts`.
- MCP tools registered in `src/catalog.ts` and dispatched in `src/index.ts`.
- Panel API route `/api/inference/status` added in `src/panel.ts`.

## Architecture

### Component boundaries

The Inference Tracker is a standalone domain service that sits beside `createModelFarmService`. It is created once inside `createServices` and receives ports that isolate it from all Node I/O.

```
createServices
  ├─ createModelFarmService      (existing)
  └─ createInferenceTracker      (new)
        ├─ ProbePort             reads /api/ps, /v1/models, or /proc/<pid>/status
        ├─ ProcessPort           reads resident-set memory for a PID
        ├─ InferenceSettingsPort reads/writes inferenceActuals via commitSettings
        └─ LifecyclePort         honours shutdown AbortSignal (reused from modelfarm/ports.ts)
```

The Model Farm score path queries the Inference Tracker's `getActual(repoId)` method to retrieve persisted records. The panel API reads `InferenceTracker.getLiveStatus()` for the live card and `InferenceTracker.queryActuals(repo?)` for the detail view.

### Probe strategy by runtime

| Runtime | Probe endpoint | RAM source | VRAM source | tokens/sec | TTFT |
|---|---|---|---|---|---|
| Ollama | `GET /api/ps` | process RSS (ProcessPort) | `size_vram` from `/api/ps` | `eval_count / eval_duration` | `prompt_eval_duration` (ms) |
| LM Studio | `GET /v1/models` (models list only) | process RSS | — | — | — |
| Others | port health check | process RSS | — | — | — |

For Ollama, `GET /api/ps` returns the loaded model entry when a model is active. The entry includes `name`, `size_vram`, `eval_count`, `eval_duration`, and `prompt_eval_duration`. When the endpoint returns an empty `models` array the model is considered unloaded. (Requirement 1.1, 1.2, 2.2, 2.3, 2.4.)

For LM Studio and other runtimes that do not expose a live-resource endpoint, process-level resident-set size is the only available metric. VRAM, tokens/sec, and TTFT are absent (null) for these runtimes. (Requirement 2.2, 2.3, 2.4.)

### Data flow

```
setInterval (5 s default)
  │
  ▼
ProbePort.probeRuntime(runtimeId)
  │   returns OllamaProbeResult | GenericProbeResult
  │
  ▼
InferenceTracker (domain)
  ├─ detect session start/stop (Requirement 1.1, 1.2)
  ├─ accumulate samples (Requirement 2.1–2.4)
  ├─ handle failures (Requirement 2.5, 2.6)
  │
  ▼  (session end)
mergeActualRecord + sanitizeInferenceActuals
  │
  ▼
InferenceSettingsPort.saveActuals(record)   → settings.json
  │
  ▼
commitSettings queue (atomic, ordered)
```

## Components and Interfaces

### src/inference/contracts.ts

```typescript
/** All shared DTOs for the inference resource tracking domain. */

/** Raw data returned by a successful probe of a running runtime. */
export interface OllamaProbeResult {
  kind: 'ollama'
  runtimeId: string
  /** Ollama model name as returned by /api/ps, e.g. "llama3:8b-q4_K_M". */
  modelName: string | null
  /** VRAM occupied by the loaded model in bytes, from size_vram. */
  vramBytes: number | null
  /** eval_count tokens reported since last probe. */
  evalTokensDelta: number | null
  /** eval_duration nanoseconds for the token delta. */
  evalDurationNs: number | null
  /** prompt_eval_duration nanoseconds (time-to-first-token proxy). */
  promptEvalDurationNs: number | null
  /** Resident-set size of the Ollama server process in bytes. */
  rssBytes: number | null
}

export interface GenericProbeResult {
  kind: 'generic'
  runtimeId: string
  /** Model name when determinable from the runtime's model-list endpoint, else null. */
  modelName: string | null
  /** Resident-set size of the runtime process in bytes. */
  rssBytes: number | null
}

export type ProbeResult = OllamaProbeResult | GenericProbeResult

/** Error returned when a probe attempt fails (network, timeout, parse error). */
export interface ProbeError {
  runtimeId: string
  cause: string
}

/** Live state accumulated for the current Inference Session. */
export interface LiveSessionState {
  repoId: string
  runtimeId: string
  startedAt: number          // Unix ms
  /** Latest RAM sample in bytes. */
  ramBytes: number | null
  /** Peak RAM bytes seen across all probes this session. */
  peakRamBytes: number
  /** Latest VRAM sample in bytes (Ollama only). */
  vramBytes: number | null
  /** Peak VRAM bytes seen across all probes this session. */
  peakVramBytes: number | null
  /** Rolling tokens/sec computed from cumulative eval counts. */
  tokensPerSec: number | null
  /** Latest TTFT sample in ms. */
  latestTtftMs: number | null
  /** Mean TTFT across all probes that reported a value. */
  meanTtftMs: number | null
  /** Number of TTFT samples accumulated for the mean. */
  ttftSampleCount: number
  /** Cumulative tokens counted across all probes. */
  totalTokens: number
  /** Cumulative eval duration in ms across all probes. */
  totalEvalMs: number
  /** Number of successful probes this session. */
  sampleCount: number
  /** Count of consecutive probe failures (reset on success). */
  consecutiveFailures: number
}

/** Null means no session is currently in progress. */
export type InferenceStatus = { session: LiveSessionState } | { session: null }

/** Persisted snapshot written at the end of an Inference Session. */
export interface ActualRecord {
  repoId: string
  runtimeId: string
  startedAt: number          // Unix ms
  endedAt: number            // Unix ms
  peakRamBytes: number
  peakVramBytes: number | null
  meanTokensPerSec: number | null
  meanTtftMs: number | null
  sampleCount: number
  sessionCount: number       // how many sessions have been merged into this record
  lastSeen: number           // Unix ms of the most recent session end
  error: boolean
}

/** What the MCP tool llamafarm_inference_status returns. */
export interface InferenceStatusResult {
  activeRepoId: string | null
  runtimeId: string | null
  sessionDurationSeconds: number | null
  ramBytes: number | null
  vramBytes: number | null
  tokensPerSec: number | null
  ttftMs: number | null
}

/** Input accepted by llamafarm_inference_actuals. */
export interface InferenceActualsInput {
  repo?: string | null
}

/** What llamafarm_inference_actuals returns for each record. */
export interface InferenceActualsResult {
  records: ActualRecord[]
}

/** Fields injected into scored model results when an Actual Record exists (Requirement 7.4). */
export interface InferenceAnnotation {
  measuredRamBytes: number | null
  measuredVramBytes: number | null
  /** (measured - estimated) / estimated expressed as a fraction; null when no actual exists. */
  estimateDeviation: number | null
  overfit_warning: boolean
  underfit_hint: boolean
}
```

### src/inference/ports.ts

```typescript
import type { ProbeResult, ProbeError, ActualRecord } from './contracts.js'

/**
 * Abstracts the HTTP call to a runtime's live-resource endpoint.
 * Returns a ProbeResult on success or ProbeError on failure.
 */
export interface ProbePort {
  probe(runtimeId: string, baseUrl: string): Promise<ProbeResult | ProbeError>
}

/**
 * Abstracts reading resident-set size for a runtime process by PID.
 * Returns null when the PID cannot be found or the platform does not support it.
 */
export interface ProcessPort {
  rss(pid: number): Promise<number | null>
}

/**
 * Abstracts all settings I/O for inference actuals.
 * Writes are issued through commitSettings to maintain queue ordering.
 */
export interface InferenceSettingsPort {
  /** Read all persisted actual records from settings. */
  getActuals(): Record<string, ActualRecord>
  /** Merge and persist a new record; calls commitSettings internally. */
  saveActual(record: ActualRecord): Promise<void>
}

/**
 * Runtime discovery: returns the base URL and PID for each running runtime.
 * Reuses RuntimePort.status from the existing modelfarm ports rather than
 * re-detecting runtimes from scratch.
 */
export interface RuntimeDiscoveryPort {
  listRunning(): Array<{ id: string; baseUrl: string; pid: number | null }>
}

export interface InferenceTrackerPorts {
  probe: ProbePort
  process: ProcessPort
  settings: InferenceSettingsPort
  runtimes: RuntimeDiscoveryPort
  lifecycle: import('../modelfarm/ports.js').LifecyclePort
  now?: () => number
  /** Probe interval in milliseconds; defaults to 5000. */
  intervalMs?: number
}
```

### src/inference/tracker.ts (domain service)

```typescript
import type {
  ActualRecord,
  InferenceActualsInput,
  InferenceActualsResult,
  InferenceAnnotation,
  InferenceStatus,
  InferenceStatusResult,
  LiveSessionState,
  ProbeError,
  ProbeResult,
} from './contracts.js'
import type { InferenceTrackerPorts } from './ports.js'

export interface InferenceTracker {
  /** Returns the current live status (cached from last probe). */
  getLiveStatus(): InferenceStatusResult
  /** Returns all matching persisted records (Requirement 5). */
  queryActuals(input?: InferenceActualsInput): InferenceActualsResult
  /**
   * Returns annotation fields for a single model's scored result.
   * Returns null fields when no Actual Record exists for that repo.
   * (Requirement 7)
   */
  annotateScore(repoId: string, estimatedRamBytes: number, estimatedVramBytes: number | null): InferenceAnnotation
  /** Flush any in-progress session to disk and stop the poller. */
  close(): Promise<void>
}

export function createInferenceTracker(ports: InferenceTrackerPorts): InferenceTracker
```

### Settings schema extension (src/config.ts)

```typescript
// Added to StoredSettings (version stays at 2; field is optional):
inferenceActuals?: Record<string, import('./inference/contracts.js').ActualRecord>
```

```typescript
// New sanitize function following the sanitizeModelNotes pattern:
export const MAX_INFERENCE_ACTUALS = 500
export const ACTUAL_KEY_MAX_LENGTH = 300  // "{repoId}@{runtimeId}"

export function sanitizeInferenceActuals(
  raw: unknown
): Record<string, ActualRecord> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const entries: [string, ActualRecord][] = []
  const candidates: [string, ActualRecord][] = []
  for (const [key, value] of Object.entries(raw)) {
    const record = parseActualRecord(key, value)
    if (record) candidates.push([key, record])
  }
  // Sort by lastSeen descending; keep the newest MAX_INFERENCE_ACTUALS.
  candidates.sort((a, b) => b[1].lastSeen - a[1].lastSeen)
  for (const entry of candidates.slice(0, MAX_INFERENCE_ACTUALS)) {
    entries.push(entry)
  }
  return Object.fromEntries(entries)
}
```

### Panel API route (src/panel.ts addition)

```
GET /api/inference/status
  → InferenceStatusResult (JSON, always 200)

GET /api/inference/actuals?repo=<prefix>
  → InferenceActualsResult (JSON, always 200)
```

Both routes read from cached in-memory state via `InferenceTracker`. They never issue a probe and always respond within 500 ms (Requirement 4.3).

## Data Models

### Storage key

Each Actual Record is stored under the key `{repoId}@{runtimeId}`. The `@` separator is never legal in a HuggingFace repo id or a runtime id, so the key is unambiguous. Keys are compared case-sensitively at write time and case-insensitively for the prefix-match query in Requirement 5.2.

### ActualRecord merge rules (Requirement 3.4)

When a new session ends and a record already exists for the same key:

```
merged.peakRamBytes  = max(existing.peakRamBytes, incoming.peakRamBytes)
merged.peakVramBytes = max(existing.peakVramBytes ?? 0, incoming.peakVramBytes ?? 0)
                       or null when both are null
merged.meanTokensPerSec =
  existing.meanTokensPerSec != null && incoming.meanTokensPerSec != null
    ? (existing.meanTokensPerSec * existing.sessionCount
       + incoming.meanTokensPerSec) / (existing.sessionCount + 1)
    : existing.meanTokensPerSec ?? incoming.meanTokensPerSec
merged.meanTtftMs    = same weighted-mean formula as meanTokensPerSec
merged.sessionCount  = existing.sessionCount + 1
merged.lastSeen      = incoming.endedAt
merged.error         = incoming.error   // reflects the most recent session only
```

### Record cap (Requirement 3.5)

After every merge, `sanitizeInferenceActuals` is applied to the full map. If the map exceeds 500 entries it retains the 500 entries with the newest `lastSeen` values and drops the rest. This runs inside `commitSettings` so it is atomic with the write.

### StoredSettings extension

The `StoredSettings` interface gains one optional field:

```typescript
inferenceActuals?: Record<string, ActualRecord>
```

When the field is absent (settings written before this feature was deployed), it is treated as an empty map. The `version` field stays at `2` because the new field is purely additive and optional.

### Ollama probe payload

The tracker calls `GET /api/ps` on the Ollama base URL. The response has the shape:

```typescript
interface OllamaPsResponse {
  models: Array<{
    name: string
    model: string
    size: number         // total model memory bytes
    digest: string
    details: { family: string; parameter_size: string; quantization_level: string }
    expires_at: string
    size_vram: number    // GPU VRAM bytes allocated
  }>
}
```

When `models` is empty or the request fails, the runtime is considered idle. The tracker maps `models[0].name` to a repoId through the same `normalizeRepoId` utility used by `createModelFarmService`.

### Live session accumulation

Tokens/sec is maintained as cumulative counters, not a sliding window:

```
totalTokens += evalTokensDelta (from probe)
totalEvalMs += evalDurationNs / 1_000_000
tokensPerSec = totalTokens / (totalEvalMs / 1000)   // when totalEvalMs > 0
```

TTFT mean is a plain arithmetic mean (not weighted by session count) within a single session. The session-count-weighted merge in `sanitizeInferenceActuals` applies only when merging across sessions (Requirement 3.4).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Session start on new active model

*For any* runtime that returns a non-null model name when no session was previously active, calling `processProbeResult` on the tracker state must produce a new session with `repoId` set to the normalized name and `sampleCount` equal to 1.

**Validates: Requirements 1.1**

### Property 2: Session end on idle probe

*For any* active session, calling `processProbeResult` with a probe result that returns a null model name must produce no active session in the resulting state.

**Validates: Requirements 1.2**

### Property 3: Flush on shutdown produces a valid Actual Record

*For any* LiveSessionState at the moment `close()` is called, the persisted Actual Record must contain all required fields (repoId, runtimeId, startedAt, endedAt, peakRamBytes, sessionCount ≥ 1, lastSeen = endedAt) and must satisfy `endedAt ≥ startedAt`.

**Validates: Requirements 1.5, 3.1**

### Property 4: RAM sample count equals probe count

*For any* sequence of N successful probe calls during a single session, the `sampleCount` in the resulting LiveSessionState equals N.

**Validates: Requirements 2.1**

### Property 5: VRAM is null for non-Ollama probes

*For any* GenericProbeResult (kind = 'generic'), the `vramBytes` field on the resulting LiveSessionState is null regardless of the input RSS value.

**Validates: Requirements 2.2**

### Property 6: Tokens/sec equals total tokens over total duration

*For any* sequence of probe results each carrying an evalTokensDelta and evalDurationNs, the computed `tokensPerSec` equals `sum(evalTokensDelta) / (sum(evalDurationNs) / 1_000_000_000)` when total duration is positive.

**Validates: Requirements 2.3**

### Property 7: TTFT mean equals arithmetic mean of all samples

*For any* non-empty list of TTFT probe values during a session, the `meanTtftMs` in the resulting state equals `sum(values) / count(values)`.

**Validates: Requirements 2.4**

### Property 8: Session survives fewer than 3 consecutive failures

*For any* active session, applying 1 or 2 consecutive ProbeError results must leave the session active (session not null, `consecutiveFailures` incremented by 1 each time).

**Validates: Requirements 2.5**

### Property 9: Session ends with error on 3 consecutive failures

*For any* active session, applying exactly 3 consecutive ProbeError results must end the session and set `error = true` on the resulting Actual Record.

**Validates: Requirements 2.6, 3.2**

### Property 10: Merge keeps peak values and weighted mean

*For any* two Actual Records A and B for the same key, the merged record satisfies:
`merged.peakRamBytes = max(A.peakRamBytes, B.peakRamBytes)` and
`merged.meanTokensPerSec` is the session-count-weighted mean of A and B when both are non-null.

**Validates: Requirements 3.4**

### Property 11: Sanitize caps at 500 and evicts oldest

*For any* map of N Actual Records where N > 500, `sanitizeInferenceActuals` returns exactly 500 records, all having `lastSeen` values that are ≥ the lastSeen of any evicted record.

**Validates: Requirements 3.5**

### Property 12: Actuals prefix query returns all and only matching records

*For any* set of persisted records and any query prefix string P, `queryActuals({ repo: P })` returns exactly the records whose repoId starts with P (case-insensitive).

**Validates: Requirements 5.2**

### Property 13: Estimate deviation formula is correct

*For any* (measuredRamBytes, estimatedRamBytes) pair where estimatedRamBytes > 0, `annotateScore` returns `estimateDeviation = (measuredRamBytes - estimatedRamBytes) / estimatedRamBytes` and sets `overfit_warning = measuredRamBytes > estimatedRamBytes * 1.2` and `underfit_hint = measuredRamBytes < estimatedRamBytes * 0.8`.

**Validates: Requirements 7.1, 7.2, 7.3**

## Error Handling

### Probe failures (Requirements 2.5, 2.6)

The tracker counts consecutive probe failures per runtime. On each failure the last known metric values are retained, so the live-status response continues to show the most recent valid reading. After 3 consecutive failures the session ends with `error = true` and a final Actual Record is persisted. The poller continues running after a session ends so it will detect a new session when the runtime comes back.

### Settings write failures

If `commitSettings` rejects, the in-memory session state is unaffected. The tracker logs the error but does not crash or end the session. On the next session end the write is retried. This follows the existing pattern in `createServices` where failed `commitSettings` calls do not propagate to callers.

### Shutdown race

If `close()` is called while a probe is in flight, the probe's result is discarded after the in-flight promise settles. The flush-on-shutdown write is serialized through `commitSettings`; `createServices` already awaits `settingsQueue` before resolving shutdown.

### Runtime not found

If a runtime is no longer listed by `RuntimeDiscoveryPort.listRunning()` while a session is active (e.g. the user stopped Ollama manually), the next probe will fail with a network error and the consecutive-failure path applies (Requirements 2.5, 2.6).

### VRAM absent

When `size_vram` is missing or zero in the Ollama `/api/ps` response, `vramBytes` and `peakVramBytes` are stored as `null`. Downstream consumers (the panel card and MCP tools) display a dash or omit the field rather than showing zero.

## Testing Strategy

### Unit tests

Unit tests validate specific examples and edge cases using the pure domain functions extracted from the tracker:

- `processProbeResult`: session start/stop transitions with concrete probe payloads.
- `mergeActualRecord`: merging two records with known field values, verifying peak and weighted-mean arithmetic.
- `sanitizeInferenceActuals`: a map of exactly 501 records; verify count = 500 and oldest is evicted.
- `buildStorageKey`: a few repo+runtime pairs verifying the `@`-separated format.
- `annotateScore`: zero estimated RAM (division guard), exact boundary values for 20% and 80% thresholds.

### Property-based tests

Property-based tests are written using [fast-check](https://fast-check.io/). Each test runs a minimum of 100 iterations. Test tags use the format `Feature: inference-resource-tracking, Property N: <text>`.

The properties from the Correctness Properties section map to individual `fc.property` calls:

| Test | Property | fast-check generators |
|---|---|---|
| Session start | Property 1 | `fc.string()` for modelName, `fc.string()` for runtimeId |
| Session end | Property 2 | arbitrary `LiveSessionState` + empty probe result |
| Flush validity | Property 3 | arbitrary `LiveSessionState` |
| Sample count | Property 4 | `fc.array(probeResultArb, { minLength: 1, maxLength: 50 })` |
| VRAM null for generic | Property 5 | arbitrary `GenericProbeResult` |
| Tokens/sec formula | Property 6 | `fc.array(fc.tuple(fc.nat(), fc.nat({ min: 1 })))` for (tokens, durationNs) |
| TTFT mean | Property 7 | `fc.array(fc.float({ min: 0 }), { minLength: 1 })` |
| Failure count < 3 | Property 8 | arbitrary `LiveSessionState`, 1 or 2 `ProbeError` values |
| Failure count = 3 | Property 9 | arbitrary `LiveSessionState`, exactly 3 `ProbeError` values |
| Merge peak/mean | Property 10 | two arbitrary `ActualRecord` values |
| Sanitize cap | Property 11 | `fc.array(actualRecordArb, { minLength: 501, maxLength: 1000 })` |
| Prefix query | Property 12 | arbitrary records map + `fc.string()` for prefix |
| Deviation formula | Property 13 | `fc.tuple(fc.nat({ min: 1 }), fc.nat({ min: 1 }))` for (measured, estimated) |

### Integration tests

Integration tests verify the wiring inside `createServices`:

- After calling `createServices`, the returned services object exposes an `inferenceTracker` with the correct shape.
- Calling `commitSettings` for `inferenceActuals` and reading back the value round-trips correctly through `sanitizeInferenceActuals`.
- The panel route `GET /api/inference/status` returns a JSON body matching `InferenceStatusResult` when no session is active.

These tests use `saveSettingsImpl` and `runtimeFetchImpl` injection points to avoid real filesystem and network calls.

### Test file placement

```
src/inference/
  tracker.test.ts        unit + property tests for tracker.ts
  contracts.test.ts      unit tests for sanitizeInferenceActuals, mergeActualRecord
src/config.test.ts       extended with sanitizeInferenceActuals cases
src/panel.test.ts        extended with /api/inference/status and /api/inference/actuals routes
```
