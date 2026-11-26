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
  readonly hasRightbarSlot: boolean
  readonly hasBottomSlot: boolean
  readonly hasLeadingSlotAfterCollapse: boolean
  readonly mainChildCount: number
  readonly sidebarChildCount: number
  readonly hasComposerInput: boolean
  readonly hasSpotlightStyle: boolean
  readonly spotlightDialogOpened: boolean
  readonly bodyDarkThemeAttr: boolean
  readonly resolvedDswBgBase: string
  readonly consoleErrors: readonly string[]
  readonly pageErrors: readonly string[]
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

    await win.webContents.executeJavaScript(\`(() => {
      window.__apsisPageErrors = [];
      window.addEventListener('error', (ev) => {
        window.__apsisPageErrors.push(String(ev.message || ev.error || 'error'));
      });
      window.addEventListener('unhandledrejection', (ev) => {
        window.__apsisPageErrors.push(String(ev.reason || 'unhandledrejection'));
      });
    })()\`);

    // Poll up to 15 seconds for ApsisRootShell, native chat surface, and community plugins to mount
    const deadline = Date.now() + 15000;
    let probe = null;
    while (Date.now() < deadline) {
      probe = await win.webContents.executeJavaScript(\`(() => {
        const rootEl = document.querySelector('[data-apsis-root-shell="active"]');
        const mainSlot = document.querySelector('[data-apsis-slot="main"]');
        const sidebarSlot = document.querySelector('[data-apsis-slot="sidebar"]');
        const composerInput = document.querySelector('textarea, [contenteditable="true"]');
        const spotlightStyle = document.getElementById('dsh-spotlight-css');

        // Resolve computed color of --dsw-alias-bg-base via an offscreen probe element
        let resolvedDswBgBase = '';
        if (document.body) {
          const el = document.createElement('div');
          el.style.backgroundColor = 'var(--dsw-alias-bg-base)';
          document.body.appendChild(el);
          resolvedDswBgBase = getComputedStyle(el).backgroundColor;
          el.remove();
        }

        return {
          hasApsisRootShell: Boolean(rootEl),
          hasOverlaySlot: Boolean(document.querySelector('[data-apsis-slot="shell.overlay"]')),
          hasSidebarSlot: Boolean(sidebarSlot),
          hasMainSlot: Boolean(mainSlot),
          hasRightbarSlot: Boolean(document.querySelector('[data-apsis-slot="rightbar"]')),
          hasBottomSlot: Boolean(document.querySelector('[data-apsis-slot="shell.bottom"]')),
          mainChildCount: mainSlot ? mainSlot.children.length : 0,
          sidebarChildCount: sidebarSlot ? sidebarSlot.children.length : 0,
          hasComposerInput: Boolean(composerInput),
          hasSpotlightStyle: Boolean(spotlightStyle),
          bodyDarkThemeAttr: document.body.hasAttribute('data-ds-dark-theme'),
          resolvedDswBgBase,
        };
      })()\`);

      if (
        probe.hasApsisRootShell &&
        probe.hasRightbarSlot &&
        probe.hasBottomSlot &&
        probe.mainChildCount > 0 &&
        probe.hasComposerInput &&
        probe.hasSpotlightStyle &&
        probe.resolvedDswBgBase === 'rgb(46, 52, 64)'
      ) {
        break;
      }
      await new Promise(r => setTimeout(r, 200));
    }

    // 1. Dismiss DSH first-run onboarding modals (preview disclaimer -> API key onboarding) if shown
    // 2. Toggle left sidebar via Ctrl+B -> verify shell.leading mounts, then restore
    // 3. Open dsh-spotlight dialog -> verify community plugin renders inside shell.overlay
    const interactiveCheck = await win.webContents.executeJavaScript(\`(async () => {
      const dismissRe = /^(?:继续|Continue|稍后配置|Configure later|跳过|Skip|关闭|Close)$/i;
      const dismissDeadline = Date.now() + 5000;
      while (Date.now() < dismissDeadline) {
        const modal = document.querySelector('[role="dialog"][aria-modal="true"]');
        if (!modal) break;
        const buttons = [...modal.querySelectorAll('button')];
        const dismissBtn = buttons.find(b => dismissRe.test((b.textContent || '').trim())) || buttons[0];
        if (dismissBtn) dismissBtn.click();
        await new Promise(r => setTimeout(r, 150));
      }

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }));
      let hasLeading = false;
      const leadDeadline = Date.now() + 2000;
      while (Date.now() < leadDeadline) {
        if (document.querySelector('[data-apsis-slot="shell.leading"]')) {
          hasLeading = true;
          break;
        }
        await new Promise(r => setTimeout(r, 50));
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 120));

      window.dispatchEvent(new CustomEvent('dsh:spotlight:open'));
      let spotlightDialogOpened = false;
      const spotDeadline = Date.now() + 3000;
      while (Date.now() < spotDeadline) {
        if (document.querySelector('.dsh-spotlight-dialog, .dsh-spotlight-overlay')) {
          spotlightDialogOpened = true;
          break;
        }
        await new Promise(r => setTimeout(r, 100));
      }

      return {
        hasLeadingSlotAfterCollapse: hasLeading,
        spotlightDialogOpened,
        pageErrors: Array.isArray(window.__apsisPageErrors) ? window.__apsisPageErrors : [],
      };
    })()\`);

    process.stdout.write(
      '__APSIS_PROBE_RESULT__' +
        JSON.stringify({ ...probe, ...interactiveCheck, consoleErrors }) +
        '\\n',
    );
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
    'loads @apsis-ai/ui-shell via __ModuleLoader__, mounts all shell slots & Nord --dsw-alias-bg-base, renders native composer and dsh-spotlight with zero errors',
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
        expect(result.hasRightbarSlot).toBe(true)
        expect(result.hasBottomSlot).toBe(true)
        expect(result.hasLeadingSlotAfterCollapse).toBe(true)
        expect(result.hasOverlaySlot).toBe(true)
        expect(result.mainChildCount).toBeGreaterThan(0)
        expect(result.sidebarChildCount).toBeGreaterThan(0)
        expect(result.hasComposerInput).toBe(true)
        expect(result.bodyDarkThemeAttr).toBe(true)
        expect(result.resolvedDswBgBase).toBe('rgb(46, 52, 64)')
        expect(result.hasSpotlightStyle).toBe(true)
        expect(result.spotlightDialogOpened).toBe(true)
        expect(result.consoleErrors).toEqual([])
        expect(result.pageErrors).toEqual([])
      } finally {
        await host.stop()
        await removeDirWithRetry(patchDir)
      }
    },
    90_000,
  )
})
