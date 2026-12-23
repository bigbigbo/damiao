import {
  defaultAssistantName,
  quoteExcerpt,
  QuoteRef,
  TurnTraceRef,
  type AssetRecord,
  type BrainQueueSnapshot,
  type Decision,
  type JsonValue,
  type Message,
  type MessageReadReceipt,
  type ThreadId,
} from '@damiao/contracts'
import {
  BellOff,
  Bookmark,
  Check,
  CheckCheck,
  CircleX,
  Clock,
  Copy,
  CornerDownRight,
  Layers,
  MessagesSquare,
  Reply,
  Share2,
} from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { Schema } from 'effect'
import { isWorldFactStatus } from '../lib/share-card.js'
import { canSteerMessage } from '../queries/activityProjection.js'
import { useSteerBrain, type MessageBookmarks } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { copyTextToClipboard } from '../services/clipboard.js'
import { splitTextWithLinks } from '../services/linkify.js'
import {
  extractMessageMeta,
  formatShortTime,
} from '../services/payloads.js'
import { AssetCapsules } from './AssetCapsule.js'
import { DecisionCard } from './DecisionCard.js'
import { MarkdownContent } from './MarkdownContent.js'
import { TurnTrace, type TraceDisclosure } from './TurnTrace.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'

function renderUserPlainTextWithLinks(content: string) {
  const segments = splitTextWithLinks(content)
  if (segments.length === 0) return content
  if (segments.length === 1 && segments[0]?.type === 'text') return segments[0].value
  return segments.map((segment, index) => (
    segment.type === 'text' ? (
      <Fragment key={index}>{segment.value}</Fragment>
    ) : (
      <a
        key={index}
        href={segment.href}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-sky-200 underline decoration-sky-200/70 underline-offset-2 transition-colors hover:text-white hover:decoration-white"
      >
        {segment.text}
      </a>
    )
  ))
}

function QueuedMessageActions({ message, steerBrain }: { message: Message; steerBrain: ApiClient['steerBrain'] }) {
  const { pending, accepted, notice, steer } = useSteerBrain(steerBrain)
  if (accepted) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 text-[11px] text-[var(--damiao-text-secondary)]">
      <span>排队中</span>
      <Button
        variant="outline"
        size="xs"
        className="h-6 rounded-full px-2 text-[11px]"
        data-testid={`message-steer-${message.id}`}
        disabled={pending}
        onClick={() => steer({ messageId: message.id, threadId: message.threadId })}
      >
        {pending ? '插队中...' : '插队'}
      </Button>
      {notice ? <span role="status">{notice}</span> : null}
    </span>
  )
}

export interface MessageItemProps {
  readonly assistantName?: string
  readonly disclosure?: TraceDisclosure | undefined
  readonly message: Message
  readonly readReceipt?: MessageReadReceipt
  readonly brainQueue?: BrainQueueSnapshot
  readonly steerBrain?: ApiClient['steerBrain']
  readonly brainFailure?: string
  readonly linkedThreadId?: ThreadId
  /** Live title of `linkedThreadId` from the threads cache, overriding the historical snapshot in `message.refs`. */
  readonly linkedThreadTitle?: string
  readonly linkedDecision?: Decision
  /** Artifacts written during the turn this reply closed; rendered as clickable capsules. */
  readonly assets?: ReadonlyArray<AssetRecord>
  readonly assetApi?: ApiClient
  readonly bookmarks?: MessageBookmarks | undefined
  readonly onOpenAsset?: (assetId: string) => void
  readonly isActiveThreadAnchor?: boolean
  readonly onOpenThreadById?: (threadId: ThreadId) => void
  readonly onReply?: (quote: QuoteRef) => void
  readonly onShare?: (trigger: HTMLButtonElement) => void
  readonly onAnswerDecision?: (params: {
    readonly decision: Decision
    readonly status: 'approved' | 'rejected'
    readonly answer?: JsonValue
  }) => Promise<void>
  readonly onLoadAppPreview?: (appId: string, version?: string) => Promise<string>
}

