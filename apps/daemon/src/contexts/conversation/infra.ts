import { randomUUID } from 'node:crypto'
import { countOnboardingTurn, onboardingSummary, readOnboardingState, skipIcebreaker } from '../brain/onboarding-store.js'
import { canPersistCapabilitySuggestion } from '../brain/capability-suggestions.js'
import { pageActionReceipts } from './action-receipts.js'
import { ClientRequestId, ConflictError, DecisionId, MessageId, NotFoundError, QuoteRef, ThreadId, ValidationError, WorldFactCandidateRef, isQuoteCandidate, quoteExcerpt, threadListLimit,
  type AdvanceLastSeen, type AgentEvent, type AnswerDecision, type Bootstrap, type BriefingCategory, type BriefingItem,
  type CapabilitySuggestionRef, type CreateDecision, type CreateMessage, type CreateThread, type Decision, type EventSeq,
  type JsonValue, type LastSeen, type Message, type MessagePage, type MessageReadReceipt, type PageQuery, type Thread, type ThreadStatus,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import type { BrainTurn, PendingDecision, TurnContext, TurnProposal } from '../brain/domain.js'
import {
  decodeEvent, eventColumns, SqliteStore,
  type Connection, type EventRow, type WriteTransaction,
} from '../../platform/sqlite-store.js'
import { checkAnswer, checkLastSeen, checkReply, checkThreadStatusChange, checkVersion, Conversation, required } from './domain.js'
import { searchConversations } from './search.js'
import { getDecision, pendingDecisions } from './decision-projection.js'
import { OnboardingDecisionKind, type SupersedeOnboardingProposal } from '@damiao/contracts'

const messageColumns = `
  id, seq, thread_id AS threadId, role, content, refs_json AS refs, version, created_at AS createdAt,
  (SELECT json_type(summary_json, '$.silent') FROM events WHERE events.seq = messages.seq) AS silent
`
const threadColumns = `
  id, title, summary, status, version, updated_at AS updatedAt
`
type MessageRow = Omit<Message, 'refs' | 'silent'> & { refs: string; silent: string | null }

function decodeMessage({ silent, ...row }: MessageRow): Message {
  return { ...row, refs: JSON.parse(row.refs), ...(silent === 'true' ? { silent: true } : {}) }
}

function getMessage(db: Connection, id: MessageId): Message {
  const row = db.prepare<[MessageId], MessageRow>(`SELECT ${messageColumns} FROM messages WHERE id = ?`).get(id)
  return decodeMessage(required(row, 'Message'))
}

function getThread(db: Connection, id: ThreadId): Thread {
  return required(db.prepare<[ThreadId], Thread>(`SELECT ${threadColumns} FROM threads WHERE id = ?`).get(id), 'Thread')
}

function listThreads(db: Connection, status: ThreadStatus = 'open'): Thread[] {
  return db.prepare<[ThreadStatus], Thread>(`
    SELECT ${threadColumns} FROM threads WHERE status = ? ORDER BY updated_at DESC, id LIMIT ${threadListLimit}
  `).all(status)
}

function messagePage(db: Connection, threadId: ThreadId | null, { limit = 50, before, after, aroundSeq: requestedAroundSeq, aroundMessageId }: PageQuery): MessagePage {
  const older = (seq: number, count: number) => db.prepare<[ThreadId | null, number, number], MessageRow>(`
    SELECT ${messageColumns} FROM messages
    WHERE thread_id IS ? AND seq <= ?
    ORDER BY seq DESC LIMIT ?
  `).all(threadId, seq, count)
  const newer = (seq: number, count: number) => db.prepare<[ThreadId | null, number, number], MessageRow>(`
    SELECT ${messageColumns} FROM messages
    WHERE thread_id IS ? AND seq > ?
    ORDER BY seq ASC LIMIT ?
  `).all(threadId, seq, count)
  const aroundSeq = aroundMessageId === undefined ? requestedAroundSeq
    : required(db.prepare<[MessageId, ThreadId | null], { seq: number }>(
      'SELECT seq FROM messages WHERE id = ? AND thread_id IS ?',
    ).get(aroundMessageId, threadId), 'Message anchor').seq

  if (aroundSeq !== undefined) {
    const anchor = required(older(aroundSeq, 1).find(({ seq }) => seq === aroundSeq), 'Message anchor')
    let beforeCount = Math.floor((limit - 1) / 2)
    let beforeRows = older(aroundSeq - 1, beforeCount + 1)
    const afterCount = limit - 1 - Math.min(beforeCount, beforeRows.length)
    const afterRows = newer(aroundSeq, afterCount + 1)
    if (afterRows.length < afterCount) {
      beforeCount = limit - 1 - afterRows.length
      beforeRows = older(aroundSeq - 1, beforeCount + 1)
    }
    const rows = [...beforeRows.slice(0, beforeCount).reverse(), anchor, ...afterRows.slice(0, afterCount)]
    return {
      messages: rows.map(decodeMessage),
      nextBefore: beforeRows.length > beforeCount ? rows[0]!.seq : null,
      nextAfter: afterRows.length > afterCount ? rows.at(-1)!.seq : null,
    }
  }

  if (after !== undefined) {
    const rows = newer(after, limit + 1)
    const messages = rows.slice(0, limit).map(decodeMessage)
    return {
      messages,
      nextBefore: messages.length && older(after, 1).length ? messages[0]!.seq : null,
      nextAfter: rows.length > limit ? messages.at(-1)!.seq : null,
    }
  }

  const rows = older(before === undefined ? Number.MAX_SAFE_INTEGER : before - 1, limit + 1)
  const messages = rows.slice(0, limit).reverse().map(decodeMessage)
  return { messages, nextBefore: rows.length > limit ? messages[0]!.seq : null }
}

function readReceipts(db: Connection, messages: readonly Message[]): MessageReadReceipt[] {
  const ids = messages.filter(({ role }) => role === 'user').map(({ id }) => id)
  if (!ids.length) return []
  return db.prepare<[string], MessageReadReceipt>(`
    WITH sources AS (
      SELECT messages.id, messages.thread_id FROM json_each(?) AS page
      JOIN messages ON messages.id = page.value
    ), receipts AS (
      SELECT source.id AS messageId, source.thread_id AS threadId, event.seq,
        'acknowledged' AS mode, event.summary_json ->> '$.note' AS note,
        event.summary_json ->> '$.readAt' AS readAt
      FROM sources AS source JOIN events AS event ON event.entity_id = source.id
      WHERE event.type = 'message.read'
      UNION ALL
      SELECT source.id, source.thread_id, reply.seq,
        CASE WHEN EXISTS (
          SELECT 1 FROM json_each(reply.refs_json) AS card
          JOIN decisions ON decisions.id = (CASE WHEN card.type = 'object' THEN card.value END ->> '$.decisionId')
          WHERE decisions.proposal_json ->> '$.cardMessageId' = reply.id
            AND decisions.kind = (CASE WHEN card.type = 'object' THEN card.value END ->> '$.kind')
            AND decisions.thread_id IS reply.thread_id
            AND (SELECT count(*) FROM json_each(CASE WHEN card.type = 'object' THEN card.value END)) = 2
        ) THEN 'proposed' ELSE 'replied' END,
        NULL, reply.created_at
      FROM messages AS reply CROSS JOIN json_each(reply.refs_json) AS ref
      JOIN sources AS source ON source.id = (CASE WHEN ref.type = 'object' THEN ref.value END ->> '$.messageId')
      WHERE reply.role = 'assistant' AND reply.thread_id IS source.thread_id
        AND (CASE WHEN ref.type = 'object' THEN ref.value END ->> '$.kind') = 'reply_to'
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY messageId ORDER BY seq DESC) AS rank FROM receipts
    )
    SELECT messageId, threadId, mode, note, readAt FROM ranked WHERE rank = 1 ORDER BY seq
  `).all(JSON.stringify(ids))
}

function threadPage(db: Connection, id: ThreadId, query: PageQuery) {
  const page = messagePage(db, id, query)
  const actionReceipts = pageActionReceipts(db, page.messages)
  return { thread: getThread(db, id), ...page, readReceipts: readReceipts(db, page.messages),
    ...(actionReceipts.length ? { actionReceipts } : {}) }
}

function cursor(db: Connection) {
  return db.prepare<[], { seq: EventSeq }>('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get()!.seq
}

function lastSeen(db: Connection): LastSeen {
  return db.prepare<[], LastSeen>(`
    SELECT user_last_seen_seq AS userLastSeenSeq, version FROM client_state WHERE id = 1
  `).get()!
}

function asJsonRecord(value: JsonValue | undefined): Record<string, JsonValue> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Record<string, JsonValue>
}

function asNonBlankStr(value: JsonValue | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function clipText(text: string, maxChars = 140): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars)}…`
}

/** Only these event types may surface in the Focus / Mini-App summary; everything else stays internal. */
const briefingCategoryByEventType: Readonly<Record<string, BriefingCategory>> = {
  'app.briefing': 'mini_app',
  'app.alert': 'mini_app',
  'proactive.shelved': 'proactive_shelved',
}

function formatBriefingItem(event: AgentEvent, count: number, category: BriefingCategory): BriefingItem {
  const summary = asJsonRecord(event.summary)
  if (category === 'mini_app') {
    const preview = asNonBlankStr(summary?.preview)
      ?? asNonBlankStr(summary?.summary)
      ?? asNonBlankStr(summary?.title)
      ?? `应用 ${event.entityId} 检测到新的巡检异常`
    return {
      count,
      latest: event,
      category,
      headline: '小应用巡检异常',
      summaryText: clipText(preview, 140),
      threadId: null,
      appId: asNonBlankStr(summary?.appId) ?? event.entityId,
    }
  }
  const threadId = asNonBlankStr(summary?.threadId)
  return {
    count,
    latest: event,
    category,
    headline: clipText(asNonBlankStr(summary?.headline) ?? asNonBlankStr(summary?.title) ?? '搁置进展', 36),
    summaryText: clipText(asNonBlankStr(summary?.summary) ?? asNonBlankStr(summary?.content) ?? '有不急于打断的新进展，已整理至在跟的事', 140),
    threadId: threadId ? ThreadId.make(threadId) : null,
    appId: null,
  }
}

function projectBriefing(db: Connection, afterSeq: EventSeq, upToSeq: EventSeq): BriefingItem[] {
  if (upToSeq <= afterSeq) return []
  const events = db.prepare<[number, number, string], EventRow>(`
    SELECT ${eventColumns} FROM events
    WHERE seq > ? AND seq <= ? AND type IN (SELECT value FROM json_each(?))
    ORDER BY seq ASC
  `).all(afterSeq, upToSeq, JSON.stringify(Object.keys(briefingCategoryByEventType))).map(decodeEvent)

  const groups = new Map<string, { count: number; latest: AgentEvent; category: BriefingCategory }>()
  for (const event of events) {
    const category = briefingCategoryByEventType[event.type]!
    const focusKey = asNonBlankStr(asJsonRecord(event.summary)?.focusId)
    const key = category === 'mini_app' ? `mini_app:${event.entityId}` : `proactive_shelved:${focusKey ?? event.entityId}`
    const existing = groups.get(key)
    if (existing) {
      existing.count += 1
      existing.latest = event
    } else {
      groups.set(key, { count: 1, latest: event, category })
    }
  }
  return [...groups.values()]
    .sort((left, right) => right.latest.seq - left.latest.seq)
    .map((group) => formatBriefingItem(group.latest, group.count, group.category))
}

function bootstrap(db: Connection, query: PageQuery): Bootstrap {
  const cursorSeq = cursor(db)
  const seen = lastSeen(db)
  const page = messagePage(db, null, query)
  return {
    ...page,
    actionReceipts: pageActionReceipts(db, page.messages),
    onboarding: onboardingSummary(readOnboardingState(db)),
    readReceipts: readReceipts(db, page.messages),
    cursorSeq,
    lastSeen: seen,
    brief: projectBriefing(db, seen.userLastSeenSeq, cursorSeq),
    threads: listThreads(db),
    pendingDecisions: pendingDecisions(db),
    enabledMiniApps: [],
  }
}

function advanceLastSeen({ db }: WriteTransaction, input: AdvanceLastSeen): LastSeen {
  const state = lastSeen(db)
  checkLastSeen(state, input, cursor(db))
  if (input.seq === state.userLastSeenSeq) return state
  db.prepare('UPDATE client_state SET user_last_seen_seq = ?, version = version + 1 WHERE id = 1').run(input.seq)
  return lastSeen(db)
}

function acknowledgeMessage(tx: WriteTransaction, id: MessageId, note: string | undefined) {
  const { threadId, role, version } = getMessage(tx.db, id)
  if (role !== 'user') throw new ValidationError({ message: 'Only user messages can be acknowledged' })
  const receipt: MessageReadReceipt = {
    messageId: id, threadId, mode: 'acknowledged', note: note ?? null, readAt: new Date().toISOString(),
  }
  tx.appendEvent({ type: 'message.read', entityId: id, version, summary: receipt })
  return receipt
}

function deriveAutoThreadTitle(content: string): string | null {
  const firstLine = content
    .trim()
    .split('\n')
    .map((line) => line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/(\*\*|__|\*|_|\`|^#+\s*)/g, '').trim())
    .find((line) => line.length > 0)
  if (!firstLine) return null
  return firstLine.length > 48 ? `${firstLine.slice(0, 48)}...` : firstLine
}

interface InternalMessageInput {
  readonly content: string
  readonly role?: Message['role']
  readonly refs?: readonly JsonValue[]
}

function persistMessage(
  tx: WriteTransaction,
  input: InternalMessageInput,
  thread: Thread | null,
  { replyTo, silent, quiet, notifyVia }: { replyTo?: MessageId; silent?: true; quiet?: true; notifyVia?: 'web' | 'daemon' } = {},
) {
  const { db, appendEvent } = tx
  const id = MessageId.make(randomUUID())
  const role = input.role ?? 'user'
  const threadId = thread?.id ?? null
  const threadVersion = thread ? thread.version + 1 : null
  const autoTitle = thread && thread.title === null && role === 'user' ? deriveAutoThreadTitle(input.content) : null
  const event = appendEvent({
    type: 'message.created', entityId: id, version: 1,
    summary: {
      threadId, threadVersion, role, preview: input.content.slice(0, 160),
      ...(autoTitle ? { threadTitle: autoTitle } : {}),
      ...(replyTo === undefined ? {} : { replyToMessageId: replyTo }),
      ...(silent ? { silent } : {}),
      // Counts as unread without raising a desktop notification.
      ...(quiet ? { quiet } : {}),
      ...(notifyVia ? { notifyVia } : {}),
    },
  })
  db.prepare(`
    INSERT INTO messages (id, seq, thread_id, role, content, refs_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, event.seq, threadId, role, input.content, JSON.stringify(input.refs ?? []), event.createdAt)
  if (thread) {
    db.prepare('UPDATE threads SET version = ?, title = ?, updated_at = ? WHERE id = ?')
      .run(threadVersion, autoTitle ?? thread.title, event.createdAt, thread.id)
  } else if (role === 'user' || role === 'assistant') skipIcebreaker(tx)
  return { message: getMessage(db, id), threadVersion }
}

