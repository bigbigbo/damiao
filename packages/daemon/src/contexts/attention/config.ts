import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  AttentionContinuationCap, AttentionDailyQuota, AttentionHour, AttentionPrepCap, AttentionStaleReturnMinutes, AttentionTokenCap, Timestamp,
  type AttentionConfig, type AttentionMomentSwitches, type AttentionSilentProbes,
  type LaneSwitches, type UpdateAttentionConfigInput,
} from '@damiao/contracts'
import { Schema } from 'effect'
import { DEFAULT_ARRIVAL_HOUR, DEFAULT_CONTINUATION_DAILY_CAP, DEFAULT_DAILY_TOKEN_CAP, DEFAULT_PREP_DAILY_CAP, DEFAULT_WRAP_HOUR } from './domain.js'
import { silentProbeKinds } from './probes/kinds.js'

export const DEFAULT_DAILY_QUOTA = 3
export const DEFAULT_STALE_RETURN_MINUTES = 120
export type EffectiveAttentionConfig = AttentionConfig & { readonly staleReturnMinutes: number; readonly continuationDailyCap: number | null }
export const attentionConfigPath = (directory: string) => join(directory, 'attention-config.json')

const MOMENTS = ['arrival', 'shift', 'ps', 'wrap'] as const

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const flag = (value: unknown) => typeof value === 'boolean' ? value : true
const lanes = (value: unknown): LaneSwitches => ({ work: flag(record(value).work), personal: flag(record(value).personal) })

function parseMoments(value: unknown): AttentionMomentSwitches {
  const raw = record(value)
  return { arrival: lanes(raw.arrival), shift: lanes(raw.shift), ps: lanes(raw.ps), wrap: lanes(raw.wrap) }
}

function parseSilent(value: unknown): AttentionSilentProbes {
  const raw = record(value)
  return { gh_pr: flag(raw.gh_pr), jira: flag(raw.jira), git_ref: flag(raw.git_ref), calendar: flag(raw.calendar) }
}

/** Reads known settings only, including files written before the engine selector was removed. */
export async function readAttentionConfig(directory: string): Promise<EffectiveAttentionConfig> {
  let raw: Record<string, unknown> = {}
  try { raw = record(JSON.parse(await readFile(attentionConfigPath(directory), 'utf8'))) } catch { raw = {} }
  return {
    judgeDailyCostCapUsd: typeof raw.judgeDailyCostCapUsd === 'number' && Number.isFinite(raw.judgeDailyCostCapUsd)
      && raw.judgeDailyCostCapUsd >= 0 && raw.judgeDailyCostCapUsd <= 100 ? raw.judgeDailyCostCapUsd : 1,
    interruptLevel: raw.interruptLevel === 'eager' || raw.interruptLevel === 'quiet' ? raw.interruptLevel : 'normal',
    dailyQuota: Schema.is(AttentionDailyQuota)(raw.dailyQuota) ? raw.dailyQuota : DEFAULT_DAILY_QUOTA,
    dailyTokenCap: Schema.is(AttentionTokenCap)(raw.dailyTokenCap) ? raw.dailyTokenCap : DEFAULT_DAILY_TOKEN_CAP,
    arrivalHour: Schema.is(AttentionHour)(raw.arrivalHour) ? raw.arrivalHour : DEFAULT_ARRIVAL_HOUR,
    wrapHour: Schema.is(AttentionHour)(raw.wrapHour) ? raw.wrapHour : DEFAULT_WRAP_HOUR,
    prepDailyCap: Schema.is(AttentionPrepCap)(raw.prepDailyCap) ? raw.prepDailyCap : DEFAULT_PREP_DAILY_CAP,
    continuationDailyCap: raw.continuationDailyCap === null || Schema.is(AttentionContinuationCap)(raw.continuationDailyCap)
      ? raw.continuationDailyCap : DEFAULT_CONTINUATION_DAILY_CAP,
    staleReturnMinutes: Schema.is(AttentionStaleReturnMinutes)(raw.staleReturnMinutes) ? raw.staleReturnMinutes : DEFAULT_STALE_RETURN_MINUTES,
    moments: parseMoments(raw.moments),
    mutedUntil: Schema.is(Timestamp)(raw.mutedUntil) ? raw.mutedUntil : null,
    silentProbes: parseSilent(raw.silentProbes),
  }
}

export async function writeAttentionConfig(directory: string, patch: UpdateAttentionConfigInput): Promise<AttentionConfig> {
  const current = await readAttentionConfig(directory)
  const moments = { ...current.moments }
  for (const moment of MOMENTS) moments[moment] = { ...current.moments[moment], ...patch.moments?.[moment] }
  const silentProbes = { ...current.silentProbes }
  for (const probe of silentProbeKinds) silentProbes[probe] = patch.silentProbes?.[probe] ?? current.silentProbes[probe]
  const next = {
    judgeDailyCostCapUsd: patch.judgeDailyCostCapUsd ?? current.judgeDailyCostCapUsd,
    interruptLevel: patch.interruptLevel ?? current.interruptLevel,
    dailyQuota: patch.dailyQuota ?? current.dailyQuota,
    dailyTokenCap: patch.dailyTokenCap ?? current.dailyTokenCap,
    arrivalHour: patch.arrivalHour ?? current.arrivalHour,
    wrapHour: patch.wrapHour ?? current.wrapHour,
    prepDailyCap: patch.prepDailyCap ?? current.prepDailyCap,
    continuationDailyCap: patch.continuationDailyCap === undefined ? current.continuationDailyCap : patch.continuationDailyCap,
    staleReturnMinutes: patch.staleReturnMinutes ?? current.staleReturnMinutes,
    moments,
    mutedUntil: patch.mutedUntil === undefined ? current.mutedUntil : patch.mutedUntil,
    silentProbes,
  }
  const path = attentionConfigPath(directory)
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true })
  }
  return next
}

/** Keep the background limits from existing installations while sharing Attention's overall token cap. */
export async function readBackgroundLimits(directory: string) {
  const raw = await readFile(join(directory, 'proactivity-config.json'), 'utf8')
    .then((text) => record(JSON.parse(text))).catch(() => ({} as Record<string, unknown>))
  const limit = (value: unknown, fallback: number, min: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= min ? Math.floor(value) : fallback
  return {
    backgroundTokenCap: limit(raw.dailyTokenBudget, 50_000, 0),
    awayThresholdMs: limit(raw.awayThresholdSec, 30 * 60, 1) * 1000,
    returnThresholdMs: limit(raw.userReturnedMinAwaySec, 3 * 60 * 60, 1) * 1000,
  }
}
