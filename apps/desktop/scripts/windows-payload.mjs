import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

/** Compile the inventory into both binaries. Never trust a writable list from an installed directory. */
export function writeWindowsPayload(appOutDir, stagingDir) {
  // These two files can be injected by builder after afterPack, including into the 7z directly.
  const files = new Set(['resources\\app-update.yml', 'resources\\elevate.exe'])
  const directories = new Set()
  for (const item of readdirSync(appOutDir, { recursive: true, withFileTypes: true })) {
    const path = relative(appOutDir, join(item.parentPath, item.name)).replaceAll('/', '\\')
    assert(item.isFile() || item.isDirectory(), 'Unexpected link in Windows payload')
    assert(!/["$:\r\n*?]|(?:^|\\)\.\.?(?:\\|$)/.test(path), 'Unsafe installer path ' + path)
    if (item.isDirectory()) directories.add(path)
    else files.add(path)
  }
  assert(files.has('Apsis.exe') && files.has('resources\\app.asar'))
  const macro = (name, entries) => [
    '!macro ' + name + ' callback',
    ...entries.flatMap(path => ['  Push "' + path + '"', '  Call ${callback}']),
    '!macroend',
  ]
  const dirs = [...directories].sort()
  const paths = [...files].sort()
  const lines = [
    '!define APSIS_MAX_MEMBER ' + Math.max(...paths.map(path => path.length)),
    ...macro('ApsisPayloadFiles', paths),
    ...macro('ApsisPayloadDirs', dirs),
    ...macro('ApsisPayloadDirsReverse', [...dirs].reverse()),
    ...macro('ApsisPayloadRoots', [...paths, ...dirs].filter(entry => !entry.includes('\\'))),
  ]
  writeFileSync(join(stagingDir, 'windows-payload.nsh'), '\uFEFF' + lines.join('\r\n') + '\r\n')
}
