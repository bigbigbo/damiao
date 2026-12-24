import type { CapabilitySuggestionRef } from '@damiao/contracts'
import { useMutation } from '@tanstack/react-query'
import { ArrowUpRight, Settings2 } from 'lucide-react'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'

const labels = {
  connectors: '连接',
  sensors: '感知',
  herdr: '子代理与编排',
  skills: '技能',
}

export function CapabilitySuggestionCard({ suggestion, onSettings, onSkip, onDecline }: {
  readonly suggestion: CapabilitySuggestionRef
  readonly onSettings: () => void
  readonly onSkip: () => void
  readonly onDecline: () => Promise<void>
}) {
  const decline = useMutation({ mutationFn: onDecline, retry: false })
  return (
    <aside aria-label={`${labels[suggestion.category]}设置建议`} data-testid="capability-suggestion"
      className="damiao-onboarding-note mt-2 min-w-0 max-w-[92%] text-xs sm:max-w-[88%]">
      <p className="flex items-center gap-1.5 font-semibold">
        <Settings2 className="size-3.5 text-[var(--damiao-warning-text)]" strokeWidth={1.5} aria-hidden="true" />
        {labels[suggestion.category]}设置建议
      </p>
      <p className="mt-1 wrap-anywhere text-[var(--damiao-text-secondary)]">{suggestion.reasonSummary}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        <Button size="xs" variant="outline" disabled={decline.isPending} onClick={onSettings}>
          去设置 <ArrowUpRight className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
        </Button>
        <Button size="xs" variant="ghost" disabled={decline.isPending} onClick={onSkip}>本次略过</Button>
        <Button size="xs" variant="ghost" disabled={decline.isPending} onClick={() => decline.mutate()}>
          {decline.isPending ? '正在记录…' : '不再建议此类'}
        </Button>
      </div>
      {decline.isError ? <p role="alert" className="mt-1 text-[var(--damiao-danger-text)]">未能保存偏好：{formatApiError(decline.error)}</p> : null}
    </aside>
  )
}
