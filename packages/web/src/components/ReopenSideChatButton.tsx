import type { Thread } from '@damiao/contracts'
import { useRef, useState } from 'react'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'

export function ReopenSideChatButton({ thread, onReopenThread, onReopened }: {
  readonly thread: Thread
  readonly onReopenThread: (thread: Thread) => Promise<unknown>
  readonly onReopened?: () => void
}) {
  const submitting = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleClick() {
    if (submitting.current) return
    submitting.current = true
    setPending(true)
    setError(null)
    try {
      await onReopenThread(thread)
      onReopened?.()
    } catch (error) {
      setError(formatApiError(error))
    } finally {
      submitting.current = false
      setPending(false)
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="xs"
        className="shrink-0"
        disabled={pending}
        onClick={() => void handleClick()}
      >
        {pending ? '取消归档中…' : '取消归档'}
      </Button>
      {error ? <p role="alert" className="col-span-full w-full text-xs wrap-anywhere text-[var(--damiao-danger-text)]">
        {error}
      </p> : null}
    </>
  )
}
