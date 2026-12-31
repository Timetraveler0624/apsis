// Run from the repository root with pnpm run bump-version [--check] [v]X.Y.Z.
// --check with no target uses the root package version. It never writes.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const usage = 'Usage: pnpm run bump-version <[v]X.Y.Z> | --check [<[v]X.Y.Z>]'
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/

function parseArgs(args) {
  const check = args.includes('--check')
  const targets = args.filter(arg => arg !== '--check')
  if (args.length !== targets.length + Number(check) || targets.length > 1 || (!check && !targets.length)) {
    throw new Error(usage)
  }
  const version = targets[0]?.replace(/^v/, '')
  if (version !== undefined && !versionPattern.test(version)) throw new Error(usage)
  return { check, version }
}

// Retain the exact bytes outside the version, including inline arrays, line endings and trailing spaces.
function entry(path, pattern) {
  const file = join(root, path)
  const source = readFileSync(file, 'utf8')
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) throw new Error(path + ': expected exactly one release version')
  const [, prefix, current] = matches[0]
  if (!versionPattern.test(current)) throw new Error(path + ': invalid release version ' + current)
  const start = matches[0].index + prefix.length
  const replace = next => source.slice(0, start) + next + source.slice(start + current.length)
  return { path, file, current, source, replace }
}

function manifest(dir) {
  const path = dir ? dir + '/package.json' : 'package.json'
  const item = entry(path, /("version"\s*:\s*")([^"]+)"/g)
  if (JSON.parse(item.source).version !== item.current) throw new Error(path + ': invalid package version')
  return item
}

function releaseFiles() {
  // The site is a separate workspace. Only direct product packages are versioned.
  // Nested runtime helpers, the landing Vite project and host test fixtures are independent.
  const packages = readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
    .map(d => 'packages/' + d.name).sort()
  if (!packages.length) throw new Error('No workspace packages found')
  const manifests = ['', 'apps/desktop', 'apps/host', ...packages, 'site'].map(manifest)
  const landing = entry('site/landing/src/release.ts', /^(export const VERSION = 'v)([^'\r\n]+)'/gm)
  const guides = ['docs', 'en/docs'].map(lang => entry(
    'site/src/content/docs/' + lang + '/getting-started/install.mdx',
    /(\bapsis-)(\d+\.\d+\.\d+)-linux-x86_64\.AppImage\b/g,
  ))
  return [...manifests, landing, ...guides]
}

function main(args) {
  const { check, version } = parseArgs(args)
  // Validate all targets before changing any of them, even if the first mismatch is at the root.
  const files = releaseFiles()
  const target = version ?? files[0].current
  const changes = files.filter(file => file.current !== target)
  for (const { path, current } of changes) console.log(path + ': ' + current + ' -> ' + target)
  if (check) {
    if (changes.length) throw new Error('Version drift in ' + changes.length + ' file(s) for v' + target)
    console.log('OK v' + target + ' (' + files.length + ' files)')
    return
  }

  const written = []
  try {
    for (const item of changes) {
      writeFileSync(item.file, item.replace(target))
      written.push(item)
    }
  } catch (error) {
    for (const item of written.reverse()) writeFileSync(item.file, item.source)
    throw error
  }
  console.log('v' + target + ' · updated ' + changes.length + ' of ' + files.length + ' files')
  console.log('Release checklist / 发版联动清单')
  console.log('  - Finalize CHANGELOG.md and bilingual release notes / 结算变更与双语发布说明')
  console.log('  - Update the dangolab project version label / 更新个人主页作品版本标签')
  console.log('  - Review documentation screenshots and the first-chat guide / 核对文档截图与新手指路图')
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
