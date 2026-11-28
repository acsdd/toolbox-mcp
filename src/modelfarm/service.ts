/**
 * Electron-free Model Farm service. All I/O and process boundaries are injected;
 * catalog filtering, scoring, visibility, provenance and grouping stay in query.ts.
 */
import {
  diskShortfall,
  diskShortfallLabel,
  gradeMachine,
  gradeSetup,
  isQuantTagRejection,
  latestReference,
  matchInstalledModel,
  normalizeRepoId,
  planOllamaInstall,
  type CatalogModel,
  type MachineGrade,
  type MachineProfile,
  type ScoreRuntime,
  type SetupGrade
} from '@toolbox/widgets'
import type { GgufFile, RuntimeDescriptor, RuntimeInstallOptions, RuntimeInstallResult } from '../runtimes.js'
import type {
  CatalogLoadResult,
  CatalogScope,
  FarmDownload,
  LlamafarmCancelInput,
  LlamafarmCancelResult,
  LlamafarmGradeInput,
  LlamafarmGradeResult,
  LlamafarmInstallInput,
  LlamafarmInstallReason,
  LlamafarmInstallResult,
  LlamafarmProgressResult,
  LlamafarmQuantsResult,
  LlamafarmRemoveInput,
  LlamafarmRemoveResult,
  LlamafarmRunNowResult,
  LlamafarmScoreInput,
  LlamafarmScoreResult,
  LlamafarmSearchInput,
  LlamafarmSearchResult,
  ModelExplainResult,
  ModelFarmMigrationInput,
  ModelFarmMigrationResult,
  ModelFarmPreferences,
  ModelQueryInput,
  ModelQueryResult,
  InstallProjection
} from './contracts.js'
import {
  ALL_MODEL_FORMATS,
  CATALOG_CACHE_RUNTIME,
  isGgufInstallable,
  MCP_CATALOG_POLICY,
  normalizeScopeTasks,
  runtimeForId,
  type ModelFarmCatalogPolicy
} from './policy.js'
import type { ModelFarmPorts } from './ports.js'
import { filterCatalogModels, queryModels } from './query.js'

const INSTALL_FORMATS: Array<'gguf'> = ['gguf']
const DOWNLOAD_HISTORY_LIMIT = 20

export interface ModelFarmServiceOptions {
  now?: () => number
  policy?: ModelFarmCatalogPolicy
}

export interface ModelFarmStatusReport {
  machine: MachineProfile
  machineGrade: MachineGrade
}

export interface ModelFarmRefreshResult {
  machine: MachineProfile
  catalog: number
}

export interface ModelFarmExplainInput {
  repo: string
  quant?: string | null
  runtime?: ScoreRuntime | string | null
}

export interface ModelFarmProjectInstallInput {
  repo: string
  quant?: string | null
}

export interface ModelFarmInstallDryRun {
  repo: string
  runtime: { id: string; label: string; baseUrl: string | null }
  model: CatalogModel | null
  projection: InstallProjection | null
  file: GgufFile | null
  directory: string | null
  destination: string | null
  neededBytes: number | null
  availableBytes: number | null
  shortfallBytes: number | null
  steps: string[]
  ready: boolean
  reason: LlamafarmInstallReason | null
  message: string
}

export interface ModelFarmService {
  llamafarmStatus(forceDetect?: boolean): Promise<MachineProfile>
  llamafarmStatusReport(forceDetect?: boolean): Promise<ModelFarmStatusReport>
  llamafarmCatalog(refresh?: boolean): Promise<CatalogLoadResult>
  llamafarmRefresh(): Promise<ModelFarmRefreshResult>
  llamafarmScore(input: LlamafarmScoreInput): Promise<LlamafarmScoreResult>
  llamafarmSearch(input: LlamafarmSearchInput): Promise<LlamafarmSearchResult>
  llamafarmQuants(repo: string): Promise<LlamafarmQuantsResult>
  llamafarmRunNow(): Promise<LlamafarmRunNowResult>
  llamafarmRemove(input: LlamafarmRemoveInput): Promise<LlamafarmRemoveResult>
  llamafarmGrade(input: LlamafarmGradeInput): Promise<LlamafarmGradeResult>
  llamafarmProgress(): Promise<LlamafarmProgressResult>
  llamafarmCancel(input: LlamafarmCancelInput): Promise<LlamafarmCancelResult>
  llamafarmInstall(input: LlamafarmInstallInput): Promise<LlamafarmInstallResult>
  modelFarmPreferences(): ModelFarmPreferences
  modelFarmSetPreferences(input: unknown): Promise<ModelFarmPreferences>
  modelFarmNotes(): Record<string, string>
  modelFarmSetNote(input: unknown): Promise<Record<string, string>>
  modelFarmInstallHistory(): unknown[]
  explain(input: ModelFarmExplainInput): Promise<ModelExplainResult>
  projectInstall(input: ModelFarmProjectInstallInput): Promise<InstallProjection>
  dryRunInstall(input: LlamafarmInstallInput): Promise<ModelFarmInstallDryRun>
  migrate(input: ModelFarmMigrationInput): Promise<ModelFarmMigrationResult>
  installRuntime(id: string): Promise<RuntimeInstallResult>
  close(): Promise<void>
}

interface ActiveDownload {
  controller: AbortController | null
  entry: FarmDownload
}

