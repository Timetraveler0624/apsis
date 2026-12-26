import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeWindowsPayload } from '../scripts/windows-payload.mjs'

const desktop = resolve(import.meta.dirname, '..')
const read = (name: string) => readFileSync(join(desktop, name), 'utf8')
const installer = read('build/installer.nsh')
const cleanup = read('build/uninstall-data.nsh')
const payload = read('build/payload.nsh')
const config = read('electron-builder.config.mjs')

describe('Windows installer policy', () => {
  it('keeps the editable directory page, corrects its final value and handles silent /D=', () => {
    expect(config).toContain("include: 'build/installer.nsh'")
    expect(config).toContain('allowToChangeInstallationDirectory: true')
    expect(installer).toContain('MUI_PAGE_CUSTOMFUNCTION_PRE ApsisInstallDirectory')
    expect(installer).toMatch(/\$\{Silent\}\s+Call ApsisInstallDirectory/)
    expect(installer).toMatch(/\$\{isUpdated\}\s+Return/)
    expect(installer).toContain('${FileExists} "$INSTDIR\\Apsis.exe"')
    expect(installer).toContain('StrCmp $0 "\\Apsis" done')
    expect(installer).toContain('ManifestDPIAware true')
    expect(installer).toContain('SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI"')
    expect(installer).toContain('SetFont /LANG=${LANG_ENGLISH} "Segoe UI"')
  })

  it('requires a click in an interactive uninstaller, including when given the builder delete switch', () => {
    expect(config).toContain('deleteAppDataOnUninstall: false')
    expect(installer.match(/!insertmacro ApsisRejectDeleteSwitch/g)).toHaveLength(2)
    expect(installer).toContain('"--delete-app-data"')
    expect(installer).toMatch(/\$\{Silent\}\s+\$\{OrIf\} \$\{isUpdated\}\s+Return/)
    expect(installer).toContain('${NSD_Uncheck} $ApsisDeleteCheckbox')
    expect(installer).toContain('${NSD_OnClick} $ApsisDeleteCheckbox un.ApsisDeleteChanged')
    expect(installer).toMatch(/\$\{IfNot\} \$\{Silent\}\s+\$\{AndIfNot\} \$\{isUpdated\}\s+\$\{AndIf\} \$ApsisDeleteRequested == \$\{BST_CHECKED\}/)
    expect(installer).toContain('同时删除 Apsis 用户数据（记忆、对话与设置，不可恢复）')
    expect(installer).toContain('Also remove Apsis user data (memories, conversations, and settings — cannot be undone)')
    expect(installer).toContain('!insertmacro ApsisRemoveUserData "$PROFILE" "$APPDATA" "$LOCALAPPDATA"')
    expect(cleanup).not.toMatch(/^\s*(?:RMDir\s+\/r|Exec|ReadEnvStr)/im)
    expect(cleanup).toContain('GetFileInformationByHandleEx')
    expect(cleanup).toContain('0x410')
    expect(cleanup).toContain('0x02200000')
    expect(cleanup).toContain('SetFileAttributesW(w r5, i 0x80)')
  })

  it('checks all staged members and removes only files from the build-time inventory', () => {
    expect(config).toContain('writeWindowsPayload(appOutDir, stagingDir)')
    expect(installer).toContain('!ifndef APSIS_STAGED_EXTRACTION')
    expect(payload).toContain('ApsisPayloadFiles ApsisVerifyStagedFile')
    for (const fn of ['ApsisPublishEntry', 'ApsisEnsureDirectory']) {
      const body = payload.split('Function ' + fn)[1]?.split('FunctionEnd')[0]
      expect(body).toMatch(/Call ApsisDiscardStage\s+SetErrorLevel 2/)
    }
    expect(payload).toContain('ApsisPayloadFiles un.ApsisRemoveInstalledFile')
    expect(payload).toContain('!macro customRemoveFiles')
    expect(payload).toContain('Call un.restoreFiles')
    expect(payload).not.toMatch(/^\s*(?:RMDir\s+\/r|Delete\s+.*\*)/im)
    expect(payload).toContain('Call un.ApsisCheckDirectory')
  })
})

// Compile the real hooks against the builder toolchain when available. The fixture
// has no registry, shortcuts, shell-folder targets, elevation or real installation.
const cache = process.env.ELECTRON_BUILDER_CACHE ?? join(process.env.LOCALAPPDATA ?? '', 'electron-builder', 'Cache')
const compiler = process.platform === 'win32' && existsSync(cache)
  ? globSync('nsis-*/nsis-*/makensis.exe', { cwd: cache })[0]
  : undefined

