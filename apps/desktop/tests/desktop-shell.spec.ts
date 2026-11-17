import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const requireFromDesktop = createRequire(import.meta.url)
const electronBinary = requireFromDesktop('electron') as string
const mainEntryJs = fileURLToPath(new URL('../lib/main.js', import.meta.url))

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('Apsis Electron Desktop Shell End-to-End Lifecycle', () => {
  it(
    'launches managed Node Host over IPC, loads authenticated UI in BrowserWindow, mounts Tray, and exits with zero orphan process',
    async () => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        APSIS_NODE_BINARY: process.execPath,
      }
      delete childEnv.ELECTRON_RUN_AS_NODE

      const result = await new Promise<{
        hostPid: number
        port: number
        homeDir: string
        trayActive: boolean
        pageTitle: string
      }>((resolve, reject) => {
        const child = spawn(electronBinary, [mainEntryJs, '--mode', 'clean', '--smoke'], {
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        })

        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
          stdout += chunk
        })
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk
        })

        child.on('error', reject)
        child.on('close', (code) => {
          const marker = '__APSIS_DESKTOP_SMOKE__'
          const idx = stdout.indexOf(marker)
          if (code !== 0 || idx === -1) {
            reject(
              new Error(`Desktop smoke failed (exit=${String(code)}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`),
            )
            return
          }
          const jsonLine = stdout.slice(idx + marker.length).split(/\r?\n/)[0] ?? '{}'
          resolve(JSON.parse(jsonLine))
        })
      })

      expect(result.port).toBeGreaterThan(0)
      expect(result.trayActive).toBe(true)
      expect(result.hostPid).toBeGreaterThan(0)

      // Allow brief OS handle teardown and assert zero zombie Host process remains
      await new Promise(r => setTimeout(r, 250))
      expect(isPidAlive(result.hostPid)).toBe(false)
    },
    90_000,
  )
})
