import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopUpdateCoordinator, type UpdateCandidate } from '../src/update-coordinator.js'

const next = { version: '0.2.0', notes: 'One\nTwo' }
const interval = 4 * 60 * 60_000

function setup(overrides: Partial<ConstructorParameters<typeof DesktopUpdateCoordinator>[0]> = {}) {
  const verify = vi.fn(async () => {})
  const quitAndInstall = vi.fn(async () => {})
  const dispose = vi.fn()
  const download = vi.fn(async (progress: (percent: number) => void) => {
    for (const step of [-10, 25, 25.75, NaN, Infinity, 12, 101]) progress(step)
    return { verify, quitAndInstall, dispose }
  })
  const check = vi.fn<(source: 'auto' | 'mirror' | 'github') => Promise<UpdateCandidate | null>>(async () => ({ ...next, download }))
  const notify = vi.fn()
  const persist = vi.fn()
  const persistSource = vi.fn()
  const coordinator = new DesktopUpdateCoordinator({
    isPackaged: true, mode: 'prod', smoke: false, currentVersion: '0.1.0',
    persist, persistSource, notify, check, ...overrides,
  })
  const statuses = () => notify.mock.calls.map(([state]) => state.status)
  return { coordinator, check, download, verify, quitAndInstall, dispose, notify, persist, persistSource, statuses }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('background update policy', () => {
  it.each([
    { isPackaged: false }, { smoke: true }, { mode: 'dev' }, { mode: 'clean' }, { mode: 'custom' },
  ] as const)('makes no requests, including via manual actions, in %j', async options => {
    const { coordinator, check, persist, persistSource } = setup(options)
    expect(coordinator.snapshot).toEqual({ currentVersion: '0.1.0', autoCheck: false, source: 'auto', status: 'disabled' })
    coordinator.setAutoCheck(true)
    coordinator.setUpdateSource('mirror')
    await coordinator.check()
    await vi.advanceTimersByTimeAsync(interval * 2)
    expect(check).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(persistSource).not.toHaveBeenCalled()
  })

  it('delays the first check and retries on the four-hour schedule after a network error', async () => {
    const { coordinator, check, statuses } = setup()
    check.mockRejectedValueOnce(new Error('Unreachable')).mockResolvedValueOnce(null)
    expect(coordinator.snapshot.autoCheck).toBe(true)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(check).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(statuses()).toEqual(['checking', 'check-error'])
    await vi.advanceTimersByTimeAsync(interval - 1)
    expect(check).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(coordinator.snapshot.status).toBe('up-to-date')
    coordinator.dispose()
    await vi.advanceTimersByTimeAsync(interval)
    expect(check).toHaveBeenCalledTimes(2)
  })

  it('persists a boolean without scheduling when opted out and still accepts explicit checks', async () => {
    const { coordinator, check, persist } = setup({ autoCheck: false })
    check.mockResolvedValue(null)
    await vi.advanceTimersByTimeAsync(interval)
    expect(check).not.toHaveBeenCalled()
    expect(() => coordinator.setAutoCheck('true')).toThrow(TypeError)
    persist.mockImplementationOnce(() => { throw Error('disk full') })
    expect(() => coordinator.setAutoCheck(true)).toThrow()
    expect(coordinator.snapshot.autoCheck).toBe(false)
    coordinator.setAutoCheck(true)
    coordinator.setAutoCheck(true)
    await vi.advanceTimersByTimeAsync(30_000)
    coordinator.setAutoCheck(false)
    expect(persist.mock.calls).toEqual([[true], [true], [false]])
    await vi.advanceTimersByTimeAsync(interval)
    expect(check).toHaveBeenCalledTimes(1)
    expect((await coordinator.check()).status).toBe('up-to-date')
    expect(check).toHaveBeenCalledTimes(2)
  })

  it('does not download a manual release or issue a second request while checking', async () => {
    const { coordinator, check, download, statuses } = setup()
    check.mockResolvedValue(next)
    const result = coordinator.check()
    expect((await coordinator.check()).status).toBe('checking')
    expect(await result).toMatchObject({ ...next, status: 'manual-download' })
    const shutdown = vi.fn()
    await coordinator.install(true, shutdown)
    await vi.advanceTimersByTimeAsync(interval)
    expect(check).toHaveBeenCalledTimes(1)
    expect(shutdown).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(statuses()).toEqual(['checking', 'manual-download'])
  })

  it('ignores stale in-flight work and tears down timers on dispose', async () => {
    const { coordinator, download, statuses } = setup()
    const result = coordinator.check()
    coordinator.dispose()
    await result
    expect(download).not.toHaveBeenCalled()
    expect(statuses()).toEqual(['checking'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('validates, persists and passes update source selection and clears stale check errors on switch', async () => {
    const { coordinator, check, persistSource } = setup({ autoCheck: false, source: 'github' })
    expect(coordinator.snapshot.source).toBe('github')
    expect(() => coordinator.setUpdateSource('https://evil.example')).toThrow(TypeError)
    check.mockRejectedValueOnce(new Error('GitHub blocked'))
    expect((await coordinator.check()).status).toBe('check-error')
    expect(check).toHaveBeenLastCalledWith('github')

    persistSource.mockImplementationOnce(() => { throw new Error('disk full') })
    expect(() => coordinator.setUpdateSource('mirror')).toThrow('disk full')
    expect(coordinator.snapshot.source).toBe('github')
    expect(coordinator.snapshot.status).toBe('check-error')

    expect(coordinator.setUpdateSource('mirror')).toMatchObject({ source: 'mirror', status: 'idle' })
    expect(persistSource).toHaveBeenLastCalledWith('mirror')
    check.mockResolvedValueOnce({ ...next, resolvedSource: 'mirror', download: async () => ({ resolvedSource: 'mirror', verify: async () => {}, quitAndInstall: async () => {} }) })
    expect(await coordinator.check()).toMatchObject({ source: 'mirror', resolvedSource: 'mirror', status: 'ready' })
    expect(check).toHaveBeenLastCalledWith('mirror')

    // Source changes are ignored while an active check/download/install is running.
    let releaseCheck!: () => void
    const busy = setup({
      autoCheck: false,
      check: () => new Promise<UpdateCandidate | null>(resolve => { releaseCheck = () => resolve(null) }),
    })
    const pending = busy.coordinator.check()
    expect(busy.coordinator.setUpdateSource('github').source).toBe('auto')
    expect(busy.persistSource).not.toHaveBeenCalled()
    releaseCheck()
    await pending
  })

  it('clears manual-download on source switch and keeps Releases fallback for install-error (D3-R2-06)', async () => {
    const mirrorUrl = 'https://dl.dangolab.com/apsis/apsis-0.2.0-mac-arm64.dmg'
    const { coordinator, check } = setup({ autoCheck: false, source: 'mirror' })
    check.mockResolvedValueOnce({ ...next, resolvedSource: 'mirror', downloadUrl: mirrorUrl })
    expect(await coordinator.check()).toMatchObject({ status: 'manual-download', resolvedSource: 'mirror' })
    expect(coordinator.downloadUrl).toBe(mirrorUrl)

    // Switching source clears manual-download back to idle and resets downloadUrl so the new source can be checked.
    expect(coordinator.setUpdateSource('github')).toMatchObject({ source: 'github', status: 'idle' })
    expect(coordinator.downloadUrl).toBe('https://github.com/Timetraveler0624/apsis/releases/latest')
    check.mockResolvedValueOnce({
      ...next,
      resolvedSource: 'github',
      downloadUrl: 'https://github.com/Timetraveler0624/apsis/releases/latest',
    })
    expect(await coordinator.check()).toMatchObject({ status: 'manual-download', resolvedSource: 'github' })
    expect(coordinator.downloadUrl).toBe('https://github.com/Timetraveler0624/apsis/releases/latest')

    // Even when a ready mirror package fails install, `downloadUrl` exposes the Releases fallback page.
    const installFail = setup({
      autoCheck: false,
      source: 'mirror',
      check: async () => ({
        ...next,
        resolvedSource: 'mirror',
        downloadUrl: 'https://dl.dangolab.com/apsis/apsis-0.2.0-win-x64.exe',
        download: async () => ({
          resolvedSource: 'mirror',
          downloadUrl: 'https://dl.dangolab.com/apsis/apsis-0.2.0-win-x64.exe',
          verify: async () => {},
          quitAndInstall: async () => { throw new Error('spawn failed') },
        }),
      }),
    })
    await installFail.coordinator.check()
    expect((await installFail.coordinator.install(true, async () => {})).status).toBe('install-error')
    expect(installFail.coordinator.downloadUrl).toBe('https://github.com/Timetraveler0624/apsis/releases/latest')
  })

  it('transitions verifying -> downloading cleanly on mid-verify failover and avoids redundant second verify (D3-R2-07)', async () => {
    const notify = vi.fn()
    const verify = vi.fn(async () => {})
    const coordinator = new DesktopUpdateCoordinator({
      isPackaged: true,
      mode: 'prod',
      smoke: false,
      currentVersion: '0.1.0',
      autoCheck: false,
      persist: vi.fn(),
      persistSource: vi.fn(),
      notify,
      check: async () => ({
        ...next,
        resolvedSource: 'mirror',
        download: async (progress, onVerifying) => {
          progress(100, 'mirror', false)
          onVerifying?.('mirror')
          // Simulate primary checksum failure followed by fallback download & single verify on github
          progress(0, 'github', true)
          progress(60, 'github', false)
          onVerifying?.('github')
          return {
            resolvedSource: 'github',
            verify,
            quitAndInstall: async () => {},
          }
        },
      }),
    })
    expect(await coordinator.check()).toMatchObject({ status: 'ready', resolvedSource: 'github' })
    expect(verify).not.toHaveBeenCalled()
    expect(notify.mock.calls.map(([s]) => `${s.status}:${s.resolvedSource ?? '-'}:${s.percent ?? '-'}`)).toEqual([
      'checking:-:-',
      'downloading:mirror:0',
      'downloading:mirror:100',
      'verifying:mirror:-',
      'downloading:github:0',
      'downloading:github:60',
      'verifying:github:-',
      'ready:github:-',
    ])
    await coordinator.install(true, async () => {})
    expect(verify).toHaveBeenCalledOnce()
  })
})

describe('download and explicit restart', () => {
  it('releases a ready download on normal exit and a late download after disposal', async () => {
    const ready = setup()
    await ready.coordinator.check()
    expect(ready.dispose).not.toHaveBeenCalled()
    ready.coordinator.dispose()
    ready.coordinator.dispose()
    expect(ready.dispose).toHaveBeenCalledOnce()
    expect(ready.quitAndInstall).not.toHaveBeenCalled()

    const late = setup()
    const running = late.coordinator.check()
    await Promise.resolve()
    expect(late.download).toHaveBeenCalledOnce()
    late.coordinator.dispose()
    await running
    expect(late.verify).not.toHaveBeenCalled()
    expect(late.dispose).toHaveBeenCalledOnce()
  })

  it('releases the proxy on either integrity failure without discarding a valid update on a draft veto', async () => {
    const { coordinator, dispose, verify } = setup()
    verify.mockRejectedValueOnce(Error('invalid'))
    expect((await coordinator.check()).status).toBe('check-error')
    expect(dispose).toHaveBeenCalledOnce()
    await coordinator.check()
    await coordinator.install(false, vi.fn())
    expect(dispose).toHaveBeenCalledOnce()
    verify.mockRejectedValueOnce(Error('changed'))
    expect((await coordinator.install(true, vi.fn())).status).toBe('install-error')
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('publishes bounded, monotonic progress and verifies again before shutting down exactly once', async () => {
    const { coordinator, notify, statuses, check, verify, quitAndInstall } = setup()
    expect(await coordinator.check()).toMatchObject({ status: 'ready', ...next })
    expect(Object.isFrozen(coordinator.snapshot)).toBe(true)
    expect(statuses()).toEqual(['checking', 'downloading', 'downloading', 'downloading', 'verifying', 'ready'])
    expect(notify.mock.calls.map(([s]) => s.percent).filter(value => value !== undefined)).toEqual([0, 25, 100])
    expect(verify).toHaveBeenCalledOnce()
    expect(quitAndInstall).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(interval)
    await coordinator.check()
    expect(check).toHaveBeenCalledOnce()
    const shutdown = vi.fn(async () => {})
    await Promise.all([coordinator.install(true, shutdown), coordinator.install(true, shutdown)])
    expect(verify).toHaveBeenCalledTimes(2)
    expect(shutdown).toHaveBeenCalledOnce()
    expect(quitAndInstall).toHaveBeenCalledOnce()
    expect(shutdown.mock.invocationCallOrder[0]).toBeGreaterThan(verify.mock.invocationCallOrder[1]!)
    expect(quitAndInstall.mock.invocationCallOrder[0]).toBeGreaterThan(shutdown.mock.invocationCallOrder[0]!)
    expect(coordinator.snapshot.status).toBe('installing')
  })

  it('resets download progress and updates resolvedSource & downloadUrl on mid-download source failover (D3-R1-07/08)', async () => {
    const notify = vi.fn()
    const coordinator = new DesktopUpdateCoordinator({
      isPackaged: true,
      mode: 'prod',
      smoke: false,
      currentVersion: '0.1.0',
      autoCheck: false,
      persist: vi.fn(),
      persistSource: vi.fn(),
      notify,
      check: async () => ({
        ...next,
        resolvedSource: 'mirror',
        downloadUrl: 'https://dl.dangolab.com/apsis/apsis-0.2.0-win-x64.exe',
        download: async progress => {
          progress(100, 'mirror', false)
          progress(0, 'github', true)
          progress(10, 'github', false)
          progress(55, 'github', false)
          return {
            resolvedSource: 'github',
            downloadUrl: 'https://github.com/Timetraveler0624/apsis/releases/latest',
            verify: async () => {},
            quitAndInstall: async () => {},
          }
        },
      }),
    })
    const result = await coordinator.check()
    expect(result).toMatchObject({ status: 'ready', resolvedSource: 'github' })
    expect(coordinator.downloadUrl).toBe('https://github.com/Timetraveler0624/apsis/releases/latest')
    const downloadFrames = notify.mock.calls
      .map(([s]) => s)
      .filter(s => s.status === 'downloading')
      .map(s => ({ source: s.resolvedSource, percent: s.percent }))
    expect(downloadFrames).toEqual([
      { source: 'mirror', percent: 0 },
      { source: 'mirror', percent: 100 },
      { source: 'github', percent: 0 },
      { source: 'github', percent: 10 },
      { source: 'github', percent: 55 },
    ])
  })

  it('does not expose a corrupted download as ready and can retry', async () => {
    const { coordinator, download, verify } = setup()
    download.mockRejectedValueOnce(new Error('network'))
    verify.mockRejectedValueOnce(new Error('checksum'))
    expect((await coordinator.check()).status).toBe('check-error')
    expect((await coordinator.check()).status).toBe('check-error')
    expect((await coordinator.check()).status).toBe('ready')
    expect(download).toHaveBeenCalledTimes(3)
  })

  it('keeps a live window on save veto or cache mismatch, re-downloads and waits for a new restart request', async () => {
    const { coordinator, download, verify, quitAndInstall } = setup()
    const shutdown = vi.fn()
    await coordinator.check()
    expect(await coordinator.install(false, shutdown)).toMatchObject({ status: 'install-error', ...next })
    verify.mockRejectedValueOnce(Error('changed'))
    expect((await coordinator.install(true, shutdown)).status).toBe('install-error')
    expect((await coordinator.install(true, shutdown)).status).toBe('ready')
    expect(download).toHaveBeenCalledTimes(2)
    expect(shutdown).not.toHaveBeenCalled()
    expect(quitAndInstall).not.toHaveBeenCalled()
  })

  it('blocks installation on failed shutdown and returns a retryable state for a failed installer', async () => {
    const { coordinator, quitAndInstall } = setup()
    await coordinator.check()
    const shutdown = vi.fn(async () => {}).mockRejectedValueOnce(Error('Host shutdown failed'))
    quitAndInstall.mockRejectedValueOnce(Error('installer failed'))
    expect((await coordinator.install(true, shutdown)).status).toBe('install-error')
    expect(quitAndInstall).not.toHaveBeenCalled()
    expect((await coordinator.install(true, shutdown)).status).toBe('install-error')
    expect((await coordinator.install(true, shutdown)).status).toBe('ready')
    expect(quitAndInstall).toHaveBeenCalledTimes(1)
    expect((await coordinator.install(true, shutdown)).status).toBe('installing')
    expect(quitAndInstall).toHaveBeenCalledTimes(2)
  })
})