function createMessage(tx: WriteTransaction, input: Pick<CreateMessage, 'content' | 'role' | 'refs' | 'expectedVersion'>, threadId: ThreadId | null) {
  const thread = threadId === null ? null : getThread(tx.db, threadId)
  checkReply(thread, input.expectedVersion)
  const quotes = input.refs?.filter(isQuoteCandidate) ?? []
  if (quotes.length === 0) return persistMessage(tx, input, thread)
  const parsed = Schema.decodeUnknownResult(QuoteRef)(quotes[0])
  if (quotes.length > 1 || parsed._tag === 'Failure' || (input.role ?? 'user') !== 'user') {
    throw new ValidationError({ message: 'Expected one valid quote on a user message' })
  }
  const original = tx.db.prepare<[MessageId, ThreadId | null], Pick<Message, 'role' | 'content'>>(`
    SELECT role, content FROM messages WHERE id = ? AND thread_id IS ?
  `).get(parsed.success.messageId, threadId)
  if (!original || original.role === 'system') {
    throw new ValidationError({ message: 'Quote must reference a user or assistant message in this conversation' })
  }
  const quote: QuoteRef = {
    kind: 'quote', messageId: parsed.success.messageId, role: original.role, excerpt: quoteExcerpt(original.content),
  }
  const refs = input.refs!.map((ref) => ref === quotes[0] ? quote : ref)
  return persistMessage(tx, { ...input, refs }, thread)
}

