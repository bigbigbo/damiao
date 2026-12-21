export interface TitleMarqueeOptions {
  readonly baseTitle: string
  readonly unreadCount: number
  readonly intervalMs?: number
  readonly reducedMotion?: boolean
  readonly setTitle?: (title: string) => void
  readonly setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>
  readonly clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void
}

const DEFAULT_INTERVAL_MS = 420

export function formatUnreadMarqueeText(baseTitle: string, unreadCount: number): string {
  const safeCount = Math.max(0, Math.floor(unreadCount))
  if (safeCount <= 0) return baseTitle
  return `【${safeCount} 条未读】${baseTitle} · `
}

export function formatStaticUnreadTitle(baseTitle: string, unreadCount: number): string {
  const safeCount = Math.max(0, Math.floor(unreadCount))
  if (safeCount <= 0) return baseTitle
  return `(${safeCount}) ${baseTitle}`
}

export function shiftMarqueeFrame(text: string, step: number): string {
  const chars = Array.from(text)
  if (chars.length <= 1) return text
  const offset = ((step % chars.length) + chars.length) % chars.length
  if (offset === 0) return text
  return chars.slice(offset).concat(chars.slice(0, offset)).join('')
}

export function startDocumentTitleMarquee(options: TitleMarqueeOptions): () => void {
  const {
    baseTitle,
    unreadCount,
    intervalMs = DEFAULT_INTERVAL_MS,
    reducedMotion = false,
    setTitle = (title) => {
      if (typeof document !== 'undefined') document.title = title
    },
    setIntervalFn = (cb, ms) => globalThis.setInterval(cb, ms),
    clearIntervalFn = (id) => globalThis.clearInterval(id),
  } = options

  const safeCount = Math.max(0, Math.floor(unreadCount))
  if (safeCount <= 0) {
    setTitle(baseTitle)
    return () => {}
  }

  if (reducedMotion) {
    setTitle(formatStaticUnreadTitle(baseTitle, safeCount))
    return () => {}
  }

  const marqueeText = formatUnreadMarqueeText(baseTitle, safeCount)
  let step = 0
  setTitle(marqueeText)

  const timerId = setIntervalFn(() => {
    step += 1
    setTitle(shiftMarqueeFrame(marqueeText, step))
  }, intervalMs)

  return () => {
    clearIntervalFn(timerId)
  }
}
