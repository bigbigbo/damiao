import type { BrainFailure } from '@damiao/contracts'
import { CircleAlert, Copy, RotateCcw, Settings2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { formatApiError } from '../services/errors.js'
import { copyOnboardingText } from '../services/onboardingBrowser.js'
import { Button } from './ui/button.js'

export function BrainFailureRecoveryCard({ failure: { reason, model }, messageId, onSettings, onRetry, retryDisabled }: {
  readonly failure: BrainFailure
  readonly messageId: string
  readonly onSettings?: () => void
  readonly onRetry?: () => Promise<unknown>
  readonly retryDisabled?: boolean
}) {
  const [copied, setCopied] = useState<boolean | null>(null)
  const [status, setStatus] = useState<'idle' | 'pending' | 'sent'>('idle')
  const [error, setError] = useState<string | null>(null)
  const sent = useRef(false)
  async function retry() {
    if (!onRetry || sent.current || retryDisabled) return
    sent.current = true
    setError(null)
    setStatus('pending')
    try {
      await onRetry()
      setStatus('sent')
    } catch (error) {
      setStatus('idle')
      setError(formatApiError(error))
      sent.current = false
    }
  }
  return <aside data-testid={`message-brain-failure-${messageId}`}
    className="mt-2 w-full max-w-[88%] space-y-2 rounded-xl border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)] px-3 py-2.5 text-xs sm:max-w-[80%]">
    <div className="flex gap-2">
      <CircleAlert size={16} strokeWidth={1.5} className="shrink-0 text-[var(--damiao-danger-text)]" />
      <div><p className="font-semibold text-[var(--damiao-danger-text)]">大喵没有完成这次回复</p>
        {model ? <p className="mt-0.5 wrap-anywhere text-[var(--damiao-text-secondary)]">
          失败模型：{model.provider} / {model.modelId}
        </p> : null}
        <p className="mt-0.5 text-[var(--damiao-text-secondary)]">
          消息已保留。{onRetry ? '可查看原因，检查模型后手动重试。' : '可展开查看完整原因。'}
        </p>
      </div>
    </div>
    <details>
      <summary className="cursor-pointer">查看完整原因</summary>
      <pre className="mt-1 whitespace-pre-wrap wrap-anywhere font-mono leading-relaxed">{reason}</pre>
    </details>
    <div className="flex flex-wrap items-center gap-1">
      <Button size="xs" variant="ghost" onClick={() => void copyOnboardingText(reason).then(setCopied)}>
        <Copy size={14} strokeWidth={1.5} />复制原因
      </Button>
      {onSettings ? <Button size="xs" variant="ghost" onClick={onSettings}>
        <Settings2 size={14} strokeWidth={1.5} />去配置模型
      </Button> : null}
      {onRetry ? <Button size="xs" disabled={status !== 'idle' || retryDisabled} onClick={() => void retry()}>
        <RotateCcw size={14} strokeWidth={1.5} />{status === 'pending' ? '正在重发…' : status === 'sent' ? '已重发' : '重试本条消息'}
      </Button> : null}
    </div>
    {copied !== null ? <p role="status">{copied ? '失败原因已复制' : '无法访问剪贴板，可展开后手动复制。'}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </aside>
}
