import { projectTurnBlocks, type AgentEvent, type Bootstrap, type BrainFailure, type BrainQueueSnapshot, type Message, type MessageReadReceipt, type ThreadId, type TurnBlock } from '@damiao/contracts'
import { extractMessageMeta, type parseEventSummary } from '../services/payloads.js'
import type { BrainDeltaFrame } from '../services/sse.js'
import type { StreamingDraft, WorkspaceMetaSnapshot } from './keys.js'

export function projectRefreshedMeta(prev: WorkspaceMetaSnapshot | undefined, snapshot: Bootstrap): WorkspaceMetaSnapshot {
  const newer = prev && prev.cursorSeq > snapshot.cursorSeq
  return {
    cursorSeq: newer ? prev.cursorSeq : snapshot.cursorSeq,
    lastSeen: snapshot.lastSeen,
    brief: prev ? prev.brief.filter((item) => item.latest.seq > snapshot.lastSeen.userLastSeenSeq) : snapshot.brief,
    enabledMiniApps: snapshot.enabledMiniApps,
    effectiveBrainModel: newer && prev.effectiveBrainModel
      ? prev.effectiveBrainModel : snapshot.effectiveBrainModel ?? prev?.effectiveBrainModel ?? null,
    activeBrainMessages: newer ? prev.activeBrainMessages : snapshot.activeBrainMessages,
    brainQueue: prev?.brainQueue ?? snapshot.brainQueue,
  }
}

export function runningTurnForThread(queue: BrainQueueSnapshot | undefined, threadId: ThreadId | null) {
  return queue?.running.find((turn) => turn.threadId === threadId) ?? null
}

export function isConversationRunning(input: {
  readonly threadId: ThreadId | null
  readonly brainQueue?: BrainQueueSnapshot
  readonly posting: boolean
  readonly drafts: readonly StreamingDraft[]
  readonly messages: readonly Message[]
  readonly activeMessages: readonly string[]
}): boolean {
  const { threadId, brainQueue, posting, drafts, messages, activeMessages } = input
  if (posting || drafts.some((draft) => !draft.settledBy)) return true
  if (brainQueue !== undefined) return runningTurnForThread(brainQueue, threadId) !== null
  return messages.some((message) => message.role === 'user' && activeMessages.includes(message.id))
}

export function canSteerMessage(queue: BrainQueueSnapshot | undefined, message: Message) {
  const running = runningTurnForThread(queue, message.threadId)
  return message.role === 'user' && running?.canSteer === true
    && running.messageId !== message.id && queue?.queuedMessageIds.includes(message.id) === true
}

export function splitQueuedMessages(
  messages: readonly Message[],
  queue: BrainQueueSnapshot | undefined,
  readReceipts: Readonly<Record<string, MessageReadReceipt>>,
  brainFailures: Readonly<Record<string, BrainFailure>>,
) {
  if (!queue?.queuedMessageIds.length) return { timelineMessages: messages, queuedMessages: [] }

  const runningIds = new Set(queue.running.map(({ messageId }) => messageId))
  const byId = new Map(messages.map((message) => [message.id, message]))
  const queuedMessages = [...new Set(queue.queuedMessageIds)].flatMap((id) => {
    const message = byId.get(id)
    if (message?.role !== 'user' || runningIds.has(id) || readReceipts[id] || brainFailures[id]) return []
    return [message]
  })
  if (!queuedMessages.length) return { timelineMessages: messages, queuedMessages }

  const queuedIds = new Set(queuedMessages.map(({ id }) => id))
  return { timelineMessages: messages.filter(({ id }) => !queuedIds.has(id)), queuedMessages }
}

export function projectPendingMessage(
  prev: WorkspaceMetaSnapshot | undefined, message: Pick<Message, 'id' | 'role' | 'seq'>,
) {
  if (message.role !== 'user' || !prev?.activeBrainMessages || message.seq <= prev.cursorSeq
    || prev.activeBrainMessages.includes(message.id)) return prev
  return { ...prev, activeBrainMessages: [...prev.activeBrainMessages, message.id] }
}

