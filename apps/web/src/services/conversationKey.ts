import type { ThreadId } from '@damiao/contracts'

export type ConversationKey = 'main' | `thread:${ThreadId}`

export function threadConversation(id: ThreadId): ConversationKey {
  return `thread:${id}`
}
