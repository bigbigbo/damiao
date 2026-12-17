import { proactiveComposingLeaseMs } from '@damiao/contracts'
import { Effect } from 'effect'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createClientRequestId, type ApiClient } from '../services/api.js'

export interface ComposerPresence {
  readonly input: () => void
  readonly startComposition: () => void
  readonly endComposition: () => void
  readonly stop: () => void
}

export function useProactivePresence(api: ApiClient, connected: boolean): ComposerPresence {
  const [windowId] = useState(createClientRequestId)
  const seq = useRef(0)
  const presence = useRef<ComposerPresence | null>(null)

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    let lastInteractionSentAt = -Infinity
    let lastInputSentAt = -Infinity
    let reportedComposing = false
    let imeHeartbeat: ReturnType<typeof setInterval> | undefined

    function report(composing: boolean | undefined, interacted: boolean) {
      if (interacted) lastInteractionSentAt = Date.now()
      if (composing !== undefined) reportedComposing = composing
      const { signal } = controller
      void Effect.runPromise(api.reportProactivePresence({
        windowId, seq: ++seq.current, interacted, ...(composing === undefined ? {} : { composing }),
      }, signal), { signal }).catch(() => {})
    }

    function input() {
      if (document.hidden || !document.hasFocus()) return
      const now = Date.now()
      if (reportedComposing && now - lastInputSentAt < 1_000) return
      lastInputSentAt = now
      report(true, true)
    }

    function clearIme() {
      clearInterval(imeHeartbeat)
      imeHeartbeat = undefined
    }

    function stop() {
      clearIme()
      if (reportedComposing) report(false, false)
    }

    presence.current = {
      input,
      startComposition() {
        if (document.hidden || !document.hasFocus()) return
        input()
        imeHeartbeat ??= setInterval(() => {
          if (!document.hidden && document.hasFocus()) report(true, false)
        }, proactiveComposingLeaseMs / 3)
      },
      endComposition() {
        clearIme()
        input()
      },
      stop,
    }

    function interaction(event: Event) {
      if (event.isTrusted && !document.hidden && Date.now() - lastInteractionSentAt >= 1_000) {
        report(reportedComposing ? undefined : false, true)
      }
    }
    function visibilityChanged() {
      if (document.hidden) stop()
    }
    window.addEventListener('pointerdown', interaction, true)
    window.addEventListener('keydown', interaction, true)
    window.addEventListener('blur', stop)
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', visibilityChanged)
    return () => {
      presence.current = null
      clearIme()
      controller.abort()
      window.removeEventListener('pointerdown', interaction, true)
      window.removeEventListener('keydown', interaction, true)
      window.removeEventListener('blur', stop)
      window.removeEventListener('pagehide', stop)
      document.removeEventListener('visibilitychange', visibilityChanged)
    }
  }, [api, connected, windowId])

  return useMemo(() => ({
    input: () => presence.current?.input(),
    startComposition: () => presence.current?.startComposition(),
    endComposition: () => presence.current?.endComposition(),
    stop: () => presence.current?.stop(),
  }), [])
}
