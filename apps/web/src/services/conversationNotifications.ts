import type { AgentEvent, Bootstrap, ThreadId } from '@damiao/contracts'
import { parseEventSummary } from './payloads.js'
import {
  readConversationStorage,
  threadConversation,
  writeConversationStorage,
  type ConversationKey,
} from './conversationStorage.js'

export const NOTIFICATION_PREFS_STORAGE = 'damiao.notification-prefs.v1'
const toastLifetime = 6_000
const toastLimit = 3
const seenLimit = 1_000

export interface NotificationPreferences {
  readonly inAppEnabled: boolean
  readonly desktopEnabled: boolean
}

export interface ConversationToast {
  readonly key: ConversationKey
  readonly threadId: ThreadId | null
  readonly source: string
  readonly body: string
  readonly count: number
}

interface ToastTimer {
  remaining: number
  startedAt: number
  handle?: ReturnType<typeof setTimeout>
}

function loadPreferences(): NotificationPreferences {
  try {
    const stored = JSON.parse(readConversationStorage(NOTIFICATION_PREFS_STORAGE) ?? 'null')
    return {
      inAppEnabled: stored?.inAppEnabled !== false,
      desktopEnabled: stored?.desktopEnabled !== false,
    }
  } catch {
    return { inAppEnabled: true, desktopEnabled: true }
  }
}

export function siteNotificationApi(): typeof Notification | undefined {
  if (typeof window !== 'undefined' && typeof window.Notification === 'function') return window.Notification
}

export function isConversationForeground(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus()
}

