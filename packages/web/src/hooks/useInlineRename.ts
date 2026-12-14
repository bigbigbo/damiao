import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { VersionConflictError, formatApiError } from '../services/errors.js'

function formatRenameError(cause: unknown): string {
  if (cause instanceof VersionConflictError && /closed|已关闭/i.test(cause.message)) {
    return '旁聊已关闭，无法重命名。'
  }
  return formatApiError(cause)
}

/**
 * Drives an inline `<input>` rename: Enter saves, Escape cancels, blur saves.
 * Unchanged or blank titles close the editor without a request, and an IME composition
 * session swallows Enter (including WebKit/Safari where `compositionend` precedes `keydown`)
 * so picking a Pinyin candidate never submits.
 */
export function useInlineRename(submit: (title: string) => Promise<unknown>) {
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pending = useRef<{ original: string; draft: string } | null>(null)
  const savingRef = useRef(false)
  const composing = useRef(false)
  const compositionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (compositionTimer.current !== null) clearTimeout(compositionTimer.current)
  }, [])

  function clearCompositionTimer() {
    if (compositionTimer.current !== null) {
      clearTimeout(compositionTimer.current)
      compositionTimer.current = null
    }
  }

  function close() {
    pending.current = null
    setDraft(null)
    setError(null)
  }

  async function save() {
    const current = pending.current
    if (!current || savingRef.current) return
    const title = current.draft.trim()
    if (!title || title === current.original.trim()) {
      close()
      return
    }
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      await submit(title)
      close()
    } catch (cause) {
      setError(formatRenameError(cause))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return {
    editing: draft !== null,
    saving,
    error,
    start(original: string) {
      pending.current = { original, draft: original }
      setDraft(original)
      setError(null)
    },
    cancel: close,
    inputProps: {
      value: draft ?? '',
      readOnly: saving,
      'aria-busy': saving || undefined,
      autoFocus: true,
      onChange(event: ChangeEvent<HTMLInputElement>) {
        if (savingRef.current) return
        const next = event.target.value
        if (pending.current) pending.current.draft = next
        setDraft(next)
        if (error) setError(null)
      },
      onCompositionStart() {
        clearCompositionTimer()
        composing.current = true
      },
      onCompositionEnd() {
        clearCompositionTimer()
        // WebKit/Safari dispatches `compositionend` right before the confirming `keydown(Enter)` with `isComposing: false`.
        compositionTimer.current = setTimeout(() => {
          composing.current = false
          compositionTimer.current = null
        }, 0)
      },
      onBlur() { void save() },
      onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
        if (event.key === 'Enter') {
          if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          event.preventDefault()
          void save()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          close()
        }
      },
    },
  }
}
