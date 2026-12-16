import {
  CONTINUATION_DAILY_WAIVER_LABEL, type AttentionHabit, type AttentionLedger, type AttentionLoop, type AttentionOnboarding, type AttentionWrap,
  type LoopContinuationStatus, type UpdateAttentionHabitInput, type UpdateAttentionLoopInput,
} from '@damiao/contracts'
import { useMutation } from '@tanstack/react-query'
import { Archive, BookCheck, ChevronDown, CircleDashed, Inbox, NotebookTabs, Pin, RotateCcw, ScanSearch, Sunset } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { SafeExternalLink } from './SafeExternalLink.js'
import { activeAttentionLoops, budgetPercent, COURT_LABELS, deadlineTone, formatFocusTime, undoLine } from '../services/attention.js'
import { formatApiError } from '../services/errors.js'
import { PrepNote } from './AttentionCard.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'

export interface AttentionDeskProps {
  readonly ledger: AttentionLedger | undefined
  readonly isLoading?: boolean
  readonly onUpdateLoop: (loopId: string, input: UpdateAttentionLoopInput) => Promise<unknown>
  /** Day-1 invite: yes runs one read-only local scan, no is remembered. */
  readonly onAnswerOnboarding?: (consent: boolean) => Promise<unknown>
  readonly onConfirmOnboarding?: (candidateIds: ReadonlyArray<string>) => Promise<unknown>
  readonly onUpdateHabit?: (key: string, input: UpdateAttentionHabitInput) => Promise<unknown>
}

interface LoopAction {
  readonly label: string
  readonly input: UpdateAttentionLoopInput
  readonly icon?: ReactNode
}

const CONTINUATION_LABELS: Record<LoopContinuationStatus, string> = {
  armed: '等探针确认', running: '后台核实中', waiting: '等下一次核实', done: '后台已核实', escalated: '后台核实已暂停', cancelled: '后台核实已停止',
}

function LoopRow({ loop, detail, actions, onUpdateLoop, showFacts = false, priority = false }: {
  readonly loop: AttentionLoop
  readonly detail?: string
  readonly actions: ReadonlyArray<LoopAction>
  readonly onUpdateLoop: AttentionDeskProps['onUpdateLoop']
  readonly showFacts?: boolean
  readonly priority?: boolean
}) {
  const update = useMutation({ mutationFn: (input: UpdateAttentionLoopInput) => onUpdateLoop(loop.id, input) })
  const now = Date.now()
  const deadline = loop.dueAt && deadlineTone(loop.dueAt, now)
  const snoozed = loop.surfaceAfter && Date.parse(loop.surfaceAfter) > now
  const objects = [...new Set([loop.sourceKey, ...loop.objectKeys])].filter((key): key is string => Boolean(key?.trim()))
  const inlineFacts = showFacts && !priority
  const continuation = loop.continuation
  const rowActions = continuation?.canExtend ? [{
    label: continuation.extendKind === 'daily_budget_waiver' ? CONTINUATION_DAILY_WAIVER_LABEL : '继续盯 5 轮',
    input: { action: 'extend_continuation' },
  } as const, ...actions] : actions
  return (
    <li data-testid={`attention-loop-${loop.id}`} className={cn(
      'flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2.5 sm:px-4',
      priority && 'focus-priority-row bg-[var(--damiao-surface-card)]',
    )}>
      <div className={cn('min-w-0 flex-[1_1_16rem]', inlineFacts ? 'flex flex-wrap items-center gap-x-2 gap-y-1' : 'space-y-1')}>
        <p className={cn('min-w-0 wrap-anywhere text-sm text-[var(--damiao-text-primary)]', priority ? 'font-semibold' : 'font-medium')}>
          {loop.title}<SafeExternalLink href={loop.sourceUrl} />
        </p>
        {showFacts ? <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--damiao-text-secondary)]">
          <Badge className="focus-tone" data-tone={priority ? 'warning' : undefined}>{COURT_LABELS[loop.court]}</Badge>
          {loop.dueAt ? <Badge className="focus-tone tabular-nums" data-tone={deadline || undefined}>
            {deadline === 'danger' ? '已逾期' : deadline === 'warning' ? '即将截止' : '截止'} {formatFocusTime(loop.dueAt)}
          </Badge> : null}
          {snoozed ? <Badge className="tabular-nums">暂缓到 {formatFocusTime(loop.surfaceAfter)}</Badge> : null}
          {loop.deferCount > 0 ? <span>已延后 {loop.deferCount} 次</span> : null}
          {objects.map((object) => <Badge key={object} className="max-w-full wrap-anywhere" title={object}>{object}</Badge>)}
        </div> : null}
        {continuation ? <p className="basis-full wrap-anywhere text-xs leading-5 text-[var(--damiao-text-secondary)]">
          {CONTINUATION_LABELS[continuation.status]}（{continuation.hopsUsed}/{continuation.maxHops}）
          {continuation.stageNote ? ` · ${continuation.stageNote}` : ''}
          {continuation.nextCheckAt ? ` · ${formatFocusTime(continuation.nextCheckAt)}复查` : ''}
        </p> : null}
        {detail ? <p className="wrap-anywhere text-xs leading-5 text-[var(--damiao-text-secondary)]">{detail}</p> : null}
        {update.isError ? <p role="alert" className="basis-full text-xs text-[var(--damiao-danger-text)]">{formatApiError(update.error)}</p> : null}
      </div>
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
        {rowActions.map((action: LoopAction) => {
          const done = action.input.action === 'done'
          const confirm = done && loop.state === 'presumed_done'
          return (
            <Button
              key={action.input.action}
              variant={confirm ? 'default' : done && priority ? 'outline' : 'ghost'}
              className={done && priority && !confirm ? 'border-[var(--damiao-warning-border)] bg-[var(--damiao-warning-surface)] text-[var(--damiao-warning-text)] hover:border-[var(--damiao-warning-text)]' : undefined}
              size="xs"
              data-testid={`attention-loop-${loop.id}-${action.input.action}`}
              disabled={update.isPending}
              onClick={() => update.mutate(action.input)}
            >
              {action.icon}
              <span>{action.label}</span>
            </Button>
          )
        })}
      </div>
    </li>
  )
}