it.skipIf(!compiler)('runs NSIS directory and no-follow deletion logic against disposable Windows fixtures', () => {
  const root = mkdtempSync(join(tmpdir(), 'apsis-nsis-'))
  try {
    const fixture = (path: string) => {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, 'sentinel')
      return file
    }
    const existing = fixture('custom location/Apsis.exe')
    const protectedFiles = [
      'home/.apsis-dev/keep', 'home/.agents/keep', 'home/.dsh/keep', 'roaming/Apsis-Dev/keep',
      'home/.apsis/workspaces/apsis-chat/keep', 'home/.apsis/project/.git/config', 'external/keep',
      'external/Apsis/keep', 'local/unrelated/keep',
      'home/.apsis/.agents/keep', 'home/.apsis/my-workspace/test.code-workspace',
      'home/.apsis/my-workspace/keep', 'home/.apsis/.dsh/keep', 'external/.apsis/keep',
    ].map(fixture)
    const removed = ['home/.apsis/profiles/apsis/old.db', 'roaming/Apsis/desktop-prefs.json',
      'local/@apsis-aidesktop-updater/pending/old.exe'].map(fixture)
    const readOnly = fixture('roaming/Apsis/cache/readonly.dat')
    const linkedReadOnly = fixture('external/readonly.dat')
    for (const file of [readOnly, linkedReadOnly]) {
      chmodSync(file, 0o444)
      expect(statSync(file).mode & 0o200).toBe(0)
    }
    symlinkSync(join(root, 'external'), join(root, 'home/.apsis/external'), 'junction')
    symlinkSync(join(root, 'external'), join(root, 'redirect'), 'junction')
    symlinkSync(join(root, 'external'), join(root, '.apsis'), 'junction')
    const setup = join(root, 'fixture.exe')
    const uninstall = join(root, 'uninstall.exe')
    const script = join(root, 'fixture.nsi')
    const cases = [
      ['$EXEDIR\\apps\\', '$EXEDIR\\apps\\Apsis'],
      ['$EXEDIR\\Apsis-tools\\other', '$EXEDIR\\Apsis-tools\\other\\Apsis'],
      ['$EXEDIR\\ApSiS\\', '$EXEDIR\\ApSiS'],
      ['$EXEDIR\\ApSiS\\Apsis', '$EXEDIR\\ApSiS'],
      ['$EXEDIR\\Apsis-tools', '$EXEDIR\\Apsis-tools\\Apsis'],
      ['$EXEDIR\\custom location', '$EXEDIR\\custom location'],
      [root.slice(0, 3), root.slice(0, 3) + 'Apsis'],
    ]
    const lines = [
      'Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent', 'SilentUnInstall silent',
      'Name Fixture', 'OutFile "fixture.exe"', 'Var Updated', '!define isUpdated \'"$Updated" == "1"\'',
      '!define APP_INSTALLER_STORE_FILE "@apsis-aidesktop-updater\\installer.exe"',
      '!include "' + join(desktop, 'build/installer.nsh') + '"',
      '!include "' + join(desktop, 'build/uninstall-data.nsh') + '"',
      'Function instFilesPre', 'FunctionEnd', '!insertmacro customPageAfterChangeDir',
      'Section', 'StrCpy $Updated 0', '!insertmacro ApsisRejectDeleteSwitch',
      ...cases.flatMap(([path, result], i) => [
        'StrCpy $INSTDIR "' + path + '"', 'Call ApsisInstallDirectory',
        'StrCmp $INSTDIR "' + result + '" +6', 'FileOpen $1 "$EXEDIR\\failed" w',
        'FileWrite $1 "$INSTDIR"', 'FileClose $1', 'SetErrorLevel ' + (i + 10), 'Quit',
      ]),
      'StrCpy $Updated 1', 'StrCpy $INSTDIR "$EXEDIR\\old"', 'Call ApsisInstallDirectory',
      'StrCmp $INSTDIR "$EXEDIR\\old" +3', 'SetErrorLevel 20', 'Quit',
      'WriteUninstaller "$EXEDIR\\uninstall.exe"', 'SectionEnd',
      'Section Uninstall',
      '!insertmacro ApsisRemoveUserData "$EXEDIR\\home" "$EXEDIR\\roaming" "$EXEDIR\\local"',
      'Push "$EXEDIR\\redirect"', 'Push "Apsis"', 'Call un.ApsisRemoveRoot',
      'Push "$EXEDIR"', 'Push ".apsis"', 'Call un.ApsisRemoveRoot',
      'SectionEnd',
    ]
    writeFileSync(script, lines.join('\r\n'))
    const options = { cwd: root, windowsHide: true, timeout: 10_000 }
    execFileSync(resolve(cache, compiler!), ['/V2', script], options)
    expect(spawnSync(setup, ['--delete-app-data'], options).status).toBe(2)
    expect(existsSync(uninstall)).toBe(false)
    try {
      execFileSync(setup, [], options)
    } catch (err) {
      if (existsSync(join(root, 'failed'))) throw Error('Unexpected installation path ' + readFileSync(join(root, 'failed'), 'utf8'))
      throw err
    }
    execFileSync(uninstall, ['_?=' + root], options)
    for (const file of [...protectedFiles, existing]) expect(readFileSync(file, 'utf8')).toBe('sentinel')
    for (const file of removed) expect(existsSync(file), file).toBe(false)
    expect(existsSync(readOnly)).toBe(false)
    expect(existsSync(join(root, 'roaming/Apsis'))).toBe(false)
    expect(readFileSync(linkedReadOnly, 'utf8')).toBe('sentinel')
    expect(statSync(linkedReadOnly).mode & 0o200).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
}, 30_000)

