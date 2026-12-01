import assert from 'node:assert/strict'
import { join, relative, sep } from 'node:path'
import test from 'node:test'

test('portable dependency copying excludes workspace self-links without excluding normal modules', async () => {
  const helpers = await import('../scripts/portable-modules.mjs').catch(() => null)
  assert.ok(helpers, 'The portable module copy helper is missing.')
  const source = join(process.cwd(), 'node_modules')
  const filter = helpers.portableModuleFilter(source, ['toolbox-mcp', '@toolbox'])
  const include = (entry: string) => filter(join(source, entry))

  assert.equal(include('toolbox-mcp'), false)
  assert.equal(include('@toolbox'), false)
  assert.equal(include(join('@toolbox', 'widgets')), false)
  assert.equal(include('zod'), true)
  assert.equal(include(join('zod', 'index.js')), true)
  assert.equal(include('.bin'), false)
  assert.equal(include(join('.package-lock.json')), false)
  assert.equal(relative(source, source), '')
  assert.equal(typeof sep, 'string')
})
