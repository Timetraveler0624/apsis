import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { keepRuntimeFile, supportsTarget } from './runtime-file-policy.mjs'
import { verifyRuntime } from './verify-runtime.mjs'

const require = createRequire(import.meta.url)
const desktop = resolve(import.meta.dirname, '..')
const repo = resolve(desktop, '../..')
const host = join(repo, 'apps', 'host')
const staging = join(desktop, '.packaging')
const intelMac = join(import.meta.dirname, 'macos-x64')
const linuxSharp = join(import.meta.dirname, 'linux-sharp')
const manifestCache = new Map()
const manifest = dir => {
  let cached = manifestCache.get(dir)
  if (!cached) {
    cached = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    manifestCache.set(dir, cached)
  }
  return cached
}
const app = manifest(desktop)
const electron = require('electron')
const electronInfo = JSON.parse(execFileSync(electron, [
  '--expose-internals',
  '-p',
  'JSON.stringify({ versions: process.versions, platform: process.platform, arch: process.arch })',
], {
  encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
}))
const versions = electronInfo.versions
assert.equal(versions.electron, require('electron/package.json').version)
const pnpm = dirname(require.resolve('pnpm'))
const pnpmVersion = manifest(pnpm).version
assert.equal(pnpmVersion, app.devDependencies.pnpm)
assert.equal('pnpm@' + pnpmVersion, manifest(repo).packageManager)

/**
 * Resolve every kept production dependency edge directly out of a pnpm package directory.
 * Returns a deterministic sorted array of `{ name, source, pkg }` records.
 */
function createEdgeResolver(target) {
  const edgeCache = new Map()
  return fromSource => {
    let cached = edgeCache.get(fromSource)
    if (cached) return cached
    const pkg = manifest(fromSource)
    const local = createRequire(join(fromSource, 'package.json'))
    const rawNames = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })
    if (pkg.name === 'sharp' && target.platform === 'linux') rawNames.push('@img/sharp-wasm32')
    const names = [...new Set(rawNames)].sort()
    const edges = []
    for (const name of names) {
      if (!keepRuntimeFile(name, target)) continue
      // ONNX 1.31 ships only Apple Silicon binaries on macOS. Resolve the entire Intel
      // package and its matching JS dependencies together, without mixing binary versions.
      // Linux Electron links system GLib globally, causing native sharp-linux-x64 to SIGSEGV;
      // resolve the matching @img/sharp-wasm32 backend and its @emnapi/runtime dependency instead.
      const link = name === 'onnxruntime-node' && target.platform === 'darwin' && target.arch === 'x64'
        ? join(intelMac, 'node_modules', name)
        : name === '@img/sharp-wasm32' && pkg.name === 'sharp' && target.platform === 'linux'
          ? join(linuxSharp, 'node_modules', name)
          : local.resolve.paths(name)?.filter(dir => dir.startsWith(repo + sep))
              .map(dir => join(dir, name)).find(dir => existsSync(join(dir, 'package.json')))
      if (!link) {
        if (pkg.optionalDependencies?.[name] || pkg.peerDependenciesMeta?.[name]?.optional) continue
        throw new Error(`Missing ${name} required by ${pkg.name}. Run pnpm install for the target architecture.`)
      }
      const source = realpathSync.native(link)
      const childPkg = manifest(source)
      if (name === '@img/sharp-wasm32' && pkg.name === 'sharp') {
        assert.equal(childPkg.version, pkg.version, `Pinned @img/sharp-wasm32 (${childPkg.version}) must match sharp (${pkg.version})`)
      }
      if (!supportsTarget(childPkg, target)) continue
      edges.push({ name, source, pkg: childPkg })
    }
    edgeCache.set(fromSource, edges)
    return edges
  }
}

