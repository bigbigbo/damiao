import { ReasonCode, type AttentionLogEntry, type AttentionLogs } from '@damiao/contracts'
import { Schema } from 'effect'
import type { Connection } from '../../platform/sqlite-store.js'
import { explainReason } from './domain.js'

const holds = [
  'foreground_busy', 'muted_tray', 'quota_tray', 'cooldown_tray', 'moment_off_tray', 'source_quiet_tray',
  'budget_exhausted_tray', 'budget_shift_tray', 'budget_prep_stopped', 'silent_scope',
] as const

interface LogRow {
  id: string
  createdAt: string
  posture: string
  title: string | null
  sourceKey: string | null
  codes: string
  prep: string | null
  triage: string | null
  handoff: number | null
}

function present(row: LogRow): AttentionLogEntry {
  const { id, createdAt, title } = row
  const cleanTitle = title?.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F\u20E3]/gu, '').trim()
  const base = { id, createdAt, title: cleanTitle || null,
    ...(row.sourceKey?.startsWith('sensor:') ? { sourceLabel: '外部动态' } : {}) }
  const codes = (JSON.parse(row.codes) as unknown[]).filter(Schema.is(ReasonCode))
  if (row.triage) {
    const { inspected, tracked, failed } = JSON.parse(row.triage) as { inspected?: number; tracked?: number; failed?: number }
    const reason = failed === 1 ? '这次没能完成筛选。'
      : typeof inspected === 'number' && typeof tracked === 'number'
        ? `看了 ${inspected} 组外部动态，${tracked > 0 ? `有 ${tracked} 项已记入待办。` : '没有需要跟进的事。'}`
        : '后台尝试检查了一批外部动态。'
    return { ...base, kind: 'reviewed', reason }
  }
  if (row.prep === 'ready') return { ...base, kind: 'prepared', reason: '已提前整理好需要看的要点。' }
  if (row.handoff === 1) return { ...base, kind: 'reminded', reason: codes[0] ? explainReason(codes[0]) : '已提过这件事。' }
  if (row.posture === 'silent_close') return { ...base, kind: 'completed', reason: '已确认这件事完成，顺手标记了。' }
  if (row.posture === 'card') {
    const why = codes.find((code) => code.startsWith('tier') || code === 'nudge_them' || code === 'on_demand')
    return { ...base, kind: 'reminded', reason: why ? explainReason(why) : '这件事有进展，已发出提醒。' }
  }
  const hold = holds.find((reason) => codes.includes(reason))
  if (hold) return { ...base, kind: 'held', reason: hold === 'foreground_busy'
    ? '刚才你在输入或聊天，等有空再提醒。' : explainReason(hold) }
  const why = codes.find((code) => code === 'render_failed_tray' || code === 'jit_unverified' || code === 'progress_only')
  return { ...base, kind: 'later', reason: why ? explainReason(why) : '暂时不急，先放进稍后清单。' }
}

export function readAttentionLogs(db: Connection, limit: number): AttentionLogs {
  const rows = db.prepare<[string, number], LogRow>(`SELECT touches.id, touches.at AS createdAt, touches.posture,
    COALESCE(NULLIF(TRIM(json_extract(touches.meta_json, '$.title')), ''), loops.title) AS title, loops.source_key AS sourceKey,
    touches.reason_codes_json AS codes, json_extract(touches.meta_json, '$.prep.status') AS prep,
    json_extract(touches.meta_json, '$.triageRun') AS triage, json_extract(touches.meta_json, '$.handoff') AS handoff
    FROM touches LEFT JOIN loops ON loops.id = touches.loop_id
    WHERE touches.shadow = 0 AND touches.id <> 'touch_triage_state'
      AND NOT (touches.posture = 'tray' AND touches.moment IS NULL AND touches.reaction IS 'drop')
      AND (
        (touches.posture = 'card' AND touches.loop_id IS NOT NULL
          AND COALESCE(json_extract(touches.meta_json, '$.surface'), 'main') = 'main')
        OR (touches.posture IN ('tray', 'silent_close') AND touches.loop_id IS NOT NULL)
        OR json_extract(touches.meta_json, '$.handoff') IS 1
        OR json_extract(touches.meta_json, '$.prep.status') = 'ready'
        OR (json_type(touches.meta_json, '$.triageRun') = 'object' AND (
          json_type(touches.meta_json, '$.triageRun.inspected') IS NULL
          OR json_type(touches.meta_json, '$.triageRun.tracked') IS NOT NULL
          OR json_extract(touches.meta_json, '$.triageRun.failed') = 1))
        OR EXISTS (SELECT 1 FROM json_each(touches.reason_codes_json) WHERE value IN (SELECT value FROM json_each(?)))
      ) ORDER BY touches.at DESC, touches.rowid DESC LIMIT ?`).all(JSON.stringify(holds), limit)
  return { items: rows.map(present) }
}
