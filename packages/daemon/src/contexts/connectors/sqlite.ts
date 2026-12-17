import { createHash, randomUUID } from 'node:crypto'
import {
  AmbientFragmentId,
  type AmbientConnectorSource,
  type AmbientFragment,
  type JsonValue,
} from '@damiao/contracts'
import { proactiveFeedWindowMs } from '../../platform/schema.js'
import type { Connection, WriteTransaction } from '../../platform/sqlite-store.js'
import type { AmbientSearchOptions, NewAmbientFragmentInput } from './domain.js'

const QUERY_STOPWORDS = new Set([
  '帮我', '帮忙', '一下', '任务', '推进', '处理',
  '看看', '查看', '确认', '开始', '执行', '修改', '实现', '修复', '跟进', '这个', '那个',
  '需要', '可以', '请帮', '请你', '我们', '现在', '今天', '相关', '问题', '需求',
  '群里', '群聊', '说的', '群里说的', '提到的', '调整', '重构', '优化', '改造',
  'please', 'help', 'implement', 'fix', 'update', 'build', 'create',
])

const CJK_FILLER_SPLIT_REGEX = new RegExp(
  [
    '请帮我', '麻烦帮我', '群聊里说的', '群里说的', '群里提到的', '群里讲的', '刚才说的', '之前说的',
    '帮我', '帮忙', '请你', '麻烦', '推进', '创建', '安排',
    '处理', '跟进', '看看', '查看', '确认', '开始', '执行', '一下', '关于', '针对',
    '群聊里', '群里说', '群里', '群聊', '说的', '提到的', '讲的',
    '调整', '修改', '实现', '修复', '重构', '优化', '改造', '升级', '补充', '完成',
    '这个', '那个', '现在', '今天', '相关', '问题', '需求',
    '把', '将', '给', '对', '在', '里', '的', '了', '吗', '呢', '吧', '啊', '呀', '和', '与', '及', '并',
  ].join('|'),
  'gu',
)

const CJK_RUN_REGEX = /[\p{Script=Han}]{2,}/gu
const SINGLE_CJK_TEST = /[\p{Script=Han}]/u

