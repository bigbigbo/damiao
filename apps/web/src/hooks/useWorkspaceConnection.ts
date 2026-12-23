import { defaultAssistantName, ThreadId, type EventSeq, type Thread } from '@damiao/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { useActor } from '@xstate/react'
import { Effect } from 'effect'
import { useCallback, useMemo, useRef } from 'react'
import { connectionMachine, type ConnectionMachineInput } from '../machines/connectionMachine.js'
import { queryKeys } from '../queries/keys.js'
import { applyBootstrapSnapshot, applyBrainDelta, applyBrainQueue, applySseEvent, getCachedThread, refreshWorkspaceMeta } from '../queries/sync.js'
import { getWorkspaceCanvas } from '../router.js'
import { createApiClient } from '../services/api.js'
import { isConversationForeground, type ConversationNotifications } from '../services/conversationNotifications.js'
import type { createConversationUnread } from '../services/conversationUnread.js'
import { selectCanvas, selectVisibleConversation, type ConnectionState } from '../tea/workspace.js'

const TOKEN_STORAGE_KEY = 'damiao.host-token'

function readHostToken(): string | null {
  if (typeof window === 'undefined') return null
  const injected = (window as { __DAMIAO_TOKEN__?: unknown }).__DAMIAO_TOKEN__
  if (typeof injected === 'string' && injected.trim()) return injected.trim()
  try {
    return window.localStorage?.getItem(TOKEN_STORAGE_KEY)?.trim() || null
  } catch {
    return null
  }
}

function persistHostToken(token: string | null): void {
  if (typeof window === 'undefined') return
  try {
    if (token?.trim()) window.localStorage?.setItem(TOKEN_STORAGE_KEY, token.trim())
    else window.localStorage?.removeItem(TOKEN_STORAGE_KEY)
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function useWorkspaceConnection(
  unread: ReturnType<typeof createConversationUnread>,
  notifications: ConversationNotifications,
  handleThreadClosed: (id: ThreadId, version: number, previous?: Thread) => void,
  reopenThreadState: (id: ThreadId, through?: EventSeq) => void,
) {
  const queryClient = useQueryClient()
  const router = useRouter()
  const initialToken = useMemo(readHostToken, [])
  const tokenRef = useRef(initialToken)
  const streamAttemptRef = useRef(0)
  const api = useMemo(
    () => createApiClient({ baseUrl: import.meta.env?.VITE_DAEMON_URL, getToken: () => tokenRef.current }),
    [],
  )

  const input = useMemo<ConnectionMachineInput>(() => ({
    initialToken,
    loadBootstrap: (token, signal) => {
      tokenRef.current = token
      queryClient.removeQueries({ queryKey: queryKeys.meta })
      return Effect.runPromise(api.bootstrap({ limit: 50 }, signal))
    },
    connectStream: ({ token, after, signal, onOpen, onEvent, onDelta }) => {
      tokenRef.current = token
      const attempt = (streamAttemptRef.current += 1)
      return Effect.runPromise(api.streamEvents({
        after, signal, onEvent, onDelta,
        onBrainQueue: (snapshot) => {
          if (!signal.aborted) applyBrainQueue(queryClient, snapshot)
        },
        onOpen: () => {
          onOpen()
          if (attempt > 1) {
            void refreshWorkspaceMeta(queryClient, api, signal)
            void queryClient.invalidateQueries({ queryKey: queryKeys.archivedThreads })
            void queryClient.invalidateQueries({ queryKey: queryKeys.assistantSoul })
          }
        },
      }))
    },
    onBootstrap: (snapshot) => {
      streamAttemptRef.current = 0
      if (tokenRef.current) persistHostToken(tokenRef.current)
      const canvas = selectCanvas(getWorkspaceCanvas(router.state))
      const currentThreadId = canvas.activeThreadId
      const currentThreadOpen = Boolean(currentThreadId && snapshot.threads?.some((t) => t.id === currentThreadId && t.status === 'open'))
      const desktop = typeof window !== 'undefined' && window.matchMedia('(min-width: 48rem)').matches
      const visible = selectVisibleConversation(canvas, currentThreadOpen, true, desktop)
      applyBootstrapSnapshot(queryClient, snapshot, currentThreadId)
      void queryClient.invalidateQueries({ queryKey: queryKeys.proactive })
      unread.select(isConversationForeground() ? visible : null)
      void unread.bootstrap(snapshot, api)
      notifications.bootstrap(snapshot)
      notifications.select(visible)
    },
    onEvent: (event) => {
      unread.receive(event)
      if (event.type === 'message.created') {
        notifications.receive(
          event,
          queryClient.getQueryData<{ readonly name: string }>(queryKeys.assistantSoul)?.name ?? defaultAssistantName,
          (threadId) => queryClient.getQueryData<readonly Thread[]>(queryKeys.threads)?.find(({ id }) => id === threadId)?.title,
        )
      }
      const { activeThreadId } = selectCanvas(getWorkspaceCanvas(router.state))
      if (event.type === 'thread.closed') {
        const threadId = ThreadId.make(event.entityId)
        handleThreadClosed(threadId, event.version, getCachedThread(queryClient, threadId))
      } else if (event.type === 'thread.reopened') {
        const threadId = ThreadId.make(event.entityId)
        const cached = getCachedThread(queryClient, threadId)
        if (cached?.status !== 'closed' || cached.version <= event.version) reopenThreadState(threadId, event.seq)
      }
      void applySseEvent(queryClient, api, event, activeThreadId)
    },
    onDelta: (delta) => applyBrainDelta(queryClient, delta),
  }), [api, handleThreadClosed, initialToken, notifications, queryClient, reopenThreadState, router, unread])

  const [snapshot, send] = useActor(connectionMachine, { input })
  tokenRef.current = snapshot.context.token
  const resetAuthenticatedQueries = useCallback(() => {
    queryClient.removeQueries({ queryKey: queryKeys.meta })
    queryClient.removeQueries({ queryKey: queryKeys.proactive })
    queryClient.removeQueries({ queryKey: queryKeys.schedules })
  }, [queryClient])
  const discardRejectedToken = useCallback(() => {
    resetAuthenticatedQueries()
    persistHostToken(null)
  }, [resetAuthenticatedQueries])

  return {
    api, context: snapshot.context, state: snapshot.value as ConnectionState, send,
    submitToken(token: string) {
      resetAuthenticatedQueries()
      tokenRef.current = token
      persistHostToken(token)
      send({ type: 'SUBMIT_TOKEN', token })
    },
    clearToken() {
      tokenRef.current = null
      persistHostToken(null)
      send({ type: 'CLEAR_TOKEN' })
    },
    discardRejectedToken,
  }
}
