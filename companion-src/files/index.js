const VERDICTS = new Set(['green', 'yellow', 'red'])
const DOWNLOAD_STATUSES = new Set(['downloading', 'done', 'error', 'cancelled'])

function errorMessage(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

function text(value, fallback = '') {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character])
}

export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'unknown'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const label = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : String(Number(value.toFixed(2)))
  return `${label} ${units[unit]}`
}

export async function request(control, method, input = {}) {
  const result = await control.call(method, input)
  if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
    throw new Error('Toolbox control returned an invalid response.')
  }
  if (!result.ok) throw new Error(text(result.error, 'Toolbox control rejected the request.'))
  return result.value
}

export function installInput(repo, quant, offload) {
  const normalizedRepo = typeof repo === 'string' ? repo.trim() : ''
  if (!normalizedRepo) throw new Error('A model repo is required.')
  if (normalizedRepo.length > 240) throw new Error('The model repo is too long.')
  const input = { repo: normalizedRepo }
  if (typeof quant === 'string' && quant.trim()) {
    if (quant.trim().length > 100) throw new Error('The quantization name is too long.')
    input.quant = quant.trim()
  }
  if (offload !== null && offload !== undefined) {
    if (!Number.isInteger(offload) || offload < 0 || offload > 1024) {
      throw new Error('offload must be a whole number between 0 and 1024.')
    }
    input.offload = offload
  }
  return input
}

export function removeInput(model) {
  const repo = typeof model?.id === 'string' ? model.id.trim() : ''
  if (!repo) throw new Error('A model repo is required.')
  const input = { repo }
  if (typeof model.installed === 'string' && model.installed.trim()) input.model = model.installed.trim()
  if (typeof model.installedRuntime === 'string' && model.installedRuntime.trim()) input.runtime = model.installedRuntime.trim()
  return input
}

function scoreClass(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 'score-unknown'
  if (score >= 75) return 'score-high'
  if (score >= 50) return 'score-mid'
  return 'score-low'
}

function scoreColor(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 'var(--muted)'
  if (score >= 75) return 'var(--teal)'
  if (score >= 50) return 'var(--amber)'
  return 'var(--red)'
}

function clampedScore(score) {
  return typeof score === 'number' && Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0
}

function modelParams(model) {
  const value = finiteNumber(model.paramsBillions)
  return value === null ? 'size unknown' : `${value}B parameters`
}

function relativeTime(timestamp) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return ''
  const elapsed = Math.max(0, Date.now() - timestamp)
  if (elapsed < 60_000) return 'just now'
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m ago`
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h ago`
  return `${Math.floor(elapsed / 86_400_000)}d ago`
}

