import { createHash } from 'node:crypto'
import { ValidationError, type ActionReceiptView, type Message, type MessageId, type ThreadId } from '@damiao/contracts'
import type { Connection, WriteTransaction } from '../../platform/sqlite-store.js'

export interface TurnActionContext {
  originMessageId: MessageId
  actionDedupeKey: string
}

type Kind = ActionReceiptView['actionKind']
const cols = `id, origin_message_id AS originMessageId, thread_id AS threadId, action_kind AS actionKind,
  entity_id AS entityId, title, next_fire_at AS nextFireAt, seq, created_at AS createdAt`

export function turnActionContext(originMessageId: MessageId, kind: Kind, input: unknown): TurnActionContext {
  const canonical = JSON.stringify(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value)
  return { originMessageId, actionDedupeKey: createHash('sha256').update(kind).update('\0').update(canonical).digest('hex') }
}

export function findActionReceipt(db: Connection, context: TurnActionContext, kind: Kind) {
  const saved = db.prepare<[MessageId, string], ActionReceiptView>(`SELECT ${cols} FROM turn_action_receipts
    WHERE origin_message_id = ? AND action_dedupe_key = ?`).get(context.originMessageId, context.actionDedupeKey)
  if (saved && saved.actionKind !== kind) throw new ValidationError({ message: '工具回执与动作不匹配。' })
  return saved
}

export function appendActionReceipt(tx: WriteTransaction, context: TurnActionContext,
  action: Pick<ActionReceiptView, 'actionKind' | 'entityId' | 'title' | 'nextFireAt'>): ActionReceiptView {
  const origin = tx.db.prepare<[MessageId], { threadId: ThreadId | null }>(
    `SELECT thread_id AS threadId FROM messages WHERE id = ? AND role = 'user'`,
  ).get(context.originMessageId)
  if (!origin) throw new ValidationError({ message: '工具回执必须关联真实用户消息。' })
  const id = createHash('sha256').update(JSON.stringify([context.originMessageId, context.actionDedupeKey])).digest('hex')
  const summary = { id, originMessageId: context.originMessageId, threadId: origin.threadId, ...action }
  const event = tx.appendEvent({ type: 'action.receipt_created', entityId: id, version: 1, summary })
  tx.db.prepare(`INSERT INTO turn_action_receipts (id, origin_message_id, thread_id, action_dedupe_key,
    action_kind, entity_id, title, next_fire_at, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, context.originMessageId, origin.threadId, context.actionDedupeKey,
      action.actionKind, action.entityId, action.title, action.nextFireAt, event.seq, event.createdAt)
  return { ...summary, seq: event.seq, createdAt: event.createdAt }
}

export function readActionReceipts(db: Connection, origins: readonly string[]) {
  return origins.length === 0 ? [] : db.prepare<[string], ActionReceiptView>(`SELECT ${cols} FROM turn_action_receipts
    WHERE origin_message_id IN (SELECT value FROM json_each(?)) ORDER BY seq`).all(JSON.stringify(origins))
}

export function pageActionReceipts(db: Connection, messages: readonly Message[]) {
  return readActionReceipts(db, messages.flatMap((message) => message.role === 'user' ? [message.id]
    : message.role === 'assistant' ? message.refs.flatMap((ref) =>
      ref && typeof ref === 'object' && !Array.isArray(ref) && 'kind' in ref && ref.kind === 'reply_to'
        && 'messageId' in ref && typeof ref.messageId === 'string' ? [ref.messageId] : []) : []))
}
