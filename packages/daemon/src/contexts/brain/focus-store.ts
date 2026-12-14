import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ConflictError, defaultAssistantName, FocusSnoozeTimestamp, ValidationError, type FocusGoal, type FocusWaitingOn } from '@damiao/contracts'
import { Schema } from 'effect'
import { appendArchiveBlocks, readMemoryFile, writeMemoryFile } from './memory-files.js'

export const FOCUS_RELATIVE_PATH = join('memory', 'FOCUS.md')

export interface ParsedFocusItem {
  readonly key: string
  readonly id: string | null
  readonly title: string
  readonly origin: string
  readonly waitingOn: FocusWaitingOn
  readonly doneWhen: string
  readonly objects: readonly string[]
  readonly recheckMethod: string
  readonly preAuthorized: string
  readonly goals: readonly string[]
  readonly lastVerified: string
  readonly inferred: boolean
  readonly remindAt: string | null
  readonly deadlineAt: string | null
  readonly snoozedUntil: string | null
  readonly snoozeCount: number
}

export function isFocusItemSnoozed(item: { readonly snoozedUntil?: string | null }, now: Date): boolean {
  return Boolean(item.snoozedUntil && Date.parse(item.snoozedUntil) > now.getTime())
}

const isSnoozeTimestamp = Schema.is(FocusSnoozeTimestamp)

export interface ParsedFocusDocument {
  readonly goals: readonly FocusGoal[]
  readonly openItems: readonly ParsedFocusItem[]
  readonly closedLines: readonly string[]
  readonly rawMarkdown: string
}

export const DEFAULT_FOCUS_MARKDOWN = [
  '# 目标与在跟的事',
  '',
  '## 目标',
  '',
  '（记录用户长期在意的结果、背景与当前进展。）',
  '',
  '## 在跟的事',
  '',
  '（超出当轮对话、有明确终点的事项记在这里；结束即移入下方已关闭并写一句结果。）',
  '',
  '## 已关闭',
  '',
].join('\n')

export function normalizeObjectId(raw: string): string {
  return raw.trim().replace(/\s+/g, '').toLowerCase()
}

export function normalizeFocusId(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, '').replace(/^#/, '').trim()
}

function splitListField(raw: string): string[] {
  const cleaned = raw.trim()
  if (!cleaned || /^(?:无|暂无|none|-|—)$/iu.test(cleaned)) return []
  return cleaned
    .split(/[,，、;；]+|\s+(?=[a-z]+:)/iu)
    .map((entry) => entry.replace(/^`|`$/g, '').trim())
    .filter(Boolean)
}

export function parseWaitingOn(raw: string): FocusWaitingOn {
  const text = raw.trim().toLowerCase()
  if (!text) return 'external'
  if (text.endsWith('自己') || text === defaultAssistantName.toLowerCase() || /^(?:助手|self\b|agent\b)/iu.test(text)) return 'self'
  if (/^(?:用户|我|本人|user\b)/iu.test(text) || text.includes('等用户')) return 'user'
  return 'external'
}

export function formatWaitingOn(waitingOn: FocusWaitingOn, assistantName = defaultAssistantName): string {
  switch (waitingOn) {
    case 'user':
      return '用户'
    case 'self':
      return assistantName ? `${assistantName} 自己` : '自己'
    case 'external':
      return '外部'
  }
}

function parseOptionalIsoOrText(raw: string): string | null {
  const cleaned = raw.trim()
  if (!cleaned || /^(?:无|暂无|none|-|—)$/iu.test(cleaned)) return null
  return cleaned
}

