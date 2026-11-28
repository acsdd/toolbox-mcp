/**
 * Versioned catalog cache for the Model Farm domain.
 *
 * The cache keeps one document per cache location. Every bucket records the
 * task set it covers, the age of every task it holds and the models that were
 * fetched for those tasks, so a refresh can replace one task without making
 * the other tasks look new.
 */
import type { CatalogModel, ModelFormat, ModelTask } from '@toolbox/widgets'

import { ALL_MODEL_TASKS, CATALOG_TTL_MS, cacheScopeKey, normalizeScopeTasks } from './policy.js'
import { createNodeCacheIo } from './runtime.js'
import type {
  CatalogCacheBucket,
  CatalogCacheDocument,
  CatalogCacheOptions,
  CatalogLoadRequest,
  CatalogLoadResult,
  CatalogScope,
  CacheIo
} from './contracts.js'

export type { CatalogCacheBucket, CatalogCacheDocument, CacheIo } from './contracts.js'

const CANONICAL_VERSION = 2 as const

export type CatalogFetcher = (options: { tasks?: ModelTask[]; formats?: ModelFormat[] }) => Promise<CatalogModel[]>

export interface CatalogCache {
  load(request: CatalogLoadRequest, fetch: CatalogFetcher): Promise<CatalogLoadResult>
  migrate(legacyFiles: readonly string[], scope: CatalogScope): Promise<boolean>
  /** The canonical document path; the caller-visible path keeps its name. */
  readonly path: string
}

/** The canonical document lives beside the legacy file with a version suffix. */
export function versionedCachePath(path: string): string {
  if (/-v\d+\.json$/i.test(path)) return path
  return path.replace(/(\.json)$/i, `-v${CANONICAL_VERSION}$1`)
}

function bucketKey(bucket: CatalogCacheBucket): string {
  const tasks = bucket.tasks === '*' ? [] : bucket.tasks
  return cacheScopeKey({ tasks, formats: bucket.formats, runtime: bucket.runtime, perTask: bucket.perTask })
}

function bucketTasks(bucket: CatalogCacheBucket): ModelTask[] {
  return bucket.tasks === '*' ? [...ALL_MODEL_TASKS] : [...bucket.tasks]
}

function taskAge(bucket: CatalogCacheBucket, task: ModelTask, now: number): number {
  return now - (bucket.taskFetchedAt[task] ?? bucket.fetchedAt)
}

function uniqueModels(models: readonly CatalogModel[]): CatalogModel[] {
  const seen = new Set<string>()
  const result: CatalogModel[] = []
  for (const model of models) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    result.push(model)
  }
  return result
}

function matchesRequestFormats(model: CatalogModel, formats: readonly ModelFormat[]): boolean {
  if (!model || !Array.isArray(model.formats) || model.formats.length === 0) return false
  return model.formats.some((format) => formats.includes(format))
}

function usableLegacyModel(model: unknown, request: CatalogLoadRequest): model is CatalogModel {
  if (!model || typeof model !== 'object') return false
  const candidate = model as Partial<CatalogModel>
  if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false
  if (typeof candidate.label !== 'string' || !candidate.label.trim()) return false
  if (!candidate.task || !ALL_MODEL_TASKS.includes(candidate.task)) return false
  const explicitTasks = Array.isArray(request.tasks) && request.tasks.length > 0
  if (explicitTasks && !request.tasks?.includes(candidate.task)) return false
  return matchesRequestFormats(candidate as CatalogModel, request.formats)
}

