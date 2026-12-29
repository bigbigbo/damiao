import { randomUUID } from 'node:crypto'
import {
  ConflictError, MessageId, NotFoundError, ValidationError, type CreateProactiveTodo, type ProactiveFocus,
  type ProactiveTodo, type SetProactiveFocus, type UpdateProactiveTodo,
} from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { evidenceBinding, feedEvidenceReader } from './evidence.js'
import { readFeedPage, type FeedSource } from './feeds.js'

export const DAY_MS = 86_400_000
export const asIso = (value: string | null) => value === null ? null : new Date(value).toISOString()
export const earliestFadeAt = (progressAt: number, dueAt: string | null) =>
  Math.max(progressAt + 3 * DAY_MS, dueAt ? Date.parse(dueAt) + DAY_MS : 0)
const todoColumns = `id, legacy_ref AS legacyRef, title, subject, intent_key AS intentKey, material_key AS materialKey,
  origin, state, owner, completion, report_required AS reportRequired, due_at AS dueAt, snoozed_until AS snoozedUntil,
  fade_at AS fadeAt, closed_at AS closedAt, close_reason AS closeReason, undo_until AS undoUntil, version, created_at AS createdAt, updated_at AS updatedAt,
  json_extract(evidence_json, '$.continuation.needsReconfirmation') AS needsReconfirmation,
  COALESCE(evidence_json ->> '$.reviewNote', NULLIF(substr(evidence_json ->> '$.lastVerified', 1, 2000), '')) AS reviewNote,
  CASE WHEN json_type(evidence_json, '$.sourceRef') = 'text'
    AND substr(evidence_json ->> '$.sourceRef', 1, 8) = 'message:'
    AND length(trim(substr(evidence_json ->> '$.sourceRef', 9))) > 0
    THEN trim(substr(evidence_json ->> '$.sourceRef', 9)) END AS originMessageId`
type TodoRow = Omit<ProactiveTodo, 'reportRequired' | 'needsReconfirmation' | 'reviewNote' | 'originMessageId'> & {
  reportRequired: number; needsReconfirmation: number | null; reviewNote: string | null; originMessageId: string | null
}
const decodeTodo = ({ reportRequired, needsReconfirmation, reviewNote, originMessageId, ...row }: TodoRow): ProactiveTodo => ({
  ...row, reportRequired: reportRequired === 1,
  ...(needsReconfirmation === 1 && row.state === 'open' ? { needsReconfirmation: true } : {}),
  ...(originMessageId ? { originMessageId: MessageId.make(originMessageId) } : {}),
  ...(reviewNote ? { reviewNote } : {}),
})

export function listTodos(db: Connection, now: Date) {
  return db.prepare<[string], TodoRow>(`SELECT ${todoColumns} FROM todos WHERE state = 'open' OR closed_at >= ?
    ORDER BY state <> 'open', COALESCE(closed_at, updated_at) DESC, id`).all(new Date(now.getTime() - 30 * DAY_MS).toISOString()).map(decodeTodo)
}

function todoRowById(db: Connection, id: string): TodoRow {
  const row = db.prepare<[string, string, string], TodoRow>(`SELECT ${todoColumns} FROM todos
    WHERE id = ? OR legacy_ref = ? ORDER BY id <> ? LIMIT 1`).get(id, id, id)
  if (!row) throw new NotFoundError({ message: '待办不存在。' })
  return row
}
export const todoById = (db: Connection, id: string) => decodeTodo(todoRowById(db, id))