const inferredHeadingMark = /\[推断\]|（推断）|\(推断\)/u
const inferredHeadingMarks = new RegExp(inferredHeadingMark, 'gu')
const bracketFocusId = /\[#?([A-Za-z0-9_-]{1,36})\]/
const prefixedFocusId = /#?([A-Za-z]{1,6}-\d{1,6})\s*[·:：-]/
const focusHeading = new RegExp(`^(?:${bracketFocusId.source}|${prefixedFocusId.source})\\s*(.+)$`, 'u')
const editableFocusHeading = new RegExp(
  `^(\\s*#{3,4}\\s+(?:(?:${inferredHeadingMark.source})\\s*)*(?:${bracketFocusId.source}|${prefixedFocusId.source})\\s*(?:(?:${inferredHeadingMark.source})\\s*)*)(.*)$`,
  'u',
)

function parseItemHeading(headingLine: string, index: number): {
  readonly key: string
  readonly id: string | null
  readonly title: string
  readonly headingInferred: boolean
} {
  const body = headingLine.replace(/^#{3,4}\s+/, '').trim()
  const inferred = inferredHeadingMark.test(body)
  const stripped = body.replace(inferredHeadingMarks, '').trim()
  const match = focusHeading.exec(stripped)
  if (match) {
    const id = match[1] ?? match[2]!
    return { key: id, id, title: match[3]!.trim(), headingInferred: inferred }
  }

  return {
    key: `unnumbered-${index + 1}`,
    id: null,
    title: stripped || `未命名事项 ${index + 1}`,
    headingInferred: inferred,
  }
}

function sectionOf(line: string): 'goals' | 'open' | 'closed' | 'header' | null {
  const heading = /^##\s+(.+)$/.exec(line.trim())?.[1]
  if (!heading) return null
  if (/目标|goals?/iu.test(heading)) return 'goals'
  if (/已关闭|已完成|已结束|closed/iu.test(heading)) return 'closed'
  if (/在跟的事|正在跟进|跟进中|跟踪项|进行中|focus|tracking|open/iu.test(heading)) return 'open'
  return 'header'
}

const fields = [
  ['origin', '来由', /^(?:来由|来源|起因|origin)$/iu],
  ['inferred', '来源性质', /^(?:来源性质|性质|mode)$/iu],
  ['waitingOn', '在等谁', /^(?:(?:当前)?在等(?:谁)?|等待|waiting)$/iu],
  ['doneWhen', '怎么算结束', /^(?:怎么算结束|完成判据|结束条件|done)$/iu],
  ['objects', '关联对象', /^(?:关联对象|外部对象|对象标识|objects?)$/iu],
  ['recheckMethod', '复查方法', /^(?:复查方法|复查|recheck)$/iu],
  ['preAuthorized', '免问授权', /^(?:免问授权|预授权|授权|pre[-_ ]?auth)$/iu],
  ['goals', '所属目标', /^(?:所属目标|关联目标|目标|goals?)$/iu],
  ['lastVerified', '上次核实', /^(?:上次核实|最近核实|verified)$/iu],
  ['remindAt', '提醒时间', /^(?:提醒时间|定时提醒|remind)$/iu],
  ['deadlineAt', '截止时间', /^(?:截止时间|deadline)$/iu],
  ['snoozedUntil', '暂缓至', /^(?:暂缓至|snoozedUntil)$/iu],
  ['snoozeCount', '暂缓次数', /^(?:暂缓次数|snoozeCount)$/iu],
] as const

function focusField(line: string) {
  const parts = /^(\s*[-*]\s+(?:\*\*)?([^:：*]+?)(?:\*\*)?\s*[:：][ \t]*)(.*)$/u.exec(line)
  if (!parts) return null
  const field = fields.find(([, , pattern]) => pattern.test(parts[2]!.trim()))
  return field ? { key: field[0], prefix: parts[1]!, value: parts[3]!.trim() } : null
}

export function parseFocusMarkdown(raw: string): ParsedFocusDocument {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')

  let section: 'header' | 'goals' | 'open' | 'closed' = 'header'
  const goalLines: string[] = []
  const openLines: string[] = []
  const closedLines: string[] = []

  for (const line of lines) {
    const headingSection = sectionOf(line)
    if (headingSection) {
      if (section === 'open') openLines.push('##')
      section = headingSection
      continue
    }
    if (section === 'goals') goalLines.push(line)
    else if (section === 'open') openLines.push(line)
    else if (section === 'closed') closedLines.push(line)
  }

  const goals: FocusGoal[] = []
  let currentGoal: { title: string; summaryParts: string[] } | null = null
  const flushGoal = () => {
    if (!currentGoal) return
    goals.push({
      title: currentGoal.title,
      summary: currentGoal.summaryParts.join('\n').trim(),
    })
    currentGoal = null
  }

  for (const rawLine of goalLines) {
    const trimmed = rawLine.trim()
    if (!trimmed || /^（.*）$/u.test(trimmed)) continue
    const h3 = /^###\s+(.+)$/.exec(trimmed)
    if (h3) {
      flushGoal()
      currentGoal = { title: h3[1]!.trim(), summaryParts: [] }
      continue
    }
    const boldBullet = /^[-*]\s+\*\*(.+?)\*\*\s*(?:[:：—-]\s*(.*))?$/u.exec(trimmed)
    if (boldBullet) {
      flushGoal()
      currentGoal = {
        title: boldBullet[1]!.trim(),
        summaryParts: boldBullet[2]?.trim() ? [boldBullet[2].trim()] : [],
      }
      continue
    }
    const plainBullet = /^[-*]\s+([^:：]{1,40})[:：]\s*(.+)$/u.exec(trimmed)
    if (plainBullet && !currentGoal) {
      goals.push({ title: plainBullet[1]!.trim(), summary: plainBullet[2]!.trim() })
      continue
    }
    const simpleBullet = /^[-*]\s+(.+)$/.exec(trimmed)
    if (simpleBullet && !currentGoal) {
      goals.push({ title: simpleBullet[1]!.trim(), summary: '' })
      continue
    }
    if (currentGoal) {
      currentGoal.summaryParts.push(trimmed)
    } else {
      goals.push({ title: trimmed.slice(0, 48), summary: trimmed.length > 48 ? trimmed : '' })
    }
  }
  flushGoal()

  const openItems: ParsedFocusItem[] = []
  const rawItemBlocks: Array<{ heading: string; bodyLines: string[] }> = []
  let currentBlock: { heading: string; bodyLines: string[] } | null = null

  for (const line of openLines) {
    const trimmed = line.trim()
    if (trimmed === '##') {
      if (currentBlock) rawItemBlocks.push(currentBlock)
      currentBlock = null
    } else if (/^#{3,4}\s+/.test(trimmed)) {
      if (currentBlock) rawItemBlocks.push(currentBlock)
      currentBlock = { heading: trimmed, bodyLines: [] }
    } else if (currentBlock) {
      currentBlock.bodyLines.push(line)
    }
  }
  if (currentBlock) rawItemBlocks.push(currentBlock)

  rawItemBlocks.forEach((block, idx) => {
    const { key, id, title, headingInferred } = parseItemHeading(block.heading, idx)
    let origin = ''
    let waitingOn: FocusWaitingOn = 'external'
    let doneWhen = ''
    let objects: string[] = []
    let recheckMethod = ''
    let preAuthorized = ''
    let itemGoals: string[] = []
    let lastVerified = ''
    let inferred = headingInferred
    let remindAt: string | null = null
    let deadlineAt: string | null = null
    let snoozedUntil: string | null = null
    let snoozeCount = 0

    for (const rawLine of block.bodyLines) {
      const field = focusField(rawLine)
      if (!field) continue
      const val = field.value
      if (field.key === 'origin') {
        origin = val
        if (/推断|inferred/iu.test(val)) inferred = true
      } else if (field.key === 'inferred') {
        if (/推断|inferred/iu.test(val)) inferred = true
      } else if (field.key === 'waitingOn') {
        waitingOn = parseWaitingOn(val)
      } else if (field.key === 'doneWhen') {
        doneWhen = val
      } else if (field.key === 'objects') {
        objects = splitListField(val)
      } else if (field.key === 'recheckMethod') {
        recheckMethod = val
      } else if (field.key === 'preAuthorized') {
        preAuthorized = parseOptionalIsoOrText(val) ?? ''
      } else if (field.key === 'goals') {
        itemGoals = splitListField(val)
      } else if (field.key === 'lastVerified') {
        lastVerified = val
      } else if (field.key === 'remindAt') {
        remindAt = parseOptionalIsoOrText(val)
      } else if (field.key === 'deadlineAt') {
        deadlineAt = parseOptionalIsoOrText(val)
      } else if (field.key === 'snoozedUntil') {
        snoozedUntil = isSnoozeTimestamp(val) ? val : null
      } else if (field.key === 'snoozeCount') {
        const count = Number(val)
        snoozeCount = /^\d+$/u.test(val) && Number.isSafeInteger(count) ? count : 0
      }
    }

    openItems.push({
      key,
      id,
      title,
      origin,
      waitingOn,
      doneWhen,
      objects,
      recheckMethod,
      preAuthorized,
      goals: itemGoals,
      lastVerified,
      inferred,
      remindAt,
      deadlineAt,
      snoozedUntil,
      snoozeCount,
    })
  })

  const cleanedClosed = closedLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^（.*）$/u.test(line))

  return {
    goals,
    openItems,
    closedLines: cleanedClosed,
    rawMarkdown: raw,
  }
}

export function serializeFocusDocument(doc: {
  readonly goals: readonly FocusGoal[]
  readonly openItems: readonly ParsedFocusItem[]
  readonly closedLines: readonly string[]
}, assistantName?: string): string {
  const lines: string[] = ['# 目标与在跟的事', '', '## 目标', '']

  if (doc.goals.length === 0) {
    lines.push('（记录用户长期在意的结果、背景与当前进展。）')
  } else {
    for (const goal of doc.goals) {
      if (goal.summary.trim()) {
        lines.push(`- **${goal.title}**：${goal.summary.trim()}`)
      } else {
        lines.push(`- **${goal.title}**`)
      }
    }
  }

  lines.push('', '## 在跟的事', '')
  if (doc.openItems.length === 0) {
    lines.push('（当前没有未关闭的跟踪项。）')
  } else {
    doc.openItems.forEach((item, index) => {
      if (index > 0) lines.push('')
      const idPrefix = item.id ? `[${item.id}] ` : ''
      const inferredSuffix = item.inferred ? ' [推断]' : ''
      lines.push(`### ${idPrefix}${item.title}${inferredSuffix}`)
      lines.push(`- 来由：${item.origin}`)
      lines.push(`- 在等谁：${formatWaitingOn(item.waitingOn, assistantName)}`)
      lines.push(`- 怎么算结束：${item.doneWhen}`)
      lines.push(`- 关联对象：${item.objects.join(', ')}`)
      lines.push(`- 复查方法：${item.recheckMethod}`)
      lines.push(`- 免问授权：${item.preAuthorized}`)
      lines.push(`- 所属目标：${item.goals.join(', ')}`)
      lines.push(`- 上次核实：${item.lastVerified}`)
      if (item.remindAt) lines.push(`- 提醒时间：${item.remindAt}`)
      if (item.deadlineAt) lines.push(`- 截止时间：${item.deadlineAt}`)
      if (item.snoozedUntil) lines.push(`- 暂缓至：${item.snoozedUntil}`)
      if (item.snoozedUntil || item.snoozeCount) lines.push(`- 暂缓次数：${item.snoozeCount}`)
    })
  }

  lines.push('', '## 已关闭', '')
  for (const closed of doc.closedLines) {
    lines.push(closed.startsWith('-') ? closed : `- ${closed}`)
  }

  return `${lines.join('\n')}\n`
}

/** Renders only Goals and Open Tracking Items for LLM context injection; closed items stay out of context. */
export function renderActiveFocusForPrompt(doc: ParsedFocusDocument, assistantName?: string): string {
  if (doc.goals.length === 0 && doc.openItems.length === 0) {
    return '（当前 memory/FOCUS.md 尚无长期目标与未关闭的跟踪项。）'
  }
  const serialized = serializeFocusDocument({
    goals: doc.goals,
    openItems: doc.openItems,
    closedLines: [],
  }, assistantName)
  const closedHeadingIdx = serialized.indexOf('\n## 已关闭')
  return (closedHeadingIdx >= 0 ? serialized.slice(0, closedHeadingIdx) : serialized).trim()
}

export function matchFocusItemByObjectId(
  items: readonly ParsedFocusItem[],
  objectId: string,
): ParsedFocusItem | undefined {
  const target = normalizeObjectId(objectId)
  if (!target) return undefined
  return items.find((item) =>
    item.objects.some((candidate) => {
      const norm = normalizeObjectId(candidate)
      return norm.length > 0 && (norm === target || target.endsWith(`:${norm}`) || norm.endsWith(`:${target}`))
    }),
  )
}

export function focusFilePath(directory: string): string {
  return join(directory, FOCUS_RELATIVE_PATH)
}

export async function initializeFocusFile(directory: string): Promise<void> {
  const path = focusFilePath(directory)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const exists = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!exists) {
    const tmp = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, DEFAULT_FOCUS_MARKDOWN, { mode: 0o600, flag: 'wx' })
      await link(tmp, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    } finally {
      await rm(tmp, { force: true })
    }
  }
}

