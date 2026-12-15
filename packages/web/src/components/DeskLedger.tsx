import { Dialog } from '@base-ui/react/dialog'
import type { AttentionInboundItem, AttentionLedger, RescueAttentionInboundInput, UpdateWorldFactInput, WorldFact } from '@damiao/contracts'
import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { formatFocusTime } from '../services/attention.js'
import { formatApiError } from '../services/errors.js'
import { SafeExternalLink } from './SafeExternalLink.js'
import { Button } from './ui/button.js'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs.js'

const secondary = 'text-[var(--damiao-text-secondary)]'
const rows = 'divide-y divide-[var(--damiao-border-hairline)]'
const field = 'w-full rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-subtle)] px-2 py-1.5 text-xs'

interface FactRowProps {
  readonly fact: WorldFact
  readonly pending: boolean
  readonly onEdit: (input?: UpdateWorldFactInput) => Promise<boolean>
}

function localDateTime(iso: string) {
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function FactRow({ fact, pending, onEdit }: FactRowProps) {
  const [draft, setDraft] = useState<{ summary: string; expiry: string; original: { summary: string; expiry: string } }>()
  return (
    <li className="space-y-2 py-3 first:pt-0" data-testid={`desk-fact-${fact.id}`}>
      <p className="text-sm font-medium wrap-anywhere">{fact.summary}</p>
      <div className={`flex flex-wrap gap-x-3 gap-y-1 text-xs ${secondary}`}>
        <span>{fact.impact === 'global' ? '全局态势' : '普通态势'}</span>
        <time dateTime={fact.expiresAt}>{formatFocusTime(fact.expiresAt)} 到期</time>
        {fact.deadlineAt ? <time dateTime={fact.deadlineAt}>硬死线 {formatFocusTime(fact.deadlineAt)}</time> : null}
      </div>
      {draft ? (
        <form className="space-y-2" onSubmit={async (event) => {
          event.preventDefault()
          const summary = draft.summary.trim()
          const summaryChanged = summary !== draft.original.summary
          const expiryChanged = draft.expiry !== draft.original.expiry
          if (!summaryChanged && !expiryChanged) { setDraft(undefined); return }
          if (await onEdit({
            ...(summaryChanged && { summary }),
            ...(expiryChanged && { expiresAt: new Date(draft.expiry).toISOString() }),
          })) setDraft(undefined)
        }}>
          <label className={`block text-xs ${secondary}`}>摘要
            <input className={field} autoFocus required value={draft.summary} disabled={pending}
              onChange={(event) => setDraft({ ...draft, summary: event.target.value })} />
          </label>
          <label className={`block text-xs ${secondary}`}>有效期（本地时间）
            <input className={field} type="datetime-local" required value={draft.expiry} disabled={pending}
              onChange={(event) => setDraft({ ...draft, expiry: event.target.value })} />
          </label>
          <div className="flex gap-1">
            <Button type="submit" size="xs" variant="subtle" disabled={pending || !draft.summary.trim() || Array.from(draft.summary.trim()).length > 50}>保存更正</Button>
            <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={() => setDraft(undefined)}>取消</Button>
          </div>
        </form>
      ) : (
        <div className="flex gap-1">
          <Button size="xs" variant="ghost" disabled={pending} onClick={() => {
            const original = { summary: fact.summary, expiry: localDateTime(fact.expiresAt) }
            setDraft({ ...original, original })
          }}>更正</Button>
          <Button size="xs" variant="ghost" disabled={pending} onClick={() => void onEdit()}>作废</Button>
        </div>
      )}
    </li>
  )
}

export interface DeskLedgerProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly ledger?: AttentionLedger
  readonly ledgerError?: string | null
  readonly onRetryLedger?: () => void
  readonly ledgerRetrying?: boolean
  readonly onChat: (item: AttentionInboundItem) => void
  readonly onFeedback: (loopId: string, action: 'claim' | 'drop') => Promise<unknown>
  readonly onEditFact: (id: string, input?: UpdateWorldFactInput) => Promise<unknown>
  readonly onRescue: (input: RescueAttentionInboundInput) => Promise<unknown>
}

