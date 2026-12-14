import { randomUUID } from 'node:crypto'
import { NotFoundError, type AttentionFilteredItem, type AttentionInboundItem, type DeskActivity, type LoopId, type RescueAttentionInboundInput } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { redactHerdrText } from '../../platform/herdr-redaction.js'
import { digestOf, safeHttpUrl, sensorKey, senderKey, threadKey } from './domain.js'
import { sourceLabel } from './habits.js'

export const compactInboundText = (text: string, max = 140) => redactHerdrText(text).replace(/\s+/g, ' ').trim().slice(0, max)

export type IgnoredInboundItem = Omit<AttentionFilteredItem, 'touchId'> & { rescued?: boolean }
interface TriageMeta { triageRun?: { ignored?: IgnoredInboundItem[] }; [key: string]: unknown }

export function ignoredOf(json: string): IgnoredInboundItem[] {
  try {
    const items = (JSON.parse(json) as TriageMeta).triageRun?.ignored
    return Array.isArray(items) ? items.filter((item) => item && typeof item.id === 'string' && item.id.trim().length > 0
      && typeof item.source === 'string' && typeof item.threadId === 'string'
      && typeof item.sender === 'string' && typeof item.summary === 'string'
      && (item.threadTitle === null || typeof item.threadTitle === 'string')
      && typeof item.timestamp === 'string' && Number.isFinite(Date.parse(item.timestamp))) : []
  } catch { return [] }
}

export function filteredInbound(db: Connection, now: Date, since = new Date(now.getTime() - 86_400_000).toISOString()): AttentionFilteredItem[] {
  const rows = db.prepare<[string, string], { id: string; meta: string }>(`SELECT id, meta_json AS meta FROM touches
    WHERE at >= ? AND at <= ? AND json_type(meta_json, '$.triageRun') = 'object' ORDER BY at DESC, rowid DESC`)
    .all(since, now.toISOString())
  const seen = new Set<string>()
  return rows.flatMap((row) => ignoredOf(row.meta).map((item) => ({ ...item, touchId: row.id })))
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .filter((item) => {
      const key = JSON.stringify([item.source, item.threadId, item.timestamp])
      if (seen.has(key)) return false
      seen.add(key)
      return item.rescued !== true
    }).slice(0, 30).map(({ rescued: _rescued, ...item }) => item)
}

/** Use the saved touches so later changes to a loop do not erase today's activity. */
export function deskActivity(db: Connection, since: string, now: Date): DeskActivity[] {
  return db.prepare<[string, string], DeskActivity>(`SELECT touches.id, touches.at,
    CASE WHEN touches.posture = 'silent_close' THEN 'receipt' ELSE 'attached' END AS kind,
    COALESCE(json_extract(meta_json, '$.title'), loops.title) AS title,
    COALESCE(json_extract(meta_json, '$.evidence'), json_extract(meta_json, '$.ruling.say'), '') AS summary
    FROM touches JOIN loops ON loops.id = touches.loop_id
    WHERE touches.shadow = 0 AND touches.at >= ? AND touches.at <= ? AND (
      touches.posture = 'silent_close' OR json_extract(meta_json, '$.courtReturned') IS 1
      OR json_extract(meta_json, '$.ruling.verdict') IN ('attach', 'suggest_close')
    ) ORDER BY touches.at DESC, touches.rowid DESC`).all(since, now.toISOString()).map((entry) => ({
    ...entry, title: compactInboundText(entry.title, 160) || '跟进事项', summary: compactInboundText(entry.summary),
  }))
}