export function MessageItem({
  assistantName = defaultAssistantName,
  disclosure,
  message,
  readReceipt,
  brainQueue,
  steerBrain,
  brainFailure,
  linkedThreadId,
  linkedThreadTitle,
  linkedDecision,
  assets,
  assetApi,
  bookmarks,
  onOpenAsset,
  isActiveThreadAnchor = false,
  onOpenThreadById,
  onReply,
  onShare,
  onAnswerDecision,
  onLoadAppPreview,
}: MessageItemProps) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  async function handleCopyMessage() {
    const ok = await copyTextToClipboard(message.content)
    if (!mountedRef.current) return
    setCopyStatus(ok ? 'copied' : 'failed')
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      if (mountedRef.current) setCopyStatus('idle')
    }, ok ? 1800 : 2200)
  }
  const meta = extractMessageMeta(message)
  const resolvedThreadId = linkedThreadId ?? meta.linkedThreadId
  const isUser = message.role === 'user'
  const isSystem = message.role === 'system'
  const isFactStatus = isWorldFactStatus(message)


  const openThread = resolvedThreadId && resolvedThreadId !== message.threadId && onOpenThreadById
    ? () => onOpenThreadById(resolvedThreadId)
    : undefined
  const threadTitle = linkedThreadTitle?.trim() || message.refs.flatMap((ref) => ref && typeof ref === 'object' && 'kind' in ref
    && ref.kind === 'thread' && 'threadId' in ref && ref.threadId === resolvedThreadId
    && 'title' in ref && typeof ref.title === 'string' ? [ref.title] : [])[0]
  const scheduleRef = message.refs.flatMap((ref) => {
    if (!ref || typeof ref !== 'object' || !('kind' in ref) || ref.kind !== 'schedule') return []
    const title = 'title' in ref && typeof ref.title === 'string' ? ref.title.trim() : ''
    return title ? [{ title }] : []
  })[0]
  const quote = message.refs.find(Schema.is(QuoteRef))
  const quoteBlock = quote ? (
    <button type="button" data-testid={`message-quote-${message.id}`}
      className={cn(
        'mb-2 block w-full min-w-0 cursor-pointer rounded-lg border-l-2 px-3 py-1.5 text-left text-xs transition-colors',
        isUser ? 'damiao-user-quote border-amber-300/80 text-zinc-100' : 'border-[#d99b26] bg-[var(--damiao-surface-quote)] text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-subtle-hover)]',
      )}
      onClick={(event) => {
        const lane = event.currentTarget.closest('[data-conversation-lane]')
        const target = document.getElementById(`message-${quote.messageId}`)
        if (!target || !lane?.contains(target)) return
        const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        target.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'center' })
        if (!reducedMotion) target.animate?.([
          { boxShadow: '0 0 0 3px rgba(245, 175, 50, 0.35)' },
          { boxShadow: '0 0 0 0 rgba(245, 175, 50, 0)' },
        ], { duration: 1200 })
      }}
    >
      <span className="block font-medium">{quote.role === 'user' ? '你' : assistantName}</span>
      <span className="block truncate" title={quote.excerpt}>{quote.excerpt}</span>
    </button>
  ) : null

  const threadTrigger = openThread && (threadTitle || !linkedDecision) ? (
    <Button
      variant="ghost"
      size="xs"
      data-testid={`message-open-thread-${message.id}`}
      onClick={openThread}
      className={cn('h-6 min-w-0 max-w-full rounded-full px-2 text-[11px] text-[var(--damiao-text-secondary)]',
        threadTitle ? 'mt-2 shrink border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]/70 pointer-coarse:min-h-10' : 'damiao-message-action',
      )}
    >
      <MessagesSquare className="h-3 w-3" strokeWidth={1.5} />
      <span className="truncate">{threadTitle ? `进入旁聊：${threadTitle}` : '打开话题'}</span>
    </Button>
  ) : null

  const copyTrigger = message.content.trim() ? (
    <Button
      variant="ghost"
      size="xs"
      data-testid={`message-copy-${message.id}`}
      data-copy-status={copyStatus}
      aria-label={copyStatus === 'copied' ? '已复制消息' : copyStatus === 'failed' ? '复制失败' : '复制消息'}
      onClick={() => void handleCopyMessage()}
      className={cn(
        'damiao-message-action h-6 rounded-full px-2 text-[11px]',
        copyStatus === 'copied'
          ? 'text-emerald-600 dark:text-emerald-400'
          : copyStatus === 'failed'
            ? 'text-[var(--damiao-danger-text)]'
            : 'text-[var(--damiao-text-secondary)]',
      )}
    >
      {copyStatus === 'copied' ? (
        <Check className="h-3 w-3" strokeWidth={1.75} />
      ) : (
        <Copy className="h-3 w-3" strokeWidth={1.5} />
      )}
      <span aria-live="polite">{copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败' : '复制'}</span>
    </Button>
  ) : null

  const replyTrigger = onReply && message.role !== 'system' && message.content.trim() ? (
    <Button
      variant="ghost"
      size="xs"
      data-testid={`message-reply-${message.id}`}
      onClick={() => {
        if (message.role !== 'system') onReply({ kind: 'quote', messageId: message.id, role: message.role, excerpt: quoteExcerpt(message.content) })
      }}
      className="damiao-message-action h-6 rounded-full px-2 text-[11px] text-[var(--damiao-text-secondary)]"
    >
      <Reply className="h-3 w-3" strokeWidth={1.5} />
      <span>回复</span>
    </Button>
  ) : null

  const shareTrigger = onShare && message.content.trim() && !isFactStatus ? (
    <Button
      variant="ghost"
      size="xs"
      data-testid={`message-share-${message.id}`}
      aria-haspopup="dialog"
      onClick={(event) => onShare(event.currentTarget)}
      className="damiao-message-action h-6 rounded-full px-2 text-[11px] text-[var(--damiao-text-secondary)]"
    >
      <Share2 className="h-3 w-3" strokeWidth={1.5} />
      <span>分享</span>
    </Button>
  ) : null

  const bookmarked = bookmarks?.ids?.has(message.id) ?? false
  const bookmarkPending = bookmarks?.pending.has(message.id) ?? false
  const bookmarkTrigger = bookmarks && !isSystem ? (
    <Button
      variant="ghost"
      size="xs"
      data-testid={`message-bookmark-${message.id}`}
      aria-label={bookmarked ? '已收藏，点击取消收藏' : '收藏消息'}
      aria-pressed={bookmarked}
      aria-busy={bookmarkPending}
      disabled={!bookmarks.ids || bookmarkPending}
      onClick={() => bookmarks.toggle(message.id)}
      className={cn(
        'damiao-message-action h-6 rounded-full px-2 text-[11px]',
        bookmarked ? 'text-[var(--damiao-text-primary)]' : 'text-[var(--damiao-text-secondary)]',
      )}
    >
      <Bookmark className="size-3" fill={bookmarked ? 'currentColor' : 'none'} strokeWidth={1.5} />
      <span>{bookmarked ? '已收藏' : '收藏'}</span>
    </Button>
  ) : null

  if (message.silent && message.role === 'assistant' && message.threadId === null && isFactStatus) {
    return (
      <p id={`message-${message.id}`} data-testid={`world-fact-status-${message.id}`}
        className="flex items-start gap-2 px-3 py-0.5 text-xs leading-5 text-[var(--damiao-text-secondary)]">
        <Layers className="mt-1 size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
        <span className="min-w-0 wrap-anywhere">{message.content}</span>
      </p>
    )
  }

  if (isUser) {
    const readLabel = readReceipt
      ? readReceipt.note
        ? `已读 · ${readReceipt.note}`
        : '已读'
      : null

    return (
      <article
        id={`message-${message.id}`}
        data-testid={`message-item-${message.id}`}
        data-role="user"
        className="group flex flex-col items-end"
      >
        <div
          className={cn(
            'damiao-user-bubble ml-auto min-w-0 max-w-[88%] rounded-2xl rounded-tr-sm px-3.5 py-3 text-zinc-50 sm:max-w-[80%] sm:px-4.5',
            isActiveThreadAnchor ? 'ring-2 ring-[var(--damiao-focus-color)] ring-offset-2 ring-offset-[var(--damiao-bg-canvas)]' : '',
          )}
        >
          {quoteBlock}
          <div className="damiao-msg-enter whitespace-pre-wrap wrap-anywhere text-[14px] leading-[1.65] tracking-[-0.005em] text-zinc-50">
            {renderUserPlainTextWithLinks(message.content)}
          </div>
        </div>

        <div className="mt-1 flex max-w-[88%] flex-wrap items-center justify-end gap-x-2 px-1 sm:max-w-[80%]">
          {threadTrigger}
          {copyTrigger}
          {bookmarkTrigger}
          {replyTrigger}
          {shareTrigger}
          <span className="text-[11px] text-[var(--damiao-text-muted)] tabular-nums">
            {formatShortTime(message.createdAt)}
          </span>
          {readReceipt ? (
            <span
              data-testid={`message-read-receipt-${message.id}`}
              title={readLabel ?? '已读'}
              className="inline-flex items-center gap-1 text-[11px] text-[var(--damiao-text-secondary)]"
            >
              <CheckCheck className="h-3.5 w-3.5 text-emerald-600/90 dark:text-emerald-400/90" strokeWidth={1.75} />
              <span>{readLabel}</span>
            </span>
          ) : brainFailure ? (
            <span
              data-testid={`message-brain-failure-${message.id}`}
              title={brainFailure}
              className="inline-flex max-w-full items-center gap-1 truncate text-[11px] text-[var(--damiao-danger-text)] sm:max-w-[360px]"
            >
              <CircleX className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
              <span className="truncate">回复失败 · {brainFailure}</span>
            </span>
          ) : steerBrain && canSteerMessage(brainQueue, message) ? (
            <QueuedMessageActions message={message} steerBrain={steerBrain} />
          ) : (
            <span
              data-testid={`message-sent-status-${message.id}`}
              className="text-[11px] text-[var(--damiao-text-muted)]"
            >
              已发送
            </span>
          )}
        </div>
      </article>
    )
  }

  if (isSystem) {
    return (
      <article
        id={`message-${message.id}`}
        data-testid={`message-item-${message.id}`}
        data-role="system"
        className="group flex flex-col items-start"
      >
        <div
          className={cn(
            'min-w-0 max-w-[92%] rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3.5 py-2.5 text-[var(--damiao-text-secondary)] sm:max-w-[88%]',
            isActiveThreadAnchor ? 'ring-1 ring-[var(--damiao-focus-color)]' : '',
          )}
        >
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge variant="outline" className="text-[10px]">系统</Badge>
              <span className="text-[11px] text-[var(--damiao-text-muted)] tabular-nums">
                {formatShortTime(message.createdAt)}
              </span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
              {copyTrigger}
              {shareTrigger}
              {threadTrigger}
            </div>
          </div>
          {quoteBlock}
          <MarkdownContent content={message.content} compact />
        </div>
      </article>
    )
  }

  const trace = message.refs.find(Schema.is(TurnTraceRef))
  const assistantBubble = (
    <div
      data-testid={`assistant-reply-body-${message.id}`}
      className={cn(
        'min-w-0 max-w-[92%] px-1.5 py-0.5 sm:max-w-[88%]',
        isActiveThreadAnchor ? 'rounded-xl ring-1 ring-[var(--damiao-focus-color)] ring-offset-2 ring-offset-[var(--damiao-bg-canvas)]' : '',
      )}
    >
      {quoteBlock}
      <MarkdownContent content={message.content} compact={message.threadId !== null} className={trace ? undefined : 'damiao-msg-enter'} />
      {meta.historicalNotes.length > 0 ? (
        <div className="mt-2 space-y-1 whitespace-pre-wrap wrap-anywhere text-xs text-[var(--damiao-text-secondary)]">
          {meta.historicalNotes.map((note) => <p key={note}>{note}</p>)}
        </div>
      ) : null}
    </div>
  )

  return (
    <article
      id={`message-${message.id}`}
      data-testid={`message-item-${message.id}`}
      data-role="assistant"
      className="group flex flex-col items-start"
    >
      <div className="mb-1 flex w-full max-w-[92%] items-center justify-between gap-1 px-0.5 sm:max-w-[88%] sm:gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] font-semibold text-[var(--damiao-text-primary)]">
            <span className="size-5 shrink-0 overflow-hidden rounded-full">
              <img src="/favicon-64x64.png" alt="" draggable={false} className="size-full rounded-full object-cover" />
            </span>
            <span className="truncate">{assistantName}</span>
          </span>
          <span className="text-[11px] text-[var(--damiao-text-muted)] tabular-nums">
            {formatShortTime(message.createdAt)}
          </span>
          {scheduleRef ? (
            <span
              data-testid={`message-schedule-meta-${message.id}`}
              title={scheduleRef.title}
              className="inline-flex min-w-0 max-w-[16rem] items-center gap-1 truncate text-[11px] text-[var(--damiao-text-muted)]"
            >
              <Clock className="h-3 w-3 shrink-0 opacity-75" strokeWidth={1.5} />
              <span className="truncate">{scheduleRef.title}</span>
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1">
          {threadTitle ? null : threadTrigger}
          {copyTrigger}
          {bookmarkTrigger}
          {replyTrigger}
          {shareTrigger}
        </div>
      </div>

      {trace ? (
        <TurnTrace blocks={trace.blocks} finalTextId={trace.finalTextId} final={assistantBubble}
          truncated={trace.truncated} compact={message.threadId !== null} disclosure={disclosure} />
      ) : assistantBubble}

      <div className="w-full min-w-0 max-w-[92%] sm:max-w-[88%]">
        {assets && assets.length > 0 && onOpenAsset ? (
          <AssetCapsules assets={assets} api={assetApi} onOpenAsset={onOpenAsset} />
        ) : null}
        {threadTitle ? threadTrigger : null}
        {linkedDecision && onAnswerDecision ? (
          <div className="mt-2.5">
            <DecisionCard
              decision={linkedDecision}
              onAnswer={onAnswerDecision}
              onOpenThread={onOpenThreadById}
              onOpenAnchorThread={openThread}
              onLoadAppPreview={onLoadAppPreview}
            />
          </div>
        ) : null}
      </div>
    </article>
  )
}