interface InstallInspection {
  repo: string
  runtimeId: string
  descriptor: RuntimeDescriptor | null
  model: CatalogModel | null
  projection: InstallProjection | null
  file: GgufFile | null
  directory: string | null
  destination: string | null
  neededBytes: number | null
  availableBytes: number | null
  shortfallBytes: number | null
  steps: string[]
  reason: LlamafarmInstallReason | null
  message: string
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function combineOutput(...parts: Array<string | null | undefined>): string {
  return parts.filter((part): part is string => Boolean(part)).join('\n').trim()
}

function modelNameFromPath(path: string): string {
  const filename = path.split(/[\\/]/).pop() ?? 'model'
  return filename.replace(/\.gguf$/i, '') || 'model'
}

function samePreferences(a: ModelFarmPreferences, b: ModelFarmPreferences): boolean {
  return a.scenario === b.scenario
    && a.taskFilter === b.taskFilter
    && a.minParams === b.minParams
    && a.maxParams === b.maxParams
    && a.showReds === b.showReds
}

/** Create one isolated service instance over caller-supplied ports. */
export function createModelFarmService(ports: ModelFarmPorts, options: ModelFarmServiceOptions = {}): ModelFarmService {
  const now = options.now ?? Date.now
  const selectedPolicy = options.policy ?? MCP_CATALOG_POLICY
  const policy: ModelFarmCatalogPolicy = {
    formats: [...selectedPolicy.formats],
    perTask: selectedPolicy.perTask,
    visibility: selectedPolicy.visibility
  }
  const admitted = new Set<Promise<unknown>>()
  const activeDownloads = new Map<string, ActiveDownload>()
  const downloads: FarmDownload[] = []
  let machineCache: MachineProfile | null = null
  let machineVersion = 0
  let catalogCache: CatalogLoadResult | null = null
  let closing = false
  let closePromise: Promise<void> | null = null

  function assertAccepting(): void {
    if (closing) throw new Error('toolbox-mcp is shutting down')
    if (ports.lifecycle.signal.aborted) throw ports.lifecycle.signal.reason ?? new Error('toolbox-mcp is shutting down')
    ports.lifecycle.assertAccepting()
  }

  function expectedShutdownCause(cause: unknown): boolean {
    if (ports.lifecycle.signal.aborted && cause === ports.lifecycle.signal.reason) return true
    return cause instanceof Error && (cause.name === 'AbortError' || /toolbox-mcp is shutting down/i.test(cause.message))
  }

  function admit<Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>): (...args: Args) => Promise<Result> {
    return async (...args: Args): Promise<Result> => {
      assertAccepting()
      const pending = operation(...args)
      admitted.add(pending)
      try {
        return await pending
      } catch (cause) {
        if ((closing || ports.lifecycle.isClosing()) && !expectedShutdownCause(cause)) {
          ports.lifecycle.rememberShutdownError(cause)
        }
        throw cause
      } finally {
        admitted.delete(pending)
      }
    }
  }

  function checkpoint(): void {
    assertAccepting()
  }

  function invalidateMachine(): void {
    machineVersion++
    machineCache = null
    ports.lifecycle.invalidate()
  }

  async function status(forceDetect = false): Promise<MachineProfile> {
    assertAccepting()
    if (machineCache && !forceDetect) return machineCache
    const version = machineVersion
    const detected = await ports.machine.detect()
    checkpoint()
    if (version !== machineVersion) return status(false)
    machineCache = detected
    return detected
  }

  function scopeTasks(): readonly import('@toolbox/widgets').ModelTask[] | undefined {
    return ports.tasks ? normalizeScopeTasks(ports.tasks) : undefined
  }

  function selectedRuntime(input?: ScoreRuntime | string | null): ScoreRuntime {
    if (typeof input === 'string') return runtimeForId(input.trim())
    if (input) return { ...input }
    if (ports.scoreRuntime) return { ...ports.scoreRuntime }
    return runtimeForId(ports.settings.activeRuntime()?.trim() || ports.runtime.defaultRuntimeId)
  }

  function reachableByDefault(): boolean {
    return policy.visibility === 'reachable'
  }

  function queryPolicy(input: ModelQueryInput, runtime: ScoreRuntime): ModelQueryInput {
    return {
      ...input,
      // Catalog callers cannot broaden the selected policy through query input.
      formats: policy.formats,
      defaultFormats: policy.formats,
      runtime,
      onlyReachable: input.onlyReachable ?? reachableByDefault()
    }
  }

  async function catalog(refresh = false): Promise<CatalogLoadResult> {
    assertAccepting()
    if (catalogCache && !refresh) return catalogCache
    const tasks = scopeTasks()
    const loaded = await ports.cache.load({
      tasks,
      formats: policy.formats,
      runtime: CATALOG_CACHE_RUNTIME,
      perTask: policy.perTask,
      refresh
    })
    checkpoint()
    const result: CatalogLoadResult = {
      ...loaded,
      // Cache adapters are not trusted to enforce the caller's format policy.
      models: filterCatalogModels(loaded.models, { formats: policy.formats })
    }
    catalogCache = result
    return result
  }

  async function inventoryFor(runtime: ScoreRuntime): Promise<{ names: string[]; runtime: string }> {
    const names = await ports.inventory.names(runtime.id)
    checkpoint()
    return { names, runtime: runtime.id }
  }

