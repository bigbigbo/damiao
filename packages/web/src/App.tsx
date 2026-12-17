import { Dialog } from '@base-ui/react/dialog'
import {
  defaultAssistantName,
  type ConversationSearchHit,
  type Decision,
  EventSeq,
  type JsonValue,
  type Message,
  ThreadId,
  type Thread,
  type ThreadPage,
} from '@damiao/contracts'
import { useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { useRouter, useRouterState } from '@tanstack/react-router'
import { useActor } from '@xstate/react'
import { Effect } from 'effect'
import { X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArchiveSideChatDialog } from './components/ArchiveSideChatDialog.js'
import { attentionHandlersFor, type AttentionMessageHandlers } from './components/AttentionCard.js'
import { ConversationSearchDialog } from './components/ConversationSearchDialog.js'
import { FocusView } from './components/FocusView.js'
import { DeskLedger } from './components/DeskLedger.js'
import { LibraryView } from './components/LibraryView.js'
import { MainTimeline } from './components/MainTimeline.js'
import { MiniAppHost } from './components/MiniAppHost.js'
import { NotificationToastStack } from './components/NotificationToastStack.js'
import { SettingsDialog } from './components/SettingsDialog.js'
import { Sidebar, type SidebarProps } from './components/Sidebar.js'
import { ThreadPanel } from './components/ThreadPanel.js'
import { TokenGate } from './components/TokenGate.js'
import { TopBar } from './components/TopBar.js'
import { Button } from './components/ui/button.js'
import type { StatusDotTone } from './components/ui/status-dot.js'
import type { ComposerSubmission } from './components/Composer.js'
import { useDisposeOnUnmount } from './hooks/useDisposeOnUnmount.js'
import { connectionMachine, type ConnectionMachineInput } from './machines/connectionMachine.js'
import { createComposerSessions } from './machines/composerSessions.js'
import { workspaceMachine } from './machines/workspaceMachine.js'
import {
  useAbortBrain,
  useAnswerDecision,
  useArchivedThreads,
  useAssistantSoul,
  useAnswerAttentionOnboarding,
  useAttentionLedger,
  useEditWorldFact,
  useConfirmAttentionOnboarding,
  useBrainFailures,
  useChatAssets,
  useConversationHistory,
  useExposeAttentionTouch,
  useReactAttentionTouch,
  useRescueAttentionInbound,
  useUpdateAttentionHabit,
  useUpdateAttentionLoop,
  useLiveActivity,
  useMessageBookmarks,
  useMiniAppUpdates,
  useOpenThread,
  useCloseThread,
  usePendingDecisions,
  usePostMainMessage,
  usePresenceReporter,
  useReadReceipts,
  useRenameThread,
  useStreamingDrafts,
  useThreadMessages,
  useThreads,
  useTimelineMessages,
  useWorkspaceMeta,
} from './queries/hooks.js'
import { queryKeys } from './queries/keys.js'
import { applyBootstrapSnapshot, applyBrainDelta, applySseEvent, mergeReadReceiptRecords, refreshWorkspaceMeta } from './queries/sync.js'
import { getWorkspaceCanvas, type WorkspaceLayoutState } from './router.js'
import { createApiClient } from './services/api.js'
import { createConversationNotifications, isConversationForeground } from './services/conversationNotifications.js'
import { threadConversation, type ConversationKey } from './services/conversationStorage.js'
import { createConversationUnread } from './services/conversationUnread.js'
import { extractStreamingStepLabel } from './services/damiaoScene.js'
import { formatApiError, HttpError } from './services/errors.js'

const TOKEN_STORAGE_KEY = 'damiao.host-token'

function readStoredOrInjectedToken(): string | null {
  if (typeof window === 'undefined') return null
  const injected = (window as { __DAMIAO_TOKEN__?: unknown }).__DAMIAO_TOKEN__
  if (typeof injected === 'string' && injected.trim().length > 0) {
    return injected.trim()
  }
  try {
    const stored = window.localStorage?.getItem(TOKEN_STORAGE_KEY)
    return typeof stored === 'string' && stored.trim().length > 0 ? stored.trim() : null
  } catch {
    return null
  }
}

function persistHostToken(token: string | null): void {
  if (typeof window === 'undefined') return
  try {
    if (token && token.trim().length > 0) {
      window.localStorage?.setItem(TOKEN_STORAGE_KEY, token.trim())
    } else {
      window.localStorage?.removeItem(TOKEN_STORAGE_KEY)
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function connectionStatusPresentation(
  state: 'needsToken' | 'bootstrapping' | 'streaming' | 'reconnecting' | 'resyncRequired',
  connected: boolean,
): { readonly tone: StatusDotTone; readonly label: string } {
  switch (state) {
    case 'streaming':
      return connected
        ? { tone: 'active', label: '已连接' }
        : { tone: 'neutral', label: '订阅中' }
    case 'bootstrapping':
      return { tone: 'neutral', label: '同步中' }
    case 'resyncRequired':
      return { tone: 'warning', label: '重同步' }
    case 'reconnecting':
      return { tone: 'warning', label: '重连中' }
    case 'needsToken':
      return { tone: 'neutral', label: '未鉴权' }
  }
}

const SIDEBAR_STORAGE_KEY = 'damiao.sidebar-collapsed'

function resolveVisibleConversation(
  layoutState: WorkspaceLayoutState,
  activeThreadId: ThreadId | null,
  activeThreadOpen: boolean,
  desktop: boolean,
): ConversationKey | null {
  if (activeThreadId && activeThreadOpen) return threadConversation(activeThreadId)
  if (layoutState === 'mainOnly' || (desktop && layoutState === 'mainWithMiniApp')) return 'main'
  return null
}

function getCanvasThreadId(canvas: ReturnType<typeof getWorkspaceCanvas>): ThreadId | null {
  return canvas.layout === 'focusedThread' && /\S/.test(canvas.threadId) ? ThreadId.make(canvas.threadId) : null
}

export function App() {
  const queryClient = useQueryClient()
  const router = useRouter()
  const canvas = useRouterState({ select: getWorkspaceCanvas, structuralSharing: true })
  const layoutState = canvas.layout
  const showFocusView = layoutState === 'focusView'
  const activeThreadId = getCanvasThreadId(canvas)
  const aroundSeq = 'aroundSeq' in canvas && canvas.aroundSeq !== undefined ? EventSeq.make(canvas.aroundSeq) : undefined
  const activeMiniAppId = layoutState === 'miniAppFull' || layoutState === 'mainWithMiniApp' ? canvas.appId : null
  const isMiniAppSplit = layoutState === 'mainWithMiniApp'
  const previewAssetId = canvas.layout === 'libraryView' ? canvas.assetId : null
  const openMain = useCallback(() => void router.navigate({ to: '/' }), [router])
  const openThread = useCallback((threadId: ThreadId) => {
    void router.navigate({ to: '/threads/$threadId', params: { threadId } })
  }, [router])
  const openAsset = useCallback((assetId: string | null) => {
    void router.navigate({ to: '/library', search: assetId ? { assetId } : {} })
  }, [router])
  function openMiniApp(appId: string, split = isMiniAppSplit) {
    void router.navigate({ to: '/apps/$appId', params: { appId }, search: split ? { split: 1 } : {} })
  }
  const initialToken = useMemo(() => readStoredOrInjectedToken(), [])
  const tokenRef = useRef<string | null>(initialToken)
  const streamAttemptRef = useRef(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [deskLedgerOpen, setDeskLedgerOpen] = useState(false)
  const [archiveConfirm, setArchiveConfirm] = useState<{ readonly thread: Thread; readonly error: string | null } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchJumpVersion, setSearchJumpVersion] = useState(0)
  const archiveSubmittingRef = useRef(false)
  const [appVersionSlot, setAppVersionSlot] = useState<HTMLDivElement | null>(null)
  const [appActionsSlot, setAppActionsSlot] = useState<HTMLDivElement | null>(null)

  const initialSidebarCollapsed = useMemo(() => {
    try { return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true' } catch { return false }
  }, [])
  const [workspaceSnapshot, workspaceSend] = useActor(workspaceMachine, { input: { sidebarCollapsed: initialSidebarCollapsed } })
  const { sidebarCollapsed, mobileSidebarOpen } = workspaceSnapshot.context
  const [composerSessions] = useState(createComposerSessions)
  const [unread] = useState(createConversationUnread)
  const [notifications] = useState(() => createConversationNotifications((threadId) => {
    setDeskLedgerOpen(false)
    workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
    workspaceSend({ type: 'CLOSE_OVERLAY' })
    if (threadId) openThread(threadId)
    else openMain()
  }))
  const unreadCounts = useSyncExternalStore(unread.subscribe, unread.getSnapshot, unread.getSnapshot)

  useDisposeOnUnmount(composerSessions)
  useDisposeOnUnmount(unread)
  useDisposeOnUnmount(notifications)

  const discardThreadState = useCallback((threadId: ThreadId, returnToMain: boolean) => {
    const key = threadConversation(threadId)
    unread.dismiss(key)
    notifications.discard(key)
    composerSessions.discard(key)
    setArchiveConfirm((current) => current?.thread.id === threadId ? null : current)
    const current = getWorkspaceCanvas(router.state)
    if (returnToMain && current.layout === 'focusedThread' && current.threadId === threadId && current.aroundSeq === undefined) {
      void router.navigate({ to: '/', replace: true })
    }
  }, [composerSessions, notifications, router, unread])

  useEffect(() => {
    try { window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarCollapsed)) } catch { return }
  }, [sidebarCollapsed])

  useEffect(() => {
    if (!mobileSidebarOpen) return
    const desktop = window.matchMedia('(min-width: 48rem)')
    const closeOnDesktop = () => {
      if (desktop.matches) workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
    }
    desktop.addEventListener('change', closeOnDesktop)
    return () => desktop.removeEventListener('change', closeOnDesktop)
  }, [mobileSidebarOpen, workspaceSend])

  const api = useMemo(
    () => createApiClient({ baseUrl: import.meta.env?.VITE_DAEMON_URL, getToken: () => tokenRef.current }),
    [],
  )

  const connectionInput = useMemo<ConnectionMachineInput>(
    () => ({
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
        const current = getWorkspaceCanvas(router.state)
        const currentThreadId = getCanvasThreadId(current)
        const currentThreadOpen = Boolean(currentThreadId && snapshot.threads?.some((t) => t.id === currentThreadId && t.status === 'open'))
        const desktop = typeof window !== 'undefined' && window.matchMedia('(min-width: 48rem)').matches
        const visible = 'aroundSeq' in current && current.aroundSeq !== undefined
          ? null
          : resolveVisibleConversation(current.layout, currentThreadId, currentThreadOpen, desktop)
        applyBootstrapSnapshot(queryClient, snapshot, currentThreadId)
        void queryClient.invalidateQueries({ queryKey: queryKeys.attentionLedger })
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
        const currentThreadId = getCanvasThreadId(getWorkspaceCanvas(router.state))
        if (event.type === 'thread.closed') {
          const threadId = ThreadId.make(event.entityId)
          const listed = queryClient.getQueryData<readonly Thread[]>(queryKeys.threads)?.find(({ id }) => id === threadId)
          const detail = queryClient.getQueryData<InfiniteData<ThreadPage>>(queryKeys.thread(threadId))?.pages[0]?.thread
          discardThreadState(threadId, (listed ?? detail)?.status === 'open')
        }
        void applySseEvent(queryClient, api, event, currentThreadId)
      },
      onDelta: (delta) => {
        applyBrainDelta(queryClient, delta)
      },
    }),
    [api, discardThreadState, initialToken, notifications, queryClient, router, unread, workspaceSend],
  )

  const [connectionSnapshot, connectionSend] = useActor(connectionMachine, {
    input: connectionInput,
  })
  tokenRef.current = connectionSnapshot.context.token

  const connectionState = connectionSnapshot.value as
    | 'needsToken'
    | 'bootstrapping'
    | 'streaming'
    | 'reconnecting'
    | 'resyncRequired'
  const metaQuery = useWorkspaceMeta()
  const queriesEnabled =
    connectionState !== 'needsToken'
    && connectionState !== 'bootstrapping'
    && connectionState !== 'resyncRequired'
    && metaQuery.data !== undefined
  usePresenceReporter(api, queriesEnabled)
  useEffect(() => {
    if (!queriesEnabled) return
    function openSearchOnShortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return
      event.preventDefault()
      workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
      setSearchOpen(true)
    }
    window.addEventListener('keydown', openSearchOnShortcut)
    return () => window.removeEventListener('keydown', openSearchOnShortcut)
  }, [queriesEnabled, workspaceSend])
  const soulQuery = useAssistantSoul(api, queriesEnabled)
  const liveActivityQuery = useLiveActivity(api, queriesEnabled)
  const timelineQuery = useTimelineMessages(api, queriesEnabled)
  const mainAroundSeq = queriesEnabled && layoutState === 'mainOnly' ? aroundSeq : undefined
  const mainHistory = useConversationHistory(api, null, mainAroundSeq)
  const viewingMainHistory = mainAroundSeq !== undefined
  const decisionsQuery = usePendingDecisions(api, queriesEnabled)
  const threadsQuery = useThreads(api, queriesEnabled)
  const archivedThreadsQuery = useArchivedThreads(api, queriesEnabled)
  const allKnownThreads = useMemo(
    () => [...threadsQuery.threads, ...archivedThreadsQuery.threads],
    [threadsQuery.threads, archivedThreadsQuery.threads],
  )
  const listedThread = archivedThreadsQuery.threads.find(({ id }) => id === activeThreadId)
    ?? threadsQuery.threads.find(({ id }) => id === activeThreadId)
  // The two lists each contain at most 100 threads, so an older permalink needs a detail lookup.
  const threadLookup = useThreadMessages(api, listedThread || !queriesEnabled ? null : activeThreadId)
  const activeThread = queriesEnabled ? listedThread ?? threadLookup.thread : null
  const activeThreadOpen = activeThread?.status === 'open'
  const activeThreadArchived = activeThread?.status === 'closed'
  const threadNotFound = threadLookup.error instanceof HttpError && threadLookup.error.status === 404
  const missingThread = layoutState === 'focusedThread' && queriesEnabled && !activeThread
    && threadsQuery.isSuccess && threadsQuery.fetchStatus === 'idle'
    && archivedThreadsQuery.isSuccess && archivedThreadsQuery.fetchStatus === 'idle'
    && (activeThreadId === null || (threadNotFound && threadLookup.fetchStatus === 'idle'))
  const failedThreadQueries = [
    ...(threadNotFound ? [] : [threadLookup]),
    threadsQuery,
    archivedThreadsQuery,
  ].filter((query) => query.isError)
  const threadLoadError = queriesEnabled && !activeThread ? failedThreadQueries[0]?.error : null
  useEffect(() => {
    if (!missingThread) return
    setNotice('找不到这条旁聊，已返回主对话。')
    void router.navigate({ to: '/', replace: true })
  }, [missingThread, router])
  useEffect(() => {
    for (const thread of archivedThreadsQuery.threads) {
      const key = threadConversation(thread.id)
      unread.dismiss(key)
      notifications.discard(key)
    }
  }, [archivedThreadsQuery.threads, notifications, unread])
  useLayoutEffect(() => {
    const desktop = window.matchMedia('(min-width: 48rem)')
    function updateReadConversation() {
      const visible = !queriesEnabled || aroundSeq !== undefined
        ? null
        : resolveVisibleConversation(layoutState, activeThreadId, Boolean(activeThreadOpen), desktop.matches)
      notifications.select(visible)
      unread.select(isConversationForeground() ? visible : null)
    }
    updateReadConversation()
    desktop.addEventListener('change', updateReadConversation)
    document.addEventListener('visibilitychange', updateReadConversation)
    window.addEventListener('focus', updateReadConversation)
    window.addEventListener('blur', updateReadConversation)
    return () => {
      desktop.removeEventListener('change', updateReadConversation)
      document.removeEventListener('visibilitychange', updateReadConversation)
      window.removeEventListener('focus', updateReadConversation)
      window.removeEventListener('blur', updateReadConversation)
    }
  }, [activeThreadId, activeThreadOpen, aroundSeq, layoutState, notifications, queriesEnabled, unread])
  const streamingQuery = useStreamingDrafts()
  const miniAppUpdatesQuery = useMiniAppUpdates()
  const readReceiptsQuery = useReadReceipts()
  const brainFailuresQuery = useBrainFailures()
  const mainChatAssets = useChatAssets(
    api,
    queriesEnabled && (layoutState === 'mainOnly' || layoutState === 'mainWithMiniApp'),
    null,
  )
  const messageBookmarks = useMessageBookmarks(
    api,
    queriesEnabled,
    (error) => setNotice(formatApiError(error)),
  )

  const postMainMutation = usePostMainMessage(api)
  const abortBrainMutation = useAbortBrain(api)
  const openThreadMutation = useOpenThread(api)
  const closeThreadMutation = useCloseThread(api)
  const renameThreadMutation = useRenameThread(api)
  const answerDecisionMutation = useAnswerDecision(api)
  const attentionLedgerQuery = useAttentionLedger(api, queriesEnabled, deskLedgerOpen)
  const editWorldFact = useEditWorldFact(api).mutateAsync
  const [composerPrefill, setComposerPrefill] = useState<{ text: string; key: number }>()
  const composerPrefillKey = useRef(0)
  const rescueAttentionInbound = useRescueAttentionInbound(api).mutateAsync
  const attentionLedger = queriesEnabled ? attentionLedgerQuery.data : undefined
  const updateAttentionLoop = useUpdateAttentionLoop(api).mutateAsync
  const reactAttentionTouch = useReactAttentionTouch(api).mutateAsync
  const exposeAttentionTouch = useExposeAttentionTouch(api).mutateAsync
  const answerAttentionOnboarding = useAnswerAttentionOnboarding(api).mutateAsync
  const confirmAttentionOnboarding = useConfirmAttentionOnboarding(api).mutateAsync
  const updateAttentionHabit = useUpdateAttentionHabit(api).mutateAsync
  const attentionHandlers = useMemo<AttentionMessageHandlers | undefined>(() => attentionHandlersFor(attentionLedger, {
    react: (touchId, input) => reactAttentionTouch({ touchId, input }),
    expose: (touchId) => exposeAttentionTouch(touchId),
    explain: (loopId) => Effect.runPromise(api.explainAttentionLoop(loopId)),
    dropLoop: async (loopId) => { await updateAttentionLoop({ loopId, input: { action: 'drop' } }) },
    undoClose: async (loopId) => { await updateAttentionLoop({ loopId, input: { action: 'undo_close' } }) },
  }), [api, attentionLedger, exposeAttentionTouch, reactAttentionTouch, updateAttentionLoop])

  const assistantName = soulQuery.data?.name ?? defaultAssistantName
  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = connectionState === 'needsToken' ? defaultAssistantName : assistantName
  }, [assistantName, connectionState])

  const connectionError = connectionSnapshot.context.error
  useEffect(() => {
    if (connectionState === 'needsToken' && connectionError) {
      queryClient.removeQueries({ queryKey: queryKeys.meta })
      persistHostToken(null)
      setArchiveConfirm(null)
      setDeskLedgerOpen(false)
      notifications.dispose()
    }
  }, [connectionState, connectionError, notifications, queryClient])

  function submitHostToken(token: string) {
    queryClient.removeQueries({ queryKey: queryKeys.meta })
    tokenRef.current = token
    persistHostToken(token)
    connectionSend({ type: 'SUBMIT_TOKEN', token })
  }

  if (connectionState === 'needsToken') {
    return (
      <TokenGate
        error={connectionError}
        isConnecting={false}
        onSubmitToken={submitHostToken}
      />
    )
  }

  const meta = metaQuery.data
  const brief = meta?.brief ?? []
  const enabledMiniApps = meta?.enabledMiniApps ?? []
  const pendingDecisions = decisionsQuery.decisions
  const threads = threadsQuery.threads
  const archivedThreads = archivedThreadsQuery.threads
  const readReceipts = readReceiptsQuery.data ?? {}
  const brainFailures = brainFailuresQuery.data ?? {}

  const allStreamingDrafts = Object.values(streamingQuery.data ?? {})
  const streamingStepLabel = extractStreamingStepLabel(allStreamingDrafts)
  const assistantMood = !connectionSnapshot.context.connected
    ? 'resting'
    : allStreamingDrafts.length > 0
      ? 'replying'
      : postMainMutation.isPending || meta?.activeBrainMessages?.length
        ? 'thinking'
        : 'idle'
  const mainStreamingDrafts = allStreamingDrafts.filter((draft) => draft.threadId === null)
  const activeBrainMessages = meta?.activeBrainMessages ?? []
  const pendingMainSource = timelineQuery.messages.findLast(
    (message) => message.role === 'user' && activeBrainMessages.includes(message.id),
  )?.id
  const isMainBrainRunning =
    mainStreamingDrafts.length > 0
    || postMainMutation.isPending
    || Boolean(pendingMainSource)

  const activeMiniApp = enabledMiniApps.find((item) => item.id === activeMiniAppId) ?? null
  const activeMiniAppUpdate = activeMiniAppId ? (miniAppUpdatesQuery.data?.[activeMiniAppId] ?? null) : null
  const threadStreamingDrafts = activeThreadId
    ? allStreamingDrafts.filter((draft) => draft.threadId === activeThreadId)
    : []

  const connectionPresentation = connectionStatusPresentation(
    connectionState,
    connectionSnapshot.context.connected,
  )

  async function handleSendMainMessage(payload: ComposerSubmission) {
    const result = await postMainMutation.mutateAsync({
      content: payload.content,
      refs: payload.quote ? [payload.quote] : [],
    })
    return result.message.id
  }

  async function handleCreateSideChat(title?: string) {
    try {
      const created = await openThreadMutation.mutateAsync({
        expectedVersion: 0,
        ...(title ? { title } : {}),
      })
      openThread(created.id)
    } catch (error) {
      setNotice(formatApiError(error))
    }
  }

  /** Errors bubble up so the inline editor can keep the draft and stay retryable. */
  function handleRenameSideChat(thread: Thread, title: string) {
    return renameThreadMutation.mutateAsync({ threadId: thread.id, title })
  }

  const resolvedArchiveThread = archiveConfirm
    ? (threads.find((item) => item.id === archiveConfirm.thread.id) ?? archiveConfirm.thread)
    : null

  async function handleConfirmArchiveSideChat() {
    if (!resolvedArchiveThread || archiveSubmittingRef.current || closeThreadMutation.isPending) return
    archiveSubmittingRef.current = true
    setArchiveConfirm((current) => current ? { ...current, error: null } : null)
    try {
      await closeThreadMutation.mutateAsync(resolvedArchiveThread)
      discardThreadState(resolvedArchiveThread.id, true)
    } catch (error) {
      setArchiveConfirm((current) => current ? { ...current, error: formatApiError(error) } : null)
    } finally {
      archiveSubmittingRef.current = false
    }
  }

  async function handleAnswerDecision(params: {
    readonly decision: Decision
    readonly status: 'approved' | 'rejected'
    readonly answer?: JsonValue
  }) {
    await answerDecisionMutation.mutateAsync({
      decisionId: params.decision.id,
      expectedVersion: params.decision.version,
      status: params.status,
      answer: params.answer,
    })
  }

  async function handleLoadAppPreview(appId: string, version?: string): Promise<string> {
    const doc = await Effect.runPromise(api.previewMiniApp(appId, version))
    return doc.html
  }

  const focusCount = attentionLedger?.active.length ?? 0

  const showLibraryView = layoutState === 'libraryView'
  const showMainColumn = layoutState === 'mainOnly' || layoutState === 'mainWithMiniApp'
  const showThreadCanvas = layoutState === 'focusedThread'
  const activeThreadTitle = activeThread?.title
    ?.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/(\*\*|__|\*|_|\`)/g, '').trim()
  const topBarTitle = showThreadCanvas
    ? activeThreadTitle || (activeThread ? '新旁聊' : '旁聊')
    : activeMiniAppId
      ? activeMiniApp?.name ?? activeMiniAppId
      : showFocusView ? '在跟的事' : showLibraryView ? '资料库' : '主对话'

  const showMiniApp = activeMiniAppId !== null
  const closeMobileSidebar = () => workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
  function selectSearchHit(hit: ConversationSearchHit) {
    const search = hit.kind === 'message' ? { aroundSeq: hit.seq } : {}
    setSearchOpen(false)
    setSearchJumpVersion((version) => version + 1)
    if (hit.threadId === null) void router.navigate({ to: '/', search })
    else void router.navigate({ to: '/threads/$threadId', params: { threadId: hit.threadId }, search })
  }

  const sidebarProps: SidebarProps = {
    damiao: {
      streamingStepLabel,
      onOpenLedger: () => {
        closeMobileSidebar()
        setDeskLedgerOpen(true)
        if (queriesEnabled) void attentionLedgerQuery.refetch()
      },
    },
    assistantName,
    assistantMood,
    liveActivity: liveActivityQuery.data ?? null,
    layoutState,
    activeThreadId,
    activeMiniAppId,
    focusCount,
    unreadCounts,
    threads,
    archivedThreads,
    miniApps: enabledMiniApps,
    connectionTone: connectionPresentation.tone,
    connectionLabel: connectionPresentation.label,
    onSelectMain: () => { closeMobileSidebar(); openMain() },
    onSearchConversations: queriesEnabled ? () => { closeMobileSidebar(); setSearchOpen(true) } : undefined,
    onSelectFocus: () => { closeMobileSidebar(); void router.navigate({ to: '/focus' }) },
    onSelectLibrary: () => { closeMobileSidebar(); openAsset(null) },
    onSelectThread: (threadId) => { closeMobileSidebar(); openThread(threadId) },
    onCreateSideChat: handleCreateSideChat,
    onCloseSideChat: (thread) => { closeMobileSidebar(); setArchiveConfirm({ thread, error: null }) },
    onRenameSideChat: handleRenameSideChat,
    closingThread: closeThreadMutation.isPending,
    onSelectMiniApp: (appId) => { closeMobileSidebar(); openMiniApp(appId) },
    onOpenSettings: (tab) => { closeMobileSidebar(); workspaceSend({ type: 'OPEN_SETTINGS', ...(tab ? { tab } : {}) }) },
  }

  const mainTimelineNode = (
    <MainTimeline
      assistantName={assistantName}
      messages={viewingMainHistory ? mainHistory.messages : timelineQuery.messages}
      readReceipts={viewingMainHistory ? mergeReadReceiptRecords(readReceipts, Object.values(mainHistory.readReceipts)) : readReceipts}
      brainFailures={brainFailures}
      threads={allKnownThreads}
      pendingDecisions={viewingMainHistory ? [] : pendingDecisions}
      composerSession={showMainColumn ? composerSessions.get('main') : undefined}
      composerPrefill={composerPrefill}
      onComposerPrefillHandled={() => setComposerPrefill(undefined)}
      streamingDrafts={viewingMainHistory ? [] : mainStreamingDrafts}
      isBrainRunning={!viewingMainHistory && isMainBrainRunning}
      isStoppingBrain={abortBrainMutation.isPending}
      onStopBrain={() => void abortBrainMutation.mutateAsync({ threadId: null }).catch(() => {})}
      hasOlderMessages={Boolean(viewingMainHistory ? mainHistory.hasPreviousPage : timelineQuery.hasNextPage)}
      isFetchingOlder={viewingMainHistory ? mainHistory.isFetchingPreviousPage : timelineQuery.isFetchingNextPage}
      isLoading={viewingMainHistory ? mainHistory.isLoading : connectionState === 'bootstrapping' || timelineQuery.isLoading}
      onLoadOlder={viewingMainHistory ? mainHistory.fetchOlder : () => void timelineQuery.fetchNextPage()}
      history={viewingMainHistory ? mainHistory : undefined}
      jumpVersion={searchJumpVersion}
      onExitHistory={() => void router.navigate({ to: '/', search: {}, replace: true })}
      onOpenThreadById={openThread}
      assets={mainChatAssets}
      assetApi={api}
      bookmarks={messageBookmarks}
      onOpenAsset={openAsset}
      uploadImage={api.uploadImage}
      onSendMessage={handleSendMainMessage}
      onAnswerDecision={handleAnswerDecision}
      onLoadAppPreview={handleLoadAppPreview}
      attention={attentionHandlers}
    />
  )

  return (
    <div className="damiao-safe-inline relative flex h-screen w-full overflow-hidden bg-[var(--damiao-bg-canvas)] text-[var(--damiao-text-primary)] supports-[height:100dvh]:h-dvh">
      <Sidebar
        {...sidebarProps}
        className="hidden md:flex"
        collapsed={sidebarCollapsed}
        onToggleCollapsed={() => workspaceSend({ type: 'TOGGLE_SIDEBAR' })}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <Dialog.Root open={mobileSidebarOpen} onOpenChange={(open) => {
          workspaceSend({ type: open ? 'OPEN_MOBILE_SIDEBAR' : 'CLOSE_MOBILE_SIDEBAR' })
        }}>
          <TopBar
            showMobileNavigation
            title={topBarTitle}
            isSideChat={showThreadCanvas}
            sideChatBadge={activeThreadArchived ? 'archived' : activeThreadOpen ? 'open' : undefined}
            hasUnread={Boolean(unreadCounts.main || threads.some(({ id }) => unreadCounts[threadConversation(id)]))}
            connectionState={connectionState}
            connectionError={connectionError}
            showMiniAppSplitToggle={showMiniApp}
            isMiniAppSplit={isMiniAppSplit}
            appVersionSlot={showMiniApp ? setAppVersionSlot : undefined}
            appActionsSlot={showMiniApp ? setAppActionsSlot : undefined}
            renameTargetId={showThreadCanvas && activeThread && activeThreadOpen ? activeThread.id : undefined}
            editableTitle={activeThread?.title ?? ''}
            onRenameTitle={showThreadCanvas && activeThread && activeThreadOpen
              ? (title) => handleRenameSideChat(activeThread, title)
              : undefined}
            onReturnMain={showThreadCanvas || showMiniApp ? openMain : undefined}
            onToggleMiniAppSplit={() => {
              if (activeMiniAppId !== null) openMiniApp(activeMiniAppId, !isMiniAppSplit)
            }}
            onRetryConnection={() => connectionSend({ type: 'RETRY_NOW' })}
          />
          <Dialog.Portal>
            <Dialog.Backdrop className="fixed inset-0 z-40 bg-stone-800/30 transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 motion-reduce:transition-none dark:bg-black/60 md:hidden" />
            <Dialog.Popup className="fixed inset-y-0 left-0 z-50 w-[min(19rem,88vw)] outline-none transition-transform duration-200 ease-out data-[ending-style]:-translate-x-full data-[starting-style]:-translate-x-full motion-reduce:transition-none md:hidden">
              <Dialog.Title className="sr-only">工作台导航</Dialog.Title>
              <Sidebar
                {...sidebarProps}
                mobile
                onCreateSideChat={async (title) => {
                  await handleCreateSideChat(title)
                  closeMobileSidebar()
                }}
              />
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>

        <NotificationToastStack notifications={notifications} />

        {notice ? (
          <div className="flex items-center justify-between gap-3 border-b border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-notice)] px-5 py-2 text-xs text-[var(--damiao-text-secondary)] backdrop-blur-md">
            <span role="status" className="truncate">{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="关闭提示"
              className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.5} />
            </button>
          </div>
        ) : null}

        <main className="relative flex min-h-0 flex-1 overflow-hidden">
          {showFocusView ? (
            <FocusView
              api={api}
              goals={attentionLedger?.goals}
              isLoading={!queriesEnabled || attentionLedgerQuery.isLoading}
              queriesEnabled={queriesEnabled}
              brief={brief}
              onOpenThread={openThread}
              onOpenMiniApp={openMiniApp}
              attentionDesk={attentionLedger ? {
                ledger: attentionLedger,
                onUpdateLoop: (loopId, input) => updateAttentionLoop({ loopId, input }),
                onAnswerOnboarding: answerAttentionOnboarding,
                onConfirmOnboarding: confirmAttentionOnboarding,
                onUpdateHabit: (key, input) => updateAttentionHabit({ key, input }),
              } : undefined}
            />
          ) : null}

          {showLibraryView ? (
            <LibraryView
              api={api}
              queriesEnabled={queriesEnabled}
              selectedAssetId={previewAssetId}
              onSelectAsset={openAsset}
              onOpenThread={openThread}
            />
          ) : null}

          {showMainColumn ? (
            <div className={`min-w-0 flex-1 ${isMiniAppSplit ? 'hidden md:flex' : 'flex'}`}>
              {mainTimelineNode}
            </div>
          ) : null}

          {showThreadCanvas && !activeThread ? (
            <div className="flex-1 py-12 text-center text-xs text-[var(--damiao-text-muted)]">
              {threadLoadError ? (
                <>
                  <p role="alert">{formatApiError(threadLoadError)}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-3"
                    disabled={failedThreadQueries.some((query) => query.isFetching)}
                    onClick={() => {
                      for (const query of failedThreadQueries) void query.refetch()
                    }}
                  >
                    重试
                  </Button>
                </>
              ) : <p role="status">正在加载旁聊…</p>}
            </div>
          ) : null}

          {showThreadCanvas && activeThread ? (
            <ThreadPanel
              key={activeThread.id}
              api={api}
              assistantName={assistantName}
              threadId={activeThread.id}
              archived={activeThreadArchived}
              aroundSeq={aroundSeq}
              jumpVersion={searchJumpVersion}
              onExitHistory={() => void router.navigate({
                to: '/threads/$threadId', params: { threadId: activeThread.id }, search: {}, replace: true,
              })}
              composerSession={activeThreadOpen ? composerSessions.get(threadConversation(activeThread.id)) : undefined}
              readReceipts={readReceipts}
              pendingDecisions={pendingDecisions}
              streamingDrafts={threadStreamingDrafts}
              activeBrainMessages={activeBrainMessages}
              isStoppingBrain={abortBrainMutation.isPending}
              onStopBrain={() =>
                void abortBrainMutation.mutateAsync({ threadId: activeThread.id }).catch(() => {})
              }
              onOpenThread={openThread}
              onOpenAsset={openAsset}
              bookmarks={messageBookmarks}
              onAnswerDecision={handleAnswerDecision}
              onLoadAppPreview={handleLoadAppPreview}
            />
          ) : null}

          {showMiniApp ? (
            <div
              className={
                isMiniAppSplit
                  ? 'w-full min-w-0 shrink-0 md:w-[480px] md:max-w-[48vw] md:border-l md:border-[var(--damiao-border-hairline)]'
                  : 'min-w-0 flex-1'
              }
            >
              {queriesEnabled ? (
                <MiniAppHost
                  key={activeMiniAppId}
                  api={api}
                  appId={activeMiniAppId}
                  summary={activeMiniApp}
                  updateNotice={activeMiniAppUpdate}
                  versionSlot={appVersionSlot}
                  actionsSlot={appActionsSlot}
                />
              ) : (
                <p role="status" className="py-12 text-center text-xs text-[var(--damiao-text-muted)]">正在加载小应用…</p>
              )}
            </div>
          ) : null}
        </main>
      </div>

      <ConversationSearchDialog
        api={api}
        currentThreadId={activeThreadId ?? (showMainColumn ? null : undefined)}
        open={queriesEnabled && searchOpen}
        onOpenChange={setSearchOpen}
        onSelect={selectSearchHit}
      />

      <DeskLedger
        open={deskLedgerOpen}
        onOpenChange={setDeskLedgerOpen}
        ledger={attentionLedger}
        ledgerError={queriesEnabled && attentionLedgerQuery.isError ? formatApiError(attentionLedgerQuery.error) : null}
        onRetryLedger={() => void attentionLedgerQuery.refetch()}
        ledgerRetrying={attentionLedgerQuery.isFetching}
        onChat={(item) => {
          openMain()
          const summary = item.summary.trim()
          setComposerPrefill({ text: `关于「${item.title}」${summary ? `（${summary}）` : ''}：`, key: ++composerPrefillKey.current })
        }}
        onEditFact={(id, input) => editWorldFact({ id, input })}
        onFeedback={(loopId, action) => updateAttentionLoop({ loopId, input: { action, from: 'candidate' } })}
        onRescue={rescueAttentionInbound}
      />

      <ArchiveSideChatDialog
        thread={resolvedArchiveThread}
        submitting={closeThreadMutation.isPending}
        error={archiveConfirm?.error ?? null}
        onCancel={() => setArchiveConfirm(null)}
        onConfirm={() => void handleConfirmArchiveSideChat()}
      />

      <SettingsDialog
        open={workspaceSnapshot.matches({ overlay: 'settingsModal' })}
        assistantName={assistantName}
        activeTab={workspaceSnapshot.context.settingsTab}
        api={api}
        connectionState={connectionState}
        cursorSeq={connectionSnapshot.context.cursorSeq}
        hasToken={Boolean(connectionSnapshot.context.token)}
        effectiveBrainModel={meta?.effectiveBrainModel ?? null}
        notifications={notifications}
        onOpenChange={(open) => {
          if (!open) workspaceSend({ type: 'CLOSE_OVERLAY' })
        }}
        onSelectTab={(tab) => workspaceSend({ type: 'SELECT_SETTINGS_TAB', tab })}
        onUpdateToken={(token) => {
          submitHostToken(token)
          workspaceSend({ type: 'CLOSE_OVERLAY' })
        }}
        onClearToken={() => {
          tokenRef.current = null
          persistHostToken(null)
          setArchiveConfirm(null)
          setDeskLedgerOpen(false)
          setSearchOpen(false)
          connectionSend({ type: 'CLEAR_TOKEN' })
          composerSessions.dispose()
          unread.dispose()
          notifications.dispose()
          queryClient.clear()
          workspaceSend({ type: 'CLOSE_OVERLAY' })
        }}
        onForceResync={() => {
          connectionSend({ type: 'FORCE_RESYNC' })
          workspaceSend({ type: 'CLOSE_OVERLAY' })
        }}
      />
    </div>
  )
}