function createSideChat(tx: WriteTransaction, input: CreateThread): Thread {
  const { db, appendEvent } = tx
  const { title = null } = input
  const summary = input.contextSummary?.trim() || null
  let opening = input.openingMessage?.trim()
  if (!opening && summary) {
    const topic = title ? `我们在这里继续聊「${title}」。` : '我们在这里继续聊刚才的话题。'
    opening = `${topic} 主对话里提到的背景是「${clipText(summary)}」。你可以直接发想深入的问题，我们从那里接着聊。`
  }
  const id = ThreadId.make(randomUUID())
  // Publish the committed version even if the client receives the two events separately.
  const event = appendEvent({ type: 'thread.created', entityId: id, version: opening ? 2 : 1, summary: { title } })
  db.prepare('INSERT INTO threads (id, title, summary, updated_at) VALUES (?, ?, ?, ?)')
    .run(id, title, summary, event.createdAt)
  if (opening) persistMessage(tx, { role: 'assistant', content: opening }, getThread(db, id), { silent: true })
  return getThread(db, id)
}

function setSideChatStatus(
  { db, appendEvent }: WriteTransaction, id: ThreadId, expectedVersion: number, status: ThreadStatus,
): Thread {
  const thread = getThread(db, id)
  checkThreadStatusChange(thread, expectedVersion, status)
  const event = appendEvent({
    type: status === 'open' ? 'thread.reopened' : 'thread.closed', entityId: id, version: thread.version + 1, summary: {},
  })
  db.prepare('UPDATE threads SET status = ?, version = ?, updated_at = ? WHERE id = ?')
    .run(status, event.version, event.createdAt, id)
  return getThread(db, id)
}

