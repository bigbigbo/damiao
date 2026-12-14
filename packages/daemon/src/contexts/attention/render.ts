import type { AttentionCardOption, LoopCourt, LoopLane } from '@damiao/contracts'
const MAX_LINE = 160

export interface PolishRequest {
  readonly instructions: string
  readonly prompt: string
  readonly maxOutputTokens: number
  /** Upper bound of the whole call, booked before it starts: a byte-level tokenizer never needs more tokens than bytes. */
  readonly reserve: number
}

/**
 * What a polish call came back with. `ok: false` is a call that failed after the model may already have reported
 * usage: `tokens` is that reported usage, so a failure never books less than the model said it spent.
 */
export interface PolishResult {
  readonly text: string
  readonly model?: string
  readonly tokens: number
  readonly ok?: boolean
  readonly costUsd?: number
  readonly latencyMs?: number
  readonly degraded?: boolean
  readonly reason?: string
  readonly budgetExhausted?: boolean
}

/** A tool-less, one-shot small-model call bound by the brain; it must never mount tools or touch a session. */
export type PolishLine = (request: PolishRequest, signal: AbortSignal) => Promise<PolishResult>
export type PhraseRequest = PolishRequest
export type PhraseResult = PolishResult
export type PhraseLine = PolishLine

export interface CardSubject {
  readonly title: string
  readonly court: LoopCourt
  readonly draftOptions: readonly { readonly label: string; readonly replyText?: string }[]
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const pad2 = (value: number) => String(value).padStart(2, '0')
const localDayStart = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate())
const isoWeekStart = (at: Date) => {
  const start = localDayStart(at)
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() - ((start.getDay() + 6) % 7))
}

/** Explicit local target time for a defer button so the user knows exactly when it will return. */
export function formatDeferLabel(until: Date, now: Date, lane?: LoopLane): string {
  const dayDiff = Math.round((localDayStart(until).getTime() - localDayStart(now).getTime()) / 86_400_000)
  const time = `${pad2(until.getHours())}:${pad2(until.getMinutes())}`
  if (dayDiff === 0) return `今天 ${time}`
  if (lane === 'work' && now.getDay() === 0 && dayDiff === 1 && until.getDay() === 1) return `下周一 ${time}`
  if (dayDiff === 1) return until.getHours() < 12 ? `明早 ${time}` : `明天 ${time}`
  if (dayDiff >= 2 && dayDiff <= 6) {
    const prefix = isoWeekStart(until).getTime() > isoWeekStart(now).getTime() ? '下' : ''
    return `${prefix}${WEEKDAYS[until.getDay()]} ${time}`
  }
  return `${until.getMonth() + 1}/${until.getDate()} ${time}`
}

const option = (
  id: string,
  label: string,
  action: AttentionCardOption['action'],
  replyText: string | null = null,
  until?: string | null,
): AttentionCardOption => ({ id, label, action, replyText, ...(until !== undefined ? { until } : {}) })

/** Each card has at most three choices. */
export function cardOptions(subject: CardSubject, tier: number, deferUntil?: Date, now?: Date, lane?: LoopLane): AttentionCardOption[] {
  const explicitDefer = deferUntil && now ? formatDeferLabel(deferUntil, now, lane) : null
  const explicitUntil = deferUntil && now ? deferUntil.toISOString() : undefined
  const drafts = subject.draftOptions.slice(0, 2).map((draft, index) =>
    option(`draft-${index}`, draft.label, draft.replyText ? 'reply' : 'ack', draft.replyText ?? null))
  if (tier === 0) return [...drafts, option('ack', '知道了', 'ack')].slice(0, 3)
  if (drafts.length > 0) return [...drafts, option('defer', explicitDefer ?? '稍后再说', 'defer', null, explicitUntil)]
  if (subject.court === 'them') {
    return [option('nudge', '帮我催', 'reply', `帮我催一下：${subject.title}`), option('defer', explicitDefer ?? '再等等', 'defer', null, explicitUntil), option('drop', '不用了', 'drop')]
  }
  return [option('done', '已完成', 'done'), option('defer', explicitDefer ?? '稍后再说', 'defer', null, explicitUntil), option('drop', '不再跟进', 'drop')]
}

export const rawQuote = (sender: string, source: string, text: string) =>
  `${sender || '来源'}（${source}）：${text.trim().split(/[\n。！？]/, 1)[0]?.trim() || text.trim()}`.slice(0, MAX_LINE)

/** One line under the card on what was silently crossed off since the last card. */
export function receiptLine(titles: readonly string[]): string | null {
  if (titles.length === 0) return null
  return titles.length === 1
    ? `另外，已帮你自动标为已完成：「${titles[0]}」（7 天内可撤销）。`
    : `另外，已帮你自动标为已完成：「${titles[0]}」等 ${titles.length} 件（7 天内可撤销）。`
}