const sevenZip = compiler && globSync('7zip*/7zip-*/bin/7za.exe', { cwd: cache })[0]
const extractor = compiler && globSync('nsis-resources-*/nsis-*/plugins/x86-unicode/nsis7z.dll', { cwd: cache })[0]

it.skipIf(!compiler || !sevenZip || !extractor)('cleans only the stage when a lock or a junction interrupts publishing', () => {
  const root = mkdtempSync(join(tmpdir(), 'apsis-publish-'))
  try {
    const source = join(root, 'payload')
    const target = join(root, 'mixed')
    const files = ['Apsis.exe', 'resources/app.asar', 'resources/app-update.yml', 'resources/elevate.exe']
    for (const dir of [source, target]) mkdirSync(join(dir, 'resources'), { recursive: true })
    for (const file of files) writeFileSync(join(source, file), 'new')
    const keep = ['notes.txt', 'resources/app.asar', 'resources/elevate.exe', 'resources/keep']
    for (const file of keep) writeFileSync(join(target, file), 'original')
    writeWindowsPayload(source, root)
    const options = { cwd: root, windowsHide: true, timeout: 10_000 }
    execFileSync(resolve(cache, sevenZip!), ['a', '-t7z', join(root, 'app-64.7z'), ...files], { ...options, cwd: source })
    const script = join(root, 'fixture.nsi')
    writeFileSync(script, [
      'Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent', 'Name Fixture', 'OutFile "publish.exe"',
      '!addplugindir /x86-unicode "' + dirname(resolve(cache, extractor!)) + '"',
      '!include "LogicLib.nsh"', '!include "windows-payload.nsh"',
      'LangString appCannotBeClosed 1033 "Locked"', 'LangString decompressionFailed 1033 "Incomplete"',
      '!include "' + join(desktop, 'build/payload.nsh') + '"',
      'Section', 'InitPluginsDir', 'StrCpy $INSTDIR "$EXEDIR\\mixed"',
      'IfFileExists "$EXEDIR\\redirected\\*.*" 0 +2', 'StrCpy $INSTDIR "$EXEDIR\\redirected"', 'SetOutPath "$INSTDIR"',
      'File "/oname=$PLUGINSDIR\\app-64.7z" "app-64.7z"',
      'System::Call \'kernel32::CreateFileW(w "$INSTDIR\\resources\\app.asar", i 0x80000000, i 0, p 0, i 3, i 0, p 0)p.r9\'',
      'StrCmp $9 -1 0 +3', 'SetErrorLevel 3', 'Quit', 'Call ApsisExtract', 'SectionEnd',
    ].join('\r\n'))
    execFileSync(resolve(cache, compiler!), ['/V1', script], options)
    expect(spawnSync(join(root, 'publish.exe'), [], options).status).toBe(2)
    expect(readFileSync(join(target, 'Apsis.exe'), 'utf8')).toBe('new')
    for (const file of keep) expect(readFileSync(join(target, file), 'utf8'), file).toBe('original')
    expect(readdirSync(target).sort()).toEqual(['Apsis.exe', 'notes.txt', 'resources'])

    const redirected = join(root, 'redirected')
    mkdirSync(redirected)
    symlinkSync(join(target, 'resources'), join(redirected, 'resources'), 'junction')
    expect(spawnSync(join(root, 'publish.exe'), [], options).status).toBe(2)
    expect(readdirSync(redirected)).toEqual(['resources'])
    for (const file of keep) expect(readFileSync(join(target, file), 'utf8'), file).toBe('original')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
}, 30_000)

it('rejects paths that could inject NSIS directives into the generated inventory', () => {
  const root = mkdtempSync(join(tmpdir(), 'apsis-names-'))
  try {
    const source = join(root, 'app')
    mkdirSync(join(source, 'resources'), { recursive: true })
    writeFileSync(join(source, 'Apsis.exe'), 'app')
    writeFileSync(join(source, 'resources/app.asar'), 'archive')
    writeWindowsPayload(source, root)
    const list = readFileSync(join(root, 'windows-payload.nsh'), 'utf8')
    expect(list).toContain('Push "resources\\app-update.yml"')
    expect(list).toContain('Push "resources\\elevate.exe"')
    expect(list).not.toContain(root)
    writeFileSync(join(source, '$invalid'), 'bad')
    expect(() => writeWindowsPayload(source, root)).toThrow(/Unsafe installer path/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(!compiler)('preserves unrelated files and linked folders in a legacy shared installation directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'apsis-legacy-'))
  try {
    const source = join(root, 'payload')
    const app = join(root, 'custom')
    const fixture = (name: string) => {
      mkdirSync(dirname(name), { recursive: true })
      writeFileSync(name, 'sentinel')
      return name
    }
    const owned = ['Apsis.exe', 'resources/app.asar', 'resources/nested/test.bin']
    for (const file of [...owned, 'resources/linked/test.bin']) fixture(join(source, file))
    writeWindowsPayload(source, root)
    const files = [...owned, 'resources/app-update.yml', 'resources/elevate.exe', 'Uninstall Apsis.exe']
    const removed = files.map(file => fixture(join(app, file)))
    const kept = ['notes.txt', 'resources/keep', 'resources/nested/other', '.agents/foo', 'project/.git/config']
      .map(file => fixture(join(app, file)))
    kept.push(fixture(join(root, 'external/test.bin')))
    symlinkSync(join(root, 'external'), join(app, 'resources/linked'), 'junction')
    const script = join(root, 'fixture.nsi')
    const lines = [
      'Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent', 'SilentUnInstall silent',
      'Name Fixture', 'OutFile "fixture.exe"', 'Var Updated', '!define isUpdated \'"$Updated" == "1"\'',
      '!include "LogicLib.nsh"', '!include "FileFunc.nsh"', '!define BUILD_UNINSTALLER',
      '!define APP_INSTALLER_STORE_FILE "@apsis-aidesktop-updater\\installer.exe"',
      '!define UNINSTALL_FILENAME "Uninstall Apsis.exe"', 'LangString appCannotBeClosed 1033 "Error"',
      '!include "windows-payload.nsh"', '!include "' + join(desktop, 'build/uninstall-data.nsh') + '"',
      '!include "' + join(desktop, 'build/payload.nsh') + '"',
      'Function un.restoreFiles', 'SetErrorLevel 3', 'Quit', 'FunctionEnd',
      'Section', 'WriteUninstaller "$EXEDIR\\remove.exe"', 'SectionEnd',
      'Section Uninstall', 'StrCpy $INSTDIR "$EXEDIR\\custom"', 'StrCpy $Updated 0',
      'IfFileExists "$EXEDIR\\upgrade" 0 +2', 'StrCpy $Updated 1',
      'InitPluginsDir', '!insertmacro customRemoveFiles', 'SectionEnd',
    ]
    writeFileSync(script, lines.join('\r\n'))
    const options = { cwd: root, windowsHide: true, timeout: 10_000 }
    execFileSync(resolve(cache, compiler!), ['/V1', script], options)
    execFileSync(join(root, 'fixture.exe'), [], options)
    for (const upgrade of [false, true]) {
      if (upgrade) {
        fixture(join(root, 'upgrade'))
        for (const file of removed) fixture(file)
      }
      execFileSync(join(root, 'remove.exe'), ['_?=' + root], options)
      for (const file of kept) expect(readFileSync(file, 'utf8')).toBe('sentinel')
      for (const file of removed) expect(existsSync(file), file).toBe(false)
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
}, 30_000)
