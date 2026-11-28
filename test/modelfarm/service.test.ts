import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CatalogModel, MachineProfile, ModelFormat, ModelTask } from '@toolbox/widgets'
import type {
  CatalogLoadRequest,
  CatalogLoadResult,
  CatalogScope,
  FarmDownload,
  LlamafarmInstallResult
} from '../../dist/modelfarm/contracts.js'
import { createModelFarmService } from '../../dist/modelfarm/service.js'
import type { ModelFarmPorts } from '../../dist/modelfarm/ports.js'
import { LLAMAFARM_CATALOG_POLICY, mergeModelFarmPreferences, sanitizeModelFarmPreferences } from '../../dist/modelfarm/policy.js'
import type { GgufFile, RuntimeDescriptor } from '../../src/runtimes.js'

const GiB = 2 ** 30

function model(id: string, overrides: Partial<CatalogModel> = {}): CatalogModel {
  return {
    id,
    task: 'text-generation',
    label: id.split('/')[1] ?? id,
    author: id.split('/')[0] ?? 'owner',
    formats: ['gguf'],
    paramsBillions: 7,
    quantLabel: 'Q4_K_M',
    fileBytes: 4 * GiB,
    runtimeRamBytes: 5 * GiB,
    downloads: 100,
    likes: 1,
    license: 'mit',
    tags: ['gguf'],
    hfUrl: `https://huggingface.co/${id}`,
    ...overrides
  }
}

function machine(overrides: Partial<MachineProfile> = {}): MachineProfile {
  return {
    totalRamBytes: 32 * GiB,
    availableRamBytes: 16 * GiB,
    cores: 16,
    gpus: [],
    freeDiskBytes: 100 * GiB,
    ollama: { installed: true, url: 'http://127.0.0.1:11434', models: [], error: null },
    detectedAt: 1,
    ...overrides
  }
}

function descriptor(id = 'ollama'): RuntimeDescriptor {
  return {
    id,
    label: id === 'ollama' ? 'Ollama' : 'LM Studio',
    vendor: id === 'ollama' ? 'Ollama' : 'LM Studio',
    homepage: 'https://example.test',
    api: id === 'ollama' ? 'ollama' : 'openai',
    port: id === 'ollama' ? 11434 : 1234,
    cli: id === 'ollama' ? 'ollama' : 'lms',
    installable: true,
    modelsDir: '/models',
    accepts: id === 'ollama' ? 'pull' : 'server',
    note: 'fake runtime'
  }
}

interface FakeOptions {
  models?: CatalogModel[]
  descriptors?: RuntimeDescriptor[]
  rawPreferences?: unknown
  notes?: Record<string, string>
  activeRuntime?: string | null
  scoreRuntime?: ModelFarmPorts['scoreRuntime']
  tasks?: readonly ModelTask[]
  ollamaInstalled?: boolean
  historyError?: Error
}

