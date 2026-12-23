import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AssistantSoul, defaultAssistantSoul, ValidationError } from '@damiao/contracts'
import { Schema } from 'effect'
import { link, mkdir, rename, writeFile } from '../../platform/fenced-files.js'

export const defaultSoul: AssistantSoul = defaultAssistantSoul

const decodeSoul = Schema.decodeUnknownSync(AssistantSoul)

const SOUL_FILE = 'SOUL.md'

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

export function formatSoulMarkdown(soul: AssistantSoul): string {
  const needsQuotes = /[:#"'\r\n]|^\s|\s$/.test(soul.name)
  const serializedName = needsQuotes
    ? `"${soul.name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : soul.name
  return `---\nname: ${serializedName}\n---\n\n${soul.personality}\n`
}

export function parseSoulText(text: string): AssistantSoul {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n(?:[ \t]*\r?\n)*([\s\S]*)$/.exec(text)
  const name = match?.[1]
    ?.split(/\r?\n/)
    .map((line) => /^name:[ \t]*(.+)$/.exec(line.trim())?.[1])
    .find((value) => value !== undefined)
  if (!match || !name) {
    throw new ValidationError({ message: `${SOUL_FILE} must start with YAML frontmatter containing "name: <name>".` })
  }
  return decodeSoul({ name: unquoteYamlScalar(name), personality: (match[2] ?? '').trim() })
}

async function writePrivateFile(filePath: string, content: string, onlyIfMissing: boolean): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' })
    if (onlyIfMissing) {
      await link(temporary, filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    } else {
      await rename(temporary, filePath)
    }
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function readSoul(directory: string): Promise<AssistantSoul> {
  const text = await readFile(join(directory, SOUL_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  return text === undefined ? defaultSoul : parseSoulText(text)
}

export async function initializeSoul(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writePrivateFile(join(directory, SOUL_FILE), formatSoulMarkdown(defaultSoul), true)
}

export async function writeSoul(directory: string, input: AssistantSoul): Promise<AssistantSoul> {
  await mkdir(directory, { recursive: true })
  const soul = decodeSoul({ name: input.name.trim(), personality: input.personality.trim() })
  await writePrivateFile(join(directory, SOUL_FILE), formatSoulMarkdown(soul), false)
  return soul
}