  async function scoredSnapshot(input: ModelQueryInput, selected?: ScoreRuntime): Promise<{
    machine: MachineProfile
    catalog: CatalogLoadResult
    result: ModelQueryResult
  }> {
    const runtime = selected ?? selectedRuntime(input.runtime)
    const [machine, loaded, inventory] = await Promise.all([status(), catalog(), inventoryFor(runtime)])
    checkpoint()
    return {
      machine,
      catalog: loaded,
      result: queryModels({ models: loaded.models, machine, query: queryPolicy(input, runtime), inventory, runtime })
    }
  }

  function normalizedRepo(repo: string): string {
    const normalized = normalizeRepoId(repo)
    if (!normalized || !normalized.includes('/')) throw new Error('A model repository in owner/repo form is required.')
    return normalized
  }

  async function findModel(repoInput: string): Promise<CatalogModel | null> {
    const repo = normalizedRepo(repoInput)
    if (catalogCache) {
      const cached = catalogCache.models.find((model) => model.id.toLowerCase() === repo.toLowerCase())
      if (cached) return cached
    }
    const model = await ports.catalog.fetchModelById(repo, { formats: INSTALL_FORMATS })
    checkpoint()
    return model
  }

  function requireGguf(model: CatalogModel): void {
    if (!INSTALL_FORMATS.includes('gguf') || !isGgufInstallable(model)) {
      throw new Error(`"${model.label}" is not published as GGUF, so it cannot be installed.`)
    }
  }

  function projectModel(model: CatalogModel, quant?: string | null): InstallProjection {
    requireGguf(model)
    return { ...planOllamaInstall(model, quant), runtimeRamBytes: model.runtimeRamBytes }
  }

  function runtimeDescriptor(idInput?: string): { id: string; descriptor: RuntimeDescriptor | null } {
    const id = idInput?.trim() || ports.settings.activeRuntime()?.trim() || ports.runtime.defaultRuntimeId
    return { id, descriptor: ports.runtime.descriptor(id) }
  }

  function runtimeBaseUrl(id: string): string | null {
    const detected = ports.runtime.status(id)?.baseUrl ?? null
    if (detected) return detected
    return id === 'ollama' ? 'http://127.0.0.1:11434' : null
  }

  function installFailure(
    repo: string,
    runtimeId: string,
    descriptor: RuntimeDescriptor | null,
    reason: LlamafarmInstallReason,
    message: string,
    extra: Partial<LlamafarmInstallResult> = {}
  ): LlamafarmInstallResult {
    return {
      ok: false,
      repo,
      reference: extra.reference ?? null,
      modelName: extra.modelName ?? null,
      reason,
      message,
      output: extra.output ?? '',
      steps: extra.steps ?? [],
      runtime: { id: runtimeId, label: descriptor?.label ?? runtimeId, baseUrl: runtimeBaseUrl(runtimeId) },
      file: extra.file ?? null,
      astrlink: null,
      ...extra
    }
  }