/** Retitles an open side chat without bumping updated_at, so sidebar recency order and Pi session stay untouched. */
function renameSideChat({ db, appendEvent }: WriteTransaction, id: ThreadId, title: string): Thread {
  const thread = getThread(db, id)
  if (thread.status === 'closed') throw new ConflictError({ message: 'Thread is closed' })
  const nextTitle = title.trim()
  if (thread.title === nextTitle) return thread
  const event = appendEvent({
    type: 'thread.updated', entityId: id, version: thread.version + 1, summary: { threadId: id, title: nextTitle },
  })
  db.prepare('UPDATE threads SET title = ?, version = ? WHERE id = ?')
    .run(nextTitle, event.version, id)
  return getThread(db, id)
}

/** Posts an assistant message into the main conversation, linking the side chat it concerns when there is one. */
export function postAssistantMessage(
  tx: WriteTransaction, threadId: ThreadId | null, content: string, refs: readonly JsonValue[] = [],
  options: { readonly quiet?: boolean; readonly silent?: boolean; readonly notifyVia?: 'web' | 'daemon' | undefined } = {},
) {
  return persistMessage(tx, {
    role: 'assistant', content,
    refs: threadId === null ? refs : [{ kind: 'thread', threadId }, ...refs],
  }, null, options.silent ? { silent: true } : options.quiet ? { quiet: true }
    : options.notifyVia ? { notifyVia: options.notifyVia } : {}).message
}

