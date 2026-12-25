import type { MessageId, WorldFactCandidateRef } from '@damiao/contracts'
import { projectFactCandidate, type FactCandidateAction, type FactCandidateEntries, type FactCandidateLoad } from '../tea/factCandidates.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'

const receipts = { confirmed: '已加入态势', dismissed: '已忽略', expired: '已过期', superseded: '已被新线索替代' }
const localDate = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function Expiry({ label, value }: { label: string; value: string }) {
  const date = new Date(value)
  return <span>{label} <time dateTime={value} title={localTime.format(date)}>{localDate.format(date)}</time></span>
}

export interface WorldFactCandidateListProps {
  readonly entries: FactCandidateEntries
  readonly loads: ReadonlyMap<string, FactCandidateLoad>
  readonly dispatch: (messageId: MessageId, id: string, version: number, action: FactCandidateAction) => void
}

export function WorldFactCandidateList({ messageId, refs, entries, loads, dispatch }: WorldFactCandidateListProps & {
  readonly messageId: MessageId
  readonly refs: readonly WorldFactCandidateRef[]
}) {
  if (!refs.length) return null
  return <ul aria-label="外部线索" className="mt-2 grid min-w-0 max-w-[92%] gap-1.5 sm:max-w-[88%]">
    {refs.map((ref) => {
      const id = ref.candidateId
      const view = projectFactCandidate(ref, messageId, entries.get(id), loads.get(id) ?? 'loading')
      const { status, version, busy, error } = view
      const receipt = status === 'pending' || status === 'loading' || status === 'error' ? undefined : receipts[status]
      return <li key={id}
        aria-busy={busy || status === 'loading'}
        className={receipt
          ? 'flex flex-wrap items-baseline gap-x-2 gap-y-1 px-1 text-xs text-[var(--damiao-text-secondary)]'
          : 'damiao-onboarding-note min-w-0 space-y-1.5 text-xs'}>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
          <Badge className="shrink-0" role={receipt ? 'status' : undefined}>
            {receipt ?? (status === 'pending' ? '外部线索 · 待你确认' : '外部线索')}
          </Badge>
          <span className="min-w-0 wrap-anywhere text-[var(--damiao-text-secondary)]">{view.sourceLabel}</span>
        </div>
        <p className="min-w-0 wrap-anywhere">{view.summary}</p>
        {!receipt ? <>
          <div className="flex flex-wrap gap-x-2 gap-y-1 text-[var(--damiao-text-secondary)]">
            <Expiry label="有效至" value={view.expiresAt} />
            {view.candidateExpiresAt && view.candidateExpiresAt !== view.expiresAt
              ? <Expiry label="确认截至" value={view.candidateExpiresAt} /> : null}
          </div>
          {view.existingSummary ? <p className="wrap-anywhere text-[var(--damiao-text-secondary)]">
            将更新已有态势：{view.existingSummary}
          </p> : null}
          {status === 'loading' ? <p role="status" className="text-[var(--damiao-text-secondary)]">正在读取线索状态…</p> : null}
          {status === 'pending' && version !== undefined ? <div className="flex flex-wrap items-center gap-1">
            <Button size="xs" variant="outline" disabled={!view.canConfirm}
              onClick={() => dispatch(messageId, id, version, 'confirm')}>加入态势</Button>
            <Button size="xs" variant="ghost" disabled={!view.canDismiss}
              onClick={() => dispatch(messageId, id, version, 'dismiss')}>忽略</Button>
            {busy ? <span role="status" className="text-[var(--damiao-text-secondary)]">正在处理…</span> : null}
          </div> : null}
        </> : null}
        {error ? <p role="alert" className="w-full wrap-anywhere text-[var(--damiao-danger-text)]">{error}</p> : null}
      </li>
    })}
  </ul>
}
