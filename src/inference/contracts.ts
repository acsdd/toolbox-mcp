/** All shared DTOs for the inference resource tracking domain. */

/** Raw data returned by a successful probe of a running Ollama runtime. */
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

/** Raw data returned by a successful probe of a generic runtime (LM Studio, etc.). */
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

/** What llamafarm_inference_actuals returns. */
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