/** Posts a message as the user's own words in the main conversation; the Brain answers it like any user message. */
export function postUserMessage(tx: WriteTransaction, content: string) {
  return persistMessage(tx, { role: 'user', content }, null).message
}

export function postOriginReply(tx: WriteTransaction, origin: Pick<Message, 'id' | 'threadId'>, content: string, refs: readonly JsonValue[]) {
  const thread = origin.threadId === null ? null : getThread(tx.db, origin.threadId)
  const openThread = thread?.status === 'open' ? thread : null
  return persistMessage(tx, {
    role: 'assistant', content,
    refs: [...refs, { kind: 'reply_to', messageId: origin.id },
      ...(thread && !openThread ? [{ kind: 'thread', threadId: thread.id }] : [])],
  }, openThread, { replyTo: origin.id }).message
}

function createDecision({ db, appendEvent }: WriteTransaction, input: CreateDecision, id = DecisionId.make(randomUUID())): Decision {
  checkVersion(0, input.expectedVersion)
  const { threadId = null } = input
  if (threadId !== null) getThread(db, threadId)

  const event = appendEvent({
    type: 'decision.created', entityId: id, version: 1,
    summary: { kind: input.kind, status: 'pending', threadId },
  })
  db.prepare(`
    INSERT INTO decisions (id, thread_id, kind, proposal_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, threadId, input.kind, JSON.stringify(input.proposal),
    input.expiresAt === undefined ? null : new Date(input.expiresAt).toISOString(), event.createdAt)
  return getDecision(db, id)
}

function answerDecision({ db, appendEvent, now }: WriteTransaction, id: DecisionId, input: AnswerDecision): Decision {
  const decision = getDecision(db, id)
  if (Schema.is(OnboardingDecisionKind)(decision.kind)) throw new ConflictError({ message: 'Use the onboarding decision executor' })
  checkAnswer(decision, input, Date.parse(now))
  db.prepare('UPDATE decisions SET status = ?, answer_json = ?, version = version + 1 WHERE id = ?')
    .run(input.status, JSON.stringify(input.answer ?? null), id)
  appendEvent({
    type: 'decision.answered', entityId: id, version: decision.version + 1,
    summary: { kind: decision.kind, status: input.status, threadId: decision.threadId },
  })
  return getDecision(db, id)
}

const isFactCandidateRef = Schema.is(WorldFactCandidateRef)
function conversationHistoryBefore(db: Connection, threadId: ThreadId | null, beforeSeq: EventSeq): Message[] {
  return db.prepare<[ThreadId | null, number], MessageRow>(`
    SELECT ${messageColumns} FROM messages
    WHERE thread_id IS ? AND seq < ?
      AND NOT EXISTS (SELECT 1 FROM json_each(messages.refs_json) AS ref
        WHERE ref.type = 'object' AND json_extract(ref.value, '$.kind') = 'world_fact_status')
    ORDER BY seq ASC
  `).all(threadId, beforeSeq).map((row) => {
    const message = decodeMessage(row)
    return { ...message, refs: message.refs.filter((ref) => !isFactCandidateRef(ref)) }
  })
}

function brainContext(db: Connection, id: MessageId): TurnContext {
  const message = getMessage(db, id)
  if (message.role !== 'user') throw new ValidationError({ message: 'A brain turn requires a user message' })
  const thread = message.threadId === null ? null : getThread(db, message.threadId)
  const quote = message.refs.find(Schema.is(QuoteRef))
  const original = quote && db.prepare<[MessageId, ThreadId | null, number], { content: string }>(`
    SELECT content FROM messages WHERE id = ? AND thread_id IS ? AND seq < ? AND role IN ('user', 'assistant')
  `).get(quote.messageId, message.threadId, message.seq)
  return {
    message,
    ...(quote ? { quotedMessage: { role: quote.role, content: original?.content ?? quote.excerpt } } : {}),
    threadSummary: thread?.summary ?? null,
    history: conversationHistoryBefore(db, message.threadId, message.seq),
    ...(db.prepare("SELECT 1 FROM events WHERE seq > ? AND entity_id = ? AND type = 'message.read' LIMIT 1").get(message.seq, id)
      ? { acknowledged: true } : {}),
  }
}

function brainReply(tx: WriteTransaction, source: Message, reply: BrainTurn, candidate?: CapabilitySuggestionRef) {
  const thread = source.threadId === null ? null : getThread(tx.db, source.threadId)
  const refs = reply.refs.filter((ref) => !(ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'capability_suggestion'))
  if (!thread && source.role === 'user' && candidate && canPersistCapabilitySuggestion(tx.db, candidate)) refs.push(candidate)
  return persistMessage(tx, {
    role: 'assistant',
    content: reply.content, refs: [...refs, { kind: 'reply_to', messageId: source.id }],
  }, thread, { replyTo: source.id }).message
}

function supersedeProposal(tx: WriteTransaction, kind: OnboardingDecisionKind, input: SupersedeOnboardingProposal) {
  const { supersedesDecisionId: id, expectedDecisionVersion: version } = input
  const result = tx.db.prepare(`UPDATE decisions SET status = 'rejected', version = version + 1,
    answer_json = '{"outcome":"superseded"}'
    WHERE id = ? AND version = ? AND thread_id IS NULL AND kind = ? AND status = 'pending'
      AND NOT EXISTS (SELECT 1 FROM decision_executions WHERE decision_id = decisions.id)`)
    .run(id, version, kind)
  if (result.changes !== 1) throw new ConflictError({ message: '仅可替代主对话中同类、尚未执行的待确认草稿。' })
  tx.appendEvent({
    type: 'decision.answered', entityId: id, version: version + 1,
    summary: { kind, threadId: null, status: 'rejected', outcome: 'superseded' },
  })
}

function brainProposal(
  tx: WriteTransaction, source: Message, requestId: ClientRequestId, reply: BrainTurn, proposal: TurnProposal,
): PendingDecision {
  if (Schema.is(OnboardingDecisionKind)(proposal.kind)) {
    if (source.threadId !== null || source.role !== 'user') throw new ValidationError({ message: '上手草稿只能由主对话生成。' })
    if (tx.db.prepare(`SELECT 1 FROM decision_executions WHERE kind = ?
        AND phase IN ('applying', 'partially_failed') LIMIT 1`).get(proposal.kind)) {
      throw new ConflictError({ message: '请先重试剩余写入或人工结案，再创建同类草稿。' })
    }
    if (proposal.supersedes) supersedeProposal(tx, proposal.kind, proposal.supersedes)
  }
  const id = DecisionId.make(randomUUID())
  const card = brainReply(tx, source, { ...reply, refs: [...reply.refs, { kind: proposal.kind, decisionId: id }] })
  createDecision(tx, {
    kind: proposal.kind, clientRequestId: requestId, expectedVersion: 0, expiresAt: proposal.expiresAt,
    proposal: { ...proposal.details, cardMessageId: card.id, sourceMessageId: source.id },
    ...(source.threadId && { threadId: source.threadId }),
  }, id)
  return { status: 'pending_decision', decisionId: id }
}

export const ConversationSqlite = Layer.effect(Conversation, Effect.gen(function* () {
  const store = yield* SqliteStore
  return Conversation.of({
    bootstrap: (query) => store.read((db) => bootstrap(db, query)),
    messages: (query) => store.read((db) => {
      const page = messagePage(db, null, query)
      const actionReceipts = pageActionReceipts(db, page.messages)
      const result = actionReceipts.length ? { ...page, actionReceipts } : page
      return query.before !== undefined || query.aroundSeq !== undefined || query.after !== undefined
        || query.aroundMessageId !== undefined
        ? { ...result, readReceipts: readReceipts(db, page.messages) }
        : result
    }),
    search: (input) => searchConversations(store.read, input),
    messageBookmarkSource: (id) => store.read((db) => {
      const message = getMessage(db, id)
      if (message.role === 'system') throw new NotFoundError({ message: '找不到可收藏的消息' })
      return { message, threadTitle: message.threadId === null ? null : getThread(db, message.threadId).title }
    }),
    postMessage: (input) => store.command('message.create', input, (tx) => createMessage(tx, input, null)),
    threads: (status = 'open') => store.read((db) => listThreads(db, status)),
    openSideChat: (input) => store.command('sideChat.create', input, (tx) => {
      checkVersion(0, input.expectedVersion)
      return createSideChat(tx, input)
    }),
    closeSideChat: (id, input) => store.command(`sideChat.close:${id}`, input, (tx) => setSideChatStatus(tx, id, input.expectedVersion, 'closed')),
    reopenSideChat: (id, input) => store.command(`sideChat.reopen:${id}`, input, (tx) => setSideChatStatus(tx, id, input.expectedVersion, 'open')),
    renameSideChat: (id, input) => {
      const normalized = { ...input, title: input.title.trim(), expectedVersion: 0 }
      return store.command(`sideChat.rename:${id}`, normalized, (tx) => renameSideChat(tx, id, normalized.title))
    },
    thread: (id, query) => store.read((db) => threadPage(db, id, query)),
    reply: (id, input) => store.command(`thread.reply:${id}`, input, (tx) => createMessage(tx, input, id)),
    pendingDecisions: () => store.read(pendingDecisions),
    decision: (id) => store.read((db) => getDecision(db, id)),
    propose: (input) => store.command('decision.create', input, (tx) => {
      if (Schema.is(OnboardingDecisionKind)(input.kind)) throw new ValidationError({ message: '上手草稿只能由主对话生成。' })
      return createDecision(tx, input)
    }),
    answer: (id, input) => store.command(`decision.answer:${id}`, input, (tx) => answerDecision(tx, id, input)),
    brainContext: (id) => store.read((db) => brainContext(db, id)),
    coordinationContext: (id) => store.read((db) => {
      const message = getMessage(db, id)
      const history = db.prepare<[ThreadId | null, MessageId], MessageRow>(`
        SELECT ${messageColumns} FROM messages WHERE thread_id IS ? AND id <> ? AND role IN ('user', 'assistant')
        ORDER BY seq DESC LIMIT 12
      `).all(message.threadId, id).reverse().map((row) => decodeMessage({ ...row, content: row.content.slice(-2000) }))
      return { message, history }
    }),
    acknowledgeMessage: (message, { note } = {}) => store.write((tx) => acknowledgeMessage(tx, message.id, note)),
    saveBrainReply(source, reply, options) {
      const clientRequestId = ClientRequestId.make(`brain:${source.id}`)
      return store.command('brain.reply', { clientRequestId, expectedVersion: 0 }, (tx) => {
        const message = brainReply(tx, source, reply, options?.capabilitySuggestion)
        if (source.threadId === null && source.role === 'user' && options?.countOnboardingTurn) countOnboardingTurn(tx, source.id)
        return message.id
      })
    },
    saveBrainProposal(source, reply, proposal) {
      const clientRequestId = ClientRequestId.make(`brain:${source.id}`)
      return store.command('brain.propose', { clientRequestId, expectedVersion: 0 },
        (tx) => brainProposal(tx, source, clientRequestId, reply, proposal))
    },
    advanceLastSeen: (input) => store.command('lastSeen.advance', input, (tx) => advanceLastSeen(tx, input)),
  })
}))