function plainText(value: string): string {
  return value
    .replace(/^\s*(?:`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/!?\[([^\]]+)\]\([^\n]*$/g, '$1')
    .replace(/^\s*(?:>\s*|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)+/gm, '')
    .replace(/<\/?[a-zA-Z][^>]*>|\*\*|__|~~|`+/g, '')
    .replace(/(?<![\w])([*_])([^*_\n]+)\1(?![\w])/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
}

export function createConversationNotifications(openConversation: (threadId: ThreadId | null) => void) {
  let preferences = loadPreferences()
  let toasts: readonly ConversationToast[] = []
  let selected: ConversationKey | null = null
  let cursor = 0
  const seen = new Set<string>()
  const closed = new Set<ConversationKey>()
  const listeners = new Set<() => void>()
  const timers = new Map<ConversationKey, ToastTimer>()
  const desktop = new Map<ConversationKey, Notification>()

  function publish() {
    for (const listener of listeners) listener()
  }

  function dismissToast(key: ConversationKey) {
    clearTimeout(timers.get(key)?.handle)
    timers.delete(key)
    if (!toasts.some((toast) => toast.key === key)) return
    toasts = toasts.filter((toast) => toast.key !== key)
    publish()
  }

  function clearToasts(notify = true) {
    for (const timer of timers.values()) clearTimeout(timer.handle)
    timers.clear()
    if (toasts.length === 0) return
    toasts = []
    if (notify) publish()
  }

  function closeDesktop(key: ConversationKey) {
    const notification = desktop.get(key)
    if (!notification) return
    desktop.delete(key)
    notification.onclick = notification.onclose = notification.onerror = null
    notification.close()
  }

  function dismiss(key: ConversationKey) {
    dismissToast(key)
    closeDesktop(key)
  }

  function navigate(key: ConversationKey, threadId: ThreadId | null) {
    dismiss(key)
    openConversation(threadId)
  }

  function startTimer(key: ConversationKey, timer: ToastTimer) {
    timer.startedAt = performance.now()
    timer.handle = setTimeout(() => dismissToast(key), timer.remaining)
  }

  function showToast(toast: Omit<ConversationToast, 'count'>) {
    closeDesktop(toast.key)
    const previous = toasts.find(({ key }) => key === toast.key)
    const oldTimer = timers.get(toast.key)
    clearTimeout(oldTimer?.handle)
    const timer: ToastTimer = { remaining: toastLifetime, startedAt: 0 }
    timers.set(toast.key, timer)
    if (!oldTimer || oldTimer.handle !== undefined) startTimer(toast.key, timer)

    const rest = toasts.filter(({ key }) => key !== toast.key)
    const evicted = rest.at(toastLimit - 1)
    if (evicted) {
      clearTimeout(timers.get(evicted.key)?.handle)
      timers.delete(evicted.key)
    }
    toasts = [{ ...toast, count: (previous?.count ?? 0) + 1 }, ...rest.slice(0, toastLimit - 1)]
    publish()
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getToasts: () => toasts,
    getPreferences: () => preferences,

    setPreference(key: keyof NotificationPreferences, enabled: boolean) {
      if (preferences[key] === enabled) return
      preferences = { ...preferences, [key]: enabled }
      writeConversationStorage(NOTIFICATION_PREFS_STORAGE, JSON.stringify(preferences))
      if (!enabled) {
        if (key === 'inAppEnabled') clearToasts(false)
        else for (const activeKey of [...desktop.keys()]) closeDesktop(activeKey)
      }
      publish()
    },

    select(key: ConversationKey | null) {
      selected = key
      if (key && isConversationForeground()) dismiss(key)
    },

    discard(key: ConversationKey) {
      closed.add(key)
      dismiss(key)
    },

    reopen(key: ConversationKey) {
      closed.delete(key)
    },

    dismissToast,
    openToast(toast: ConversationToast) {
      navigate(toast.key, toast.threadId)
    },

    setPaused(key: ConversationKey, paused: boolean) {
      const timer = timers.get(key)
      if (!timer) return
      if (paused && timer.handle !== undefined) {
        clearTimeout(timer.handle)
        timer.handle = undefined
        timer.remaining = Math.max(0, timer.remaining - (performance.now() - timer.startedAt))
      } else if (!paused && timer.handle === undefined) {
        startTimer(key, timer)
      }
    },

    bootstrap(snapshot: Pick<Bootstrap, 'cursorSeq' | 'threads'>) {
      cursor = Math.max(cursor, snapshot.cursorSeq)
      if (!snapshot.threads) return
      const open = new Set(snapshot.threads.filter(({ status }) => status === 'open').map(({ id }) => threadConversation(id)))
      for (const key of open) closed.delete(key)
      for (const key of new Set([...timers.keys(), ...desktop.keys()])) {
        if (key !== 'main' && !open.has(key)) dismiss(key)
      }
    },

    receive(event: AgentEvent, assistantName: string, getThreadTitle: (id: ThreadId) => string | null | undefined) {
      if (event.type !== 'message.created' || event.seq <= cursor) return
      cursor = event.seq
      const { threadId, role, silent, quiet, preview, threadTitle, notifyVia } = parseEventSummary(event)
      if (!role || role === 'user' || silent || quiet || notifyVia === 'daemon' || seen.has(event.entityId)) return
      if (seen.size >= seenLimit) {
        const oldest = seen.values().next().value
        if (oldest !== undefined) seen.delete(oldest)
      }
      seen.add(event.entityId)

      const key = threadId ? threadConversation(threadId) : 'main'
      if (closed.has(key)) return
      const foreground = isConversationForeground()
      if (foreground && (key === selected && notifyVia !== 'web' || !preferences.inAppEnabled)) return
      const NotificationApi = foreground || !preferences.desktopEnabled ? undefined : siteNotificationApi()
      if (!foreground && NotificationApi?.permission !== 'granted') return

      const title = threadId ? plainText(getThreadTitle(threadId) || threadTitle || '') : '主对话'
      const body = plainText(preview ?? '') || '有一条新消息'
      if (foreground) {
        const source = threadId ? (title ? `旁聊 · ${title}` : '旁聊') : title
        showToast({ key, threadId, source, body })
        return
      }

      if (!NotificationApi) return
      try {
        const previous = desktop.get(key)
        const notification = new NotificationApi(`${assistantName} · ${title || '旁聊'}`, {
          body, tag: `damiao-conversation:${key}`,
        })
        // The browser replaces the previous notification with the same tag.
        if (previous) previous.onclick = previous.onclose = previous.onerror = null
        desktop.set(key, notification)
        dismissToast(key)
        notification.onclose = notification.onerror = () => {
          if (desktop.get(key) === notification) desktop.delete(key)
          notification.onclick = notification.onclose = notification.onerror = null
        }
        notification.onclick = () => {
          window.focus()
          navigate(key, threadId)
        }
      } catch {
        // Some browsers expose Notification but cannot construct one on the page.
      }
    },

    dispose() {
      clearToasts()
      for (const key of [...desktop.keys()]) closeDesktop(key)
      seen.clear()
      closed.clear()
      cursor = 0
    },
  }
}

export type ConversationNotifications = ReturnType<typeof createConversationNotifications>
