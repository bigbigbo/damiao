import { randomUUID } from 'node:crypto'
import { NotFoundError, ValidationError, type UpdateWorldFactInput, type WorldFact, type WorldFactInput } from '@damiao/contracts'
import { redactHerdrText } from '../../platform/herdr-redaction.js'
import type { Connection } from '../../platform/sqlite-store.js'
import { DAY_MS } from './state.js'

const columns = `id, fact_key AS factKey, summary, impact, scope_tags_json AS scopeTagsJson,
  deadline_at AS deadlineAt, expires_at AS expiresAt, source_ref AS sourceRef, status,
  observed_at AS observedAt, created_at AS createdAt, updated_at AS updatedAt, version`
type FactRow = Omit<WorldFact, 'scopeTags'> & { scopeTagsJson: string }
const decode = ({ scopeTagsJson, ...row }: FactRow): WorldFact => ({ ...row, scopeTags: JSON.parse(scopeTagsJson) })
const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim()
const normalizeKey = (key: string) => oneLine(key.normalize('NFKC')).toLowerCase()
const userSource = (ref: string | null) => Boolean(ref?.startsWith('message:') || ref?.startsWith('desk:'))
const maxActive = 15

export class FactBoardFullError extends ValidationError {}

export function listFacts(db: Connection, now: Date) {
  return db.prepare<[string, number], FactRow>(`SELECT ${columns} FROM world_facts WHERE status = 'active' AND expires_at > ?
    ORDER BY deadline_at IS NULL, deadline_at, impact = 'global' DESC, updated_at DESC, id LIMIT ?`)
    .all(now.toISOString(), maxActive).map(decode)
}

export function activeFactByKey(db: Connection, factKey: string, now: Date) {
  const row = db.prepare<[string, string], FactRow>(`SELECT ${columns} FROM world_facts
    WHERE fact_key = ? AND status = 'active' AND expires_at > ?`).get(factKey, now.toISOString())
  return row && decode(row)
}

function activeFact(db: Connection, id: string, now: Date) {
  const row = db.prepare<[string, string, string, string], FactRow>(`SELECT ${columns} FROM world_facts
    WHERE (id = ? OR fact_key = ?) AND status = 'active' AND expires_at > ? ORDER BY id <> ? LIMIT 1`)
    .get(id, normalizeKey(id), now.toISOString(), id)
  if (!row) throw new NotFoundError({ message: '这条态势已不在白板上。' })
  return decode(row)
}

export function normalizeFactDraft(input: Omit<WorldFactInput, 'impact'>, now: Date, sourceRef: string | null, observedAt = now) {
  const observed = Math.min(now.getTime(), observedAt.getTime())
  const user = userSource(sourceRef)
  const factKey = normalizeKey(input.factKey)
  const summary = Array.from(oneLine(redactHerdrText(input.summary).replace(/https?:\/\/\S+/gi, ''))).slice(0, 50).join('')
  const deadline = input.deadlineAt === undefined ? null : Date.parse(input.deadlineAt)
  const requested = input.expiresAt === undefined
    ? Math.max(observed + (input.ttlDays ?? 3) * DAY_MS, deadline ?? 0)
    : Date.parse(input.expiresAt)
  const expiry = Math.min(requested, (user ? now.getTime() : observed) + (user ? 30 : 14) * DAY_MS,
    deadline === null ? Infinity : deadline + DAY_MS)
  if (!factKey || !summary || !Number.isFinite(observed) || !Number.isFinite(expiry) || (deadline !== null && deadline > expiry)) {
    throw new ValidationError({ message: '态势需要有效的主题与有效期，硬死线不能晚于有效期。' })
  }
  const scopeTagsJson = JSON.stringify([...new Set((input.scopeTags ?? []).map((tag) => oneLine(redactHerdrText(tag))).filter(Boolean))].sort())
  return {
    factKey, summary, scopeTagsJson, deadlineAt: deadline === null ? null : new Date(deadline).toISOString(),
    expiresAt: new Date(expiry).toISOString(), observedAt: new Date(observed).toISOString(),
  }
}

type FactDraft = Omit<ReturnType<typeof normalizeFactDraft>, 'observedAt'>

