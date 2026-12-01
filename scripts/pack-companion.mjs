/* Deterministically package and sign the bundled Model Farm companion. */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createTwidgetManifest,
  createTwidgetSignatureDocument,
  packTwidget,
  twidgetSigningPayload,
  verifyTwidget
} from '@toolbox/widgets'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const options = {
  source: join(root, 'companion-src/files'),
  metadata: join(root, 'companion-src/twidget.json'),
  key: process.env.TOOLBOX_WIDGET_PRIVATE_KEY_PATH ?? '',
  trustAnchor: process.env.TOOLBOX_WIDGET_TRUST_ANCHOR ?? '',
  output: join(root, 'companion/modelfarm.twidget'),
  metadataOutput: join(root, 'companion/modelfarm.artifact.json')
}

for (let index = 2; index < process.argv.length; index += 1) {
  const flag = process.argv[index]
  const value = process.argv[index + 1]
  if (!['--source', '--metadata', '--key', '--trust-anchor', '--output', '--metadata-output'].includes(flag)) {
    throw new Error(`Unknown argument: ${flag}`)
  }
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value.`)
  const name = flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
  options[name] = resolve(value)
  index += 1
}

if (!options.key) throw new Error('Set --key or TOOLBOX_WIDGET_PRIVATE_KEY_PATH to the Ed25519 private key path.')
if (!options.trustAnchor) throw new Error('Set --trust-anchor or TOOLBOX_WIDGET_TRUST_ANCHOR to the public trust anchor JSON.')

const [metadata, privatePem, anchor] = await Promise.all([
  readFile(options.metadata, 'utf8').then(JSON.parse),
  readFile(options.key, 'utf8'),
  readFile(options.trustAnchor, 'utf8').then(JSON.parse)
])

if (anchor.algorithm !== 'ed25519' || typeof anchor.keyId !== 'string' || anchor.keyId.trim() === '') {
  throw new Error('The trust anchor must declare an Ed25519 keyId.')
}
if (typeof anchor.publicKeyPem !== 'string' || typeof (anchor.spkiSha256 ?? anchor.fingerprintSha256) !== 'string') {
  throw new Error('The trust anchor must include publicKeyPem and a public-key fingerprint.')
}
const anchorFingerprint = anchor.spkiSha256 ?? anchor.fingerprintSha256

const privateKey = createPrivateKey(privatePem)
if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The companion signing key must be Ed25519.')
const derivedPublic = createPublicKey(privateKey)
const anchorPublic = createPublicKey(anchor.publicKeyPem)
const derivedSpki = derivedPublic.export({ type: 'spki', format: 'der' })
const anchorSpki = anchorPublic.export({ type: 'spki', format: 'der' })
if (!derivedSpki.equals(anchorSpki)) throw new Error('The private key does not match the trust anchor public key.')
const fingerprint = createHash('sha256').update(derivedSpki).digest('hex')
if (fingerprint !== anchorFingerprint) throw new Error('The trust anchor public-key fingerprint does not match its PEM.')

async function collectFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))
  const files = []
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) throw new Error(`Companion sources must not contain symbolic links: ${path}`)
    if (entry.isDirectory()) {
      files.push(...await collectFiles(join(directory, entry.name), path))
    } else if (entry.isFile()) {
      files.push({ path, data: new Uint8Array(await readFile(join(directory, entry.name))) })
    } else {
      throw new Error(`Companion sources must contain only files and directories: ${path}`)
    }
  }
  return files
}

const files = (await collectFiles(options.source)).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
if (files.length === 0) throw new Error('The companion source directory is empty.')
const manifest = createTwidgetManifest({
  id: metadata.id,
  name: metadata.name,
  version: metadata.version,
  entry: metadata.entry,
  requirements: metadata.requirements,
  files,
  createdAt: metadata.createdAt,
  keyId: anchor.keyId
})
const signature = createTwidgetSignatureDocument(
  manifest,
  new Uint8Array(sign(null, twidgetSigningPayload(manifest), privateKey))
)
const bytes = packTwidget(manifest, signature, files)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const verified = verifyTwidget(bytes, {
  trustedKeys: [{
    keyId: anchor.keyId,
    publicKeyPem: anchor.publicKeyPem,
    spkiSha256: anchorFingerprint
  }],
  clock: () => new Date(manifest.createdAt),
  expected: {
    id: manifest.id,
    version: manifest.version,
    sha256,
    compressedBytes: bytes.byteLength
  }
})

const artifact = {
  format: 'toolbox-widget',
  version: 1,
  sha256: verified.sha256,
  compressedBytes: verified.compressedBytes,
  uncompressedBytes: verified.uncompressedBytes,
  signature: { ...verified.signature }
}

await mkdir(dirname(options.output), { recursive: true })
await mkdir(dirname(options.metadataOutput), { recursive: true })
await writeFile(options.output, bytes)
await writeFile(options.metadataOutput, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8')
console.log(`COMPANION=${options.output}`)
console.log(`COMPANION_METADATA=${options.metadataOutput}`)
console.log(`COMPANION_SHA256=${artifact.sha256}`)
console.log(`COMPANION_BYTES=${artifact.compressedBytes}`)