/**
 * Walk actual installed production edges, preserving workspace patches, native payloads, and exact
 * per-edge version resolution while keeping nesting as shallow as possible (avoiding Windows MAX_PATH).
 *
 * Invariants enforced:
 * 1. Never overwrite an existing `parent.children` entry (unique physical `dest` per staged package).
 * 2. Reuse an ancestor's already-placed `name@version` ONLY when every direct edge of `source` is
 *    version-compatible with what that ancestor already sees (and merge no conflicting versions).
 * 3. Place any shadowed dependency at the HIGHEST ancestor in `owner`'s chain where `name` is free
 *    and its own dependencies do not collide with that ancestor's existing bindings, keeping conflicting
 *    peer subtrees as flat depth-1 siblings rather than chaining 3-4 nested `node_modules` levels.
 */
function productionTree(destination, target) {
  const resolveEdges = createEdgeResolver(target)
  const rootPkg = manifest(host)
  const root = { name: rootPkg.name, source: host, dest: destination, pkg: rootPkg, children: new Map(), parent: null }
  const packages = [root]

  const lookupVisible = (node, name) => {
    for (let cursor = node; cursor; cursor = cursor.parent) {
      const hit = cursor.children.get(name)
      if (hit) return hit
    }
    return undefined
  }

  // Check whether every direct dependency of `source` is free of version conflict if `source` were
  // placed as a child of `candidateParent` (i.e., looking up deps from `candidateParent` would either
  // see the exact same version or nothing yet).
  const compatibleUnder = (candidateParent, source) => {
    for (const edge of resolveEdges(source)) {
      const existing = lookupVisible(candidateParent, edge.name)
      if (existing && existing.pkg.version !== edge.pkg.version) return false
    }
    return true
  }

  for (const owner of packages) {
    for (const { name, source, pkg: childPkg } of resolveEdges(owner.source)) {
      const visible = lookupVisible(owner, name)
      if (visible?.source === source) continue

      // Build ancestor chain from highest legal host down to `owner`:
      // Stop climbing above the node that currently shadows `name`, since placing `name` above that
      // node would still be shadowed for `owner`.
      const candidates = []
      for (let cursor = owner; cursor; cursor = cursor.parent) {
        if (cursor.children.has(name)) break
        candidates.push(cursor)
      }
      // `candidates` is ordered deepest -> shallowest; reverse to prefer highest (shallowest) legal slot.
      candidates.reverse()

      // First pass: highest ancestor where `source`'s own deps don't conflict with already-visible versions.
      let parent = candidates.find(candidate => compatibleUnder(candidate, source))
      // Second pass: if every legal ancestor has a conflicting peer already hoisted, place as high as
      // legal without overwriting an existing slot; its conflicting child dep will shadow locally.
      if (!parent) {
        parent = candidates[0] ?? owner
      }
      assert(!parent.children.has(name), `Duplicate destination slot for ${name} under ${parent.dest}`)

      const child = {
        name,
        source,
        dest: join(parent.dest, 'node_modules', name),
        pkg: childPkg,
        children: new Map(),
        parent,
      }
      parent.children.set(name, child)
      packages.push(child)
    }
  }

  // Verify 0 duplicate destinations before copying a single byte.
  const seenDest = new Set()
  for (const node of packages) {
    assert(!seenDest.has(node.dest), `Duplicate staged destination directory: ${node.dest}`)
    seenDest.add(node.dest)
  }
  return packages
}

/**
 * Independently walk the materialized `host` directory on disk using Node's real `createRequire`
 * resolution against pnpm's original source tree and assert 0 missing edges and 0 version drift.
 */
