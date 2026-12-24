import {
  defaultAssistantName,
  type AssetRecord,
  type BrainQueueSnapshot,
  type Decision,
  type JsonValue,
  type Message,
  type MessageReadReceipt,
  type Thread,
  type ThreadId,
} from '@damiao/contracts'
import { ChevronUp } from 'lucide-react'
import { useRef, useState } from 'react'
import { useResolvedComposerSession } from '../hooks/useResolvedComposerSession.js'
import { useTimelineScroll } from '../hooks/useTimelineScroll.js'
import { precedingShareQuestion } from '../lib/share-card.js'
import type { ComposerSession } from '../machines/composerSessions.js'
import { draftsWithoutReplies, splitQueuedMessages } from '../queries/activityProjection.js'
import type { StreamingDraft } from '../queries/keys.js'
import type { ApiClient } from '../services/api.js'
import { mapAssetsToReplies } from '../services/assets.js'
import { extractMessageMeta } from '../services/payloads.js'
import { BrainStreamingCard } from './BrainStreamingCard.js'
import { Composer, type ComposerProps, type ComposerSubmission } from './Composer.js'
import { ConversationHistoryControls, type ConversationHistory } from './ConversationHistoryControls.js'
import { ConversationTurn, turnDraftKey, turnMessageKey } from './ConversationTurn.js'
import { DecisionCard } from './DecisionCard.js'
import type { MessageItemProps } from './MessageItem.js'
import { QueuedMessagesTray } from './QueuedMessagesTray.js'
import { ScrollToLatestButton } from './ScrollToLatestButton.js'
import { ShareCardDialog, type ShareCardSelection } from './ShareCardDialog.js'
import {
  findUnreadDividerMessageId,
  shouldShowTimeDivider,
  TimeDivider,
  UnreadDivider,
} from './TimelineDivider.js'
import { Button } from './ui/button.js'

export interface MainTimelineProps {
  readonly assistantName?: string
  readonly messages: ReadonlyArray<Message>
  readonly unreadDividerAfterSeq?: number | undefined
  readonly readReceipts?: Readonly<Record<string, MessageReadReceipt>>
  readonly brainQueue?: BrainQueueSnapshot
  readonly steerBrain?: ApiClient['steerBrain']
  readonly brainFailures?: Readonly<Record<string, string>>
  readonly threads?: ReadonlyArray<Thread>
  readonly pendingDecisions: ReadonlyArray<Decision>
  readonly composerSession?: ComposerSession
  readonly presence?: ComposerProps['presence']
  readonly streamingDrafts: ReadonlyArray<StreamingDraft>
  readonly isBrainRunning?: boolean
  readonly isStoppingBrain?: boolean
  readonly onStopBrain?: () => void
  readonly hasOlderMessages: boolean
  readonly isFetchingOlder: boolean
  readonly isLoading: boolean
  readonly onLoadOlder: () => void
  readonly history?: ConversationHistory
  readonly onExitHistory?: () => void
  readonly jumpVersion?: number
  readonly onOpenThreadById: (threadId: ThreadId) => void
  readonly assets?: ReadonlyArray<AssetRecord>
  readonly assetApi?: MessageItemProps['assetApi']
  readonly bookmarks?: MessageItemProps['bookmarks']
  readonly onOpenAsset?: (assetId: string) => void
  readonly onSendMessage: (payload: ComposerSubmission) => Promise<string | void>
  readonly uploadImage?: ComposerProps['uploadImage']
  readonly onAnswerDecision: (params: {
    readonly decision: Decision
    readonly status: 'approved' | 'rejected'
    readonly answer?: JsonValue
  }) => Promise<void>
  readonly onLoadAppPreview?: (appId: string, version?: string) => Promise<string>
}

