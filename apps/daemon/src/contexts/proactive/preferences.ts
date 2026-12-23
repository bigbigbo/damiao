import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ProactivePreferences, type UpdateProactivePreferences } from '@damiao/contracts'
import { Schema } from 'effect'
import type { Connection } from '../../platform/sqlite-store.js'

export const defaultProactiveUsdCap = 10
export const defaultPreferences: ProactivePreferences = {
  enabled: true, muted: false, engine: 'auto', dailyUsdCap: defaultProactiveUsdCap, windowHours: 48, dailyMessages: 3,
  excludedSources: [], rules: [],
}
const decode = Schema.decodeUnknownSync(ProactivePreferences)
type StoredPreferences = ProactivePreferences & { mutedUntil?: string }
const strings = (items: readonly string[], max: number) => [...new Set(items.map((item) => item.trim().slice(0, max)).filter(Boolean))]

export async function readLegacyConfig(directory: string, file: string): Promise<Record<string, unknown>> {
  const contents = await readFile(join(directory, file), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  try {
    const raw: unknown = JSON.parse(contents ?? '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  } catch { return {} }
}

function stored(db: Connection): StoredPreferences | undefined {
  const json = db.prepare<[], string>('SELECT config_json FROM proactive_preferences WHERE id = 1').pluck().get()
  if (!json) return undefined
  const raw = JSON.parse(json)
  if (Object.keys(raw).length === 0) return undefined
  return { ...decode(raw), ...(typeof raw.mutedUntil === 'string' ? { mutedUntil: raw.mutedUntil } : {}) }
}

function save(db: Connection, value: StoredPreferences) {
  db.prepare(`INSERT INTO proactive_preferences (id, config_json) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json`).run(JSON.stringify(value))
}

export function initializePreferences(db: Connection, legacy: Record<string, unknown>) {
  if (stored(db)) return
  const pinned = db.prepare<[], { key: string; sentence: string; kept: string | null }>(`
    SELECT key, sentence, CASE WHEN json_valid(stats_json) THEN json_type(stats_json, '$.kept') END AS kept
    FROM habits WHERE pinned = 1 AND key NOT LIKE 'window:%'
      AND key NOT LIKE 'circuit:%' AND key NOT GLOB '_suppressed:*' ORDER BY updated_at DESC, key`).all()
  const limit = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, fallback) : fallback
  save(db, {
    ...defaultPreferences,
    dailyUsdCap: legacy.judgeDailyCostCapUsd === 0.25 ? defaultPreferences.dailyUsdCap
      : limit(legacy.judgeDailyCostCapUsd, defaultPreferences.dailyUsdCap),
    dailyMessages: Math.floor(limit(legacy.dailyQuota, defaultPreferences.dailyMessages)),
    excludedSources: pinned.filter(({ key, kept }) => /^source:(sensor|sender):/.test(key) && kept !== 'true')
      .map(({ key }) => key.slice(7)),
    rules: strings(pinned.map(({ sentence }) => sentence), 300).slice(0, 30),
    ...(typeof legacy.mutedUntil === 'string' ? { mutedUntil: legacy.mutedUntil } : {}),
  })
}

export function readPreferences(db: Connection, now: Date): ProactivePreferences {
  const { mutedUntil, ...value } = stored(db) ?? defaultPreferences as StoredPreferences
  return { ...value, muted: value.muted || (mutedUntil !== undefined && Date.parse(mutedUntil) > now.getTime()) }
}

export function updatePreferences(db: Connection, input: UpdateProactivePreferences, now: Date) {
  const { mutedUntil, ...previous } = stored(db) ?? defaultPreferences as StoredPreferences
  const next = {
    ...previous, ...input,
    excludedSources: strings(input.excludedSources ?? previous.excludedSources, 4096),
    rules: strings(input.rules ?? previous.rules, 300),
    ...(input.muted === undefined && mutedUntil !== undefined ? { mutedUntil } : {}),
  }
  if (JSON.stringify({ ...previous, ...(mutedUntil !== undefined ? { mutedUntil } : {}) }) !== JSON.stringify(next)) save(db, next)
  return readPreferences(db, now)
}
