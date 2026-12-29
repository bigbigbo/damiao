import { Dialog } from '@base-ui/react/dialog'
import {
  defaultAssistantName,
  type CapabilitySuggestionRef,
  type ClientRequestId,
  type ConversationSearchHit,
  type Decision,
  type JsonValue,
  type MessageId,
  type ThreadId,
  type Thread,
} from '@damiao/contracts'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import { Link, useRouter, useRouterState } from '@tanstack/react-router'
import { useActor } from '@xstate/react'
import { Effect } from 'effect'
import { X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type FocusEvent } from 'react'
import { ArchiveSideChatDialog } from './components/ArchiveSideChatDialog.js'
import { ChatAmbientField } from './components/ChatAmbientField.js'
import { ConversationSearchDialog } from './components/ConversationSearchDialog.js'
import { FocusView } from './components/FocusView.js'
import { LibraryView } from './components/LibraryView.js'
import { MainTimeline } from './components/MainTimeline.js'
import { MiniAppHost } from './components/MiniAppHost.js'
import { NotificationToastStack } from './components/NotificationToastStack.js'
import { isOpenSchedule, scheduleNeedsAttention } from './components/ScheduleSection.js'
import { SchedulesView } from './components/SchedulesView.js'
import { SettingsDialog } from './components/SettingsDialog.js'
import { Sidebar, type SidebarProps } from './components/Sidebar.js'
import { ThreadPanel } from './components/ThreadPanel.js'
import { TokenGate } from './components/TokenGate.js'
import { TopBar } from './components/TopBar.js'
import { Button } from './components/ui/button.js'
import type { ComposerSubmission } from './components/Composer.js'
import { useDisposeOnUnmount } from './hooks/useDisposeOnUnmount.js'
import { useProactivePresence } from './hooks/useProactivePresence.js'
import { useWorkspaceConnection } from './hooks/useWorkspaceConnection.js'
import { createComposerSessions, prefillEmptyComposer } from './machines/composerSessions.js'
import { workspaceMachine } from './machines/workspaceMachine.js'
import { useOnboarding, useOnboardingActions } from './queries/onboarding.js'
import {
  useAbortBrain,
  useAnswerDecision,
  useArchivedThreads,
  useAssistantSoul,
  useBrainFailures,
  useBrainModelSettings,
  useChatAssets,
  useConversationHistory,
  useLiveActivity,
  useMessageBookmarks,
  useMiniAppUpdates,
  useOpenThread,
  useCloseThread,
  usePendingDecisions,
  useTimelineProposalCards,
  useRetryDecisionExecution,
  useProposalHerdrRuntime,
  useProactiveFactCandidates,
  usePostMainMessage,
  useReadReceipts,
  useRenameThread,
  useReopenThread,
  useSchedules,
  useStreamingDrafts,
  useThreadMessages,
  useThreads,
  useTimelineMessages,
  useWorkspaceMeta,
} from './queries/hooks.js'
import { mergeReadReceiptRecords } from './queries/conversationProjection.js'
import { draftsWithoutReplies, isConversationRunning } from './queries/activityProjection.js'
import { threadReplyMutationKey } from './queries/keys.js'
import { useProviderAuthRuntime } from './queries/providerAuth.js'
import { selectKnownThreads } from './queries/threadProjection.js'
import { getWorkspaceCanvas } from './router.js'
import { createConversationNotifications, isConversationForeground } from './services/conversationNotifications.js'
import { threadConversation } from './services/conversationStorage.js'
import { createConversationUnread } from './services/conversationUnread.js'
import { formatApiError } from './services/errors.js'
import { createClientRequestId } from './services/api.js'
import { startDocumentTitleMarquee } from './services/titleMarquee.js'
import { createAuraSpriteTracker } from './lib/auraSpriteTracker.js'
import { resolveChatAmbientMode } from './tea/chatAmbient.js'
import type { ReceiptNavigation } from './tea/onboarding.js'
import { selectSettingsNavigation, type SettingsNavigation } from './tea/settingsNavigation.js'
import {
  initialWorkspaceState, isSearchShortcut, selectArchiveThread, selectBrainActivity, selectCanvas, selectConnectionStatus,
  selectMessageDestination, selectQueriesEnabled, selectSearchDestination, selectThreadCanvas, selectUnreadTotal,
  selectVisibleConversation, selectWorkspaceHeader, updateWorkspace,
} from './tea/workspace.js'