export function computeContentHash(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n').trim()
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function connectorSourceLabel(source: AmbientConnectorSource): string {
  switch (source) {
    case 'slack':
      return 'Slack'
    case 'jira':
      return 'Jira'
    case 'github':
      return 'GitHub'
    default:
      return source
  }
}

type FragmentRow = {
  rowid: number
  id: AmbientFragmentId
  source: AmbientConnectorSource
  threadId: string
  threadTitle: string | null
  sender: string
  timestamp: string
  content: string
  contentHash: string
  workspaceHint: string | null
  metadataJson: string
  ingestedAt: string
}

const fragmentSelectColumns = `
  rowid, id, source, thread_id AS threadId, thread_title AS threadTitle,
  sender, timestamp, content, content_hash AS contentHash,
  workspace_hint AS workspaceHint, metadata_json AS metadataJson,
  ingested_at AS ingestedAt
`

function decodeFragmentRow(row: FragmentRow): AmbientFragment {
  return {
    id: row.id,
    source: row.source,
    threadId: row.threadId,
    threadTitle: row.threadTitle,
    sender: row.sender,
    timestamp: row.timestamp,
    content: row.content,
    contentHash: row.contentHash,
    workspaceHint: row.workspaceHint,
    metadata: JSON.parse(row.metadataJson) as JsonValue,
    ingestedAt: row.ingestedAt,
  }
}

function buildSearchText(input: {
  readonly source: string
  readonly threadId: string
  readonly threadTitle: string | null
  readonly sender: string
  readonly workspaceHint: string | null
  readonly content: string
}): string {
  return [
    input.source,
    input.threadId,
    input.threadTitle ?? '',
    input.sender,
    input.workspaceHint ?? '',
    input.content,
  ].filter(Boolean).join('\n')
}

export function evictOverflowFragmentsInTx(tx: WriteTransaction, maxFragments: number, now = new Date()): number {
  const safeCap = Math.max(1, Math.floor(maxFragments))
  const deleted = tx.db.prepare<[string, number]>(`
    DELETE FROM ambient_fragments
    WHERE (expires_at IS NULL OR expires_at <= ?)
    AND rowid IN (
      SELECT rowid FROM ambient_fragments
      ORDER BY timestamp DESC, rowid DESC
      LIMIT -1 OFFSET ?
    )
  `).run(now.toISOString(), safeCap)
  return deleted.changes
}

interface AmbientFeedIngest {
  readonly sensorId: string
  readonly connectorId: string | null
  readonly baseline: boolean
  readonly windowHours?: number
}

export function ingestAmbientFragmentsInTx(
  tx: WriteTransaction,
  inputs: readonly NewAmbientFragmentInput[],
  maxFragments = 5000,
  now = new Date(),
  feed?: AmbientFeedIngest,
): {
  readonly inserted: readonly AmbientFragment[]
  readonly claimedCount: number
  readonly deduplicatedCount: number
  readonly evictedCount: number
  readonly totalFragments: number
} {
  const nowIso = now.toISOString()
  const configuredHours = feed?.windowHours
  const windowMs = configuredHours !== undefined && Number.isFinite(configuredHours)
    ? Math.max(proactiveFeedWindowMs, Math.min(72, configuredHours) * 3_600_000) : proactiveFeedWindowMs
  const insertStmt = tx.db.prepare<unknown[], FragmentRow>(`
    INSERT OR IGNORE INTO ambient_fragments (
      id, source, thread_id, thread_title, sender, timestamp,
      content, content_hash, search_text, workspace_hint, metadata_json, ingested_at, expires_at,
      sensor_id, connector_id, baseline
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source, thread_id, sender, timestamp, content_hash) DO UPDATE SET
      sensor_id = excluded.sensor_id, connector_id = excluded.connector_id
    WHERE excluded.sensor_id IS NOT NULL AND ambient_fragments.sensor_id IS NULL
    RETURNING ${fragmentSelectColumns}
  `)

  const inserted: AmbientFragment[] = []
  let claimedCount = 0
  let deduplicatedCount = 0

  for (const raw of inputs) {
    const content = raw.content.trim()
    if (!content) continue
    const threadId = raw.threadId.trim() || `${raw.source}:default`
    const threadTitle = raw.threadTitle?.trim() || null
    const sender = raw.sender.trim() || 'unknown'
    const parsedTs = Date.parse(raw.timestamp)
    const timestamp = Number.isNaN(parsedTs) ? nowIso : new Date(parsedTs).toISOString()
    const expiresAt = feed ? new Date(Math.min(Date.parse(timestamp), now.getTime()) + windowMs).toISOString() : null
    const contentHash = computeContentHash(content)
    const workspaceHint = raw.workspaceHint?.trim() || null
    const searchText = buildSearchText({
      source: raw.source,
      threadId,
      threadTitle,
      sender,
      workspaceHint,
      content,
    })

    const id = AmbientFragmentId.make(randomUUID())
    const saved = insertStmt.get(
      id,
      raw.source,
      threadId,
      threadTitle,
      sender,
      timestamp,
      content,
      contentHash,
      searchText,
      workspaceHint,
      JSON.stringify(raw.metadata ?? {}),
      nowIso,
      expiresAt,
      feed?.sensorId ?? null,
      feed?.connectorId ?? null,
      feed?.baseline ? 1 : 0,
    )

    if (saved?.id === id) {
      inserted.push(decodeFragmentRow(saved))
    } else {
      deduplicatedCount += 1
      if (saved) claimedCount += 1
    }
  }

  const evictedCount = inserted.length > 0 ? evictOverflowFragmentsInTx(tx, maxFragments, now) : 0
  const totalFragments = tx.db.prepare<[], number>('SELECT COUNT(*) FROM ambient_fragments').pluck().get() ?? 0

  return {
    inserted,
    claimedCount,
    deduplicatedCount,
    evictedCount,
    totalFragments,
  }
}

export function extractQueryTokens(rawQuery: string, maxTokens = 12): string[] {
  const sliced = rawQuery.slice(0, 320)
  const matches = sliced.match(/[\p{L}\p{M}\p{N}_#-]+/gu) ?? []
  const unique: string[] = []
  const seen = new Set<string>()
  for (const token of matches) {
    const trimmed = token.replace(/^[-_]+|[-_]+$/g, '').trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    unique.push(trimmed)
    if (unique.length >= maxTokens) break
  }
  return unique
}

function escapeFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`
}

function querySingleGroupStrict(
  db: Connection,
  tokens: readonly string[],
  sources: readonly AmbientConnectorSource[] | undefined,
  limit: number,
): AmbientFragment[] {
  if (tokens.length === 0) return []
  const long = tokens.filter((token) => Array.from(token).length >= 3)
  const short = tokens.filter((token) => Array.from(token).length < 3)

  const conditions: string[] = short.map(() => 'instr(lower(search_text), lower(?)) > 0')
  const params: Array<string | number> = [...short]

  if (long.length > 0) {
    conditions.push('rowid IN (SELECT rowid FROM ambient_fragments_fts WHERE ambient_fragments_fts MATCH ?)')
    params.push(long.map(escapeFtsPhrase).join(' AND '))
  }
  if (sources && sources.length > 0) {
    conditions.push('source IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(sources))
  }

  params.push(limit)
  return db.prepare<Array<string | number>, FragmentRow>(`
    SELECT ${fragmentSelectColumns}
    FROM ambient_fragments
    WHERE ${conditions.join(' AND ')}
    ORDER BY timestamp DESC, rowid DESC
    LIMIT ?
  `).all(...params).map(decodeFragmentRow)
}

interface CjkSubtermCandidate {
  readonly term: string
  readonly kind: 'chunk' | 'trigram' | 'bigram'
}

function decomposeCjkToken(rawToken: string, maxGrams = 16): CjkSubtermCandidate[] {
  const results: CjkSubtermCandidate[] = []
  const seen = new Set<string>()

  const push = (term: string, kind: CjkSubtermCandidate['kind']) => {
    const trimmed = term.trim()
    if (!trimmed || QUERY_STOPWORDS.has(trimmed)) return
    if (seen.has(trimmed)) return
    seen.add(trimmed)
    results.push({ term: trimmed, kind })
  }

  for (const runMatch of rawToken.matchAll(CJK_RUN_REGEX)) {
    const run = runMatch[0]
    const segments = run
      .split(CJK_FILLER_SPLIT_REGEX)
      .map((part) => part.trim())
      .filter((part) => Array.from(part).length >= 2)

    for (const seg of segments) {
      const chars = Array.from(seg)
      if (chars.length >= 2 && chars.length <= 6) {
        push(seg, chars.length >= 3 ? 'chunk' : 'bigram')
      }
      if (chars.length >= 4) {
        for (let i = 0; i <= chars.length - 3 && results.length < maxGrams; i += 1) {
          push(chars.slice(i, i + 3).join(''), 'trigram')
        }
      }
      if (chars.length >= 3) {
        for (let i = 0; i <= chars.length - 2 && results.length < maxGrams; i += 1) {
          push(chars.slice(i, i + 2).join(''), 'bigram')
        }
      }
      if (results.length >= maxGrams) break
    }
    if (results.length >= maxGrams) break
  }

  return results
}

export function searchAmbientFragments(
  db: Connection,
  options: AmbientSearchOptions,
): AmbientFragment[] {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 12)))
  const tokens = extractQueryTokens(options.query, 12)
  if (tokens.length === 0) {
    if (options.sources && options.sources.length > 0) {
      return db.prepare<[string, number], FragmentRow>(`
        SELECT ${fragmentSelectColumns}
        FROM ambient_fragments
        WHERE source IN (SELECT value FROM json_each(?))
        ORDER BY timestamp DESC, rowid DESC
        LIMIT ?
      `).all(JSON.stringify(options.sources), safeLimit).map(decodeFragmentRow)
    }
    return []
  }

  const strictMatches = querySingleGroupStrict(db, tokens, options.sources, safeLimit)
  const hasLongCjkToken = tokens.some(
    (t) => SINGLE_CJK_TEST.test(t) && Array.from(t).length >= 3,
  )
  if (strictMatches.length >= safeLimit || (tokens.length <= 2 && !hasLongCjkToken)) {
    return strictMatches
  }

  const scored = new Map<string, {
    fragment: AmbientFragment
    score: number
    strongHitCount: number
    bigramHitCount: number
  }>()

  const addHit = (fragment: AmbientFragment, weight: number, kind: 'strong' | 'bigram') => {
    const prev = scored.get(fragment.id)
    if (prev) {
      prev.score += weight
      if (kind === 'strong') prev.strongHitCount += 1
      else prev.bigramHitCount += 1
    } else {
      scored.set(fragment.id, {
        fragment,
        score: weight,
        strongHitCount: kind === 'strong' ? 1 : 0,
        bigramHitCount: kind === 'bigram' ? 1 : 0,
      })
    }
  }

  for (const item of strictMatches) {
    addHit(item, Math.max(20, tokens.length * 10), 'strong')
  }

  const filteredTokens = tokens.filter((t) => !QUERY_STOPWORDS.has(t.toLowerCase()))
  const effectiveTokens = filteredTokens.length > 0 ? filteredTokens : tokens
  let totalExtractedBigrams = 0

  for (const token of effectiveTokens) {
    const isLongCjk = SINGLE_CJK_TEST.test(token) && Array.from(token).length >= 3

    if (isLongCjk) {
      for (const hit of querySingleGroupStrict(db, [token], options.sources, safeLimit * 2)) {
        addHit(hit, 7, 'strong')
      }
      const subterms = decomposeCjkToken(token, 16)
      for (const sub of subterms) {
        if (sub.kind === 'bigram') totalExtractedBigrams += 1
        const subWeight = sub.kind === 'chunk' ? 6 : sub.kind === 'trigram' ? 5 : 2
        const hitKind = sub.kind === 'bigram' ? 'bigram' : 'strong'
        for (const hit of querySingleGroupStrict(db, [sub.term], options.sources, safeLimit * 2)) {
          addHit(hit, subWeight, hitKind)
        }
      }
      continue
    }

    const weight = Array.from(token).length >= 4 ? 8 : (Array.from(token).length >= 2 ? 4 : 1)
    for (const hit of querySingleGroupStrict(db, [token], options.sources, safeLimit * 2)) {
      addHit(hit, weight, 'strong')
    }
  }

  return [...scored.values()]
    .filter((entry) =>
      entry.strongHitCount >= 1
      || entry.bigramHitCount >= 2
      || (totalExtractedBigrams <= 2 && entry.bigramHitCount >= 1),
    )
    .sort((left, right) =>
      right.score - left.score
      || right.fragment.timestamp.localeCompare(left.fragment.timestamp)
      || right.fragment.id.localeCompare(left.fragment.id),
    )
    .slice(0, safeLimit)
    .map(({ fragment }) => fragment)
}

export interface LegacySourceCounts {
  slack: number
  jira: number
  github: number
  [source: string]: number
}

export interface LegacySourceLatest {
  slack: string | null
  jira: string | null
  github: string | null
  [source: string]: string | null
}

export function readColdIndexCounts(db: Connection): {
  readonly totalFragments: number
  readonly countsBySource: LegacySourceCounts
  readonly latestBySource: LegacySourceLatest
} {
  const counts: LegacySourceCounts = { slack: 0, jira: 0, github: 0 }
  const latest: LegacySourceLatest = {
    slack: null,
    jira: null,
    github: null,
  }

  const grouped = db.prepare<[], {
    source: AmbientConnectorSource
    cnt: number
    maxTs: string | null
  }>(`
    SELECT source, COUNT(*) AS cnt, MAX(timestamp) AS maxTs
    FROM ambient_fragments
    GROUP BY source
  `).all()

  let totalFragments = 0
  for (const row of grouped) {
    counts[row.source] = row.cnt
    latest[row.source] = row.maxTs
    totalFragments += row.cnt
  }

  return {
    totalFragments,
    countsBySource: counts,
    latestBySource: latest,
  }
}
