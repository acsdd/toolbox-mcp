import type { FetchLike } from '@toolbox/widgets'
import type { GenericProbeResult, ProbeError } from './contracts.js'
import type { ProbePort } from './ports.js'

interface OpenAIModelsResponse {
  data: Array<{ id: string }>
}

export function createGenericProbe(fetchImpl?: FetchLike): ProbePort {
  const fetch: FetchLike = fetchImpl ?? (globalThis.fetch as FetchLike)

  return {
    async probe(runtimeId: string, baseUrl: string): Promise<GenericProbeResult | ProbeError> {
      let response: Response
      try {
        response = await fetch(`${baseUrl}/v1/models`, {
          signal: AbortSignal.timeout(4000),
        })
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err)
        return { runtimeId, cause }
      }

      if (!response.ok) {
        return {
          kind: 'generic',
          runtimeId,
          modelName: null,
          rssBytes: null,
        }
      }

      let body: OpenAIModelsResponse
      try {
        body = (await response.json()) as OpenAIModelsResponse
      } catch (err) {
        const cause = err instanceof Error ? err.message : String(err)
        return { runtimeId, cause }
      }

      const data = Array.isArray(body?.data) ? body.data : []

      return {
        kind: 'generic',
        runtimeId,
        modelName: data[0]?.id ?? null,
        rssBytes: null,
      }
    },
  }
}
