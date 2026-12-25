import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { APSIS_CHAT_ALLOWED_TOOL_NAMES } from '@apsis-ai/agent-profile'

const patch = (path: string) => parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'), {
  logLevel: 'silent',
})

describe('Feedback composition', () => {
  it('keeps a single draft plugin and leaves W-08 disabled', () => {
    const rows = patch('cordis.patch.yml')
    const inserts = rows.flatMap((row: { insert?: unknown[] }) => row.insert ?? [])
    expect(inserts.filter((row: { id: string }) => row.id === 'apsis-feedback'))
      .toEqual([{ id: 'apsis-feedback', name: '@apsis-ai/core-infra/feedback' }])
    for (const id of ['command-feedback', 'message-feedback', 'ui-message-feedback', 'session-telemetry-otel', 'product-analytics']) {
      expect(rows.findLast((row: { id: string }) => row.id === id)?.disabled).toBe(true)
    }
  })

  it('matches the full Chat allowlist, including the draft-only tool', () => {
    const plugins = patch('presets/apsis-chat.patch.yml')[0].insert[0].config.plugins
    const allow = plugins.find((entry: { id: string }) => entry.id === 'tool-registry-native').config.allow
    expect(allow).toContain('draft_feedback')
    expect(allow).toEqual([...APSIS_CHAT_ALLOWED_TOOL_NAMES])
  })
})
