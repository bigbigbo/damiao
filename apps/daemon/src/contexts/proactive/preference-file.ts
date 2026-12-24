import { mkdir, writeFile } from '../../platform/fenced-files.js'
import { join } from 'node:path'
import { readMemoryFile } from '../brain/memory-files.js'

export const proactivePreferencesFile = 'PROACTIVE_PREFERENCES.md'
export const proactivePreferencesTemplate = '# Proactive preferences\n\n## Pause and volume\n\n## Topics, sources and delivery\n'

export const readProactivePreferencesFile = (directory: string) =>
  readMemoryFile(join(directory, 'memory', proactivePreferencesFile))

export async function initializeProactivePreferencesFile(directory: string) {
  const memory = join(directory, 'memory')
  await mkdir(memory, { recursive: true, mode: 0o700 })
  await writeFile(join(memory, proactivePreferencesFile), proactivePreferencesTemplate, { flag: 'wx', mode: 0o600 })
    .catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
}

export function localDateKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
}

export type ProactivePreferenceLimits = { paused: boolean; daily: number | undefined; weekly: number | undefined }

export function parseProactivePreferences(text: string, now: Date): ProactivePreferenceLimits {
  const today = localDateKey(now)
  let section = false
  let fence: string | undefined
  let comment = false
  let paused = false
  let daily: number | undefined
  let weekly: number | undefined
  for (const raw of text.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const code = !comment && /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(raw)
    if (code) {
      if (!fence) fence = code[1]
      else if (code[1]!.startsWith(fence) && !code[2]!.trim()) fence = undefined
      continue
    }
    if (fence) continue
    let line = ''
    let offset = 0
    while (offset < raw.length) {
      const marker = comment ? '-->' : '<!--'
      const index = raw.indexOf(marker, offset)
      if (!comment) line += index < 0 ? raw.slice(offset) : raw.slice(offset, index)
      if (index < 0) break
      comment = !comment
      offset = index + marker.length
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line)
    if (heading?.[1] === '#' || heading?.[1] === '##') {
      section = heading[1] === '##' && heading[2]?.replace(/\s+/gu, ' ').toLowerCase() === 'pause and volume'
      continue
    }
    if (!section) continue
    const entry = /^ {0,3}-\s+(.+?)\s*$/u.exec(line)?.[1]
      ?.replace(/\s*[(（]\s*said\s+\d{4}-\d{2}-\d{2}\s*[:：]\s*(?:".*"|“.*”|'.*'|‘.*’)\s*[)）]\s*[.。]?$/iu, '')
      .replace(/\s*[.。]$/u, '').trimEnd()
    if (entry === undefined) continue
    const pause = /^Pause\s*[:：]\s*all(?:\s+until\s+(\d{4}-\d{2}-\d{2}))?$/iu.exec(entry)
    if (pause) {
      const until = pause[1]
      const date = until ? new Date(`${until}T00:00:00Z`) : null
      if (!until || (until >= today && date && Number.isFinite(date.getTime()) && date.toISOString().startsWith(until))) paused = true
    }
    const max = /^Max\s*[:：]\s*(\d+)\s+per\s+(day|week)$/iu.exec(entry)
    if (!max || !Number.isSafeInteger(Number(max[1]))) continue
    if (max[2]!.toLowerCase() === 'day') daily = Math.min(daily ?? Infinity, Number(max[1]))
    else weekly = Math.min(weekly ?? Infinity, Number(max[1]))
  }
  return { paused, daily, weekly }
}