export function createCatalogCache(options: CatalogCacheOptions): CatalogCache {
  const io = options.io ?? createNodeCacheIo()
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? CATALOG_TTL_MS
  const canonicalPath = versionedCachePath(options.path)
  const legacyPaths = [options.path, ...(options.legacyPaths ?? [])]

  let document: CatalogCacheDocument = { version: CANONICAL_VERSION, buckets: {} }
  let legacyModels: CatalogModel[] = []
  let publication: Promise<void> = Promise.resolve()

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = publication.then(operation)
    publication = result.then(() => undefined, () => undefined)
    return result
  }

  function matchesScope(bucket: CatalogCacheBucket, request: CatalogLoadRequest): boolean {
    if (bucket.runtime !== request.runtime) return false
    if (bucket.perTask !== request.perTask) return false
    const requested = new Set(request.formats)
    return bucket.formats.length === requested.size && bucket.formats.every((format) => requested.has(format))
  }

  /** Fresh task coverage of the in-memory document for this request scope. */
  function freshCoverage(source: CatalogCacheDocument, request: CatalogLoadRequest): Map<ModelTask, CatalogCacheBucket> {
    const coverage = new Map<ModelTask, CatalogCacheBucket>()
    const timestamp = now()
    const fullRequest = !Array.isArray(request.tasks) || request.tasks.length === 0
    for (const bucket of Object.values(source.buckets)) {
      if (!matchesScope(bucket, request)) continue
      // A union of partial buckets is not a full catalog fetch.
      if (fullRequest && bucket.tasks !== '*') continue
      for (const task of bucketTasks(bucket)) {
        if (taskAge(bucket, task, timestamp) >= ttlMs) continue
        if (!coverage.has(task)) coverage.set(task, bucket)
      }
    }
    return coverage
  }

  async function load(request: CatalogLoadRequest, fetch: CatalogFetcher): Promise<CatalogLoadResult> {
    const formats = [...request.formats]
    const explicit = Array.isArray(request.tasks) && request.tasks.length > 0
    const targetTasks = explicit ? normalizeScopeTasks(request.tasks) : [...ALL_MODEL_TASKS]
    const fullCoverage = !explicit

    // Hydrate first so a complete fresh disk cache can satisfy the request
    // without starting provider work. The fetch timestamp is still captured
    // when the provider actually starts below.
    const hydrated = await hydrate(request)
    const coverage = freshCoverage(hydrated, request)
    const missing = targetTasks.filter((task) => !coverage.has(task))
    const needsFetch = request.refresh === true || missing.length > 0

    if (!needsFetch) {
      return {
        models: modelsFrom(coverage),
        fetchedAt: newestAge(coverage),
        fromCache: true,
        coverage: fullCoverage ? '*' : targetTasks,
        error: null
      }
    }

    const started = startFetches(fetch, request, fullCoverage ? null : (request.refresh === true ? targetTasks : missing), formats)

    let fetchedModels: CatalogModel[] = []
    let fetchError: string | null = null
    try {
      for (const entry of started) {
        const models = await entry.promise
        fetchedModels.push(...models)
      }
    } catch (cause) {
      fetchError = cause instanceof Error ? cause.message : String(cause)
    }

    const latest = await hydrate(request)
    const diskCoverage = freshCoverage(latest, request)
    const diskComplete = request.refresh !== true && targetTasks.every((task) => diskCoverage.has(task))

    if (diskComplete) {
      return {
        models: modelsFrom(diskCoverage),
        fetchedAt: newestAge(diskCoverage),
        fromCache: true,
        coverage: fullCoverage ? '*' : targetTasks,
        error: null
      }
    }

    if (fetchError !== null) {
      const stale = staleModels(request, formats)
      return {
        models: stale,
        fetchedAt: null,
        fromCache: false,
        coverage: [...diskCoverage.keys()],
        error: fetchError
      }
    }

    const published = await publish(request, targetTasks, fullCoverage, fetchedModels, started)
    return {
      models: published.bucket.models,
      fetchedAt: published.bucket.fetchedAt,
      fromCache: false,
      coverage: fullCoverage ? '*' : targetTasks,
      error: published.error
    }
  }

  function modelsFrom(coverage: Map<ModelTask, CatalogCacheBucket>): CatalogModel[] {
    const buckets = new Set<CatalogCacheBucket>(coverage.values())
    return uniqueModels([...buckets].flatMap((bucket) => bucket.models))
  }

  function newestAge(coverage: Map<ModelTask, CatalogCacheBucket>): number | null {
    let newest: number | null = null
    for (const bucket of new Set<CatalogCacheBucket>(coverage.values())) {
      if (newest === null || bucket.fetchedAt > newest) newest = bucket.fetchedAt
    }
    return newest
  }

  function startFetches(
    fetch: CatalogFetcher,
    request: CatalogLoadRequest,
    tasks: ModelTask[] | null,
    formats: ModelFormat[]
  ): Array<{ task: ModelTask | null; tasks?: ModelTask[]; promise: Promise<CatalogModel[]>; fetchedAt: number }> {
    const entries: Array<{ task: ModelTask | null; tasks?: ModelTask[]; promise: Promise<CatalogModel[]>; fetchedAt: number }> = []
    const start = (options: { tasks?: ModelTask[]; formats?: ModelFormat[] }, task: ModelTask | null) => {
      let promise: Promise<CatalogModel[]>
      try {
        promise = Promise.resolve(fetch(options))
      } catch (cause) {
        promise = Promise.reject(cause)
      }
      entries.push({ task, tasks: options.tasks, promise, fetchedAt: now() })
    }
    if (tasks === null) {
      start({ formats }, null)
      return entries
    }
    start({ tasks: [...tasks], formats }, null)
    return entries
  }

  /** Publish the fetched models into the document and write it atomically. */
  async function publish(
    request: CatalogLoadRequest,
    targetTasks: ModelTask[],
    fullCoverage: boolean,
    fetchedModels: CatalogModel[],
    started: Array<{ task: ModelTask | null; tasks?: ModelTask[]; fetchedAt: number }>
  ): Promise<{ bucket: CatalogCacheBucket; error: string | null }> {
    // Publication is serialized and re-reads the latest document to merge
    // task buckets written while the provider request was in flight.
    return enqueue(() => publishLocked(request, targetTasks, fullCoverage, fetchedModels, started))
  }

  async function publishLocked(
    request: CatalogLoadRequest,
    targetTasks: ModelTask[],
    fullCoverage: boolean,
    fetchedModels: CatalogModel[],
    started: Array<{ task: ModelTask | null; tasks?: ModelTask[]; fetchedAt: number }>
  ): Promise<{ bucket: CatalogCacheBucket; error: string | null }> {
    const latest = await hydrate(request)
    const buckets = new Map(Object.entries(latest.buckets))
    const scopeMatches = (bucket: CatalogCacheBucket) => matchesScope(bucket, request)

    const stampByTask = new Map<ModelTask, number>()
    for (const entry of started) {
      if (entry.task) stampByTask.set(entry.task, entry.fetchedAt)
      else for (const task of entry.tasks ?? targetTasks) stampByTask.set(task, entry.fetchedAt)
    }
    const fallbackStamp = started[0]?.fetchedAt ?? now()
    // Only the refetched tasks get a new age; the other tasks keep the age
    // they were fetched with.
    const fetchedTasks = new Set<ModelTask>(stampByTask.keys())

    const covering = [...buckets.values()].find((bucket) => {
      if (!scopeMatches(bucket)) return false
      const tasks = bucketTasks(bucket)
      return [...fetchedTasks].every((task) => tasks.includes(task))
    })
    const mergeable = [...buckets.values()].find((bucket) => {
      if (!scopeMatches(bucket)) return false
      const tasks = bucketTasks(bucket)
      return tasks.every((task) => targetTasks.includes(task))
    })

    let bucket: CatalogCacheBucket
    if (covering) {
      bucket = {
        ...covering,
        taskFetchedAt: { ...covering.taskFetchedAt },
        models: replaceTaskModels(covering.models, fetchedTasks, fetchedModels)
      }
    } else if (mergeable) {
      bucket = {
        ...mergeable,
        tasks: fullCoverage ? '*' : [...targetTasks],
        taskFetchedAt: { ...mergeable.taskFetchedAt },
        models: replaceTaskModels(mergeable.models, fetchedTasks, fetchedModels)
      }
    } else {
      const preserved = new Map<ModelTask, CatalogCacheBucket>()
      for (const task of targetTasks) {
        if (fetchedTasks.has(task)) continue
        for (const related of buckets.values()) {
          if (!scopeMatches(related) || !bucketTasks(related).includes(task)) continue
          const current = preserved.get(task)
          const stamp = related.taskFetchedAt[task] ?? related.fetchedAt
          if (!current || stamp > (current.taskFetchedAt[task] ?? current.fetchedAt)) preserved.set(task, related)
        }
      }
      bucket = {
        tasks: fullCoverage ? '*' : [...targetTasks],
        formats: [...request.formats],
        runtime: request.runtime,
        perTask: request.perTask,
        fetchedAt: fallbackStamp,
        taskFetchedAt: {},
        models: uniqueModels([...preserved.values()].flatMap((entry) => entry.models).concat(fetchedModels))
      }
      for (const [task, entry] of preserved) bucket.taskFetchedAt[task] = entry.taskFetchedAt[task] ?? entry.fetchedAt
    }

    for (const task of fetchedTasks) {
      bucket.taskFetchedAt[task] = stampByTask.get(task) ?? fallbackStamp
    }
    bucket.models = uniqueModels(bucket.models)
    bucket.fetchedAt = Math.min(...Object.values(bucket.taskFetchedAt) as number[])

    for (const [key, value] of [...buckets]) {
      if (value === covering || value === mergeable) buckets.delete(key)
    }
    buckets.set(bucketKey(bucket), bucket)
    const next = { version: CANONICAL_VERSION, buckets: Object.fromEntries(buckets) }
    try {
      await writeDocument(next)
    } catch (cause) {
      // The previous document stays intact; the caller sees the write failure.
      return { bucket, error: cause instanceof Error ? cause.message : String(cause) }
    }
    document = next
    return { bucket, error: null }
  }

  function replaceTaskModels(
    models: readonly CatalogModel[],
    tasks: ReadonlySet<ModelTask>,
    fetched: readonly CatalogModel[]
  ): CatalogModel[] {
    const kept = models.filter((model) => !tasks.has(model.task))
    return uniqueModels([...kept, ...fetched])
  }

  async function readCanonicalDocument(): Promise<CatalogCacheDocument | null> {
    const raw = await io.read(canonicalPath)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as CatalogCacheDocument
      if (parsed?.version === CANONICAL_VERSION && parsed.buckets) {
        return { version: CANONICAL_VERSION, buckets: parsed.buckets }
      }
    } catch {
      // A damaged document is replaced by a fresh fetch.
    }
    return null
  }

  async function hydrate(request: CatalogLoadRequest, legacyFiles: readonly string[] = legacyPaths): Promise<CatalogCacheDocument> {
    const canonical = await readCanonicalDocument()
    if (canonical) {
      document = canonical
      return document
    }

    const legacy = await readLegacyDocument(request, legacyFiles)
    legacyModels = legacy.models
    if (!legacy.bucket) {
      document = { version: CANONICAL_VERSION, buckets: {} }
      return document
    }
    document = { version: CANONICAL_VERSION, buckets: { [bucketKey(legacy.bucket)]: legacy.bucket } }
    try {
      await writeDocument(document)
    } catch {
      // The imported legacy catalog stays usable in memory even when the
      // canonical copy cannot be written.
    }
    return document
  }

  async function readLegacyDocument(request: CatalogLoadRequest, legacyFiles: readonly string[] = legacyPaths): Promise<{ bucket: CatalogCacheBucket | null; models: CatalogModel[] }> {
    const fallback: CatalogModel[] = []
    const explicitTasks = Array.isArray(request.tasks) && request.tasks.length > 0
    const tasks = explicitTasks ? normalizeScopeTasks(request.tasks) : [...ALL_MODEL_TASKS]
    for (const legacyPath of new Set(legacyFiles)) {
      const raw = await io.read(legacyPath)
      if (!raw) continue
      let parsed: { version?: unknown; fetchedAt?: unknown; coverage?: unknown; models?: unknown } | null = null
      try {
        parsed = JSON.parse(raw)
      } catch {
        continue
      }
      if (!parsed || parsed.version === CANONICAL_VERSION) continue
      const sourceModels = Array.isArray(parsed.models) ? parsed.models : []
      const candidates = sourceModels.filter((model) => {
        if (!model || typeof model !== 'object') return true
        const task = (model as Partial<CatalogModel>).task
        // Valid models for other tasks are outside a caller-scoped migration;
        // malformed entries remain candidates so validation can reject them.
        return typeof task !== 'string'
          || !ALL_MODEL_TASKS.includes(task as ModelTask)
          || !explicitTasks
          || tasks.includes(task as ModelTask)
      })
      const usable = candidates.filter((model): model is CatalogModel => usableLegacyModel(model, request))
      fallback.push(...usable)
      // Metadata-free, malformed and wrong-format data can still supply stale
      // fallback models, but cannot mask a later source with full coverage.
      if (parsed.coverage !== '*') continue
      if (typeof parsed.fetchedAt !== 'number' || !Number.isFinite(parsed.fetchedAt) || parsed.fetchedAt < 0) continue
      if (usable.length === 0 || usable.length !== candidates.length) continue
      const models = uniqueModels(usable)
      return {
        bucket: {
          tasks: explicitTasks ? tasks : '*',
          formats: [...request.formats],
          runtime: request.runtime,
          perTask: request.perTask,
          fetchedAt: parsed.fetchedAt,
          taskFetchedAt: {},
          models
        },
        models
      }
    }
    return { bucket: null, models: uniqueModels(fallback) }
  }

  function staleModels(request: CatalogLoadRequest, formats: ModelFormat[]): CatalogModel[] {
    const fromBuckets = Object.values(document.buckets)
      .filter((bucket) => matchesScope(bucket, request))
      .flatMap((bucket) => bucket.models)
    return uniqueModels([...fromBuckets, ...legacyModels]).filter((model) => matchesRequestFormats(model, formats))
  }

  function taskStamp(bucket: CatalogCacheBucket, task: ModelTask): number {
    return bucket.taskFetchedAt[task] ?? bucket.fetchedAt
  }

  function modelsForTask(bucket: CatalogCacheBucket, task: ModelTask): CatalogModel[] {
    return bucket.models.filter((model) => model.task === task)
  }

  /** Merge only legacy tasks that are newer; canonical ties always win. */
  function mergeLegacyDocument(
    latest: CatalogCacheDocument,
    imported: CatalogCacheBucket
  ): CatalogCacheDocument | null {
    const request: CatalogLoadRequest = {
      formats: imported.formats,
      runtime: imported.runtime,
      perTask: imported.perTask
    }
    const matching = Object.values(latest.buckets).filter((bucket) => matchesScope(bucket, request))
    const importedTasks = bucketTasks(imported)
    const targetTasks = new Set(importedTasks)
    const covering = matching.length === 1
      ? matching.find((bucket) => importedTasks.every((task) => bucketTasks(bucket).includes(task)))
      : undefined
    const buckets = new Map(Object.entries(latest.buckets))

    if (covering) {
      const taskFetchedAt = { ...covering.taskFetchedAt }
      let models = [...covering.models]
      let changed = false
      for (const task of importedTasks) {
        const importedStamp = taskStamp(imported, task)
        if (importedStamp <= taskStamp(covering, task)) continue
        models = replaceTaskModels(models, new Set([task]), modelsForTask(imported, task))
        taskFetchedAt[task] = importedStamp
        changed = true
      }
      if (!changed) return null
      const coveringTasks = bucketTasks(covering)
      const nextBucket: CatalogCacheBucket = {
        ...covering,
        models: uniqueModels(models),
        taskFetchedAt,
        fetchedAt: Math.min(...coveringTasks.map((task) => taskStamp({ ...covering, taskFetchedAt }, task)))
      }
      const key = Object.entries(latest.buckets).find(([, bucket]) => bucket === covering)?.[0]
      if (key) buckets.set(key, nextBucket)
      return { version: CANONICAL_VERSION, buckets: Object.fromEntries(buckets) }
    }

    const canonicalStamps = new Map<ModelTask, number>()
    for (const bucket of matching) {
      for (const task of bucketTasks(bucket)) {
        canonicalStamps.set(task, Math.max(canonicalStamps.get(task) ?? Number.NEGATIVE_INFINITY, taskStamp(bucket, task)))
      }
    }
    if (!importedTasks.some((task) => taskStamp(imported, task) > (canonicalStamps.get(task) ?? Number.NEGATIVE_INFINITY))) {
      return null
    }

    const allTasks = ALL_MODEL_TASKS.filter((task) => targetTasks.has(task) || canonicalStamps.has(task))
    const taskFetchedAt: Partial<Record<ModelTask, number>> = {}
    const models: CatalogModel[] = []
    for (const task of allTasks) {
      let winner: CatalogCacheBucket | null = null
      let newest = Number.NEGATIVE_INFINITY
      if (targetTasks.has(task)) {
        winner = imported
        newest = taskStamp(imported, task)
      }
      for (const bucket of matching) {
        if (!bucketTasks(bucket).includes(task)) continue
        const stamp = taskStamp(bucket, task)
        if (stamp >= newest) {
          winner = bucket
          newest = stamp
        }
      }
      if (!winner) continue
      taskFetchedAt[task] = newest
      models.push(...modelsForTask(winner, task))
    }
    const fullCoverage = imported.tasks === '*' || matching.some((bucket) => bucket.tasks === '*')
    const merged: CatalogCacheBucket = {
      tasks: fullCoverage ? '*' : allTasks,
      formats: [...imported.formats],
      runtime: imported.runtime,
      perTask: imported.perTask,
      fetchedAt: Math.min(...allTasks.map((task) => taskFetchedAt[task] as number)),
      taskFetchedAt,
      models: uniqueModels(models)
    }
    for (const [key, bucket] of buckets) {
      if (matching.includes(bucket)) buckets.delete(key)
    }
    buckets.set(bucketKey(merged), merged)
    return { version: CANONICAL_VERSION, buckets: Object.fromEntries(buckets) }
  }

  async function writeDocument(next: CatalogCacheDocument): Promise<void> {
    await io.write(canonicalPath, JSON.stringify(next))
  }

  async function migrate(legacyFiles: readonly string[], scope: CatalogScope): Promise<boolean> {
    const request: CatalogLoadRequest = { ...scope, formats: [...scope.formats] }
    return enqueue(async () => {
      // Migration shares the publication queue and re-reads the canonical
      // document after earlier publications have completed.
      const latest = await readCanonicalDocument() ?? { version: CANONICAL_VERSION, buckets: {} }
      document = latest
      const imported = await readLegacyDocument(request, legacyFiles)
      legacyModels = imported.models
      if (!imported.bucket) return false
      const next = mergeLegacyDocument(latest, imported.bucket)
      if (!next) return false
      await writeDocument(next)
      document = next
      return true
    })
  }

  return { load, migrate, path: canonicalPath }
}
