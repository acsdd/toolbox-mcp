import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  createTwidgetManifest,
  createTwidgetSignatureDocument,
  packTwidget,
  twidgetSigningPayload,
  verifyTwidget,
  type FetchLike,
  type MarketplaceArtifact,
  type MarketplaceRequirements,
  type TrustedKey
} from '@toolbox/widgets'
import { createServices } from '../dist/services.js'

const CREATED_AT = '2026-11-29T00:00:00.000Z'
const REQUIREMENTS: MarketplaceRequirements = {
  application: 'toolbox-desktop',
  minVersion: '0.10.0',
  capabilities: ['toolbox-control']
}
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const trustedKey: TrustedKey = {
  keyId: 'companion-test-key',
  publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  spkiSha256: createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
}
const verifierOptions = { trustedKeys: [trustedKey], clock: () => new Date(CREATED_AT) }
const roots: string[] = []
let sequence = 0

before(async () => {
  roots.push(await mkdtemp(join(tmpdir(), 'toolbox-mcp-companion-')))
})

after(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
})

async function temporaryDirectory(label: string): Promise<string> {
  const root = join(roots[0]!, `${label}-${++sequence}`)
  await mkdir(root, { recursive: true })
  return root
}

function module(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'modelfarm',
    type: 'feature',
    name: 'Model Farm',
    description: 'Local model finder',
    version: '0.2.0',
    author: 'Toolbox',
    icon: '⌁',
    categories: ['ai'],
    tags: ['models'],
    homepage: 'https://example.com',
    credentialsRequired: true,
    aliases: ['llamafarm'],
    ...overrides
  }
}

function registryFetch(entry: Record<string, unknown>): FetchLike {
  return (async (input: string | URL) => {
    if (String(input).includes('registry.json')) {
      return new Response(JSON.stringify({
        format: 'toolbox-marketplace',
        formatVersion: 1,
        updated: CREATED_AT,
        modules: [entry]
      }), { status: 200 })
    }
    return new Response('[]', { status: 200 })
  }) as FetchLike
}

type ServiceOptions = Parameters<typeof createServices>[0]

async function servicesFor(entry: Record<string, unknown>, options: ServiceOptions = {}) {
  const home = await temporaryDirectory('home')
  const previousHome = process.env.TOOLBOX_MCP_HOME
  process.env.TOOLBOX_MCP_HOME = home
  let services: ReturnType<typeof createServices>
  try {
    services = createServices({
      ...options,
      fetchImpl: options.fetchImpl ?? registryFetch(entry),
      saveSettingsImpl: options.saveSettingsImpl ?? (async () => {}),
      homeDir: home
    })
    await services.init()
  } finally {
    if (previousHome === undefined) delete process.env.TOOLBOX_MCP_HOME
    else process.env.TOOLBOX_MCP_HOME = previousHome
  }
  return services
}

function artifact(id = 'modelfarm', version = '0.2.0'): Uint8Array {
  const files = [
    { path: 'index.html', data: new TextEncoder().encode('<!doctype html><title>Model Farm</title>') },
    { path: 'index.js', data: new TextEncoder().encode('export const ready = true\n') },
    { path: 'styles.css', data: new TextEncoder().encode('body { color: #111; }\n') }
  ]
  const manifest = createTwidgetManifest({
    id,
    name: 'Model Farm',
    version,
    entry: { html: 'index.html', js: 'index.js', css: 'styles.css' },
    requirements: REQUIREMENTS,
    files,
    createdAt: CREATED_AT,
    keyId: trustedKey.keyId
  })
  const signature = createTwidgetSignatureDocument(
    manifest,
    new Uint8Array(sign(null, twidgetSigningPayload(manifest), privateKey))
  )
  return packTwidget(manifest, signature, files)
}

function metadata(bytes: Uint8Array, verifiedBytes = bytes): MarketplaceArtifact {
  const verified = verifyTwidget(verifiedBytes, verifierOptions)
  return {
    format: 'toolbox-widget',
    version: 1,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    compressedBytes: verifiedBytes.byteLength,
    uncompressedBytes: verified.uncompressedBytes,
    signature: { ...verified.signature }
  }
}

