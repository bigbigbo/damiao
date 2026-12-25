import { noUserReply, proactiveBriefingPrompt } from '@damiao/prompts'
import type { Connection } from '../../platform/sqlite-store.js'
import { readProgress } from './checkpoint.js'
import { mainStatus } from './context.js'
import { feedEvidenceReader } from './evidence.js'
import { listRecentCandidateKeys } from './fact-candidates.js'
import { readFeedDelta, type FeedSource } from './feeds.js'
import { proactiveVolume } from './gate.js'
import { parseProactivePreferences } from './preference-file.js'
import { readState } from './service.js'

export { noUserReply, proactiveTurnInstructions } from '@damiao/prompts'

export function readWakeBatch(db: Connection, now: Date, sources: readonly FeedSource[], patrol: boolean) {
  const { vector, consumed, briefingNotes } = readProgress(db)
  const { feeds, through } = readFeedDelta(db, now, sources, consumed.feedSeq, vector.feedSeq, 24)
  return {
    mainSeq: mainStatus(db).seq, watermarks: { ...vector, feedSeq: through }, seen: vector,
    feedIds: feeds.map(({ id }) => id), feeds, briefingNotes, patrol,
  }
}

export function renderWakeBriefing(db: Connection, now: Date, batch: ReturnType<typeof readWakeBatch>, markdown: string) {
  const { feeds, briefingNotes, patrol } = batch
  const { todos, focus, facts, preferences } = readState(db, now)
  const recentMain = db.prepare(`SELECT role, substr(content, 1, 1800) AS content, created_at AS at
    FROM messages WHERE thread_id IS NULL ORDER BY seq DESC LIMIT 12`).all().reverse()
  const sent = db.prepare(`SELECT substr(m.content, 1, 1800) AS content, d.sent_at AS at, d.mode FROM deliveries d
    JOIN messages m ON m.id = d.message_id ORDER BY d.sent_at DESC LIMIT 12`).all()
  const conditions = new Map(db.prepare<[], { id: string; condition: string }>(`
    SELECT id, evidence_json ->> '$.completionCondition' AS condition FROM todos
    WHERE state = 'open' AND json_type(evidence_json, '$.completionCondition') = 'text'`)
    .all().map(({ id, condition }) => [id, condition]))
  const readEvidence = feedEvidenceReader(db)
  const briefing = {
    trigger: patrol ? 'patrol' : 'feed',
    now: now.toISOString(),
    localTime: now.toLocaleString('en-CA', { hourCycle: 'h23' }),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...proactiveVolume(db, now, parseProactivePreferences(markdown, now), preferences.dailyMessages),
    previousReview: briefingNotes,
    focus,
    todos: todos.filter(({ state }) => state === 'open').map((todo) => ({ ...todo, completionCondition: conditions.get(todo.id) })),
    facts: facts.filter(({ sourceRef }) => !sourceRef?.startsWith('feed:')),
    recentFactCandidateKeys: listRecentCandidateKeys(db, now),
    preferences: { rules: preferences.rules, excludedSources: preferences.excludedSources },
    recentMain, recentProactiveMessages: sent,
  }
  return proactiveBriefingPrompt.render({
    briefing: JSON.stringify(briefing),
    observations: JSON.stringify(feeds.map((feed) => ({
      ...feed,
      content: feed.content.length > 2400 ? `${feed.content.slice(0, 2400)} [truncated]` : feed.content,
      observation: readEvidence(feed.id).observation,
    }))),
  })
}

export function buildWakeBriefing(db: Connection, now: Date, sources: readonly FeedSource[], patrol: boolean, markdown = '') {
  const batch = readWakeBatch(db, now, sources, patrol)
  return { ...batch, prompt: renderWakeBriefing(db, now, batch, markdown) }
}

export function interpretProactiveReply(value: string) {
  const text = value.trim()
  if (text === noUserReply) return null
  const ring = /^\[RING\][ \t]*\r?\n/u.exec(text)
  const content = ring ? text.slice(ring[0].length).trim() : text
  if (!content || /^(?:\[RING\]|\[NO_USER_REPLY\])(?:$|\s)/u.test(content)) throw new Error('invalid_proactive_reply')
  return { content, mode: ring ? 'ring' as const : 'quiet' as const }
}
