import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TOOL_CATALOG } from '../dist/catalog.js'
import { toolboxReadiness } from '../dist/readiness.js'
import { appVersion } from '../dist/version.js'

test('toolbox readiness stays false until the panel is listening', () => {
  assert.deepEqual(toolboxReadiness(''), {
    ok: false,
    ready: false,
    service: 'toolbox-mcp',
    version: appVersion(),
    transport: 'stdio',
    panel: '',
    toolCount: TOOL_CATALOG.length
  })
})

test('toolbox readiness reports the live panel address and catalog size', () => {
  const panel = 'http://127.0.0.1:3851/'
  const toolCount = TOOL_CATALOG.length + 3
  assert.deepEqual(toolboxReadiness(panel), {
    ok: true,
    ready: true,
    service: 'toolbox-mcp',
    version: appVersion(),
    transport: 'stdio',
    panel,
    toolCount: TOOL_CATALOG.length
  })
  assert.equal(toolboxReadiness(panel, toolCount).toolCount, toolCount)
})