export function DeskLedger({ open, onOpenChange, ledger, ledgerError, onRetryLedger, ledgerRetrying,
  onChat, onFeedback, onEditFact, onRescue }: DeskLedgerProps) {
  const [tab, setTab] = useState('facts')
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(new Set<string>())
  const chatting = useRef(false)
  useEffect(() => {
    if (open) chatting.current = false
    else { setTab('facts'); setError(null) }
  }, [open])

  async function run(key: string, action: () => Promise<unknown>) {
    if (inFlight.current.has(key)) return false
    inFlight.current.add(key)
    setPending(new Set(inFlight.current))
    setError(null)
    try { await action(); return true }
    catch (cause) { setError(formatApiError(cause)); return false }
    finally {
      inFlight.current.delete(key)
      setPending(new Set(inFlight.current))
    }
  }

  const desk = ledger?.desk
  const flow = desk ? [
    ...desk.activity.map((item) => ({
      key: item.id, at: item.at, title: item.title, summary: item.summary,
      label: item.kind === 'attached' ? '已并入' : '静默回执', rescue: undefined,
    })),
    ...desk.filtered.map((item) => ({
      key: `${item.touchId}:${item.id}`, at: item.timestamp, title: [item.sender, item.source].filter(Boolean).join(' · '),
      summary: item.summary, label: '已过滤', rescue: { touchId: item.touchId, itemId: item.id },
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) : []
  const unjudged = desk ? ledger.unjudged?.filter((item) => Date.parse(item.timestamp) >= Date.parse(desk.dayStart)) ?? [] : []

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop data-testid="desk-ledger-backdrop" className="fixed inset-0 z-40 bg-[var(--damiao-overlay-scrim)] backdrop-blur-[3px]" />
        <Dialog.Popup data-testid="desk-ledger" aria-modal="true" finalFocus={() => !chatting.current}
          className="fixed left-1/2 top-1/2 z-50 flex max-h-[80vh] w-[calc(100vw-32px)] max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] text-[var(--damiao-text-primary)] shadow-[var(--damiao-shadow-modal)] outline-none supports-[height:100dvh]:max-h-[80dvh]">
          <header className="flex shrink-0 items-center justify-between px-5 py-3">
            <Dialog.Title className="text-sm font-semibold">值班底账</Dialog.Title>
            <Dialog.Close aria-label="关闭值班底账" className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)]"><X className="size-4" /></Dialog.Close>
          </header>
          <Tabs value={tab} onValueChange={setTab} className="min-h-0 flex-1">
            <TabsList aria-label="值班底账" className="shrink-0 flex-wrap gap-0 px-3 sm:px-5">
              <TabsTrigger value="facts" data-testid="desk-tab-facts">当前白板态势</TabsTrigger>
              <TabsTrigger value="candidates" data-testid="desk-tab-candidates">新活候选</TabsTrigger>
              <TabsTrigger value="flow" data-testid="desk-tab-flow">今日流水</TabsTrigger>
            </TabsList>
            {error || ledgerError ? (
              <div className="shrink-0 space-y-1 border-b border-[var(--damiao-border-hairline)] px-5 py-3 text-xs text-[var(--damiao-danger-text)]">
                {error ? <p role="alert">{error}</p> : null}
                {ledgerError ? <div className="flex items-center justify-between gap-3">
                  <p role="alert" className="wrap-anywhere">暂时读不到值班底账：{ledgerError}</p>
                  {onRetryLedger ? <Button size="xs" variant="ghost" disabled={ledgerRetrying} onClick={onRetryLedger}>重试</Button> : null}
                </div> : null}
              </div>
            ) : null}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {!desk && !ledgerError ? <p role="status" className={`p-5 text-xs ${secondary}`}>{ledger ? '当前服务暂未提供值班底账。' : '正在读取值班底账…'}</p> : null}
              <TabsContent value="facts">
                {desk && (desk.worldFacts.length > 0 ? <ul className={rows}>{desk.worldFacts.map((fact) => (
                  <FactRow key={fact.id} fact={fact} pending={pending.has(fact.id)}
                    onEdit={(input) => run(fact.id, () => onEditFact(fact.id, input))} />
                ))}</ul> : <p className={`text-xs ${secondary}`}>当前没有生效的态势。</p>)}
              </TabsContent>
              <TabsContent value="candidates">
                {desk && (desk.candidates.length > 0 ? <>
                  <p className={`mb-3 text-xs ${secondary}`}>大喵先替你留着，有空再决定接不接。</p>
                  <ul className={rows}>{desk.candidates.map((item) => (
                    <li key={item.loopId} className="space-y-2 py-3 first:pt-0" data-testid={`desk-candidate-${item.loopId}`}>
                      <p className="text-sm font-medium wrap-anywhere">{item.title}<SafeExternalLink href={item.sourceUrl} /></p>
                      {item.summary && item.summary !== item.title ? <p className={`text-xs leading-5 wrap-anywhere ${secondary}`}>{item.summary}</p> : null}
                      <div className="flex flex-wrap gap-1">
                        <Button size="xs" variant="subtle" disabled={pending.has(item.loopId)} onClick={() => void run(item.loopId, () => onFeedback(item.loopId, 'claim'))}>提进 Focus</Button>
                        <Button size="xs" variant="ghost" disabled={pending.has(item.loopId)} onClick={() => void run(item.loopId, () => onFeedback(item.loopId, 'drop'))}>忽略</Button>
                        <Button size="xs" variant="ghost" disabled={pending.has(item.loopId)} onClick={() => {
                          chatting.current = true
                          onOpenChange(false)
                          onChat(item)
                        }}>聊这条</Button>
                      </div>
                    </li>
                  ))}</ul>
                </> : <p className={`text-xs ${secondary}`}>目前没有新活候选。</p>)}
              </TabsContent>
              <TabsContent value="flow">
                {desk && flow.length === 0 && unjudged.length === 0 ? <p className={`text-xs ${secondary}`}>今天还没有感知流水。</p> : null}
                <ul className={rows}>{flow.map(({ key, at, title, summary, label, rescue }) => (
                  <li key={key} className="flex items-start gap-3 py-3 first:pt-0">
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className={`flex flex-wrap gap-x-2 text-xs ${secondary}`}><span>{label}</span><time dateTime={at}>{formatFocusTime(at)}</time></p>
                      <p className="text-xs font-medium wrap-anywhere">{title}</p>
                      {summary && summary !== title ? <p className={`text-xs leading-5 wrap-anywhere ${secondary}`}>{summary}</p> : null}
                    </div>
                    {rescue ? <Button size="xs" variant="ghost" disabled={pending.has(key)} onClick={() => void run(key, () => onRescue(rescue))}>捞回</Button> : null}
                  </li>
                ))}</ul>
                {unjudged.length > 0 ? <details className="py-2">
                  <summary className={`cursor-pointer text-xs ${secondary}`}>未能判断的动态</summary>
                  <ul className={`space-y-2 pt-2 text-xs ${secondary}`}>
                    {unjudged.map((item) => <li key={item.unitId} className="wrap-anywhere">{item.quote}</li>)}
                  </ul>
                </details> : null}
              </TabsContent>
            </div>
          </Tabs>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