async function companionFixture(options: { bytes?: Uint8Array; declaredBytes?: Uint8Array; artifact?: MarketplaceArtifact } = {}) {
  const bytes = options.bytes ?? artifact()
  const declaredBytes = options.declaredBytes ?? bytes
  const companionDirectory = await temporaryDirectory('bundle')
  const companionStageDirectory = await temporaryDirectory('stage')
  await writeFile(join(companionDirectory, 'modelfarm.twidget'), bytes)
  const entry = module({
    type: 'widget',
    credentialsRequired: false,
    requirements: REQUIREMENTS,
    source: { kind: 'bundled-companion', reference: 'toolbox-mcp:modelfarm.twidget' },
    activationPolicy: 'explicit',
    artifact: options.artifact ?? metadata(bytes, declaredBytes)
  })
  return { bytes, companionDirectory, companionStageDirectory, entry }
}

function companionOptions(paths: { companionDirectory: string; companionStageDirectory: string }): ServiceOptions {
  return {
    ...paths,
    companionVerifierOptions: verifierOptions
  }
}

describe('marketplace companion installation', () => {
  it('resolves the llamafarm alias to the canonical modelfarm module', async () => {
    const services = await servicesFor(module())

    const result = await services.marketplaceInstall('llamafarm')

    assert.deepEqual(result.installed.filter((id) => id === 'modelfarm' || id === 'llamafarm'), ['modelfarm'])
    assert.equal(services.installedWidgets().includes('llamafarm'), false)
  })

  it('stages a verified companion for Desktop without claiming installation or activation', async () => {
    const fixture = await companionFixture()
    const services = await servicesFor(fixture.entry, companionOptions(fixture))

    const result = await services.marketplaceInstall('llamafarm')

    assert.equal(result.moduleId, 'modelfarm')
    assert.equal(result.status, 'ready-for-desktop')
    assert.equal(result.desktopActionRequired, true)
    assert.deepEqual(result.applied, [])
    assert.equal(result.installed.includes('modelfarm'), false)
    assert.ok(result.companion)
    assert.equal(result.companion.id, 'modelfarm')
    assert.equal(result.companion.version, '0.2.0')
    assert.equal(result.companion.sha256, createHash('sha256').update(fixture.bytes).digest('hex'))
    assert.equal(result.companion.stagingRoot, fixture.companionStageDirectory)
    assert.deepEqual(new Uint8Array(await readFile(result.companion.path)), fixture.bytes)
    assert.deepEqual(await readdir(join(fixture.companionStageDirectory, 'modelfarm')), ['0.2.0-A.twidget'.replace('A', result.companion.sha256)])
    assert.equal(services.installedWidgets().includes('modelfarm'), false)
    assert.equal((await services.marketplaceList()).modules[0]?.installed, false)
    assert.match(result.note ?? '', /Desktop.*install.*activat/i)
  })

  it('rejects a companion whose declared host version or capabilities are unavailable', async () => {
    const fixture = await companionFixture()
    const services = await servicesFor(fixture.entry, {
      ...companionOptions(fixture),
      marketplaceHost: { application: 'toolbox-desktop', version: '0.9.3', capabilities: [] }
    } as ServiceOptions)

    await assert.rejects(() => services.marketplaceInstall('modelfarm'), /0\.10\.0.*toolbox-control/i)

    assert.equal(services.installedWidgets().includes('modelfarm'), false)
    assert.deepEqual(await readdir(fixture.companionStageDirectory), [])
  })

  it('uses the requesting Desktop host for per-request companion gating', async () => {
    const fixture = await companionFixture()
    const services = await servicesFor(fixture.entry, companionOptions(fixture))

    await assert.rejects(
      () => services.marketplaceInstall('llamafarm', {
        application: 'toolbox-desktop', version: '0.9.3', capabilities: []
      }),
      /0\.10\.0.*toolbox-control/i
    )
    assert.deepEqual(await readdir(fixture.companionStageDirectory), [])

    const result = await services.marketplaceInstall('llamafarm', {
      application: 'toolbox-desktop', version: '0.10.0', capabilities: ['toolbox-control']
    })
    assert.equal(result.moduleId, 'modelfarm')
    assert.equal(result.status, 'ready-for-desktop')
    assert.equal(result.companion?.id, 'modelfarm')
  })

  it('never marks a companion installed when its bundled bytes are missing', async () => {
    const fixture = await companionFixture()
    await rm(join(fixture.companionDirectory, 'modelfarm.twidget'))
    const services = await servicesFor(fixture.entry, companionOptions(fixture))

    await assert.rejects(() => services.marketplaceInstall('modelfarm'), /companion.*not found|ENOENT/i)

    assert.equal(services.installedWidgets().includes('modelfarm'), false)
    assert.deepEqual(await readdir(fixture.companionStageDirectory), [])
  })

  for (const [label, mutate] of [
    ['hash', (value: MarketplaceArtifact) => ({ ...value, sha256: '0'.repeat(64) })],
    ['compressed size', (value: MarketplaceArtifact) => ({ ...value, compressedBytes: value.compressedBytes + 1 })],
    ['signature', (value: MarketplaceArtifact) => ({ ...value, signature: { ...value.signature, value: Buffer.alloc(64).toString('base64') } })]
  ] as const) {
    it(`rejects a companion with mismatched registry ${label} metadata`, async () => {
      const bytes = artifact()
      const declared = mutate(metadata(bytes))
      const fixture = await companionFixture({ bytes, artifact: declared })
      const services = await servicesFor(fixture.entry, companionOptions(fixture))

      await assert.rejects(() => services.marketplaceInstall('modelfarm'), /hash|size|signature|SHA/i)

      assert.equal(services.installedWidgets().includes('modelfarm'), false)
      assert.deepEqual(await readdir(fixture.companionStageDirectory), [])
    })
  }

  for (const [label, id, version, pattern] of [
    ['id', 'other-widget', '0.2.0', /id/i],
    ['version', 'modelfarm', '9.9.9', /version/i]
  ] as const) {
    it(`rejects a companion whose signed ${label} disagrees with the registry`, async () => {
      const fixture = await companionFixture({ bytes: artifact(id, version) })
      const services = await servicesFor(fixture.entry, companionOptions(fixture))

      await assert.rejects(() => services.marketplaceInstall('modelfarm'), pattern)

      assert.equal(services.installedWidgets().includes('modelfarm'), false)
      assert.deepEqual(await readdir(fixture.companionStageDirectory), [])
    })
  }

  it('rejects tampered companion bytes before creating staged output', async () => {
    const bytes = artifact()
    const tampered = bytes.slice()
    tampered[tampered.length - 1] ^= 1
    const fixture = await companionFixture({ bytes: tampered, declaredBytes: bytes })
    const services = await servicesFor(fixture.entry, companionOptions(fixture))

    await assert.rejects(() => services.marketplaceInstall('modelfarm'), /hash|archive|signature/i)

    assert.equal(services.installedWidgets().includes('modelfarm'), false)
    assert.deepEqual(await readdir(fixture.companionStageDirectory), [])
  })

  it('serializes alias uninstall and canonical install on the same lifecycle queue', async () => {
    const firstSaveStarted = deferred()
    const releaseFirstSave = deferred()
    let saves = 0
    let activeSaves = 0
    let maxActiveSaves = 0
    const services = await servicesFor(module(), {
      saveSettingsImpl: async () => {
        activeSaves++
        maxActiveSaves = Math.max(maxActiveSaves, activeSaves)
        if (++saves === 1) {
          firstSaveStarted.resolve()
          await releaseFirstSave.promise
        }
        activeSaves--
      }
    })

    const uninstall = services.marketplaceUninstall('llamafarm')
    await firstSaveStarted.promise
    const install = services.marketplaceInstall('modelfarm')
    await new Promise<void>((resolve) => setImmediate(resolve))
    releaseFirstSave.resolve()
    await Promise.all([uninstall, install])

    assert.equal(maxActiveSaves, 1)
    assert.equal(saves, 2)
    assert.equal(services.installedWidgets().includes('modelfarm'), true)
    assert.equal(services.installedWidgets().includes('llamafarm'), false)
  })
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
