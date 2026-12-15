import type {
  AttentionCardOption, AttentionCardRef, AttentionExplanation, AttentionLedger, AttentionPsRef, AttentionReactResult,
  LoopCaptureRef, ReactAttentionTouchInput,
  AttentionReceiptRef,
} from '@damiao/contracts'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Check, CircleHelp, ClipboardList, CornerDownRight, NotebookPen, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { queryKeys } from '../queries/keys.js'
import { calmLine, captureLine, chainLine } from '../services/attention.js'
import { formatApiError } from '../services/errors.js'
import { MarkdownContent } from './MarkdownContent.js'
import { Button } from './ui/button.js'

/** What a message needs from the attention engine; the app wires these to the API client. */
export interface AttentionMessageHandlers {
  readonly react: (touchId: string, input: ReactAttentionTouchInput) => Promise<AttentionReactResult>
  /** Reports that the user saw the touch; settles once the daemon recorded it, so a failed report is tried again. */
  readonly expose: (touchId: string) => Promise<unknown> | void
  /** Exposure the ledger already holds: a remount or a reload never reports the same touch twice. */
  readonly isExposed?: (touchId: string) => boolean
  /** The loop's prep as the ledger has it now: it may land after the card, or go stale. Left out, the ref's own shows. */
  readonly prepFor?: (loopId: string) => string | null
  readonly explain: (loopId: string) => Promise<AttentionExplanation>
  readonly dropLoop: (loopId: string) => Promise<void>
  readonly undoClose?: (loopId: string) => Promise<void>
  readonly canUndoClose?: (loopId: string, undoUntil: string) => boolean
  /** Unanswered cards per the ledger; a card missing from it was answered or has expired. */
  readonly isOpen: (touchId: string) => boolean
}

/** Messages can act on reminders after the current ledger has loaded. */
export function attentionHandlersFor(
  ledger: AttentionLedger | undefined,
  actions: Pick<AttentionMessageHandlers, 'react' | 'expose' | 'explain' | 'dropLoop' | 'undoClose'>,
): AttentionMessageHandlers | undefined {
  if (!ledger) return undefined
  const openCards = new Set(ledger.cards.map((card) => card.touchId))
  const exposedCards = new Set(ledger.cards.filter((card) => card.exposedAt !== null).map((card) => card.touchId))
  const preps = new Map(ledger.preps.map((prep) => [prep.loopId as string, prep.text]))
  return {
    ...actions,
    isExposed: (touchId) => exposedCards.has(touchId),
    prepFor: (loopId) => preps.get(loopId) ?? null,
    isOpen: (touchId) => openCards.has(touchId),
    canUndoClose: (loopId, undoUntil) => ledger.receipts.some((receipt) => receipt.loop.id === loopId && receipt.undoUntil === undoUntil),
  }
}

export function AttentionReceipt({ receipt, handlers }: { readonly receipt: AttentionReceiptRef; readonly handlers?: AttentionMessageHandlers }) {
  const undo = useMutation({ mutationFn: () => handlers!.undoClose!(receipt.loopId) })
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const expired = Date.parse(receipt.undoUntil) <= now
  const current = handlers?.canUndoClose?.(receipt.loopId, receipt.undoUntil) ?? true
  const undone = undo.isSuccess || (!expired && !current)
  return (
    <div data-testid={`attention-receipt-${receipt.loopId}`} className="mt-1 flex flex-wrap items-center gap-2 border-t border-dashed border-[var(--damiao-border-hairline)] pt-1 text-[11px] text-[var(--damiao-text-muted)]">
      <Check className="size-3" aria-hidden="true" />
      <span>{undone ? '已撤销自动完成' : expired ? '自动完成 · 撤销期限已过' : '已核实完成 · 7 天内可撤销'}</span>
      <button type="button" disabled={!handlers?.undoClose || expired || undone || undo.isPending}
        onClick={() => undo.mutate()} className="cursor-pointer text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)] disabled:cursor-default disabled:opacity-50">[撤销]</button>
      {undo.isError ? <span role="alert" className="text-[var(--damiao-danger-text)]">{formatApiError(undo.error)}</span> : null}
    </div>
  )
}

const EXPOSED_RATIO = 0.6

