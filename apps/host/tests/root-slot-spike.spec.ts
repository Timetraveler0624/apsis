import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bootApsisHost } from '../src/index.js'

const requireFromHost = createRequire(import.meta.url)
const electronBinary = requireFromHost('electron') as string

interface ChromiumProbeResult {
  readonly hasApsisRootShell: boolean
  readonly hasOverlaySlot: boolean
  readonly hasSidebarSlot: boolean
  readonly hasMainSlot: boolean
  readonly hasSpotlightStyle: boolean
  readonly spotlightDialogOpened: boolean
  readonly clientFailures: readonly { id: string; message: string }[]
  readonly bodyDarkThemeAttr: boolean
  readonly consoleErrors: readonly string[]
}

function runHeadlessElectronProbe(entryUrl: string): Promise<ChromiumProbeResult> {
  const probeDir = mkdtempSync(join(tmpdir(), 'apsis-electron-probe-'))
  const scriptPath = join(probeDir, 'probe.cjs')

  writeFileSync(
    scriptPath,
    `
const { app, BrowserWindow } = require('electron');
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const consoleErrors = [];
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });

  try {
    await win.loadURL(process.argv[2]);

    // Poll up to 12 seconds for ApsisRootShell and community plugins to mount
    const deadline = Date.now() + 12000;
    let probe = null;
    while (Date.now() < deadline) {
      probe = await win.webContents.executeJavaScript(\`(() => {
        const rootEl = document.querySelector('[data-apsis-root-shell="active"]');
        const spotlightStyle = document.getElementById('dsh-spotlight-css');
        if (rootEl && spotlightStyle) {
          window.dispatchEvent(new CustomEvent('dsh:spotlight:open'));
        }
        const spotlightDialog = document.querySelector('.dsh-spotlight-dialog, .dsh-spotlight-overlay');
        return {
          hasApsisRootShell: Boolean(rootEl),
          hasOverlaySlot: Boolean(document.querySelector('[data-apsis-slot="shell.overlay"]')),
          hasSidebarSlot: Boolean(document.querySelector('[data-apsis-slot="sidebar"]')),
          hasMainSlot: Boolean(document.querySelector('[data-apsis-slot="main"]')),
          hasSpotlightStyle: Boolean(spotlightStyle),
          spotlightDialogOpened: Boolean(spotlightDialog),
          clientFailures: [],
          bodyDarkThemeAttr: document.body.hasAttribute('data-ds-dark-theme') || document.documentElement.hasAttribute('data-ds-theme-source'),
        };
      })()\`);

      if (probe.hasApsisRootShell && probe.hasSpotlightStyle && probe.spotlightDialogOpened) {
        break;
      }
      await new Promise(r => setTimeout(r, 200));
    }

    process.stdout.write('__APSIS_PROBE_RESULT__' + JSON.stringify({ ...probe, consoleErrors }) + '\\n');
    await win.close();
    app.exit(0);
  } catch (err) {
    process.stderr.write(String(err && err.stack ? err.stack : err) + '\\n');
    app.exit(1);
  }
});
`,
    'utf8',
  )

  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env }
    delete childEnv.ELECTRON_RUN_AS_NODE

    const child = spawn(electronBinary, [scriptPath, entryUrl], {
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

    child.on('error', err => {
      rmSync(probeDir, { recursive: true, force: true })
      reject(err)
    })

    child.on('close', code => {
      rmSync(probeDir, { recursive: true, force: true })
      const marker = '__APSIS_PROBE_RESULT__'
      const idx = stdout.indexOf(marker)
      if (code !== 0 || idx === -1) {
        reject(new Error(`Electron probe failed (exit=${String(code)}):\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`))
        return
      }
      const line = stdout.slice(idx + marker.length).split(/\r?\n/)[0] ?? '{}'
      resolve(JSON.parse(line) as ChromiumProbeResult)
    })
  })
}

describe('Scheme B Root-Slot Takeover Spike (@apsis-ai/ui-shell + dsh-spotlight)', () => {
  it(
    'loads @apsis-ai/ui-shell via __ModuleLoader__, takes over root slot, and renders dsh-spotlight dialog in real Chromium',
    async () => {
      const patchDir = mkdtempSync(join(tmpdir(), 'apsis-spike-patch-'))
      const takeoverPatchPath = join(patchDir, 'enable-ui-shell.patch.yml')
      writeFileSync(
        takeoverPatchPath,
        [
          '- id: ui-layout',
          '  disabled: true',
          '- id: apsis-ui-shell',
          '  disabled: false',
          '',
        ].join('\n'),
        'utf8',
      )

      const host = await bootApsisHost({
        mode: 'clean',
        port: 0,
        openBrowser: false,
        patchFiles: [takeoverPatchPath],
      })

      try {
        expect(host.entryUrl).toContain('token=')
        const result = await runHeadlessElectronProbe(host.entryUrl)

        expect(result.hasApsisRootShell).toBe(true)
        expect(result.hasSidebarSlot).toBe(true)
        expect(result.hasMainSlot).toBe(true)
        expect(result.hasOverlaySlot).toBe(true)
        expect(result.bodyDarkThemeAttr).toBe(true)
        expect(result.hasSpotlightStyle).toBe(true)
        expect(result.spotlightDialogOpened).toBe(true)
      } finally {
        await host.stop()
        rmSync(patchDir, { recursive: true, force: true })
      }
    },
    90_000,
  )
})