export function completedSource(event: AgentEvent, summary: ReturnType<typeof parseEventSummary>) {
  if (event.type === 'message.read' || event.type === 'brain.failed') return event.entityId
  return event.type === 'message.created' ? summary.replyToMessageId : null
}

export function projectEventMeta(
  prev: WorkspaceMetaSnapshot | undefined, event: AgentEvent, summary: ReturnType<typeof parseEventSummary>,
) {
  if (!prev || event.seq <= prev.cursorSeq) return prev
  const completed = completedSource(event, summary)
  let activeBrainMessages = prev.activeBrainMessages
  if (completed) {
    activeBrainMessages = activeBrainMessages?.filter((id) => id !== completed)
  } else if (event.type === 'message.created' && summary.role === 'user'
    && activeBrainMessages && !activeBrainMessages.includes(event.entityId)) {
    activeBrainMessages = [...activeBrainMessages, event.entityId]
  }
  return { ...prev, cursorSeq: event.seq, activeBrainMessages }
}

export function removeStreamingDraft(prev: Record<string, StreamingDraft> | undefined, id: string) {
  if (!prev?.[id]) return prev
  const next = { ...prev }
  delete next[id]
  return next
}

export function hasDeltaPayload(delta: BrainDeltaFrame) {
  return Boolean(delta.text) || Boolean(delta.thinkingDelta) || delta.phase !== undefined || delta.step !== undefined || delta.block !== undefined
}

export function projectBrainDelta(prev: Record<string, StreamingDraft>, delta: BrainDeltaFrame, updatedAt: string) {
  if (!hasDeltaPayload(delta)) return prev
  const current = prev[delta.messageId]
  if (current?.settledBy) return prev
  const content = `${current?.content ?? ''}${delta.text}`
  const thinking = (delta.thinkingDelta
    ? `${current?.thinking ?? ''}${delta.thinkingDelta}`
    : current?.thinking
  )
  const phase = delta.phase ?? current?.phase
  let steps = current?.steps
  if (delta.step) {
    const step = delta.step
    const existing = [...(steps ?? [])]
    const index = existing.findIndex(({ id, kind }) => id === step.id && kind === step.kind)
    if (index >= 0) existing[index] = step
    else existing.push(step)
    steps = existing.slice(-40)
  }
  const blocks = projectTurnBlocks(current?.blocks ?? [], delta, Date.parse(updatedAt) || 0)
  const finalTextId = delta.block?.kind === 'text' && delta.block.action === 'end' && delta.block.final
    ? delta.block.id : current?.finalTextId
  return {
    ...prev,
    [delta.messageId]: {
      id: delta.messageId, threadId: delta.threadId, content, blocks, updatedAt,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(phase !== undefined ? { phase } : {}),
      ...(steps !== undefined ? { steps } : {}),
      ...(finalTextId !== undefined ? { finalTextId } : {}),
    },
  }
}

type ToolBlock = Extract<TurnBlock, { kind: 'tool' }>
type TurnRow = Exclude<TurnBlock, ToolBlock> | { kind: 'tools'; id: string; tools: ToolBlock[] }

export function groupTurnBlocks(blocks: readonly TurnBlock[]): TurnRow[] {
  const rows: TurnRow[] = []
  for (const block of blocks) {
    if (block.kind === 'tool') {
      const last = rows.at(-1)
      if (last?.kind === 'tools') last.tools.push(block)
      else rows.push({ kind: 'tools', id: `${block.stepKind}:${block.id}`, tools: [block] })
    } else {
      rows.push(block)
    }
  }
  return rows
}

export function draftsWithoutReplies(drafts: readonly StreamingDraft[], messages: readonly Message[]) {
  if (!drafts.length) return drafts
  const delivered = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    delivered.add(message.id)
    const source = extractMessageMeta(message).replyToMessageId
    if (source) delivered.add(source)
  }
  return drafts.filter((draft) => !delivered.has(draft.id) && (!draft.settledBy || !delivered.has(draft.settledBy)))
}