/**
 * Exposure is what the user actually saw: most of the card in view while the page is visible, both at once. One report
 * is in flight at a time; it stops watching once the daemon has it, and a failed report waits for the next view.
 */
function useExposure(touchId: string, enabled: boolean, handlers: AttentionMessageHandlers) {
  const ref = useRef<HTMLDivElement | null>(null)
  const exposeRef = useRef(handlers.expose)
  exposeRef.current = handlers.expose
  const already = handlers.isExposed?.(touchId) === true
  useEffect(() => {
    const node = ref.current
    if (!node || !enabled || already || typeof IntersectionObserver === 'undefined') return
    let inView = false
    let inFlight = false
    let done = false
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1)
      if (entry) inView = entry.isIntersecting && entry.intersectionRatio >= EXPOSED_RATIO
      check()
    }, { threshold: EXPOSED_RATIO })
    const stop = () => {
      done = true
      observer.disconnect()
      document.removeEventListener('visibilitychange', check)
    }
    function check() {
      if (done || inFlight || !inView || document.visibilityState !== 'visible') return
      inFlight = true
      Promise.resolve().then(() => exposeRef.current(touchId)).then(stop, () => { inFlight = false })
    }
    observer.observe(node)
    document.addEventListener('visibilitychange', check)
    return stop
  }, [touchId, enabled, already])
  return ref
}

/** The prep to show: the ledger's live one when the app wires it, else what the ref carried. */
const livePrep = (handlers: AttentionMessageHandlers, loopId: string, carried: string | null | undefined) =>
  (handlers.prepFor ? handlers.prepFor(loopId) : carried ?? null)

/** The single decision card: at most three buttons, the silent-close receipt, the calm count and "why". */
export function AttentionCardActions({ card, handlers }: { readonly card: AttentionCardRef; readonly handlers: AttentionMessageHandlers }) {
  const open = handlers.isOpen(card.touchId)
  const ref = useExposure(card.touchId, open, handlers)
  const prep = livePrep(handlers, card.loopId, card.prep)
  const [explaining, setExplaining] = useState(false)
  const reaction = useMutation({ mutationFn: (optionId: string) => handlers.react(card.touchId, { optionId }) })
  const chain = useMutation({ mutationFn: () => handlers.react(card.touchId, { next: true }) })
  const explanation = useQuery({
    queryKey: queryKeys.attentionExplain(card.loopId),
    queryFn: () => handlers.explain(card.loopId),
    enabled: explaining,
  })
  const answered = reaction.isSuccess || !open
  const calm = calmLine(card.calmCount)
  const chainOffer = reaction.data ? chainLine(reaction.data.remaining) : null
  const nextStatus = chain.isSuccess ? chain.data.nextStatus : null

  return (
    <div ref={ref} data-testid={`attention-card-${card.touchId}`} className="mt-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {card.options.map((option) => {
          const chosen = reaction.variables === option.id
          return (
            <Button
              key={option.id}
              variant={chosen && reaction.isSuccess ? 'subtle' : 'outline'}
              size="xs"
              data-testid={`attention-option-${card.touchId}-${option.id}`}
              disabled={answered || reaction.isPending}
              aria-busy={chosen && reaction.isPending}
              onClick={() => reaction.mutate(option.id)}
            >
              {chosen && reaction.isSuccess
                ? <Check className="h-3 w-3" strokeWidth={1.75} />
                : <CornerDownRight className="h-3 w-3 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />}
              <span>{option.label}</span>
            </Button>
          )
        })}
        <Button
          variant="ghost"
          size="xs"
          aria-label="为什么提醒这条"
          aria-expanded={explaining}
          data-testid={`attention-explain-${card.touchId}`}
          onClick={() => setExplaining((value) => !value)}
        >
          <CircleHelp className="h-3 w-3" strokeWidth={1.5} />
        </Button>
        {!open && !reaction.isSuccess ? <span className="text-[11px] text-[var(--damiao-text-muted)]">已收起</span> : null}
      </div>
      {card.receipt ? <p className="text-[11px] leading-4 text-[var(--damiao-text-secondary)]">{card.receipt}</p> : null}
      {prep ? <PrepNote testId={`attention-prep-${card.touchId}`} text={prep} /> : null}
      {calm ? <p className="text-[11px] leading-4 text-[var(--damiao-text-muted)]">{calm}，已放在「稍后列表」里。</p> : null}
      {explaining ? (
        <ul data-testid={`attention-explanation-${card.touchId}`} className="space-y-0.5 rounded-md bg-[var(--damiao-surface-recessed)]/70 px-2.5 py-1.5 text-[11px] leading-4 text-[var(--damiao-text-secondary)]">
          {explanation.isLoading ? <li>正在加载说明...</li> : null}
          {explanation.isError ? <li>{formatApiError(explanation.error)}</li> : null}
          {explanation.data?.sentences.map((sentence) => <li key={sentence}>{sentence}</li>)}
        </ul>
      ) : null}
      {reaction.isError ? <p role="alert" className="text-[11px] text-[var(--damiao-danger-text)]">{formatApiError(reaction.error)}</p> : null}
      {chainOffer && (!chain.isSuccess || nextStatus === 'busy') ? (
        <Button variant="ghost" size="xs" data-testid={`attention-chain-${card.touchId}`} disabled={chain.isPending} onClick={() => chain.mutate()}>
          <span>{chainOffer}</span>
        </Button>
      ) : null}
      {nextStatus === 'busy' ? (
        <p data-testid={`attention-chain-hint-${card.touchId}`} className="text-[11px] text-[var(--damiao-text-muted)]">当前正在对话中，等这一轮说完再看下一条。</p>
      ) : null}
      {nextStatus === 'empty' ? (
        <p data-testid={`attention-chain-hint-${card.touchId}`} className="text-[11px] text-[var(--damiao-text-muted)]">暂时没有其他需要处理的事项了。</p>
      ) : null}
    </div>
  )
}

