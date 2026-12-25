import {
  defaultAssistantName,
  type ActionReceiptView,
  type AssetRecord,
  type BrainFailure,
  type BrainQueueSnapshot,
  type CapabilitySuggestionRef,
  type Decision,
  type EffectiveBrainModel,
  type JsonValue,
  type Message,
  type MessageId,
  type MessageReadReceipt,
  type Thread,
  type ThreadId,
  type WorldFactCandidateRef,
} from '@damiao/contracts'
import { ChevronUp } from 'lucide-react'
import { useSelector } from '@xstate/react'
import { useRef, useState } from 'react'
import { useResolvedComposerSession } from '../hooks/useResolvedComposerSession.js'
import { useTimelineScroll } from '../hooks/useTimelineScroll.js'
import { precedingShareQuestion } from '../lib/share-card.js'
import type { ComposerSession } from '../machines/composerSessions.js'
import { draftsWithoutReplies, splitQueuedMessages } from '../queries/activityProjection.js'
import type { ProviderAuthRuntime } from '../queries/providerAuth.js'
import type { StreamingDraft } from '../queries/keys.js'
import type { ApiClient } from '../services/api.js'
import { mapAssetsToReplies } from '../services/assets.js'
import { extractMessageMeta, hasProposalCard, replayMessage } from '../services/payloads.js'
import { visibleCapabilitySuggestion } from '../tea/capabilitySuggestions.js'
import { latestDecision } from '../tea/decision-execution.js'
import { hasProtectedComposerInput, isActiveSession } from '../tea/providerAuth.js'
import { actionReceiptHosts, onboardingWidgets, prefillDraft, showOnboardingRail, type OnboardingState, type ReceiptNavigation } from '../tea/onboarding.js'
import { BrainModelQuickChip } from './BrainModelQuickChip.js'
import { BrainStreamingCard } from './BrainStreamingCard.js'
import { CapabilitySuggestionCard } from './CapabilitySuggestionCard.js'
import { Composer, type ComposerProps, type ComposerSubmission } from './Composer.js'
import { ConversationHistoryControls, type ConversationHistory } from './ConversationHistoryControls.js'
import { ConversationTurn, turnDraftKey, turnMessageKey } from './ConversationTurn.js'
import { DecisionCard, type DecisionCardProps } from './DecisionCard.js'
import type { MessageItemProps } from './MessageItem.js'
import { ActionReceiptBar, OnboardingBranches, OnboardingRadar, OnboardingRail } from './OnboardingCards.js'
import { OnboardingModal } from './OnboardingModal.js'
import { QueuedMessagesTray } from './QueuedMessagesTray.js'
import { ScrollToLatestButton } from './ScrollToLatestButton.js'
import { ShareCardDialog, type ShareCardSelection } from './ShareCardDialog.js'
import { WorldFactCandidateList, type WorldFactCandidateListProps } from './WorldFactCandidateList.js'
import {
  findUnreadDividerMessageId,
  shouldShowTimeDivider,
  TimeDivider,
  UnreadDivider,
} from './TimelineDivider.js'
import { Button } from './ui/button.js'

export interface MainTimelineProps {
  readonly assistantName?: string
  readonly effectiveBrainModel?: EffectiveBrainModel | null
  readonly providerRuntime?: ProviderAuthRuntime
  readonly brainModels?: Parameters<typeof BrainModelQuickChip>[0]['models']
  readonly onOpenModelSettings?: () => void
  readonly settingsOpen?: boolean
  readonly onboarding?: OnboardingState
  readonly capabilitySuggestions?: {
    readonly available: boolean
    readonly hidden: ReadonlySet<MessageId>
    readonly onSkip: (id: MessageId) => void
    readonly onSettings: (id: MessageId, suggestion: CapabilitySuggestionRef) => void
    readonly onDecline: (category: CapabilitySuggestionRef['category']) => Promise<void>
  } | undefined
  readonly factCandidates?: WorldFactCandidateListProps & {
    readonly refsByMessage: ReadonlyMap<MessageId, readonly WorldFactCandidateRef[]>
  }
  readonly actionReceipts?: readonly ActionReceiptView[]
  readonly onViewActionReceipt?: (destination: ReceiptNavigation) => void
  readonly onOnboardingAction?: (action: 'start' | 'retry' | 'skip' | 'dismiss', rendered?: OnboardingState) => void
  readonly onOnboardingStep?: (step: 'model' | 'persona' | 'orchestration') => void
  readonly onOnboardingError?: (error: unknown) => void
  readonly messages: ReadonlyArray<Message>
  readonly unreadDividerAfterSeq?: number | undefined
  readonly readReceipts?: Readonly<Record<string, MessageReadReceipt>>
  readonly brainQueue?: BrainQueueSnapshot
  readonly steerBrain?: ApiClient['steerBrain']
  readonly brainFailures?: Readonly<Record<string, BrainFailure>>
  readonly threads?: ReadonlyArray<Thread>
  readonly pendingDecisions: ReadonlyArray<Decision>
  readonly proposalCards?: readonly Decision[]
  readonly proposalActions?: DecisionCardProps['proposalActions']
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
    readonly clientRequestId?: Parameters<DecisionCardProps['onAnswer']>[0]['clientRequestId']
  }) => Promise<void>
  readonly onLoadAppPreview?: (appId: string, version?: string) => Promise<string>
}

