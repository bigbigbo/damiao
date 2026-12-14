import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, LoopId, MessageId, type AttentionInboundItem, type AttentionLedger, type WorldFact, type AttentionReceiptRef, type Message } from '@damiao/contracts'
import { mountDom } from './workspace-dom.js'

const stamp = new Date().toISOString()
const item: AttentionInboundItem = { loopId: LoopId.make('loop-custom'), source: 'arbitrary-plugin', sourceLabel: '任意来源',
  sender: 'Jakob', title: '确认下午安排', summary: '刚问你三点如何', askLine: '现在回复吗？', urgent: true, updatedAt: stamp, touchId: null }
const filtered = { touchId: 'touch-ignore', id: 'ignored-1', source: 'arbitrary-plugin', threadId: 'thread-1',
  threadTitle: '新动态', sender: 'Pat', summary: '普通订阅动态', timestamp: stamp }
const fact: WorldFact = { id: 'fact-one', factKey: 'service-window', summary: '服务维护', impact: 'global', scopeTags: ['环境'],
  deadlineAt: stamp, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), sourceRef: null, status: 'active',
  observedAt: stamp, createdAt: stamp, updatedAt: stamp }
function ledger(overrides: Partial<AttentionLedger> = {}): AttentionLedger {
  return { desk: { worldFacts: [fact, { ...fact, id: 'fact-two', impact: 'normal' }], candidates: [item], filtered: [filtered],
    activity: [{ id: 'attached', at: stamp, kind: 'attached', title: '已有事项', summary: '收到回复' },
      { id: 'receipt', at: stamp, kind: 'receipt', title: '核对完成', summary: '验收通过' }], dayStart: stamp }, inbound: [item], filteredLowNoise: [filtered], goals: [], items: [], active: [], tray: [], presumedDone: [], receipts: [], cards: [],
    budget: { spentTokens: 0, tokenCap: 20000, cardsToday: 0, dailyQuota: 3, prepTokens: 0, prepCap: 0 },
    today: { captured: 0, closed: 0, nextUp: null }, whisper: [], habits: [], onboarding: { status: 'confirmed', candidates: [], hint: null },
    wrap: { active: false, captured: 0, autoClosed: 0, tomorrowFirst: null, fridayPromise: null, line: '今天暂无新事项' }, preps: [], silentClose: [], ...overrides }
}

async function mount(t: test.TestContext) {
  const dom = mountDom()
  const { act, createElement: h, StrictMode, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { DeskLedger } = await import('../src/components/DeskLedger.js')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false, gcTime: Infinity } } })
  const root = createRoot(dom.window.document.getElementById('root')!)
  t.after(async () => { await act(() => root.unmount()); client.clear(); dom.restore() })
  const settle = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
  const render = async (node: ReturnType<typeof h>) => {
    await act(() => root.render(h(StrictMode, null, h(QueryClientProvider, { client }, node))))
    await settle()
  }
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => dom.window.document.querySelector<T>(selector)
  const click = async (selector: string) => {
    assert.ok(query(selector), selector)
    await act(async () => { query(selector)!.focus(); query(selector)!.click() })
    await settle()
  }
  const clickText = async (text: string) => {
    const button = [...dom.window.document.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent?.trim() === text)
    assert.ok(button, `missing ${text}`)
    await act(async () => button.click())
    await settle()
  }
  type Props = import('../src/components/DeskLedger.js').DeskLedgerProps
  function Harness(props: Partial<Props>) {
    const [open, setOpen] = useState(true)
    return h('div', null, h('button', { onClick: () => setOpen(true), 'data-testid': 'open' }, '打开值班底账'),
      h(DeskLedger, { open, onOpenChange: setOpen, ledger: ledger(),
        onChat() {}, onFeedback: async () => {}, onEditFact: async () => {}, onRescue: async () => {}, ...props }))
  }
  return { ...dom, act, h, render, settle, query, click, clickText, Harness }
}

test('the three tabs have neutral labels, loading and distinct empty states', async (t) => {
  const m = await mount(t)
  await m.render(m.h(m.Harness, { ledger: undefined }))
  assert.match(m.query('[role="status"]')!.textContent!, /正在读取值班底账/)
  await m.render(m.h(m.Harness, { ledger: ledger({ desk: { worldFacts: [], candidates: [], activity: [], filtered: [], dayStart: stamp } }) }))
  const dialog = m.query('[role="dialog"]')!
  const tabs = [...dialog.querySelectorAll('[role="tab"]')]
  assert.deepEqual(tabs.map((tab) => tab.textContent), ['当前白板态势', '新活候选', '今日流水'])
  assert.equal(dialog.querySelector('[data-unread], [data-badge]'), null)
  assert.match(dialog.textContent!, /当前没有生效的态势/)
  await m.click('[data-testid="desk-tab-candidates"]')
  assert.match(dialog.textContent!, /目前没有新活候选/)
  await m.click('[data-testid="desk-tab-flow"]')
  assert.match(dialog.textContent!, /今天还没有感知流水/)
  assert.doesNotMatch(dialog.textContent!, /已读|未读|待看|清零/)
})

