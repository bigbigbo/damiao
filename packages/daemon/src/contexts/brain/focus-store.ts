import { join } from 'node:path'
import { defaultAssistantName } from '@damiao/contracts'

export function focusFilePath(directory: string): string {
  return join(directory, 'memory', 'FOCUS.md')
}

type WaitingOn = 'user' | 'external' | 'self'
type Goal = { readonly title: string; readonly summary: string }

interface LegacyFocusItem {
  readonly key: string
  readonly id: string | null
  readonly title: string
  readonly origin: string
  readonly waitingOn: WaitingOn
  readonly doneWhen: string
  readonly objects: readonly string[]
  readonly recheckMethod: string
  readonly preAuthorized: string
  readonly lastVerified: string
  readonly inferred: boolean
  readonly remindAt: string | null
  readonly deadlineAt: string | null
  readonly snoozedUntil: string | null
}

export interface LegacyFocusDocument {
  readonly goals: readonly Goal[]
  readonly openItems: readonly LegacyFocusItem[]
}

function parseWaitingOn(raw: string): WaitingOn {
  const text = raw.trim().toLowerCase()
  if (text.endsWith('自己') || text === defaultAssistantName.toLowerCase() || /^(?:助手|self\b|agent\b)/iu.test(text)) return 'self'
  if (/^(?:用户|我|本人|user\b)/iu.test(text) || text.includes('等用户')) return 'user'
  return 'external'
}

function optionalField(raw: string): string | null {
  return !raw || /^(?:无|暂无|none|-|—)$/iu.test(raw) ? null : raw
}

function splitListField(raw: string): string[] {
  return optionalField(raw)?.split(/[,，、;；]+|\s+(?=[a-z]+:)/iu)
    .map((entry) => entry.replace(/^`|`$/g, '').trim())
    .filter(Boolean) ?? []
}

