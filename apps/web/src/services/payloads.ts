import {
  BrainModelConfig,
  CapabilitySuggestionRef,
  DecisionId,
  EffectiveBrainModel,
  InlineWidgetRef,
  MessageId,
  MessageReadReceipt,
  NonBlank,
  OnboardingDecisionKind,
  OrchestrationSetupProposal,
  ProfileUpdateProposal,
  QuoteRef,
  ThreadId,
  WorldFactCandidateRef,
  type AgentEvent,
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
  readonly capabilitySuggestion?: CapabilitySuggestionRef
  readonly historicalNotes: ReadonlyArray<string>
}

export const decodeInlineWidgetRef = Schema.decodeUnknownOption(InlineWidgetRef, { onExcessProperty: 'error' })
const decodeCapabilitySuggestion = Schema.decodeUnknownOption(CapabilitySuggestionRef, { onExcessProperty: 'error' })
const decodeFactCandidateRef = Schema.decodeUnknownOption(WorldFactCandidateRef, { onExcessProperty: 'error' })

export function extractFactCandidateRefs(message: Message): readonly WorldFactCandidateRef[] {
  if (message.role !== 'assistant' || message.threadId !== null || message.silent) return []
  const refs = new Map<string, WorldFactCandidateRef>()
  for (const ref of message.refs) {
    if (asRecord(ref)?.kind !== 'world_fact_candidate') continue
    const decoded = decodeFactCandidateRef(ref)
    if (Option.isSome(decoded) && !refs.has(decoded.value.candidateId)) refs.set(decoded.value.candidateId, decoded.value)
  }
  return [...refs.values()]
}

export function extractInlineWidgetRefs(message: Message): readonly InlineWidgetRef[] {
  if (message.role !== 'assistant') return []
  return message.refs.flatMap((ref) => {
    const value = decodeInlineWidgetRef(ref)
    return Option.isSome(value) ? [value.value] : []
  })
}

const decodeProposalLink = Schema.decodeUnknownOption(Schema.Struct({
  kind: NonBlank, decisionId: DecisionId,
}), { onExcessProperty: 'error' })

export function onboardingProposalIds(messages: readonly Message[]): readonly DecisionId[] {
  const ids = new Set<DecisionId>()
  for (const message of messages) {
    if (message.role !== 'assistant' || message.threadId !== null) continue
    for (const ref of message.refs) {
      const link = decodeProposalLink(ref)
      if (Option.isSome(link) && Schema.is(OnboardingDecisionKind)(link.value.kind)) ids.add(link.value.decisionId)
    }
  }
  return [...ids]
}

export const parseProfileUpdateProposal = Schema.decodeUnknownOption(ProfileUpdateProposal)
export const parseOrchestrationSetupProposal = Schema.decodeUnknownOption(OrchestrationSetupProposal)

const proposalCardId = (decision: Decision) => asString(asRecord(decision.proposal)?.cardMessageId)

export const hasProposalCard = (decision: Decision) => Boolean(proposalCardId(decision))

export function matchesProposalCard(decision: Decision, message: Message, ref: JsonValue): boolean {
  if (message.role !== 'assistant' || decision.threadId !== message.threadId
    || asRecord(decision.proposal)?.cardMessageId !== message.id) return false
  const link = decodeProposalLink(ref)
  return Option.isSome(link) && link.value.decisionId === decision.id && link.value.kind === decision.kind
}

function linkedProposalId(message: Message, decisions: ReadonlyMap<DecisionId, Decision> | undefined): DecisionId | undefined {
  if (!decisions?.size || message.role !== 'assistant') return undefined
  for (const ref of message.refs) {
    const link = decodeProposalLink(ref)
    if (Option.isNone(link)) continue
    const decision = decisions.get(link.value.decisionId)
    if (decision && matchesProposalCard(decision, message, ref)) return decision.id
  }
  return undefined
}

export function replayMessage(message: Message) {
  for (const ref of message.refs) {
    const quote = Schema.decodeUnknownOption(QuoteRef)(ref)
    if (Option.isSome(quote)) return { content: message.content, quote: quote.value }
  }
  return { content: message.content }
}

