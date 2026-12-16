import type { ConversationSearchHit, ConversationSearchInput, ConversationSearchResult } from '@damiao/contracts'
import { Effect } from 'effect'
import type { SqliteStore } from '../../platform/sqlite-store.js'

type MessageHit = Extract<ConversationSearchHit, { kind: 'message' }>
type ThreadHit = Extract<ConversationSearchHit, { kind: 'thread' }>
type MessageMatch = Omit<MessageHit, 'kind' | 'isMain' | 'snippet'> & { content: string }
type ThreadMatch = Omit<ThreadHit, 'kind' | 'isMain' | 'snippet' | 'field'> & { summary: string | null }

export function truncateSearchText(text: string, maxBytes = 512): string {
  let bytes = 0
  let end = 0
  for (const char of text) {
    bytes += Buffer.byteLength(char)
    if (bytes > maxBytes - 3) {
      if (text.length <= maxBytes && Buffer.byteLength(text) <= maxBytes) return text
      return `${text.slice(0, end)}…`
    }
    end += char.length
  }
  return text
}

function matchSnippet(text: string, pattern: RegExp): Pick<ConversationSearchHit, 'snippet' | 'truncated'> {
  pattern.lastIndex = 0
  const first = pattern.exec(text)
  const start = Math.max(0, (first?.index ?? 0) - 48)
  const end = Math.min(text.length, Math.max(start + 150, (first?.index ?? 0) + (first?.[0].length ?? 0)))
  const context = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '')
  pattern.lastIndex = 0
  const parts: { text: string; match: boolean }[] = []
  let offset = 0
  for (const match of context.matchAll(pattern)) {
    if (match.index > offset) parts.push({ text: context.slice(offset, match.index), match: false })
    parts.push({ text: match[0], match: true })
    offset = match.index + match[0].length
  }
  const tail = context.slice(offset) + (end < text.length ? '…' : '')
  if (tail) parts.push({ text: tail, match: false })
  if (start > 0) parts.unshift({ text: '…', match: false })
  return { snippet: parts, ...(start > 0 || end < text.length ? { truncated: true } : {}) }
}

function displayTitle(title: string | null): Pick<ConversationSearchHit, 'title' | 'truncated'> {
  const display = title === null ? null : truncateSearchText(title)
  return { title: display, ...(display === title ? {} : { truncated: true }) }
}

export function searchConversations(read: SqliteStore['Service']['read'], input: ConversationSearchInput) {
  const query = input.query.trim()
  if (!query) return Effect.succeed<ConversationSearchResult>({ hits: [] })

  const scoped = input.threadId !== undefined
  const useFts = Array.from(query).length >= 3
  const term = useFts ? `"${query.replace(/"/g, '""')}"` : query
  const params = { term, limit: input.limit ?? 20, threadId: input.threadId ?? null }
  const containsShort = (field: string) => `instr(lower(${field}), lower(@term)) > 0`
  // FTS can intersect the synthetic scope posting list before looking up message rows.
  const scope = input.threadId == null ? '!m!' : `!${Buffer.from(input.threadId).toString('hex')}!`
  const messageTerm = `content : ${term}${scoped ? ` AND scope : "${scope}"` : ''}`
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')

  const columns = `
    SELECT m.id AS messageId, m.thread_id AS threadId, m.seq, m.role, m.created_at AS timestamp,
      m.content, t.title, COALESCE(t.status, 'open') AS status
  `
  const joinThread = 'LEFT JOIN threads t ON t.id = m.thread_id'
  const messageHit = ({ content, ...row }: MessageMatch): MessageHit => ({
    kind: 'message', isMain: row.threadId === null, ...row, ...displayTitle(row.title), ...matchSnippet(content, pattern),
  })
  const indexedMessages = read((db) => db.prepare<[typeof params], MessageMatch>(`
    ${columns}
    FROM messages_fts JOIN messages m ON m.seq = messages_fts.rowid
    ${joinThread}
    WHERE messages_fts MATCH @term
    ${scoped ? 'AND m.thread_id IS @threadId' : ''}
    ORDER BY messages_fts.rowid DESC LIMIT @limit
  `).all({ ...params, term: messageTerm }).map(messageHit))

  const scanShortMessages = (high: number, low: number, limit: number) => read((db) => {
    const filter = scoped ? 'thread_id IS @threadId' : 'seq BETWEEN @low AND @high'
    const escape = /[%_\\]/.test(query)
    const like = `content LIKE @like${escape ? String.raw` ESCAPE '\'` : ''}`
    // Keep SQLite's fast LIKE path and only scan past NULs on the sparse indexed branch.
    const bindings = { ...params, low, high, limit, like: `%${query.replace(/[\\%_]/g, '\\$&')}%` }
    return db.prepare<[typeof bindings], MessageMatch>(`
      WITH matched AS (
        SELECT seq FROM messages WHERE ${filter} AND ${like}
        UNION ALL
        SELECT seq FROM messages INDEXED BY messages_nul_seq
        WHERE ${filter} AND instr(content, char(0)) > 0 AND NOT (${like}) AND ${containsShort('content')}
        ORDER BY seq DESC LIMIT @limit
      )
      ${columns}
      FROM matched JOIN messages m ON m.seq = matched.seq
      ${joinThread}
      ORDER BY matched.seq DESC
    `).all(bindings).map(messageHit)
  })
  const globalShortMessages = Effect.gen(function* () {
    const hits: MessageHit[] = []
    let high = yield* read((db) => db.prepare<[], { seq: number | null }>('SELECT max(seq) AS seq FROM messages').get()!.seq)
    while (high !== null && hits.length < params.limit) {
      const low = high - 8191
      hits.push(...yield* scanShortMessages(high, low, params.limit - hits.length))
      if (hits.length >= params.limit) break
      // Yield to the event loop between slices; recent inserts above the initial cursor are excluded.
      yield* Effect.promise(() => new Promise<void>((resume) => setImmediate(resume)))
      high = yield* read((db) => db.prepare<[number], { seq: number | null }>(
        'SELECT max(seq) AS seq FROM messages WHERE seq < ?',
      ).get(low)!.seq)
    }
    return hits
  })
  const messages = useFts ? indexedMessages : scoped ? scanShortMessages(0, 0, params.limit) : globalShortMessages

  const threads = input.threadId === null ? Effect.succeed([]) : read((db) => db.prepare<[typeof params], ThreadMatch>(`
    SELECT t.id AS threadId, t.title, t.summary, t.status, t.updated_at AS timestamp
    FROM ${useFts ? 'threads_fts JOIN threads t ON t.id = threads_fts.thread_id' : 'threads t'}
    WHERE ${useFts ? 'threads_fts MATCH @term' : `(${containsShort('t.title')} OR ${containsShort('t.summary')})`}
    ${scoped ? 'AND t.id = @threadId' : ''}
    ORDER BY t.updated_at DESC, t.id LIMIT @limit
  `).all(params).map(({ summary, ...row }): ThreadHit => {
    const titleSnippet = matchSnippet(row.title ?? '', pattern)
    const field = titleSnippet.snippet.some(({ match }) => match) || summary === null ? 'title' : 'summary'
    return {
      kind: 'thread', isMain: false, ...row, field, ...displayTitle(row.title),
      ...(field === 'title' ? titleSnippet : matchSnippet(summary ?? '', pattern)),
    }
  }))

  return Effect.gen(function* () {
    const hits = yield* messages
    if (input.threadId === null) return { hits }
    const metadata = yield* threads
    return { hits: [...hits, ...metadata].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, params.limit) }
  })
}
