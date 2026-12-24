import { EventSeq, type AgentEvent, type Bootstrap, type MessagePage, type ThreadId } from '@damiao/contracts'
import { Effect } from 'effect'
import type { ApiClient } from './api.js'
import {
  readConversationStorage,
  threadConversation,
  writeConversationStorage,
  type ConversationKey,
} from './conversationStorage.js'
import { parseEventSummary } from './payloads.js'

const storageKey = 'damiao.conversation-read.v1'
export type UnreadCounts = Readonly<Partial<Record<ConversationKey, number>>>
export type UnreadDividers = Readonly<Partial<Record<ConversationKey, number>>>

function loadCursors(): { baseline?: number; read: Partial<Record<ConversationKey, number>> } {
  const read: Partial<Record<ConversationKey, number>> = {}
  try {
    const stored = JSON.parse(readConversationStorage(storageKey) ?? 'null')
    for (const [key, seq] of Object.entries(stored?.read ?? {})) {
      if ((key === 'main' || key.startsWith('thread:')) && typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
        read[key as ConversationKey] = seq
      }
    }
    const baseline = stored?.baseline
    if (Number.isSafeInteger(baseline) && baseline >= 0) return { baseline, read }
  } catch {
    // Invalid local data falls back to the next server snapshot.
  }
  return { read: {} }
}

