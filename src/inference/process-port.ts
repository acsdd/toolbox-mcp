import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { platform } from 'node:os'
import { promisify } from 'node:util'
import type { ProcessPort } from './ports.js'

const execFileAsync = promisify(execFile)

export function createProcessPort(): ProcessPort {
  return {
    async rss(pid: number): Promise<number | null> {
      // Fast path: current process
      if (pid === process.pid) {
        return process.memoryUsage().rss
      }

      const os = platform()

      if (os === 'linux') {
        return readLinuxRss(pid)
      }

      if (os === 'darwin') {
        return readPsRss(pid)
      }

      // Windows and all other platforms: not easily readable for arbitrary PIDs
      return null
    },
  }
}

/** Read VmRSS from /proc/{pid}/status on Linux. Returns bytes, or null on failure. */
async function readLinuxRss(pid: number): Promise<number | null> {
  try {
    const content = await readFile(`/proc/${pid}/status`, 'utf8')
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(content)
    if (!match) return null
    return parseInt(match[1], 10) * 1024
  } catch {
    return null
  }
}

/** Use `ps -o rss= -p {pid}` for macOS. Returns bytes, or null on failure. */
async function readPsRss(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], {
      timeout: 3000,
    })
    const kb = parseInt(stdout.trim(), 10)
    if (isNaN(kb)) return null
    return kb * 1024
  } catch {
    return null
  }
}
