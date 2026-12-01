/** Verified companion artifacts staged for Toolbox Desktop to install and activate. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  verifyTwidget,
  type MarketplaceModule,
  type MarketplaceRequirements,
  type TwidgetVerifierOptions
} from '@toolbox/widgets'
import { configDir } from './config.js'

export interface MarketplaceHost {
  application: 'toolbox-desktop'
  version: string
  capabilities: readonly string[]
}

export interface StagedCompanion {
  id: string
  version: string
  sha256: string
  compressedBytes: number
  uncompressedBytes: number
  path: string
  stagingRoot: string
}

export interface CompanionStageOptions {
  module: MarketplaceModule
  host?: MarketplaceHost
  companionDirectory?: string
  companionStageDirectory?: string
  verifierOptions?: TwidgetVerifierOptions
}

const DEFAULT_COMPANION_DIRECTORY = fileURLToPath(new URL('../companion/', import.meta.url))
const COMPANION_REFERENCE = /^toolbox-mcp:([a-z0-9][a-z0-9.-]*\.twidget)$/
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const CAPABILITY_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function validateMarketplaceHost(value: unknown): MarketplaceHost {
  if (!isRecord(value) || value.application !== 'toolbox-desktop' ||
      typeof value.version !== 'string' || !VERSION_PATTERN.test(value.version) ||
      !Array.isArray(value.capabilities) || value.capabilities.length > 32 ||
      !value.capabilities.every((item) => typeof item === 'string' && CAPABILITY_PATTERN.test(item))) {
    throw new TypeError('A valid Toolbox Desktop host is required for companion staging.')
  }
  const capabilities = value.capabilities as string[]
  if (new Set(capabilities).size !== capabilities.length) {
    throw new TypeError('Toolbox Desktop host capabilities must be unique.')
  }
  return { application: 'toolbox-desktop', version: value.version, capabilities: [...capabilities] }
}

function versionCore(version: string): [number, number, number] {
  const parts = version.split(/[+-]/, 1)[0]!.split('.').map(Number)
  return [parts[0]!, parts[1]!, parts[2]!]
}

function compareVersions(left: string, right: string): number {
  const a = versionCore(left)
  const b = versionCore(right)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!
  }
  return 0
}

export function assertCompanionHost(requirements: MarketplaceRequirements, host?: MarketplaceHost): void {
  if (host === undefined) return
  const validatedHost = validateMarketplaceHost(host)
  const problems: string[] = []
  if (validatedHost.application !== requirements.application) {
    problems.push(`requires ${requirements.application}, not ${validatedHost.application}`)
  }
  if (compareVersions(validatedHost.version, requirements.minVersion) < 0) {
    problems.push(`requires version ${requirements.minVersion} or newer`)
  }
  if (requirements.maxVersion !== undefined && compareVersions(validatedHost.version, requirements.maxVersion) > 0) {
    problems.push(`supports versions through ${requirements.maxVersion}`)
  }
  const missingCapabilities = requirements.capabilities.filter((capability) => !validatedHost.capabilities.includes(capability))
  if (missingCapabilities.length > 0) problems.push(`requires capabilities: ${missingCapabilities.join(', ')}`)
  if (problems.length > 0) {
    throw new Error(`Toolbox Desktop cannot install this companion: ${problems.join('; ')}.`)
  }
}

function requirementsMatch(left: MarketplaceRequirements, right: MarketplaceRequirements): boolean {
  return left.application === right.application &&
    left.minVersion === right.minVersion &&
    left.maxVersion === right.maxVersion &&
    left.capabilities.length === right.capabilities.length &&
    [...left.capabilities].sort().every((capability, index) => capability === [...right.capabilities].sort()[index])
}

async function readBundledCompanion(reference: string, directory: string): Promise<Uint8Array> {
  const match = COMPANION_REFERENCE.exec(reference)
  if (match === null) {
    throw new Error('The bundled companion reference must name a .twidget inside toolbox-mcp.')
  }
  const fileName = match[1]!
  if (basename(fileName) !== fileName) throw new Error('The bundled companion reference is unsafe.')
  const path = join(directory, fileName)
  try {
    return new Uint8Array(await readFile(path))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`The bundled companion "${fileName}" was not found. Reinstall Model Farm and try again.`, { cause: error })
    }
    throw error
  }
}

async function stageVerifiedCompanion(
  bytes: Uint8Array,
  stageRoot: string,
  companion: StagedCompanion
): Promise<string> {
  const directory = join(stageRoot, companion.id)
  const fileName = `${companion.version}-${companion.sha256}.twidget`
  const target = join(directory, fileName)
  await mkdir(directory, { recursive: true })
  try {
    const existing = new Uint8Array(await readFile(target))
    if (createHash('sha256').update(existing).digest('hex') !== companion.sha256) {
      throw new Error('The staged companion failed its checksum re-check.')
    }
    return target
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temporary = join(directory, `.${fileName}.${randomUUID()}.tmp`)
  await writeFile(temporary, bytes, { flag: 'wx' })
  try {
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
  const staged = new Uint8Array(await readFile(target))
  if (createHash('sha256').update(staged).digest('hex') !== companion.sha256 || staged.byteLength !== bytes.byteLength) {
    throw new Error('The staged companion failed its checksum re-check.')
  }
  return target
}

/** Verify first, then stage opaque bytes. Desktop remains the only activation owner. */
export async function stageCompanion(options: CompanionStageOptions): Promise<StagedCompanion> {
  const module = options.module
  if (module.type !== 'widget' || module.artifact === undefined || module.requirements === undefined || module.source === undefined) {
    throw new Error('This module does not declare a complete companion artifact.')
  }
  assertCompanionHost(module.requirements, options.host)
  if (module.source.kind !== 'bundled-companion') {
    throw new Error('Registry-sourced companion downloads are not supported by this Model Farm build yet.')
  }
  const bytes = await readBundledCompanion(
    module.source.reference,
    options.companionDirectory ?? DEFAULT_COMPANION_DIRECTORY
  )
  const verified = verifyTwidget(bytes, {
    ...options.verifierOptions,
    expected: {
      id: module.id,
      version: module.version,
      sha256: module.artifact.sha256,
      compressedBytes: module.artifact.compressedBytes,
      uncompressedBytes: module.artifact.uncompressedBytes
    }
  })
  if (
    verified.signature.algorithm !== module.artifact.signature.algorithm ||
    verified.signature.keyId !== module.artifact.signature.keyId ||
    verified.signature.value !== module.artifact.signature.value
  ) {
    throw new Error('The companion signature does not match the registry entry.')
  }
  if (!requirementsMatch(module.requirements, verified.manifest.requirements)) {
    throw new Error('The signed companion requirements do not match the registry entry.')
  }
  const stagingRoot = resolve(options.companionStageDirectory ?? join(configDir(), 'companions'))
  const companion: StagedCompanion = {
    id: verified.manifest.id,
    version: verified.manifest.version,
    sha256: verified.sha256,
    compressedBytes: verified.compressedBytes,
    uncompressedBytes: verified.uncompressedBytes,
    path: '',
    stagingRoot
  }
  companion.path = await stageVerifiedCompanion(bytes, stagingRoot, companion)
  return companion
}
