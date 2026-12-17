import { SensorCourtHint, SensorActorRole, SensorFact, SensorProbeBinding, type JsonValue } from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { safeHttpUrl } from '../../platform/safe-http-url.js'
import type { Connection } from '../../platform/sqlite-store.js'
import { cachedGithubReviews, githubFragmentFacts } from './builtin/github.js'
import { jiraFragmentFacts } from './builtin/jira.js'
import { calendarFragmentFacts } from './composio-calendar.js'

export const calendarOnboardingKind = 'calendar'
export const repositoryDirectories = ['github', 'git']
export const cachedReviewRequests = cachedGithubReviews

export interface StoredSensorFragment {
  id: string
  source: string
  thread_id: string
  sender: string
  timestamp: string
  content: string
  metadata_json: string
  workspace_hint?: string | null
  content_hash?: string
  rowid?: number
}

const decode = Schema.decodeUnknownOption(SensorFact)
const isRole = Schema.is(SensorActorRole)
const isCourt = Schema.is(SensorCourtHint)
const isProbe = Schema.is(SensorProbeBinding)

function sourceDetails(meta: Record<string, unknown>) {
  const url = safeHttpUrl(meta.url)
  const changeSummary = typeof meta.changeSummary === 'string' ? meta.changeSummary.trim().slice(0, 240) : ''
  return {
    ...(isRole(meta.actorRole) ? { actorRole: meta.actorRole } : {}),
    ...(isCourt(meta.courtHint) ? { courtHint: meta.courtHint } : {}),
    ...(meta.initialMisclassification === true ? { initialMisclassification: true } : {}),
    ...(changeSummary ? { changeSummary } : {}),
    ...(url ? { url } : {}),
    ...(isProbe(meta.probe) ? { probe: meta.probe } : {}),
  }
}

export function sensorProtocol(row: StoredSensorFragment): { facts: readonly SensorFact[]; directed: boolean } {
  let meta: Record<string, unknown>
  try { meta = JSON.parse(row.metadata_json) ?? {} } catch { meta = {} }
  const details = sourceDetails(meta)
  const facts = Array.isArray(meta.facts) ? meta.facts.flatMap((fact, index) => {
    if (!fact || typeof fact !== 'object') return []
    const { actorRole, courtHint, initialMisclassification, changeSummary, url, probe, ...core } = fact
    const decoded = decode({ ...(index === 0 ? details : {}), ...core, ...sourceDetails({ actorRole, courtHint, initialMisclassification, changeSummary, url, probe }) })
    return Option.isSome(decoded) ? [decoded.value] : []
  }) : row.source === 'github' || row.source === 'git' ? githubFragmentFacts({
    threadId: row.thread_id, content: row.content, workspaceHint: row.workspace_hint, metadata: meta as JsonValue,
  }) : row.source === 'jira' ? jiraFragmentFacts(row.thread_id, row.content, row.sender, meta)
    : row.source.includes('calendar') ? calendarFragmentFacts(row.thread_id, row.content, meta) : []
  if (!Array.isArray(meta.facts)) {
    if (facts[0]) facts[0] = { ...details, ...facts[0] }
    else if (Object.keys(details).length) {
      const fallback = decode({
        ...details, object: meta.object ?? row.thread_id, state: meta.state ?? 'open', firsthand: meta.firsthand === true,
        summary: meta.summary ?? row.content.slice(0, 240),
      })
      if (Option.isSome(fallback)) facts.push(fallback.value)
    }
  }
  return { facts, directed: meta.directed === true }
}

export function probeHasTerminalCounterEvidence(db: Connection, probe: string, object: string): boolean {
  if ((probe !== 'gh_pr' && probe !== 'sensor_fact') || !object.startsWith('gh:pr:')) return false
  if (db.prepare(`SELECT 1 FROM evidence WHERE object_key = ? AND probe IN ('gh_pr', 'sensor_fact')
    AND level >= 2 AND verdict = 'reopened' LIMIT 1`).get(object)) return true
  return db.prepare<[], StoredSensorFragment>(`SELECT * FROM ambient_fragments WHERE source = 'github'
    AND json_valid(metadata_json) AND (json_extract(metadata_json, '$.state') = 'MERGED'
      OR json_extract(metadata_json, '$.merged') = 1) ORDER BY rowid DESC LIMIT 5000`).all()
    .some((row) => sensorProtocol(row).facts.some((fact) => fact.object === object && fact.state === 'reopened' && fact.firsthand))
}