test('facts can be corrected inline or dismissed, and failures leave the draft available', async (t) => {
  const m = await mount(t)
  const calls: unknown[] = []
  let fail = true
  await m.render(m.h(m.Harness, { onEditFact: async (id, patch) => {
    calls.push([id, patch])
    if (fail) throw new Error('暂不可用')
  } }))
  const row = m.query('[data-testid="desk-fact-fact-one"]')!
  assert.match(row.textContent!, /服务维护.*全局态势.*到期.*硬死线/)
  assert.match(m.query('[data-testid="desk-fact-fact-two"]')!.textContent!, /普通态势/)
  await m.clickText('更正')
  const change = async (input: HTMLInputElement, value: string) => m.act(() => {
    Object.getOwnPropertyDescriptor(m.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new m.window.Event('input', { bubbles: true }))
  })
  await change(row.querySelector('input')!, '更新后的维护时间')
  await change(row.querySelector('[type="datetime-local"]')!, '2026-12-11T18:00')
  await m.clickText('保存更正')
  assert.match(m.query('[role="alert"]')!.textContent!, /暂不可用/)
  assert.equal(row.querySelector('input')!.value, '更新后的维护时间')
  fail = false
  await m.clickText('保存更正')
  assert.equal(row.querySelector('form'), null)
  await m.clickText('作废')
  const patch = { summary: '更新后的维护时间', expiresAt: new Date('2026-12-11T18:00').toISOString() }
  assert.deepEqual(calls, [[fact.id, patch], [fact.id, patch], [fact.id, undefined]])
})

test('candidate feedback and rescue work without read acknowledgements', async (t) => {
  const m = await mount(t)
  const calls: unknown[] = []
  const gate = Promise.withResolvers<void>()
  await m.render(m.h(m.Harness, {
    onFeedback: (id, action) => { calls.push([id, action]); return gate.promise },
    onRescue: async (input) => { calls.push(input) },
  }))
  await m.click('[data-testid="desk-tab-candidates"]')
  const row = m.query(`[data-testid="desk-candidate-${item.loopId}"]`)!
  assert.match(row.textContent!, /确认下午安排.*刚问你三点如何/)
  assert.match(m.query('[role="tabpanel"]')!.textContent!, /有空再决定接不接/)
  const [claim, drop] = row.querySelectorAll('button')
  await m.act(() => { claim!.click(); drop!.click(); claim!.click() })
  assert.deepEqual(calls, [[item.loopId, 'claim']])
  assert.ok([...row.querySelectorAll('button')].every((button) => button.disabled))
  await m.act(async () => gate.resolve())
  await m.clickText('忽略')
  await m.click('[data-testid="desk-tab-flow"]')
  assert.match(m.query('[role="tabpanel"]')!.textContent!, /已并入.*已有事项.*静默回执.*核对完成.*已过滤.*普通订阅动态/)
  await m.clickText('捞回')
  assert.deepEqual(calls, [[item.loopId, 'claim'], [item.loopId, 'drop'], { touchId: filtered.touchId, itemId: filtered.id }])
})

test('candidates can open the original but unsafe protocols do not render', async (t) => {
  const m = await mount(t)
  const desk = ledger().desk!
  const href = 'http://source.example.test/original'
  const candidates = [
    { ...item, sourceUrl: href },
    { ...item, loopId: LoopId.make('data'), sourceUrl: 'data:text/html;base64,YQ==' },
    { ...item, loopId: LoopId.make('script'), sourceUrl: 'java\tscript:alert(1)' },
  ]
  await m.render(m.h(m.Harness, { ledger: ledger({ desk: { ...desk, candidates } }) }))
  await m.click('[data-testid="desk-tab-candidates"]')
  const link = m.query<HTMLAnchorElement>('[data-testid="desk-candidate-loop-custom"] a[aria-label="打开原文"]')
  assert.ok(link)
  assert.deepEqual([link.getAttribute('href'), link.target, link.rel], [href, '_blank', 'noopener noreferrer'])
  assert.equal(m.query('[data-testid="desk-candidate-data"] a, [data-testid="desk-candidate-script"] a'), null)
})

