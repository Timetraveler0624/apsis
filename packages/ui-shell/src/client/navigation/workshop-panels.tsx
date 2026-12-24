import { useEffect, useState, type ReactNode } from 'react'
import type { ShellTranslate } from '../i18n.js'

/**
 * Full-page panels owned by Apsis itself (each renders its own `ApsisPageCloseButton`
 * and `usePageEscapeToClose` chrome) plus the default conversation main slot key.
 */
export const APSIS_OWN_PAGE_PANEL_IDS: ReadonlySet<string> = new Set([
  'conversation',
  'apsis-settings',
  'settings',
  'apsis-memory',
  'memory',
  'memory-profiles',
  'apsis-lounge',
  'lounge',
  'group-chat',
])

export const APSIS_WORKSHOP_AUTOMATION_PANEL_ID = 'apsis-automation'
const HIDDEN_WORKSHOP_PANEL_IDS: ReadonlySet<string> = new Set(['schedules'])

export function normalizeWorkshopPanelId(panelId: string | null | undefined): string | null {
  const id = panelId?.trim()
  return id === 'schedules' ? APSIS_WORKSHOP_AUTOMATION_PANEL_ID : id || null
}

const FALLBACK_MAIN_PANEL_ORDER: Readonly<Record<string, number>> = {
  plugins: 0,
  'dsh-market': 5,
  [APSIS_WORKSHOP_AUTOMATION_PANEL_ID]: 10,
}

export interface WorkshopPanelSlotEntryLike {
  readonly options: {
    readonly id?: string
    readonly key?: string
    readonly order?: number
    readonly label?: string | (() => string)
  }
}

export interface WorkshopSlotsRegistryLike {
  entries?(slotName: string): readonly WorkshopPanelSlotEntryLike[]
  entriesOfSlot?(slotName: string): readonly WorkshopPanelSlotEntryLike[]
  subscribe?(slotName: string, listener: () => void): () => void
}

export interface WorkshopContextLike {
  readonly slots?: WorkshopSlotsRegistryLike
  readonly locale?: {
    subscribe?(listener: () => void): () => void
  }
}

export interface WorkshopPanelItem {
  readonly id: string
  readonly label: string
  readonly order: number
  /** True when registered in DSH's `sidebar.panellist` slot (eligible for native `sidebar.panel.icon` factory rendering). */
  readonly hasPanellistIcon: boolean
}

export function isApsisOwnPagePanel(panelId: string | null | undefined): boolean {
  if (!panelId) return false
  return APSIS_OWN_PAGE_PANEL_IDS.has(panelId.trim())
}

/**
 * Returns `true` when `panelId` refers to a host or third-party extension full-page panel
 * (such as `plugins`, `dsh-market`, `apsis-automation`, or future community panels) that belongs
 * under Apsis's Workshop rail anchor and universal `.pageShell` close/switcher chrome.
 */
export function isWorkshopHostPanel(panelId: string | null | undefined): panelId is string {
  if (typeof panelId !== 'string') return false
  const trimmed = panelId.trim()
  return trimmed.length > 0 && !APSIS_OWN_PAGE_PANEL_IDS.has(trimmed)
}

function resolveSlotLabelSafe(label: string | (() => string) | undefined): string | undefined {
  if (typeof label === 'function') {
    try {
      const value = label()
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
    } catch {
      return undefined
    }
  }
  return typeof label === 'string' && label.trim().length > 0 ? label.trim() : undefined
}

export function resolveWorkshopFallbackLabel(panelId: string, t: ShellTranslate): string {
  switch (panelId) {
    case 'plugins':
      return t('workshop.fallback.plugins')
    case 'dsh-market':
      return t('workshop.fallback.market')
    case 'schedules':
    case APSIS_WORKSHOP_AUTOMATION_PANEL_ID:
      return t('workshop.fallback.schedules')
    default:
      return panelId
  }
}

/**
 * Pure projection of live Workshop full-page panels from DSH's `sidebar.panellist` slot
 * (cross-checked against registered `main` panel keys so unmounted ghosts are never listed),
 * with a clean fallback to non-Apsis `main` panel keys when `sidebar.panellist` is absent.
 */
