import { Schema } from 'effect'
import { MessageId, ThreadId, Version } from './ids.js'

const StepKind = Schema.Literals(['tool', 'steer', 'compaction', 'retry'])
const StepStatus = Schema.Literals(['running', 'done', 'error'])
const PartStatus = Schema.Literals(['streaming', 'done'])
const Millis = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const stepFields = {
  id: Schema.String,
  toolName: Schema.optionalKey(Schema.String),
  label: Schema.String,
  status: StepStatus,
  durationMs: Schema.optionalKey(Millis),
}

export const BrainActivityStep = Schema.Struct({ ...stepFields, kind: StepKind })
export type BrainActivityStep = typeof BrainActivityStep.Type

const TextBlock = Schema.Struct({
  id: Schema.String, kind: Schema.Literal('text'), text: Schema.String, status: PartStatus,
})
const ThinkingBlock = Schema.Struct({
  id: Schema.String, kind: Schema.Literal('thinking'), text: Schema.String, status: PartStatus,
  startedAt: Millis, endedAt: Schema.optionalKey(Millis), durationMs: Schema.optionalKey(Millis),
})
const ToolBlock = Schema.Struct({ ...stepFields, kind: Schema.Literal('tool'), stepKind: StepKind })
export const TurnBlock = Schema.Union([ThinkingBlock, ToolBlock, TextBlock])
export type TurnBlock = typeof TurnBlock.Type

export const TurnTraceRef = Schema.Struct({
  kind: Schema.Literal('turn_trace'),
  blocks: Schema.Array(TurnBlock),
  // This block is a slot for Message.content rather than a second copy of the final reply.
  finalTextId: Schema.optionalKey(Schema.String),
  truncated: Schema.optionalKey(Schema.Literal(true)),
})
export type TurnTraceRef = typeof TurnTraceRef.Type

export const BrainBlockUpdate = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['text', 'thinking']),
  action: Schema.Literals(['start', 'append', 'end']),
  at: Millis,
  content: Schema.optionalKey(Schema.String),
  final: Schema.optionalKey(Schema.Literal(true)),
})
export type BrainBlockUpdate = typeof BrainBlockUpdate.Type

export const BrainDelta = Schema.Struct({
  messageId: MessageId,
  threadId: Schema.NullOr(ThreadId),
  text: Schema.String,
  thinkingDelta: Schema.optionalKey(Schema.String),
  phase: Schema.optionalKey(Schema.Literals(['thinking', 'tool', 'replying', 'compacting'])),
  step: Schema.optionalKey(BrainActivityStep),
  block: Schema.optionalKey(BrainBlockUpdate),
  purpose: Schema.optionalKey(Schema.Literals(['turn', 'onboarding_icebreaker'])),
  onboardingStateVersion: Schema.optionalKey(Version),
})
export type BrainDelta = typeof BrainDelta.Type

type Update = Pick<BrainDelta, 'block' | 'step' | 'text' | 'thinkingDelta'>

function upsert(blocks: readonly TurnBlock[], index: number, block: TurnBlock): readonly TurnBlock[] {
  if (index < 0) return [...blocks, block]
  const next = [...blocks]
  next[index] = block
  return next
}

export function closeTurnPart(part: Exclude<TurnBlock, { kind: 'tool' }>, at: number): typeof part {
  if (part.status === 'done') return part
  if (part.kind === 'text') return { ...part, status: 'done' }
  const endedAt = Math.max(at, part.startedAt)
  return { ...part, status: 'done', endedAt, durationMs: endedAt - part.startedAt }
}

export function projectTurnBlocks(blocks: readonly TurnBlock[], delta: Update, at: number): readonly TurnBlock[] {
  const tail = blocks.at(-1)
  const legacyKind = delta.thinkingDelta ? 'thinking' : delta.text ? 'text' : undefined
  const step = delta.step
  const stepIndex = step
    ? blocks.findIndex((part) => part.kind === 'tool' && part.id === step.id && part.stepKind === step.kind)
    : -1
  if (tail && tail.kind !== 'tool' && tail.id.startsWith('legacy-') && tail.status === 'streaming'
    && ((delta.step && stepIndex < 0) || delta.block || (legacyKind && legacyKind !== tail.kind))) {
    blocks = upsert(blocks, blocks.length - 1, closeTurnPart(tail, at))
  }
  if (step) {
    const { kind: stepKind, ...fields } = step
    blocks = upsert(blocks, stepIndex, { ...fields, kind: 'tool', stepKind })
  }

  const update = delta.block
  const kind = update?.kind ?? legacyKind
  if (!kind) return blocks
  const fragment = kind === 'thinking' ? delta.thinkingDelta ?? '' : delta.text
  const last = blocks.at(-1)
  const legacy = !update && last?.kind === kind && last.id.startsWith('legacy-') ? last : undefined
  const id = update?.id ?? legacy?.id ?? `legacy-${blocks.length}`
  const index = update ? blocks.findIndex((part) => part.kind === kind && part.id === id) : legacy ? blocks.length - 1 : -1
  const current = blocks[index]
  if (current && (update?.action === 'start' || (current.kind !== 'tool' && current.status === 'done' && update?.action === 'append'))) {
    return blocks
  }
  const text = update?.content ?? `${current && current.kind !== 'tool' ? current.text : ''}${fragment}`
  const part = current && current.kind !== 'tool'
    ? { ...current, text }
    : kind === 'thinking'
      ? { id, kind, text, startedAt: update?.at ?? at, status: 'streaming' as const }
      : { id, kind, text, status: 'streaming' as const }
  return upsert(blocks, index, update?.action === 'end' ? closeTurnPart(part, update.at) : part)
}
