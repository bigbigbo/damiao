import { useLayoutEffect, useMemo } from 'react'
import { createComposerSession, type ComposerSession } from '../machines/composerSessions.js'
import { useDisposeOnUnmount } from './useDisposeOnUnmount.js'

export function useResolvedComposerSession(session?: ComposerSession, resetKey?: string): ComposerSession {
  const resolved = useMemo(() => session ?? createComposerSession(), [session, resetKey])
  useLayoutEffect(() => {
    resolved.actor.start()
  }, [resolved])
  useDisposeOnUnmount(session ? undefined : resolved)
  return resolved
}