/** Proactive Prep: talking points gathered read-only in the background. Nothing was sent or edited. */
export function PrepNote({ text, testId }: { readonly text: string; readonly testId: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div data-testid={testId} className="space-y-1">
      <Button variant="ghost" size="xs" aria-expanded={open} data-testid={`${testId}-toggle`} onClick={() => setOpen((value) => !value)}>
        <ClipboardList className="h-3 w-3 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
        <span>{open ? '收起要点' : '查看提前整理的要点'}</span>
      </Button>
      {open ? (
        <div className="space-y-1 rounded-md bg-[var(--damiao-surface-recessed)]/70 px-2.5 py-1.5 text-[11px] leading-4 text-[var(--damiao-text-secondary)]">
          <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>
          <p className="text-[var(--damiao-text-muted)]">仅整理供参考，不会替你发出或修改任何内容。</p>
        </div>
      ) : null}
    </div>
  )
}

/**
 * The P.S. light surface under a reply: the same reactions as a card plus a dismiss that leaves the loop alone, and "why".
 * 0 tokens, never a notification.
 */
function LightActions({ testId, touchId, loopId, options, handlers, onDone }: {
  readonly testId: string
  readonly touchId: string
  readonly loopId: string
  readonly options: ReadonlyArray<AttentionCardOption>
  readonly handlers: AttentionMessageHandlers
  readonly onDone?: () => void
}) {
  const [explaining, setExplaining] = useState(false)
  const reaction = useMutation({
    mutationFn: (input: ReactAttentionTouchInput) => handlers.react(touchId, input),
    onSuccess: () => onDone?.(),
  })
  const explanation = useQuery({
    queryKey: queryKeys.attentionExplain(loopId),
    queryFn: () => handlers.explain(loopId),
    enabled: explaining,
  })
  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        {options.map((option) => (
          <Button
            key={option.id}
            variant="ghost"
            size="xs"
            data-testid={`${testId}-option-${option.id}`}
            disabled={reaction.isPending || reaction.isSuccess}
            onClick={() => reaction.mutate({ optionId: option.id })}
          >
            <span>{option.label}</span>
          </Button>
        ))}
        <Button variant="ghost" size="xs" aria-label="为什么提醒这件事" aria-expanded={explaining} data-testid={`${testId}-explain`} onClick={() => setExplaining((value) => !value)}>
          <CircleHelp className="h-3 w-3" strokeWidth={1.5} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          aria-label="暂时不提醒这个"
          data-testid={`${testId}-dismiss`}
          disabled={reaction.isPending || reaction.isSuccess}
          onClick={() => reaction.mutate({ dismiss: true })}
        >
          <X className="h-3 w-3" strokeWidth={1.75} />
        </Button>
      </div>
      {explaining ? (
        <ul data-testid={`${testId}-explanation`} className="basis-full space-y-0.5 rounded-md bg-[var(--damiao-surface-recessed)]/70 px-2.5 py-1.5 text-[11px] leading-4 text-[var(--damiao-text-secondary)]">
          {explanation.isLoading ? <li>正在加载说明...</li> : null}
          {explanation.isError ? <li>{formatApiError(explanation.error)}</li> : null}
          {explanation.data?.sentences.map((sentence) => <li key={sentence}>{sentence}</li>)}
        </ul>
      ) : null}
      {reaction.isError ? <p role="alert" className="basis-full text-[11px] text-[var(--damiao-danger-text)]">{formatApiError(reaction.error)}</p> : null}
    </>
  )
}