export function createConversationUnread() {
  const { baseline: savedBaseline, read } = loadCursors()
  let baseline = savedBaseline
  let cursor = 0
  let active: ConversationKey | null = 'main'
  let lastFocused: ConversationKey | null = 'main'
  let counts: UnreadCounts = {}
  let dividers: UnreadDividers = {}
  let recovery: AbortController | undefined
  const seenUnread = new Map<ConversationKey, Set<number>>()
  const closed = new Set<ConversationKey>()
  const listeners = new Set<() => void>()
  const dividerListeners = new Set<() => void>()

  function persist() {
    writeConversationStorage(storageKey, JSON.stringify({ baseline, read }))
  }

  function publish(key: ConversationKey, count: number) {
    if ((counts[key] ?? 0) === count) return
    const next = { ...counts }
    if (count > 0) next[key] = count
    else delete next[key]
    counts = next
    for (const listener of listeners) listener()
  }

  function publishDivider(key: ConversationKey, afterSeq: number | undefined) {
    if (dividers[key] === afterSeq) return
    const next = { ...dividers }
    if (afterSeq !== undefined) next[key] = afterSeq
    else delete next[key]
    dividers = next
    for (const listener of dividerListeners) listener()
  }

  function clearDivider(key: ConversationKey) {
    publishDivider(key, undefined)
  }

  function hasUnreadAfter(messages: MessagePage['messages'], after: number): boolean {
    return messages.some(({ seq, role, silent }) => seq > after && role !== 'user' && !silent)
  }

  function readCursor(key: ConversationKey): number {
    return read[key] ?? baseline ?? 0
  }

  function markRead(key: ConversationKey, through = cursor) {
    if (through > readCursor(key)) {
      read[key] = through
      persist()
    }
    if (through >= cursor) {
      seenUnread.delete(key)
      publish(key, 0)
      return
    }
    const seen = seenUnread.get(key)
    if (!seen) return
    for (const seq of [...seen]) {
      if (seq <= through) seen.delete(seq)
    }
    if (!seen.size) seenUnread.delete(key)
    publish(key, seen.size)
  }

  function addUnread(key: ConversationKey, seqs: readonly number[]) {
    if (closed.has(key)) return
    if (key === active) {
      markRead(key)
      return
    }
    const after = readCursor(key)
    const seen = seenUnread.get(key) ?? new Set<number>()
    for (const seq of seqs) {
      if (seq > after) seen.add(seq)
    }
    if (!seen.size) return
    seenUnread.set(key, seen)
    publish(key, seen.size)
  }

  function forget(key: ConversationKey): boolean {
    const hadCursor = read[key] !== undefined
    delete read[key]
    seenUnread.delete(key)
    publish(key, 0)
    clearDivider(key)
    return hadCursor
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => counts,
    subscribeDividers(listener: () => void) {
      dividerListeners.add(listener)
      return () => { dividerListeners.delete(listener) }
    },
    getDividersSnapshot: () => dividers,
    clearDivider,

    dispose() {
      recovery?.abort()
      recovery = undefined
    },

    select(key: ConversationKey | null) {
      if (key === active) return
      if (key !== null && lastFocused !== null && key !== lastFocused) {
        clearDivider(lastFocused)
      }
      if (key !== null) lastFocused = key
      active = key
      if (key && !closed.has(key)) {
        if ((seenUnread.get(key)?.size ?? 0) > 0) {
          publishDivider(key, readCursor(key))
        }
        markRead(key)
      }
    },

    dismiss(key: ConversationKey) {
      closed.add(key)
      if (forget(key)) persist()
    },

    reopen(key: ConversationKey, through?: number) {
      const wasClosed = closed.delete(key)
      if (wasClosed) clearDivider(key)
      if (wasClosed || through !== undefined) markRead(key, through ?? cursor)
    },

    receive(event: AgentEvent) {
      cursor = Math.max(cursor, event.seq)
      if (event.type !== 'message.created') return
      const { threadId, role, silent } = parseEventSummary(event)
      const key = threadId ? threadConversation(threadId) : 'main'
      if (role === 'user') {
        if (key === active) clearDivider(key)
        return
      }
      if (role && !silent) addUnread(key, [event.seq])
    },

    async bootstrap(snapshot: Bootstrap, api: Pick<ApiClient, 'getMessages' | 'getThread'>) {
      recovery?.abort()
      recovery = new AbortController()
      const { signal } = recovery
      const through = snapshot.cursorSeq
      cursor = Math.max(cursor, through)
      const openThreads = snapshot.threads?.filter(({ status }) => status === 'open')
      const openKeys = openThreads && new Set(openThreads.map(({ id }) => threadConversation(id)))
      for (const key of openKeys ?? []) closed.delete(key)
      if (baseline === undefined) {
        baseline = through
        persist()
        return
      }
      if (openKeys) {
        const tracked = new Set([...Object.keys(read) as ConversationKey[], ...seenUnread.keys()])
        let changed = false
        for (const key of tracked) {
          if (key !== 'main' && !openKeys.has(key) && forget(key)) changed = true
        }
        if (changed) persist()
      }
      const activeOpen = active && (active === 'main' || !openKeys || openKeys.has(active))
      if (activeOpen && active === 'main') {
        const after = readCursor('main')
        if (after < through && hasUnreadAfter(snapshot.messages, after)) {
          publishDivider('main', after)
        }
        markRead('main')
      }

      const recover = async (threadId: ThreadId | null) => {
        const key = threadId ? threadConversation(threadId) : 'main'
        const after = readCursor(key)
        const isActiveThread = key === active && activeOpen && threadId !== null
        if ((key === active && !isActiveThread) || closed.has(key) || after >= through) {
          if (isActiveThread) markRead(key)
          return
        }

        // Recover only the snapshot interval. Newer messages arrive over the live stream.
        try {
          let page: MessagePage = threadId
            ? await Effect.runPromise(api.getThread(threadId, { limit: 100, before: EventSeq.make(through + 1) }, signal), { signal })
            : snapshot
          let foundUnread = false
          for (;;) {
            if (signal.aborted || closed.has(key) || readCursor(key) >= through) return
            if (isActiveThread) {
              if (hasUnreadAfter(page.messages, after)) {
                foundUnread = true
                break
              }
            } else {
              addUnread(key, page.messages.filter(({ role, silent }) => role !== 'user' && !silent).map(({ seq }) => seq))
            }
            const before = page.nextBefore
            if (before === null || before <= readCursor(key) + 1) break
            page = threadId
              ? await Effect.runPromise(api.getThread(threadId, { limit: 100, before }, signal), { signal })
              : await Effect.runPromise(api.getMessages({ limit: 100, before }, signal), { signal })
          }
          if (isActiveThread && !signal.aborted && !closed.has(key)) {
            if (foundUnread && key === active) publishDivider(key, after)
            if (key === active) markRead(key)
          }
        } catch (error) {
          if (isActiveThread && !signal.aborted && !closed.has(key) && key === active) markRead(key)
          throw error
        }
      }

      await Promise.allSettled([
        recover(null),
        ...(openThreads ?? []).map(({ id }) => recover(id)),
      ])
    },
  }
}
