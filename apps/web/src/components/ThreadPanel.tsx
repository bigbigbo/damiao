import {
  defaultAssistantName,
  type BrainFailure,
  type BrainQueueSnapshot,
  type Decision,
  type EffectiveBrainModel,
  type EventSeq,
  type JsonValue,
  type MessageReadReceipt,
  type Thread,
  type ThreadId,
} from '@damiao/contracts'
import { Archive, ChevronUp } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useResolvedComposerSession } from '../hooks/useResolvedComposerSession.js'
import { useTimelineScroll } from '../hooks/useTimelineScroll.js'
import { precedingShareQuestion } from '../lib/share-card.js'
import type { ComposerSession } from '../machines/composerSessions.js'
import { draftsWithoutReplies, isConversationRunning, splitQueuedMessages } from '../queries/activityProjection.js'
import type { StreamingDraft } from '../queries/keys.js'
import {
  useBrainFailures,
  useChatAssets,
  useConversationHistory,
  useReadReceipts,
  useReplyThread,
  useThreadMessages,
} from '../queries/hooks.js'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import { mergeReadReceiptRecords } from '../queries/sync.js'
import { useOnboarding } from '../queries/onboarding.js'
import { actionReceiptHosts, type ReceiptNavigation } from '../tea/onboarding.js'
import { ActionReceiptBar } from './OnboardingCards.js'
import type { ApiClient } from '../services/api.js'
import { mapAssetsToReplies } from '../services/assets.js'
import { extractMessageMeta, hasProposalCard, replayMessage } from '../services/payloads.js'
import { BrainModelQuickChip } from './BrainModelQuickChip.js'
import { BrainStreamingCard } from './BrainStreamingCard.js'
import { Composer, type ComposerSubmission } from './Composer.js'
import { ConversationHistoryControls } from './ConversationHistoryControls.js'
import { ConversationTurn, turnDraftKey, turnMessageKey } from './ConversationTurn.js'
import { DecisionCard } from './DecisionCard.js'
import type { MessageItemProps } from './MessageItem.js'
import { QueuedMessagesTray } from './QueuedMessagesTray.js'
import { ReopenSideChatButton } from './ReopenSideChatButton.js'
import { ScrollToLatestButton } from './ScrollToLatestButton.js'
import { ShareCardDialog, type ShareCardSelection } from './ShareCardDialog.js'
import {
  findUnreadDividerMessageId,
  shouldShowTimeDivider,
  TimeDivider,
  UnreadDivider,
} from './TimelineDivider.js'
import { Button } from './ui/button.js'

export interface ThreadPanelProps {
  readonly assistantName?: string
  readonly effectiveBrainModel?: EffectiveBrainModel | null
  readonly providerRuntime?: ProviderAuthRuntime
  readonly brainModels?: Parameters<typeof BrainModelQuickChip>[0]['models']
  readonly onOpenModelSettings?: () => void
  readonly onViewActionReceipt?: (destination: ReceiptNavigation) => void
  readonly api: ApiClient
  readonly threadId: ThreadId
  readonly unreadDividerAfterSeq?: number | undefined
  readonly listedThread?: Thread
  readonly onReopenThread?: (thread: Thread) => Promise<unknown>
  readonly aroundSeq?: EventSeq
  readonly jumpVersion?: number
  readonly onExitHistory?: () => void
  readonly readReceipts?: Readonly<Record<string, MessageReadReceipt>>
  readonly pendingDecisions: ReadonlyArray<Decision>
  readonly streamingDrafts: ReadonlyArray<StreamingDraft>
  readonly activeBrainMessages?: ReadonlyArray<string>
  readonly brainQueue?: BrainQueueSnapshot
  readonly brainFailures?: Readonly<Record<string, BrainFailure>>
  readonly isStoppingBrain?: boolean
  readonly onStopBrain?: () => void
  readonly onOpenThread: (threadId: ThreadId) => void
  readonly returnToMainLink?: ReactNode
  readonly onOpenAsset?: (assetId: string) => void
  readonly bookmarks?: MessageItemProps['bookmarks']
  readonly composerSession?: ComposerSession
  readonly onAnswerDecision: (params: {
    readonly decision: Decision
    readonly status: 'approved' | 'rejected'
    readonly answer?: JsonValue
  }) => Promise<void>
  readonly onLoadAppPreview?: (appId: string, version?: string) => Promise<string>
}