export function MainTimeline({
  assistantName = defaultAssistantName,
  messages,
  unreadDividerAfterSeq,
  readReceipts = {},
  brainQueue,
  steerBrain,
  brainFailures = {},
  threads = [],
  pendingDecisions,
  composerSession,
  presence,
  streamingDrafts,
  isBrainRunning = false,
  isStoppingBrain = false,
  onStopBrain,
  hasOlderMessages,
  isFetchingOlder,
  isLoading,
  onLoadOlder,
  history,
  onExitHistory,
  jumpVersion,
  onOpenThreadById,
  assets = [],
  assetApi,
  bookmarks,
  onOpenAsset,
  onSendMessage,
  uploadImage,
  onAnswerDecision,
  onLoadAppPreview,
}: MainTimelineProps) {
  const shareId = useRef(0)
  const [share, setShare] = useState<ShareCardSelection | null>(null)
  const session = useResolvedComposerSession(composerSession)
  const visibleDrafts = draftsWithoutReplies(streamingDrafts, messages)
  const { timelineMessages, queuedMessages } = splitQueuedMessages(messages, history ? undefined : brainQueue, readReceipts, brainFailures)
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
    laneKey: 'main',
    messages: timelineMessages,
    streamingCount: visibleDrafts.length,
    browsingHistory: Boolean(history),
    anchorId: history?.anchorId,
    jumpVersion,
  })

  const assetsByReply = mapAssetsToReplies(messages, assets)
  const decisionById = new Map(pendingDecisions.map((decision) => [decision.id, decision]))
  const attachedDecisionIds = new Set<string>()
  const renderedRows = timelineMessages.map((message) => {
    const meta = extractMessageMeta(message)
    const linkedDecision = meta.linkedDecisionId ? decisionById.get(meta.linkedDecisionId) : undefined
    const linkedThreadId = meta.linkedThreadId ?? linkedDecision?.threadId ?? undefined
    if (linkedDecision) attachedDecisionIds.add(linkedDecision.id)
    return { message, linkedThreadId, linkedDecision, key: turnMessageKey(message, meta.replyToMessageId) }
  })

  const standaloneMainDecisions = pendingDecisions.filter((decision) => !attachedDecisionIds.has(decision.id))
  const unreadDividerMessageId = history ? undefined : findUnreadDividerMessageId(timelineMessages, unreadDividerAfterSeq)

  return (
    <div data-conversation-lane="main" className="damiao-canvas-glow relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="main-timeline-scroll"
        className="damiao-timeline-scroll min-h-0 min-w-0 flex-1 overflow-y-auto"
      >
        <div ref={contentRef} className="damiao-timeline-content mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-6">
          {hasOlderMessages ? (
            <div className="flex justify-center pb-2">
              <Button
                variant="outline"
                size="xs"
                disabled={history?.isFetching ?? isFetchingOlder}
                onClick={onLoadOlder}
              >
                <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span>{isFetchingOlder ? '加载中...' : '加载更早消息'}</span>
              </Button>
            </div>
          ) : null}

          {!history && isLoading && messages.length === 0 ? (
            <div className="py-16 text-center text-xs text-[var(--damiao-text-muted)]">
              正在铺开桌案与近期记录...
            </div>
          ) : null}

          {!history && !isLoading && messages.length === 0 && standaloneMainDecisions.length === 0 ? (
            <div className="mx-auto my-8 flex w-full max-w-xl flex-col items-center rounded-3xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]/65 px-6 py-12 text-center shadow-[var(--damiao-shadow-card)]">
              <span className="mb-3 grid size-16 place-items-center rounded-full bg-[radial-gradient(ellipse_at_50%_70%,#f5af3247,transparent_72%)]">
                <img src="/favicon-192x192.png" alt="" draggable={false} className="size-12 rounded-2xl object-cover shadow-sm" />
              </span>
              <p className="text-base font-semibold tracking-tight">{assistantName} 在桌边待命</p>
              <p className="mt-2 max-w-sm text-[13px] leading-[1.65] text-[var(--damiao-text-secondary)]">
                交代一件心头事或技术调研吧。我会安静翻阅本机上下文，陪你把事情推进下去。
              </p>
            </div>
          ) : null}

          {[
            ...renderedRows.flatMap(({ message, linkedThreadId, linkedDecision, key }, index) => {
              const previous = index > 0 ? renderedRows[index - 1]?.message : undefined
              const showTime = shouldShowTimeDivider(previous, message)
              const showUnread = unreadDividerMessageId === message.id
              const items = []
              if (showTime) items.push(<TimeDivider key={`time:${message.id}`} iso={message.createdAt} />)
              if (showUnread) items.push(<UnreadDivider key={`unread:${message.id}`} />)
              items.push(
                <ConversationTurn key={key} messageItem={{
                  message, assistantName,
                  readReceipt: readReceipts[message.id],
                  brainFailure: brainFailures[message.id],
                  linkedThreadId,
                  linkedThreadTitle: linkedThreadId ? threads.find((thread) => thread.id === linkedThreadId)?.title ?? undefined : undefined,
                  linkedDecision,
                  assets: assetsByReply.get(message.id),
                  assetApi, bookmarks, onOpenAsset, onOpenThreadById,
                  onReply: history ? undefined : (quote) => session.actor.send({ type: 'CHANGE_QUOTE', quote }),
                  onShare: (trigger) => setShare({ id: ++shareId.current, message, trigger, question: precedingShareQuestion(timelineMessages, message.id) }),
                  onAnswerDecision, onLoadAppPreview,
                }} />,
              )
              return items
            }),
            ...visibleDrafts.map((draft) => (
              <ConversationTurn key={turnDraftKey(draft.id)}
                streamingCard={{ assistantName, draft }} />
            )),
          ]}
          {!visibleDrafts.length && isBrainRunning ? (
            <BrainStreamingCard assistantName={assistantName} />
          ) : null}

          {standaloneMainDecisions.length > 0 ? (
            <div className="space-y-2 pt-2">
              {standaloneMainDecisions.map((decision) => (
                <DecisionCard
                  key={decision.id}
                  decision={decision}
                  onAnswer={onAnswerDecision}
                  onOpenThread={onOpenThreadById}
                  onLoadAppPreview={onLoadAppPreview}
                />
              ))}
            </div>
          ) : null}

          <div ref={bottomRef} />
        </div>
      </div>

      <div ref={dockRef} className="damiao-timeline-dock">
        <div className="relative mx-auto w-full max-w-3xl">
          <ScrollToLatestButton
            visible={!history && showJumpButton}
            unreadCount={unreadCount}
            onClick={() => scrollToLatest()}
          />
          <div className={history && onExitHistory ? 'pointer-events-auto' : 'pointer-events-auto damiao-composer-stack'}>
            <QueuedMessagesTray queuedMessages={queuedMessages} brainQueue={brainQueue} steerBrain={steerBrain} />
            {history && onExitHistory ? <ConversationHistoryControls history={history} onLatest={onExitHistory} /> : <Composer
              placeholder="交代任务、追问进展，或随手记下一件事..."
              ariaLabel={`给 ${assistantName} 发消息...`}
              isRunning={isBrainRunning}
              isStopping={isStoppingBrain}
              onStop={onStopBrain}
              testId="main-composer"
              assistantName={assistantName}
              session={session}
              presence={presence}
              uploadImage={uploadImage}
              onSubmit={onSendMessage}
            />}
          </div>
        </div>
      </div>
      {share ? (
        <ShareCardDialog key={share.id} selection={share} onClosed={() => setShare((current) => current === share ? null : current)} />
      ) : null}
    </div>
  )
}