  async function inspectInstall(input: LlamafarmInstallInput): Promise<InstallInspection> {
    const repo = normalizedRepo(input.repo)
    const { id: runtimeId, descriptor } = runtimeDescriptor(input.runtime)
    const inspection: InstallInspection = {
      repo,
      runtimeId,
      descriptor,
      model: null,
      projection: null,
      file: null,
      directory: null,
      destination: null,
      neededBytes: null,
      availableBytes: null,
      shortfallBytes: null,
      steps: [],
      reason: null,
      message: 'Ready to install.'
    }
    if (!descriptor) {
      inspection.reason = 'runtime-missing'
      inspection.message = `Unknown model runtime "${runtimeId}".`
      return inspection
    }

    let model: CatalogModel | null
    try {
      model = await findModel(repo)
    } catch (cause) {
      if (closing || ports.lifecycle.isClosing()) throw cause
      inspection.reason = 'failed'
      inspection.message = `Could not read ${repo}: ${errorMessage(cause)}`
      return inspection
    }
    inspection.model = model
    if (!model || !isGgufInstallable(model)) {
      inspection.reason = 'not-found'
      inspection.message = `No GGUF weights found for ${repo}.`
      return inspection
    }

    if (runtimeId === 'ollama' || descriptor.accepts === 'pull') {
      if (runtimeId !== 'ollama') {
        inspection.reason = 'unsupported-runtime'
        inspection.message = `${descriptor.label} pull installation is not supported.`
        return inspection
      }
      try {
        inspection.projection = projectModel(model, input.quant)
      } catch (cause) {
        inspection.reason = 'failed'
        inspection.message = errorMessage(cause)
        return inspection
      }
      inspection.steps = [...inspection.projection.steps]
      if (typeof input.offload === 'number' && Number.isFinite(input.offload)) {
        const offload = Math.max(0, Math.floor(input.offload))
        inspection.steps = [
          inspection.steps[0] ?? `ollama pull ${inspection.projection.reference}`,
          `ollama create ${inspection.projection.modelName} <Modelfile> (offload ${offload} GPU layers)`,
          `ollama run ${inspection.projection.modelName}`
        ]
      }
      inspection.directory = ports.runtime.modelsDirectory(descriptor)
      if (!inspection.directory) {
        inspection.reason = 'runtime-missing'
        inspection.message = `${descriptor.label} does not expose a model directory.`
        return inspection
      }

      let quantBytes: number | null = null
      if (input.quant && input.quant.toLowerCase() !== (model.quantLabel ?? '').toLowerCase()) {
        try {
          const quants = await ports.catalog.listGgufQuants(repo, { formats: INSTALL_FORMATS })
          checkpoint()
          quantBytes = quants.find((entry) => entry.quant?.toLowerCase() === input.quant?.toLowerCase())?.sizeBytes ?? null
        } catch (cause) {
          if (closing || ports.lifecycle.isClosing()) throw cause
          // A quant lookup failure must not bypass the model's known disk demand.
        }
      }
      inspection.neededBytes = quantBytes ?? model.fileBytes
      let cli;
      try {
        cli = await ports.runtime.probeOllama()
        checkpoint()
      } catch (cause) {
        if (closing || ports.lifecycle.isClosing()) throw cause
        inspection.reason = 'failed'
        inspection.message = `Could not probe Ollama: ${errorMessage(cause)}`
        return inspection
      }
      if (!cli.installed) {
        inspection.reason = 'ollama-missing'
        inspection.message = cli.error || 'ollama command not found'
        return inspection
      }
    } else if (descriptor.accepts === 'folder' || descriptor.accepts === 'server') {
      inspection.directory = ports.runtime.modelsDirectory(descriptor)
      if (!inspection.directory) {
        inspection.reason = 'runtime-missing'
        inspection.message = `${descriptor.label} does not expose a model directory.`
        return inspection
      }
      try {
        inspection.file = await ports.runtime.resolveGguf(repo, input.quant?.trim() || null)
        checkpoint()
      } catch (cause) {
        if (closing || ports.lifecycle.isClosing()) throw cause
        inspection.reason = 'failed'
        inspection.message = `Could not resolve GGUF weights for ${repo}: ${errorMessage(cause)}`
        return inspection
      }
      if (!inspection.file) {
        inspection.reason = 'not-found'
        inspection.message = `No GGUF file found for ${repo}${input.quant ? ` at ${input.quant}` : ''}.`
        return inspection
      }
      inspection.destination = ports.runtime.ggufDirectory(inspection.file, inspection.directory)
      inspection.neededBytes = inspection.file.sizeBytes
      inspection.steps = [
        `Download ${inspection.file.filename} to ${inspection.destination}`,
        descriptor.accepts === 'server' ? `Start ${descriptor.label} with the downloaded model` : `Open ${inspection.destination} in ${descriptor.label}`
      ]
    } else {
      inspection.reason = 'unsupported-runtime'
      inspection.message = `${descriptor.label} does not support model installation.`
      return inspection
    }

    try {
      inspection.availableBytes = await ports.runtime.freeDisk(inspection.destination ?? inspection.directory)
      checkpoint()
      inspection.shortfallBytes = diskShortfall(inspection.availableBytes, inspection.neededBytes)
    } catch (cause) {
      if (closing || ports.lifecycle.isClosing()) throw cause
      inspection.availableBytes = null
      inspection.shortfallBytes = null
    }
    if (inspection.shortfallBytes !== null && inspection.shortfallBytes > 0) {
      inspection.reason = 'insufficient-disk'
      inspection.message = `Not enough disk space: ${diskShortfallLabel(inspection.shortfallBytes)}.`
    }
    return inspection
  }

  function startDownload(repo: string, runtime: string, totalBytes: number | null, controller: AbortController | null): FarmDownload {
    const entry: FarmDownload = {
      repo,
      runtime,
      status: 'downloading',
      percent: 0,
      receivedBytes: 0,
      totalBytes,
      file: null,
      error: null,
      startedAt: now()
    }
    downloads.unshift(entry)
    activeDownloads.set(repo.toLowerCase(), { controller, entry })
    return entry
  }

  function settleDownload(entry: FarmDownload, status: FarmDownload['status'], error: string | null = null): void {
    entry.status = status
    entry.error = error
    if (status === 'done') {
      entry.percent = 100
      entry.receivedBytes = entry.totalBytes ?? entry.receivedBytes
    }
    const key = entry.repo.toLowerCase()
    if (activeDownloads.get(key)?.entry === entry) activeDownloads.delete(key)
    const terminal = downloads.filter((download) => download.status !== 'downloading')
    if (terminal.length > DOWNLOAD_HISTORY_LIMIT) {
      const excess = new Set(terminal.slice(DOWNLOAD_HISTORY_LIMIT))
      for (let index = downloads.length - 1; index >= 0; index--) {
        if (excess.has(downloads[index] as FarmDownload)) downloads.splice(index, 1)
      }
    }
  }

  async function cleanupModelfile(file: { cleanup(): Promise<void> } | null): Promise<void> {
    if (!file) return
    try {
      await file.cleanup()
    } catch (cause) {
      if (closing || ports.lifecycle.isClosing()) ports.lifecycle.rememberShutdownError(cause)
    }
  }

  async function recordInstallHistory(result: LlamafarmInstallResult): Promise<void> {
    try {
      await ports.settings.recordInstall(result)
    } catch (cause) {
      if ((closing || ports.lifecycle.isClosing()) && !expectedShutdownCause(cause)) {
        ports.lifecycle.rememberShutdownError(cause)
      }
      // History is secondary to the completed transfer; never expose port errors
      // that could contain private paths or credentials in the public result.
      result.steps.push('Install history could not be saved.')
      result.message += ' Install history could not be saved.'
    }
  }

