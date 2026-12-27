const metadata = new Set(['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'])
const workspaceSources = new Set(['src', 'test', 'tests', 'eval', 'showcase'])
const cuaPlatform = { win32: 'windows', darwin: 'macos', linux: 'linux' }

function accepts(constraint, value) {
  if (!constraint) return true
  const items = Array.isArray(constraint) ? constraint : [constraint]
  return !items.includes('!' + value) &&
    (items.includes(value) || items.includes('any') || items.every(item => item.startsWith('!')))
}

/** npm's os/cpu allowlists (including negative entries) also apply to pnpm's bundled dependencies. */
export function supportsTarget(manifest, { platform, arch }) {
  return accepts(manifest.os, platform) && accepts(manifest.cpu, arch)
}

/** Accept package-relative paths starting with the package name, including nested node_modules. */
export function keepRuntimeFile(path, { platform, arch }) {
  const parts = path.split(/[\\/]/)
  if (parts.some(part => metadata.has(part))) return false
  if (/\.(?:map|d\.[cm]?ts|tsbuildinfo|lib|pdb|log)$/i.test(parts.at(-1))) return false
  const pkg = parts.slice(parts.lastIndexOf('node_modules') + 1)
  const name = pkg.splice(0, pkg[0]?.startsWith('@') ? 2 : 1).join('/')
  const entry = pkg.join('/')
  const target = platform + '-' + arch

  if (name.startsWith('@apsis-ai/')) return !workspaceSources.has(pkg[0])
  if (name === 'onnxruntime-node' && pkg[0] === 'bin' && /^napi-v\d+$/.test(pkg[1])) {
    return (!pkg[2] || pkg[2] === platform) && (!pkg[3] || pkg[3] === arch)
  }
  if (name === 'node-pty') {
    // Always use the target prebuild. A local node-gyp build or third_party source copy is unused at runtime.
    if (pkg[0] === 'build') return false
    if (pkg[0] === 'prebuilds' && pkg[1]) return pkg[1] === target
    if (pkg[0] === 'third_party') return false
  }
  if (name === '@mixmark-io/domino' && (pkg[0] === 'test' || pkg[0] === '.yarn')) return false
  if (name === 'fs-ext' && pkg[0] === 'build' && pkg[1]) {
    return /^build\/(?:Release|Debug)(?:\/[^/]+\.node)?$/.test(entry)
  }
  if (name === '@deepseek-ai/libreoffice-kit' && pkg[0] === 'frame-forwarding' && pkg[1] === 'prebuilds' && pkg[2]) {
    return pkg[2] === target
  }
  if (name.startsWith('@deepseek-ai/libreoffice-kit-')) {
    const engine = name.slice('@deepseek-ai/libreoffice-kit-'.length)
    return engine === target || (platform === 'linux' && engine === target + '-glibc')
  }
  if (/^@deepseek-ai\/dsh-cua-(?:windows|macos|linux)$/.test(name)) {
    if (name !== '@deepseek-ai/dsh-cua-' + cuaPlatform[platform]) return false
    if (pkg[0] === 'native' && pkg[1] === 'bin' && pkg[2]) {
      return pkg[2] === target || (platform === 'win32' && pkg[2] === 'win-' + arch)
    }
  }
  for (const prefix of ['@koromix/koffi-', '@vscode/ripgrep-', '@deepseek-ai/node-addon-system-']) {
    if (name.startsWith(prefix)) return name === prefix + target
  }
  // Linux Electron links system GLib globally, colliding with sharp's bundled libvips GLib
  // (SharpElectronLinux SIGSEGV). Packaged Linux builds ship @img/sharp-wasm32 instead.
  if (platform === 'linux' && /^@img\/sharp-(?:libvips-)?linux(?:musl)?-/.test(name)) return false
  return true
}