export function ThreadPanel({
  assistantName = defaultAssistantName,
  effectiveBrainModel,
  providerRuntime,
  brainModels = [],
  onOpenModelSettings,
  onViewActionReceipt,
  api,
  threadId,
  unreadDividerAfterSeq,
  listedThread,
  onReopenThread,
  aroundSeq,
  jumpVersion,
  onExitHistory,
  readReceipts,
  pendingDecisions,
  streamingDrafts,
  activeBrainMessages = [],
  brainQueue,
  brainFailures: suppliedBrainFailures,
  isStoppingBrain = false,
  onStopBrain,
  onOpenThread,
  returnToMainLink,
  onOpenAsset,
  bookmarks,
  composerSession,
  onAnswerDecision,
  onLoadAppPreview,
}: ThreadPanelProps) {
  const threadQuery = useThreadMessages(api, threadId)
  const cachedBrainFailures = useBrainFailures().data
  const brainFailures = suppliedBrainFailures ?? cachedBrainFailures ?? {}
  const history = useConversationHistory(api, threadId, aroundSeq)
  const browsingHistory = aroundSeq !== undefined
  const messages = browsingHistory ? history.messages : threadQuery.messages
  const visibleDrafts = draftsWithoutReplies(streamingDrafts, messages)
  const page = browsingHistory ? history : threadQuery
  const hasOlder = browsingHistory ? history.hasPreviousPage : threadQuery.hasNextPage
  const fetchingOlder = browsingHistory ? history.isFetchingPreviousPage : threadQuery.isFetchingNextPage
  const threadAssets = useChatAssets(api, Boolean(onOpenAsset), threadId)
  const globalReadReceiptsQuery = useReadReceipts()
  const onboarding = useOnboarding()
  const replyMutation = useReplyThread(api, threadId)
  const session = useResolvedComposerSession(composerSession, threadId)
  const mergedReadReceipts = mergeReadReceiptRecords(
    { ...(globalReadReceiptsQuery.data ?? {}), ...(readReceipts ?? {}) },
    Object.values(page.readReceipts),
  )
  const thread = threadQuery.thread
  const currentThread = !thread || (listedThread && listedThread.version > thread.version) ? listedThread : thread
  const isArchived = currentThread?.status === 'closed'
  const showLiveActivity = !browsingHistory && !isArchived
  const { timelineMessages, queuedMessages } = splitQueuedMessages(
    messages, showLiveActivity ? brainQueue : undefined, mergedReadReceipts, brainFailures,
  )
  const shareId = useRef(0)
  const [share, setShare] = useState<ShareCardSelection | null>(null)

  useEffect(() => setShare(null), [threadId])

  const {
    scrollRef,
    contentRef,
    bottomRef,
    dockRef,
    showJumpButton,
    unreadCount,
    handleScroll,
    scrollToLatest,
  } = useTimelineScroll({
    laneKey: `thread:${threadId}`,
    messages: timelineMessages,
    streamingCount: visibleDrafts.length,
    browsingHistory,
    anchorId: history.anchorId,
    jumpVersion,
  })

  const isRunning = isConversationRunning({
    threadId,
    brainQueue: showLiveActivity ? brainQueue : undefined,
    posting: replyMutation.isPending,
    drafts: visibleDrafts,
    messages,
    activeMessages: activeBrainMessages,
  })
  const threadDecisions = showLiveActivity ? pendingDecisions.filter((decision) => decision.threadId === threadId) : []
  const decisionById = new Map(threadDecisions.map((decision) => [decision.id, decision]))
  const needsModel = effectiveBrainModel !== undefined && effectiveBrainModel?.modelReady !== true
  async function handleReply(payload: ComposerSubmission) {
    if (needsModel) throw new Error('请先连接模型，再发送消息。')
    if (!currentThread || currentThread.status === 'closed') {
      throw new Error('该旁聊已归档，无法发送消息。')
    }
    const result = await replyMutation.mutateAsync({
      content: payload.content,
      expectedVersion: currentThread.version,
      refs: payload.quote ? [payload.quote] : [],
    })
    return result.message.id
  }

  const hasContent = messages.length > 0 || threadDecisions.length > 0
  const assetsByReply = mapAssetsToReplies(messages, threadAssets)
  const unreadDividerMessageId = browsingHistory ? undefined : findUnreadDividerMessageId(timelineMessages, unreadDividerAfterSeq)
  const receiptsByHost = actionReceiptHosts(messages, threadDecisions, [
    ...Object.values(onboarding.actionReceipts), ...(browsingHistory ? history : threadQuery).actionReceipts,
  ].filter((receipt) => receipt.threadId === threadId))

  return (
    <section
      data-testid="thread-panel"
      data-conversation-lane={`thread:${threadId}`}
      className="damiao-canvas-glow relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="thread-timeline-scroll"
        className="damiao-timeline-scroll min-h-0 min-w-0 flex-1 overflow-y-auto"
      >
        <div ref={contentRef} className="damiao-timeline-content mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-6">
          {threadQuery.isLoading && !thread ? (
            <div className="py-12 text-center text-xs text-[var(--damiao-text-muted)]">正在加载话题上下文...</div>
          ) : null}

          {hasOlder ? (
            <div className="flex justify-center pb-2">
              <Button
                variant="outline"
                size="xs"
                disabled={browsingHistory ? history.isFetching : fetchingOlder}
                onClick={browsingHistory ? history.fetchOlder : () => void threadQuery.fetchNextPage()}
              >
                <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span>{fetchingOlder ? '加载中...' : '加载更早回复'}</span>
              </Button>
            </div>
          ) : null}

          {!browsingHistory && !hasContent && !threadQuery.isLoading ? (
            <div className="py-8 text-center text-xs text-[var(--damiao-text-muted)]">
              <p>{isArchived
                ? '该归档旁聊暂无历史消息。'
                : '独立旁聊已就绪，此处的讨论与主对话严格隔离，写下第一句即可开始。'}</p>
              {!isArchived ? returnToMainLink : null}
            </div>
          ) : null}

          {[
            ...timelineMessages.flatMap((message, index) => {
              const meta = extractMessageMeta(message, decisionById)
              const failure = brainFailures[message.id]
              const previous = index > 0 ? timelineMessages[index - 1] : undefined
              const showTime = shouldShowTimeDivider(previous, message)
              const showUnread = unreadDividerMessageId === message.id
              const items = []
              if (showTime) items.push(<TimeDivider key={`time:${message.id}`} iso={message.createdAt} />)
              if (showUnread) items.push(<UnreadDivider key={`unread:${message.id}`} />)
              items.push(
                <ConversationTurn key={turnMessageKey(message, meta.replyToMessageId)}
                  afterMessage={<ActionReceiptBar receipts={receiptsByHost.get(message.id)} onView={onViewActionReceipt} />} messageItem={{
                  message, assistantName,
                  readReceipt: mergedReadReceipts[message.id],
                  brainFailure: failure,
                  linkedDecision: meta.linkedDecisionId ? decisionById.get(meta.linkedDecisionId) : undefined,
                  onAnswerDecision, onLoadAppPreview,
                  onConfigureModel: onOpenModelSettings,
                  onRetry: failure && showLiveActivity ? () => handleReply(replayMessage(message)) : undefined,
                  retryDisabled: needsModel || isRunning,
                  assets: assetsByReply.get(message.id),
                  assetApi: api, bookmarks, onOpenAsset, onOpenThreadById: onOpenThread,
                  onReply: showLiveActivity && currentThread?.status === 'open' ? (quote) => session.actor.send({ type: 'CHANGE_QUOTE', quote }) : undefined,
                  onShare: (trigger) => setShare({ id: ++shareId.current, message, trigger, question: precedingShareQuestion(timelineMessages, message.id) }),
                }} />,
              )
              return items
            }),
            ...(showLiveActivity ? visibleDrafts.map((draft) => (
              <ConversationTurn key={turnDraftKey(draft.id)}
                streamingCard={{ assistantName, draft, compact: true }} />
            )) : []),
          ]}
          {showLiveActivity && !visibleDrafts.length && isRunning ? (
            <BrainStreamingCard assistantName={assistantName} />
          ) : null}

          {threadDecisions.filter((decision) => !hasProposalCard(decision)).map((decision) => (
            <div key={decision.id}><DecisionCard
              decision={decision}
              onAnswer={onAnswerDecision}
              onLoadAppPreview={onLoadAppPreview}
            /><ActionReceiptBar receipts={receiptsByHost.get(decision.id)} onView={onViewActionReceipt} /></div>
          ))}

          <div ref={bottomRef} />
        </div>
      </div>

      <div ref={dockRef} className="damiao-timeline-dock">
        <div className="relative mx-auto w-full max-w-3xl">
          <ScrollToLatestButton
            visible={!browsingHistory && showJumpButton}
            unreadCount={unreadCount}
            onClick={() => scrollToLatest()}
          />
          <div className={showLiveActivity ? 'pointer-events-auto damiao-composer-stack' : 'pointer-events-auto'}>
            <QueuedMessagesTray queuedMessages={queuedMessages} brainQueue={brainQueue} steerBrain={api.steerBrain} />
            {browsingHistory && onExitHistory ? <ConversationHistoryControls history={history} onLatest={onExitHistory} /> : null}
            {isArchived ? (
              <div
                data-testid="thread-readonly-banner"
                className="damiao-chrome-glass flex flex-wrap items-center justify-center gap-2 rounded-2xl px-4 py-2.5 text-xs text-[var(--damiao-text-secondary)]"
              >
                <Archive className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>该旁聊已归档，仅支持只读查看</span>
                {onReopenThread ? (
                  <ReopenSideChatButton thread={currentThread} onReopenThread={onReopenThread} onReopened={browsingHistory ? onExitHistory : undefined} />
                ) : null}
              </div>
            ) : !browsingHistory ? (
              <Composer
                key={threadId}
                placeholder="在当前话题中回复..."
                disabled={!thread}
                isRunning={isRunning}
                isStopping={isStoppingBrain}
                onStop={onStopBrain}
                testId="thread-composer"
                assistantName={assistantName}
                session={session}
                modelReady={!needsModel}
                onConfigureModel={onOpenModelSettings}
                modelChip={providerRuntime && onOpenModelSettings ? <BrainModelQuickChip
                  model={effectiveBrainModel ?? null} models={brainModels} runtime={providerRuntime} onSettings={onOpenModelSettings}
                /> : undefined}
                uploadImage={api.uploadImage}
                onSubmit={handleReply}
              />
            ) : null}
          </div>
        </div>
      </div>
      {share?.message.threadId === threadId ? (
        <ShareCardDialog key={share.id} selection={share} onClosed={() => setShare((current) => current === share ? null : current)} />
      ) : null}
    </section>
  )
}
