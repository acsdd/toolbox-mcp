import type { ProbeResult, ProbeError, ActualRecord } from './contracts.js'

export interface ProbePort {
  probe(runtimeId: string, baseUrl: string): Promise<ProbeResult | ProbeError>
}

export interface ProcessPort {
  rss(pid: number): Promise<number | null>
}

export interface InferenceSettingsPort {
  getActuals(): Record<string, ActualRecord>
  saveActual(record: ActualRecord): Promise<void>
}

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
  intervalMs?: number
}