export function readWorkshopPanels(
  slots: WorkshopSlotsRegistryLike | undefined,
  t: ShellTranslate,
): readonly WorkshopPanelItem[] {
  if (!slots) return []

  const readEntries = (slotName: string): readonly WorkshopPanelSlotEntryLike[] => {
    try {
      if (typeof slots.entriesOfSlot === 'function') {
        const winners = slots.entriesOfSlot(slotName)
        if (winners.length > 0) return winners
      }
      return typeof slots.entries === 'function' ? slots.entries(slotName) : []
    } catch {
      return []
    }
  }

  const mainEntries = readEntries('main')
  const mainKeys = new Set<string>()
  for (const entry of mainEntries) {
    const key = entry?.options?.key?.trim()
    if (key) mainKeys.add(key)
  }

  const panellistEntries = readEntries('sidebar.panellist')
  const seen = new Set<string>()
  const collected: Array<{ readonly item: WorkshopPanelItem; readonly index: number }> = []

  for (let index = 0; index < panellistEntries.length; index += 1) {
    const entry = panellistEntries[index]
    const id = entry?.options?.id?.trim()
    if (!id || APSIS_OWN_PAGE_PANEL_IDS.has(id) || HIDDEN_WORKSHOP_PANEL_IDS.has(id) || seen.has(id)) continue
    if (mainKeys.size > 0 && !mainKeys.has(id)) continue
    seen.add(id)
    const label = resolveSlotLabelSafe(entry?.options?.label) ?? resolveWorkshopFallbackLabel(id, t)
    const rawOrder = entry?.options?.order
    const order = typeof rawOrder === 'number' && Number.isFinite(rawOrder) ? rawOrder : 0
    collected.push({
      index,
      item: {
        id,
        label,
        order,
        hasPanellistIcon: true,
      },
    })
  }

  // Automation only registers on main. Its presence must not suppress the main-only fallback.
  const mainOnly = collected.length === 0
  for (const key of mainKeys) {
    if (!mainOnly && key !== APSIS_WORKSHOP_AUTOMATION_PANEL_ID) continue
    if (seen.has(key) || APSIS_OWN_PAGE_PANEL_IDS.has(key) || HIDDEN_WORKSHOP_PANEL_IDS.has(key)) continue
    const order = FALLBACK_MAIN_PANEL_ORDER[key] ?? 100 + collected.length
    collected.push({
      index: panellistEntries.length + collected.length,
      item: {
        id: key,
        label: resolveWorkshopFallbackLabel(key, t),
        order,
        hasPanellistIcon: false,
      },
    })
  }
  collected.sort((a, b) => a.item.order - b.item.order || a.index - b.index)
  return collected.map(entry => entry.item)
}

export function resolveDefaultWorkshopPanelId(
  panels: readonly WorkshopPanelItem[],
  lastVisitedId: string | null | undefined,
): string | null {
  if (panels.length === 0) return null
  const restored = normalizeWorkshopPanelId(lastVisitedId)
  if (restored && panels.some(panel => panel.id === restored)) {
    return restored
  }
  if (panels.some(panel => panel.id === 'plugins')) {
    return 'plugins'
  }
  return normalizeWorkshopPanelId(panels[0]?.id)
}

function areWorkshopPanelsEqual(
  prev: readonly WorkshopPanelItem[],
  next: readonly WorkshopPanelItem[],
): boolean {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (
      !a ||
      !b ||
      a.id !== b.id ||
      a.label !== b.label ||
      a.order !== b.order ||
      a.hasPanellistIcon !== b.hasPanellistIcon
    ) {
      return false
    }
  }
  return true
}

/**
 * Reactively subscribes to DSH `sidebar.panellist`, `main`, and active locale changes
 * so newly installed/enabled full-page extension panels appear live inside the Workshop
 * hover card and `.pageShell` switcher bar with zero polling and zero teardown residue.
 */
export function useWorkshopPanels(
  ctx: WorkshopContextLike | undefined,
  t: ShellTranslate,
): readonly WorkshopPanelItem[] {
  const [panels, setPanels] = useState<readonly WorkshopPanelItem[]>(() =>
    readWorkshopPanels(ctx?.slots, t),
  )

  useEffect(() => {
    const sync = (): void => {
      const next = readWorkshopPanels(ctx?.slots, t)
      setPanels(prev => (areWorkshopPanelsEqual(prev, next) ? prev : next))
    }

    sync()

    const disposers: Array<() => void> = []
    if (typeof ctx?.slots?.subscribe === 'function') {
      disposers.push(ctx.slots.subscribe('sidebar.panellist', sync))
      disposers.push(ctx.slots.subscribe('main', sync))
    }
    if (typeof ctx?.locale?.subscribe === 'function') {
      disposers.push(ctx.locale.subscribe(sync))
    }

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // Ignore teardown errors from partially disposed registries.
        }
      }
    }
  }, [ctx, t])

  return panels
}

export interface WorkshopPanelFallbackIconProps {
  readonly panelId: string
  readonly className?: string
}

/**
 * Clean geometric fallback glyph when DSH's `sidebar.panel.icon` factory is unavailable
 * (e.g. Showcase previews, unit tests, or main-only panels).
 */
export function WorkshopPanelFallbackIcon({
  panelId,
  className,
}: WorkshopPanelFallbackIconProps): ReactNode {
  if (panelId === 'plugins') {
    return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
        <path d="M12 3.5l2.3 5.2 5.2 2.3-5.2 2.3L12 18.5l-2.3-5.2-5.2-2.3 5.2-2.3z" />
      </svg>
    )
  }
  if (panelId === 'dsh-market') {
    return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
        <rect x="4.5" y="4.5" width="6.2" height="6.2" rx="1.4" />
        <rect x="13.3" y="4.5" width="6.2" height="6.2" rx="1.4" />
        <rect x="4.5" y="13.3" width="6.2" height="6.2" rx="1.4" />
        <rect x="13.3" y="13.3" width="6.2" height="6.2" rx="1.4" />
      </svg>
    )
  }
  if (normalizeWorkshopPanelId(panelId) === APSIS_WORKSHOP_AUTOMATION_PANEL_ID) {
    return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
        <circle cx="12" cy="12" r="8" />
        <path d="M12 7.5v4.8l3.2 2" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="3" />
      <path d="M9.5 12h5M12 9.5v5" />
    </svg>
  )
}