export function upsertFact(db: Connection, input: WorldFactInput | { candidate: FactDraft }, now: Date,
  sourceRef: string | null, observedAt = now, correct = false) {
  const iso = now.toISOString()
  const user = userSource(sourceRef)
  const promotion = 'candidate' in input
  const { factKey, summary, scopeTagsJson, deadlineAt, expiresAt } = promotion ? input.candidate : normalizeFactDraft(input, now, sourceRef, observedAt)
  const observed = Math.min(now.getTime(), observedAt.getTime())
  const impact = promotion ? 'normal' : input.impact
  const byKey = db.prepare<[string], FactRow>(`SELECT ${columns} FROM world_facts WHERE fact_key = ?`)
  const previous = byKey.get(factKey)
  const active = previous?.status === 'active' && previous.expiresAt > iso
  if (!promotion && previous && (observed < Date.parse(previous.observedAt) ||
    (!user && (active && userSource(previous.sourceRef) || previous.status === 'dismissed' && observed <= Date.parse(previous.observedAt))) ||
    (active && previous.summary === summary && previous.impact === impact && previous.deadlineAt === deadlineAt
      && previous.scopeTagsJson === scopeTagsJson && (!user || userSource(previous.sourceRef)) && (!correct || previous.expiresAt === expiresAt)))) {
    return { fact: decode(previous), changed: false }
  }
  if (expiresAt <= iso) throw new ValidationError({ message: '态势有效期必须晚于现在，需要撤下时可以作废。' })
  const needsSlot = !active || (!promotion && !userSource(previous?.sourceRef ?? null))
  if (user && needsSlot && listFacts(db, now).filter((fact) => promotion || userSource(fact.sourceRef)).length >= maxActive) {
    throw new FactBoardFullError({ message: '态势白板已满。请先作废一条。' })
  }
  db.prepare(`UPDATE world_facts SET status = 'expired', version = version + 1, updated_at = ?
    WHERE status = 'active' AND expires_at <= ?`).run(iso, iso)
  db.prepare(`INSERT INTO world_facts (id, fact_key, summary, impact, scope_tags_json, deadline_at, expires_at,
    source_ref, status, observed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    ON CONFLICT(fact_key) DO UPDATE SET summary = excluded.summary, impact = excluded.impact,
    scope_tags_json = excluded.scope_tags_json, deadline_at = excluded.deadline_at, expires_at = excluded.expires_at,
    source_ref = excluded.source_ref, status = 'active', observed_at = excluded.observed_at,
    updated_at = excluded.updated_at, version = world_facts.version + 1`)
    .run(previous?.id ?? randomUUID(), factKey, summary, impact, scopeTagsJson, deadlineAt, expiresAt,
      sourceRef, new Date(observed).toISOString(), iso, iso)
  db.prepare(`UPDATE world_facts SET status = 'superseded', version = version + 1, updated_at = ? WHERE id IN (
    SELECT id FROM world_facts WHERE status = 'active'
    ORDER BY (source_ref GLOB 'message:*' OR source_ref GLOB 'desk:*') IS TRUE DESC, deadline_at IS NULL,
      expires_at DESC, updated_at DESC, id LIMIT -1 OFFSET ?)`).run(iso, maxActive)
  return { fact: decode(byKey.get(factKey)!), changed: true }
}

export function correctFact(db: Connection, id: string, input: UpdateWorldFactInput, now: Date, sourceRef: string) {
  const current = activeFact(db, id, now)
  return upsertFact(db, {
    factKey: current.factKey, summary: input.summary ?? current.summary, expiresAt: input.expiresAt ?? current.expiresAt,
    impact: current.impact, scopeTags: current.scopeTags,
    ...(current.deadlineAt ? { deadlineAt: current.deadlineAt } : {}),
  }, now, sourceRef, now, true)
}

export function dismissFact(db: Connection, id: string, now: Date) {
  const fact = activeFact(db, id, now)
  const at = now.toISOString()
  db.prepare(`UPDATE world_facts SET status = 'dismissed', observed_at = ?, updated_at = ?, version = version + 1
    WHERE id = ?`).run(at, at, fact.id)
  return fact.id
}