function DeskSection({ testId, icon, title, count, hint, children, warning = false }: {
  readonly testId: string
  readonly icon: ReactNode
  readonly title: string
  readonly count: number
  readonly hint?: string
  readonly children: ReactNode
  readonly warning?: boolean
}) {
  return (
    <section data-testid={testId} className={cn(
      'min-w-0 rounded-lg border',
      warning ? 'border-[var(--damiao-warning-border)] bg-[var(--damiao-warning-surface)]' : 'border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]',
    )}>
      <h2 className={cn(
        'flex flex-wrap items-center gap-1.5 border-b px-3 pt-2.5 pb-2 text-sm font-semibold text-[var(--damiao-text-primary)] sm:px-4',
        warning ? 'border-[var(--damiao-warning-border)]' : 'border-[var(--damiao-border-hairline)]',
      )}>
        {icon}
        <span>{title}</span>
        <Badge className="tabular-nums">{count}</Badge>
        {hint ? <span className="text-xs font-normal text-[var(--damiao-text-secondary)]">{hint}</span> : null}
      </h2>
      {children}
    </section>
  )
}

const ACTIVE_ACTIONS: ReadonlyArray<LoopAction> = [
  { label: '已完成', input: { action: 'done' } },
  { label: '稍后再说', input: { action: 'defer' } },
  { label: '不再跟进', input: { action: 'drop' } },
]

/**
 * Taking a tray item on (办完了) tells the habits notebook "this one I wanted sooner"; putting it off or dropping it
 * says the opposite, so only the affirmative action is marked as a pull.
 */
const TRAY_ACTIONS: ReadonlyArray<LoopAction> = ACTIVE_ACTIONS.map((action) => (action.input.action === 'done'
  ? { ...action, input: { ...action.input, from: 'tray' } } : action))

