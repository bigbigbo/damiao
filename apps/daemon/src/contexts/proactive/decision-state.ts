import type { ProactiveFeed } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import type { NativeProvider } from './decision-credentials.js'
import { prepareNative } from './decision-native.js'
import { readState } from './service.js'

export function buildStage1State(provider: NativeProvider, db: Connection, now: Date, feeds: readonly ProactiveFeed[],
  briefingNotes: string | null, markdown: string) {
  const { focus, todos, facts, preferences } = readState(db, now)
  const clip = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
  const state = {
    feeds: feeds.slice(0, 24).map(({ source, sender, occurredAt, content }) => ({
      source: clip(source, 80), sender: clip(sender, 80), occurredAt: clip(occurredAt, 32), content: clip(content, 600),
    })),
    focus: focus ? clip(focus.label, 320) : null,
    openTodos: todos.filter(({ state }) => state === 'open').slice(0, 24).map(({ title }) => clip(title, 160)),
    facts: facts.filter(({ sourceRef }) => !sourceRef?.startsWith('feed:')).slice(0, 12).map(({ summary }) => clip(summary, 160)),
    briefingNotes: clip(briefingNotes ?? '', 600),
    preferences: clip([clip(markdown.trim(), preferences.rules.length ? 700 : 1000), ...preferences.rules].filter(Boolean).join('\n'), 1000),
    recent: db.prepare<[], { role: string; content: string }>(`SELECT
      CASE WHEN d.id IS NOT NULL THEN 'proactive' ELSE m.role END AS role, substr(m.content, 1, 240) AS content
      FROM messages m LEFT JOIN deliveries d ON d.message_id = m.id
      WHERE m.thread_id IS NULL ORDER BY m.seq DESC LIMIT 6`).all().map(({ role, content }) => ({ role, content: clip(content, 240) })),
  }
  const pack = () => prepareNative(provider, JSON.stringify(state))
  let prepared = pack()
  while (!prepared && state.recent.length) {
    state.recent.pop()
    prepared = pack()
  }
  // Shrink feed previews before dropping standing preferences and briefing notes,
  // so dense multi-byte (e.g. CJK) batches keep user context intact while retaining every feed.
  for (const limit of [400, 280]) {
    if (prepared) break
    for (const feed of state.feeds) feed.content = clip(feed.content, limit)
    prepared = pack()
  }
  if (!prepared && state.briefingNotes) {
    state.briefingNotes = ''
    prepared = pack()
  }
  if (!prepared && state.preferences) {
    state.preferences = ''
    prepared = pack()
  }
  for (const limit of [160, 80]) {
    if (prepared) break
    for (const feed of state.feeds) feed.content = clip(feed.content, limit)
    prepared = pack()
  }
  if (!prepared) {
    for (const feed of state.feeds) {
      feed.source = clip(feed.source, 24)
      feed.sender = clip(feed.sender, 24)
    }
    prepared = pack()
  }
  while (!prepared && (state.facts.length || state.openTodos.length)) {
    if (state.facts.length) state.facts.pop()
    else state.openTodos.pop()
    prepared = pack()
  }
  return prepared
}
