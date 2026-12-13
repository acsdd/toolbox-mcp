/**
 * Inference Tracker — domain service for session management, metric
 * accumulation, persistence, and annotation.
 *
 * Pure domain logic: no direct I/O imports. All I/O is injected through ports.
 */
import type {
  ActualRecord,
  InferenceActualsInput,
  InferenceActualsResult,
  InferenceAnnotation,
  InferenceStatusResult,
  LiveSessionState,
  OllamaProbeResult,
  ProbeError,
  ProbeResult,
} from './contracts.js'
import type { InferenceTrackerPorts } from './ports.js'

export interface InferenceTracker {
  /** Returns the current live status (cached from last probe). Never probes. */
  getLiveStatus(): InferenceStatusResult
  /** Returns all matching persisted records (Requirement 5). */
  queryActuals(input?: InferenceActualsInput): InferenceActualsResult
  /**
   * Returns annotation fields for a single model's scored result.
   * Returns null fields when no Actual Record exists for that repo.
   * (Requirement 7)
   */
  annotateScore(
    repoId: string,
    estimatedRamBytes: number,
    estimatedVramBytes: number | null,
  ): InferenceAnnotation
  /** Flush any in-progress session to disk and stop the poller interval. */
  close(): Promise<void>
}

// ---------------------------------------------------------------------------
// Storage key helpers
// ---------------------------------------------------------------------------

/** Build the settings storage key for a session: "{repoId}@{runtimeId}" */
export function buildStorageKey(repoId: string, runtimeId: string): string {
  return `${repoId}@${runtimeId}`
}

// ---------------------------------------------------------------------------
// Actual Record merge
// ---------------------------------------------------------------------------

/**
 * Merge an incoming session's ActualRecord into an existing one.
 * Applies design-doc merge rules: peak = max, means are session-count-weighted.
 */
export function mergeActualRecord(
  existing: ActualRecord,
  incoming: ActualRecord,
): ActualRecord {
  const peakRamBytes = Math.max(existing.peakRamBytes, incoming.peakRamBytes)

  let peakVramBytes: number | null
  if (existing.peakVramBytes === null && incoming.peakVramBytes === null) {
    peakVramBytes = null
  } else {
    peakVramBytes = Math.max(existing.peakVramBytes ?? 0, incoming.peakVramBytes ?? 0)
  }

  let meanTokensPerSec: number | null
  if (existing.meanTokensPerSec !== null && incoming.meanTokensPerSec !== null) {
    meanTokensPerSec =
      (existing.meanTokensPerSec * existing.sessionCount + incoming.meanTokensPerSec) /
      (existing.sessionCount + 1)
  } else {
    meanTokensPerSec = existing.meanTokensPerSec ?? incoming.meanTokensPerSec
  }

  let meanTtftMs: number | null
  if (existing.meanTtftMs !== null && incoming.meanTtftMs !== null) {
    meanTtftMs =
      (existing.meanTtftMs * existing.sessionCount + incoming.meanTtftMs) /
      (existing.sessionCount + 1)
  } else {
    meanTtftMs = existing.meanTtftMs ?? incoming.meanTtftMs
  }

  return {
    repoId: existing.repoId,
    runtimeId: existing.runtimeId,
    startedAt: existing.startedAt,
    endedAt: incoming.endedAt,
    peakRamBytes,
    peakVramBytes,
    meanTokensPerSec,
    meanTtftMs,
    sampleCount: existing.sampleCount + incoming.sampleCount,
    sessionCount: existing.sessionCount + 1,
    lastSeen: incoming.endedAt,
    error: incoming.error,
  }
}

// ---------------------------------------------------------------------------
// Session builder
// ---------------------------------------------------------------------------

function newSession(repoId: string, runtimeId: string, now: number): LiveSessionState {
  return {
    repoId,
    runtimeId,
    startedAt: now,
    ramBytes: null,
    peakRamBytes: 0,
    vramBytes: null,
    peakVramBytes: null,
    tokensPerSec: null,
    latestTtftMs: null,
    meanTtftMs: null,
    ttftSampleCount: 0,
    totalTokens: 0,
    totalEvalMs: 0,
    sampleCount: 0,
    consecutiveFailures: 0,
  }
}

// ---------------------------------------------------------------------------
// Session → ActualRecord conversion
// ---------------------------------------------------------------------------

function sessionToRecord(session: LiveSessionState, endedAt: number, error: boolean): ActualRecord {
  const meanTokensPerSec =
    session.totalEvalMs > 0
      ? session.totalTokens / (session.totalEvalMs / 1000)
      : null

  return {
    repoId: session.repoId,
    runtimeId: session.runtimeId,
    startedAt: session.startedAt,
    endedAt,
    peakRamBytes: session.peakRamBytes,
    peakVramBytes: session.peakVramBytes,
    meanTokensPerSec,
    meanTtftMs: session.meanTtftMs,
    sampleCount: session.sampleCount,
    sessionCount: 1,
    lastSeen: endedAt,
    error,
  }
}

// ---------------------------------------------------------------------------
// Metric accumulation helpers
// ---------------------------------------------------------------------------

