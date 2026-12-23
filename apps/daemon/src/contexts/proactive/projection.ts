import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ProactiveState } from '@damiao/contracts'
import { focusFilePath, parseLegacyFocusMarkdown, type LegacyFocusDocument } from '../brain/focus-store.js'
import { readMemoryFile, writeMemoryFile } from '../brain/memory-files.js'
import type { Connection } from '../../platform/sqlite-store.js'
import { copyFile } from '../../platform/fenced-files.js'
import { asIso, DAY_MS } from './state.js'

export const projectionHeader = '<!-- 只读投影：待办与正在办由大喵自动同步，长期目标请编辑 memory/GOALS.md。 -->'
const oldProjectionHeader = '<!-- 只读视图：由智能跟进自动同步'
const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim()
const todoLabel = (todo: ProactiveState['todos'][number]) => `[${todo.legacyRef ?? todo.id}] ${oneLine(todo.title)}`
const review = (todo: ProactiveState['todos'][number]) => todo.reviewNote ? `，核查：${oneLine(todo.reviewNote)}` : ''

export function renderFocus({ todos, focus }: ProactiveState) {
  const open = todos.filter(({ state }) => state === 'open')
  const closed = todos.filter(({ state }) => state !== 'open')
  const states = { open: '打开', done: '已完成', dismissed: '已放弃', faded: '已淡出' }
  return [
    projectionHeader, '', '# 待办与正在办', '', '## 正在办', '', focus ? oneLine(focus.label) : '（当前没有正在办的事。）',
    '', '## 待办', '',
    ...open.map((todo) => `- ${todoLabel(todo)}${todo.origin === 'inferred' ? '（推断）' : ''}${todo.needsReconfirmation ? '（旧续跑待重新确认）' : ''}${todo.dueAt ? `，截止 ${todo.dueAt}` : ''}${todo.snoozedUntil ? `，暂缓至 ${todo.snoozedUntil}` : ''}${review(todo)}`),
    '', '## 已关闭（近 30 天）', '',
    ...closed.map((todo) => `- ${todoLabel(todo)}：${states[todo.state]} ${todo.closedAt?.slice(0, 10) ?? ''}${review(todo)}`), '',
  ].join('\n')
}

export async function writeProjection(directory: string, state: ProactiveState) {
  const path = focusFilePath(directory)
  const rendered = renderFocus(state)
  if (await readMemoryFile(path) !== rendered) await writeMemoryFile(path, rendered)
}

export async function readLegacyFocus(directory: string) {
  const path = focusFilePath(directory)
  const raw = await readMemoryFile(path)
  if (!raw || raw.startsWith(projectionHeader) || raw.startsWith(oldProjectionHeader)) return null
  await copyFile(path, `${path}.before-proactive-v25`, constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  const marker = await readMemoryFile(join(directory, 'attention-state.json'))
  if (marker) {
    try { if (typeof JSON.parse(marker)?.v2Since === 'string') return null } catch { /* Read the original if no valid marker. */ }
  }
  return parseLegacyFocusMarkdown(raw)
}

export async function preserveLegacyGoals(directory: string, document: LegacyFocusDocument) {
  const path = join(directory, 'memory', 'GOALS.md')
  if (document.goals.length && await readMemoryFile(path) === undefined) {
    await writeMemoryFile(path, `# 目标\n\n${document.goals.map(({ title, summary }) => `- ${title}${summary ? `：${summary}` : ''}`).join('\n')}\n`)
  }
}

export function importLegacyTodos(db: Connection, document: LegacyFocusDocument, now: Date) {
  const iso = now.toISOString()
  const insert = db.prepare(`INSERT INTO todos
    (id, legacy_ref, title, subject, intent_key, material_key, origin, state, owner, completion, due_at, snoozed_until, fade_at,
      evidence_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'todo', 'legacy', ?, 'open', ?, 'manual', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING`)
  const mapping = db.prepare<[string], { scheduleId: string | null }>(`SELECT schedule_id AS scheduleId
    FROM legacy_focus_reminders WHERE focus_key = ? AND status = 'migrated' LIMIT 1`)
  const existingRef = db.prepare<[string], string>('SELECT title FROM todos WHERE legacy_ref = ?').pluck()
  const date = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? asIso(value) : null
  for (const [ordinal, item] of document.openItems.entries()) {
    const existingTitle = item.id ? existingRef.get(item.id) : undefined
    if (existingTitle === item.title) continue
    const ref = existingTitle === undefined ? item.id : null
    const id = `legacy-focus:${createHash('sha256').update(JSON.stringify([item.key, ordinal])).digest('hex').slice(0, 24)}`
    const scheduleId = mapping.get(ref ?? item.key)?.scheduleId ?? null
    if (scheduleId && !item.deadlineAt && (!item.doneWhen || item.doneWhen === '你确认')) continue
    const due = date(item.deadlineAt)
    const fade = item.inferred ? new Date(Math.max(now.getTime() + 3 * DAY_MS, (due ? Date.parse(due) : 0) + DAY_MS)).toISOString() : null
    insert.run(id, ref, item.title, `manual:${id}`, item.inferred ? 'inferred' : 'explicit',
      item.waitingOn === 'self' ? 'assistant' : item.waitingOn, due, date(item.snoozedUntil), fade,
      JSON.stringify({ scheduleId, sourceRef: item.origin, completionCondition: item.doneWhen, objects: item.objects,
        lastVerified: item.lastVerified, previousAuthorization: item.preAuthorized, reminder: item.remindAt,
        recheckMethod: item.recheckMethod }), iso, iso)
  }
}