export function extractMessageMeta(message: Message, decisions?: ReadonlyMap<DecisionId, Decision>): ExtractedMessageMeta {
  let replyToMessageId: string | undefined
  let linkedThreadId: ThreadId | undefined
  let capabilitySuggestion: CapabilitySuggestionRef | undefined
  const historicalNotes: string[] = []
  const normalize = (text: string) => text.replace(/\s+/g, ' ').trim()
  let body: string | undefined
  const bodyText = () => body ??= normalize(message.content)
  function addHistoricalNote(value: JsonValue | undefined) {
    const text = asString(value)
    if (!text) return
    const key = normalize(text)
    if (!bodyText().includes(key) && !historicalNotes.some((note) => normalize(note) === key)) historicalNotes.push(text)
  }

  for (const item of message.refs) {
    const obj = asRecord(item)
    if (!obj) continue

    const kind = asString(obj.kind)
    if (kind === 'capability_suggestion' && !capabilitySuggestion && message.role === 'assistant' && message.threadId === null) {
      const result = decodeCapabilitySuggestion(item)
      if (Option.isSome(result) && result.value.category === result.value.targetTab) capabilitySuggestion = result.value
    }
    if (kind === 'attention_card') {
      addHistoricalNote(obj.receipt)
      addHistoricalNote(obj.prep)
      continue
    }
    if (kind === 'attention_ps') {
      // Standalone notes already have their original text in the message body.
      if (!Array.isArray(obj.options) || obj.options.length > 0 || !bodyText()) {
        addHistoricalNote(obj.line)
        addHistoricalNote(obj.prep)
      }
      continue
    }
    if (kind === 'attention_receipt') {
      addHistoricalNote(asString(obj.summary) ?? obj.title)
      continue
    }
    if (kind === 'loop_capture') {
      addHistoricalNote(asString(obj.echo) ?? obj.title)
      continue
    }
    const threadId = asString(obj.threadId)
    if (threadId && !linkedThreadId && kind === 'thread') {
      linkedThreadId = ThreadId.make(threadId)
    }

    if (kind === 'reply_to') {
      replyToMessageId = asString(obj.messageId)
    }
  }

  return {
    ...(replyToMessageId ? { replyToMessageId } : {}),
    linkedThreadId,
    linkedDecisionId: linkedProposalId(message, decisions),
    ...(capabilitySuggestion ? { capabilitySuggestion } : {}),
    historicalNotes,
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
  /** Unread, but never a desktop notification. */
  readonly quiet: boolean
  readonly notifyVia: 'web' | 'daemon' | null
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
    notifyVia: obj?.notifyVia === 'web' || obj?.notifyVia === 'daemon' ? obj.notifyVia : null,
    preview: asString(obj?.preview ?? obj?.summary ?? obj?.title ?? obj?.topic) ?? null,
    kind: asString(obj?.kind) ?? null,
    status: asString(obj?.status) ?? null,
  }
}

const WHITELISTED_BRIEFING_TYPES = new Set([
  'app.briefing',
  'app.alert',
])

export function isWhitelistedBriefingEvent(event: AgentEvent): boolean {
  return WHITELISTED_BRIEFING_TYPES.has(event.type)
}

export interface PresentedBriefingItem {
  readonly headline: string
  readonly summaryText: string
  readonly fullText: string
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
  const fallbackHeadline = '小应用巡检异常'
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
    headline,
    summaryText,
    fullText,
    hasDistinctHeadline,
    targetThreadId: item.threadId ?? summary.threadId ?? null,
    appId: item.appId ?? asString(rawObj?.appId) ?? item.latest.entityId,
  }
}

const decodeReadReceiptOption = Schema.decodeUnknownOption(MessageReadReceipt)
const decodeBrainConfigOption = Schema.decodeUnknownOption(BrainModelConfig)
const decodeEffectiveBrainModelOption = Schema.decodeUnknownOption(EffectiveBrainModel)

export function extractReplyReadReceipts(messages: ReadonlyArray<Message>, decisions: ReadonlyArray<Decision> = []): ReadonlyArray<MessageReadReceipt> {
  const receipts: MessageReadReceipt[] = []
  const decisionById = new Map(decisions.map((decision) => [decision.id, decision]))
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const replies: { messageId: MessageId; threadId: ThreadId | null }[] = []
    for (const ref of message.refs) {
      const obj = asRecord(ref)
      if (!obj) continue
      if (asString(obj.kind) === 'reply_to') {
        const targetId = asString(obj.messageId)
        const sourceThreadId = asString(obj.threadId)
        if (targetId) replies.push({
          messageId: MessageId.make(targetId),
          threadId: sourceThreadId ? ThreadId.make(sourceThreadId) : message.threadId,
        })
      }
    }
    const mode: MessageReadMode = linkedProposalId(message, decisionById) ? 'proposed' : 'replied'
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