async function initialize() {
  const byId = (id) => document.getElementById(id)
  const ui = {
    connection: byId('connection-state'),
    refresh: byId('refresh-button'),
    error: byId('global-error'),
    errorText: byId('global-error-text'),
    notice: byId('notice'),
    noticeText: byId('notice-text'),
    scenarioLabel: byId('scenario-label'),
    machineScore: byId('machine-score'),
    machineGrade: byId('machine-grade'),
    machineSummary: byId('machine-summary'),
    runtimeState: byId('runtime-state'),
    machineAxes: byId('machine-axes'),
    weakestLink: byId('weakest-link'),
    resultSummary: byId('result-summary'),
    filterForm: byId('filter-form'),
    search: byId('search-input'),
    showUnreachable: byId('show-unreachable'),
    liveSearch: byId('live-search-button'),
    catalog: byId('catalog-button'),
    catalogError: byId('catalog-error'),
    catalogErrorText: byId('catalog-error-text'),
    downloadsPanel: byId('downloads-panel'),
    downloadsList: byId('downloads-list'),
    groups: byId('model-groups'),
    installDialog: byId('install-dialog'),
    installContent: byId('install-content')
  }
  const control = window.toolboxControl
  const state = {
    status: null,
    result: null,
    scenario: 'now',
    search: '',
    showUnreachable: false,
    mode: 'catalog',
    loading: false,
    refreshing: false,
    downloads: [],
    progressError: null,
    install: null,
    confirmRepo: null,
    mutatingRepo: null,
    error: null,
    notice: null,
    queryGeneration: 0
  }
  let searchTimer = null
  let noticeTimer = null
  let polling = false

  function renderConnection() {
    const failed = Boolean(state.error)
    ui.connection.textContent = failed ? 'Control unavailable' : state.status ? 'MCP connected' : 'Connecting'
    ui.connection.className = `connection-state${failed ? ' error' : state.status ? ' ready' : ''}`
  }

  function renderError() {
    ui.error.hidden = !state.error
    ui.errorText.textContent = state.error ?? ''
    renderConnection()
  }

  function renderNotice() {
    ui.notice.hidden = !state.notice
    ui.noticeText.textContent = state.notice ?? ''
  }

  function showError(cause) {
    state.error = errorMessage(cause)
    renderError()
  }

  function showNotice(message) {
    state.notice = message
    renderNotice()
    clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => {
      state.notice = null
      renderNotice()
    }, 7000)
  }

  function renderMachine() {
    const status = state.status
    ui.scenarioLabel.textContent = state.scenario === 'now' ? 'Memory free now' : 'Total memory'
    if (!status) return
    const grade = status.grade ?? {}
    const score = finiteNumber(grade.score)
    ui.machineScore.textContent = score === null ? '—' : String(Math.round(score))
    ui.machineGrade.textContent = text(grade.label, 'Machine profile ready')
    const gpu = Array.isArray(status.gpus) && status.gpus.length
      ? status.gpus.map((entry) => `${text(entry.name, 'GPU')} ${formatBytes(entry.vramBytes)}`).join(' + ')
      : 'No GPU detected'
    ui.machineSummary.textContent = `${text(status.cores, '—')} cores · ${formatBytes(status.totalRamBytes)} RAM · ${gpu} · ${formatBytes(status.freeDiskBytes)} disk free`
    const ollama = status.ollama ?? {}
    const ready = ollama.installed === true
    ui.runtimeState.className = `runtime-state${ready ? ' ready' : ''}`
    ui.runtimeState.textContent = ready
      ? `Ollama ready · ${Array.isArray(ollama.models) ? ollama.models.length : 0} installed`
      : 'Ollama not detected'
    const axes = Array.isArray(grade.axes) ? grade.axes : []
    ui.machineAxes.innerHTML = axes.length ? axes.map((axis) => {
      const axisScore = finiteNumber(axis.score)
      return `<div class="axis-row">
        <span class="axis-label">${escapeHtml(axis.label)}</span>
        <span class="axis-track"><span class="axis-fill" style="width:${clampedScore(axisScore)}%;--axis-color:${scoreColor(axisScore)}"></span></span>
        <span class="axis-value" title="${escapeHtml(axis.detail)}">${axisScore === null ? 'unreadable' : `${Math.round(axisScore)} / 100`}</span>
      </div>`
    }).join('') : '<p class="muted">Hardware axes are not available.</p>'
    const weakest = grade.weakest
    ui.weakestLink.textContent = weakest
      ? `Weakest link: ${text(weakest.label, 'unknown axis')} · ${text(weakest.detail, 'unreadable')}`
      : ''
  }

  function renderFilters() {
    for (const button of ui.filterForm.querySelectorAll('[data-action="scenario"]')) {
      button.setAttribute('aria-pressed', String(button.dataset.scenario === state.scenario))
    }
    ui.showUnreachable.checked = state.showUnreachable
    ui.catalog.hidden = state.mode !== 'live'
    ui.liveSearch.textContent = state.mode === 'live' ? 'Search again' : 'Search Hugging Face'
    ui.refresh.disabled = state.refreshing || state.loading
    ui.refresh.innerHTML = `<span class="button-icon" aria-hidden="true">↻</span>${state.refreshing ? 'Refreshing…' : 'Refresh catalog'}`
  }

  function visibleGroups(result) {
    if (!result || state.showUnreachable) return result?.groups ?? []
    return (result.groups ?? []).map((group) => ({
      ...group,
      models: (group.models ?? []).filter((model) => model.verdict !== 'red' || (Array.isArray(model.hints) && model.hints.length > 0))
    })).filter((group) => group.models.length > 0)
  }

  function allModels() {
    return (state.result?.groups ?? []).flatMap((group) => group.models ?? [])
  }

  function findModel(repo) {
    return allModels().find((model) => model.id === repo)
  }

  function activeDownload(repo) {
    return state.downloads.find((entry) => entry.repo === repo && entry.status === 'downloading')
  }

  function renderModel(model) {
    const installed = typeof model.installed === 'string' && model.installed.length > 0
    const verdict = installed ? 'installed' : VERDICTS.has(model.verdict) ? model.verdict : 'yellow'
    const grade = model.grade ?? {}
    const gradeScore = finiteNumber(grade.score)
    const canInstall = Array.isArray(model.formats) && model.formats.includes('gguf')
    const downloading = Boolean(activeDownload(model.id))
    const confirming = state.confirmRepo === model.id
    const busy = state.mutatingRepo === model.id
    const repo = escapeHtml(model.id)
    let actions
    if (installed) {
      actions = confirming
        ? `<button class="button button-danger" type="button" data-action="remove" data-repo="${repo}" ${busy ? 'disabled' : ''}>${busy ? 'Removing…' : 'Confirm remove'}</button><button class="button button-quiet" type="button" data-action="cancel-remove" data-repo="${repo}" ${busy ? 'disabled' : ''}>Cancel</button>`
        : `<button class="button button-quiet" type="button" data-action="remove" data-repo="${repo}" ${busy || downloading ? 'disabled' : ''}>Remove</button>`
    } else {
      actions = `<button class="button button-secondary" type="button" data-action="install" data-repo="${repo}" ${!canInstall || downloading || busy ? 'disabled' : ''} title="${canInstall ? 'Choose a quantization and install locally' : 'This model is not published as GGUF'}">${downloading ? 'Downloading…' : canInstall ? 'Install' : 'Not installable'}</button>`
    }
    return `<article class="model-row">
      <span class="verdict ${verdict}">${escapeHtml(verdict)}</span>
      <div class="model-copy">
        <strong class="model-name" title="${repo}">${escapeHtml(model.label || model.id)}</strong>
        <div class="model-meta"><span>${escapeHtml(model.author)}</span><span>${escapeHtml(modelParams(model))}</span><span>${escapeHtml(model.quantLabel ?? 'default quant')}</span><span>${escapeHtml(formatBytes(model.runtimeRamBytes))} RAM</span></div>
        <p class="model-reason">${escapeHtml(model.reason ?? grade.bottleneck?.message ?? '')}</p>
      </div>
      <div class="model-grade ${scoreClass(gradeScore)}" title="${escapeHtml(grade.bottleneck?.message ?? '')}"><strong>${escapeHtml(grade.letter ?? '—')}</strong><span>${gradeScore === null ? 'unrated' : `${Math.round(gradeScore)} / 100`}</span></div>
      <div class="model-actions">${installed ? `<span class="installed-label">${escapeHtml(model.installed)}<span>${escapeHtml(model.installedRuntime ?? 'local')}</span></span>` : ''}${actions}</div>
    </article>`
  }

  function renderGroups() {
    const result = state.result
    const resultError = result?.error
    ui.catalogError.hidden = !resultError && !state.catalogError
    ui.catalogErrorText.textContent = state.catalogError ?? resultError ?? ''
    ui.resultSummary.textContent = state.loading
      ? 'Scoring models…'
      : result
        ? `${state.mode === 'live' ? 'Live Hugging Face' : 'Catalog'} · ${result.total ?? 0} models${relativeTime(result.fetchedAt) ? ` · ${relativeTime(result.fetchedAt)}` : ''}`
        : 'No catalog loaded'
    ui.groups.setAttribute('aria-busy', String(state.loading))
    if (state.loading && !result) {
      ui.groups.innerHTML = '<div class="empty-state"><span class="loading-bar" aria-hidden="true"></span><strong>Scoring the catalog</strong><p>Comparing real model sizes with this machine.</p></div>'
      return
    }
    const groups = visibleGroups(result)
    if (!groups.length) {
      ui.groups.innerHTML = `<div class="empty-state"><strong>${resultError ? 'The catalog is unavailable' : 'No models match this view'}</strong><p>${resultError ? escapeHtml(resultError) : 'Clear the search, switch scenarios, or include models with no path to run here.'}</p></div>`
      return
    }
    ui.groups.innerHTML = groups.map((group) => `<section class="model-group">
      <header class="group-heading"><div class="group-title"><span class="group-icon" aria-hidden="true">${escapeHtml(group.icon)}</span><h3>${escapeHtml(group.label)}</h3></div><span class="group-count">${group.models.length} models</span></header>
      ${group.models.map(renderModel).join('')}
    </section>`).join('')
  }

  function renderDownloads() {
    const hasContent = state.downloads.length > 0 || Boolean(state.progressError)
    ui.downloadsPanel.hidden = !hasContent
    if (!hasContent) return
    const rows = state.downloads.slice(-8).reverse().map((entry) => {
      const status = DOWNLOAD_STATUSES.has(entry.status) ? entry.status : 'error'
      const percent = status === 'done' ? 100 : clampedScore(entry.percent)
      const received = formatBytes(entry.receivedBytes)
      const total = entry.totalBytes === null ? 'size unknown' : formatBytes(entry.totalBytes)
      const file = text(entry.file, entry.repo)
      return `<div class="download-row ${status}">
        <div class="download-top"><strong class="download-name" title="${escapeHtml(entry.repo)}">${escapeHtml(file)}</strong><span class="download-status ${status}">${escapeHtml(status)}${status === 'downloading' && entry.percent !== null ? ` · ${Math.round(entry.percent)}%` : ''}</span></div>
        <div class="download-track" role="progressbar" aria-label="${escapeHtml(entry.repo)} download" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(percent)}"><div class="download-fill" style="width:${percent}%"></div></div>
        <div class="download-meta"><span>${escapeHtml(received)} / ${escapeHtml(total)}</span><span>${escapeHtml(entry.runtime)}</span></div>
        ${entry.error ? `<p class="download-error">${escapeHtml(entry.error)}</p>` : ''}
        ${status === 'downloading' ? '<div class="download-actions"><button class="button button-quiet" type="button" data-action="cancel-download" data-repo="' + escapeHtml(entry.repo) + '">Cancel download</button></div>' : ''}
      </div>`
    }).join('')
    ui.downloadsList.innerHTML = state.progressError
      ? `<p class="download-error">${escapeHtml(state.progressError)}</p>${rows}`
      : rows
  }

  function renderInstall() {
    const install = state.install
    if (!install || !ui.installDialog.open) return
    const model = install.model
    const quants = Array.isArray(install.quants) ? install.quants : []
    const canInstall = Array.isArray(model.formats) && model.formats.includes('gguf')
    ui.installContent.innerHTML = `<form id="install-form">
      <header class="install-head"><div><p class="eyebrow">Install locally</p><h2 id="install-title">${escapeHtml(model.label || model.id)}</h2><p>${escapeHtml(model.id)}</p></div><button class="icon-button" type="button" data-action="close-install" aria-label="Close install dialog" ${install.busy ? 'disabled' : ''}>×</button></header>
      <div class="install-body">
        ${install.error ? `<p class="install-error">${escapeHtml(install.error)}</p>` : ''}
        <div class="field-label"><span>Quantization</span>${install.loading ? '<p class="field-hint">Reading available GGUF files…</p>' : quants.length ? `<div class="quant-grid">${quants.map((entry) => `<button class="quant-option" type="button" data-action="quant" data-quant="${escapeHtml(entry.quant ?? '')}" aria-pressed="${String(install.selectedQuant === entry.quant)}"><strong>${escapeHtml(entry.quant ?? 'default')}</strong><span>${escapeHtml(formatBytes(entry.sizeBytes))} · ${escapeHtml(entry.filename)}</span></button>`).join('')}</div>` : '<p class="field-hint">No quantization list was returned. The catalog default will be used.</p>'}</div>
        <label class="field-label"><span>GPU layers to offload (optional)</span><input class="number-input" name="offload" type="number" min="0" max="1024" step="1" inputmode="numeric" value="${escapeHtml(install.offload)}" placeholder="0 = let the runtime decide" ${install.busy ? 'disabled' : ''}><span class="field-hint">Use a whole number from 0 to 1024. Leave blank for the runtime default.</span></label>
        ${install.output ? `<pre class="install-output">${escapeHtml(install.output)}</pre>` : ''}
      </div>
      <footer class="install-footer"><span class="install-footer-note">Download starts only after you confirm.</span><div class="install-footer-actions"><button class="button button-quiet" type="button" data-action="close-install" ${install.busy ? 'disabled' : ''}>Cancel</button><button class="button button-primary" type="submit" ${install.busy || install.loading || !canInstall ? 'disabled' : ''}>${install.busy ? 'Installing…' : 'Install model'}</button></div></footer>
    </form>`
  }

  function renderAll() {
    renderError()
    renderNotice()
    renderConnection()
    renderMachine()
    renderFilters()
    renderGroups()
    renderDownloads()
    renderInstall()
  }

  async function refreshDownloads() {
    if (polling) return
    polling = true
    try {
      const result = await request(control, 'progress')
      state.downloads = Array.isArray(result?.downloads) ? result.downloads : []
      state.progressError = null
    } catch (cause) {
      state.progressError = errorMessage(cause)
    } finally {
      polling = false
      renderDownloads()
    }
  }

  async function loadModels({ live = state.mode === 'live' } = {}) {
    const generation = ++state.queryGeneration
    state.mode = live ? 'live' : 'catalog'
    state.loading = true
    state.catalogError = null
    renderFilters()
    renderGroups()
    try {
      const input = live
        ? { query: state.search, scenario: state.scenario }
        : { scenario: state.scenario, search: state.search, onlyReachable: !state.showUnreachable }
      const result = await request(control, live ? 'search' : 'score', input)
      if (generation !== state.queryGeneration) return
      state.result = result
      if (result?.machine) state.status = { ...result.machine, grade: result.machineGrade }
    } catch (cause) {
      if (generation !== state.queryGeneration) return
      state.catalogError = errorMessage(cause)
      showError(cause)
    } finally {
      if (generation === state.queryGeneration) {
        state.loading = false
        renderAll()
      }
    }
  }

  async function refreshAll() {
    if (state.refreshing) return
    state.refreshing = true
    state.error = null
    renderAll()
    try {
      await request(control, 'refresh')
      const status = await request(control, 'status')
      state.status = status
      await loadModels()
      await refreshDownloads()
      showNotice('Machine profile and model catalog refreshed.')
    } catch (cause) {
      showError(cause)
    } finally {
      state.refreshing = false
      renderAll()
    }
  }

  async function openInstall(repo) {
    const model = findModel(repo)
    if (!model || model.installed || !model.formats?.includes('gguf')) return
    const install = {
      model,
      quants: [],
      selectedQuant: model.quantLabel ?? null,
      offload: '',
      loading: true,
      busy: false,
      error: null,
      output: ''
    }
    state.install = install
    renderInstall()
    ui.installDialog.showModal()
    try {
      const result = await request(control, 'quants', { repo: model.id })
      if (state.install !== install || !ui.installDialog.open) return
      install.quants = Array.isArray(result?.quants) ? result.quants : []
      install.error = result?.error ?? null
      if (install.selectedQuant === null) {
        install.selectedQuant = install.quants.find((entry) => entry.quant === model.quantLabel)?.quant ?? install.quants[0]?.quant ?? null
      }
    } catch (cause) {
      if (state.install === install && ui.installDialog.open) install.error = errorMessage(cause)
    } finally {
      if (state.install === install && ui.installDialog.open) {
        install.loading = false
        renderInstall()
      }
    }
  }

  async function confirmInstall(event) {
    event.preventDefault()
    const install = state.install
    if (!install || install.busy) return
    const rawOffload = new FormData(event.currentTarget).get('offload')
    const offload = String(rawOffload ?? '').trim() === '' ? null : Number(rawOffload)
    try {
      const input = installInput(install.model.id, install.selectedQuant, offload)
      install.busy = true
      install.error = null
      renderInstall()
      const result = await request(control, 'install', input)
      if (state.install !== install || !ui.installDialog.open) {
        await Promise.all([loadModels(), refreshDownloads()])
        return
      }
      install.output = text(result?.output)
      if (!result?.ok) throw new Error(text(result?.message, 'The model install failed.'))
      state.install = null
      ui.installDialog.close()
      showNotice(`${text(result.modelName, install.model.label)} is ready to run.`)
      await Promise.all([loadModels(), refreshDownloads()])
    } catch (cause) {
      if (state.install === install && ui.installDialog.open) {
        install.error = errorMessage(cause)
        install.busy = false
        renderInstall()
      }
    }
  }

  async function confirmRemove(repo) {
    const model = findModel(repo)
    if (!model?.installed || state.mutatingRepo) return
    state.mutatingRepo = repo
    renderGroups()
    try {
      const result = await request(control, 'remove', removeInput(model))
      if (!result?.ok) throw new Error(text(result?.message, 'The model could not be removed.'))
      state.confirmRepo = null
      showNotice(text(result.message, 'Model removed.'))
      await Promise.all([loadModels(), refreshDownloads()])
    } catch (cause) {
      showError(cause)
    } finally {
      state.mutatingRepo = null
      renderGroups()
    }
  }

  async function cancelDownload(repo) {
    try {
      const result = await request(control, 'cancel', { repo })
      showNotice(text(result?.message, 'Download cancellation requested.'))
      await refreshDownloads()
    } catch (cause) {
      showError(cause)
    }
  }

  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]')
    if (!button || button.disabled) return
    const action = button.dataset.action
    const repo = button.dataset.repo
    if (action === 'refresh') void refreshAll()
    else if (action === 'retry') void refreshAll()
    else if (action === 'dismiss-notice') {
      state.notice = null
      renderNotice()
    } else if (action === 'scenario' && ['now', 'total'].includes(button.dataset.scenario)) {
      if (state.scenario === button.dataset.scenario) return
      state.scenario = button.dataset.scenario
      state.confirmRepo = null
      renderFilters()
      void loadModels()
    } else if (action === 'catalog') void loadModels({ live: false })
    else if (action === 'install') void openInstall(repo)
    else if (action === 'remove') {
      if (state.confirmRepo === repo) void confirmRemove(repo)
      else {
        state.confirmRepo = repo
        renderGroups()
      }
    } else if (action === 'cancel-remove') {
      state.confirmRepo = null
      renderGroups()
    } else if (action === 'cancel-download') void cancelDownload(repo)
    else if (action === 'close-install' && !state.install?.busy) ui.installDialog.close()
    else if (action === 'quant' && state.install) {
      state.install.selectedQuant = button.dataset.quant || null
      renderInstall()
    }
  })

  ui.filterForm.addEventListener('submit', (event) => {
    event.preventDefault()
    state.search = ui.search.value.trim()
    void loadModels({ live: true })
  })
  ui.search.addEventListener('input', () => {
    clearTimeout(searchTimer)
    if (state.mode === 'live') return
    searchTimer = setTimeout(() => {
      state.search = ui.search.value.trim()
      void loadModels({ live: false })
    }, 350)
  })
  ui.showUnreachable.addEventListener('change', () => {
    state.showUnreachable = ui.showUnreachable.checked
    void loadModels()
  })
  ui.installContent.addEventListener('submit', (event) => {
    if (event.target.id === 'install-form') void confirmInstall(event)
  })
  ui.installDialog.addEventListener('close', () => {
    if (!ui.installDialog.open) state.install = null
  })
  window.addEventListener('beforeunload', () => {
    clearTimeout(searchTimer)
    clearTimeout(noticeTimer)
  })

  renderAll()
  try {
    const status = await request(control, 'status')
    state.status = status
    state.error = null
    renderAll()
    await Promise.all([loadModels({ live: false }), refreshDownloads()])
  } catch (cause) {
    showError(cause)
  }
  setInterval(() => {
    if (!document.hidden) void refreshDownloads()
  }, 3000)
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  void initialize()
}