function applyOllamaMetrics(session: LiveSessionState, probe: OllamaProbeResult): void {
  // RAM
  if (probe.rssBytes !== null) {
    session.ramBytes = probe.rssBytes
    if (probe.rssBytes > session.peakRamBytes) {
      session.peakRamBytes = probe.rssBytes
    }
  }

  // VRAM — treat 0 from probe as null (absent VRAM data)
  if (probe.vramBytes !== null && probe.vramBytes !== 0) {
    session.vramBytes = probe.vramBytes
    session.peakVramBytes =
      session.peakVramBytes === null
        ? probe.vramBytes
        : Math.max(session.peakVramBytes, probe.vramBytes)
  }

  // Tokens/sec
  if (probe.evalTokensDelta !== null && probe.evalDurationNs !== null && probe.evalDurationNs > 0) {
    session.totalTokens += probe.evalTokensDelta
    session.totalEvalMs += probe.evalDurationNs / 1_000_000
    if (session.totalEvalMs > 0) {
      session.tokensPerSec = session.totalTokens / (session.totalEvalMs / 1000)
    }
  }

  // TTFT
  if (probe.promptEvalDurationNs !== null && probe.promptEvalDurationNs > 0) {
    const ttftMs = probe.promptEvalDurationNs / 1_000_000
    session.latestTtftMs = ttftMs
    session.meanTtftMs =
      session.meanTtftMs === null
        ? ttftMs
        : (session.meanTtftMs * session.ttftSampleCount + ttftMs) / (session.ttftSampleCount + 1)
    session.ttftSampleCount++
  }

  session.sampleCount++
}

function applyGenericMetrics(session: LiveSessionState, rssBytes: number | null): void {
  if (rssBytes !== null) {
    session.ramBytes = rssBytes
    if (rssBytes > session.peakRamBytes) {
      session.peakRamBytes = rssBytes
    }
  }
  // VRAM remains null for generic probes
  session.sampleCount++
}

// ---------------------------------------------------------------------------
// processProbeResult — exported for unit testing
// ---------------------------------------------------------------------------

/**
 * Apply a single successful probe result to the session map.
 * Returns the (possibly new, possibly ended) session for the runtime, or null
 * if the runtime went idle and had no active session.
 *
 * Side-effects on `sessions` map are intentional (mutates in-place).
 */
export function processProbeResult(
  sessions: Map<string, LiveSessionState>,
  probe: ProbeResult,
  now: number,
  onSessionEnd: (session: LiveSessionState, endedAt: number, error: boolean) => void,
): void {
  const runtimeId = probe.runtimeId
  const existing = sessions.get(runtimeId) ?? null

  const modelName = probe.modelName

  if (modelName === null) {
    // Model is idle
    if (existing !== null) {
      // End the session normally
      sessions.delete(runtimeId)
      onSessionEnd(existing, now, false)
    }
    return
  }

  // Model is running — repoId is the model name from the probe
  const repoId = modelName

  if (existing === null) {
    // Start a new session
    const session = newSession(repoId, runtimeId, now)
    // Apply first sample immediately
    if (probe.kind === 'ollama') {
      applyOllamaMetrics(session, probe)
    } else {
      applyGenericMetrics(session, probe.rssBytes)
    }
    sessions.set(runtimeId, session)
    return
  }

  if (existing.repoId !== repoId) {
    // Model changed: end old session, start new one
    onSessionEnd(existing, now, false)
    const session = newSession(repoId, runtimeId, now)
    if (probe.kind === 'ollama') {
      applyOllamaMetrics(session, probe)
    } else {
      applyGenericMetrics(session, probe.rssBytes)
    }
    sessions.set(runtimeId, session)
    return
  }

  // Same model — update metrics
  existing.consecutiveFailures = 0
  if (probe.kind === 'ollama') {
    applyOllamaMetrics(existing, probe)
  } else {
    applyGenericMetrics(existing, probe.rssBytes)
  }
}

/**
 * Apply a probe error to the session map.
 * Increments `consecutiveFailures`; ends the session with `error = true`
 * if the counter reaches 3.
 */
export function processProbeError(
  sessions: Map<string, LiveSessionState>,
  error: ProbeError,
  now: number,
  onSessionEnd: (session: LiveSessionState, endedAt: number, error: boolean) => void,
): void {
  const session = sessions.get(error.runtimeId)
  if (session === undefined) return

  session.consecutiveFailures++
  if (session.consecutiveFailures >= 3) {
    sessions.delete(error.runtimeId)
    onSessionEnd(session, now, true)
  }
}

// ---------------------------------------------------------------------------
// createInferenceTracker — the public factory
// ---------------------------------------------------------------------------

