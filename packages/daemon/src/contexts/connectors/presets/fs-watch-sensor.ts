import { watch, type FSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import {
  ValidationError,
  type SensorEvent,
  type SensorFragmentInput,
} from '@damiao/contracts'
import type { SensorPlugin } from '../sensor-runtime.js'
import { asStringList } from '../connector-utils.js'

export const FS_WATCH_SENSOR_ID = 'fs-watch'
export const DEFAULT_FS_WATCH_IGNORE_PATTERNS = ['.git', 'node_modules', '.DS_Store'] as const
export const DEFAULT_FS_WATCH_DEBOUNCE_MS = 500
export const MIN_FS_WATCH_DEBOUNCE_MS = 100
export const MAX_FS_WATCH_DEBOUNCE_MS = 10_000

function normalizeExtensions(rawExtensions: readonly string[]): Set<string> {
  const normalized = new Set<string>()
  for (const item of rawExtensions) {
    const trimmed = item.trim().toLowerCase()
    if (!trimmed) continue
    normalized.add(trimmed.startsWith('.') ? trimmed : `.${trimmed}`)
  }
  return normalized
}

export function isIgnoredFsWatchPath(relPath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false
  const normalized = relPath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  const fileBase = segments[segments.length - 1] ?? ''
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim()
    if (!pattern) continue
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1).toLowerCase()
      if (fileBase.toLowerCase().endsWith(suffix)) return true
      continue
    }
    if (
      segments.includes(pattern)
      || normalized === pattern
      || normalized.startsWith(`${pattern}/`)
    ) {
      return true
    }
  }
  return false
}

function clampDebounceMs(rawValue: unknown): number {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    return DEFAULT_FS_WATCH_DEBOUNCE_MS
  }
  return Math.min(MAX_FS_WATCH_DEBOUNCE_MS, Math.max(MIN_FS_WATCH_DEBOUNCE_MS, Math.round(rawValue)))
}

function openFsWatcher(
  dir: string,
  listener: (eventType: string, filename: string | Buffer | null) => void,
): FSWatcher {
  try {
    return watch(dir, { recursive: true }, listener)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
      return watch(dir, { recursive: false }, listener)
    }
    throw error
  }
}

