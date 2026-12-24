import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { mkdir, rename, rm, symlink, writeFile } from '../../platform/fenced-files.js'
import { join, relative, resolve, sep } from 'node:path'
import type { MiniAppRefreshStatus } from '@damiao/contracts'
import { MINI_APP_VERSION_PATTERN, type MiniAppVersionState } from './domain.js'
import { assertValidVersion } from './manifest.js'

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp.${randomUUID()}`
  try {
    await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await rename(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function atomicSymlink(target: string, linkPath: string): Promise<void> {
  const tmpLink = `${linkPath}.tmp.${randomUUID()}`
  try {
    await symlink(target, tmpLink)
    await rename(tmpLink, linkPath)
  } catch (error) {
    await rm(tmpLink, { force: true }).catch(() => {})
    throw error
  }
}

export async function readVersionState(appDir: string): Promise<MiniAppVersionState> {
  const statePath = join(appDir, 'state.json')
  try {
    const raw = JSON.parse(await readFile(statePath, 'utf8')) as Partial<MiniAppVersionState>
    return {
      enabledVersion: typeof raw.enabledVersion === 'string' ? raw.enabledVersion : null,
      previousVersion: typeof raw.previousVersion === 'string' ? raw.previousVersion : null,
      history: Array.isArray(raw.history)
        ? raw.history.filter((item): item is string => typeof item === 'string')
        : [],
      pendingVersion: typeof raw.pendingVersion === 'string' ? raw.pendingVersion : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        enabledVersion: null,
        previousVersion: null,
        history: [],
        pendingVersion: null,
        updatedAt: new Date().toISOString(),
      }
    }
    throw error
  }
}

export async function resolveCurrentVersion(appDir: string): Promise<string | null> {
  const currentLink = join(appDir, 'current')
  try {
    const stats = await lstat(currentLink)
    if (!stats.isSymbolicLink()) return null
    const rawTarget = await readlink(currentLink)
    const targetDir = resolve(appDir, rawTarget)
    const versionsRoot = resolve(appDir, 'versions')
    const rel = relative(versionsRoot, targetDir)
    if (!rel || rel.startsWith('..') || rel.includes(sep)) return null
    return assertValidVersion(rel)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function listInstalledVersions(appDir: string): Promise<string[]> {
  const versionsDir = join(appDir, 'versions')
  const entries = await readdir(versionsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries
    .filter((entry) => entry.isDirectory() && MINI_APP_VERSION_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

const DEFAULT_REFRESH_STATUS: MiniAppRefreshStatus = {
  lastRefreshedAt: null,
  lastTriggerReason: null,
  lastError: null,
  lastErrorAt: null,
  consecutiveFailures: 0,
}

export async function readRefreshStatus(appDir: string): Promise<MiniAppRefreshStatus> {
  const filePath = join(appDir, 'refresh-status.json')
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<MiniAppRefreshStatus>
    return {
      lastRefreshedAt: typeof raw.lastRefreshedAt === 'string' ? raw.lastRefreshedAt : null,
      lastTriggerReason: typeof raw.lastTriggerReason === 'string' ? raw.lastTriggerReason : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      lastErrorAt: typeof raw.lastErrorAt === 'string' ? raw.lastErrorAt : null,
      consecutiveFailures: typeof raw.consecutiveFailures === 'number' ? raw.consecutiveFailures : 0,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_REFRESH_STATUS
    return DEFAULT_REFRESH_STATUS
  }
}

export async function writeRefreshStatus(appDir: string, status: MiniAppRefreshStatus): Promise<void> {
  await mkdir(appDir, { recursive: true })
  await atomicWriteJson(join(appDir, 'refresh-status.json'), status)
}