export function MainTimeline({
  assistantName = defaultAssistantName,
  effectiveBrainModel,
  providerRuntime,
  brainModels = [],
  onOpenModelSettings,
  settingsOpen = false,
  onboarding,
  capabilitySuggestions,
  factCandidates,
  actionReceipts = [],
  onViewActionReceipt,
  onOnboardingAction,
  onOnboardingStep,
  onOnboardingError,
  messages,
  unreadDividerAfterSeq,
  readReceipts = {},
  brainQueue,
  steerBrain,
  brainFailures = {},
  threads = [],
  pendingDecisions,
  proposalCards = [],
  proposalActions,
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
  const protectedInput = useSelector(session.actor, ({ context }) => hasProtectedComposerInput(context))
  const [composing, setComposing] = useState(false)
  const composingNow = useRef(false)
  const [pendingPrefill, setPendingPrefill] = useState<string | null>(null)
  const [usedBranches, setUsedBranches] = useState<string | null>(null)
  const composerInput = useRef<HTMLTextAreaElement | null>(null)
  const [modalChoice, setModalChoice] = useState<{ generation: number; stageKey: string; open: boolean } | null>(null)
  const generation = onboarding?.workspaceGeneration ?? 0
  const needsModel = effectiveBrainModel !== undefined && effectiveBrainModel?.modelReady !== true
  const onboardingSummary = onboarding?.summary ?? null
  const slot = onboarding?.icebreakerSlot
  const hasInput = protectedInput || composing
  const hasConversation = messages.some(({ role }) => role === 'user' || role === 'assistant')
  const canWake = () => !composingNow.current && !hasProtectedComposerInput(session.actor.getSnapshot().context)
  const canShowOnboarding = !history && !isLoading && Boolean(onOnboardingAction)
  const readyToWake = canShowOnboarding && !needsModel && onboardingSummary?.status === 'pending' && !hasConversation
  const recoveringIcebreaker = canShowOnboarding && onboardingSummary?.status === 'icebreaker_failed'
  const recovering = providerRuntime?.sessions.some(isActiveSession) ?? false
  const wakeAfterConnection = onboarding && onboardingSummary?.status === 'pending' && !hasInput
    && !hasConversation && onOnboardingError ? {
      canWake,
      reportError: onOnboardingError, workspaceGeneration: onboarding.workspaceGeneration,
    } : undefined
  const setup = !history && !isLoading && providerRuntime && onOpenModelSettings && (needsModel || recovering)
  const currentStage = setup ? { type: 'setup' as const, runtime: providerRuntime, model: effectiveBrainModel ?? null, wake: wakeAfterConnection }
    : recoveringIcebreaker && onboardingSummary ? { type: 'recovery' as const, summary: onboardingSummary }
      : readyToWake && onboardingSummary ? {
        type: 'consent' as const, summary: onboardingSummary,
        modelName: brainModels.find(({ provider, id }) => provider === effectiveBrainModel?.provider && id === effectiveBrainModel.modelId)?.name
          ?? effectiveBrainModel?.modelId ?? '当前已连接模型',
      } : null
  const stageKey = currentStage?.type === 'recovery' ? `recovery:${currentStage.summary.stateVersion}` : currentStage?.type
  const stage = hasInput && currentStage?.type !== 'setup' ? null : currentStage
  const choiceMatches = modalChoice?.generation === generation && modalChoice.stageKey === stageKey
  if (modalChoice && !choiceMatches && (stageKey || modalChoice.generation !== generation)) setModalChoice(null)
  const setModalOpen = (open: boolean) => { if (stageKey) setModalChoice({ generation, stageKey, open }) }
  const autoOpen = !hasInput && (stage?.type !== 'setup' || recovering || (!hasConversation && effectiveBrainModel !== null))
  const modalOpen = !settingsOpen && (choiceMatches ? modalChoice.open : autoOpen)
  const configureModel = setup && needsModel ? () => setModalOpen(true) : onOpenModelSettings

  function skipGreeting() {
    setModalOpen(false)
    composerInput.current?.focus()
    onOnboardingAction?.('skip', onboarding)
  }
  function applyPrefill(prompt: string, choice: 'replace' | 'append' | 'keep') {
    if (composing) return
    if (choice !== 'keep') {
      session.actor.send({ type: 'CHANGE_DRAFT', value: prefillDraft(session.actor.getSnapshot().context.draft, prompt, choice) })
      setUsedBranches(onboardingSummary?.messageId ?? null)
    }
    setPendingPrefill(null)
    composerInput.current?.focus()
  }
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
    streamingCount: visibleDrafts.length + (!history && slot ? 1 : 0),
    browsingHistory: Boolean(history),
    anchorId: history?.anchorId,
    jumpVersion,
  })

  const assetsByReply = mapAssetsToReplies(messages, assets)
  const receiptsByHost = actionReceiptHosts(messages, pendingDecisions, actionReceipts)
  const latestConversation = messages.findLast(({ role }) => role !== 'system')
  const branches = canShowOnboarding && !recoveringIcebreaker && !pendingDecisions.length
    && latestConversation?.id !== usedBranches && latestConversation?.id === onboardingSummary?.messageId && latestConversation
    ? onboardingWidgets(latestConversation).find((widget) => widget.kind === 'onboarding_branches') : undefined
  const decisionById = new Map(pendingDecisions.map((decision) => [decision.id, decision]))
  for (const card of proposalCards) {
    const cached = decisionById.get(card.id)
    decisionById.set(card.id, cached ? latestDecision(cached, card) : card)
  }
  const refineProfile = (decision: Decision) => {
    const prompt = `我想再微调这份性格与默契草稿（草稿 ${decision.id}，版本 ${decision.version}）：`
    if (hasInput) setPendingPrefill(prompt)
    else applyPrefill(prompt, 'replace')
  }
  const attachedDecisionIds = new Set<string>()
  const renderedRows = timelineMessages.map((message) => {
    const meta = extractMessageMeta(message, decisionById)
    const linkedDecision = meta.linkedDecisionId ? decisionById.get(meta.linkedDecisionId) : undefined
    const linkedThreadId = meta.linkedThreadId ?? linkedDecision?.threadId ?? undefined
    if (linkedDecision) attachedDecisionIds.add(linkedDecision.id)
    const suggestion = capabilitySuggestions && visibleCapabilitySuggestion(
      onboardingSummary, capabilitySuggestions.hidden, message.id, meta.capabilitySuggestion,
    )
    return { message, linkedThreadId, linkedDecision, suggestion, key: turnMessageKey(message, meta.replyToMessageId) }
  })
  const latestCachedSuggestion = renderedRows.findLast(({ message }) => message.role === 'assistant')?.suggestion

  const standaloneMainDecisions = pendingDecisions.filter((decision) => !attachedDecisionIds.has(decision.id) && !hasProposalCard(decision))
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

          {!slot && !history && !isLoading && messages.length === 0 && standaloneMainDecisions.length === 0 ? (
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
            ...renderedRows.flatMap(({ message, linkedThreadId, linkedDecision, suggestion, key }, index) => {
              const previous = index > 0 ? renderedRows[index - 1]?.message : undefined
              const showTime = shouldShowTimeDivider(previous, message)
              const showUnread = unreadDividerMessageId === message.id
              const items = []
              if (showTime) items.push(<TimeDivider key={`time:${message.id}`} iso={message.createdAt} />)
              if (showUnread) items.push(<UnreadDivider key={`unread:${message.id}`} />)
              items.push(
                <ConversationTurn key={key} afterMessage={<>
                  <ActionReceiptBar receipts={receiptsByHost.get(message.id)} onView={onViewActionReceipt} />
                  {onboardingWidgets(message).map((widget, i) => widget.kind === 'onboarding_radar' ? <OnboardingRadar key={i} radar={widget} /> : null)}
                </>} messageItem={{
                  message, assistantName,
                  afterAssistantBubble: <>
                    {factCandidates ? <WorldFactCandidateList {...factCandidates} messageId={message.id}
                      refs={factCandidates.refsByMessage.get(message.id) ?? []} /> : null}
                    {suggestion && capabilitySuggestions?.available ? <CapabilitySuggestionCard
                      key={onboarding?.workspaceGeneration}
                      suggestion={suggestion}
                      onSettings={() => capabilitySuggestions.onSettings(message.id, suggestion)}
                      onSkip={() => capabilitySuggestions.onSkip(message.id)}
                      onDecline={() => capabilitySuggestions.onDecline(suggestion.category)}
                    /> : null}
                  </>,
                  readReceipt: readReceipts[message.id],
                  brainFailure: brainFailures[message.id],
                  onConfigureModel: history ? onOpenModelSettings : configureModel,
                  onRetry: !history && brainFailures[message.id] ? () => onSendMessage(replayMessage(message)) : undefined,
                  retryDisabled: isLoading || needsModel || isBrainRunning,
                  linkedThreadId,
                  linkedThreadTitle: linkedThreadId ? threads.find((thread) => thread.id === linkedThreadId)?.title ?? undefined : undefined,
                  linkedDecision,
                  proposalActions: {
                    onRetry: proposalActions?.onRetry,
                    ...(history ? {} : { onRefine: refineProfile }),
                    ...(linkedDecision?.status === 'pending' && !history ? { herdr: proposalActions?.herdr } : {}),
                  },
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
          {!history && slot ? <div role="status" data-testid="icebreaker-slot" className="damiao-onboarding-note whitespace-pre-wrap">
            {slot.text || '正在生成初次问候…'}
          </div> : null}
          {!visibleDrafts.length && isBrainRunning ? (
            <BrainStreamingCard assistantName={assistantName} />
          ) : null}

          {standaloneMainDecisions.length > 0 ? (
            <div className="space-y-2 pt-2">
              {standaloneMainDecisions.map((decision) => (
                <div key={decision.id}><DecisionCard
                  decision={decision}
                  onAnswer={onAnswerDecision}
                  onOpenThread={onOpenThreadById}
                  onLoadAppPreview={onLoadAppPreview}
                /><ActionReceiptBar receipts={receiptsByHost.get(decision.id)} onView={onViewActionReceipt} /></div>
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
          <div className="pointer-events-auto">
            {branches ? <OnboardingBranches branches={branches} onChoose={(prompt) => {
              if (hasInput) setPendingPrefill(prompt)
              else applyPrefill(prompt, 'replace')
            }} /> : null}
            {!history && pendingPrefill ? <div role="status" className="damiao-onboarding-note mb-2 flex flex-wrap items-center gap-2">
              <span>已有草稿，如何插入建议？</span>
              <Button size="xs" disabled={composing} onClick={() => applyPrefill(pendingPrefill, 'replace')}>替换</Button>
              <Button size="xs" disabled={composing} onClick={() => applyPrefill(pendingPrefill, 'append')}>追加</Button>
              <Button size="xs" variant="ghost" onClick={() => setPendingPrefill(null)}>保留</Button>
            </div> : null}
            {stage ? <Button size="xs" variant="ghost" aria-haspopup="dialog" className="mb-1" onClick={() => setModalOpen(true)}>
              {stage.type === 'setup' && needsModel ? '连接模型 · 入门引导' : '入门引导'}
            </Button> : null}
            {canShowOnboarding && !setup && !recoveringIcebreaker && !readyToWake && !slot && !branches
              && !latestCachedSuggestion && !pendingDecisions.length && showOnboardingRail(onboardingSummary, hasInput) && onboardingSummary
              ? <OnboardingRail steps={onboardingSummary.railSteps} onStep={(step) => onOnboardingStep?.(step)}
                onDismiss={() => onOnboardingAction?.('dismiss')} /> : null}
          </div>
          <div className={history && onExitHistory ? 'pointer-events-auto' : 'pointer-events-auto damiao-composer-stack'}>
            <QueuedMessagesTray queuedMessages={queuedMessages} brainQueue={brainQueue} steerBrain={steerBrain} />
            {history && onExitHistory ? <ConversationHistoryControls history={history} onLatest={onExitHistory} /> : <Composer
              placeholder="交代任务、追问进展，或随手记下一件事..."
              ariaLabel={`给 ${assistantName} 发消息...`}
              isRunning={isBrainRunning}
              disabled={isLoading}
              isStopping={isStoppingBrain}
              onStop={onStopBrain}
              testId="main-composer"
              assistantName={assistantName}
              session={session}
              presence={presence}
              modelReady={!needsModel}
              onCompositionChange={(active) => { composingNow.current = active; setComposing(active) }}
              inputRef={composerInput}
              onConfigureModel={configureModel}
              modelChip={providerRuntime && onOpenModelSettings ? <BrainModelQuickChip
                model={effectiveBrainModel ?? null} models={brainModels} runtime={providerRuntime} onSettings={onOpenModelSettings}
                onAdd={needsModel && setup ? configureModel : undefined}
              /> : undefined}
              uploadImage={uploadImage}
              onSubmit={onSendMessage}
            />}
          </div>
        </div>
      </div>
      {stage ? <OnboardingModal open={modalOpen} stage={stage} onClose={() => setModalOpen(false)}
        onSettings={() => { setModalOpen(false); onOpenModelSettings?.() }}
        onStart={() => { if (canWake()) onOnboardingAction?.('start', onboarding) }}
        onRetry={() => { if (canWake()) onOnboardingAction?.('retry', onboarding) }}
        onSkip={skipGreeting} /> : null}
      {share ? (
        <ShareCardDialog key={share.id} selection={share} onClosed={() => setShare((current) => current === share ? null : current)} />
      ) : null}
    </div>
  )
}
