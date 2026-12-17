import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Connection } from '../../platform/sqlite-store.js'
import { focusFilePath, parseLegacyFocusMarkdown } from '../brain/focus-store.js'
import { exactScheduleInstant } from './clock.js'

export function readLegacyFocusReminders(directory: string) {
  try {
    return parseLegacyFocusMarkdown(readFileSync(focusFilePath(directory), 'utf8')).openItems
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function migrateLegacyFocusReminders(db: Connection, items: ReturnType<typeof readLegacyFocusReminders>) {
  const findFacts = db.prepare<[string], { id: string }>(`SELECT id FROM proactive_facts WHERE lower(object_id) = lower(?)`)
  const findDelivery = db.prepare<[string, string, string], { messageId: string }>(`
    SELECT messages.id AS messageId FROM messages WHERE role = 'assistant' AND id IN (
      SELECT notification.message_id FROM proactive_notifications notification, json_each(notification.fact_ids_json) fact
        WHERE fact.value IN (SELECT value FROM json_each(?))
      UNION SELECT log.sent_message_id FROM proactive_decision_logs log,
        json_each(coalesce(nullif(log.retry_decision_json, 'null'), log.decision_json), '$.factIds') fact
        WHERE fact.value IN (SELECT value FROM json_each(?))
      UNION SELECT missed_message_id FROM proactive_facts WHERE id IN (SELECT value FROM json_each(?))
    ) LIMIT 1
  `)
  const findOrigin = db.prepare<[string], { id: string; threadId: string | null }>(`
    SELECT id, thread_id AS threadId FROM messages WHERE role = 'user' AND id = ?
  `)
  const insertMapping = db.prepare(`INSERT INTO legacy_focus_reminders
    (focus_key, title, remind_at, object_id, fact_ids_json, delivered_message_id, schedule_id, status, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const insertSchedule = db.prepare(`INSERT INTO schedules
    (id, kind, title, message_text, report_mode, origin_message_id, thread_id, focus_id, timezone,
      rule_kind, rule_json, next_fire_at, status, created_at, updated_at)
    VALUES (?, 'reminder', ?, ?, 'always', ?, ?, ?, ?, 'once', ?, ?, 'active', ?, ?)`)
  const now = new Date().toISOString()
  const idCounts = new Map<string, number>()
  for (const { id } of items) {
    if (id) idCounts.set(id.toLowerCase(), (idCounts.get(id.toLowerCase()) ?? 0) + 1)
  }
  for (const item of items) {
    if (!item.remindAt) continue
    const key = item.id ?? item.key
    const objectId = `reminder:${key}:${item.remindAt}`
    const facts = findFacts.all(objectId)
    const factIds = JSON.stringify(facts.map(({ id }) => id))
    const delivered = facts.length ? findDelivery.get(factIds, factIds, factIds) : undefined
    let status = 'needs_review'
    let reason = '旧提醒缺少明确时区、唯一事项或可核验的用户发起消息，请重新约定。'
    let scheduleId: string | null = null
    if (delivered) {
      status = 'already_delivered'
      reason = '旧提醒已有对话投递记录，不会重复发送。'
    } else if (facts.length) {
      reason = '旧提醒已有处理记录，但没有可核验的对话投递，请先核对。'
    } else if (item.id && !item.inferred && idCounts.get(item.id.toLowerCase()) === 1) {
      const origin = findOrigin.get(item.origin.replace(/^message:/, ''))
      let at: string | undefined
      try { at = exactScheduleInstant(item.remindAt!) } catch {}
      const offset = /([+-])(\d{2}):00$/.exec(item.remindAt!)
      const hours = offset ? Number(offset[2]) : 0
      const timezone = item.remindAt!.endsWith('Z') || (offset && hours === 0) ? 'UTC'
        : offset && hours <= (offset[1] === '+' ? 14 : 12) ? `Etc/GMT${offset[1] === '+' ? '-' : '+'}${hours}` : null
      if (at && origin && timezone) {
        scheduleId = randomUUID()
        insertSchedule.run(scheduleId, item.title.slice(0, 160), item.title.slice(0, 4000), origin.id, origin.threadId, item.id,
          timezone, JSON.stringify({ kind: 'once', at }), at, now, now)
        status = 'migrated'
        reason = '已按原时刻迁入时间约定，旧字段仅保留供查阅。'
      }
    }
    insertMapping.run(key, item.title, item.remindAt, objectId, factIds, delivered?.messageId ?? null, scheduleId, status, reason)
  }

  db.exec(`
    UPDATE proactive_facts SET status = 'pending'
    WHERE status = 'when_back' AND id IN (
      SELECT referenced.value FROM proactive_deferred deferred, json_each(deferred.fact_ids_json) referenced
      WHERE deferred.status = 'queued' AND EXISTS (
        SELECT 1 FROM json_each(deferred.fact_ids_json) ids
        JOIN proactive_facts facts ON facts.id = ids.value WHERE facts.object_id LIKE 'reminder:%' AND facts.source LIKE 'reminder:%'
      )
    );
    UPDATE proactive_deferred SET status = 'invalidated'
    WHERE status = 'queued' AND EXISTS (
      SELECT 1 FROM json_each(proactive_deferred.fact_ids_json) ids
      JOIN proactive_facts facts ON facts.id = ids.value WHERE facts.object_id LIKE 'reminder:%' AND facts.source LIKE 'reminder:%'
    );
    UPDATE proactive_facts SET status = 'discarded'
    WHERE object_id LIKE 'reminder:%' AND source LIKE 'reminder:%'
      AND status IN ('pending', 'coarse_held', 'waking', 'when_back', 'shelved');
  `)
}
