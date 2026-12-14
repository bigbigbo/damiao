import type { ProbeKind } from '@damiao/contracts'
import type { Connection } from '../../platform/sqlite-store.js'
import { probeTargetKey, type ProbeArgs } from './domain.js'

// A manually tracked item's object may be context, not its completion condition.
export const sourceProbeEligibleSql = "(engaged_at IS NULL OR source_key LIKE 'sensor:%')"

export function bindSourceProbe(db: Connection, id: string, probe: ProbeArgs, now: Date, silent: ReadonlySet<ProbeKind>): boolean {
  const { changes } = db.prepare(`UPDATE loops SET probe_kind = ?, probe_args_json = ?, probe_status = 'pending',
    close_by = ?, next_verify_at = ?, probe_failures = 0, unchanged_runs = 0
    WHERE id = ? AND probe_kind IS NULL AND state IN ('open', 'presumed_done', 'someday') AND ${sourceProbeEligibleSql}`)
    .run(probe.kind, JSON.stringify(probe), silent.has(probe.kind) ? 'evidence' : 'you', now.toISOString(), id)
  if (changes) db.prepare('INSERT OR IGNORE INTO loop_objects (loop_id, object_key) VALUES (?, ?)').run(id, probeTargetKey(probe))
  return changes > 0
}