/** A quiet handoff, or an older actionable P.S. bar that hides once answered. */
export function AttentionPsBar({ ps, handlers }: { readonly ps: AttentionPsRef; readonly handlers?: AttentionMessageHandlers }) {
  const actionable = ps.options.length > 0
  if (!actionable || !handlers) return <PsLine ps={ps} />
  return <ActionablePsBar ps={ps} handlers={handlers} />
}

function ActionablePsBar({ ps, handlers }: { readonly ps: AttentionPsRef; readonly handlers: AttentionMessageHandlers }) {
  const open = handlers.isOpen(ps.touchId)
  const [done, setDone] = useState(false)
  const ref = useExposure(ps.touchId, open && !done, handlers)
  const prep = livePrep(handlers, ps.loopId, ps.prep)
  if (!open || done) return null
  return (
    <PsLine ps={ps} exposureRef={ref}>
      <LightActions testId={`attention-ps-${ps.touchId}`} touchId={ps.touchId} loopId={ps.loopId} options={ps.options} handlers={handlers} onDone={() => setDone(true)} />
      {prep ? <div className="basis-full"><PrepNote testId={`attention-prep-${ps.touchId}`} text={prep} /></div> : null}
    </PsLine>
  )
}

function PsLine({ ps, exposureRef, children }: {
  readonly ps: AttentionPsRef
  readonly exposureRef?: React.Ref<HTMLDivElement>
  readonly children?: React.ReactNode
}) {
  return (
    <div ref={exposureRef} data-testid={`attention-ps-${ps.touchId}`} className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 border-t border-dashed border-[var(--damiao-border-hairline)] pt-1.5 text-[11px] text-[var(--damiao-text-secondary)]">
      <span className="font-medium text-[var(--damiao-text-muted)]">P.S.</span>
      <MarkdownContent content={ps.line} compact className="min-w-0 flex-1 space-y-1 text-[11px] leading-[1.5] text-[var(--damiao-text-secondary)]" />
      {children}
    </div>
  )
}

/** The "记下了" capsule under a reply; a new capture can be taken back in one click, an update to an older loop cannot. */
export function CaptureCapsule({ capture, onDrop: dropLoop }: { readonly capture: LoopCaptureRef; readonly onDrop?: (loopId: string) => Promise<void> }) {
  const onDrop = capture.created ? dropLoop : undefined
  const drop = useMutation({ mutationFn: () => onDrop!(capture.loopId) })
  return (
    <div
      data-testid={`loop-capture-${capture.loopId}`}
      className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]/80 py-0.5 pl-2.5 pr-1 text-[11px] text-[var(--damiao-text-secondary)]"
    >
      <NotebookPen className="h-3 w-3 shrink-0 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
      <span className={drop.isSuccess ? 'truncate line-through' : 'truncate'}>{captureLine(capture.echo)}</span>
      {drop.isSuccess ? <span className="shrink-0">· 已撤销</span> : onDrop ? (
        <>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            aria-label={`撤销记录：${capture.title}`}
            data-testid={`loop-capture-drop-${capture.loopId}`}
            disabled={drop.isPending}
            onClick={() => drop.mutate()}
            className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)] disabled:opacity-45"
          >
            <X className="h-3 w-3" strokeWidth={1.75} />
          </button>
        </>
      ) : null}
      {drop.isError ? <span role="alert" className="text-[var(--damiao-danger-text)]">{formatApiError(drop.error)}</span> : null}
    </div>
  )
}
