import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const landing = 'site/landing/src/release.ts'
const guides = ['docs', 'en/docs'].map(lang => 'site/src/content/docs/' + lang + '/getting-started/install.mdx')
const packages = ['agent-profile', 'browser', 'btw', 'bundle-app', 'core-infra', 'group-chat', 'llm-pi',
  'memory', 'triggers', 'ui-shell', 'web-providers']
const manifests = ['package.json', 'apps/desktop/package.json', 'apps/host/package.json', 'site/package.json',
  ...packages.map(name => 'packages/' + name + '/package.json')]
const excluded = ['apps/host/tests/fixtures/crashing-slot-plugin/package.json', 'apps/desktop/scripts/linux-sharp/package.json',
  'apps/desktop/scripts/macos-x64/package.json', 'site/landing/package.json', 'packages/browser/node_modules/x/package.json']

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'apsis-bump-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'scripts', 'bump-version.mjs')
  mkdirSync(dirname(script))
  copyFileSync(join(import.meta.dirname, 'bump-version.mjs'), script)
  const write = (file, value) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), value)
  }
  const read = file => readFileSync(join(dir, file), 'utf8')
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: tmpdir(), encoding: 'utf8' })
  for (const path of [...manifests, ...excluded]) {
    write(path, '{\r\n  "version" : "1.2.3",\r\n  "files": ["one", "two"], "dependencies": {"a":"1.2.3"}\r\n}\r\n')
  }
  write(landing, "// previous v1.2.3\nexport const VERSION = 'v1.2.3'\n")
  for (const path of guides) write(path, 'v1.2.3 — apsis-1.2.3-linux-x86_64.AppImage\nchmod +x apsis-*-linux-x86_64.AppImage\n')
  const snapshot = () => [...manifests, ...excluded, landing, ...guides].map(read)
  return { write, read, run, snapshot }
}

test('updates only product versions and exact installer examples, with or without a v prefix', t => {
  const { read, run, snapshot } = fixture(t)
  const original = snapshot()
  const result = run('v2.0.10')
  assert.equal(result.status, 0, result.stderr)
  for (const name of ['CHANGELOG.md', 'dangolab', '文档截图', '新手指路图']) assert.ok(result.stdout.includes(name))
  for (const [i, path] of manifests.entries()) assert.equal(read(path), original[i].replace('1.2.3', '2.0.10'))
  for (const path of excluded) assert.equal(read(path), original[0])
  assert.equal(read(landing), "// previous v1.2.3\nexport const VERSION = 'v2.0.10'\n")
  for (const path of guides) assert.equal(read(path), original.at(-1).replace('apsis-1.2.3', 'apsis-2.0.10'))
  assert.equal(run('--check').status, 0)
  assert.equal(run('2.0.10', '--check').status, 0)
  const updated = snapshot()
  assert.match(run('2.0.10').stdout, /updated 0 /)
  assert.deepEqual(snapshot(), updated)
})

test('reports all drift, checks the root against an explicit target and never writes in check mode', t => {
  const { write, read, run, snapshot } = fixture(t)
  const changed = ['apps/desktop/package.json', landing, ...guides]
  for (const path of changed) write(path, read(path).replaceAll('1.2.3', '1.2.4'))
  const before = snapshot()
  const result = run('--check')
  assert.equal(result.status, 1)
  for (const path of changed) assert.ok(result.stdout.includes(path))
  assert.equal(run('--check', 'v1.2.4').status, 1)
  assert.deepEqual(snapshot(), before)
  assert.equal(run('1.2.4').status, 0)
  assert.equal(run('--check').status, 0)
})

test('invalid CLI arguments and ambiguous or corrupt targets fail before any write', t => {
  const { write, read, run, snapshot } = fixture(t)
  const original = snapshot()
  for (const args of [[], ['--write'], ['--check', '--check'], ['1.0'], ['1.0.0', '2.0.0'], ['01.0.0'], ['1.2.3/../../']]) {
    const result = run(...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Usage/)
  }
  assert.deepEqual(snapshot(), original)
  for (const [path, value] of [[guides[1], 'Missing filename'], [landing, read(landing).repeat(2)],
    ['site/package.json', '{"version":"1.2.3",}'], ['apps/host/package.json', '{"name":"example"}']]) {
    const previous = read(path)
    write(path, value)
    const before = snapshot()
    assert.equal(run('2.1.0').status, 1)
    assert.deepEqual(snapshot(), before)
    write(path, previous)
  }
})