/** Day-1: an invite, never a scan before the user says yes; at most three recent items to tick. */
function OnboardingInvite({ onboarding, onAnswer, onConfirm }: {
  readonly onboarding: AttentionOnboarding
  readonly onAnswer?: AttentionDeskProps['onAnswerOnboarding']
  readonly onConfirm?: AttentionDeskProps['onConfirmOnboarding']
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(onboarding.candidates.map(({ id }) => id)))
  const answer = useMutation({ mutationFn: (consent: boolean) => onAnswer!(consent) })
  const confirm = useMutation({ mutationFn: () => onConfirm!([...picked]) })
  const error = answer.error ?? confirm.error
  if (onboarding.status === 'pending' && onAnswer) {
    return (
      <section data-testid="attention-onboarding" className="space-y-2 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2.5 text-xs sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
          <p className="flex items-center gap-1.5 font-semibold text-[var(--damiao-text-primary)]">
            <ScanSearch className="h-3.5 w-3.5 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
            <span>扫描最近的待办？</span>
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Button size="xs" data-testid="attention-onboarding-yes" disabled={answer.isPending} onClick={() => answer.mutate(true)}>帮我扫一下</Button>
            <Button size="xs" variant="ghost" data-testid="attention-onboarding-no" disabled={answer.isPending} onClick={() => answer.mutate(false)}>不用</Button>
          </div>
        </div>
        <p className="leading-5 text-[var(--damiao-text-secondary)]">在本机查看近 3 天的未合并分支、待评审 PR 和日程，最多挑出 3 件。未经你同意不会读取任何内容。</p>
        {error ? <p role="alert" className="text-[11px] text-[var(--damiao-danger-text)]">{formatApiError(error)}</p> : null}
      </section>
    )
  }
  if (onboarding.status === 'scanned' && onboarding.candidates.length > 0 && onConfirm) {
    return (
      <section data-testid="attention-onboarding" className="space-y-2 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2.5 text-xs sm:px-4">
        <p className="font-semibold text-[var(--damiao-text-secondary)]">找到这几件可能待你处理的事，勾选后会帮你跟进：</p>
        <ul className="space-y-1">
          {onboarding.candidates.map((candidate) => (
            <li key={candidate.id}>
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  data-testid={`attention-onboarding-pick-${candidate.id}`}
                  checked={picked.has(candidate.id)}
                  onChange={(event) => {
                    const next = new Set(picked)
                    if (event.target.checked) next.add(candidate.id)
                    else next.delete(candidate.id)
                    setPicked(next)
                  }}
                  className="mt-0.5"
                />
                <span className="min-w-0">
                  <span className="wrap-anywhere text-[var(--damiao-text-primary)]">{candidate.title}</span>
                  {candidate.detail ? <span className="block wrap-anywhere text-[11px] text-[var(--damiao-text-muted)]">{candidate.detail}</span> : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <Button size="xs" data-testid="attention-onboarding-confirm" disabled={confirm.isPending} onClick={() => confirm.mutate()}>
          {picked.size > 0 ? `跟进这 ${picked.size} 件` : '都不用记'}
        </Button>
        {error ? <p role="alert" className="text-[11px] text-[var(--damiao-danger-text)]">{formatApiError(error)}</p> : null}
      </section>
    )
  }
  if (onboarding.status === 'scanning') {
    return <p data-testid="attention-onboarding-scanning" role="status" className="px-1 text-[11px] text-[var(--damiao-text-muted)]">正在本机扫描，请稍等...</p>
  }
  return onboarding.hint ? <p data-testid="attention-onboarding-hint" className="px-1 text-[11px] text-[var(--damiao-text-muted)]">{onboarding.hint}</p> : null
}

/** The wrap receipt: 0 tokens, refreshed in the wrap window or after a goodbye. */
function WrapReceipt({ wrap }: { readonly wrap: AttentionWrap }) {
  return (
    <section data-testid="attention-wrap" className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2 text-xs sm:px-4">
      <p className="flex items-center gap-1.5 font-semibold text-[var(--damiao-text-secondary)]">
        <Sunset className="h-3.5 w-3.5 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
        <span>今日小结</span>
      </p>
      <p className="min-w-0 wrap-anywhere leading-5 text-[var(--damiao-text-primary)]">{wrap.line}</p>
      {wrap.fridayPromise && wrap.fridayPromise.titles.length > 0 ? (
        <ul className="w-full list-disc pl-5 leading-5 text-[var(--damiao-text-secondary)]">
          {wrap.fridayPromise.titles.map((title) => <li key={title} className="wrap-anywhere">{title}</li>)}
        </ul>
      ) : null}
    </section>
  )
}

/** One row of the habits notebook: [对] pins, [不对] removes, [改] edits and pins. */
function HabitRow({ habit, onUpdate }: { readonly habit: AttentionHabit; readonly onUpdate: NonNullable<AttentionDeskProps['onUpdateHabit']> }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(habit.hour !== null ? String(habit.hour) : habit.sentence)
  const update = useMutation({
    mutationFn: (input: UpdateAttentionHabitInput) => onUpdate(habit.key, input),
    onSuccess: () => setEditing(false),
  })
  const hour = Number(draft)
  const valid = habit.hour !== null ? draft.trim() !== '' && Number.isInteger(hour) && hour >= 0 && hour <= 23 : draft.trim().length > 0 && draft.length <= 80
  const testId = `attention-habit-${habit.key}`
  return (
    <li data-testid={testId} className="space-y-1 px-3 py-2 sm:px-4">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <p className="flex min-w-0 flex-1 items-start gap-1 text-xs text-[var(--damiao-text-primary)]">
          {habit.pinned ? <Pin aria-label="已确认" className="mt-0.5 h-3 w-3 shrink-0 text-[var(--damiao-text-muted)]" strokeWidth={1.5} /> : null}
          <span className="wrap-anywhere">{habit.sentence}</span>
        </p>
        <div className="flex shrink-0 items-center gap-1">
          {habit.pinned && !habit.proposal ? null : (
            <Button variant="ghost" size="xs" data-testid={`${testId}-confirm`} disabled={update.isPending} onClick={() => update.mutate({ action: 'confirm' })}>对</Button>
          )}
          <Button variant="ghost" size="xs" data-testid={`${testId}-reject`} disabled={update.isPending} onClick={() => update.mutate({ action: 'reject' })}>不对</Button>
          <Button variant="ghost" size="xs" data-testid={`${testId}-edit`} aria-expanded={editing} disabled={update.isPending} onClick={() => setEditing((value) => !value)}>改</Button>
        </div>
      </div>
      {habit.notice ? <p className="text-[11px] text-[var(--damiao-text-muted)]">这是系统根据你的习惯自动调整的，不合适可以点「不对」。</p> : null}
      {habit.proposal ? <p className="text-[11px] text-[var(--damiao-text-muted)]">这是一条建议，点「对」确认后才会生效。</p> : null}
      {editing ? (
        <form
          className="flex flex-wrap items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            if (valid) update.mutate(habit.hour !== null ? { action: 'edit', hour } : { action: 'edit', sentence: draft.trim() })
          }}
        >
          <input
            aria-label={habit.hour !== null ? '小时（0-23）' : '修改偏好说明'}
            data-testid={`${testId}-draft`}
            type={habit.hour !== null ? 'number' : 'text'}
            min={0}
            max={23}
            maxLength={80}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="damiao-field h-7 min-w-0 flex-1 rounded-md border px-2 text-xs"
          />
          <Button type="submit" size="xs" data-testid={`${testId}-save`} disabled={!valid || update.isPending}>保存</Button>
        </form>
      ) : null}
      {update.isError ? <p role="alert" className="text-[11px] text-[var(--damiao-danger-text)]">{formatApiError(update.error)}</p> : null}
    </li>
  )
}

export function AttentionPulse({ ledger }: { readonly ledger: AttentionLedger }) {
  const { today } = ledger
  return <p data-testid="attention-desk-summary" className="text-xs leading-5 tabular-nums text-[var(--damiao-text-secondary)]">
    今天新增 {today.captured} 件，完成 {today.closed} 件
  </p>
}

/** The unfiltered desk also supports standalone use. */
export function AttentionDesk({
  ledger, isLoading = false, onUpdateLoop, onAnswerOnboarding, onConfirmOnboarding, onUpdateHabit,
  sectionFilter = 'all', children,
}: AttentionDeskProps & { readonly sectionFilter?: 'all' | 'todo' | 'records'; readonly children?: ReactNode }) {
  if (!ledger) {
    return <>
      {children}
      <p className="py-6 text-sm text-[var(--damiao-text-secondary)]">{isLoading ? '正在加载跟进事项…' : '跟进事项暂不可用。'}</p>
    </>
  }
  const { budget, today } = ledger
  const active = activeAttentionLoops(ledger)
  const candidates = new Set(ledger.desk?.candidates.map(({ loopId }) => loopId))
  const tray = ledger.tray.filter(({ loop }) => !candidates.has(loop.id))
  const needsYou = active.filter((loop) => loop.court === 'you')
  const following = active.filter((loop) => loop.court !== 'you')
  const icon = 'size-4 shrink-0 text-[var(--damiao-text-secondary)]'
  const titles = new Map(ledger.items.map((loop) => [loop.id as string, loop.title]))
  return (
    <div data-testid={sectionFilter === 'records' ? 'attention-records' : 'attention-desk'} className="space-y-3">
      {sectionFilter === 'all' ? <AttentionPulse ledger={ledger} /> : null}
      {sectionFilter !== 'records' ? <>
        <OnboardingInvite key={ledger.onboarding.status} onboarding={ledger.onboarding} onAnswer={onAnswerOnboarding} onConfirm={onConfirmOnboarding} />
        {ledger.wrap.active ? <WrapReceipt wrap={ledger.wrap} /> : null}
        {!ledger.desk && ledger.unjudged?.length ? <details data-testid="attention-unjudged" className="rounded-lg border border-[var(--damiao-border-default)] p-3 text-xs text-[var(--damiao-text-secondary)]">
          <summary className="cursor-pointer">未能判断的动态</summary>
          <ul className="mt-2 space-y-2">{ledger.unjudged.map((item) => <li key={item.unitId} className={item.directed ? 'text-[var(--damiao-text-primary)]' : undefined}>{item.quote}</li>)}</ul>
        </details> : null}
        {ledger.presumedDone.length > 0 ? (
          <DeskSection testId="attention-presumed-section" icon={<CircleDashed className="size-4 text-[var(--damiao-warning-text)]" strokeWidth={1.75} aria-hidden="true" />} title="可能已完成" count={ledger.presumedDone.length} warning>
            <ul className="divide-y divide-[var(--damiao-warning-border)]">
              {ledger.presumedDone.map((loop) => (
                <LoopRow
                  key={loop.id}
                  loop={loop}
                  detail={loop.closeNote ?? undefined}
                  showFacts={!loop.closeNote}
                  onUpdateLoop={onUpdateLoop}
                  actions={[{ label: '确认完成', input: { action: 'done' } }, { label: '还没完', input: { action: 'reopen' } }]}
                />
              ))}
            </ul>
          </DeskSection>
        ) : null}
        {children}
        <div data-testid="attention-active-section" className="space-y-4">
          {needsYou.length > 0 ? (
            <section data-testid="attention-user-section">
              <h2 className="mb-1.5 flex items-center gap-2 text-sm font-semibold">等你处理 <Badge className="focus-tone tabular-nums" data-tone="warning">{needsYou.length}</Badge></h2>
              <ul className="overflow-hidden rounded-lg border border-[var(--damiao-border-hairline)] divide-y divide-[var(--damiao-border-hairline)]">
                {needsYou.map((loop) => (
                  <LoopRow key={loop.id} loop={loop} actions={ACTIVE_ACTIONS} onUpdateLoop={onUpdateLoop} showFacts priority />
                ))}
              </ul>
            </section>
          ) : null}
          {following.length > 0 ? (
            <section data-testid="attention-following-section">
              <h2 className="mb-1.5 flex items-center gap-2 text-sm font-semibold text-[var(--damiao-text-secondary)]">助手跟进与外部进展 <Badge className="tabular-nums">{following.length}</Badge></h2>
              <ul className="divide-y divide-[var(--damiao-border-hairline)] border-y border-[var(--damiao-border-hairline)]">
                {following.map((loop) => (
                  <LoopRow key={loop.id} loop={loop} actions={ACTIVE_ACTIONS} onUpdateLoop={onUpdateLoop} showFacts />
                ))}
              </ul>
            </section>
          ) : null}
          {active.length === 0 && ledger.presumedDone.length === 0 ? (
            <p className="py-2 text-sm text-[var(--damiao-text-secondary)]">
              {tray.length > 0 ? '眼下没有需要立刻处理的事。' : '目前没有跟进中的事项。'}
            </p>
          ) : null}
        </div>
        {tray.length > 0 ? <CalmTray tray={tray} hasActive={active.length > 0 || ledger.presumedDone.length > 0} onUpdateLoop={onUpdateLoop} /> : null}
      </> : null}

      {sectionFilter !== 'todo' ? <>
        <div data-testid="attention-budget-details" className="rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] px-3 py-2.5 text-xs leading-5 sm:px-4">
          <h2 className="text-sm font-semibold">今日智能额度</h2>
          <p className="tabular-nums text-[var(--damiao-text-secondary)]">
            今日智能额度已用 {budgetPercent(budget.spentTokens, budget.tokenCap)}%（{budget.spentTokens}/{budget.tokenCap} tokens） · 提前整理 {budget.prepTokens}/{budget.prepCap} tokens
            {budget.continuationCap === null ? ` · 后台核实 ${(budget.continuationTokens ?? 0).toLocaleString()} tokens（不限）`
              : budget.continuationCap !== undefined ? ` · 后台核实 ${budget.continuationTokens ?? 0}/${budget.continuationCap} tokens` : ''}
          </p>
          {today.nextUp ? <p className="wrap-anywhere text-[var(--damiao-text-secondary)]">下一项：{today.nextUp}</p> : null}
        </div>
        {ledger.receipts.length > 0 ? (
          <DeskSection testId="attention-receipts-section" icon={<BookCheck className={icon} strokeWidth={1.5} />} title="已自动完成" count={ledger.receipts.length} hint="7 天内自动标为已完成的事项，可随时撤销">
            <ul className="divide-y divide-[var(--damiao-border-hairline)]">
              {ledger.receipts.map(({ loop, undoUntil }) => (
                <LoopRow
                  key={loop.id}
                  loop={loop}
                  detail={[loop.closeNote, undoLine(undoUntil)].filter(Boolean).join(' · ')}
                  onUpdateLoop={onUpdateLoop}
                  actions={[{ label: '撤销', input: { action: 'undo_close' }, icon: <RotateCcw className="h-3 w-3" strokeWidth={1.5} /> }]}
                />
              ))}
            </ul>
          </DeskSection>
        ) : null}

        {ledger.preps.length > 0 ? (
          <DeskSection testId="attention-preps-section" icon={<NotebookTabs className={icon} strokeWidth={1.5} />} title="提前整理的要点" count={ledger.preps.length} hint="仅整理供参考，不会替你发出或修改任何内容">
            <ul className="divide-y divide-[var(--damiao-border-hairline)]">
              {ledger.preps.map((prep) => (
                <li key={prep.loopId} className="space-y-0.5 px-3 py-2 sm:px-4">
                  <p className="wrap-anywhere text-xs font-medium text-[var(--damiao-text-primary)]">{titles.get(prep.loopId) ?? prep.loopId}</p>
                  <PrepNote testId={`attention-desk-prep-${prep.loopId}`} text={prep.text} />
                </li>
              ))}
            </ul>
          </DeskSection>
        ) : null}

        {ledger.habits.length > 0 && onUpdateHabit ? (
          <DeskSection testId="attention-habits-section" icon={<BookCheck className={icon} strokeWidth={1.5} />} title="提醒偏好" count={ledger.habits.length} hint="我记住的你的提醒习惯，你确认过的不会被自动覆盖">
            <ul className="divide-y divide-[var(--damiao-border-hairline)]">
              {ledger.habits.slice(0, 20).map((habit) => <HabitRow key={habit.key} habit={habit} onUpdate={onUpdateHabit} />)}
            </ul>
          </DeskSection>
        ) : null}

        <p className="flex items-start gap-2 text-xs leading-5 text-[var(--damiao-text-secondary)]">
          <Archive className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>memory/FOCUS.md 现在由待办自动同步生成（只读），直接修改会被覆盖；长期目标请写在 memory/GOALS.md。</span>
        </p>
      </> : null}
    </div>
  )
}

function CalmTray({ tray, hasActive, onUpdateLoop }: {
  readonly tray: AttentionLedger['tray']
  readonly hasActive: boolean
  readonly onUpdateLoop: AttentionDeskProps['onUpdateLoop']
}) {
  const [expanded, setExpanded] = useState<boolean>()
  const open = expanded ?? !hasActive
  return (
    <section data-testid="attention-tray-section" className="rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)]">
      <button
        type="button"
        data-testid="attention-tray-toggle"
        aria-expanded={open}
        onClick={() => setExpanded(!open)}
        className="focus-summary flex w-full items-center gap-2 px-3 py-2.5 text-left text-xs text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-hover)] sm:px-4"
      >
        <Inbox className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
        <span className="min-w-0 flex-1"><span className="font-semibold text-[var(--damiao-text-primary)]">稍后列表</span> · {tray.length} 件不急{open ? '' : '，点击展开'}</span>
        <ChevronDown className={cn('size-4 shrink-0', open && 'rotate-180')} aria-hidden="true" />
      </button>
      {open ? <ul className="divide-y divide-[var(--damiao-border-hairline)] border-t border-[var(--damiao-border-hairline)]">
        {tray.map((item) => (
          <LoopRow key={item.loop.id} loop={item.loop} detail={item.sentence} actions={TRAY_ACTIONS} onUpdateLoop={onUpdateLoop} />
        ))}
      </ul> : null}
    </section>
  )
}
