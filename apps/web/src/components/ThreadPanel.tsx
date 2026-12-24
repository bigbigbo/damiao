import {
  defaultAssistantName,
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
import { DecisionCard } from './DecisionCard.js'
import { MessageItem, type MessageItemProps } from './MessageItem.js'
import { ReopenSideChatButton } from './ReopenSideChatButton.js'
import { ScrollToLatestButton } from './ScrollToLatestButton.js'
import { ShareCardDialog, type ShareCardSelection } from './ShareCardDialog.js'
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
  readonly listedThread?: Thread
  readonly onReopenThread?: (thread: Thread) => Promise<unknown>
  readonly aroundSeq?: EventSeq
  readonly jumpVersion?: number
  readonly onExitHistory?: () => void
  readonly readReceipts?: Readonly<Record<string, MessageReadReceipt>>
  readonly pendingDecisions: ReadonlyArray<Decision>
  readonly streamingDrafts: ReadonlyArray<StreamingDraft>
  readonly activeBrainMessages?: ReadonlyArray<string>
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
  listedThread,
  onReopenThread,
  aroundSeq,
  jumpVersion,
  onExitHistory,
  readReceipts,
  pendingDecisions,
  streamingDrafts,
  activeBrainMessages = [],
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
  const brainFailures = useBrainFailures().data
  const history = useConversationHistory(api, threadId, aroundSeq)
  const browsingHistory = aroundSeq !== undefined
  const messages = browsingHistory ? history.messages : threadQuery.messages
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
  const shareId = useRef(0)
  const [share, setShare] = useState<ShareCardSelection | null>(null)

  useEffect(() => setShare(null), [threadId])

  const {
    scrollRef,
    contentRef,
    bottomRef,
    showJumpButton,
    unreadCount,
    handleScroll,
    scrollToLatest,
  } = useTimelineScroll({
    laneKey: `thread:${threadId}`,
    messages,
    streamingCount: streamingDrafts.length,
    browsingHistory,
    anchorId: history.anchorId,
    jumpVersion,
  })

  const thread = threadQuery.thread
  const currentThread = !thread || (listedThread && listedThread.version > thread.version) ? listedThread : thread
  const isArchived = currentThread?.status === 'closed'
  const pendingSource = messages.findLast((message) => message.role === 'user' && activeBrainMessages.includes(message.id))?.id
  const showLiveActivity = !browsingHistory && !isArchived
  const threadDecisions = showLiveActivity ? pendingDecisions.filter((decision) => decision.threadId === threadId) : []
  const decisionById = new Map(threadDecisions.map((decision) => [decision.id, decision]))
  const needsModel = effectiveBrainModel !== undefined && effectiveBrainModel?.modelReady !== true
  const isBrainRunning = streamingDrafts.length > 0 || replyMutation.isPending || Boolean(pendingSource)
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
  const receiptsByHost = actionReceiptHosts(messages, threadDecisions, [
    ...Object.values(onboarding.actionReceipts), ...(browsingHistory ? history : threadQuery).actionReceipts,
  ].filter((receipt) => receipt.threadId === threadId))

  return (
    <section
      data-testid="thread-panel"
      data-conversation-lane={`thread:${threadId}`}
      className="damiao-canvas-glow flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="thread-timeline-scroll"
        className="min-h-0 min-w-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5 sm:py-6"
      >
        <div ref={contentRef} className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-4">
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

          {messages.map((message) => {
            const id = extractMessageMeta(message, decisionById).linkedDecisionId
            const failure = brainFailures?.[message.id]
            return <div key={message.id}><MessageItem
              message={message}
              assistantName={assistantName}
              readReceipt={mergedReadReceipts[message.id]}
              brainFailure={failure}
              linkedDecision={id ? decisionById.get(id) : undefined}
              onAnswerDecision={onAnswerDecision}
              onLoadAppPreview={onLoadAppPreview}
              onConfigureModel={onOpenModelSettings}
              onRetry={failure && showLiveActivity ? () => handleReply(replayMessage(message)) : undefined}
              retryDisabled={needsModel || isBrainRunning}
              assets={assetsByReply.get(message.id)}
              assetApi={api}
              bookmarks={bookmarks}
              onOpenAsset={onOpenAsset}
              onOpenThreadById={onOpenThread}
              onReply={showLiveActivity && currentThread?.status === 'open' ? (quote) => session.actor.send({ type: 'CHANGE_QUOTE', quote }) : undefined}
              onShare={(trigger) => setShare({ id: ++shareId.current, message, trigger, question: precedingShareQuestion(messages, message.id) })}
            /><ActionReceiptBar receipts={receiptsByHost.get(message.id)} onView={onViewActionReceipt} /></div>
          })}

          {showLiveActivity && (streamingDrafts.length > 0 ? (
            streamingDrafts.map((draft) => (
              <BrainStreamingCard
                key={draft.id}
                assistantName={assistantName}
                draft={draft}
                isStopping={isStoppingBrain}
                onStop={onStopBrain}
              />
            ))
          ) : (replyMutation.isPending || pendingSource) ? (
            <BrainStreamingCard
              assistantName={assistantName}
              isStopping={isStoppingBrain}
              onStop={onStopBrain}
            />
          ) : null)}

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

      <div className="damiao-safe-composer relative min-w-0 shrink-0 bg-linear-to-t from-[var(--damiao-bg-canvas)] to-transparent px-3 pt-2 sm:px-5">
        <ScrollToLatestButton
          visible={!browsingHistory && showJumpButton}
          unreadCount={unreadCount}
          onClick={() => scrollToLatest()}
        />
        <div className="mx-auto w-full max-w-3xl">
          {browsingHistory && onExitHistory ? <ConversationHistoryControls history={history} onLatest={onExitHistory} /> : null}
          {isArchived ? (
            <div
              data-testid="thread-readonly-banner"
              className="mb-3 flex flex-wrap items-center justify-center gap-2 rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)]/75 px-4 py-2.5 text-xs text-[var(--damiao-text-muted)]"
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
              isRunning={isBrainRunning}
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
      {share?.message.threadId === threadId ? (
        <ShareCardDialog key={share.id} selection={share} onClosed={() => setShare((current) => current === share ? null : current)} />
      ) : null}
    </section>
  )
}