export function inboundOf(db: Connection): AttentionInboundItem[] {
  return db.prepare<[], { id: string; source: string | null; sourceUrl: string | null; returnedSource: string | null; title: string; askLine: string | null; urgent: number; updatedAt: string; summary: string | null; sender: string | null; touchId: string | null }>(`SELECT loops.id,
    source_key AS source, source_url AS sourceUrl, json_extract(returned.meta_json, '$.unit.source') AS returnedSource,
    title, ask_line AS askLine, blocking AS urgent, updated_at AS updatedAt,
    (SELECT summary FROM evidence WHERE loop_id = loops.id ORDER BY observed_at DESC, rowid DESC LIMIT 1) AS summary,
    (SELECT object_key FROM loop_objects WHERE loop_id = loops.id AND object_key LIKE 'sender:%' LIMIT 1) AS sender,
    COALESCE(returned.id, (SELECT id FROM touches WHERE loop_id = loops.id ORDER BY at DESC, rowid DESC LIMIT 1)) AS touchId
    FROM loops LEFT JOIN touches AS returned ON returned.id = (
      SELECT id FROM touches WHERE loop_id = loops.id AND digest = loops.ask_digest AND loops.court = 'you'
        AND json_extract(meta_json, '$.courtReturned') IS 1 ORDER BY at DESC, rowid DESC LIMIT 1
    ) WHERE state = 'open' AND court = 'you' AND (source_key LIKE 'sensor:%' OR returned.id IS NOT NULL)
      AND NOT (trust = 'explicit' AND engaged_at IS NOT NULL AND returned.id IS NULL AND EXISTS (
        SELECT 1 FROM touches WHERE loop_id = loops.id AND digest = loops.ask_digest
          AND json_extract(meta_json, '$.candidateIntake') IS 1
      )) ORDER BY blocking DESC, updated_at DESC, loops.rowid DESC`)
    .all().map((row) => {
      const decode = (text: string) => { try { return decodeURIComponent(text) } catch { return text } }
      const source = row.returnedSource ?? decode(row.source?.split(':')[1] ?? '')
      return {
        loopId: row.id as LoopId, source, sourceUrl: safeHttpUrl(row.sourceUrl), sourceLabel: sourceLabel(sensorKey(source)),
        sender: compactInboundText(decode(row.sender?.split(':').slice(2).join(':') ?? '')),
        title: compactInboundText(row.title, 160), summary: compactInboundText(row.summary ?? row.askLine ?? row.title),
        askLine: compactInboundText(row.askLine ?? ''), urgent: row.urgent === 1, updatedAt: row.updatedAt, touchId: row.touchId,
      }
    })
}

/** A user rescue is one short transaction: marking the summary and reopening its generic sensor loop. */
export function rescueInbound(db: Connection, input: RescueAttentionInboundInput, now: Date): string {
  const touch = db.prepare<[string], { meta: string }>(`SELECT meta_json AS meta FROM touches
    WHERE id = ? AND json_type(meta_json, '$.triageRun') = 'object'`).get(input.touchId)
  const item = touch && ignoredOf(touch.meta).find((entry) => entry.id === input.itemId)
  if (!touch || !item) throw new NotFoundError({ message: '未找到这条过滤消息' })
  const key = threadKey(item.source, item.threadId)
  const existing = db.prepare<[string], { id: string }>('SELECT id FROM loops WHERE source_key = ?').get(key)
  if (item.rescued === true && existing) return existing.id
  const id = existing?.id ?? `loop_${randomUUID()}`
  const iso = now.toISOString()
  const title = compactInboundText(item.threadTitle ?? '', 160) || compactInboundText(item.summary, 160) || '捞出的消息'
  const summary = compactInboundText(item.summary)
  const ask = `关于「${title}」，需要你看一下。`
  const digest = digestOf([key, item.timestamp, summary, input.touchId, item.id])
  db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, lane, trust, ask_line, ask_digest, created_at, updated_at)
    VALUES (?, ?, ?, 'you', 'you', 'any', 'explicit', ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET state = 'open', court = 'you', close_by = 'you', lane = 'any', trust = 'explicit',
    title = excluded.title, ask_line = excluded.ask_line, ask_digest = excluded.ask_digest, told_digest = NULL,
    closed_at = NULL, closed_by = NULL, close_note = NULL, surface_after = NULL, last_touched_at = NULL,
    blocking = 0, fulfillment = 0, defer_count = 0, updated_at = excluded.updated_at`).run(id, key, title, ask, digest, iso, iso)
  db.prepare("DELETE FROM loop_objects WHERE loop_id = ? AND object_key LIKE 'sender:%'").run(id)
  for (const object of [sensorKey(item.source), ...(item.sender ? [senderKey(item.source, item.sender)] : [])]) {
    db.prepare('INSERT OR IGNORE INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run(id, object)
  }
  db.prepare(`INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, summary, digest, observed_at)
    VALUES (?, ?, ?, 'sensor', 2, 'progressed', ?, ?, ?)`).run(`ev_${randomUUID()}`, key, id, summary, digest, iso)
  // Include the requested touch even when old, but only scan recent duplicates still relevant to the drawer.
  for (const row of db.prepare<[string, string, string], { id: string; meta: string }>(`SELECT id, meta_json AS meta FROM touches
    WHERE (id = ? OR (at >= ? AND at <= ?)) AND json_type(meta_json, '$.triageRun.ignored') = 'array'`)
    .all(input.touchId, new Date(now.getTime() - 48 * 3_600_000).toISOString(), iso)) {
    const meta = JSON.parse(row.meta) as TriageMeta
    let changed = false
    for (const entry of meta.triageRun!.ignored!) {
      if (entry && entry.source === item.source && entry.threadId === item.threadId && entry.timestamp === item.timestamp) {
        entry.rescued = true
        changed = true
      }
    }
    if (changed) db.prepare('UPDATE touches SET meta_json = ? WHERE id = ?').run(JSON.stringify(meta), row.id)
  }
  return id
}