export function createTodo(db: Connection, input: typeof CreateProactiveTodo.Type, now: Date, sourceRef: string | null,
  sources: readonly FeedSource[] = [], extraEvidence: Record<string, unknown> = {}) {
  const id = randomUUID()
  const feedId = input.completionFeedId
  const feed = feedId ? readFeedPage(db, now, sources, { limit: 1 }, undefined, feedId).feeds[0] : undefined
  const binding = feed && evidenceBinding(feed, feedEvidenceReader(db)(feed.id))
  if (feedId && (!binding || !input.completionCondition?.trim()
    || !sources.some((pair) => pair.sensorId === binding.sensorId && pair.bindingId === binding.bindingId))) {
    throw new ValidationError({ message: '可核实结案需要可用的原始动态和明确的完成条件。' })
  }
  db.prepare(`INSERT INTO todos
    (id, title, subject, intent_key, material_key, origin, state, owner, completion, report_required, due_at,
      binding_json, evidence_json, created_at, updated_at)
    VALUES (?, ?, ?, 'todo', 'initial', 'explicit', 'open', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.title.trim(), `manual:${id}`, input.owner ?? 'user', binding ? 'verified' : 'manual', Number(input.reportRequired ?? false),
      asIso(input.dueAt ?? null), JSON.stringify(binding ?? {}),
      JSON.stringify({ ...extraEvidence, sourceRef, completionCondition: input.completionCondition?.trim() }),
      now.toISOString(), now.toISOString())
  return todoById(db, id)
}

export function ensureHerdrTodo(db: Connection, input: {
  sessionId: string; title: string; originMessageId: MessageId; todoId?: string
}, now: Date) {
  const existing = db.prepare<[string, string], TodoRow>(`SELECT ${todoColumns} FROM todos
    WHERE state = 'open' AND (evidence_json ->> '$.herdrSessionId' = ? OR evidence_json ->> '$.sourceRef' = ?)
    ORDER BY created_at, id LIMIT 1`).get(input.sessionId, `herdr:${input.sessionId}`)
  if (existing) return { todo: decodeTodo(existing), changed: false }
  if (input.todoId) {
    const candidate = db.prepare<[string, string, string], {
      id: string; state: string; sessionType: string | null; sessionValue: string | null
    }>(`SELECT id, state, json_type(evidence_json, '$.herdrSessionId') AS sessionType,
      evidence_json ->> '$.herdrSessionId' AS sessionValue
      FROM todos WHERE id = ? OR legacy_ref = ? ORDER BY id <> ? LIMIT 1`).get(input.todoId, input.todoId, input.todoId)
    const unbound = candidate?.state === 'open' && (candidate.sessionType === null || candidate.sessionType === 'null'
      || candidate.sessionType === 'text' && !candidate.sessionValue?.trim())
    if (candidate && unbound) {
      db.prepare(`UPDATE todos SET
        evidence_json = CASE json_type(evidence_json)
          WHEN 'object' THEN json_set(evidence_json, '$.herdrSessionId', ?)
          ELSE json_set(json_object('previousEvidence', json(evidence_json)), '$.herdrSessionId', ?)
        END,
        version = version + 1, updated_at = ? WHERE id = ?`)
        .run(input.sessionId, input.sessionId, now.toISOString(), candidate.id)
      return { todo: todoById(db, candidate.id), changed: true }
    }
  }
  const todo = createTodo(db, { title: input.title, owner: 'assistant' }, now,
    `message:${input.originMessageId}`, [], { herdrSessionId: input.sessionId })
  return { todo, changed: true }
}

export function updateTodo(db: Connection, id: string, input: typeof UpdateProactiveTodo.Type, now: Date) {
  const row = todoRowById(db, id)
  const todo = decodeTodo(row)
  if (todo.version !== input.version) throw new ConflictError({ message: '待办已更新，请刷新后重试。' })
  if (input.undoVerified && (todo.state !== 'done' || todo.closeReason !== 'verified' ||
    !todo.undoUntil || todo.undoUntil <= now.toISOString())) {
    throw new ValidationError({ message: '该自动结案已无法撤销。' })
  }
  const state = input.undoVerified ? 'open' : input.state ?? todo.state
  if (state === 'faded' && todo.state !== 'faded' && !input.reviewNote?.trim()) {
    throw new ValidationError({ message: '淡出待办需要核查说明。' })
  }
  const origin = input.claim ? 'explicit' : todo.origin
  if (state === 'open' && todo.state !== 'open' && db.prepare(`SELECT 1 FROM todos
    WHERE id <> ? AND subject = ? AND intent_key = ? AND state = 'open'`).get(todo.id, todo.subject, todo.intentKey)) {
    throw new ConflictError({ message: '同一对象已有打开的待办。' })
  }
  const iso = now.toISOString()
  const title = input.title?.trim() ?? todo.title
  const owner = input.owner ?? todo.owner
  const dueAt = input.dueAt === undefined ? todo.dueAt : asIso(input.dueAt)
  const fadeAt = todo.fadeAt === null ? null : new Date(Math.max(
    Date.parse(todo.fadeAt), dueAt ? Date.parse(dueAt) + DAY_MS : 0,
    state === 'open' && todo.state !== 'open' ? earliestFadeAt(now.getTime(), dueAt) : 0,
  )).toISOString()
  const snoozedUntil = input.snoozedUntil === undefined ? todo.snoozedUntil : asIso(input.snoozedUntil)
  const reviewNote = input.reviewNote?.trim() ?? todo.reviewNote
  const confirms = row.needsReconfirmation === 1 && (input.claim === true || input.title !== undefined || input.owner !== undefined
    || input.state !== undefined || input.dueAt !== undefined || input.snoozedUntil !== undefined)
  if (!confirms && title === todo.title && owner === todo.owner && dueAt === todo.dueAt && snoozedUntil === todo.snoozedUntil
    && origin === todo.origin && state === todo.state && reviewNote === todo.reviewNote) return todo
  db.prepare(`UPDATE todos SET title = ?, owner = ?, due_at = ?, snoozed_until = ?, origin = ?, state = ?,
    closed_at = ?, close_reason = ?, fade_at = ?, undo_until = CASE WHEN ? = 'open' THEN NULL ELSE undo_until END,
    evidence_json = CASE WHEN ? IS NULL THEN json_remove(evidence_json, '$.continuation.needsReconfirmation')
      ELSE json_set(json_remove(CASE json_type(evidence_json) WHEN 'object' THEN evidence_json
        ELSE json_object('previousEvidence', json(evidence_json)) END, '$.continuation.needsReconfirmation'), '$.reviewNote', ?) END,
    version = version + 1, updated_at = ? WHERE id = ?`)
    .run(title, owner, dueAt, snoozedUntil, origin, state, state === 'open' ? null : todo.closedAt ?? iso,
      state === 'open' ? null : state === todo.state ? todo.closeReason : input.reviewNote ? 'reviewed' : 'manual',
      fadeAt, state, input.reviewNote?.trim() ?? null, input.reviewNote?.trim() ?? null, iso, todo.id)
  if (state !== 'open') endFocus(db, iso, todo.id)
  return todoById(db, todo.id)
}

const focusColumns = `id, todo_id AS todoId, subject, label, started_at AS startedAt, ended_at AS endedAt, version`
export function currentFocus(db: Connection) {
  return db.prepare<[], ProactiveFocus>(`SELECT ${focusColumns} FROM focus WHERE ended_at IS NULL`).get() ?? null
}
export const focusById = (db: Connection, id: string) =>
  db.prepare<[string], ProactiveFocus>(`SELECT ${focusColumns} FROM focus WHERE id = ?`).get(id) ?? null

function endFocus(db: Connection, at: string, todoId?: string) {
  return todoId === undefined
    ? db.prepare('UPDATE focus SET ended_at = ?, version = version + 1 WHERE ended_at IS NULL').run(at).changes
    : db.prepare('UPDATE focus SET ended_at = ?, version = version + 1 WHERE ended_at IS NULL AND todo_id = ?').run(at, todoId).changes
}

export function setFocus(db: Connection, input: typeof SetProactiveFocus.Type, now: Date, sourceRef: string) {
  const current = currentFocus(db)
  const iso = now.toISOString()
  const todo = input.todoId ? todoById(db, input.todoId) : null
  if (todo && todo.state !== 'open') throw new ValidationError({ message: '只能专注于打开的待办。' })
  const label = input.label?.trim() ?? todo?.title
  if (label === undefined) {
    endFocus(db, iso)
    return null
  }
  if (current?.label === label && current.todoId === (todo?.id ?? null)) return current
  endFocus(db, iso)
  const id = randomUUID()
  db.prepare(`INSERT INTO focus (id, todo_id, subject, label, source_ref, started_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, todo?.id ?? null, todo?.subject ?? `manual:${id}`, label, sourceRef, iso)
  return currentFocus(db)
}
