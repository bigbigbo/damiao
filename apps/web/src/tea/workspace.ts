import { EventSeq, ThreadId, type BrainQueueSnapshot, type ConversationSearchHit, type Message, type Thread } from '@damiao/contracts'
import { isConversationRunning } from '../queries/activityProjection.js'
import type { MiniAppUpdateNotice, StreamingDraft, WorkspaceMetaSnapshot } from '../queries/keys.js'
import type { WorkspaceCanvas } from '../router.js'
import { threadConversation, type ConversationKey } from '../services/conversationKey.js'
import { extractStreamingStepLabel } from '../services/damiaoScene.js'
import { HttpError } from '../services/errors.js'

export type ConnectionState = 'needsToken' | 'exchangingPair' | 'bootstrapping' | 'streaming' | 'reconnecting' | 'resyncRequired'

export function selectConnectionStatus(state: ConnectionState, connected: boolean) {
  switch (state) {
    case 'streaming': return connected
      ? { tone: 'active', label: '已连接' } as const
      : { tone: 'neutral', label: '订阅中' } as const
    case 'exchangingPair': return { tone: 'neutral', label: '配对中' } as const
    case 'bootstrapping': return { tone: 'neutral', label: '同步中' } as const
    case 'resyncRequired': return { tone: 'warning', label: '重同步' } as const
    case 'reconnecting': return { tone: 'warning', label: '重连中' } as const
    case 'needsToken': return { tone: 'neutral', label: '未鉴权' } as const
  }
}

export function selectQueriesEnabled(state: ConnectionState, meta: WorkspaceMetaSnapshot | undefined) {
  return (state === 'streaming' || state === 'reconnecting') && meta !== undefined
}

export function selectCanvas(canvas: WorkspaceCanvas) {
  const { layout } = canvas
  const activeThreadId = layout === 'focusedThread' && /\S/.test(canvas.threadId) ? ThreadId.make(canvas.threadId) : null
  const aroundSeq = 'aroundSeq' in canvas && canvas.aroundSeq !== undefined ? EventSeq.make(canvas.aroundSeq) : undefined
  const activeMiniAppId = layout === 'miniAppFull' || layout === 'mainWithMiniApp' ? canvas.appId : null
  return {
    layoutState: layout, activeThreadId, aroundSeq, activeMiniAppId,
    isMiniAppSplit: layout === 'mainWithMiniApp',
    previewAssetId: layout === 'libraryView' ? canvas.assetId : null,
    showFocusView: layout === 'focusView',
    showSchedulesView: layout === 'schedulesView',
    showLibraryView: layout === 'libraryView',
    showMainColumn: layout === 'mainOnly' || layout === 'mainWithMiniApp',
    showThreadCanvas: layout === 'focusedThread',
  }
}

export function selectVisibleConversation(
  canvas: ReturnType<typeof selectCanvas>, activeThreadOpen: boolean, enabled: boolean, desktop: boolean,
): ConversationKey | null {
  if (!enabled || canvas.aroundSeq !== undefined) return null
  if (canvas.activeThreadId && activeThreadOpen) return threadConversation(canvas.activeThreadId)
  return canvas.layoutState === 'mainOnly' || (desktop && canvas.isMiniAppSplit) ? 'main' : null
}

interface ThreadQueryState {
  readonly isError: boolean
  readonly isSuccess: boolean
  readonly fetchStatus: 'idle' | 'fetching' | 'paused'
  readonly error: Error | null
}

export function selectThreadCanvas<
  L extends ThreadQueryState & { readonly thread: Thread | null }, O extends ThreadQueryState, A extends ThreadQueryState,
>(
  canvas: ReturnType<typeof selectCanvas>, enabled: boolean, listedThread: Thread | undefined,
  lookup: L, open: O, archived: A,
) {
  const activeThread = enabled ? listedThread ?? lookup.thread : null
  const notFound = lookup.error instanceof HttpError && lookup.error.status === 404
  const missingThread = canvas.showThreadCanvas && enabled && !activeThread
    && open.isSuccess && open.fetchStatus === 'idle'
    && archived.isSuccess && archived.fetchStatus === 'idle'
    && (canvas.activeThreadId === null || (notFound && lookup.fetchStatus === 'idle'))
  const failedThreadQueries = [...(notFound ? [] : [lookup]), open, archived].filter(({ isError }) => isError)
  return {
    activeThread,
    activeThreadOpen: activeThread?.status === 'open',
    activeThreadArchived: activeThread?.status === 'closed',
    missingThread,
    failedThreadQueries,
    threadLoadError: enabled && !activeThread ? failedThreadQueries[0]?.error : null,
  }
}

export function selectUnreadTotal(threads: readonly Thread[], counts: Readonly<Partial<Record<ConversationKey, number>>>) {
  return threads.reduce((total, thread) => total + (counts[threadConversation(thread.id)] ?? 0), counts.main ?? 0)
}