function verifyOnDiskResolutionParity(destination, target) {
  const resolveEdges = createEdgeResolver(target)
  const visited = new Set()
  const queue = [[host, destination]]
  let checkedEdges = 0
  while (queue.length > 0) {
    const [srcDir, stagedDir] = queue.shift()
    const key = srcDir + '=>' + stagedDir
    if (visited.has(key)) continue
    visited.add(key)
    const stgReq = createRequire(join(stagedDir, 'package.json'))
    for (const edge of resolveEdges(srcDir)) {
      const stgLink = stgReq.resolve.paths(edge.name)
        ?.filter(dir => dir.startsWith(destination + sep))
        .map(dir => join(dir, edge.name))
        .find(dir => existsSync(join(dir, 'package.json')))
      assert(stgLink, `Unresolved staged edge on disk: ${manifest(srcDir).name} -> ${edge.name}`)
      const stgPkg = manifest(stgLink)
      assert.equal(
        stgPkg.version,
        edge.pkg.version,
        `On-disk resolution drift for ${manifest(srcDir).name} -> ${edge.name}: expected ${edge.pkg.version}, got ${stgPkg.version}`,
      )
      checkedEdges += 1
      queue.push([edge.source, stgLink])
    }
  }
  return checkedEdges
}

function copyHost(destination, target) {
  const packages = productionTree(destination, target)
  for (const { source, dest, pkg } of packages) {
    const workspace = pkg.name.startsWith('@apsis-ai/')
    cpSync(source, dest, {
      recursive: true, dereference: true,
      filter(file) {
        if (file === source) return true
        const path = relative(source, file)
        const first = path.split(sep, 1)[0]
        if (first === 'node_modules') return false
        if (workspace && !pkg.files.includes(first) && !['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'].includes(first)) return false
        return keepRuntimeFile(pkg.name + '/' + path, target)
      },
    })
  }
  const checkedEdges = verifyOnDiskResolutionParity(destination, target)
  console.log(`Staged Host and ${packages.length - 1} production packages (${checkedEdges} on-disk edges verified, 0 drift)`)
}

function copyPnpm(runtime, target) {
  const dest = join(runtime, 'pnpm')
  for (const entry of ['bin/pnpm.mjs', 'dist', 'LICENSE', 'package.json']) {
    cpSync(join(pnpm, entry), join(dest, entry), {
      recursive: true, dereference: true,
      filter(file) {
        if (!keepRuntimeFile(relative(pnpm, file), target)) return false
        if (existsSync(join(file, 'package.json')) && statSync(file).isDirectory()) {
          return supportsTarget(manifest(file), target)
        }
        return true
      },
    })
  }
}

function writeLaunchers(runtime) {
  const bin = join(runtime, 'bin')
  mkdirSync(bin)
  const winHeader = [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    'if not defined APSIS_DESKTOP_NODE_EXECUTABLE set "APSIS_DESKTOP_NODE_EXECUTABLE=%DSH_DESKTOP_NODE_EXECUTABLE%"',
    'if not defined APSIS_DESKTOP_NODE_EXECUTABLE exit /b 1',
  ]
  // Pure POSIX shell built-ins only — no external `dirname` lookup, so shims work under an empty PATH (D1-R2-01).
  const posixBinDir = [
    'case "$0" in',
    '  */*) BIN_DIR="${0%/*}" ;;',
    '  *) BIN_DIR="." ;;',
    'esac',
    'BIN_DIR="$(CDPATH= cd -- "${BIN_DIR:-/}" && pwd)"',
  ].join('\n')
  const posixExec = 'exec "${APSIS_DESKTOP_NODE_EXECUTABLE:-${DSH_DESKTOP_NODE_EXECUTABLE:?}}" --expose-internals'

  writeFileSync(join(bin, 'node.cmd'), [...winHeader, '"%APSIS_DESKTOP_NODE_EXECUTABLE%" --expose-internals %*', ''].join('\r\n'))
  writeFileSync(join(bin, 'node'), ['#!/bin/sh', 'export ELECTRON_RUN_AS_NODE=1', `${posixExec} "$@"`, ''].join('\n'), { mode: 0o755 })

  writeFileSync(join(bin, 'pnpm.cmd'), [...winHeader, '"%APSIS_DESKTOP_NODE_EXECUTABLE%" --expose-internals "%~dp0..\\pnpm\\bin\\pnpm.mjs" %*', ''].join('\r\n'))
  writeFileSync(join(bin, 'pnpm'), ['#!/bin/sh', 'export ELECTRON_RUN_AS_NODE=1', posixBinDir, `${posixExec} "$BIN_DIR/../pnpm/bin/pnpm.mjs" "$@"`, ''].join('\n'), { mode: 0o755 })

  writeFileSync(join(bin, 'dsh.cmd'), [...winHeader, 'set "ELECTRON_NO_ASAR="', '"%APSIS_DESKTOP_NODE_EXECUTABLE%" --expose-internals "%~dp0..\\..\\app.asar\\host\\lib\\dsh-cli-entry.js" %*', ''].join('\r\n'))
  writeFileSync(join(bin, 'dsh'), ['#!/bin/sh', 'export ELECTRON_RUN_AS_NODE=1', 'unset ELECTRON_NO_ASAR', posixBinDir, `${posixExec} "$BIN_DIR/../../app.asar/host/lib/dsh-cli-entry.js" "$@"`, ''].join('\n'), { mode: 0o755 })
}

