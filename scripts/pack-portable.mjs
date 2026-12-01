/* Local portable build using the sibling desktop app's installed Electron tools.
 * Usage: node scripts/pack-portable.mjs [desktop-toolchain-directory] [output-directory]
 */
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { writeChecksums } from './checksums.mjs'
import { portableModuleFilter } from './portable-modules.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const toolchain = resolve(process.argv[2] ?? join(root, '../toolbox-desktop'))
const output = resolve(process.argv[3] ?? join(root, 'dist'))
const widgets = await realpath(join(root, 'node_modules/@toolbox/widgets'))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const widgetManifest = JSON.parse(await readFile(join(widgets, 'package.json'), 'utf8'))
const electron = JSON.parse(await readFile(join(toolchain, 'node_modules/electron/package.json'), 'utf8'))

function run(script, args = [], cwd = root) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${script} exited with code ${result.status}`)
}

run(join(root, 'node_modules/typescript/bin/tsc'), ['-p', join(widgets, 'tsconfig.json')], widgets)
run(join(root, 'node_modules/typescript/bin/tsc'), ['-p', join(root, 'tsconfig.json')])
run(join(root, 'scripts/export-tool-contract.mjs'))
run(join(root, 'scripts/verify-companion.mjs'))

// Stage outside the workspace to avoid editor locks on Electron/ASAR files.
const stage = await mkdtemp(join(tmpdir(), 'modelfarm-portable-'))
const appDir = join(stage, 'app')
const buildDir = join(stage, 'release')
await mkdir(join(appDir, 'scripts'), { recursive: true })
await cp(join(root, 'dist'), join(appDir, 'dist'), {
  recursive: true,
  filter: (path) => {
    const rel = relative(join(root, 'dist'), path)
    // Never ship runtime data (the Electron profile) inside the bundle.
    if (rel === 'ModelFarm-data' || rel.startsWith(`ModelFarm-data${sep}`)) return false
    return !/\.(exe|map|ts)$/.test(path)
  }
})
await copyFile(join(root, 'scripts/desktop.cjs'), join(appDir, 'scripts/desktop.cjs'))
await copyFile(join(root, 'scripts/desktop-main.cjs'), join(appDir, 'scripts/desktop-main.cjs'))
await cp(join(root, 'companion'), join(appDir, 'companion'), { recursive: true })

async function copyModules(source, destination, excludedRoots = []) {
  await cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: portableModuleFilter(source, excludedRoots)
  })
}

await copyModules(join(root, 'node_modules'), join(appDir, 'node_modules'), [manifest.name, '@toolbox'])
const packagedWidgets = join(appDir, 'node_modules/@toolbox/widgets')
await mkdir(packagedWidgets, { recursive: true })
// Never follow the workspace link wholesale: only ship the widget runtime.
for (const entry of ['dist', 'package.json', 'LICENSE']) {
  await cp(join(widgets, entry), join(packagedWidgets, entry), { recursive: true })
}
await copyModules(join(widgets, 'node_modules'), join(packagedWidgets, 'node_modules'))

await writeFile(join(appDir, 'package.json'), JSON.stringify({
  name: 'toolbox-model-farm',
  productName: 'Model Farm',
  version: manifest.version,
  description: 'Portable Model Farm and Toolbox ops panel',
  author: 'Alpha Team',
  license: manifest.license,
  private: true,
  type: 'module',
  main: 'scripts/desktop.cjs',
  dependencies: { ...manifest.dependencies, '@toolbox/widgets': widgetManifest.version },
  build: {
    appId: 'com.alpha.toolbox.modelfarm',
    productName: 'Model Farm',
    electronVersion: electron.version,
    electronDist: join(toolchain, 'node_modules/electron/dist'),
    npmRebuild: false,
    asar: true,
    compression: 'maximum',
    directories: { output: buildDir },
    files: [
      'dist/**/*.js',
      'dist/tool-contract.json',
      'scripts/desktop.cjs',
      'scripts/desktop-main.cjs',
      'companion/**/*',
      'package.json'
    ],
    win: { icon: join(toolchain, 'build/icon.png'), target: [{ target: 'portable', arch: ['x64'] }, { target: 'nsis', arch: ['x64'] }] },
    portable: { artifactName: 'ModelFarm-Portable-${version}.${ext}' },
    nsis: {
      artifactName: 'ModelFarm-Setup-${version}.${ext}',
      // An assisted installer: the user picks the folder and can add the
      // shortcuts instead of a silent one-click install.
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true
    }
  }
}, null, 2))

console.log(`PACKAGE_STAGE=${stage}`)
run(join(toolchain, 'node_modules/electron-builder/cli.js'), [
  '--projectDir', appDir, '--win', 'portable', 'nsis', '--x64', '--publish', 'never'
], appDir)

await mkdir(output, { recursive: true })
// The portable app and the installer are both first-class release assets.
const artifacts = []
for (const artifactName of [
  `ModelFarm-Portable-${manifest.version}.exe`,
  `ModelFarm-Setup-${manifest.version}.exe`
]) {
  const artifactPath = join(output, artifactName)
  // A rebuild of the same version replaces the previous artifact.
  await rm(artifactPath, { force: true })
  await copyFile(join(buildDir, artifactName), artifactPath)
  artifacts.push(artifactPath)
  console.log(`ARTIFACT=${artifactPath}`)
}
// Published next to the executables so `sha256sum -c` works from the release page.
console.log(`CHECKSUMS=${await writeChecksums(artifacts, output)}`)
console.log(`UNPACKED_APP=${join(buildDir, 'win-unpacked')}`)
