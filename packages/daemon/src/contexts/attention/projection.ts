import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LoopCloseBy, LoopCourt, LoopState, LoopTrust, ProbeKind } from '@damiao/contracts'
import { focusFilePath } from '../brain/focus-store.js'

export const GOALS_RELATIVE_PATH = join('memory', 'GOALS.md')
export const PROJECTION_HEADER = '<!-- 只读视图：由智能跟进自动同步，手动修改不会生效。更新待办请直接跟助手说，或在「在跟的事」页面操作；长期目标请编辑 memory/GOALS.md。 -->'
const CLOSED_KEEP_MS = 30 * 86_400_000

export interface ProjectedLoop {
  readonly ref: string | null
  readonly title: string
  readonly court: LoopCourt
  readonly closeBy: LoopCloseBy
  readonly probeKind: ProbeKind | null
  readonly trust: LoopTrust
  readonly state: LoopState
  readonly dueAt: string | null
  readonly surfaceAfter: string | null
  readonly deferCount: number
  readonly objectKeys: readonly string[]
  readonly closedAt: string | null
  readonly closeNote: string | null
  readonly stageNote?: string | null | undefined
}

const WAITING: Record<LoopCourt, string> = { you: '用户', me: '自己', them: '外部', time: '用户' }
const DONE_WHEN: Partial<Record<ProbeKind, string>> = { gh_pr: 'PR 合并', gh_ci: 'CI 通过', jira: '工单完成' }
const STATE_NOTE: Partial<Record<LoopState, string>> = { presumed_done: '疑似已完成，等你确认', someday: '以后再说' }

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
const refNumber = (ref: string | null) => Number(/^F-(\d+)$/i.exec(ref ?? '')?.[1] ?? Number.MAX_SAFE_INTEGER)
const byRef = (a: ProjectedLoop, b: ProjectedLoop) => refNumber(a.ref) - refNumber(b.ref) || a.title.localeCompare(b.title)
const heading = (loop: ProjectedLoop) => `### ${loop.ref ? `[${loop.ref}] ` : ''}${oneLine(loop.title)}`

