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
  readonly mainChildCount: number
  readonly sidebarChildCount: number
  readonly hasComposerInput: boolean
  readonly hasSpotlightStyle: boolean
  readonly spotlightDialogOpened: boolean
  readonly bodyDarkThemeAttr: boolean
  readonly consoleErrors: readonly string[]
}

async function removeDirWithRetry(targetDir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(targetDir, { recursive: true, force: true })
      return
    } catch {
      await new Promise(r => setTimeout(r, 150))
    }
  }
}

async function runHeadlessElectronProbe(entryUrl: string): Promise<ChromiumProbeResult> {
  const probeDir = mkdtempSync(join(tmpdir(), 'apsis-electron-probe-'))
  const userDataDir = join(probeDir, 'userdata')
  const scriptPath = join(probeDir, 'probe.cjs')

  writeFileSync(
    scriptPath,
    `
const fs = require('node:fs');
const { app, BrowserWindow } = require('electron');
fs.mkdirSync(process.env.APSIS_PROBE_USERDATA, { recursive: true });
app.setPath('userData', process.env.APSIS_PROBE_USERDATA);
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
    await win.loadURL(process.env.APSIS_PROBE_URL);

    // Poll up to 12 seconds for ApsisRootShell, native chat surface, and community plugins to mount
    const deadline = Date.now() + 12000;
    let probe = null;
    while (Date.now() < deadline) {
      probe = await win.webContents.executeJavaScript(\`(() => {
        const rootEl = document.querySelector('[data-apsis-root-shell="active"]');
        const mainSlot = document.querySelector('[data-apsis-slot="main"]');
        const sidebarSlot = document.querySelector('[data-apsis-slot="sidebar"]');
        const composerInput = document.querySelector('textarea, [contenteditable="true"]');
        const spotlightStyle = document.getElementById('dsh-spotlight-css');
        if (rootEl && spotlightStyle && composerInput) {
          window.dispatchEvent(new CustomEvent('dsh:spotlight:open'));
        }
        const spotlightDialog = document.querySelector('.dsh-spotlight-dialog, .dsh-spotlight-overlay');
        return {
          hasApsisRootShell: Boolean(rootEl),
          hasOverlaySlot: Boolean(document.querySelector('[data-apsis-slot="shell.overlay"]')),
          hasSidebarSlot: Boolean(sidebarSlot),
          hasMainSlot: Boolean(mainSlot),
          mainChildCount: mainSlot ? mainSlot.children.length : 0,
          sidebarChildCount: sidebarSlot ? sidebarSlot.children.length : 0,
          hasComposerInput: Boolean(composerInput),
          hasSpotlightStyle: Boolean(spotlightStyle),
          spotlightDialogOpened: Boolean(spotlightDialog),
          bodyDarkThemeAttr: document.body.hasAttribute('data-ds-dark-theme'),
        };
      })()\`);

      if (
        probe.hasApsisRootShell &&
        probe.mainChildCount > 0 &&
        probe.hasComposerInput &&
        probe.hasSpotlightStyle &&
        probe.spotlightDialogOpened
      ) {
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

  try {
    return await new Promise<ChromiumProbeResult>((resolve, reject) => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        APSIS_PROBE_URL: entryUrl,
        APSIS_PROBE_USERDATA: userDataDir,
      }
      delete childEnv.ELECTRON_RUN_AS_NODE

      const child = spawn(electronBinary, [scriptPath], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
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
      child.on('close', code => {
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
  } finally {
    await removeDirWithRetry(probeDir)
  }
}

describe('Scheme B Root-Slot Takeover Spike (@apsis-ai/ui-shell + dsh-spotlight)', () => {
  it(
    'loads @apsis-ai/ui-shell via __ModuleLoader__, mounts native chat composer inside main slot, and renders dsh-spotlight dialog with zero console errors',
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
        expect(result.mainChildCount).toBeGreaterThan(0)
        expect(result.sidebarChildCount).toBeGreaterThan(0)
        expect(result.hasComposerInput).toBe(true)
        expect(result.bodyDarkThemeAttr).toBe(true)
        expect(result.hasSpotlightStyle).toBe(true)
        expect(result.spotlightDialogOpened).toBe(true)
        expect(result.consoleErrors).toEqual([])
      } finally {
        await host.stop()
        await removeDirWithRetry(patchDir)
      }
    },
    90_000,
  )
})
