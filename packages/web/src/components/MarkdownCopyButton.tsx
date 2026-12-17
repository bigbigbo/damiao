import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cn } from './ui/cn.js'

export function MarkdownCopyButton({
  target, copy, testId, className, labeled = false,
}: {
  readonly target: string
  readonly copy: () => Promise<boolean>
  readonly testId: string
  readonly className?: string
  readonly labeled?: boolean
}) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current !== null) clearTimeout(timer.current)
    }
  }, [])

  async function handleCopy() {
    const success = await copy()
    if (!mounted.current) return
    setStatus(success ? 'copied' : 'failed')
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = setTimeout(() => setStatus('idle'), success ? 1800 : 2200)
  }

  const label = status === 'copied' ? '已复制' : status === 'failed' ? '复制失败' : '复制'
  const Icon = status === 'copied' ? Check : Copy
  return (
    <button
      type="button"
      data-testid={testId}
      data-copy-status={status}
      aria-label={status === 'failed' ? `复制${target}失败` : `${label}${target}`}
      title={label}
      onClick={() => void handleCopy()}
      className={cn(
        'inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-1 rounded-md transition-colors',
        labeled ? 'px-1.5 py-0.5 text-[11px] font-medium' : 'size-6',
        className,
      )}
    >
      <Icon aria-hidden="true" className={labeled ? 'size-3' : 'size-3.5'} strokeWidth={status === 'copied' ? 1.75 : 1.5} />
      {labeled ? <span aria-live="polite">{label}</span> : null}
    </button>
  )
}
