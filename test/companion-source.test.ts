import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { escapeHtml, formatBytes, installInput, removeInput, request } from '../companion-src/files/index.js'

const COMPANION_SOURCE = fileURLToPath(new URL('../companion-src/files/index.js', import.meta.url))
const AUTO_START = `if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  void initialize()
}`

type Deferred<T> = {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

function model(id: string) {
  return { id, label: id, formats: ['gguf'], quantLabel: null, installed: null }
}

async function installHarness(call: (method: string, input: Record<string, unknown>) => Promise<unknown>) {
  const source = await readFile(COMPANION_SOURCE, 'utf8')
  assert.ok(source.includes(AUTO_START), 'the harness must disable only the automatic browser bootstrap')
  const elements = new Map<string, ReturnType<typeof element>>()
  const element = (id: string) => {
    const listeners = new Map<string, Array<() => void>>()
    return {
      id,
      innerHTML: '',
      textContent: '',
      className: '',
      hidden: false,
      open: false,
      value: '',
      checked: false,
      disabled: false,
      dataset: {} as Record<string, string>,
      classList: { toggle() {}, contains() { return false }, add() {}, remove() {} },
      setAttribute() {},
      querySelectorAll() { return [] },
      addEventListener(type: string, listener: () => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener])
      },
      appendChild(child: { innerHTML: string }) { this.innerHTML += child.innerHTML },
      showModal() { this.open = true },
      close() {
        if (!this.open) return
        this.open = false
        for (const listener of listeners.get('close') ?? []) listener()
      }
    }
  }
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, element(id))
    return elements.get(id)!
  }
  const bootstrap = '  renderAll()\n  try {\n    const status = await request(control, \'status\')'
  assert.ok(source.includes(bootstrap), 'the harness must expose functions from inside initialize')
  const instrumented = source
    .replace(AUTO_START, '')
    .replace(/^export /gm, '')
    .replace(bootstrap, '  globalThis.__companionTest = { openInstall, confirmInstall, state, ui }\n' + bootstrap)
  const context = {
    document: { getElementById: get, addEventListener() {} },
    window: {
      toolboxControl: { call: async (method: string, input: Record<string, unknown>) => ({ ok: true, value: await call(method, input) }) },
      addEventListener() {}
    },
    FormData: class { get() { return '' } },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {}
  }
  const client = runInNewContext(instrumented + '\n;void initialize();globalThis.__companionTest', context) as {
    openInstall(repo: string): Promise<void>
    confirmInstall(event: unknown): Promise<void>
    state: {
      result: unknown
      install: null | {
        model: { id: string }
        quants: Array<{ quant: string }>
        selectedQuant: string | null
        loading: boolean
        busy: boolean
        error: string | null
        output: string
      }
    }
    ui: { installDialog: ReturnType<typeof element> }
  }
  client.state.result = {
    total: 2,
    groups: [{ models: [model('acme/a-GGUF'), model('acme/b-GGUF')] }]
  }
  return client
}

function installEvent() {
  return { preventDefault() {}, currentTarget: {} }
}

test('companion control wrapper returns values and surfaces IPC failures', async () => {
  const calls: unknown[][] = []
  const control = {
    call: async (...args: unknown[]) => {
      calls.push(args)
      return { ok: true, value: { total: 3 } }
    }
  }
  assert.deepEqual(await request(control, 'score', { scenario: 'now' }), { total: 3 })
  assert.deepEqual(calls, [['score', { scenario: 'now' }]])

  await assert.rejects(() => request({
    call: async () => ({ ok: false, error: 'Toolbox MCP is unavailable' })
  }, 'status', {}), /Toolbox MCP is unavailable/)
})

test('companion install and remove inputs use canonical MCP field names', () => {
  assert.deepEqual(installInput('Qwen/Qwen2.5-7B-GGUF', 'Q4_K_M', 12), {
    repo: 'Qwen/Qwen2.5-7B-GGUF', quant: 'Q4_K_M', offload: 12
  })
  assert.deepEqual(installInput('Qwen/Qwen2.5-7B-GGUF', null, null), {
    repo: 'Qwen/Qwen2.5-7B-GGUF'
  })
  assert.throws(() => installInput('repo', null, -1), /offload/i)
  assert.throws(() => installInput('repo', null, 1.5), /offload/i)

  assert.deepEqual(removeInput({
    id: 'Qwen/Qwen2.5-7B-GGUF', installed: 'qwen2.5:7b', installedRuntime: 'ollama'
  }), { repo: 'Qwen/Qwen2.5-7B-GGUF', model: 'qwen2.5:7b', runtime: 'ollama' })
})

test('companion formatting escapes catalog text and formats binary sizes', () => {
  assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
  assert.equal(formatBytes(1024), '1 KiB')
  assert.equal(formatBytes(null), 'unknown')
})

test('a stale quantization response cannot overwrite a reopened install dialog', async () => {
  const replies: Deferred<unknown>[] = []
  const client = await installHarness(async (method) => {
    assert.equal(method, 'quants')
    const reply = deferred<unknown>()
    replies.push(reply)
    return reply.promise
  })

  const firstOpen = client.openInstall('acme/a-GGUF')
  assert.equal(replies.length, 1)
  client.ui.installDialog.close()
  const secondOpen = client.openInstall('acme/a-GGUF')
  assert.equal(replies.length, 2)

  replies[1]!.resolve({ quants: [{ quant: 'NEW' }] })
  await secondOpen
  const current = client.state.install
  assert.equal(current?.quants[0]?.quant, 'NEW')

  replies[0]!.resolve({ quants: [{ quant: 'OLD' }] })
  await firstOpen
  assert.equal(client.state.install, current)
  assert.equal(client.ui.installDialog.open, true)
  assert.equal(client.state.install?.quants[0]?.quant, 'NEW')
})

test('a stale successful install cannot close or modify a newer dialog', async () => {
  const installing = deferred<unknown>()
  const client = await installHarness(async (method) => {
    if (method === 'quants') return { quants: [] }
    if (method === 'install') return installing.promise
    if (method === 'score') return client.state.result
    if (method === 'progress') return { downloads: [] }
    throw new Error(`Unexpected control method: ${method}`)
  })

  await client.openInstall('acme/a-GGUF')
  const pending = client.confirmInstall(installEvent())
  client.ui.installDialog.close()
  await client.openInstall('acme/b-GGUF')
  const current = client.state.install
  assert.equal(current?.model.id, 'acme/b-GGUF')

  installing.resolve({ ok: true, output: 'downloaded', modelName: 'A' })
  await pending
  assert.equal(client.state.install, current)
  assert.equal(client.ui.installDialog.open, true)
  assert.equal(client.state.install?.busy, false)
  assert.equal(client.state.install?.error, null)
  assert.equal(client.state.install?.output, '')
})

test('a stale failed install cannot write an error into a newer dialog', async () => {
  const installing = deferred<unknown>()
  const client = await installHarness(async (method) => {
    if (method === 'quants') return { quants: [] }
    if (method === 'install') return installing.promise
    if (method === 'progress') return { downloads: [] }
    throw new Error(`Unexpected control method: ${method}`)
  })

  await client.openInstall('acme/a-GGUF')
  const pending = client.confirmInstall(installEvent())
  client.ui.installDialog.close()
  await client.openInstall('acme/b-GGUF')
  const current = client.state.install

  installing.reject(new Error('A failed after dismissal'))
  await pending
  assert.equal(client.state.install, current)
  assert.equal(client.ui.installDialog.open, true)
  assert.equal(client.state.install?.busy, false)
  assert.equal(client.state.install?.error, null)
})
