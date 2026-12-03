import { TOOL_CATALOG } from './catalog.js'
import { appVersion } from './version.js'

export interface ToolboxReadiness {
  ok: boolean
  ready: boolean
  service: 'toolbox-mcp'
  version: string
  transport: 'stdio'
  panel: string
  toolCount: number
}

/** Shared status payload for MCP clients and the local health endpoint. */
export function toolboxReadiness(panelUrl: string, toolCount = TOOL_CATALOG.length): ToolboxReadiness {
  const ready = panelUrl.length > 0
  return {
    ok: ready,
    ready,
    service: 'toolbox-mcp',
    version: appVersion(),
    transport: 'stdio',
    panel: panelUrl,
    toolCount
  }
}
