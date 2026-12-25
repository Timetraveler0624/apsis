import { useCallback, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { APSIS_SHELL_LOCALE_NS, type ApsisShellLocaleKey } from '../i18n.js'
import {
  normalizeApsisSessionId,
  readApsisClients,
  resolveSessionAgentView,
  useApsisStore,
  useApsisStoreSlice,
} from '../chat/apsis-stores.js'
import {
  buildArtifactFingerprint,
  normalizeArtifactSessionKey,
  resolveSessionArtifactAssistantTexts,
  scanArtifactsFromSources,
} from '../artifacts/scanner.js'
import type {
  RegisterRightWingOptions,
  ResolveWingTranslate,
  RightWingContextLike,
  RightWingSlotRegisterOptions,
} from './register-right-wing.js'
import { ConnectedWingBtwBranchBadge } from './ApsisBtwBranchBadge.js'
import { SessionMemory } from './SessionMemory.js'
import {
  ArtifactRows, FileRows, MediaRows, SkillRows, usePanelCount,
  type ListProps, type ReportCount,
} from './SessionPanelRows.js'
import {
  createSessionMemoryHook,
  extractSkillsFromProjection,
  resolveSessionEventSource,
  useChangedFilesState,
  useSessionEvents,
  useSessionList,
  type PanelRuntime,
} from './session-panel-data.js'
import {
  aggregateActiveSkills,
  aggregateContextMediaWithMeta,
  type WingArtifactItem,
  type WingChangedFileItem,
} from './wing-model.js'
import styles from './SessionPanel.module.css'

const SECTION = 'conversation.session.panel.section'
const ACTIONS = 'conversation.session.panel.section.actions'

interface Navigation {
  openFile(sessionId: string, path: string, diff?: WingChangedFileItem): void
  openArtifact(sessionId: string, item: WingArtifactItem): void
  selectSession(sessionId: string): void
}

interface SectionProps {
  runtime: PanelRuntime
  reportCount: ReportCount
  list: ListProps
}

// DSH mounts actions and body in sibling outlets. Only the body observes session data,
// scans artifacts and starts requests. The actions outlet subscribes to the resulting number.
// Multiple views of one session can mount/release their bodies independently.
function sectionSlots(Content: ComponentType<SectionProps>, resolveT: ResolveWingTranslate) {
  const counts = new Map<string, Map<symbol, number>>()
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const notify = () => { for (const listener of listeners) listener() }

  function Count({ sessionId }: PanelRuntime) {
    const read = () => counts.get(sessionId)?.values().next().value ?? 0
    const count = useSyncExternalStore(subscribe, read, read)
    return count > 0 ? <span className={styles.count} data-wing-badge-count={count}>{count}</span> : null
  }

  function Body(runtime: PanelRuntime) {
    const { sessionId, useChat, useProjection, useSessions, renderFactorySlot } = runtime
    const reportCount = useCallback<ReportCount>(count => {
      const token = Symbol()
      const views = counts.get(sessionId) ?? new Map<symbol, number>()
      views.set(token, count)
      counts.set(sessionId, views)
      notify()
      return () => {
        views.delete(token)
        if (!views.size) counts.delete(sessionId)
        notify()
      }
    }, [sessionId])
    if (!normalizeApsisSessionId(sessionId)) return null
    // Some hosts add/remove optional hooks while binding. Keep hook order fixed per mount.
    const key = [sessionId, typeof useChat, typeof useProjection, typeof useSessions].join(':')
    return <Content key={key} runtime={runtime} reportCount={reportCount}
      list={{ t: resolveT(runtime.t), renderFactorySlot }} />
  }
  return { Body, Count }
}

export function registerSessionPanelSections(
  ctx: RightWingContextLike,
  options: RegisterRightWingOptions,
  resolveT: ResolveWingTranslate,
  navigation: Navigation,
): () => void {
  const useMemory = createSessionMemoryHook(ctx, options)
  function Memory({ runtime, reportCount, list }: SectionProps) {
    const { partner, ...state } = useMemory(runtime)
    return (
      <SessionMemory {...list} {...state} reportCount={reportCount}
        onOpenPartnerMemory={partner && options.onOpenPartnerMemory ? () => {
          options.onOpenPartnerMemory?.(partner)
          runtime.dismissOverlay?.()
        } : undefined}
        onJumpToHandoffSource={id => {
          navigation.selectSession(id)
          runtime.dismissOverlay?.()
        }}
      />
    )
  }

  function Artifacts({ runtime, reportCount, list }: SectionProps) {
    const { sessionId } = runtime
    const chat = runtime.useChat?.(snapshot => snapshot)
    const source = useApsisStore(resolveSessionEventSource(ctx, sessionId))
    const live = useApsisStoreSlice(options.artifactStore, state =>
      state?.liveBySession[normalizeArtifactSessionKey(sessionId)])
    const items = useMemo(() => {
      const texts = resolveSessionArtifactAssistantTexts(chat, source ?? { events: options.getSessionEvents?.(sessionId) })
      return scanArtifactsFromSources(texts, live ?? []).groups.map(({ latest, versions, groupKey }) => ({
        id: latest.id,
        title: latest.title,
        kind: latest.kind,
        lang: latest.lang,
        groupKey,
        revisionCount: versions.length,
        fingerprint: buildArtifactFingerprint(latest.kind, latest.lang, latest.code, latest.meta),
      }))
    }, [chat, source, live, sessionId])
    usePanelCount(reportCount, items.length)
    if (!items.length) return null
    return <ArtifactRows {...list} items={items} onOpen={item => {
      navigation.openArtifact(sessionId, item)
      runtime.dismissOverlay?.()
    }} />
  }

  function Files({ runtime, reportCount, list }: SectionProps) {
    const { files: items, failedCount, retryFailed } = useChangedFilesState(ctx, options, runtime)
    usePanelCount(reportCount, items.length)
    if (!items.length && failedCount === 0) return null
    return (
      <FileRows
        {...list}
        items={items}
        failedCount={failedCount}
        onRetryFailed={retryFailed}
        onOpen={item => {
          navigation.openFile(runtime.sessionId, item.path, item)
          runtime.dismissOverlay?.()
        }}
      />
    )
  }

  function Btw({ runtime, reportCount, list }: SectionProps) {
    return <ConnectedWingBtwBranchBadge {...list} reportCount={reportCount}
      parentSessionId={runtime.sessionId} btwClient={readApsisClients(ctx).btw} dismissOverlay={runtime.dismissOverlay} />
  }

  function Media({ runtime, reportCount, list }: SectionProps) {
    const events = useSessionEvents(ctx, options, runtime)
    const { items, toolScreenshots } = useMemo(
      () => aggregateContextMediaWithMeta(events, options.getExtraMedia?.(runtime.sessionId)),
      [events, runtime.sessionId],
    )
    const loadImage = useCallback(async (imageRef: Readonly<Record<string, unknown>>) => {
      const conversation = ctx.get?.('uiConversation') as {
        imageUrl?(sessionId: string, ref: Readonly<Record<string, unknown>>): Promise<string>
      } | undefined
      return conversation?.imageUrl?.(runtime.sessionId, imageRef)
    }, [runtime.sessionId])
    const count = items.length + toolScreenshots.length
    usePanelCount(reportCount, count)
    if (!count) return null
    return <MediaRows {...list} items={items} screenshots={toolScreenshots} loadImage={loadImage} onOpen={path => {
      navigation.openFile(runtime.sessionId, path)
      runtime.dismissOverlay?.()
    }} />
  }

  function Skills({ runtime, reportCount, list }: SectionProps) {
    const events = useSessionEvents(ctx, options, runtime)
    const sessions = useSessionList(options, runtime)
    const projection = runtime.useProjection?.('skills', extractSkillsFromProjection)
    const clients = readApsisClients(ctx)
    const agentsSnapshot = useApsisStore(clients.agentProfile?.store)
    const memorySnapshot = useApsisStore(clients.memory?.store)
    const sessionRecord = sessions.find(
      item => normalizeApsisSessionId(item.id ?? item.sessionId) === normalizeApsisSessionId(runtime.sessionId),
    )
    const { agentId, modeKind } = resolveSessionAgentView({
      sessionId: runtime.sessionId,
      presetProjection: sessionRecord?.projectionValues?.agentPreset ?? null,
      agentsSnapshot,
      memorySnapshot,
    })
    const profile = agentsSnapshot?.profiles?.find(item => item.agentId === agentId)
    const items = useMemo(() => aggregateActiveSkills({
      events,
      profile,
      modeKind,
      sessionSkills: [...(options.getSessionSkills?.(runtime.sessionId) ?? []), ...(projection ?? [])],
    }), [events, profile, modeKind, projection, runtime.sessionId])
    usePanelCount(reportCount, items.length)
    return items.length ? <SkillRows {...list} items={items} /> : null
  }

  const sections: readonly [string, number, ApsisShellLocaleKey, ComponentType<SectionProps>][] = [
    ['apsis-memory', 50, 'wing.section.memory', Memory],
    ['apsis-artifacts', 120, 'wing.section.artifacts', Artifacts],
    ['apsis-files', 140, 'wing.section.files', Files],
    ['apsis-btw', 230, 'btw.wing.sectionTitle', Btw],
    ['apsis-media', 450, 'wing.section.media', Media],
    ['apsis-skills', 500, 'wing.section.skills', Skills],
  ]
  const disposers: Array<() => void> = []
  function add(entry: RightWingSlotRegisterOptions, component: (props: PanelRuntime) => ReactNode) {
    const register = () => ctx.slots.register({ ...entry, locale: APSIS_SHELL_LOCALE_NS }, component)
    disposers.push(ctx.slots.inject ? ctx.slots.inject(entry.name, register) : register())
  }
  const dispose = () => {
    for (const off of disposers.splice(0).reverse()) {
      try { off() } catch { /* Keep unregistering the remaining entries. */ }
    }
  }
  try {
    for (const [id, order, label, component] of sections) {
      const { Body, Count } = sectionSlots(component, resolveT)
      add({ name: SECTION, id, order, label: () => resolveT()(label) }, Body)
      add({ name: ACTIONS, key: id }, Count)
    }
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
