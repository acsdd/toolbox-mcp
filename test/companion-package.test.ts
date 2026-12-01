import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'
import { parseRegistry, resolveModule, verifyTwidget, type TrustedKey } from '@toolbox/widgets'

const script = fileURLToPath(new URL('../scripts/pack-companion.mjs', import.meta.url))
const verifyScript = fileURLToPath(new URL('../scripts/verify-companion.mjs', import.meta.url))
const createdAt = '2026-11-29T00:00:00.000Z'
const roots: string[] = []
let fixture = ''

before(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'toolbox-companion-package-'))
  roots.push(fixture)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const keyId = 'companion-package-test-key'
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  const source = join(fixture, 'source')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, 'index.html'), '<!doctype html><title>Model Farm</title>\n')
  await writeFile(join(source, 'index.js'), 'export const ready = true\n')
  await writeFile(join(source, 'styles.css'), 'body { color: #111; }\n')
  await writeFile(join(fixture, 'private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  await writeFile(join(fixture, 'trust.json'), JSON.stringify({
    algorithm: 'ed25519',
    keyId,
    spkiSha256,
    publicKeyPem,
    createdAt,
    usage: ['toolbox-widget']
  }, null, 2))
  await writeFile(join(fixture, 'metadata.json'), JSON.stringify({
    id: 'modelfarm',
    name: 'Model Farm',
    version: '0.2.0',
    entry: { html: 'index.html', js: 'index.js', css: 'styles.css' },
    requirements: {
      application: 'toolbox-desktop',
      minVersion: '0.10.0',
      capabilities: ['toolbox-control']
    },
    createdAt
  }, null, 2))
})

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface FixtureOptions {
  trustAnchor?: string
  output?: string
  metadataOutput?: string
}

function run(options: FixtureOptions = {}) {
  const output = options.output ?? join(fixture, 'modelfarm.twidget')
  const metadataOutput = options.metadataOutput ?? join(fixture, 'artifact.json')
  const result = spawnSync(process.execPath, [
    script,
    '--source', join(fixture, 'source'),
    '--metadata', join(fixture, 'metadata.json'),
    '--key', join(fixture, 'private.pem'),
    '--trust-anchor', options.trustAnchor ?? join(fixture, 'trust.json'),
    '--output', output,
    '--metadata-output', metadataOutput
  ], { encoding: 'utf8' })
  return { ...result, output, metadataOutput }
}

describe('companion packaging', () => {
  it('produces deterministic signed bytes and exact registry metadata', async () => {
    const first = run({ output: join(fixture, 'first.twidget'), metadataOutput: join(fixture, 'first.json') })
    const second = run({ output: join(fixture, 'second.twidget'), metadataOutput: join(fixture, 'second.json') })

    assert.equal(first.status, 0, first.stderr || first.stdout)
    assert.equal(second.status, 0, second.stderr || second.stdout)
    assert.doesNotMatch(`${first.stdout}\n${first.stderr}`, /PRIVATE KEY/)
    assert.deepEqual(new Uint8Array(await readFile(first.output)), new Uint8Array(await readFile(second.output)))

    const anchor = JSON.parse(await readFile(join(fixture, 'trust.json'), 'utf8')) as TrustedKey
    const bytes = new Uint8Array(await readFile(first.output))
    const verified = verifyTwidget(bytes, {
      trustedKeys: [anchor],
      clock: () => new Date(createdAt),
      expected: {
        id: 'modelfarm',
        version: '0.2.0',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        compressedBytes: bytes.byteLength
      }
    })
    assert.equal(verified.manifest.createdAt, createdAt)
    assert.deepEqual(verified.files.map((file) => file.path), ['index.html', 'index.js', 'styles.css'])

    const artifact = JSON.parse(await readFile(first.metadataOutput, 'utf8')) as Record<string, unknown>
    assert.equal(artifact.format, 'toolbox-widget')
    assert.equal(artifact.version, 1)
    assert.equal(artifact.sha256, verified.sha256)
    assert.equal(artifact.compressedBytes, verified.compressedBytes)
    assert.equal(artifact.uncompressedBytes, verified.uncompressedBytes)
    assert.deepEqual(artifact.signature, verified.signature)
    assert.deepEqual(artifact, JSON.parse(await readFile(second.metadataOutput, 'utf8')))
  })

  it('binds the shipped marketplace entry to the published signed companion', async () => {
    const artifact = JSON.parse(await readFile(new URL('../companion/modelfarm.artifact.json', import.meta.url), 'utf8'))
    const registry = parseRegistry(JSON.parse(await readFile(new URL('../../toolbox-widgets/registry.json', import.meta.url), 'utf8')))
    const module = resolveModule(registry.modules, 'llamafarm')
    assert.ok(module?.artifact, 'the shipped Model Farm entry declares signed artifact metadata')
    assert.equal(module.id, 'modelfarm')
    assert.equal(module.version, '0.2.0')
    assert.deepEqual(module.artifact, {
      format: artifact.format,
      version: artifact.version,
      sha256: artifact.sha256,
      compressedBytes: artifact.compressedBytes,
      uncompressedBytes: artifact.uncompressedBytes,
      signature: {
        algorithm: artifact.signature.algorithm,
        keyId: artifact.signature.keyId,
        value: artifact.signature.value
      }
    })
    const bytes = new Uint8Array(await readFile(new URL('../companion/modelfarm.twidget', import.meta.url)))
    const anchor = JSON.parse(await readFile(new URL('../companion/trust-anchor.json', import.meta.url), 'utf8')) as TrustedKey
    const verified = verifyTwidget(bytes, {
      trustedKeys: [anchor],
      clock: () => new Date(createdAt),
      expected: {
        id: module.id,
        version: module.version,
        sha256: module.artifact.sha256,
        compressedBytes: module.artifact.compressedBytes,
        uncompressedBytes: module.artifact.uncompressedBytes
      }
    })
    assert.equal(verified.signature.value, module.artifact.signature.value)
  })

  it('verifies published companion bytes against their registry metadata', async () => {
    const packaged = run({ output: join(fixture, 'verified.twidget'), metadataOutput: join(fixture, 'verified.json') })
    assert.equal(packaged.status, 0, packaged.stderr || packaged.stdout)
    const result = spawnSync(process.execPath, [
      verifyScript,
      '--artifact', packaged.output,
      '--metadata', packaged.metadataOutput,
      '--trust-anchor', join(fixture, 'trust.json')
    ], { encoding: 'utf8' })

    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /COMPANION_VERIFIED=ok/)
  })

  it('fails without publishing when the private key does not match the trust anchor', async () => {
    const mismatched = JSON.parse(await readFile(join(fixture, 'trust.json'), 'utf8')) as Record<string, unknown>
    mismatched.spkiSha256 = '0'.repeat(64)
    const trustAnchor = join(fixture, 'mismatched-trust.json')
    await writeFile(trustAnchor, JSON.stringify(mismatched))

    const result = run({ trustAnchor, output: join(fixture, 'rejected.twidget'), metadataOutput: join(fixture, 'rejected.json') })

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /trust anchor|fingerprint|public key/i)
    await assert.rejects(readFile(result.output), { code: 'ENOENT' })
    await assert.rejects(readFile(result.metadataOutput), { code: 'ENOENT' })
  })
})
