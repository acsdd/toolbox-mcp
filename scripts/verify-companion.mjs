/* Verify a bundled companion against its public trust anchor and registry metadata. */
import { createHash, createPublicKey } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyTwidget } from '@toolbox/widgets'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const options = {
  artifact: join(root, 'companion/modelfarm.twidget'),
  metadata: join(root, 'companion/modelfarm.artifact.json'),
  trustAnchor: join(root, 'companion/trust-anchor.json'),
  id: 'modelfarm',
  version: '0.2.0'
}

for (let index = 2; index < process.argv.length; index += 1) {
  const flag = process.argv[index]
  const value = process.argv[index + 1]
  if (!['--artifact', '--metadata', '--trust-anchor', '--id', '--version'].includes(flag)) {
    throw new Error(`Unknown argument: ${flag}`)
  }
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value.`)
  const name = flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
  options[name] = name === 'id' || name === 'version' ? value : resolve(value)
  index += 1
}

const [bytes, metadata, anchor] = await Promise.all([
  readFile(options.artifact).then((value) => new Uint8Array(value)),
  readFile(options.metadata, 'utf8').then(JSON.parse),
  readFile(options.trustAnchor, 'utf8').then(JSON.parse)
])

if (metadata.format !== 'toolbox-widget' || metadata.version !== 1) {
  throw new Error('Unsupported companion artifact metadata format.')
}
if (anchor.algorithm !== 'ed25519' || typeof anchor.keyId !== 'string' || typeof anchor.publicKeyPem !== 'string') {
  throw new Error('The companion trust anchor is malformed.')
}
const fingerprint = anchor.spkiSha256 ?? anchor.fingerprintSha256
if (typeof fingerprint !== 'string') throw new Error('The companion trust anchor has no public-key fingerprint.')
const spki = createPublicKey(anchor.publicKeyPem).export({ type: 'spki', format: 'der' })
if (createHash('sha256').update(spki).digest('hex') !== fingerprint) {
  throw new Error('The companion trust anchor fingerprint does not match its public key.')
}

const sha256 = createHash('sha256').update(bytes).digest('hex')
const verified = verifyTwidget(bytes, {
  trustedKeys: [{
    keyId: anchor.keyId,
    publicKeyPem: anchor.publicKeyPem,
    spkiSha256: fingerprint
  }],
  expected: {
    id: options.id,
    version: options.version,
    sha256: metadata.sha256,
    compressedBytes: metadata.compressedBytes,
    uncompressedBytes: metadata.uncompressedBytes
  }
})
if (sha256 !== metadata.sha256) throw new Error('The companion SHA-256 does not match its metadata.')
if (
  verified.signature.algorithm !== metadata.signature?.algorithm ||
  verified.signature.keyId !== metadata.signature?.keyId ||
  verified.signature.value !== metadata.signature?.value
) {
  throw new Error('The companion signature does not match its metadata.')
}

console.log('COMPANION_VERIFIED=ok')
console.log(`COMPANION_ID=${verified.manifest.id}`)
console.log(`COMPANION_VERSION=${verified.manifest.version}`)
console.log(`COMPANION_SHA256=${verified.sha256}`)
console.log(`COMPANION_BYTES=${verified.compressedBytes}`)
