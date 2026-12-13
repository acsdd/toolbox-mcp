import type { FetchLike } from '@toolbox/widgets'
import type { OllamaProbeResult, ProbeError } from './contracts.js'
import type { ProbePort } from './ports.js'

interface OllamaPsResponse {
  models: Array<{
    name: string
    model: string
    size: number
    digest: string
    details: { family: string; parameter_size: string; quantization_level: string }
    expires_at: string
    size_vram: number
  }>
}

export function createOllamaProbe(fetchImpl?: FetchLike): ProbePort {
  const fetch: FetchLike = fetchImpl ?? (globalThis.fetch as FetchLike)

  return {
    async probe(runtimeId: string, baseUrl: string): Promise<OllamaProbeResult | ProbeError> {
      let response: Response
      try {
        response = await fetch(`${baseUrl}/api/ps`, {
          signal: AbortSignal.timeout(4000),
        })
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err)
        return { runtimeId, cause }
      }

      let body: OllamaPsResponse
      try {
        body = (await response.json()) as OllamaPsResponse
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err)
        return { runtimeId, cause }
      }

      const models = Array.isArray(body?.models) ? body.models : []

      if (models.length === 0) {
        return {
          kind: 'ollama',
          runtimeId,
          modelName: null,
          vramBytes: null,
          evalTokensDelta: null,
          evalDurationNs: null,
          promptEvalDurationNs: null,
          rssBytes: null,
        }
      }

      const first = models[0]
      const rawVram = first.size_vram ?? null
      const vramBytes = rawVram !== null && rawVram !== 0 ? rawVram : null

      return {
        kind: 'ollama',
        runtimeId,
        modelName: first.name,
        vramBytes,
        evalTokensDelta: null,
        evalDurationNs: null,
        promptEvalDurationNs: null,
        rssBytes: null,
      }
    },
  }
}
