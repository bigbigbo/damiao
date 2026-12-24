import type { EventSeq, Message, MessageId, MessagePage, MessageReadReceipt, ThreadPage } from '@damiao/contracts'
import { extractReplyReadReceipts } from '../services/payloads.js'

interface ConversationPages<Page> {
  pages: Page[]
  pageParams: (EventSeq | undefined)[]
}

export function upsertMessagesChronological(
  existing: readonly Message[], incoming: readonly Message[],
): readonly Message[] {
  const byId = new Map<string, Message>()
  for (const message of existing) byId.set(message.id, message)
  for (const message of incoming) byId.set(message.id, message)
  return [...byId.values()].sort((a, b) => a.seq - b.seq)
}

export function flattenTimelinePages(pages: readonly Pick<MessagePage, 'messages'>[]): readonly Message[] {
  const ordered = [...pages].reverse().flatMap((page) => page.messages)
  const seen = new Set<string>()
  const unique: Message[] = []
  for (const message of ordered) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    unique.push(message)
  }
  return unique.sort((a, b) => a.seq - b.seq)
}

function choosePreferredReceipt(existing: MessageReadReceipt | undefined, incoming: MessageReadReceipt) {
  if (!existing || incoming.mode === 'acknowledged') return incoming
  if (existing.mode === 'acknowledged' && !incoming.note) return existing
  if (incoming.note && !existing.note) return incoming
  return incoming.readAt >= existing.readAt ? incoming : existing
}

export function mergeReadReceiptRecords(
  base: Record<string, MessageReadReceipt>, incoming: readonly MessageReadReceipt[],
): Record<string, MessageReadReceipt> {
  if (incoming.length === 0) return base
  const next = { ...base }
  for (const receipt of incoming) {
    next[receipt.messageId] = choosePreferredReceipt(next[receipt.messageId], receipt)
  }
  return next
}

export const EMPTY_READ_RECEIPTS: Record<string, MessageReadReceipt> = {}

export function selectConversationPages(
  pages: readonly MessagePage[] | undefined, aroundSeq?: EventSeq, deriveReceipts = false,
) {
  const messages = pages ? flattenTimelinePages(pages) : []
  const readReceipts = pages?.reduce((acc, page) => mergeReadReceiptRecords(
    deriveReceipts ? mergeReadReceiptRecords(acc, extractReplyReadReceipts(page.messages)) : acc,
    page.readReceipts ?? [],
  ), {} as Record<string, MessageReadReceipt>) ?? EMPTY_READ_RECEIPTS
  return { messages, readReceipts, actionReceipts: pages?.flatMap((page) => page.actionReceipts ?? []) ?? [],
    anchorId: messages.find(({ seq }) => seq === aroundSeq)?.id }
}

export function appendTimelineMessage(prev: ConversationPages<MessagePage> | undefined, message: Message) {
  const [latest, ...older] = prev?.pages ?? []
  if (!prev || !latest) return { pages: [{ messages: [message], nextBefore: null }], pageParams: [undefined] }
  if (older.some((page) => page.messages.some(({ id }) => id === message.id))) return prev
  return { ...prev, pages: [{ ...latest, messages: upsertMessagesChronological(latest.messages, [message]) }, ...older] }
}

function mergeLatestPage<Page extends MessagePage>(
  prev: ConversationPages<Page> | undefined,
  page: Page,
  project: (head: Page, fields: Pick<MessagePage, 'messages' | 'nextBefore'>) => Page,
): ConversationPages<Page> {
  const [head, ...older] = prev?.pages ?? []
  if (!prev || !head) return { pages: [page], pageParams: [undefined] }
  const olderIds = new Set(older.flatMap((entry) => entry.messages.map(({ id }) => id)))
  const fields = {
    messages: upsertMessagesChronological(head.messages, page.messages.filter(({ id }) => !olderIds.has(id))),
    nextBefore: older.length > 0 ? head.nextBefore : page.nextBefore,
  }
  return { ...prev, pages: [project(head, fields), ...older] }
}

export function projectLatestTimelinePage(prev: ConversationPages<MessagePage> | undefined, page: MessagePage) {
  return mergeLatestPage(prev, page, (head, fields) => ({
    ...fields,
    ...(head.actionReceipts || page.actionReceipts ? { actionReceipts: mergeActionReceipts(head, page) } : {}),
  }))
}

function mergeActionReceipts(head: MessagePage, page: MessagePage) {
  return [...new Map([...(head.actionReceipts ?? []), ...(page.actionReceipts ?? [])].map((receipt) => [receipt.id, receipt])).values()]
}

export function projectLatestThreadPage(prev: ConversationPages<ThreadPage> | undefined, page: ThreadPage) {
  return mergeLatestPage(prev, page, (head, fields) => ({
    ...head,
    ...fields,
    thread: head.thread.version > page.thread.version ? head.thread : page.thread,
    ...(page.readReceipts ? { readReceipts: page.readReceipts } : {}),
    ...(page.actionReceipts ? { actionReceipts: mergeActionReceipts(head, page) } : {}),
  }))
}

export function projectThreadRefetch(previous: ConversationPages<ThreadPage> | undefined, incoming: ConversationPages<ThreadPage>) {
  const head = previous?.pages[0]
  const fetched = incoming.pages[0]
  if (!head || !fetched || head.thread.version <= fetched.thread.version) return incoming
  return projectLatestThreadPage(incoming, { ...head, nextBefore: fetched.nextBefore })
}

export function projectBookmarks(ids: readonly MessageId[], messageId: MessageId, active: boolean) {
  if (!active) return ids.filter((id) => id !== messageId)
  return ids.includes(messageId) ? ids : [...ids, messageId]
}
