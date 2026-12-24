import type { Message } from '@damiao/contracts'
import type { ReactNode } from 'react'
import { extractMessageMeta } from '../services/payloads.js'
import { BrainStreamingCard, type BrainStreamingCardProps } from './BrainStreamingCard.js'
import { MessageItem, type MessageItemProps } from './MessageItem.js'
import { useTraceDisclosure } from './TurnTrace.js'

export function turnDraftKey(sourceId: string) {
  return `turn:${sourceId}`
}

export function turnMessageKey(message: Message, replyTo = extractMessageMeta(message).replyToMessageId) {
  return replyTo && message.role === 'assistant' && message.refs.some((ref) =>
    ref && typeof ref === 'object' && 'kind' in ref && ref.kind === 'turn_trace')
    ? turnDraftKey(replyTo) : message.id
}

export function ConversationTurn(props: { messageItem: MessageItemProps; afterMessage?: ReactNode } | { streamingCard: BrainStreamingCardProps }) {
  const disclosure = useTraceDisclosure('streamingCard' in props)
  return 'messageItem' in props
    ? <><MessageItem {...props.messageItem} disclosure={disclosure} />{props.afterMessage}</>
    : <BrainStreamingCard {...props.streamingCard} disclosure={disclosure} />
}