export function selectBrainActivity(input: {
  readonly connected: boolean
  readonly posting: boolean
  readonly drafts: Record<string, StreamingDraft>
  readonly activeMessages: readonly string[]
  readonly brainQueue?: BrainQueueSnapshot
  readonly timeline: readonly Message[]
  readonly activeThreadId: ThreadId | null
}) {
  const { connected, posting, drafts, activeMessages, brainQueue, timeline, activeThreadId } = input
  const all = Object.values(drafts)
  const streaming = all.filter((draft) => !draft.settledBy)
  const hasRunningTurn = (brainQueue?.running.length ?? 0) > 0
  const assistantMood = !connected ? 'resting'
    : streaming.length > 0 ? 'replying'
      : posting || hasRunningTurn || activeMessages.length > 0 ? 'thinking' : 'idle'
  const mainStreamingDrafts = all.filter((draft) => draft.threadId === null)
  const isMainBrainRunning = isConversationRunning({
    threadId: null,
    brainQueue,
    posting,
    drafts: mainStreamingDrafts,
    messages: timeline,
    activeMessages,
  })
  const runningThreadIds = new Set<ThreadId>()
  for (const draft of streaming) {
    if (draft.threadId !== null) runningThreadIds.add(draft.threadId)
  }
  for (const turn of brainQueue?.running ?? []) {
    if (turn.threadId !== null) runningThreadIds.add(turn.threadId)
  }
  return {
    assistantMood, streamingStepLabel: extractStreamingStepLabel(streaming),
    mainStreamingDrafts,
    isMainBrainRunning,
    runningMain: isMainBrainRunning,
    runningThreadIds,
    threadStreamingDrafts: activeThreadId ? all.filter((draft) => draft.threadId === activeThreadId) : [],
  } as const
}

export function selectWorkspaceHeader(
  canvas: ReturnType<typeof selectCanvas>, thread: Thread | null,
  apps: WorkspaceMetaSnapshot['enabledMiniApps'], updates: Record<string, MiniAppUpdateNotice> | undefined,
) {
  const { activeMiniAppId, showThreadCanvas, showFocusView, showSchedulesView, showLibraryView } = canvas
  const activeMiniApp = apps.find((item) => item.id === activeMiniAppId) ?? null
  const activeMiniAppUpdate = activeMiniAppId ? updates?.[activeMiniAppId] ?? null : null
  const threadTitle = thread?.title?.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/(\*\*|__|\*|_|\`)/g, '').trim()
  const topBarTitle = showThreadCanvas ? threadTitle || (thread ? '新旁聊' : '旁聊')
    : activeMiniAppId ? activeMiniApp?.name ?? activeMiniAppId
      : showFocusView ? '在跟的事' : showSchedulesView ? '定时任务' : showLibraryView ? '资料库' : '主对话'
  return { activeMiniApp, activeMiniAppUpdate, topBarTitle }
}

export interface WorkspaceState {
  readonly notice: string | null
  readonly archiveConfirm: { readonly thread: Thread; readonly error: string | null } | null
  readonly searchOpen: boolean
  readonly searchJumpVersion: number
}

export const initialWorkspaceState: WorkspaceState = { notice: null, archiveConfirm: null, searchOpen: false, searchJumpVersion: 0 }

export type WorkspaceMsg =
  | { readonly type: 'notice'; readonly text: string | null }
  | { readonly type: 'searchOpen'; readonly open: boolean }
  | { readonly type: 'searchJump' | 'clearToken' | 'authRejected' }
  | { readonly type: 'archiveSelected'; readonly thread: Thread | null }
  | { readonly type: 'archiveClosed'; readonly id: ThreadId }
  | { readonly type: 'archiveFeedback'; readonly error: string | null }

export function updateWorkspace(state: WorkspaceState, msg: WorkspaceMsg): WorkspaceState {
  switch (msg.type) {
    case 'notice': return { ...state, notice: msg.text }
    case 'searchOpen': return { ...state, searchOpen: msg.open }
    case 'searchJump': return { ...state, searchOpen: false, searchJumpVersion: state.searchJumpVersion + 1 }
    case 'clearToken': return { ...state, searchOpen: false, archiveConfirm: null }
    case 'authRejected': return { ...state, archiveConfirm: null }
    case 'archiveSelected': return { ...state, archiveConfirm: msg.thread ? { thread: msg.thread, error: null } : null }
    case 'archiveClosed': return state.archiveConfirm?.thread.id === msg.id ? { ...state, archiveConfirm: null } : state
    case 'archiveFeedback': return state.archiveConfirm
      ? { ...state, archiveConfirm: { ...state.archiveConfirm, error: msg.error } }
      : state
  }
}

export function selectArchiveThread(state: WorkspaceState, open: readonly Thread[]) {
  const thread = state.archiveConfirm?.thread
  return thread ? open.find((item) => item.id === thread.id) ?? thread : null
}

export function selectMessageDestination(threadId: ThreadId | null, seq: EventSeq) {
  const search = { aroundSeq: seq }
  return threadId === null
    ? { to: '/', search } as const
    : { to: '/threads/$threadId', params: { threadId }, search } as const
}

export function selectSearchDestination(hit: ConversationSearchHit) {
  return hit.kind === 'message' ? selectMessageDestination(hit.threadId, hit.seq)
    : { to: '/threads/$threadId', params: { threadId: hit.threadId }, search: {} } as const
}

export function isSearchShortcut(event: {
  readonly metaKey: boolean; readonly ctrlKey: boolean; readonly altKey: boolean; readonly shiftKey: boolean; readonly key: string
}) {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k'
}
