import type { AgentEvent, Bootstrap, Message } from '@damiao/contracts'
import type { parseEventSummary } from '../services/payloads.js'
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
  }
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
  return Boolean(delta.text) || Boolean(delta.thinkingDelta) || delta.phase !== undefined || delta.step !== undefined
}

export function projectBrainDelta(prev: Record<string, StreamingDraft>, delta: BrainDeltaFrame, updatedAt: string) {
  if (!hasDeltaPayload(delta)) return prev
  const current = prev[delta.messageId]
  const content = `${current?.content ?? ''}${delta.text}`
  const thinking = (delta.thinkingDelta
    ? `${current?.thinking ?? ''}${delta.thinkingDelta}`
    : current?.thinking
  )?.slice(-1_600)
  const phase = delta.phase ?? current?.phase
  let steps = current?.steps
  if (delta.step) {
    const step = delta.step
    const existing = [...(steps ?? [])]
    const index = existing.findIndex(({ id }) => id === step.id)
    if (index >= 0) existing[index] = step
    else existing.push(step)
    steps = existing.slice(-40)
  }
  return {
    ...prev,
    [delta.messageId]: {
      id: delta.messageId, threadId: delta.threadId, content, updatedAt,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(phase !== undefined ? { phase } : {}),
      ...(steps !== undefined ? { steps } : {}),
    },
  }
}