function fakePorts(options: FakeOptions = {}) {
  const models = options.models ?? [model('Owner/Alpha')]
  const descriptors = options.descriptors ?? [descriptor(), descriptor('lmstudio')]
  const detected = machine({
    ollama: { installed: options.ollamaInstalled ?? true, url: 'http://127.0.0.1:11434', models: [], error: null }
  })
  const lifecycle = {
    accepting: true,
    closing: false,
    controller: new AbortController(),
    invalidations: 0,
    aborts: 0,
    shutdownErrors: [] as unknown[]
  }
  const calls = {
    detect: 0,
    fetchCatalog: 0,
    searchCatalog: [] as string[],
    searchFormats: [] as Array<readonly ModelFormat[] | undefined>,
    fetchModelById: [] as string[],
    fetchModelFormats: [] as Array<readonly ModelFormat[] | undefined>,
    listGgufQuants: 0,
    cacheLoad: [] as CatalogLoadRequest[],
    cacheMigrate: [] as CatalogScope[],
    cacheMigrated: true,
    inventory: [] as string[],
    inventoryRuntimes: [] as string[],
    resolveGguf: 0,
    downloadGguf: 0,
    probeOllama: 0,
    pull: [] as string[],
    run: [] as string[][],
    startServer: 0,
    freeDisk: 0,
    modelfile: 0,
    modelfileCleanup: 0,
    preferenceWrites: 0,
    noteWrites: 0,
    recordedInstalls: [] as unknown[],
    migrationReads: [] as string[],
    installRuntime: 0
  }
  const downloads: FarmDownload[] = []
  let rawPreferences = options.rawPreferences ?? {
    scenario: 'now',
    taskFilter: '',
    minParams: null,
    maxParams: null,
    showReds: false
  }
  let preferences = sanitizeModelFarmPreferences(rawPreferences)
  const notes = { ...(options.notes ?? {}) }
  const legacyJson = new Map<string, unknown>()
  let onDownload: ((file: GgufFile, directory: string, signal?: AbortSignal) => Promise<{ path: string; bytes: number }>) | null = null
  let onPull: ((reference: string) => Promise<{ ok: boolean; code: number | null; output: string; error: string | null; reference?: string }>) | null = null
  let onRun: ((args: string[]) => Promise<{ ok: boolean; code: number | null; output: string; error: string | null }>) | null = null
  let onStartServer: (() => Promise<{ ok: boolean; baseUrl: string | null; message: string; steps: string[]; log: string }>) | null = null

  const ports: ModelFarmPorts = {
    machine: {
      async detect() {
        calls.detect++
        return structuredClone(detected)
      }
    },
    catalog: {
      async fetchCatalog() {
        calls.fetchCatalog++
        return structuredClone(models)
      },
      async searchCatalog(query, request) {
        calls.searchCatalog.push(query)
        calls.searchFormats.push(request?.formats)
        return structuredClone(models)
      },
      async fetchModelById(repo, request) {
        calls.fetchModelById.push(repo)
        calls.fetchModelFormats.push(request?.formats)
        assert.ok(request?.formats?.length)
        return structuredClone(models.find((entry) => entry.id.toLowerCase() === repo.toLowerCase()) ?? null)
      },
      async listGgufQuants() {
        calls.listGgufQuants++
        return [{ quant: 'Q4_K_M', filename: 'alpha-q4.gguf', sizeBytes: 4 * GiB }]
      }
    },
    cache: {
      path: '/data/catalog-v2.json',
      async load(request): Promise<CatalogLoadResult> {
        calls.cacheLoad.push(structuredClone(request))
        return {
          models: structuredClone(models),
          fetchedAt: 10,
          fromCache: true,
          coverage: '*',
          error: null
        }
      },
      async migrate(_legacyFiles, scope) {
        calls.cacheMigrate.push(structuredClone(scope))
        return calls.cacheMigrated
      }
    },
    inventory: {
      async names(runtime) {
        calls.inventoryRuntimes.push(runtime)
        return [...calls.inventory]
      }
    },
    runtime: {
      defaultRuntimeId: 'ollama',
      descriptor: (id) => descriptors.find((entry) => entry.id === id) ?? null,
      modelsDirectory: (entry) => `/models/${entry.id}`,
      async listModels(entry) { return { models: [], baseUrl: `http://${entry.id}.test`, error: null } },
      async resolveGguf(repo, quant) {
        calls.resolveGguf++
        const source = models.find((entry) => entry.id.toLowerCase() === repo.toLowerCase())
        return source?.formats.includes('gguf')
          ? { repoId: source.id, filename: `${quant ?? source.quantLabel ?? 'model'}.gguf`, url: `https://example.test/${source.id}`, sizeBytes: source.fileBytes ?? 1 }
          : null
      },
      async downloadGguf(file, directory, request) {
        calls.downloadGguf++
        request?.onProgress?.({ receivedBytes: file.sizeBytes / 2, totalBytes: file.sizeBytes })
        if (onDownload) return onDownload(file, directory, request?.signal)
        return { path: `${directory}/${file.filename}`, bytes: file.sizeBytes }
      },
      ggufDirectory: (file, directory) => `${directory}/${file.repoId ?? 'repo'}`,
      async freeDisk() { calls.freeDisk++; return 100 * GiB },
      async probeOllama() { calls.probeOllama++; return { installed: true, version: '1.0.0', error: null } },
      async pull(reference) {
        calls.pull.push(reference)
        return onPull ? onPull(reference) : { ok: true, code: 0, output: 'success', error: null }
      },
      async run(args) {
        calls.run.push(args)
        return onRun ? onRun(args) : { ok: true, code: 0, output: 'removed', error: null }
      },
      async startServer() {
        calls.startServer++
        return onStartServer
          ? onStartServer()
          : { ok: true, baseUrl: `http://127.0.0.1:${descriptors.find((entry) => entry.accepts === 'server')?.port ?? 1234}`, message: 'ready', steps: ['server ready'], log: '' }
      },
      providerBaseUrl: (entry) => entry.baseUrl ? `${entry.baseUrl.replace(/\/$/, '')}/v1` : null,
      status: (id) => id === 'ollama'
        ? { ...descriptor('ollama'), installed: true, running: true, identified: true, baseUrl: 'http://127.0.0.1:11434', version: '1.0.0', path: '/bin/ollama', models: [] }
        : null,
      async createModelfile() {
        calls.modelfile++
        return { path: '/tmp/Modelfile', async cleanup() { calls.modelfileCleanup++ } }
      }
    },
    settings: {
      preferences: () => ({ ...preferences }),
      rawPreferences: () => structuredClone(rawPreferences),
      async savePreferences(input) {
        calls.preferenceWrites++
        preferences = sanitizeModelFarmPreferences(input)
        rawPreferences = structuredClone(preferences)
        return { ...preferences }
      },
      activeRuntime: () => options.activeRuntime ?? null,
      notes: () => ({ ...notes }),
      async saveNote(input) {
        calls.noteWrites++
        const doc = input as { repo?: unknown; note?: unknown }
        if (typeof doc.repo === 'string' && typeof doc.note === 'string') {
          if (doc.note.trim()) notes[doc.repo] = doc.note.trim()
          else delete notes[doc.repo]
        }
        return { ...notes }
      },
      installHistory: () => structuredClone(calls.recordedInstalls),
      async recordInstall(result) {
        if (options.historyError) throw options.historyError
        calls.recordedInstalls.push(structuredClone(result))
        return structuredClone(result)
      },
      async migratePreferences(legacy) {
        calls.preferenceWrites++
        preferences = mergeModelFarmPreferences(rawPreferences, legacy)
        rawPreferences = structuredClone(preferences)
        return { ...preferences }
      }
    },
    migration: {
      async readJson(path) {
        calls.migrationReads.push(path)
        return structuredClone(legacyJson.get(path) ?? null)
      }
    },
    lifecycle: {
      assertAccepting() {
        if (!lifecycle.accepting || lifecycle.closing || lifecycle.controller.signal.aborted) {
          throw new Error('toolbox-mcp is shutting down')
        }
      },
      isClosing: () => lifecycle.closing,
      signal: lifecycle.controller.signal,
      invalidate() { lifecycle.invalidations++ },
      abortDownloads() {
        lifecycle.aborts++
        for (const download of downloads) {
          if (download.status === 'downloading') download.status = 'cancelled'
        }
        lifecycle.controller.abort(new Error('toolbox-mcp is shutting down'))
      },
      rememberShutdownError(cause) { lifecycle.shutdownErrors.push(cause) }
    },
    ...(options.scoreRuntime ? { scoreRuntime: options.scoreRuntime } : {}),
    ...(options.tasks ? { tasks: [...options.tasks] } : {}),
    installRuntime: async () => {
      calls.installRuntime++
      return { ok: true, id: 'ollama', action: 'installed', version: '1.0.0', message: 'installed', steps: [], log: '' }
    }
  }

  return {
    ports,
    calls,
    downloads,
    lifecycle,
    legacyJson,
    setOnDownload(value: typeof onDownload) { onDownload = value },
    setOnPull(value: typeof onPull) { onPull = value },
    setOnRun(value: typeof onRun) { onRun = value },
    setOnStartServer(value: typeof onStartServer) { onStartServer = value },
    setCacheMigrated(value: boolean) { calls.cacheMigrated = value },
    setCachePath(value: string) { Object.defineProperty(ports.cache, 'path', { value, configurable: true }) }
  }
}