/** The `## 目标` body from GOALS.md, with headings demoted so they cannot open a new FOCUS section. */
export function goalsBody(goalsMarkdown: string | null): string[] {
  const lines = (goalsMarkdown ?? '').replace(/\r\n/g, '\n').split('\n')
  if (/^#\s/.test(lines[0] ?? '')) lines.shift()
  const body = lines.map((line) => line.replace(/^#{1,2}(\s)/, '###$1'))
  while (body.length && !body[0]!.trim()) body.shift()
  while (body.length && !body.at(-1)!.trim()) body.pop()
  return body.length ? body : ['（长期目标记在 memory/GOALS.md。）']
}

/**
 * FOCUS.md is a read-only view, with active loops and the past 30 days of closes.
 */
export function renderProjection(loops: readonly ProjectedLoop[], goalsMarkdown: string | null, now: Date): string {
  const live = loops.filter((loop) => loop.state === 'open' || loop.state === 'presumed_done' || loop.state === 'someday').sort(byRef)
  const closed = loops.filter((loop) => (loop.state === 'soft_closed' || loop.state === 'closed' || loop.state === 'dropped')
    && loop.closedAt !== null && now.getTime() - Date.parse(loop.closedAt) <= CLOSED_KEEP_MS).sort(byRef)
  const lines = [PROJECTION_HEADER, '', '# 目标与在跟的事', '', '## 目标', '', ...goalsBody(goalsMarkdown), '', '## 在跟的事', '']
  if (live.length === 0) lines.push('（当前没有未关闭的跟踪项。）')
  live.forEach((loop, index) => {
    if (index > 0) lines.push('')
    lines.push(heading(loop), `- 来由：${loop.trust === 'inferred' ? '推断' : '待办记录'}`, `- 在等谁：${WAITING[loop.court]}`,
      `- 怎么算结束：${(loop.closeBy === 'evidence' && loop.probeKind && DONE_WHEN[loop.probeKind]) || '你确认'}`,
      `- 关联对象：${loop.objectKeys.join(', ')}`)
    if (loop.dueAt) lines.push(`- ${loop.court === 'time' ? '提醒时间' : '截止时间'}：${loop.dueAt}`)
    if (loop.surfaceAfter && Date.parse(loop.surfaceAfter) > now.getTime()) lines.push(`- 暂缓至：${loop.surfaceAfter}`)
    if (loop.deferCount > 0) lines.push(`- 暂缓次数：${loop.deferCount}`)
    if (STATE_NOTE[loop.state]) lines.push(`- 状态：${STATE_NOTE[loop.state]}`)
    if (loop.stageNote) lines.push(`- 续跑进度：${oneLine(loop.stageNote)}`)
  })
  lines.push('', '## 已关闭', '')
  for (const loop of closed) {
    const note = oneLine(loop.closeNote ?? '') || (loop.state === 'dropped' ? '不再跟进' : '已完成')
    lines.push(heading(loop), `- 关闭结论（${loop.closedAt!.slice(0, 10)}）：${note}`, '')
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

export const stripProjectionHeader = (text: string) =>
  text.startsWith(PROJECTION_HEADER) ? text.slice(PROJECTION_HEADER.length).replace(/^\n+/, '') : text

/** The raw `## 目标` section of a legacy FOCUS.md, placeholders dropped. */
export function legacyGoalLines(focus: string): string[] {
  const lines: string[] = []
  let inGoals = false
  for (const line of focus.replace(/\r\n/g, '\n').split('\n')) {
    const section = /^##\s+(.+)$/.exec(line.trim())?.[1]
    if (section) {
      inGoals = /目标|goals?/iu.test(section)
      continue
    }
    if (inGoals && !/^（.*）$/u.test(line.trim())) lines.push(line)
  }
  while (lines.length && !lines[0]!.trim()) lines.shift()
  while (lines.length && !lines.at(-1)!.trim()) lines.pop()
  return lines
}

export async function readText(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

export async function writeAtomically(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, text, { mode: 0o600 })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

/** Goals leave FOCUS.md for GOALS.md once; a GOALS.md the user already keeps is never overwritten. */
export async function migrateGoals(directory: string, focus: string | null): Promise<void> {
  const path = join(directory, GOALS_RELATIVE_PATH)
  if (await readText(path) !== null) return
  const goals = focus ? legacyGoalLines(stripProjectionHeader(focus)) : []
  await writeAtomically(path, `# 目标\n\n${goals.length ? goals.join('\n') : '（记录用户长期在意的结果、背景与当前进展。）'}\n`)
}

export const readGoals = (directory: string) => readText(join(directory, GOALS_RELATIVE_PATH))
export const readFocus = (directory: string) => readText(focusFilePath(directory))
export const writeFocus = (directory: string, text: string) => writeAtomically(focusFilePath(directory), text)

/** The first projection time and the durable cursor for user replies. */
export interface ProjectionState {
  readonly v2Since: string | null
  readonly messageSeqCursor?: number | null
}

const statePath = (directory: string) => join(directory, 'attention-state.json')

export async function readProjectionState(directory: string): Promise<ProjectionState> {
  try {
    const raw = JSON.parse(await readFile(statePath(directory), 'utf8')) as Partial<ProjectionState>
    const cursor = typeof raw.messageSeqCursor === 'number' && Number.isInteger(raw.messageSeqCursor) && raw.messageSeqCursor >= 0
      ? raw.messageSeqCursor
      : null
    return {
      v2Since: typeof raw.v2Since === 'string' ? raw.v2Since : null,
      messageSeqCursor: cursor,
    }
  } catch {
    return { v2Since: null, messageSeqCursor: null }
  }
}

export const writeProjectionState = (directory: string, state: ProjectionState) =>
  writeAtomically(statePath(directory), `${JSON.stringify(state, null, 2)}\n`)