const SIDEBAR_STORAGE_KEY = 'damiao.sidebar-collapsed'
const DESKTOP_MEDIA = '(min-width: 48rem)'

function subscribeDesktop(onChange: () => void) {
  const media = window.matchMedia?.(DESKTOP_MEDIA)
  if (!media) return () => {}
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

function getDesktopSnapshot() { return window.matchMedia?.(DESKTOP_MEDIA).matches ?? false }
function getServerDesktopSnapshot() { return false }

function composerAt(target: EventTarget | null) {
  return target instanceof Element ? target.closest('.damiao-composer-shell') : null
}

export function App() {
  const queryClient = useQueryClient()
  const router = useRouter()
  const canvas = useRouterState({ select: getWorkspaceCanvas, structuralSharing: true })
  const route = useMemo(() => selectCanvas(canvas), [canvas])
  const {
    layoutState, activeThreadId, aroundSeq, activeMiniAppId, isMiniAppSplit, previewAssetId,
    showFocusView, showSchedulesView, showLibraryView, showMainColumn, showThreadCanvas,
  } = route
  const openMain = useCallback(() => void router.navigate({ to: '/', search: {} }), [router])
  const openSchedules = useCallback(() => void router.navigate({ to: '/schedules' }), [router])
  const openThread = useCallback((threadId: ThreadId) => {
    void router.navigate({ to: '/threads/$threadId', params: { threadId } })
  }, [router])
  const openAsset = useCallback((assetId: string | null) => {
    void router.navigate({ to: '/library', search: assetId ? { assetId } : {} })
  }, [router])
  function openMiniApp(appId: string, split = isMiniAppSplit) {
    void router.navigate({ to: '/apps/$appId', params: { appId }, search: split ? { split: 1 } : {} })
  }
  const [state, dispatch] = useReducer(updateWorkspace, initialWorkspaceState)
  const [composerFocus, setComposerFocus] = useState<{ conversation: ReturnType<typeof selectVisibleConversation>; focused: boolean }>({
    conversation: null, focused: false,
  })
  const desktop = useSyncExternalStore(subscribeDesktop, getDesktopSnapshot, getServerDesktopSnapshot)
  const { notice, archiveConfirm, searchOpen, searchJumpVersion } = state
  const setNotice = (text: string | null) => dispatch({ type: 'notice', text })
  const setSearchOpen = (open: boolean) => dispatch({ type: 'searchOpen', open })
  const archiveSubmittingRef = useRef(false)
  const jumpAbortRef = useRef<AbortController | null>(null)
  const [appVersionSlot, setAppVersionSlot] = useState<HTMLDivElement | null>(null)
  const [appActionsSlot, setAppActionsSlot] = useState<HTMLDivElement | null>(null)

  const initialSidebarCollapsed = useMemo(() => {
    try { return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true' } catch { return false }
  }, [])
  const [workspaceSnapshot, workspaceSend] = useActor(workspaceMachine, { input: { sidebarCollapsed: initialSidebarCollapsed } })
  const { sidebarCollapsed, mobileSidebarOpen } = workspaceSnapshot.context
  const [composerSessions] = useState(createComposerSessions)
  const [auraSpriteTracker] = useState(createAuraSpriteTracker)
  const [unread] = useState(createConversationUnread)
  const [notifications] = useState(() => createConversationNotifications((threadId) => {
    workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
    workspaceSend({ type: 'CLOSE_OVERLAY' })
    if (threadId) openThread(threadId)
    else openMain()
  }))
  const unreadCounts = useSyncExternalStore(unread.subscribe, unread.getSnapshot, unread.getSnapshot)
  const unreadDividers = useSyncExternalStore(unread.subscribeDividers, unread.getDividersSnapshot, unread.getDividersSnapshot)

  useDisposeOnUnmount(composerSessions)
  useDisposeOnUnmount(unread)
  useDisposeOnUnmount(notifications)

  const reopenThreadState = useCallback((threadId: ThreadId, through?: number) => {
    const key = threadConversation(threadId)
    unread.reopen(key, through)
    notifications.reopen(key)
  }, [notifications, unread])

  const handleThreadClosed = useCallback((threadId: ThreadId, version: number, previous?: Thread) => {
    if (previous && (previous.status === 'closed' || previous.version > version)) return
    const key = threadConversation(threadId)
    unread.dismiss(key)
    notifications.discard(key)
    composerSessions.discard(key)
    dispatch({ type: 'archiveClosed', id: threadId })
    const current = getWorkspaceCanvas(router.state)
    if (previous?.status === 'open' && current.layout === 'focusedThread' && current.threadId === threadId && current.aroundSeq === undefined) {
      void router.navigate({ to: '/', replace: true })
    }
  }, [composerSessions, notifications, router, unread])

  useEffect(() => {
    try { window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarCollapsed)) } catch { return }
  }, [sidebarCollapsed])

  useEffect(() => {
    if (!mobileSidebarOpen) return
    const desktop = window.matchMedia(DESKTOP_MEDIA)
    const closeOnDesktop = () => {
      if (desktop.matches) workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
    }
    desktop.addEventListener('change', closeOnDesktop)
    return () => desktop.removeEventListener('change', closeOnDesktop)
  }, [mobileSidebarOpen, workspaceSend])

  const connection = useWorkspaceConnection(unread, notifications, handleThreadClosed, reopenThreadState)
  const { api, context, state: connectionState, send: connectionSend } = connection
  const clearCapabilitySuggestions = () => workspaceSend({ type: 'CLEAR_CAPABILITY_SUGGESTIONS' })
  const submitHostToken = (token: string) => {
    clearCapabilitySuggestions()
    connection.submitToken(token)
  }
  const presence = useProactivePresence(api, connectionState === 'streaming' && context.connected)
  const metaQuery = useWorkspaceMeta()
  const queriesEnabled = selectQueriesEnabled(connectionState, metaQuery.data)
  useEffect(() => {
    if (!queriesEnabled) return
    function openSearchOnShortcut(event: KeyboardEvent) {
      if (!isSearchShortcut(event)) return
      event.preventDefault()
      workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
      dispatch({ type: 'searchOpen', open: true })
    }
    window.addEventListener('keydown', openSearchOnShortcut)
    return () => window.removeEventListener('keydown', openSearchOnShortcut)
  }, [queriesEnabled, workspaceSend])
  useEffect(() => {
    if (layoutState === 'focusView' && queriesEnabled) return
    jumpAbortRef.current?.abort()
    jumpAbortRef.current = null
  }, [layoutState, queriesEnabled])
  useEffect(() => () => {
    jumpAbortRef.current?.abort()
    jumpAbortRef.current = null
  }, [])
  const soulQuery = useAssistantSoul(api, queriesEnabled)
  const liveActivityQuery = useLiveActivity(api, queriesEnabled)
  const schedules = useSchedules(api, queriesEnabled)
  const scheduleItems = queriesEnabled ? schedules.data?.items : undefined
  const timelineQuery = useTimelineMessages(api, queriesEnabled)
  const mainAroundSeq = queriesEnabled && layoutState === 'mainOnly' ? aroundSeq : undefined
  const mainHistory = useConversationHistory(api, null, mainAroundSeq)
  const viewingMainHistory = mainAroundSeq !== undefined
  const factCandidates = useProactiveFactCandidates(api, queriesEnabled, timelineQuery.messages,
    viewingMainHistory ? mainHistory.messages : undefined)
  const proposalCards = useTimelineProposalCards(api, viewingMainHistory ? mainHistory.messages : timelineQuery.messages, queriesEnabled)
  const retryDecisionExecution = useRetryDecisionExecution(api)
  const proposalHerdr = useProposalHerdrRuntime(api, queriesEnabled && !viewingMainHistory
    && proposalCards.some((decision) => decision.kind === 'orchestration_setup' && decision.status === 'pending'))
  const decisionsQuery = usePendingDecisions(api, queriesEnabled)
  const threadsQuery = useThreads(api, queriesEnabled)
  const archivedThreadsQuery = useArchivedThreads(api, queriesEnabled)
  const allKnownThreads = useMemo(() => {
    return selectKnownThreads(threadsQuery.threads, archivedThreadsQuery.threads)
  }, [threadsQuery.threads, archivedThreadsQuery.threads])
  const listedThread = allKnownThreads.find(({ id }) => id === activeThreadId)
  // Watch the detail for reply activity, also covering permalinks outside the two capped lists.
  const threadDetail = useThreadMessages(api, queriesEnabled ? activeThreadId : null)
  const isPostingThread = useIsMutating({ mutationKey: threadReplyMutationKey(activeThreadId) }) > 0
  const {
    activeThread, activeThreadOpen, activeThreadArchived, missingThread, failedThreadQueries, threadLoadError,
  } = selectThreadCanvas(route, queriesEnabled, listedThread, threadDetail, threadsQuery, archivedThreadsQuery)
  useEffect(() => {
    if (!missingThread) return
    dispatch({ type: 'notice', text: '找不到这条旁聊，已返回主对话。' })
    void router.navigate({ to: '/', replace: true })
  }, [missingThread, router])
  useLayoutEffect(() => {
    if (!queriesEnabled) return
    for (const thread of allKnownThreads) {
      if (thread.status === 'open') reopenThreadState(thread.id)
      else {
        const key = threadConversation(thread.id)
        unread.dismiss(key)
        notifications.discard(key)
      }
    }
  }, [allKnownThreads, notifications, queriesEnabled, reopenThreadState, unread])
  useLayoutEffect(() => {
    const desktop = window.matchMedia(DESKTOP_MEDIA)
    function updateReadConversation() {
      const visible = selectVisibleConversation(route, activeThreadOpen, queriesEnabled, desktop.matches)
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
  }, [route, activeThreadOpen, notifications, queriesEnabled, unread])
  const streamingQuery = useStreamingDrafts()
  const onboarding = useOnboarding()
  const onboardingActions = useOnboardingActions(api)
  const miniAppUpdatesQuery = useMiniAppUpdates()
  const readReceiptsQuery = useReadReceipts()
  const brainFailuresQuery = useBrainFailures()
  const brainModelQuery = useBrainModelSettings(api, queriesEnabled)
  const providerRuntime = useProviderAuthRuntime(api, queriesEnabled)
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
  const closeThreadMutation = useCloseThread(api, handleThreadClosed)
  const reopenThreadMutation = useReopenThread(api, reopenThreadState)
  const renameThreadMutation = useRenameThread(api)
  const answerDecisionMutation = useAnswerDecision(api)

  const assistantName = soulQuery.data?.name ?? defaultAssistantName
  const openUnreadTotal = selectUnreadTotal(threadsQuery.threads, unreadCounts)

  useEffect(() => {
    if (typeof document === 'undefined') return
    const baseTitle = connectionState === 'needsToken' ? defaultAssistantName : assistantName
    const unreadCount = connectionState === 'needsToken' ? 0 : openUnreadTotal
    const media = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null
    let stop = startDocumentTitleMarquee({
      baseTitle,
      unreadCount,
      reducedMotion: Boolean(media?.matches),
    })
    if (!media) return stop
    const onMotionChange = (event: MediaQueryListEvent) => {
      stop()
      stop = startDocumentTitleMarquee({
        baseTitle,
        unreadCount,
        reducedMotion: event.matches,
      })
    }
    media.addEventListener('change', onMotionChange)
    return () => {
      media.removeEventListener('change', onMotionChange)
      stop()
    }
  }, [assistantName, connectionState, openUnreadTotal])

  const connectionError = context.error
  useEffect(() => {
    if (connectionState === 'needsToken' && connectionError) {
      connection.discardRejectedToken()
      dispatch({ type: 'authRejected' })
      notifications.dispose()
    }
  }, [connectionState, connectionError, notifications, connection.discardRejectedToken])

  useEffect(() => () => auraSpriteTracker.dispose(), [auraSpriteTracker])

  const visibleConversation = selectVisibleConversation(route, activeThreadOpen, queriesEnabled, desktop)
  if (composerFocus.conversation !== visibleConversation) setComposerFocus({ conversation: visibleConversation, focused: false })

  if (connectionState === 'exchangingPair') return <main className="p-6" role="status">正在与本地 Daemon 配对…</main>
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
  const effectiveBrainModel = connectionState === 'bootstrapping'
    ? null : brainModelQuery.data?.effectiveBrainModel ?? meta?.effectiveBrainModel ?? null
  const modelReady = effectiveBrainModel?.modelReady === true
  const isIcebreakerRunning = onboarding.summary?.status === 'icebreaker_generating' || Boolean(onboarding.icebreakerSlot)
  const isWaitingToWake = onboarding.summary?.status === 'pending' || onboarding.summary?.status === 'icebreaker_failed'
  const brainModels = brainModelQuery.data?.models
  const openModelSettings = () => workspaceSend({ type: 'OPEN_SETTINGS', tab: 'model' })
  const brief = meta?.brief ?? []
  const enabledMiniApps = meta?.enabledMiniApps ?? []
  const pendingDecisions = decisionsQuery.decisions
  const threads = allKnownThreads.filter(({ status }) => status === 'open')
  const readReceipts = readReceiptsQuery.data ?? {}
  const brainFailures = brainFailuresQuery.data ?? {}
  const activeBrainMessages = meta?.activeBrainMessages ?? []
  const liveBrainQueue = context.connected ? meta?.brainQueue : undefined
  const {
    streamingStepLabel, assistantMood, mainStreamingDrafts, isMainBrainRunning, runningMain, runningThreadIds, threadStreamingDrafts,
  } = selectBrainActivity({
    connected: context.connected, posting: postMainMutation.isPending, drafts: streamingQuery.data ?? {},
    activeMessages: activeBrainMessages, brainQueue: liveBrainQueue, timeline: timelineQuery.messages, activeThreadId,
  })
  const { activeMiniApp, activeMiniAppUpdate, topBarTitle } = selectWorkspaceHeader(route, activeThread, enabledMiniApps, miniAppUpdatesQuery.data)
  const connectionPresentation = selectConnectionStatus(connectionState, context.connected)
  const threadMessages = threadDetail.messages
  const isThreadRunning = visibleConversation !== null && activeThreadId !== null
    && isConversationRunning({
      threadId: activeThreadId,
      brainQueue: liveBrainQueue,
      posting: isPostingThread,
      drafts: draftsWithoutReplies(threadStreamingDrafts, threadMessages),
      messages: threadMessages,
      activeMessages: activeBrainMessages,
    })
  const ambientMode = resolveChatAmbientMode({
    isRunning: visibleConversation === 'main' ? isMainBrainRunning
      : showThreadCanvas ? isThreadRunning
        : !showMainColumn && (assistantMood === 'replying' || assistantMood === 'thinking'),
    isFocused: visibleConversation !== null && composerFocus.conversation === visibleConversation && composerFocus.focused,
  })

  function handleComposerFocus(event: FocusEvent<HTMLDivElement>) {
    const from = composerAt(event.relatedTarget)
    const to = composerAt(event.target)
    if (visibleConversation && to && from !== to && event.currentTarget.contains(to)) {
      setComposerFocus({ conversation: visibleConversation, focused: true })
      auraSpriteTracker.focusCenter(event.target)
    }
  }

  function handleComposerBlur(event: FocusEvent<HTMLDivElement>) {
    const from = composerAt(event.target)
    if (from && event.currentTarget.contains(from) && from !== composerAt(event.relatedTarget)) {
      setComposerFocus({ conversation: visibleConversation, focused: false })
      auraSpriteTracker.clearTyping()
    }
  }

  async function handleSendMainMessage(payload: ComposerSubmission) {
    if (!modelReady) throw new Error('请先连接模型，再发送消息。')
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

  const resolvedArchiveThread = selectArchiveThread(state, threads)

  async function handleConfirmArchiveSideChat() {
    if (!resolvedArchiveThread || archiveSubmittingRef.current || closeThreadMutation.isPending) return
    archiveSubmittingRef.current = true
    dispatch({ type: 'archiveFeedback', error: null })
    try {
      await closeThreadMutation.mutateAsync(resolvedArchiveThread)
      dispatch({ type: 'archiveClosed', id: resolvedArchiveThread.id })
    } catch (error) {
      dispatch({ type: 'archiveFeedback', error: formatApiError(error) })
    } finally {
      archiveSubmittingRef.current = false
    }
  }

  async function handleAnswerDecision(params: {
    readonly decision: Decision
    readonly status: 'approved' | 'rejected'
    readonly answer?: JsonValue
    readonly clientRequestId?: ClientRequestId
  }) {
    await answerDecisionMutation.mutateAsync({
      decisionId: params.decision.id,
      clientRequestId: params.clientRequestId ?? createClientRequestId(),
      expectedVersion: params.decision.version,
      status: params.status,
      answer: params.answer,
    })
  }

  async function handleLoadAppPreview(appId: string, version?: string): Promise<string> {
    const doc = await Effect.runPromise(api.previewMiniApp(appId, version))
    return doc.html
  }

  const showMiniApp = activeMiniAppId !== null
  const openMainWithPrompt = (prompt: string) => {
    prefillEmptyComposer(composerSessions.get('main'), prompt)
    openMain()
  }
  const openSettings = (navigation: SettingsNavigation) =>
    workspaceSend({ type: 'OPEN_SETTINGS', ...selectSettingsNavigation(navigation) })
  const hideSuggestion = (messageId: MessageId) => workspaceSend({ type: 'HIDE_CAPABILITY_SUGGESTION', messageId })
  const openSuggestionSettings = (id: MessageId, suggestion: CapabilitySuggestionRef) => {
    hideSuggestion(id)
    openSettings({
      type: 'capabilitySuggestion', tab: suggestion.targetTab,
      ...(suggestion.focusConnectorId !== undefined ? { focusConnectorId: suggestion.focusConnectorId } : {}),
    })
  }
  const closeMobileSidebar = () => workspaceSend({ type: 'CLOSE_MOBILE_SIDEBAR' })
  const selectFocus = () => { closeMobileSidebar(); void router.navigate({ to: '/focus' }) }
  const selectSchedules = () => { closeMobileSidebar(); openSchedules() }
  const viewActionReceipt = (destination: ReceiptNavigation) =>
    destination === 'focus' ? selectFocus() : selectSchedules()
  function selectSearchHit(hit: ConversationSearchHit) {
    dispatch({ type: 'searchJump' })
    void router.navigate(selectSearchDestination(hit))
  }
  async function jumpToMainMessage(messageId: MessageId) {
    jumpAbortRef.current?.abort()
    const controller = new AbortController()
    jumpAbortRef.current = controller
    try {
      const page = await Effect.runPromise(api.getMessages({ aroundMessageId: messageId, limit: 1 }, controller.signal))
      if (controller.signal.aborted || jumpAbortRef.current !== controller) return
      const anchor = page.messages.find(({ id }) => id === messageId)
      if (!anchor) {
        setNotice('找不到这条原消息。')
        return
      }
      dispatch({ type: 'searchJump' })
      await router.navigate(selectMessageDestination(null, anchor.seq))
    } catch (error) {
      if (controller.signal.aborted || jumpAbortRef.current !== controller) return
      setNotice(formatApiError(error))
    } finally {
      if (jumpAbortRef.current === controller) jumpAbortRef.current = null
    }
  }

  const sidebarProps: SidebarProps = {
    streamingStepLabel: isIcebreakerRunning ? '正在生成初次问候…' : streamingStepLabel,
    assistantName,
    assistantMood: isIcebreakerRunning ? 'replying' : assistantMood,
    modelReady: modelReady && !isWaitingToWake,
    receiptHighlights: onboarding.navigationHighlights,
    liveActivity: liveActivityQuery.data ?? null,
    layoutState,
    activeThreadId,
    activeMiniAppId,
    runningMain: context.connected && runningMain,
    runningThreadIds: context.connected ? runningThreadIds : undefined,
    unreadCounts,
    openScheduleCount: scheduleItems?.filter(isOpenSchedule).length,
    hasScheduleAttention: scheduleItems?.some(scheduleNeedsAttention),
    threads,
    miniApps: enabledMiniApps,
    connectionTone: connectionPresentation.tone,
    connectionLabel: connectionPresentation.label,
    onSelectMain: () => { closeMobileSidebar(); openMain() },
    onSelectFocus: selectFocus,
    onSelectSchedules: selectSchedules,
    onSelectLibrary: () => { closeMobileSidebar(); openAsset(null) },
    onSelectThread: (threadId) => { closeMobileSidebar(); openThread(threadId) },
    onCreateSideChat: handleCreateSideChat,
    onCloseSideChat: (thread) => { closeMobileSidebar(); dispatch({ type: 'archiveSelected', thread }) },
    onRenameSideChat: handleRenameSideChat,
    closingThread: closeThreadMutation.isPending,
    onSelectMiniApp: (appId) => { closeMobileSidebar(); openMiniApp(appId) },
    onOpenSettings: (tab) => { closeMobileSidebar(); workspaceSend({ type: 'OPEN_SETTINGS', ...(tab ? { tab } : {}) }) },
  }

  const mainTimelineNode = (
    <MainTimeline
      assistantName={assistantName}
      effectiveBrainModel={effectiveBrainModel}
      providerRuntime={providerRuntime}
      brainModels={brainModels}
      onOpenModelSettings={openModelSettings}
      settingsOpen={workspaceSnapshot.matches({ overlay: 'settingsModal' })}
      onboarding={onboarding}
      capabilitySuggestions={{
        available: context.connected && !onboarding.capabilitySuggestionsSuspended,
        hidden: workspaceSnapshot.context.hiddenCapabilitySuggestions, onSkip: hideSuggestion, onSettings: openSuggestionSettings,
        onDecline: (category) => onboardingActions.decline(category, onboarding.workspaceGeneration),
      }}
      actionReceipts={[...Object.values(onboarding.actionReceipts), ...(viewingMainHistory ? mainHistory : timelineQuery).actionReceipts]
        .filter((receipt) => receipt.threadId === null)}
      onViewActionReceipt={viewActionReceipt}
      onOnboardingAction={(action, rendered) => { void onboardingActions.execute(action, rendered).catch((error) => setNotice(formatApiError(error))) }}
      onOnboardingError={(error) => setNotice(formatApiError(error))}
      onOnboardingStep={(step) => workspaceSend({ type: 'OPEN_SETTINGS',
        tab: step === 'persona' ? 'soul' : step === 'orchestration' ? 'herdr' : 'model' })}
      messages={viewingMainHistory ? mainHistory.messages : timelineQuery.messages}
      factCandidates={factCandidates}
      unreadDividerAfterSeq={viewingMainHistory ? undefined : unreadDividers.main}
      readReceipts={viewingMainHistory ? mergeReadReceiptRecords(readReceipts, Object.values(mainHistory.readReceipts)) : readReceipts}
      brainFailures={brainFailures}
      threads={allKnownThreads}
      pendingDecisions={viewingMainHistory ? [] : pendingDecisions}
      proposalCards={proposalCards}
      proposalActions={{ herdr: proposalHerdr, onRetry: (decision, input) =>
        retryDecisionExecution.mutateAsync({ ...input, decisionId: decision.id }) }}
      composerSession={showMainColumn ? composerSessions.get('main') : undefined}
      presence={presence}
      streamingDrafts={viewingMainHistory ? [] : mainStreamingDrafts}
      brainQueue={context.connected ? meta?.brainQueue : undefined}
      steerBrain={api.steerBrain}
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
    />
  )

  return (
    <div
      data-sidebar-collapsed={sidebarCollapsed}
      data-workspace-notice={Boolean(notice)}
      data-single-conversation={showThreadCanvas || (showMainColumn && !showMiniApp)}
      onFocusCapture={handleComposerFocus}
      onBlurCapture={handleComposerBlur}
      onInputCapture={(event) => auraSpriteTracker.track(event.target, { typing: true })}
      onKeyUpCapture={(event) => auraSpriteTracker.track(event.target, { typing: false })}
      onClickCapture={(event) => auraSpriteTracker.track(event.target, { typing: false })}
      className="damiao-workspace damiao-safe-inline relative isolate flex h-screen w-full overflow-hidden bg-[var(--damiao-bg-canvas)] text-[var(--damiao-text-primary)] supports-[height:100dvh]:h-dvh"
    >
      <div className="damiao-titlebar-drag" aria-hidden="true" />
      <ChatAmbientField mode={ambientMode} fieldRef={auraSpriteTracker.attach} />
      <Sidebar
        {...sidebarProps}
        className="damiao-sidebar-island hidden md:flex"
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
            hasUnread={openUnreadTotal > 0}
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
            onSearchConversations={queriesEnabled ? () => setSearchOpen(true) : undefined}
            onReturnMain={showThreadCanvas || showMiniApp ? openMain : undefined}
            onToggleMiniAppSplit={() => {
              if (activeMiniAppId !== null) openMiniApp(activeMiniAppId, !isMiniAppSplit)
            }}
            onRetryConnection={() => connectionSend({ type: 'RETRY_NOW' })}
          />
          <Dialog.Portal>
            <Dialog.Backdrop className="fixed inset-0 z-40 bg-stone-800/30 transition-opacity duration-200 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 motion-reduce:transition-none dark:bg-black/60 md:hidden" />
            <Dialog.Popup className="damiao-sidebar-drawer fixed z-50 w-[min(19rem,88vw)] outline-none transition-transform duration-200 ease-out data-[ending-style]:-translate-x-[calc(100%+var(--damiao-drawer-inset))] data-[starting-style]:-translate-x-[calc(100%+var(--damiao-drawer-inset))] motion-reduce:transition-none md:hidden">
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
          <div className="damiao-workspace-notice damiao-chrome-glass z-20 flex items-center justify-between gap-3 rounded-xl px-3 text-xs text-[var(--damiao-text-secondary)]">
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
              queriesEnabled={queriesEnabled}
              brief={brief}
              onOpenThread={openThread}
              onOpenMiniApp={openMiniApp}
              onJumpToMessage={(messageId) => void jumpToMainMessage(messageId)}
              onStartTodo={() => openMainWithPrompt('帮我记下一件正在跟的事：')}
              onOpenSensorSettings={() => openSettings({ type: 'tabSelected', tab: 'sensors' })}
            />
          ) : null}

          {showSchedulesView ? (
            <SchedulesView api={api} queriesEnabled={queriesEnabled} schedules={schedules}
              onStartReminder={() => openMainWithPrompt('请提醒我：')} />
          ) : null}

          {showLibraryView ? (
            <LibraryView
              api={api}
              queriesEnabled={queriesEnabled}
              selectedAssetId={previewAssetId}
              onSelectAsset={openAsset}
              onOpenThread={openThread}
              onStartArtifact={() => openMainWithPrompt('请帮我生成一份可保存到资料库的产出，主题是：')}
            />
          ) : null}

          {showMainColumn ? (
            <div className={`min-w-0 flex-1 ${isMiniAppSplit ? 'hidden md:flex' : 'flex'}`}>
              {mainTimelineNode}
            </div>
          ) : null}

          {showThreadCanvas && !activeThread ? (
            <div className="damiao-page-scroll flex-1 overflow-y-auto text-center text-xs text-[var(--damiao-text-muted)]">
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
              effectiveBrainModel={effectiveBrainModel}
              providerRuntime={providerRuntime}
              brainModels={brainModels}
              onOpenModelSettings={openModelSettings}
              onViewActionReceipt={viewActionReceipt}
              threadId={activeThread.id}
              unreadDividerAfterSeq={aroundSeq !== undefined ? undefined : unreadDividers[threadConversation(activeThread.id)]}
              listedThread={activeThread}
              onReopenThread={reopenThreadMutation.mutateAsync}
              returnToMainLink={<Link to="/" search={{}} className="mt-2 inline-block text-[var(--damiao-text-secondary)] underline underline-offset-4">
                返回主对话
              </Link>}
              aroundSeq={aroundSeq}
              jumpVersion={searchJumpVersion}
              onExitHistory={() => {
                const current = getWorkspaceCanvas(router.state)
                if (current.layout === 'focusedThread' && current.threadId === activeThread.id && current.aroundSeq === aroundSeq) {
                  void router.navigate({
                    to: '/threads/$threadId', params: { threadId: activeThread.id }, search: {}, replace: true,
                  })
                }
              }}
              composerSession={activeThreadOpen ? composerSessions.get(threadConversation(activeThread.id)) : undefined}
              readReceipts={readReceipts}
              brainFailures={brainFailures}
              pendingDecisions={pendingDecisions}
              streamingDrafts={threadStreamingDrafts}
              activeBrainMessages={activeBrainMessages}
              brainQueue={context.connected ? meta?.brainQueue : undefined}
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
              className={`damiao-miniapp-pane ${
                isMiniAppSplit
                  ? 'damiao-miniapp-split w-full min-w-0 shrink-0'
                  : 'min-w-0 flex-1'
              }`}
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

      <ArchiveSideChatDialog
        thread={resolvedArchiveThread}
        submitting={closeThreadMutation.isPending}
        error={archiveConfirm?.error ?? null}
        onCancel={() => dispatch({ type: 'archiveSelected', thread: null })}
        onConfirm={() => void handleConfirmArchiveSideChat()}
      />

      <SettingsDialog
        open={workspaceSnapshot.matches({ overlay: 'settingsModal' })}
        assistantName={assistantName}
        activeTab={workspaceSnapshot.context.settingsTab}
        focusConnectorId={workspaceSnapshot.context.settingsConnectorFocus}
        api={api}
        connectionState={connectionState}
        cursorSeq={context.cursorSeq}
        hasToken={Boolean(context.token)}
        effectiveBrainModel={effectiveBrainModel}
        providerRuntime={providerRuntime}
        notifications={notifications}
        onOpenThread={openThread}
        onReopenThread={reopenThreadMutation.mutateAsync}
        onOpenChange={(open) => {
          if (!open) workspaceSend({ type: 'CLOSE_OVERLAY' })
        }}
        onSelectTab={(tab, focusConnectorId) => workspaceSend({ type: 'SELECT_SETTINGS_TAB', tab, focusConnectorId: focusConnectorId ?? null })}
        onUpdateToken={(token) => {
          submitHostToken(token)
          workspaceSend({ type: 'CLOSE_OVERLAY' })
        }}
        onClearToken={() => {
          clearCapabilitySuggestions()
          dispatch({ type: 'clearToken' })
          connection.clearToken()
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