  async function installOllama(inspection: InstallInspection, input: LlamafarmInstallInput): Promise<LlamafarmInstallResult> {
    const projection = inspection.projection as InstallProjection
    const descriptor = inspection.descriptor as RuntimeDescriptor
    if (activeDownloads.has(inspection.repo.toLowerCase())) {
      return installFailure(inspection.repo, inspection.runtimeId, descriptor, 'failed', `A download for ${inspection.repo} is already in progress.`, { steps: inspection.steps })
    }
    const entry = startDownload(inspection.repo, inspection.runtimeId, inspection.neededBytes, null)
    let reference = projection.reference
    let output = ''
    const modelfiles: Array<{ path: string; cleanup(): Promise<void> }> = []
    const steps = [...inspection.steps]
    try {
      if (typeof input.offload === 'number' && Number.isFinite(input.offload)) {
        const offload = Math.max(0, Math.floor(input.offload))
        let modelfile = await ports.runtime.createModelfile(reference, offload)
        modelfiles.push(modelfile)
        checkpoint()
        let created = await ports.runtime.run(['create', projection.modelName, '--file', modelfile.path], ports.lifecycle.signal)
        output = combineOutput(output, created.output)
        if (!created.ok && isQuantTagRejection(combineOutput(created.output, created.error))) {
          checkpoint()
          const fallback = latestReference(reference)
          if (fallback !== reference) {
            steps.push(`Fallback: ollama create ${projection.modelName} from ${fallback}`)
            reference = fallback
            modelfile = await ports.runtime.createModelfile(reference, offload)
            modelfiles.push(modelfile)
            checkpoint()
            created = await ports.runtime.run(['create', projection.modelName, '--file', modelfile.path], ports.lifecycle.signal)
            output = combineOutput(output, created.output)
          }
        }
        if (!created.ok) throw new Error(created.error || created.output || `Could not import ${reference} into Ollama.`)
        reference = projection.modelName
      } else {
        // The runtime adapter owns quant-tag fallback and reports the effective reference.
        const pulled = await ports.runtime.pull(reference)
        output = combineOutput(output, pulled.output)
        if (!pulled.ok) throw new Error(pulled.error || pulled.output || `Could not pull ${reference} from Ollama.`)
        reference = pulled.reference ?? reference
      }
      settleDownload(entry, 'done')
    } catch (cause) {
      if (closing || ports.lifecycle.isClosing() || ports.lifecycle.signal.aborted) {
        if (ports.lifecycle.signal.aborted && expectedShutdownCause(cause)) {
          settleDownload(entry, 'cancelled')
          return installFailure(inspection.repo, inspection.runtimeId, descriptor, 'cancelled', 'Installation cancelled during shutdown.', { reference, modelName: projection.modelName, output, steps })
        }
        throw cause
      }
      settleDownload(entry, 'error', errorMessage(cause))
      return installFailure(inspection.repo, inspection.runtimeId, descriptor, 'failed', errorMessage(cause), { reference, modelName: projection.modelName, output, steps })
    } finally {
      for (const modelfile of modelfiles) await cleanupModelfile(modelfile)
    }

    invalidateMachine()
    const baseUrl = runtimeBaseUrl(inspection.runtimeId)
    const provider = ports.runtime.providerBaseUrl({ api: descriptor.api, baseUrl })
    const result: LlamafarmInstallResult = {
      ok: true,
      repo: inspection.repo,
      reference,
      modelName: projection.modelName,
      reason: 'installed',
      message: projection.quantFallback ? `Installed ${projection.modelName} in Ollama using its default quantization.` : `Installed ${projection.modelName} in Ollama.`,
      output,
      steps,
      runtime: { id: descriptor.id, label: descriptor.label, baseUrl },
      file: null,
      astrlink: provider ? { baseUrl: provider, model: reference, capability: 'openai.chat' } : null
    }
    await recordInstallHistory(result)
    return result
  }