export function createFsWatchSensorPlugin(): SensorPlugin {
  return {
    id: FS_WATCH_SENSOR_ID,
    name: '本地目录监听',
    description: '实时监听指定本地目录的文件新增与变更（独立 Push 感知器，无需绑定连接器）',
    mode: 'push',
    connectorId: null,
    builtIn: true,
    configSchema: [
      {
        key: 'directories',
        label: '监听目录列表',
        type: 'string_list',
        required: true,
        description: '需要实时监听的本机绝对目录路径列表。',
        placeholder: '/example/notes',
      },
      {
        key: 'extensions',
        label: '文件扩展名白名单',
        type: 'string_list',
        required: false,
        description: '可选，仅关注指定扩展名（如 .md、.txt、.json）；留空则监听全部文件。',
        placeholder: '.md',
      },
      {
        key: 'ignorePatterns',
        label: '忽略路径规则',
        type: 'string_list',
        required: false,
        description: '忽略匹配的目录名、文件名或通配后缀（如 .git、node_modules、.DS_Store）。',
        defaultValue: [...DEFAULT_FS_WATCH_IGNORE_PATTERNS],
      },
      {
        key: 'debounceMs',
        label: '防抖时间（毫秒）',
        type: 'number',
        required: false,
        description: '同一文件高频变更时的合并防抖窗口（100 至 10000 毫秒）。',
        defaultValue: DEFAULT_FS_WATCH_DEBOUNCE_MS,
      },
    ],

    async start(ctx) {
      const rawDirs = asStringList(ctx.config.directories)
      if (rawDirs.length === 0) {
        throw new ValidationError({
          message: '本地目录监听至少需要配置一个有效的绝对目录路径（directories）。',
        })
      }

      const validatedDirs: string[] = []
      const seenDirs = new Set<string>()
      for (const rawDir of rawDirs) {
        if (!isAbsolute(rawDir)) {
          throw new ValidationError({
            message: `监听目录必须为绝对路径："${rawDir}"。`,
          })
        }
        const resolvedDir = resolve(rawDir)
        if (seenDirs.has(resolvedDir)) continue
        let dirStat
        try {
          dirStat = await stat(resolvedDir)
        } catch {
          throw new ValidationError({
            message: `监听目录不存在或不可访问："${resolvedDir}"。`,
          })
        }
        if (!dirStat.isDirectory()) {
          throw new ValidationError({
            message: `监听路径不是目录："${resolvedDir}"。`,
          })
        }
        seenDirs.add(resolvedDir)
        validatedDirs.push(resolvedDir)
      }

      const allowedExtensions = normalizeExtensions(asStringList(ctx.config.extensions))
      const ignorePatterns = Array.isArray(ctx.config.ignorePatterns)
        ? asStringList(ctx.config.ignorePatterns)
        : [...DEFAULT_FS_WATCH_IGNORE_PATTERNS]
      const debounceMs = clampDebounceMs(ctx.config.debounceMs)

      const watchers: FSWatcher[] = []
      const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
      const pendingEventTypes = new Map<string, string>()
      let stopped = false

      const cleanup = () => {
        if (stopped) return
        stopped = true
        ctx.signal.removeEventListener('abort', cleanup)
        for (const timer of pendingTimers.values()) {
          clearTimeout(timer)
        }
        pendingTimers.clear()
        pendingEventTypes.clear()
        for (const watcher of watchers) {
          try {
            watcher.close()
          } catch {
            // Best-effort close so teardown never throws.
          }
        }
        watchers.length = 0
      }

      ctx.signal.addEventListener('abort', cleanup, { once: true })

      const scheduleEmit = (watchedDir: string, absPath: string, relPath: string, eventType: string) => {
        if (stopped || ctx.signal.aborted) return
        const existingTimer = pendingTimers.get(absPath)
        if (existingTimer) {
          clearTimeout(existingTimer)
        }
        pendingEventTypes.set(absPath, eventType)

        const timer = setTimeout(() => {
          pendingTimers.delete(absPath)
          const latestEventType = pendingEventTypes.get(absPath) ?? eventType
          pendingEventTypes.delete(absPath)
          if (stopped || ctx.signal.aborted) return

          void (async () => {
            const fileStat = await stat(absPath).catch(() => null)
            if (stopped || ctx.signal.aborted) return
            if (fileStat?.isDirectory()) return

            const observedAt = new Date().toISOString()
            const fileName = basename(absPath)
            const actionLabel =
              fileStat === null
                ? '已删除或移出'
                : latestEventType === 'rename'
                  ? '新增或变更'
                  : '内容已更新'
            const sizeNote = fileStat !== null ? `（${fileStat.size} B）` : ''
            const observation = `本地文件 ${relPath} ${actionLabel}${sizeNote}`
            const objectId = `fs:${absPath}`
            const metadata = {
              path: absPath,
              relativePath: relPath,
              watchedDir,
              eventType: latestEventType,
              exists: fileStat !== null,
              ...(fileStat !== null
                ? { sizeBytes: fileStat.size, mtimeMs: Math.trunc(fileStat.mtimeMs) }
                : {}),
            }

            const event: SensorEvent = {
              objectId,
              observation,
              observedAt,
              source: FS_WATCH_SENSOR_ID,
              sender: FS_WATCH_SENSOR_ID,
              title: fileName,
              threadId: objectId,
              workspaceHint: watchedDir,
              metadata,
            }
            const fragment: SensorFragmentInput = {
              source: FS_WATCH_SENSOR_ID,
              threadId: objectId,
              threadTitle: fileName,
              sender: FS_WATCH_SENSOR_ID,
              timestamp: observedAt,
              content: observation,
              workspaceHint: watchedDir,
              metadata,
            }
            await ctx.emit(event, [fragment])
          })().catch(() => {})
        }, debounceMs)

        pendingTimers.set(absPath, timer)
      }

      try {
        for (const watchedDir of validatedDirs) {
          const watcher = openFsWatcher(watchedDir, (eventType, rawFilename) => {
            if (stopped || ctx.signal.aborted || !rawFilename) return
            const relInput = typeof rawFilename === 'string' ? rawFilename : rawFilename.toString('utf8')
            if (!relInput.trim()) return
            const absPath = resolve(watchedDir, relInput)
            const relPath = relative(watchedDir, absPath)
            if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) return
            if (isIgnoredFsWatchPath(relPath, ignorePatterns)) return
            if (allowedExtensions.size > 0 && !allowedExtensions.has(extname(absPath).toLowerCase())) return
            scheduleEmit(watchedDir, absPath, relPath, eventType)
          })
          watcher.on('error', (error) => {
            if (stopped || ctx.signal.aborted) return
            if (ctx.reportError) {
              void ctx.reportError(error).catch(() => {})
            } else {
              console.warn(`[Sensor:${FS_WATCH_SENSOR_ID}] Watcher error on "${watchedDir}": ${error instanceof Error ? error.message : String(error)}`)
            }
          })
          watchers.push(watcher)
        }
      } catch (error) {
        cleanup()
        throw error
      }

      return async () => {
        cleanup()
      }
    },
  }
}
