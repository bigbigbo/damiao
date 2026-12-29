import { useSyncExternalStore } from 'react'

export const CHAT_FONT_SIZE_STORAGE_KEY = 'damiao.chatFontSize.v1'
export const CHAT_FONT_SIZE_CSS_VAR = '--damiao-chat-font-size'

export const CHAT_FONT_SIZES = ['small', 'default', 'large', 'xlarge'] as const
export type ChatFontSize = (typeof CHAT_FONT_SIZES)[number]

export const CHAT_FONT_SIZE_PIXELS: Readonly<Record<ChatFontSize, number>> = {
  small: 13,
  default: 14,
  large: 16,
  xlarge: 18,
}

export const CHAT_FONT_SIZE_LABELS: Readonly<Record<ChatFontSize, string>> = {
  small: '小',
  default: '标准',
  large: '大',
  xlarge: '特大',
}

export interface ChatFontSizeSnapshot {
  readonly size: ChatFontSize
  readonly px: number
}

const SNAPSHOTS: Readonly<Record<ChatFontSize, ChatFontSizeSnapshot>> = {
  small: { size: 'small', px: CHAT_FONT_SIZE_PIXELS.small },
  default: { size: 'default', px: CHAT_FONT_SIZE_PIXELS.default },
  large: { size: 'large', px: CHAT_FONT_SIZE_PIXELS.large },
  xlarge: { size: 'xlarge', px: CHAT_FONT_SIZE_PIXELS.xlarge },
}

const SERVER_SNAPSHOT = SNAPSHOTS.default

let browser: Window | undefined
let snapshot: ChatFontSizeSnapshot = SERVER_SNAPSHOT
const listeners = new Set<() => void>()

export function parseChatFontSize(raw: string | null): ChatFontSize {
  return raw === 'small' || raw === 'default' || raw === 'large' || raw === 'xlarge'
    ? raw
    : 'default'
}

function readStoredSize(win: Window): ChatFontSize {
  try {
    return parseChatFontSize(win.localStorage.getItem(CHAT_FONT_SIZE_STORAGE_KEY))
  } catch {
    return 'default'
  }
}

function applyChatFontSize(size: ChatFontSize, doc: Document): void {
  const root = doc.documentElement
  root.dataset.chatFontSize = size
  root.style.setProperty(CHAT_FONT_SIZE_CSS_VAR, `${CHAT_FONT_SIZE_PIXELS[size]}px`)
}

function updateChatFontSize(size: ChatFontSize): void {
  if (browser) applyChatFontSize(size, browser.document)
  const next = SNAPSHOTS[size]
  if (snapshot !== next) {
    snapshot = next
    for (const listener of listeners) listener()
  }
}

function handleStorageChange(event: StorageEvent): void {
  if (!browser || (event.key !== null && event.key !== CHAT_FONT_SIZE_STORAGE_KEY)) return
  try {
    if (event.storageArea === browser.localStorage) updateChatFontSize(readStoredSize(browser))
  } catch {}
}

export function initChatFontSize(win = typeof window === 'undefined' ? undefined : window): void {
  if (!win || win === browser) return
  browser?.removeEventListener('storage', handleStorageChange)
  browser = win
  browser.addEventListener('storage', handleStorageChange)
  updateChatFontSize(readStoredSize(win))
}

export function getChatFontSizeSnapshot(): ChatFontSizeSnapshot {
  return snapshot
}

function getChatFontSizeServerSnapshot(): ChatFontSizeSnapshot {
  return SERVER_SNAPSHOT
}

function subscribeChatFontSize(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// Mirror theme.ts: if localStorage writes fail (e.g. quota/private mode), keep the selection in memory for this tab.
export function setChatFontSize(size: ChatFontSize): void {
  const normalized = parseChatFontSize(size)
  try {
    browser?.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, normalized)
  } catch {}
  updateChatFontSize(normalized)
}

export function useChatFontSize() {
  const current = useSyncExternalStore(
    subscribeChatFontSize,
    getChatFontSizeSnapshot,
    getChatFontSizeServerSnapshot,
  )
  return { ...current, setSize: setChatFontSize }
}
