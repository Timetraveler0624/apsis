export {
  extractWorkspaceLabel,
  isDailyChatSession,
  isHiddenBtwSessionId,
  resolveSessionAgentId,
  scoreFuzzyMatch,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from '../navigation/session-model.js'

const HEX_6_RE = /^#([0-9a-fA-F]{6})$/
const HEX_3_RE = /^#([0-9a-fA-F]{3})$/

export function normalizeHexColorSafe(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (HEX_6_RE.test(trimmed)) return trimmed.toLowerCase()
  const short = HEX_3_RE.exec(trimmed)
  if (short?.[1]) {
    const [r, g, b] = short[1]
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
  }
  return null
}