describe('Model Farm service', () => {
  it('caches machine detection and reports machine grades', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    const first = await service.llamafarmStatus()
    const second = await service.llamafarmStatus()
    assert.equal(first, second)
    assert.equal(fake.calls.detect, 1)
    await service.llamafarmStatus(true)
    assert.equal(fake.calls.detect, 2)
    const report = await service.llamafarmStatusReport()
    assert.deepEqual(report.machine, first)
    assert.equal(report.machineGrade.scenario, 'now')
  })

  it('uses the MCP catalog policy and canonical query pipeline for score', async () => {
    const huge = model('Owner/Huge', { runtimeRamBytes: 40 * GiB, fileBytes: 32 * GiB })
    const safe = model('Owner/Safe', { formats: ['safetensors'] })
    const fake = fakePorts({ models: [huge, safe, model('Owner/Alpha')], scoreRuntime: { id: 'lmstudio', api: 'openai' }, ollamaInstalled: false })
    fake.calls.inventory.push('alpha:latest')
    const service = createModelFarmService(fake.ports)

    const reachable = await service.llamafarmScore({ scenario: 'now' })
    assert.deepEqual(fake.calls.cacheLoad[0]?.formats, ['gguf'])
    assert.equal(fake.calls.cacheLoad[0]?.refresh, false)
    assert.deepEqual(reachable.groups[0]?.models.map((entry) => entry.id), ['Owner/Alpha', 'Owner/Huge'])
    assert.equal(reachable.groups[0]?.models[0]?.installed, 'alpha:latest')
    assert.equal(reachable.groups[0]?.models[0]?.installedRuntime, 'lmstudio')

    const filtered = await service.llamafarmScore({ scenario: 'now', onlyReachable: true })
    assert.deepEqual(filtered.groups[0]?.models.map((entry) => entry.id), ['Owner/Alpha'])
    const hiddenReds = await service.llamafarmScore({ scenario: 'now', showReds: false })
    assert.deepEqual(hiddenReds.groups[0]?.models.map((entry) => entry.id), ['Owner/Alpha'])

    const all = await service.llamafarmScore({ scenario: 'now', formats: ['safetensors'], onlyReachable: false, top: 1 })
    assert.equal(all.total, 2)
    assert.equal(all.groups[0]?.models.length, 1)
    assert.deepEqual(all.groups[0]?.models.map((entry) => entry.id), ['Owner/Alpha'])
  })

  it('keeps all MCP models visible unless reachability filtering is explicit', async () => {
    const fake = fakePorts({ models: [model('Owner/Red', { runtimeRamBytes: 40 * GiB, fileBytes: 32 * GiB })], ollamaInstalled: false })
    const service = createModelFarmService(fake.ports)
    const omitted = await service.llamafarmScore({ scenario: 'now' })
    assert.equal(omitted.total, 1)
    assert.equal(omitted.groups[0]?.models[0]?.verdict, 'red')
    assert.deepEqual(omitted.groups[0]?.models[0]?.hints, [])
    assert.equal((await service.llamafarmScore({ scenario: 'now', onlyReachable: true })).total, 0)
    assert.equal((await service.llamafarmScore({ scenario: 'now', showReds: false })).total, 0)
  })

  it('grades safetensors while retaining the unknown-weight message and GGUF install guard', async () => {
    const fake = fakePorts({ models: [model('Owner/Safe', { formats: ['safetensors'] })] })
    const service = createModelFarmService(fake.ports)
    const grade = await service.llamafarmGrade({ repo: 'Owner/Safe' })
    assert.equal(grade.error, null)
    assert.equal(grade.model?.id, 'Owner/Safe')
    assert.ok(grade.grade)
    assert.deepEqual(fake.calls.fetchModelFormats[0], ['gguf', 'safetensors'])
    const missing = await service.llamafarmGrade({ repo: 'Owner/Missing' })
    assert.equal(missing.error, 'No GGUF or safetensors weights found for Owner/Missing.')
    const installed = await service.llamafarmInstall({ repo: 'Owner/Safe', runtime: 'ollama' })
    assert.equal(installed.reason, 'not-found')
    assert.equal(fake.calls.probeOllama, 0)
    assert.equal(fake.calls.resolveGguf, 0)
    assert.equal(fake.calls.downloadGguf, 0)
    assert.equal(fake.calls.pull.length, 0)
  })

  it('clones caller catalog policy and applies it without broadening installation formats', async () => {
    const policy = { formats: [...LLAMAFARM_CATALOG_POLICY.formats] as ModelFormat[], perTask: 7, visibility: 'all' as const }
    const fake = fakePorts({ models: [
      model('Owner/Alpha'),
      model('Owner/Red', { runtimeRamBytes: 40 * GiB, fileBytes: 32 * GiB }),
      model('Owner/Safe', { formats: ['safetensors'] })
    ] })
    const service = createModelFarmService(fake.ports, { policy })
    policy.formats.splice(0, policy.formats.length, 'gguf')
    policy.perTask = 99
    const catalog = await service.llamafarmCatalog()
    assert.deepEqual(fake.calls.cacheLoad[0]?.formats, ['gguf', 'safetensors'])
    assert.equal(fake.calls.cacheLoad[0]?.perTask, 7)
    assert.equal(fake.calls.cacheLoad[0]?.runtime, 'catalog')
    assert.equal(catalog.models.length, 3)
    const scored = await service.llamafarmScore({ scenario: 'now' })
    assert.equal(scored.total, 3)
    const searched = await service.llamafarmSearch({ query: 'model' })
    assert.equal(searched.total, 3)
    assert.deepEqual(fake.calls.searchFormats[0], ['gguf', 'safetensors'])
    const installed = await service.llamafarmInstall({ repo: 'Owner/Safe', runtime: 'ollama' })
    assert.equal(installed.reason, 'not-found')
    assert.equal(fake.calls.probeOllama, 0)
    assert.equal(fake.calls.pull.length, 0)
    fake.legacyJson.set('/legacy/preferences.json', null)
    fake.legacyJson.set('/legacy/catalog.json', { models: [] })
    await service.migrate({ legacyPreferencesPath: '/legacy/preferences.json', legacyCatalogPath: '/legacy/catalog.json', location: 'installed' })
    assert.deepEqual(fake.calls.cacheMigrate[0]?.formats, ['gguf', 'safetensors'])
    assert.equal(fake.calls.cacheMigrate[0]?.perTask, 7)
    assert.equal(fake.calls.cacheMigrate[0]?.runtime, 'catalog')
  })

  it('reuses one stable catalog load when only the scoring runtime changes', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    await service.llamafarmScore({ scenario: 'now', runtime: 'lmstudio' })
    await service.llamafarmScore({ scenario: 'now', runtime: 'koboldcpp' })
    assert.equal(fake.calls.cacheLoad.length, 1)
    assert.equal(fake.calls.cacheLoad[0]?.runtime, 'catalog')
    assert.deepEqual(fake.calls.inventoryRuntimes, ['lmstudio', 'koboldcpp'])
  })

  it('refreshes the catalog and searches live with GGUF policy', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    await service.llamafarmCatalog(true)
    assert.equal(fake.calls.cacheLoad[0]?.refresh, true)
    assert.equal(fake.calls.cacheLoad[0]?.formats.length, 1)
    const empty = await service.llamafarmSearch({ query: '   ' })
    assert.equal(empty.total, 0)
    assert.equal(fake.calls.searchCatalog.length, 0)
    const result = await service.llamafarmSearch({ query: ' Alpha ', top: 1 })
    assert.deepEqual(fake.calls.searchCatalog, ['Alpha'])
    assert.equal(result.total, 1)
    assert.equal(result.query, 'Alpha')
  })

  it('lists GGUF quants, selects run-now picks, grades a model and removes installed models', async () => {
    const fake = fakePorts({ models: [
      model('Owner/Alpha'),
      model('Owner/Tiny', { runtimeRamBytes: 2 * GiB, fileBytes: 1.6 * GiB }),
      model('Owner/Yellow', { runtimeRamBytes: 20 * GiB, fileBytes: 16 * GiB }),
      model('Owner/Image', { task: 'text-to-image' })
    ] })
    fake.calls.inventory.push('alpha:latest')
    const service = createModelFarmService(fake.ports)
    const quants = await service.llamafarmQuants('https://huggingface.co/Owner/Alpha/')
    assert.equal(quants.repo, 'Owner/Alpha')
    assert.equal(quants.quants.length, 1)
    assert.equal(fake.calls.listGgufQuants, 1)

    const picks = await service.llamafarmRunNow()
    assert.deepEqual(picks.picks.map((entry) => entry.task), ['text-generation', 'text-to-image'])
    assert.equal(picks.picks[0]?.model.id, 'Owner/Alpha')

    const grade = await service.llamafarmGrade({ repo: 'Owner/Alpha', scenario: 'total' })
    assert.equal(grade.grade?.scenario, 'total')
    assert.equal(grade.error, null)

    const removed = await service.llamafarmRemove({ repo: 'Owner/Alpha' })
    assert.equal(removed.ok, true)
    assert.equal(removed.removed, 'alpha:latest')
    assert.deepEqual(fake.calls.run[0], ['rm', 'alpha:latest'])
    assert.equal(fake.lifecycle.invalidations, 1)
  })

  it('delegates preferences, notes and history without leaking mutable snapshots', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    const before = service.modelFarmPreferences()
    before.taskFilter = 'changed'
    assert.equal(service.modelFarmPreferences().taskFilter, '')

    const saved = await service.modelFarmSetPreferences({ scenario: 'total', taskFilter: ' text-to-image ', minParams: 3, maxParams: 13, showReds: true })
    assert.deepEqual(saved, { scenario: 'total', taskFilter: 'text-to-image', minParams: 3, maxParams: 13, showReds: true })
    assert.equal(fake.calls.preferenceWrites, 1)

    await service.modelFarmSetNote({ repo: 'Owner/Alpha', note: ' useful ' })
    const notes = service.modelFarmNotes()
    assert.deepEqual(notes, { 'Owner/Alpha': 'useful' })
    notes['Owner/Alpha'] = 'changed'
    assert.equal(service.modelFarmNotes()['Owner/Alpha'], 'useful')

    const install: LlamafarmInstallResult = {
      ok: true,
      repo: 'Owner/Alpha',
      reference: 'hf.co/Owner/Alpha:Q4_K_M',
      modelName: 'alpha',
      reason: 'installed',
      message: 'installed',
      output: '',
      steps: [],
      runtime: { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434' },
      file: null,
      astrlink: null
    }
    await fake.ports.settings.recordInstall(install)
    const history = service.modelFarmInstallHistory()
    ;(history[0] as { repo: string }).repo = 'changed'
    assert.equal((service.modelFarmInstallHistory()[0] as { repo: string }).repo, 'Owner/Alpha')
  })

  it('explains current and total fit and catches projection errors', async () => {
    const fake = fakePorts({ models: [model('Owner/Alpha'), model('Owner/Safe', { formats: ['safetensors'] })] })
    const service = createModelFarmService(fake.ports)
    const result = await service.explain({ repo: 'Owner/Alpha', quant: 'Q4_K_M' })
    assert.equal(result.now.grade.scenario, 'now')
    assert.equal(result.total.grade.scenario, 'total')
    assert.equal(result.plan?.runtimeRamBytes, 5 * GiB)
    assert.match(result.plan?.reference ?? '', /:Q4_K_M$/)
    assert.equal(result.planError, null)

    const safe = await service.explain({ repo: 'Owner/Safe' })
    assert.equal(safe.plan, null)
    assert.match(safe.planError ?? '', /not published as GGUF/)
  })

  it('keeps projection and dry-run free of install, server, settings and cache side effects', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    const projection = await service.projectInstall({ repo: 'Owner/Alpha', quant: 'Q8_0' })
    assert.equal(projection.quantTag, 'Q8_0')
    assert.deepEqual(projection.runArgs, ['run', 'hf.co/Owner/Alpha:Q8_0'])
    const dryRun = await service.dryRunInstall({ repo: 'Owner/Alpha', runtime: 'ollama', offload: 3 })
    assert.equal(dryRun.ready, true)
    assert.equal(dryRun.shortfallBytes, 0)
    assert.ok(dryRun.steps.some((step) => step.includes('offload')))
    assert.equal(fake.calls.downloadGguf, 0)
    assert.equal(fake.calls.pull.length, 0)
    assert.equal(fake.calls.startServer, 0)
    assert.equal(fake.calls.modelfile, 0)
    assert.equal(fake.calls.preferenceWrites, 0)
    assert.equal(fake.calls.cacheLoad.length, 0)
    assert.equal(fake.calls.cacheMigrate.length, 0)
    assert.equal(fake.lifecycle.invalidations, 0)
  })

  it('blocks non-GGUF models before any runtime installation', async () => {
    const fake = fakePorts({ models: [model('Owner/Safe', { formats: ['safetensors'] })] })
    const service = createModelFarmService(fake.ports)
    const ollama = await service.llamafarmInstall({ repo: 'Owner/Safe', runtime: 'ollama' })
    assert.equal(ollama.ok, false)
    assert.equal(ollama.reason, 'not-found')
    assert.match(ollama.message, /GGUF/)
    const fileRuntime = await service.llamafarmInstall({ repo: 'Owner/Safe', runtime: 'lmstudio' })
    assert.equal(fileRuntime.reason, 'not-found')
    assert.equal(fake.calls.probeOllama, 0)
    assert.equal(fake.calls.resolveGguf, 0)
    assert.equal(fake.calls.downloadGguf, 0)
    assert.equal(fake.calls.pull.length, 0)
  })

  it('enforces disk and Ollama availability before installation', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    fake.ports.runtime.freeDisk = async () => GiB
    const disk = await service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'ollama' })
    assert.equal(disk.reason, 'insufficient-disk')
    assert.equal(fake.calls.pull.length, 0)

    fake.ports.runtime.freeDisk = async () => 100 * GiB
    fake.ports.runtime.probeOllama = async () => ({ installed: false, version: null, error: 'ollama command not found' })
    const missing = await service.dryRunInstall({ repo: 'Owner/Alpha', runtime: 'ollama' })
    assert.equal(missing.ready, false)
    assert.equal(missing.reason, 'ollama-missing')
    assert.equal(fake.calls.downloadGguf, 0)
    assert.equal(fake.calls.pull.length, 0)
  })

  it('uses the runtime adapter effective pull reference for result, history and projection', async () => {
    const fake = fakePorts()
    const effective = 'hf.co/Owner/Alpha:latest'
    fake.setOnPull(async () => ({ ok: true, code: 0, output: 'success', error: null, reference: effective }))
    const service = createModelFarmService(fake.ports)
    const result = await service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'ollama', quant: 'Q8_0' })
    assert.equal(result.ok, true)
    assert.equal(fake.calls.pull.length, 1)
    assert.match(fake.calls.pull[0] ?? '', /:Q8_0$/)
    assert.equal(result.reference, effective)
    assert.equal(fake.calls.recordedInstalls[0]?.reference, effective)
    assert.equal(result.astrlink?.model, effective)
  })

  it('returns live search and grade provider errors as domain errors', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    fake.ports.catalog.searchCatalog = async () => { throw new Error('search unavailable') }
    fake.ports.catalog.fetchModelById = async () => { throw new Error('model unavailable') }
    const search = await service.llamafarmSearch({ query: 'Alpha' })
    assert.equal(search.error, 'search unavailable')
    assert.equal(search.total, 0)
    const grade = await service.llamafarmGrade({ repo: 'Owner/Alpha' })
    assert.equal(grade.error, 'model unavailable')
    assert.equal(grade.grade, null)
  })

  it('installs into Ollama with history, progress and invalidation', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    const result = await service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'ollama', offload: 2 })
    assert.equal(result.ok, true)
    assert.equal(result.reason, 'installed')
    assert.equal(result.modelName, 'alpha')
    assert.equal(result.astrlink?.capability, 'openai.chat')
    assert.deepEqual(fake.calls.run[0], ['create', 'alpha', '--file', '/tmp/Modelfile'])
    assert.equal(fake.calls.modelfileCleanup, 1)
    assert.equal(fake.calls.recordedInstalls.length, 1)
    assert.equal(fake.lifecycle.invalidations, 1)
    const progress = await service.llamafarmProgress()
    assert.equal(progress.downloads[0]?.status, 'done')
    assert.equal(progress.downloads[0]?.percent, 100)
  })

  it('passes --file on both initial and quant-fallback Ollama create calls', async () => {
    const fake = fakePorts()
    let attempt = 0
    fake.setOnRun(async () => ++attempt === 1
      ? { ok: false, code: 1, output: 'not a valid quantization scheme', error: null }
      : { ok: true, code: 0, output: 'success', error: null })
    const service = createModelFarmService(fake.ports)
    const result = await service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'ollama', quant: 'Q8_0', offload: 2 })
    assert.equal(result.ok, true)
    assert.deepEqual(fake.calls.run, [
      ['create', 'alpha', '--file', '/tmp/Modelfile'],
      ['create', 'alpha', '--file', '/tmp/Modelfile']
    ])
    assert.equal(fake.calls.modelfile, 2)
    assert.equal(fake.calls.modelfileCleanup, 2)
  })

  it('keeps a non-cancellable Ollama pull visible until it settles', async () => {
    const fake = fakePorts()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const pulling = new Promise<void>((resolve) => { started = resolve })
    fake.setOnPull(async () => {
      started()
      await gate
      return { ok: true, code: 0, output: 'success', error: null }
    })
    const service = createModelFarmService(fake.ports)
    const pending = service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'ollama' })
    await pulling
    const cancelled = await service.llamafarmCancel({ repo: 'owner/alpha' })
    assert.equal(cancelled.ok, false)
    assert.match(cancelled.message, /does not expose a cancellable download/)
    assert.equal((await service.llamafarmProgress()).downloads[0]?.status, 'downloading')
    assert.equal(fake.calls.pull.length, 1)
    release()
    assert.equal((await pending).ok, true)
    assert.equal((await service.llamafarmProgress()).downloads[0]?.status, 'done')
  })

  it('distinguishes a downloaded file from a failed serving startup', async () => {
    const fake = fakePorts()
    fake.setOnStartServer(async () => ({ ok: false, baseUrl: null, message: 'port unavailable', steps: ['launch attempted'], log: 'startup failed' }))
    const service = createModelFarmService(fake.ports)
    const result = await service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'lmstudio' })
    assert.equal(result.ok, true)
    assert.equal(result.reason, 'installed')
    assert.ok(result.file)
    assert.equal(result.runtime.baseUrl, null)
    assert.equal(result.astrlink, null)
    assert.match(result.message, /installed.*could not start/i)
    assert.equal(fake.calls.startServer, 1)
    assert.equal(fake.calls.recordedInstalls.length, 1)
    assert.equal((await service.llamafarmProgress()).downloads[0]?.file, result.file?.path)
  })

  it('preserves completed file evidence when shutdown interrupts deferred serving startup', async () => {
    const fake = fakePorts()
    fake.setOnStartServer(async () => {
      const signal = fake.lifecycle.controller.signal
      await new Promise<void>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason)
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const service = createModelFarmService(fake.ports)
    const pending = service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'lmstudio' })
    while (fake.calls.startServer === 0) await Promise.resolve()
    const progressBeforeClose = (await service.llamafarmProgress()).downloads[0]
    await service.close()
    const result = await pending
    assert.equal(result.ok, true)
    assert.equal(result.reason, 'installed')
    assert.deepEqual(result.file, { path: '/models/lmstudio/Q4_K_M.gguf', bytes: 4 * GiB })
    assert.equal(result.reference, result.file?.path)
    assert.match(result.message, /installed.*shutting down/i)
    assert.equal(progressBeforeClose?.status, 'done')
    assert.equal(progressBeforeClose?.file, result.file?.path)
  })

  it('does not turn a successful Ollama transfer into a failure when history persistence rejects', async () => {
    const fake = fakePorts({ historyError: new Error('history unavailable') })
    const service = createModelFarmService(fake.ports)
    const result = await service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'ollama', offload: 2 })
    assert.equal(result.ok, true)
    assert.equal(result.reason, 'installed')
    assert.equal(result.reference, 'alpha')
    assert.ok(result.steps.some((step) => /history/i.test(step)) || /history/i.test(result.message))
    assert.equal(fake.calls.recordedInstalls.length, 0)
    assert.equal(fake.lifecycle.invalidations, 1)
    assert.equal((await service.llamafarmProgress()).downloads[0]?.status, 'done')
  })

  it('does not turn a completed file transfer into a failure when history persistence rejects', async () => {
    const fake = fakePorts({ historyError: new Error('history unavailable') })
    const service = createModelFarmService(fake.ports)
    const result = await service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'lmstudio' })
    assert.equal(result.ok, true)
    assert.equal(result.reason, 'installed')
    assert.deepEqual(result.file, { path: '/models/lmstudio/Q4_K_M.gguf', bytes: 4 * GiB })
    assert.equal(result.reference, result.file?.path)
    assert.ok(result.steps.some((step) => /history/i.test(step)) || /history/i.test(result.message))
    assert.equal(fake.calls.recordedInstalls.length, 0)
    assert.equal(fake.lifecycle.invalidations, 1)
    assert.equal((await service.llamafarmProgress()).downloads[0]?.status, 'done')
  })

  it('reports GGUF byte progress and cancellation', async () => {
    const fake = fakePorts()
    let release: (() => void) | null = null
    fake.setOnDownload(async (_file, directory, signal) => {
      await new Promise<void>((resolve) => {
        release = resolve
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      if (signal?.aborted) throw signal.reason
      return { path: `${directory}/alpha.gguf`, bytes: 4 * GiB }
    })
    const service = createModelFarmService(fake.ports)
    const pending = service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'lmstudio' })
    while ((await service.llamafarmProgress()).downloads.length === 0) await Promise.resolve()
    const progress = (await service.llamafarmProgress()).downloads[0]
    assert.equal(progress?.status, 'downloading')
    assert.equal(progress?.percent, 50)
    assert.equal(progress?.receivedBytes, 2 * GiB)
    const cancelled = await service.llamafarmCancel({ repo: 'owner/alpha' })
    assert.equal(cancelled.ok, true)
    const result = await pending
    assert.equal(result.reason, 'cancelled')
    assert.equal((await service.llamafarmProgress()).downloads[0]?.status, 'cancelled')
    release?.()
  })

  it('stops ordinary admission during shutdown and reports unexpected runtime failures', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    fake.lifecycle.accepting = false
    await assert.rejects(service.llamafarmScore({ scenario: 'now' }), /shutting down/)
    assert.equal(fake.calls.detect, 0)

    fake.lifecycle.accepting = true
    fake.setOnPull(async () => {
      fake.lifecycle.closing = true
      throw new Error('runtime observation failed')
    })
    await assert.rejects(service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'ollama' }), /runtime observation failed/)
    assert.deepEqual(fake.lifecycle.shutdownErrors, [new Error('runtime observation failed')])
  })

  it('drains close and aborts active downloads through the lifecycle port', async () => {
    const fake = fakePorts()
    fake.setOnDownload(async (_file, directory, signal) => {
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      if (signal?.aborted) throw signal.reason
      return { path: `${directory}/alpha.gguf`, bytes: 4 * GiB }
    })
    const service = createModelFarmService(fake.ports)
    const pending = service.llamafarmInstall({ repo: 'Owner/Alpha', runtime: 'lmstudio' })
    while ((await service.llamafarmProgress()).downloads.length === 0) await Promise.resolve()
    await service.close()
    assert.equal((await pending).reason, 'cancelled')
    assert.equal(fake.lifecycle.aborts, 1)
    await assert.rejects(service.llamafarmStatus(), /shutting down/)
  })

  it('installs supported runtimes through the injected runtime installer', async () => {
    const fake = fakePorts()
    const service = createModelFarmService(fake.ports)
    const result = await service.installRuntime('ollama')
    assert.equal(result.ok, true)
    assert.equal(fake.calls.installRuntime, 1)
    assert.equal(fake.lifecycle.invalidations, 1)
  })

  it('merges preferences transactionally, preserves valid current values and is idempotent', async () => {
    const fake = fakePorts({
      rawPreferences: { scenario: 'now', taskFilter: '', minParams: null, maxParams: null, showReds: false }
    })
    const legacyPreferences = { scenario: 'total', taskFilter: 'text-to-image', minParams: 7, maxParams: 13, showReds: true }
    fake.legacyJson.set('/legacy/preferences.json', legacyPreferences)
    fake.legacyJson.set('/legacy/catalog.json', { models: [] })
    const service = createModelFarmService(fake.ports)
    const input = { legacyPreferencesPath: '/legacy/preferences.json', legacyCatalogPath: '/legacy/catalog.json', location: 'installed' as const }
    const first = await service.migrate(input)
    assert.deepEqual(first.preferences, fake.ports.settings.preferences())
    assert.deepEqual(first.preferences, { scenario: 'now', taskFilter: '', minParams: null, maxParams: null, showReds: false })
    assert.equal(first.migrated, true)
    assert.equal(first.cachePath, '/data/catalog-v2.json')
    assert.equal(fake.calls.migrationReads.length, 1)
    assert.deepEqual(fake.legacyJson.get(input.legacyPreferencesPath), legacyPreferences)

    fake.setCacheMigrated(false)
    const second = await service.migrate(input)
    assert.deepEqual(second.preferences, first.preferences)
    assert.equal(second.migrated, false)
    assert.equal(fake.calls.preferenceWrites, 2)

    const portable = createModelFarmService({ ...fake.ports, cache: { ...fake.ports.cache, path: '/portable/catalog-v2.json' } })
    const portableResult = await portable.migrate({ ...input, location: 'portable' })
    assert.equal(portableResult.cachePath, '/portable/catalog-v2.json')
  })

  it('trims migrated task filters while preserving explicit empty, false and null values', () => {
    const current = { scenario: 'now', taskFilter: '  text-to-image  ', minParams: null, maxParams: null, showReds: false }
    const legacy = { scenario: 'total', taskFilter: 'text-generation', minParams: 7, maxParams: 13, showReds: true }
    assert.deepEqual(mergeModelFarmPreferences(current, legacy), {
      scenario: 'now', taskFilter: 'text-to-image', minParams: null, maxParams: null, showReds: false
    })
    assert.deepEqual(mergeModelFarmPreferences({ ...current, taskFilter: '   ' }, legacy), {
      scenario: 'now', taskFilter: '', minParams: null, maxParams: null, showReds: false
    })
  })

  it('rejects padded overlength migrated task filters and trims the legacy fallback', () => {
    const result = mergeModelFarmPreferences(
      { taskFilter: `  ${'x'.repeat(121)}  ` },
      { taskFilter: '  text-generation  ' }
    )
    assert.equal(result.taskFilter, 'text-generation')
    assert.ok(result.taskFilter.length <= 120)
  })

  it('fills only absent or invalid preference fields from legacy data', async () => {
    const fake = fakePorts({ rawPreferences: { scenario: 'total', taskFilter: 'x'.repeat(121), minParams: -1, showReds: false } })
    fake.legacyJson.set('/legacy/preferences.json', { scenario: 'now', taskFilter: 'text-generation', minParams: 7, maxParams: 13, showReds: true })
    const service = createModelFarmService(fake.ports)
    const result = await service.migrate({ legacyPreferencesPath: '/legacy/preferences.json', legacyCatalogPath: '/legacy/catalog.json', location: 'installed' })
    assert.deepEqual(result.preferences, { scenario: 'total', taskFilter: 'text-generation', minParams: 7, maxParams: 13, showReds: false })
    assert.equal(fake.calls.preferenceWrites, 1)
    fake.setCacheMigrated(false)
    const second = await service.migrate({ legacyPreferencesPath: '/legacy/preferences.json', legacyCatalogPath: '/legacy/catalog.json', location: 'installed' })
    assert.deepEqual(second.preferences, result.preferences)
    assert.equal(second.migrated, false)
    assert.equal(fake.calls.preferenceWrites, 2)
  })
})