  async function installFile(inspection: InstallInspection): Promise<LlamafarmInstallResult> {
    const descriptor = inspection.descriptor as RuntimeDescriptor
    const file = inspection.file as GgufFile
    const directory = inspection.directory as string
    const destination = inspection.destination as string
    if (activeDownloads.has(inspection.repo.toLowerCase())) {
      return installFailure(inspection.repo, inspection.runtimeId, descriptor, 'failed', `A download for ${inspection.repo} is already in progress.`, { steps: inspection.steps })
    }
    const controller = new AbortController()
    const entry = startDownload(inspection.repo, inspection.runtimeId, file.sizeBytes, controller)
    const signal = AbortSignal.any([controller.signal, ports.lifecycle.signal])
    const steps = [...inspection.steps]
    let output = ''
    let downloaded: { path: string; bytes: number }
    try {
      downloaded = await ports.runtime.downloadGguf(file, directory, {
        signal,
        onProgress(progress) {
          entry.receivedBytes = progress.receivedBytes
          entry.totalBytes = progress.totalBytes
          entry.percent = progress.totalBytes ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100)) : 0
        }
      })
    } catch (cause) {
      if (controller.signal.aborted || ports.lifecycle.signal.aborted || closing || ports.lifecycle.isClosing()) {
        if (controller.signal.aborted || expectedShutdownCause(cause)) {
          settleDownload(entry, 'cancelled')
          return installFailure(inspection.repo, inspection.runtimeId, descriptor, 'cancelled', 'Download cancelled.', { steps })
        }
        throw cause
      }
      settleDownload(entry, 'error', errorMessage(cause))
      return installFailure(inspection.repo, inspection.runtimeId, descriptor, 'failed', errorMessage(cause), { steps })
    } finally {
      if (activeDownloads.get(inspection.repo.toLowerCase())?.entry === entry) activeDownloads.delete(inspection.repo.toLowerCase())
    }

    // Transfer evidence is final before serving startup or history persistence.
    entry.file = downloaded.path
    settleDownload(entry, 'done')
    invalidateMachine()
    const modelName = modelNameFromPath(downloaded.path)
    let baseUrl: string | null = null
    let servingError: string | null = null
    if (descriptor.accepts === 'server') {
      try {
        const started = await ports.runtime.startServer(descriptor, downloaded.path, {
          signal: ports.lifecycle.signal,
          ...(descriptor.id === 'vllm' ? { tokenizer: inspection.model?.id ?? inspection.repo } : {})
        })
        steps.push(...started.steps)
        output = combineOutput(output, started.log)
        baseUrl = started.ok ? started.baseUrl : null
        if (!started.ok) servingError = started.message
      } catch (cause) {
        if (closing || ports.lifecycle.isClosing() || ports.lifecycle.signal.aborted) {
          servingError = expectedShutdownCause(cause)
            ? 'Serving startup cancelled while toolbox-mcp is shutting down.'
            : `Serving startup failed: ${errorMessage(cause)}`
          if (!expectedShutdownCause(cause)) ports.lifecycle.rememberShutdownError(cause)
        } else {
          servingError = errorMessage(cause)
        }
        steps.push(`Server startup failed: ${servingError}`)
      }
    } else {
      baseUrl = ports.runtime.status(descriptor.id)?.baseUrl ?? null
    }
    const provider = ports.runtime.providerBaseUrl({ api: descriptor.api, baseUrl })
    const result: LlamafarmInstallResult = {
      ok: true,
      repo: inspection.repo,
      reference: downloaded.path,
      modelName,
      reason: 'installed',
      message: servingError
        ? `${modelName} is installed at ${downloaded.path}, but ${descriptor.label} could not start serving it: ${servingError}`
        : `Installed ${modelName} in ${descriptor.label}${descriptor.accepts === 'folder' ? '; open the model folder to load it' : ''}.`,
      output,
      steps,
      runtime: { id: descriptor.id, label: descriptor.label, baseUrl },
      file: { path: downloaded.path, bytes: downloaded.bytes },
      astrlink: provider ? { baseUrl: provider, model: modelName, capability: 'openai.chat' } : null
    }
    await recordInstallHistory(result)
    return result
  }

  async function install(input: LlamafarmInstallInput): Promise<LlamafarmInstallResult> {
    const inspection = await inspectInstall(input)
    checkpoint()
    if (inspection.reason) {
      return installFailure(inspection.repo, inspection.runtimeId, inspection.descriptor, inspection.reason, inspection.message, {
        reference: inspection.projection?.reference ?? null,
        modelName: inspection.projection?.modelName ?? null,
        steps: inspection.steps
      })
    }
    return inspection.runtimeId === 'ollama' ? installOllama(inspection, input) : installFile(inspection)
  }

  async function remove(input: LlamafarmRemoveInput): Promise<LlamafarmRemoveResult> {
    const { id, descriptor } = runtimeDescriptor(input.runtime)
    if (!descriptor || id !== 'ollama' || descriptor.accepts !== 'pull') {
      return { ok: false, removed: null, reason: 'unsupported-runtime', message: `Removal is only supported for Ollama, not ${descriptor?.label ?? id}.`, output: '' }
    }
    let names: string[];
    try {
      names = await ports.inventory.names(id)
      checkpoint()
    } catch (cause) {
      if (closing || ports.lifecycle.isClosing()) throw cause
      return { ok: false, removed: null, reason: 'failed', message: errorMessage(cause), output: '' }
    }
    let target: string | null = null
    if (input.model?.trim()) {
      const requested = input.model.trim().toLowerCase()
      target = names.find((name) => name.toLowerCase() === requested || name.toLowerCase().split(':')[0] === requested) ?? null
    } else if (input.repo?.trim()) {
      try {
        const repo = normalizedRepo(input.repo)
        const repoName = repo.split('/')[1] ?? repo
        target = matchInstalledModel({ id: repo, label: repoName.replace(/-GGUF$/i, '') } as CatalogModel, names)
      } catch (cause) {
        return { ok: false, removed: null, reason: 'failed', message: errorMessage(cause), output: '' }
      }
    }
    if (!target) return { ok: false, removed: null, reason: 'not-found', message: 'No matching installed model was found.', output: '' }
    try {
      const removed = await ports.runtime.run(['rm', target], ports.lifecycle.signal)
      checkpoint()
      if (!removed.ok) return { ok: false, removed: null, reason: 'failed', message: removed.error || removed.output || `Could not remove ${target}.`, output: removed.output }
      invalidateMachine()
      return { ok: true, removed: target, reason: 'removed', message: `Removed ${target} from Ollama.`, output: removed.output }
    } catch (cause) {
      if (closing || ports.lifecycle.isClosing()) throw cause
      return { ok: false, removed: null, reason: 'failed', message: errorMessage(cause), output: '' }
    }
  }

  async function explain(input: ModelFarmExplainInput): Promise<ModelExplainResult> {
    const repo = normalizedRepo(input.repo)
    const cached = catalogCache?.models.find((model) => model.id.toLowerCase() === repo.toLowerCase()) ?? null
    const model = cached ?? await ports.catalog.fetchModelById(repo, { formats: [...ALL_MODEL_FORMATS] })
    checkpoint()
    if (!model) throw new Error(`No model weights found for ${repo}.`)
    const runtime = selectedRuntime(input.runtime)
    const [machine, inventory] = await Promise.all([status(), inventoryFor(runtime)])
    // Explain may describe a non-installable format, but its install plan remains GGUF-only.
    const baseQuery: ModelQueryInput = { formats: ALL_MODEL_FORMATS, onlyReachable: false, showReds: true, runtime }
    const nowResult = queryModels({ models: [model], machine, query: { ...baseQuery, scenario: 'now' }, inventory, runtime })
    const totalResult = queryModels({ models: [model], machine, query: { ...baseQuery, scenario: 'total' }, inventory, runtime })
    const now = nowResult.models[0]
    const total = totalResult.models[0]
    if (!now || !total) throw new Error(`Could not score ${repo}.`)
    let plan: InstallProjection | null = null
    let planError: string | null = null
    try {
      plan = projectModel(model, input.quant)
    } catch (cause) {
      planError = errorMessage(cause)
    }
    return { model, machine, now, total, grade: now.grade, plan, planError }
  }

  async function migrate(input: ModelFarmMigrationInput): Promise<ModelFarmMigrationResult> {
    assertAccepting()
    if (input.location !== 'installed' && input.location !== 'portable') throw new Error(`Unknown installation location "${String(input.location)}".`)
    const legacy = await ports.migration.readJson(input.legacyPreferencesPath)
    checkpoint()
    const before = ports.settings.preferences()
    const preferences = legacy == null ? before : await ports.settings.migratePreferences(legacy)
    checkpoint()
    const scope: CatalogScope = {
      tasks: scopeTasks(),
      formats: policy.formats,
      runtime: CATALOG_CACHE_RUNTIME,
      perTask: policy.perTask
    }
    const cacheMigrated = await ports.cache.migrate([input.legacyCatalogPath], scope)
    checkpoint()
    return {
      preferences: { ...preferences },
      cachePath: ports.cache.path,
      legacyPreferencesPath: input.legacyPreferencesPath,
      legacyCatalogPath: input.legacyCatalogPath,
      migrated: cacheMigrated || !samePreferences(before, preferences)
    }
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise
    closing = true
    for (const { controller, entry } of activeDownloads.values()) {
      controller?.abort(new Error('toolbox-mcp is shutting down'))
      settleDownload(entry, 'cancelled')
    }
    activeDownloads.clear()
    try {
      ports.lifecycle.abortDownloads()
    } catch (cause) {
      ports.lifecycle.rememberShutdownError(cause)
    }
    closePromise = Promise.allSettled([...admitted]).then(() => undefined)
    return closePromise
  }

  return {
    llamafarmStatus: admit((forceDetect = false) => status(forceDetect)),
    llamafarmStatusReport: admit(async (forceDetect = false) => {
      const machine = await status(forceDetect)
      return { machine, machineGrade: gradeMachine(machine, 'now') }
    }),
    llamafarmCatalog: admit((refresh = false) => catalog(refresh)),
    llamafarmRefresh: admit(async () => {
      const [machine, loaded] = await Promise.all([status(true), catalog(true)])
      return { machine, catalog: loaded.models.length }
    }),
    llamafarmScore: admit(async (input: LlamafarmScoreInput) => {
      const snapshot = await scoredSnapshot({
        ...input,
        search: input.search,
        tasks: input.tasks,
        minParams: input.minParams,
        maxParams: input.maxParams,
        top: input.top
      })
      return {
        machine: snapshot.machine,
        machineGrade: gradeMachine(snapshot.machine, input.scenario),
        scenario: input.scenario,
        fetchedAt: snapshot.catalog.fetchedAt,
        groups: snapshot.result.groups,
        total: snapshot.result.total,
        error: snapshot.catalog.error
      }
    }),
    llamafarmSearch: admit(async (input: LlamafarmSearchInput) => {
      const query = input.query.trim()
      const scenario = input.scenario ?? 'now'
      const runtime = selectedRuntime()
      const machine = await status()
      const base = { query, scenario, machine, machineGrade: gradeMachine(machine, scenario), groups: [], total: 0, error: null as string | null }
      if (!query) return base
      let models: CatalogModel[]
      try {
        models = await ports.catalog.searchCatalog(query, { formats: [...policy.formats] })
        checkpoint()
      } catch (cause) {
        if (closing || ports.lifecycle.isClosing()) throw cause
        return { ...base, error: errorMessage(cause) }
      }
      const inventory = await inventoryFor(runtime)
      checkpoint()
      const result = queryModels({
        models,
        machine,
        query: queryPolicy({ tasks: input.tasks, scenario, top: input.top, runtime }, runtime),
        inventory,
        runtime
      })
      return { query, scenario, machine, machineGrade: gradeMachine(machine, scenario), groups: result.groups, total: result.total, error: null }
    }),
    llamafarmQuants: admit(async (repoInput: string) => {
      const repo = normalizeRepoId(repoInput)
      if (!repo) return { repo, quants: [], error: 'A model repository is required.' }
      try {
        const quants = await ports.catalog.listGgufQuants(repo, { formats: INSTALL_FORMATS })
        checkpoint()
        return { repo, quants, error: null }
      } catch (cause) {
        if (closing || ports.lifecycle.isClosing()) throw cause
        return { repo, quants: [], error: errorMessage(cause) }
      }
    }),
    llamafarmRunNow: admit(async () => {
      const snapshot = await scoredSnapshot({ scenario: 'now', runtime: selectedRuntime() })
      return {
        scenario: 'now' as const,
        machine: snapshot.machine,
        picks: snapshot.result.groups.flatMap((group) => {
          const green = group.models.filter((model) => model.verdict === 'green')
          const picked = green.find((model) => model.installed) ?? green[0]
          return picked ? [{ task: group.task, label: group.label, model: picked }] : []
        })
      }
    }),
    llamafarmRemove: admit(remove),
    llamafarmGrade: admit(async (input: LlamafarmGradeInput) => {
      const scenario = input.scenario ?? 'now'
      const machine = await status()
      const machineGrade = gradeMachine(machine, scenario)
      if (!input.repo?.trim()) return { machine, machineGrade, scenario, model: null, grade: null, error: null }
      let model: CatalogModel | null
      try {
        model = await ports.catalog.fetchModelById(normalizedRepo(input.repo), { formats: [...ALL_MODEL_FORMATS] })
        checkpoint()
      } catch (cause) {
        if (closing || ports.lifecycle.isClosing()) throw cause
        return { machine, machineGrade, scenario, model: null, grade: null, error: errorMessage(cause) }
      }
      if (!model) return { machine, machineGrade, scenario, model: null, grade: null, error: `No GGUF or safetensors weights found for ${normalizedRepo(input.repo)}.` }
      const grade: SetupGrade = gradeSetup(machine, model, scenario)
      return { machine, machineGrade, scenario, model, grade, error: null }
    }),
    llamafarmProgress: admit(async () => ({ downloads: downloads.map((entry) => ({ ...entry })) })),
    llamafarmCancel: admit(async (input: LlamafarmCancelInput) => {
      const repo = normalizeRepoId(input.repo).toLowerCase()
      const active = activeDownloads.get(repo)
      if (!active || active.entry.status !== 'downloading') return { ok: false, repo: input.repo, message: 'No active download was found for that repository.' }
      if (!active.controller) return { ok: false, repo: input.repo, message: 'This runtime does not expose a cancellable download.' }
      active.controller.abort(new Error('Download cancelled'))
      settleDownload(active.entry, 'cancelled')
      return { ok: true, repo: input.repo, message: `Cancelled the download for ${input.repo}.` }
    }),
    llamafarmInstall: admit(install),
    modelFarmPreferences: () => {
      assertAccepting()
      return { ...ports.settings.preferences() }
    },
    modelFarmSetPreferences: admit(async (input: unknown) => {
      const saved = await ports.settings.savePreferences(input)
      checkpoint()
      return { ...saved }
    }),
    modelFarmNotes: () => {
      assertAccepting()
      return { ...ports.settings.notes() }
    },
    modelFarmSetNote: admit(async (input: unknown) => {
      const saved = await ports.settings.saveNote(input)
      checkpoint()
      return { ...saved }
    }),
    modelFarmInstallHistory: () => {
      assertAccepting()
      return structuredClone(ports.settings.installHistory())
    },
    explain: admit(explain),
    projectInstall: admit(async (input: ModelFarmProjectInstallInput) => {
      const model = await findModel(input.repo)
      if (!model) throw new Error(`No GGUF weights found for ${normalizedRepo(input.repo)}.`)
      return projectModel(model, input.quant)
    }),
    dryRunInstall: admit(async (input: LlamafarmInstallInput): Promise<ModelFarmInstallDryRun> => {
      const inspection = await inspectInstall(input)
      return {
        repo: inspection.repo,
        runtime: { id: inspection.runtimeId, label: inspection.descriptor?.label ?? inspection.runtimeId, baseUrl: runtimeBaseUrl(inspection.runtimeId) },
        model: inspection.model,
        projection: inspection.projection,
        file: inspection.file,
        directory: inspection.directory,
        destination: inspection.destination,
        neededBytes: inspection.neededBytes,
        availableBytes: inspection.availableBytes,
        shortfallBytes: inspection.shortfallBytes,
        steps: [...inspection.steps],
        ready: inspection.reason === null,
        reason: inspection.reason,
        message: inspection.message
      }
    }),
    migrate: admit(migrate),
    installRuntime: admit(async (id: string): Promise<RuntimeInstallResult> => {
      const runtime = id.trim() || ports.runtime.defaultRuntimeId
      const descriptor = ports.runtime.descriptor(runtime)
      if (!descriptor) throw new Error(`Unknown runtime "${runtime}".`)
      if (!ports.installRuntime) throw new Error(`Installing ${descriptor.label} is not available.`)
      if (!descriptor.installable) return { ok: false, id, action: 'unsupported', version: null, message: `Toolbox cannot install ${descriptor.label}.`, steps: [], log: '' }
      const result = await ports.installRuntime({ signal: ports.lifecycle.signal } satisfies RuntimeInstallOptions)
      checkpoint()
      if (result.ok) invalidateMachine()
      return result
    }),
    close
  }
}
