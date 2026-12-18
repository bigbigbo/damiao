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
  let counts: UnreadCounts = {}
  let recovery: AbortController | undefined
  const seenUnread = new Map<ConversationKey, Set<number>>()
  const closed = new Set<ConversationKey>()
  const listeners = new Set<() => void>()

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
    return hadCursor
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => counts,

    dispose() {
      recovery?.abort()
      recovery = undefined
    },

    select(key: ConversationKey | null) {
      if (key === active) return
      active = key
      if (key && !closed.has(key)) markRead(key)
    },

    dismiss(key: ConversationKey) {
      closed.add(key)
      if (forget(key)) persist()
    },

    reopen(key: ConversationKey, through?: number) {
      const wasClosed = closed.delete(key)
      if (wasClosed || through !== undefined) markRead(key, through ?? cursor)
    },

    receive(event: AgentEvent) {
      cursor = Math.max(cursor, event.seq)
      if (event.type !== 'message.created') return
      const { threadId, role, silent } = parseEventSummary(event)
      if (role && role !== 'user' && !silent) addUnread(threadId ? threadConversation(threadId) : 'main', [event.seq])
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
      if (active && (active === 'main' || !openKeys || openKeys.has(active))) markRead(active)

      const recover = async (threadId: ThreadId | null) => {
        const key = threadId ? threadConversation(threadId) : 'main'
        const after = readCursor(key)
        if (key === active || closed.has(key) || after >= through) return

        // Recover only the snapshot interval. Newer messages arrive over the live stream.
        let page: MessagePage = threadId
          ? await Effect.runPromise(api.getThread(threadId, { limit: 100, before: EventSeq.make(through + 1) }, signal), { signal })
          : snapshot
        for (;;) {
          if (signal.aborted || closed.has(key) || readCursor(key) >= through) return
          addUnread(key, page.messages.filter(({ role, silent }) => role !== 'user' && !silent).map(({ seq }) => seq))
          const before = page.nextBefore
          if (before === null || before <= readCursor(key) + 1) return
          page = threadId
            ? await Effect.runPromise(api.getThread(threadId, { limit: 100, before }, signal), { signal })
            : await Effect.runPromise(api.getMessages({ limit: 100, before }, signal), { signal })
        }
      }

      await Promise.allSettled([
        recover(null),
        ...(openThreads ?? []).map(({ id }) => recover(id)),
      ])
    },
  }
}
