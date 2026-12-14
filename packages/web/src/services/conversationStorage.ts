import type { ThreadId } from '@damiao/contracts'

export type ConversationKey = 'main' | `thread:${ThreadId}`

export function threadConversation(id: ThreadId): ConversationKey {
  return `thread:${id}`
}

export function readConversationStorage(key: string): string | null {
  try { return window.localStorage.getItem(key) } catch { return null }
}

export function writeConversationStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    // Storage can be unavailable in private browsing or at quota.
  }
}
