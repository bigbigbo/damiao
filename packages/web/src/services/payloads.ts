import {
  AttentionCardRef,
  AttentionPsRef,
  AttentionReceiptRef,
  BrainModelConfig,
  DecisionId,
  LoopCaptureRef,
  EffectiveBrainModel,
  MessageId,
  MessageReadReceipt,
  ThreadId,
  type AgentEvent,
  type BriefingCategory,
  type BriefingItem,
  type Decision,
  type JsonValue,
  type Message,
  type MessageReadMode,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'

type JsonObject = { readonly [key: string]: JsonValue }

function asRecord(value: JsonValue | undefined): JsonObject | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as JsonObject
}

function asString(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asNumber(value: JsonValue | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asBoolean(value: JsonValue | undefined): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asStringArray(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

export interface ExtractedMessageMeta {
  readonly replyToMessageId?: string
  readonly linkedThreadId?: ThreadId
  readonly linkedDecisionId?: DecisionId
  /** The single decision card of the attention engine. */
  readonly attentionCard?: AttentionCardRef
  /** The 0-token P.S. bar under a reply, never part of the reply text. */
  readonly attentionPs?: AttentionPsRef
  readonly attentionReceipt?: AttentionReceiptRef
  /** "记下了" capsules: what this reply captured into the attention ledger. */
  readonly captures: ReadonlyArray<LoopCaptureRef>
}

const decodeAttentionCard = Schema.decodeUnknownOption(AttentionCardRef)
const decodeAttentionPs = Schema.decodeUnknownOption(AttentionPsRef)
const decodeAttentionReceipt = Schema.decodeUnknownOption(AttentionReceiptRef)
const decodeLoopCapture = Schema.decodeUnknownOption(LoopCaptureRef)

export function extractMessageMeta(message: Message): ExtractedMessageMeta {
  let replyToMessageId: string | undefined
  let linkedThreadId: ThreadId | undefined
  let linkedDecisionId: DecisionId | undefined
  let attentionCard: AttentionCardRef | undefined
  let attentionPs: AttentionPsRef | undefined
  let attentionReceipt: AttentionReceiptRef | undefined
  const captures: LoopCaptureRef[] = []

  for (const item of message.refs) {
    const obj = asRecord(item)
    if (!obj) continue

    const kind = asString(obj.kind)
    if (kind === 'attention_card') {
      attentionCard ??= Option.getOrUndefined(decodeAttentionCard(obj))
      continue
    }
    if (kind === 'attention_ps') {
      attentionPs ??= Option.getOrUndefined(decodeAttentionPs(obj))
      continue
    }
    if (kind === 'attention_receipt') {
      attentionReceipt ??= Option.getOrUndefined(decodeAttentionReceipt(obj))
      continue
    }
    if (kind === 'loop_capture') {
      const capture = Option.getOrUndefined(decodeLoopCapture(obj))
      if (capture && !captures.some((entry) => entry.loopId === capture.loopId)) captures.push(capture)
      continue
    }
    const threadId = asString(obj.threadId)
    if (threadId && !linkedThreadId && kind === 'thread') {
      linkedThreadId = ThreadId.make(threadId)
    }

    const decisionId = asString(obj.decisionId)
    if (decisionId && !linkedDecisionId) {
      linkedDecisionId = DecisionId.make(decisionId)
    }

    if (kind === 'reply_to') {
      replyToMessageId = asString(obj.messageId)
    }
  }

  return {
    ...(replyToMessageId ? { replyToMessageId } : {}),
    linkedThreadId,
    linkedDecisionId,
    ...(attentionCard ? { attentionCard } : {}),
    ...(attentionPs ? { attentionPs } : {}),
    ...(attentionReceipt ? { attentionReceipt } : {}),
    captures,
  }
}

export interface ExternalWriteView {
  readonly title: string
  readonly target?: string
  readonly identity?: string
  readonly action?: string
  readonly draft: string
}

export function parseExternalWriteProposal(decision: Decision): ExternalWriteView {
  const obj = asRecord(decision.proposal)
  return {
    title: asString(obj?.title) ?? '外发草稿确认',
    target: asString(obj?.target ?? obj?.destination ?? obj?.repo),
    identity: asString(obj?.identity ?? obj?.as),
    action: asString(obj?.action ?? obj?.method),
    draft: asString(obj?.draft ?? obj?.content ?? obj?.body ?? obj?.message) ?? '',
  }
}

export interface AppEnableView {
  readonly title: string
  readonly appId?: string
  readonly name: string
  readonly version?: string
  readonly currentVersion?: string
  readonly description?: string
  readonly permissions: ReadonlyArray<string>
  readonly endpoints: ReadonlyArray<{
    readonly method: string
    readonly path: string
    readonly description?: string
    readonly writeExternal?: boolean
  }>
}

export function parseAppEnableProposal(decision: Decision): AppEnableView {
  const obj = asRecord(decision.proposal)
  const endpoints: Array<{
    readonly method: string
    readonly path: string
    readonly description?: string
    readonly writeExternal?: boolean
  }> = []
  if (Array.isArray(obj?.endpoints)) {
    for (const entry of obj.endpoints) {
      const rec = asRecord(entry)
      if (!rec) continue
      const method = asString(rec.method)
      const path = asString(rec.path)
      if (!method || !path) continue
      endpoints.push({
        method,
        path,
        description: asString(rec.description),
        writeExternal: asBoolean(rec.writeExternal),
      })
    }
  }
  return {
    title: asString(obj?.title) ?? '启用独立小应用',
    appId: asString(obj?.appId),
    name: asString(obj?.name ?? obj?.appId) ?? '未命名应用',
    version: asString(obj?.version),
    currentVersion: asString(obj?.currentVersion),
    description: asString(obj?.description ?? obj?.summary),
    permissions: asStringArray(obj?.permissions),
    endpoints,
  }
}

export interface ParsedEventSummary {
  readonly threadId: ThreadId | null
  readonly threadVersion: number | null
  readonly threadTitle: string | null
  readonly replyToMessageId: string | null
  readonly role: string | null
  readonly silent: boolean
  /** Unread, but never a desktop notification: a calm attention card. */
  readonly quiet: boolean
  readonly preview: string | null
  readonly kind: string | null
  readonly status: string | null
}

export function parseEventSummary(event: AgentEvent): ParsedEventSummary {
  const obj = asRecord(event.summary)
  const rawThreadId = asString(obj?.threadId)
  return {
    threadId: rawThreadId ? ThreadId.make(rawThreadId) : null,
    threadVersion: asNumber(obj?.threadVersion) ?? null,
    threadTitle: asString(obj?.threadTitle) ?? null,
    replyToMessageId: asString(obj?.replyToMessageId) ?? null,
    role: asString(obj?.role) ?? null,
    silent: asBoolean(obj?.silent) === true,
    quiet: asBoolean(obj?.quiet) === true,
    preview: asString(obj?.preview ?? obj?.summary ?? obj?.title ?? obj?.topic) ?? null,
    kind: asString(obj?.kind) ?? null,
    status: asString(obj?.status) ?? null,
  }
}

const WHITELISTED_BRIEFING_TYPES = new Set([
  'app.briefing',
  'app.alert',
  'proactive.shelved',
])

export function isWhitelistedBriefingEvent(event: AgentEvent): boolean {
  return WHITELISTED_BRIEFING_TYPES.has(event.type)
}

export interface PresentedBriefingItem {
  readonly category: BriefingCategory
  readonly headline: string
  readonly summaryText: string
  readonly fullText: string
  readonly focusId: string | null
  readonly hasDistinctHeadline: boolean
  readonly targetThreadId: ThreadId | null
  readonly appId: string | null
}

function normalizeBriefingPrefix(text: string): string {
  return text.replace(/[…]+$/u, '').replace(/\.{3,}$/u, '').replace(/\s+/g, ' ').trim()
}

export function presentBriefingItem(item: BriefingItem): PresentedBriefingItem {
  const summary = parseEventSummary(item.latest)
  const rawObj = asRecord(item.latest.summary)
  const category: BriefingCategory = item.category
    ?? (item.latest.type.startsWith('app.') ? 'mini_app' : 'proactive_shelved')
  const fallbackHeadline = category === 'mini_app' ? '小应用巡检异常' : '搁置进展'
  const headline = (item.headline ?? asString(rawObj?.headline) ?? asString(rawObj?.title) ?? fallbackHeadline).trim() || fallbackHeadline
  const summaryText = (item.summaryText ?? summary.preview ?? asString(rawObj?.detail) ?? fallbackHeadline).trim() || fallbackHeadline
  const rawFull =
    asString(rawObj?.summary)
    ?? asString(rawObj?.content)
    ?? asString(rawObj?.detail)
    ?? asString(rawObj?.preview)
    ?? asString(rawObj?.headline)
  const fullText = (rawFull && rawFull.trim().length >= summaryText.length ? rawFull.trim() : summaryText)
  const normalizedHeadline = normalizeBriefingPrefix(headline)
  const normalizedFull = normalizeBriefingPrefix(fullText)
  const hasDistinctHeadline = Boolean(
    normalizedHeadline
    && normalizedHeadline !== normalizedFull
    && !normalizedFull.startsWith(normalizedHeadline)
    && !normalizedHeadline.startsWith(normalizedFull),
  )

  return {
    category,
    headline,
    summaryText,
    fullText,
    focusId: asString(rawObj?.focusId) ?? null,
    hasDistinctHeadline,
    targetThreadId: item.threadId ?? summary.threadId ?? null,
    appId: item.appId
      ?? (category === 'mini_app' ? (asString(rawObj?.appId) ?? item.latest.entityId) : null),
  }
}

const decodeReadReceiptOption = Schema.decodeUnknownOption(MessageReadReceipt)
const decodeBrainConfigOption = Schema.decodeUnknownOption(BrainModelConfig)
const decodeEffectiveBrainModelOption = Schema.decodeUnknownOption(EffectiveBrainModel)

export function extractReplyReadReceipts(messages: ReadonlyArray<Message>): ReadonlyArray<MessageReadReceipt> {
  const receipts: MessageReadReceipt[] = []
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    let hasProposal = false
    const replies: { messageId: MessageId; threadId: ThreadId | null }[] = []
    for (const ref of message.refs) {
      const obj = asRecord(ref)
      if (!obj) continue
      if (asString(obj.decisionId)) {
        hasProposal = true
      }
      if (asString(obj.kind) === 'reply_to') {
        const targetId = asString(obj.messageId)
        const sourceThreadId = asString(obj.threadId)
        if (targetId) replies.push({
          messageId: MessageId.make(targetId),
          threadId: sourceThreadId ? ThreadId.make(sourceThreadId) : message.threadId,
        })
      }
    }
    const mode: MessageReadMode = hasProposal ? 'proposed' : 'replied'
    for (const reply of replies) {
      receipts.push({
        ...reply,
        mode,
        note: null,
        readAt: message.createdAt,
      })
    }
  }
  return receipts
}

export function parseReadReceiptEvent(event: AgentEvent): {
  readonly receipt: MessageReadReceipt
  readonly markBriefingRead: boolean
} | null {
  if (event.type !== 'message.read') return null
  const obj = asRecord(event.summary)
  const rawMode = asString(obj?.mode)
  const mode: MessageReadMode =
    rawMode === 'replied' || rawMode === 'acknowledged' || rawMode === 'proposed'
      ? rawMode
      : 'acknowledged'
  const candidate = {
    messageId: asString(obj?.messageId) ?? event.entityId,
    threadId: asString(obj?.threadId) ?? null,
    mode,
    note: typeof obj?.note === 'string' && obj.note.trim().length > 0 ? obj.note.trim() : null,
    readAt: asString(obj?.readAt) ?? event.createdAt,
  }
  const decoded = decodeReadReceiptOption(candidate)
  if (Option.isNone(decoded)) return null
  return {
    receipt: decoded.value,
    markBriefingRead: asBoolean(obj?.markBriefingRead) === true,
  }
}

export function parseBrainModelUpdatedEvent(event: AgentEvent): {
  readonly brainConfig: BrainModelConfig | null
  readonly effectiveBrainModel: EffectiveBrainModel | null
} {
  const obj = asRecord(event.summary)
  if (!obj) return { brainConfig: null, effectiveBrainModel: null }

  const nestedEffective = decodeEffectiveBrainModelOption(obj.effectiveBrainModel)
  const flatEffective = Option.isSome(nestedEffective)
    ? nestedEffective
    : decodeEffectiveBrainModelOption(obj)

  const nestedConfig = decodeBrainConfigOption(obj.brainConfig)
  const hasFlatConfigFields =
    'provider' in obj || 'modelId' in obj || 'thinkingLevel' in obj
  const flatConfig = Option.isSome(nestedConfig)
    ? nestedConfig
    : hasFlatConfigFields
      ? decodeBrainConfigOption({
        provider: obj.provider ?? null,
        modelId: obj.modelId ?? null,
        thinkingLevel: obj.thinkingLevel ?? null,
        updatedAt: obj.updatedAt ?? event.createdAt,
      })
      : Option.none()

  return {
    brainConfig: Option.getOrNull(flatConfig),
    effectiveBrainModel: Option.getOrNull(flatEffective),
  }
}

export function formatEffectiveBrainModelLabel(
  model: EffectiveBrainModel | null | undefined,
): string {
  if (!model || !model.modelId) return '未检测到可用模型'
  return model.provider ? `${model.provider} / ${model.modelId}` : model.modelId
}

export function describeBrainModelSource(source: EffectiveBrainModel['source']): string {
  switch (source) {
    case 'configured':
      return '自定义配置'
    case 'pi_global_default':
      return 'Pi 全局默认'
    case 'none':
      return '未配置'
  }
}

export function formatShortTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}