export function createInferenceTracker(ports: InferenceTrackerPorts): InferenceTracker {
  const now = () => ports.now?.() ?? Date.now()
  const intervalMs = ports.intervalMs ?? 5000

  // Per-runtime live session state
  const sessions = new Map<string, LiveSessionState>()

  // Flush session to settings (merge with any existing record for the key)
  function persistSession(session: LiveSessionState, endedAt: number, error: boolean): void {
    const incoming = sessionToRecord(session, endedAt, error)
    const key = buildStorageKey(session.repoId, session.runtimeId)
    const existing = ports.settings.getActuals()[key]
    const record = existing !== undefined ? mergeActualRecord(existing, incoming) : incoming
    // Fire-and-forget; settings write failures do not crash the poller
    ports.settings.saveActual(record).catch(() => {
      // Settings write failures are non-fatal; the in-memory state is unaffected.
    })
  }

  // Single probe tick for one runtime
  async function probeSingle(id: string, baseUrl: string): Promise<void> {
    let result: ProbeResult | ProbeError
    try {
      result = await ports.probe.probe(id, baseUrl)
    } catch (err) {
      // Unexpected synchronous throw from probe implementation — treat as error
      const cause = err instanceof Error ? err.message : String(err)
      result = { runtimeId: id, cause }
    }

    const ts = now()
    if ('cause' in result) {
      processProbeError(sessions, result as ProbeError, ts, persistSession)
    } else {
      processProbeResult(sessions, result as ProbeResult, ts, persistSession)
    }
  }

  // Poller tick — probe all running runtimes in parallel
  async function tick(): Promise<void> {
    let runtimes: Array<{ id: string; baseUrl: string; pid: number | null }>
    try {
      runtimes = ports.runtimes.listRunning()
    } catch {
      return
    }
    await Promise.allSettled(runtimes.map((r) => probeSingle(r.id, r.baseUrl)))
  }

  const intervalHandle = setInterval(() => {
    void tick()
  }, intervalMs)

  // Honour the AbortSignal from createShutdown
  const { signal } = ports.lifecycle
  if (signal.aborted) {
    clearInterval(intervalHandle)
  } else {
    signal.addEventListener('abort', () => clearInterval(intervalHandle), { once: true })
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  function getLiveStatus(): InferenceStatusResult {
    // Return the first active session (or null if none)
    for (const [, session] of sessions) {
      const durationMs = now() - session.startedAt
      return {
        activeRepoId: session.repoId,
        runtimeId: session.runtimeId,
        sessionDurationSeconds: durationMs / 1000,
        ramBytes: session.ramBytes,
        vramBytes: session.vramBytes,
        tokensPerSec: session.tokensPerSec,
        ttftMs: session.latestTtftMs,
      }
    }
    return {
      activeRepoId: null,
      runtimeId: null,
      sessionDurationSeconds: null,
      ramBytes: null,
      vramBytes: null,
      tokensPerSec: null,
      ttftMs: null,
    }
  }

  function queryActuals(input?: InferenceActualsInput): InferenceActualsResult {
    const all = ports.settings.getActuals()
    const prefix = input?.repo
    if (!prefix) {
      return { records: Object.values(all) }
    }
    const lowerPrefix = prefix.toLowerCase()
    const records = Object.values(all).filter((r) =>
      r.repoId.toLowerCase().startsWith(lowerPrefix),
    )
    return { records }
  }

  function annotateScore(
    repoId: string,
    estimatedRamBytes: number,
    estimatedVramBytes: number | null,
  ): InferenceAnnotation {
    const all = ports.settings.getActuals()
    // Find the first record matching this repoId (case-insensitive, any runtime)
    const lowerRepoId = repoId.toLowerCase()
    const record = Object.values(all).find((r) => r.repoId.toLowerCase() === lowerRepoId) ?? null

    if (record === null) {
      return {
        measuredRamBytes: null,
        measuredVramBytes: null,
        estimateDeviation: null,
        overfit_warning: false,
        underfit_hint: false,
      }
    }

    const measuredRamBytes = record.peakRamBytes
    const measuredVramBytes = record.peakVramBytes

    let estimateDeviation: number | null
    let overfit_warning: boolean
    let underfit_hint: boolean

    if (estimatedRamBytes > 0) {
      estimateDeviation = (measuredRamBytes - estimatedRamBytes) / estimatedRamBytes
      overfit_warning = measuredRamBytes > estimatedRamBytes * 1.2
      underfit_hint = measuredRamBytes < estimatedRamBytes * 0.8
    } else {
      estimateDeviation = null
      overfit_warning = false
      underfit_hint = false
    }

    return {
      measuredRamBytes,
      measuredVramBytes,
      estimateDeviation,
      overfit_warning,
      underfit_hint,
    }
  }

  async function close(): Promise<void> {
    clearInterval(intervalHandle)

    const flushPromises: Promise<void>[] = []
    const endedAt = now()

    for (const [runtimeId, session] of sessions) {
      const incoming = sessionToRecord(session, endedAt, false)
      const key = buildStorageKey(session.repoId, runtimeId)
      const existing = ports.settings.getActuals()[key]
      const record = existing !== undefined ? mergeActualRecord(existing, incoming) : incoming
      flushPromises.push(ports.settings.saveActual(record))
    }
    sessions.clear()

    await Promise.allSettled(flushPromises)
  }

  return {
    getLiveStatus,
    queryActuals,
    annotateScore,
    close,
  }
}
