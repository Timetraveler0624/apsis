import { useEffect, useState, type ReactNode } from 'react'

interface PanelInfo {
  readonly activePanelId: string | null
}

interface HostObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface ApsisLayoutService {
  readonly panelInfo: HostObservable<PanelInfo>
  selectPanel(panelId: string | null): void
  beginNavigation(): AbortSignal
  toggleSidebar(): void
  openRightbar(track: boolean, fullscreen: boolean): void
  closeRightbar(): void
}

interface ThemeSnapshotLike {
  readonly preference?: string
  readonly active: {
    readonly colorScheme: 'light' | 'dark'
    readonly tokens: Record<string, string>
  }
  readonly fontSizes?: Record<string, number>
  readonly fontFamilies?: Record<string, string>
}

interface ClientContextLike {
  readonly slots: {
    provideRoot(payload: { hooks: { panelInfo: HostObservable<PanelInfo> } }): () => void
    register(
      options: {
        name: string
        children?: Record<string, { kind: string; scope: string }>
      },
      component: (props: RootShellProps) => ReactNode,
    ): () => void
    entries(slotName: string): readonly { options: { key?: string } }[]
  }
  readonly theme: {
    getTheme(): ThemeSnapshotLike
  }
  readonly reflect: {
    provide(name: string, value: unknown): () => Promise<void> | void
  }
  effect(fn: () => () => void, label?: string): void
  on(event: string, listener: (snapshot: ThemeSnapshotLike) => void): () => void
}

interface RootShellProps {
  renderSlot: (
    name: string,
    ownerProps?: Record<string, unknown>,
    options?: { entryKey?: string },
  ) => ReactNode
  usePanelInfo?: <R>(selector: (info: PanelInfo) => R) => R
}

function createObservableState<T>(initial: T): {
  observable: HostObservable<T>
  set(next: T): void
} {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    observable: {
      getSnapshot: () => current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    set(next: T) {
      if (Object.is(current, next)) return
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function applyThemeSnapshotToDom(snapshot: ThemeSnapshotLike, appliedTokens: string[]): string[] {
  if (typeof document === 'undefined') return []
  const scheme = snapshot.active.colorScheme
  document.documentElement.style.colorScheme = scheme
  document.documentElement.setAttribute(
    'data-ds-theme-source',
    snapshot.preference === 'system' ? 'system' : scheme,
  )
  const body = document.body
  if (scheme === 'dark') body.setAttribute('data-ds-dark-theme', '')
  else body.removeAttribute('data-ds-dark-theme')

  for (const prev of appliedTokens) {
    body.style.removeProperty(prev)
  }
  const nextApplied: string[] = []
  for (const [token, value] of Object.entries(snapshot.active.tokens)) {
    body.style.setProperty(token, value)
    nextApplied.push(token)
  }
  return nextApplied
}

function ApsisRootShell(props: RootShellProps) {
  const activePanelId = props.usePanelInfo ? props.usePanelInfo(info => info.activePanelId) : null
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)

  useEffect(() => {
    const handler = () => {
      setSidebarCollapsed(prev => !prev)
    }
    window.addEventListener('apsis:ui-shell:toggle-sidebar', handler)
    return () => {
      window.removeEventListener('apsis:ui-shell:toggle-sidebar', handler)
    }
  }, [])

  return (
    <div
      data-apsis-root-shell="active"
      style={{
        display: 'grid',
        gridTemplateColumns: sidebarCollapsed ? '0px 1fr auto' : '260px 1fr auto',
        width: '100vw',
        height: '100vh',
        overflow: 'hidden',
        position: 'relative',
      }}
    >
      <aside data-apsis-slot="sidebar" style={{ overflow: 'hidden', height: '100%' }}>
        {props.renderSlot('sidebar', {
          collapsed: sidebarCollapsed,
          width: sidebarCollapsed ? 0 : 260,
          drawer: false,
        })}
      </aside>
      <main data-apsis-slot="main" style={{ overflow: 'hidden', height: '100%', position: 'relative' }}>
        {props.renderSlot('main', {}, { entryKey: activePanelId ?? 'conversation' })}
      </main>
      <aside data-apsis-slot="rightbar" style={{ height: '100%', position: 'relative' }}>
        {props.renderSlot('rightbar', {
          width: 360,
          viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 1280,
          canShow: true,
        })}
      </aside>
      <div
        data-apsis-slot="shell.overlay"
        style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 1000 }}
      >
        {props.renderSlot('shell.overlay')}
      </div>
    </div>
  )
}

export const name = 'apsis-ui-shell-client'
export const inject = ['slots', 'theme', 'locale', 'shortcuts']

export function apply(ctx: ClientContextLike): void {
  ctx.effect(() => {
    const panelState = createObservableState<PanelInfo>({ activePanelId: null })
    let navAbort = new AbortController()

    const layout: ApsisLayoutService = {
      panelInfo: panelState.observable,
      selectPanel(panelId: string | null) {
        if (panelId !== null) {
          const exists = ctx.slots.entries('main').some(entry => entry.options.key === panelId)
          if (!exists) {
            throw new Error(`apsis-ui-shell: main panel "${panelId}" is not registered`)
          }
        }
        navAbort.abort()
        panelState.set({ activePanelId: panelId })
      },
      beginNavigation() {
        navAbort.abort()
        navAbort = new AbortController()
        return navAbort.signal
      },
      toggleSidebar() {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('apsis:ui-shell:toggle-sidebar'))
        }
      },
      openRightbar(_track: boolean, _fullscreen: boolean) {
        // Track state reserved for Phase 4 full shell layout store.
      },
      closeRightbar() {
        // Track state reserved for Phase 4 full shell layout store.
      },
    }

    const disposePanelRoot = ctx.slots.provideRoot({
      hooks: { panelInfo: layout.panelInfo },
    })
    const disposeLayoutService = ctx.reflect.provide('layout', layout)
    const disposeRootSlot = ctx.slots.register(
      {
        name: 'root',
        children: {
          sidebar: { kind: 'single', scope: 'root' },
          main: { kind: 'keyed', scope: 'root' },
          rightbar: { kind: 'single', scope: 'root' },
          'shell.bottom': { kind: 'single', scope: 'root' },
          'shell.overlay': { kind: 'list', scope: 'root' },
          'shell.leading': { kind: 'single', scope: 'root' },
        },
      },
      ApsisRootShell,
    )

    return () => {
      navAbort.abort()
      disposeRootSlot()
      disposePanelRoot()
      void disposeLayoutService()
    }
  }, 'apsis-ui-shell: root slot takeover')

  ctx.effect(() => {
    let appliedTokens = applyThemeSnapshotToDom(ctx.theme.getTheme(), [])
    const off = ctx.on('theme/change', (snapshot) => {
      appliedTokens = applyThemeSnapshotToDom(snapshot, appliedTokens)
    })
    return () => {
      off()
      if (typeof document !== 'undefined') {
        for (const token of appliedTokens) {
          document.body.style.removeProperty(token)
        }
      }
    }
  }, 'apsis-ui-shell: theme token sync')
}
