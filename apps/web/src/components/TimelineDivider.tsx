import type { Message } from '@damiao/contracts'
import { formatShortTime } from '../services/payloads.js'

export const TIMELINE_TIME_GAP_MS = 10 * 60 * 1000

function isSameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate()
}

function isYesterdayLocal(date: Date, now: Date): boolean {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  return isSameLocalDay(date, yesterday)
}

export function shouldShowTimeDivider(
  previous: Pick<Message, 'createdAt'> | undefined,
  current: Pick<Message, 'createdAt'>,
): boolean {
  if (!previous) return false
  const prevDate = new Date(previous.createdAt)
  const currDate = new Date(current.createdAt)
  if (Number.isNaN(prevDate.getTime()) || Number.isNaN(currDate.getTime())) return false
  if (!isSameLocalDay(prevDate, currDate)) return true
  return currDate.getTime() - prevDate.getTime() >= TIMELINE_TIME_GAP_MS
}

export function formatTimelineDividerLabel(iso: string, now: Date = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const time = formatShortTime(iso)
  if (isSameLocalDay(date, now)) return time
  if (isYesterdayLocal(date, now)) return `昨天 ${time}`
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`
  if (date.getFullYear() === now.getFullYear()) return `${monthDay} ${time}`
  return `${date.getFullYear()}年${monthDay} ${time}`
}

export function findUnreadDividerMessageId(
  messages: ReadonlyArray<Pick<Message, 'id' | 'seq' | 'role' | 'silent'>>,
  afterSeq: number | undefined,
): string | undefined {
  if (afterSeq === undefined) return undefined
  return messages.find((message) => message.seq > afterSeq && message.role !== 'user' && !message.silent)?.id
}

export function TimeDivider({ iso, now }: { readonly iso: string; readonly now?: Date }) {
  const label = formatTimelineDividerLabel(iso, now)
  if (!label) return null
  return (
    <div
      data-testid="timeline-time-divider"
      className="flex items-center justify-center py-1 text-[11px] leading-none text-[var(--damiao-text-muted)] select-none"
    >
      <span className="rounded-full px-2.5 py-1 tabular-nums">{label}</span>
    </div>
  )
}

export function UnreadDivider() {
  return (
    <div
      role="separator"
      aria-label="以下是新消息"
      data-testid="unread-divider"
      className="flex items-center gap-3 py-1 select-none"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-linear-to-r from-transparent to-amber-500/40 dark:to-amber-400/35" />
      <span className="shrink-0 text-[11px] font-medium tracking-wide text-amber-700 dark:text-amber-300">
        以下是新消息
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-linear-to-l from-transparent to-amber-500/40 dark:to-amber-400/35" />
    </div>
  )
}