const inferredHeadingMark = /\[推断\]|（推断）|\(推断\)/u
const inferredHeadingMarks = new RegExp(inferredHeadingMark, 'gu')
const bracketFocusId = /\[#?([A-Za-z0-9_-]{1,36})\]/
const prefixedFocusId = /#?([A-Za-z]{1,6}-\d{1,6})\s*[·:：-]/
const focusHeading = new RegExp(`^(?:${bracketFocusId.source}|${prefixedFocusId.source})\\s*(.+)$`, 'u')
const snoozeTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/u
const fields = [
  ['origin', /^(?:来由|来源|起因|origin)$/iu],
  ['inferred', /^(?:来源性质|性质|mode)$/iu],
  ['waitingOn', /^(?:(?:当前)?在等(?:谁)?|等待|waiting)$/iu],
  ['doneWhen', /^(?:怎么算结束|完成判据|结束条件|done)$/iu],
  ['objects', /^(?:关联对象|外部对象|对象标识|objects?)$/iu],
  ['recheckMethod', /^(?:复查方法|复查|recheck)$/iu],
  ['preAuthorized', /^(?:免问授权|预授权|授权|pre[-_ ]?auth)$/iu],
  ['lastVerified', /^(?:上次核实|最近核实|verified)$/iu],
  ['remindAt', /^(?:提醒时间|定时提醒|remind)$/iu],
  ['deadlineAt', /^(?:截止时间|deadline)$/iu],
  ['snoozedUntil', /^(?:暂缓至|snoozedUntil)$/iu],
] as const

function parseItem(heading: string, lines: readonly string[], index: number): LegacyFocusItem {
  const body = heading.replace(/^#{3,4}\s+/, '').trim()
  const titleText = body.replace(inferredHeadingMarks, '').trim()
  const match = focusHeading.exec(titleText)
  const id = match?.[1] ?? match?.[2] ?? null
  const title = match?.[3]?.trim() ?? (titleText || `未命名事项 ${index + 1}`)
  const values: Partial<Record<typeof fields[number][0], string>> = {}
  let inferred = inferredHeadingMark.test(body)
  for (const line of lines) {
    const parts = /^\s*[-*]\s+(?:\*\*)?([^:：*]+?)(?:\*\*)?\s*[:：][ \t]*(.*)$/u.exec(line)
    if (!parts) continue
    const key = fields.find(([, pattern]) => pattern.test(parts[1]!.trim()))?.[0]
    if (!key) continue
    const value = parts[2]!.trim()
    values[key] = value
    if ((key === 'origin' || key === 'inferred') && /推断|inferred/iu.test(value)) inferred = true
  }
  const snooze = values.snoozedUntil ?? ''
  return {
    key: id ?? `unnumbered-${index + 1}`,
    id,
    title,
    origin: values.origin ?? '',
    waitingOn: parseWaitingOn(values.waitingOn ?? ''),
    doneWhen: values.doneWhen ?? '',
    objects: splitListField(values.objects ?? ''),
    recheckMethod: values.recheckMethod ?? '',
    preAuthorized: optionalField(values.preAuthorized ?? '') ?? '',
    lastVerified: values.lastVerified ?? '',
    inferred,
    remindAt: optionalField(values.remindAt ?? ''),
    deadlineAt: optionalField(values.deadlineAt ?? ''),
    snoozedUntil: snoozeTimestamp.test(snooze) && Number.isFinite(Date.parse(snooze)) ? snooze : null,
  }
}

function parseGoals(lines: readonly string[]): Goal[] {
  const goals: Goal[] = []
  let current: { title: string; summary: string[] } | undefined
  const flush = () => {
    if (current) goals.push({ title: current.title, summary: current.summary.join('\n').trim() })
  }
  for (const line of lines) {
    const text = line.trim()
    if (!text || /^（.*）$/u.test(text)) continue
    const heading = /^###\s+(.+)$/.exec(text)
    const bold = /^[-*]\s+\*\*(.+?)\*\*\s*(?:[:：—-]\s*(.*))?$/u.exec(text)
    if (heading || bold) {
      flush()
      current = { title: (heading?.[1] ?? bold![1]!).trim(), summary: bold?.[2]?.trim() ? [bold[2].trim()] : [] }
    } else if (current) {
      current.summary.push(text)
    } else {
      const plain = /^[-*]\s+([^:：]{1,40})[:：]\s*(.+)$/u.exec(text)
      const bullet = /^[-*]\s+(.+)$/.exec(text)
      goals.push(plain ? { title: plain[1]!.trim(), summary: plain[2]!.trim() }
        : bullet ? { title: bullet[1]!.trim(), summary: '' }
        : { title: text.slice(0, 48), summary: text.length > 48 ? text : '' })
    }
  }
  flush()
  return goals
}

function legacySection(heading: string): 'goals' | 'open' | null {
  if (/目标|goals?/iu.test(heading)) return 'goals'
  if (/已关闭|已完成|已结束|closed/iu.test(heading)) return null
  if (/在跟的事|正在跟进|跟进中|跟踪项|进行中|focus|tracking|open/iu.test(heading)) return 'open'
  return null
}

/** Read the retired Markdown ledger only for legacy Schedule and Todo imports. */
export function parseLegacyFocusMarkdown(raw: string): LegacyFocusDocument {
  const goalLines: string[] = []
  const openItems: LegacyFocusItem[] = []
  let section: 'goals' | 'open' | null = null
  let item: { heading: string; lines: string[] } | undefined
  const flush = () => {
    if (item) openItems.push(parseItem(item.heading, item.lines, openItems.length))
    item = undefined
  }
  for (const line of raw.replace(/^\uFEFF/, '').split(/\r?\n/u)) {
    const text = line.trim()
    const heading = /^##\s+(.+)$/.exec(text)?.[1]
    if (heading) {
      flush()
      section = legacySection(heading)
    } else if (section === 'goals') {
      goalLines.push(line)
    } else if (section === 'open') {
      if (text === '##') {
        flush()
      } else if (/^#{3,4}\s+/.test(text)) {
        flush()
        item = { heading: text, lines: [] }
      } else {
        item?.lines.push(line)
      }
    }
  }
  flush()
  return { goals: parseGoals(goalLines), openItems }
}