test('聊这条 closes the modal, preserves drafts and focuses the real composer without sending under StrictMode', async (t) => {
  const m = await mount(t)
  const { useState, useRef } = await import('react')
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const { createComposerSessions } = await import('../src/machines/composerSessions.js')
  const sessions = createComposerSessions()
  const session = sessions.get('main')
  session.actor.send({ type: 'CHANGE_DRAFT', value: '原有草稿' })
  t.after(() => sessions.dispose())
  let sent = 0
  function Harness() {
    const [prefill, setPrefill] = useState<{ text: string; key: number }>()
    const key = useRef(0)
    return m.h('div', null,
      m.h(MainTimeline, { messages: [], pendingDecisions: [], streamingDrafts: [], composerSession: session, composerPrefill: prefill,
        onComposerPrefillHandled: () => setPrefill(undefined), hasOlderMessages: false, isFetchingOlder: false, isLoading: false,
        onLoadOlder() {}, onOpenThreadById() {}, onSendMessage: async () => { sent++ }, onAnswerDecision: async () => {} }),
      m.h(m.Harness, { onChat: (value) => setPrefill({ text: `关于「${value.title}」（${value.summary}）：`, key: ++key.current }) }))
  }
  await m.render(m.h(Harness))
  await m.click('[data-testid="desk-tab-candidates"]')
  await m.clickText('聊这条')
  const input = m.query<HTMLTextAreaElement>('#main-composer-input')!
  assert.equal(input.value, `原有草稿\n关于「${item.title}」（${item.summary}）：`)
  assert.equal(m.window.document.activeElement, input)
  assert.equal(m.query('[role="dialog"]'), null)
  assert.equal(sent, 0)
  await m.click('[data-testid="open"]')
  await m.click('[data-testid="desk-tab-candidates"]')
  await m.clickText('聊这条')
  assert.equal(input.value.split('关于').length - 1, 2)
  assert.equal(m.window.document.activeElement, input)
  assert.equal(sent, 0)
})

test('keyboard tabs, Escape and reopening restore the default whiteboard', async (t) => {
  const m = await mount(t)
  await m.render(m.h(m.Harness))
  const facts = m.query('[data-testid="desk-tab-facts"]')!
  await m.act(() => facts.focus())
  await m.act(() => facts.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  await m.settle()
  assert.equal(m.window.document.activeElement?.getAttribute('data-testid'), 'desk-tab-candidates')
  assert.equal(facts.getAttribute('aria-selected'), 'true')
  await m.click('[data-testid="desk-tab-candidates"]')
  await m.act(() => m.query('[role="dialog"]')!.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  await m.settle()
  assert.equal(m.query('[role="dialog"]'), null)
  await m.click('[data-testid="open"]')
  assert.equal(m.query('[data-testid="desk-tab-facts"]')!.getAttribute('aria-selected'), 'true')
})

test('main timeline keeps quiet attention_receipt undo and disabled undone state', async (t) => {
  const m = await mount(t)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const ref: AttentionReceiptRef = { kind: 'attention_receipt', loopId: item.loopId, title: item.title, summary: '已确认',
    undoUntil: new Date(Date.now() + 7 * 86_400_000).toISOString() }
  const message: Message = { id: MessageId.make('receipt-message'), seq: EventSeq.make(1), role: 'assistant', threadId: null,
    content: '已自动标为已完成', refs: [ref], version: 1, createdAt: stamp }
  let calls = 0
  const props = { messages: [message], pendingDecisions: [], streamingDrafts: [], hasOlderMessages: false, isFetchingOlder: false, isLoading: false,
    onLoadOlder() {}, onOpenThreadById() {}, onSendMessage: async () => {}, onAnswerDecision: async () => {},
    attention: { react: async () => { throw new Error('not used') }, expose() {}, explain: async () => { throw new Error('not used') }, dropLoop: async () => {},
      isOpen: () => false, canUndoClose: () => true, undoClose: async (id: string) => { assert.equal(id, item.loopId); calls++ } } }
  await m.render(m.h(MainTimeline, props))
  await m.clickText('[撤销]')
  assert.equal(calls, 1)
  assert.match(m.query('[data-conversation-lane="main"]')!.textContent!, /已撤销自动完成/)
  assert.ok([...m.window.document.querySelectorAll('button')].find((node) => node.textContent === '[撤销]')!.disabled)
  await m.render(m.h(MainTimeline, { ...props, key: 'reload', attention: { ...props.attention, canUndoClose: () => false } }))
  assert.match(m.query(`[data-testid="attention-receipt-${item.loopId}"]`)!.textContent!, /已撤销/)
})

test('expired receipts cannot undo and malformed refs are ignored', async (t) => {
  const m = await mount(t)
  const { AttentionReceipt } = await import('../src/components/AttentionCard.js')
  const { extractMessageMeta } = await import('../src/services/payloads.js')
  await m.render(m.h(AttentionReceipt, { receipt: { kind: 'attention_receipt', loopId: item.loopId, title: item.title,
    summary: '', undoUntil: new Date(Date.now() - 1).toISOString() } }))
  assert.match(m.query('div[data-testid]')!.textContent!, /撤销期限已过/)
  assert.equal(m.query<HTMLButtonElement>('button')!.disabled, true)
  assert.equal(extractMessageMeta({ refs: [{ kind: 'attention_receipt', loopId: 12 }] } as unknown as Message).attentionReceipt, undefined)
})
