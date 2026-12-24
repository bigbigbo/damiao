import { randomUUID } from 'node:crypto'
import { lstat, readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { mkdir, rename, writeFile } from '../../platform/fenced-files.js'

export const standingMarkdownLimits = {
  'AGENTS.md': 4096,
  'USER.md': 6144,
  'MEMORY.md': 6144,
  'FOCUS.md': 8192,
  'ORCHESTRATION.md': 6144,
  'PROACTIVE_PREFERENCES.md': 6144,
  'people/INDEX.md': 6144,
} as const

export async function readMemoryFile(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Not a regular memory file: ${path}`)
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function writeMemoryFile(path: string, text: string, check?: () => Promise<void>): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, text, { mode: 0o600, flag: 'wx' })
    await check?.()
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
}

export function appendArchiveBlocks(previous: string, blocks: readonly string[]): string {
  return blocks.reduce((text, block) => {
    const archived = `\n\n${text.replace(/\r\n/gu, '\n').trimEnd()}\n\n`
    if (archived.includes(`\n\n${block.replace(/\r\n/gu, '\n').trimEnd()}\n\n`)) return text
    return `${text}${text ? (text.endsWith('\n') ? '\n' : '\n\n') : ''}${block}\n`
  }, previous)
}
