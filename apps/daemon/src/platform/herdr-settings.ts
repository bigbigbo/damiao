import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { mkdir, rename, writeFile } from './fenced-files.js'
import { dirname, join, resolve } from 'node:path'

import { UpdateHerdrSettingsInput, type HerdrSettingsSnapshot } from '@damiao/contracts'
import { Schema } from 'effect'

export type HerdrSettings = HerdrSettingsSnapshot

export interface HerdrSettingsReadResult extends HerdrSettings {
  readonly warning?: string
}

const DEFAULT_HERDR_SETTINGS: HerdrSettings = {
  binaryPath: null,
  socketMode: 'shared',
  autoStartServer: true,
}

const MAX_SETTINGS_BYTES = 64 * 1024
const CORRUPT_WARNING = '无法读取 herdr-settings.json 或配置格式有误，已使用默认 Herdr 运行时配置。'

const directoryGates = new Map<string, Promise<void>>()

export function herdrSettingsPath(directory: string): string {
  return join(directory, 'herdr-settings.json')
}

async function withHerdrSettingsGate<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const key = resolve(directory)
  const previous = directoryGates.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((done) => { release = done })
  const tail = previous.then(() => current)
  directoryGates.set(key, tail)
  await previous
  try {
    return await run()
  } finally {
    release()
    if (directoryGates.get(key) === tail) directoryGates.delete(key)
  }
}

export async function readHerdrSettings(directory: string): Promise<HerdrSettingsReadResult> {
  const path = herdrSettingsPath(directory)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_SETTINGS_BYTES) {
      return { ...DEFAULT_HERDR_SETTINGS, warning: CORRUPT_WARNING }
    }
    const raw = await handle.readFile('utf8')
    const patch = Schema.decodeUnknownSync(UpdateHerdrSettingsInput)(JSON.parse(raw))
    return { ...DEFAULT_HERDR_SETTINGS, ...patch }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...DEFAULT_HERDR_SETTINGS }
    }
    return { ...DEFAULT_HERDR_SETTINGS, warning: CORRUPT_WARNING }
  } finally {
    await handle?.close().catch(() => {})
  }
}

export async function writeHerdrSettings(
  directory: string,
  patch: Partial<HerdrSettings>,
): Promise<HerdrSettings> {
  return withHerdrSettingsGate(directory, async () => {
    const { warning: _warning, ...current } = await readHerdrSettings(directory)
    const next: HerdrSettings = { ...current, ...patch }
    const path = herdrSettingsPath(directory)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      await rename(temp, path)
    } finally {
      await rm(temp, { force: true }).catch(() => {})
    }
    return next
  })
}
