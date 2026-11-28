import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

const root = new URL('../../', import.meta.url)

describe('Model Farm package exports', () => {
  it('loads every subpath in plain Node through package exports', async () => {
    const service = await import('toolbox-mcp/modelfarm')
    const query = await import('toolbox-mcp/modelfarm/query')
    const contracts = await import('toolbox-mcp/modelfarm/contracts')
    const runtime = await import('toolbox-mcp/modelfarm/runtime')
    assert.equal(typeof service.createModelFarmService, 'function')
    assert.equal(typeof query.queryModels, 'function')
    assert.equal(typeof contracts, 'object')
    assert.equal(typeof runtime.createRuntimePort, 'function')
  })

  it('retains the root export and binary and publishes declarations', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
      bin: Record<string, string>
      files: string[]
      exports: Record<string, { types?: string; default?: string }>
    }
    assert.equal(pkg.bin['toolbox-mcp'], './dist/index.js')
    assert.equal(pkg.exports['.']?.types, './dist/index.d.ts')
    assert.equal(pkg.exports['.']?.default, './dist/index.js')
    assert.ok(pkg.files.includes('dist/**/*.d.ts'))
    const paths: Record<string, string> = {
      modelfarm: 'modelfarm/service',
      'modelfarm/query': 'modelfarm/query',
      'modelfarm/contracts': 'modelfarm/contracts',
      'modelfarm/runtime': 'modelfarm/runtime'
    }
    for (const [name, output] of Object.entries(paths)) {
      const entry = pkg.exports[`./${name}`]
      assert.equal(entry?.types, `./dist/${output}.d.ts`)
      assert.equal(entry?.default, `./dist/${output}.js`)
    }
  })
})
