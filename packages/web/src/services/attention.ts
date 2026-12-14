import type { AttentionLedger, AttentionLoop, LoopCourt, SwitchableMoment } from '@damiao/contracts'

export const DAILY_QUOTA_CHOICES = [1, 2, 3, 4, 5, 6] as const

export const COURT_LABELS: Record<LoopCourt, string> = { you: '待你处理', me: '处理中', them: '等对方', time: '到点提醒' }

export const calmLine = (count: number) => (count > 0 ? `另有 ${count} 件不急` : null)

export const chainLine = (remaining: number) => (remaining > 0 ? `还有 ${remaining} 件，看下一条？` : null)

export const captureLine = (echo: string) => `已记下：${echo}`

export function formatFocusTime(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

export function deadlineTone(iso: string, now = Date.now()): 'danger' | 'warning' | undefined {
  const remaining = Date.parse(iso) - now
  if (remaining <= 0) return 'danger'
  if (remaining <= 24 * 60 * 60 * 1000) return 'warning'
}

export function activeAttentionLoops(ledger: AttentionLedger): AttentionLoop[] {
  const inTray = new Set(ledger.tray.map(({ loop }) => loop.id))
  return ledger.active.filter((loop) => !inTray.has(loop.id))
}

export const undoLine = (undoUntil: string) => `${formatFocusTime(undoUntil)} 前可撤销`

/** Budget usage as a whole percentage; a cap of 0 means no polish at all. */
export const budgetPercent = (spent: number, cap: number) => (cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 100)

export const MOMENT_LABELS: Record<SwitchableMoment, string> = { arrival: '每天开始', shift: '空闲间隙', ps: 'P.S.', wrap: '今日小结' }

export const LANE_LABELS = { work: '工作', personal: '生活' } as const

export const SWITCHABLE_MOMENTS: ReadonlyArray<SwitchableMoment> = ['arrival', 'shift', 'ps', 'wrap']

export const MUTE_HOURS = 4

export const isMuted = (mutedUntil: string | null, now = Date.now()) => mutedUntil !== null && Date.parse(mutedUntil) > now

/** "静音到 14:00" while muted, null otherwise. */
export function muteLine(mutedUntil: string | null, now = Date.now()): string | null {
  if (!mutedUntil || !isMuted(mutedUntil, now)) return null
  const at = new Date(mutedUntil)
  return `已静音至 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}，期间仅提醒你明确交代的事和紧急到期项`
}