export function focusRevision(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export function hasFocusClosedSection(raw: string): boolean {
  return raw.split(/\r?\n/).some((line) => sectionOf(line) === 'closed')
}

export function validatedFocusMarkdown(raw: string, requireClosedSection = false): ParsedFocusDocument {
  const doc = parseFocusMarkdown(raw)
  if (!raw.split(/\r?\n/).some((line) => sectionOf(line) === 'open')
    || ((requireClosedSection || doc.openItems.length === 0) && !hasFocusClosedSection(raw))
    || raw.includes('\u0000') || raw.includes('\uFFFD')) {
    throw new ValidationError({ message: 'FOCUS.md 内容不完整，请检查「在跟的事」和「已关闭」分区。' })
  }
  return doc
}

export async function readFocusRevision(directory: string, requireClosedSection = false) {
  const file = await open(focusFilePath(directory), 'r')
  try {
    const bytes = await file.readFile()
    const fileStat = await file.stat()
    return { doc: validatedFocusMarkdown(bytes.toString('utf8'), requireClosedSection), revision: focusRevision(bytes), updatedAt: fileStat.mtime.toISOString() }
  } finally { await file.close() }
}

async function assertFocusRevision(directory: string, expectedRevision: string) {
  const bytes = await readFile(focusFilePath(directory)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!bytes || focusRevision(bytes) !== expectedRevision) {
    throw new ConflictError({ message: 'FOCUS.md 已在后台更新，草稿未保存。请查看最新版本后再试。' })
  }
  return bytes.toString('utf8')
}

export async function writeFocusMarkdownAtomically(directory: string, rawMarkdown: string, expectedRevision: string): Promise<void> {
  const path = focusFilePath(directory)
  const previous = await assertFocusRevision(directory, expectedRevision)
  validatedFocusMarkdown(rawMarkdown, hasFocusClosedSection(previous))
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, rawMarkdown, { mode: 0o600, flag: 'wx' })
    await assertFocusRevision(directory, expectedRevision)
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

type MarkdownLine = { text: string; ending: string }
const joinLines = (lines: MarkdownLine[]) => lines.map(({ text, ending }) => text + ending).join('')
const splitLines = (raw: string): MarkdownLine[] => [...raw.matchAll(/([^\n]*?)(\r?\n|$)/g)]
  .filter(([text]) => text.length > 0).map(([, text, ending]) => ({ text: text!, ending: ending! }))

export function planClosedFocusArchive(raw: string, now: Date, maxAgeDays = 30) {
  const lines = splitLines(raw)
  const kept: MarkdownLine[] = []
  const byMonth = new Map<string, string[]>()
  const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString().slice(0, 10)
  let inClosed = false
  let entry: MarkdownLine[] = []
  let fenced: string | undefined
  let nextContent = 0
  const itemHeading = /^#{3,4}\s+/u
  const listItem = /^[-*]\s+/u
  const datedListItem = /^[-*]\s+\d{4}-\d{2}-\d{2}\b/u
  const datePattern = /\b\d{4}-\d{2}-\d{2}\b/u
  const closureField = /^\s*[-*]\s+(?:关闭结论\s*[（(:：]|(?:关闭日期|关闭时间|关闭于|完成于)\s*[:：])/u

  function flush() {
    if (!entry.length) return
    const head = entry[0]!.text
    const dateText = itemHeading.test(head) ? entry.find(({ text }) => closureField.test(text))?.text : head
    const date = dateText?.match(datePattern)?.[0]
    const dateMs = Date.parse(date ?? '')
    if (date && date < cutoff && Number.isFinite(dateMs) && new Date(dateMs).toISOString().slice(0, 10) === date) {
      const month = date.slice(0, 7)
      const blocks = byMonth.get(month) ?? []
      blocks.push(joinLines(entry).replace(/(?:\r?\n)+$/, ''))
      byMonth.set(month, blocks)
    } else {
      kept.push(...entry)
    }
    entry = []
  }

  for (const [index, line] of lines.entries()) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.text)
    if (!fenced && fence) {
      fenced = fence[1]!
    } else if (fenced && fence?.[1]?.startsWith(fenced) && !fence[2]?.trim()) {
      fenced = undefined
    } else if (!fenced) {
      const section = sectionOf(line.text)
      if (section) {
        flush()
        inClosed = /^##\s+已关闭\s*$/u.test(line.text.trim())
      } else if (inClosed && (itemHeading.test(line.text)
        || (listItem.test(line.text) && (!itemHeading.test(entry[0]?.text ?? '')
          || (datedListItem.test(line.text) && !lines[index - 1]?.text.trim()))))) {
        flush()
        entry.push(line)
        continue
      }
    }
    if (inClosed && entry.length) {
      if (!fenced && !line.text.trim()) {
        if (nextContent <= index) {
          nextContent = index + 1
          while (nextContent < lines.length && !lines[nextContent]!.text.trim()) nextContent++
        }
        const trailing = lines[nextContent]?.text ?? ''
        if (!trailing.trim() || sectionOf(trailing) || itemHeading.test(trailing)
          || (!/^\s/u.test(trailing) && (!itemHeading.test(entry[0]!.text)
            || (!closureField.test(trailing) && (!listItem.test(trailing) || datedListItem.test(trailing)))))) flush()
      }
      if (entry.length) entry.push(line)
      else kept.push(line)
    } else kept.push(line)
  }
  flush()
  return { focus: joinLines(kept), byMonth }
}

export async function archiveOldClosedFocusItems(directory: string, now: Date, maxAgeDays = 30): Promise<number> {
  const raw = await readMemoryFile(focusFilePath(directory))
  if (raw === undefined) return 0
  const { focus, byMonth } = planClosedFocusArchive(raw, now, maxAgeDays)
  if (byMonth.size === 0) return 0
  validatedFocusMarkdown(focus, true)
  for (const [month, blocks] of byMonth) {
    const path = join(directory, 'memory', 'archive', `focus-${month}.md`)
    const previous = await readMemoryFile(path)
    await writeMemoryFile(path, appendArchiveBlocks(previous ?? '', blocks), async () => {
      if (await readMemoryFile(path) !== previous) throw new Error(`Focus archive changed: ${path}`)
    })
  }
  await writeFocusMarkdownAtomically(directory, focus, focusRevision(raw))
  return [...byMonth.values()].reduce((count, blocks) => count + blocks.length, 0)
}