function prepare(target) {
  const { platform, arch } = target
  if (platform !== 'darwin') {
    assert.equal(
      `${electronInfo.platform}-${electronInfo.arch}`,
      `${platform}-${arch}`,
      `Local Electron binary is ${electronInfo.platform}-${electronInfo.arch}, cannot stage runtime for ${platform}-${arch}`,
    )
  }
  const root = join(staging, `${platform}-${arch}`)
  mkdirSync(staging, { recursive: true })
  assert(!lstatSync(staging).isSymbolicLink() && dirname(root) === staging, 'Unsafe packaging directory')
  if (existsSync(root)) {
    assert(lstatSync(root).isDirectory() && dirname(realpathSync.native(root)) === realpathSync.native(staging))
    rmSync(root, { recursive: true, maxRetries: 3 })
  }
  console.log(`Preparing ${root}`)
  copyHost(join(root, 'host'), target)
  const runtime = join(root, 'runtime')
  copyPnpm(runtime, target)
  writeLaunchers(runtime)
  const info = {
    schemaVersion: 1, apsisVersion: app.version, electronVersion: versions.electron,
    nodeVersion: versions.node, pnpmVersion, platform, arch,
  }
  writeFileSync(join(runtime, 'versions.json'), JSON.stringify(info, null, 2) + '\n')
  verifyRuntime(root, target)
  console.log('Verified runtime', info)
}

const targets = { '--win': ['win32', 'x64'], '--linux': ['linux', 'x64'], '--mac': ['darwin', 'arm64', 'x64'] }
const flag = process.argv[2]
const [platform, ...arches] = flag ? targets[flag] ?? [] : [process.platform, process.arch]
assert(platform && platform === process.platform, 'Build on the target OS with the corresponding native dependencies')
const cli = join(pnpm, 'bin/pnpm.mjs')
if (platform === 'darwin') {
  if (arches.length > 1) {
    // pnpm normally links optional packages only for the build machine's CPU.
    execFileSync(process.execPath, [cli, 'install', '--frozen-lockfile', ...arches.map(arch => '--cpu=' + arch)],
      { cwd: repo, stdio: 'inherit' })
  }
  if (arches.includes('x64')) {
    execFileSync(process.execPath, [cli, '--ignore-workspace', 'install', '--frozen-lockfile', '--ignore-scripts'],
      { cwd: intelMac, stdio: 'inherit' })
  }
} else if (platform === 'linux') {
  execFileSync(process.execPath, [cli, '--ignore-workspace', 'install', '--frozen-lockfile', '--ignore-scripts'],
    { cwd: linuxSharp, stdio: 'inherit' })
}
for (const arch of arches) prepare({ platform, arch })
