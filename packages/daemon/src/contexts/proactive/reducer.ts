import { randomUUID } from 'node:crypto'
import type { ProactiveTodo } from '@damiao/contracts'
import type { Connection, WriteTransaction } from '../../platform/sqlite-store.js'
import { type Candidate } from './context.js'
import { upsertFact } from './facts.js'
import { changed } from './service.js'
import { DAY_MS, earliestFadeAt } from './state.js'

export function fadeEligibleTodos(tx: WriteTransaction, now: Date) {
  const iso = now.toISOString()
  const { changes } = tx.db.prepare(`UPDATE todos SET state = 'faded', closed_at = ?, close_reason = 'expired_inference',
    updated_at = ?, version = version + 1
    WHERE state = 'open' AND origin = 'inferred' AND report_required = 0 AND fade_at <= ?
      AND (due_at IS NULL OR due_at <= ?) AND (snoozed_until IS NULL OR snoozed_until <= ?)
      AND NOT EXISTS (SELECT 1 FROM focus WHERE ended_at IS NULL AND (todo_id = todos.id OR subject = todos.subject))
  `).run(iso, iso, iso, new Date(now.getTime() - DAY_MS).toISOString(), iso)
  if (changes) changed(tx, 'todos')
  return changes
}

export type Organized = { title: string; dueAt: string | null; evidenceIds: readonly string[] }

export function hasOrganizedTodo(db: Connection, item: Candidate) {
  return Boolean(db.prepare("SELECT 1 FROM todos WHERE subject = ? AND intent_key = 'todo' AND material_key = ?")
    .get(item.subject, item.materialKey))
}

export function applyOrganized(tx: WriteTransaction, item: Candidate, action: 'add_todo' | 'upsert_fact', value: Organized, now: Date) {
  const feed = item.feed
  if (!feed || feed.expiresAt <= now.toISOString()) return false
  const observed = Math.min(now.getTime(), Date.parse(feed.occurredAt))
  const iso = now.toISOString()
  if (action === 'upsert_fact') {
    const result = upsertFact(tx.db, { factKey: item.subject, summary: value.title, impact: 'normal',
      ...(value.dueAt ? { deadlineAt: value.dueAt } : {}) }, now, `feed:${feed.id}`, new Date(observed))
    if (result.changed) changed(tx, 'facts', result.fact.version)
    return result.changed
  }
  const fade = earliestFadeAt(observed, value.dueAt)
  if (fade <= now.getTime() || hasOrganizedTodo(tx.db, item)) return false
  const written = tx.db.prepare(`INSERT INTO todos (id,title,subject,intent_key,material_key,origin,state,owner,completion,
    due_at,fade_at,binding_json,evidence_json,created_at,updated_at)
    VALUES (?,?,?,'todo',?,'inferred','open','user','manual',?,?,?,?,?,?)
    ON CONFLICT DO NOTHING`).run(randomUUID(), value.title, item.subject, item.materialKey, value.dueAt,
      new Date(fade).toISOString(), JSON.stringify({ sensorId: feed.sensorId, connectorId: feed.connectorId }),
      JSON.stringify({ feedId: feed.id, observedAt: feed.occurredAt }), iso, iso).changes
  if (written) changed(tx, 'todos')
  return written > 0
}

export function canComplete(db: Connection, todo: ProactiveTodo, proofKey: string, now: Date, reported: boolean) {
  return Boolean(db.prepare(`SELECT 1 FROM todos WHERE id = ? AND version = ? AND state = 'open' AND completion = 'verified'
    AND (report_required = 0 OR ?) AND (snoozed_until IS NULL OR snoozed_until <= ?)
    AND json_extract(evidence_json, '$.completionProofKey') IS NOT ?`).get(todo.id, todo.version, Number(reported),
      now.toISOString(), proofKey))
}

export function closeVerifiedTodo(tx: WriteTransaction, todo: ProactiveTodo, proofKey: string, now: Date, reported: boolean) {
  if (!canComplete(tx.db, todo, proofKey, now, reported)) return false
  const iso = now.toISOString()
  tx.db.prepare(`UPDATE todos SET state = 'done', closed_at = ?, close_reason = 'verified', undo_until = ?, updated_at = ?,
    evidence_json = json_set(CASE json_type(evidence_json) WHEN 'object' THEN evidence_json ELSE '{}' END, '$.completionProofKey', ?),
    version = version + 1 WHERE id = ? AND version = ?`)
    .run(iso, new Date(now.getTime() + 7 * DAY_MS).toISOString(), iso, proofKey, todo.id, todo.version)
  if (tx.db.prepare('UPDATE focus SET ended_at = ?, version = version + 1 WHERE todo_id = ? AND ended_at IS NULL').run(iso, todo.id).changes) {
    changed(tx, 'focus')
  }
  changed(tx, 'todos', todo.version + 1)
  return true
}
