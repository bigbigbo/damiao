import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ClientRequestId,
  EventSeq,
  LoopId,
  MessageId,
  type AttentionConfig,
  type AttentionLedger,
  type AttentionLoop,
  type AttentionReactResult,
  type Message,
  type ReactAttentionTouchInput,
  type UpdateAttentionLoopInput,
} from '@damiao/contracts'
import { mountDom } from './workspace-dom.js'

const TOKEN = 'f'.repeat(64)
const stamp = '2026-12-08T09:00:00.000Z'

function loop(id: string, title: string, overrides: Partial<AttentionLoop> = {}): AttentionLoop {
  return {
    id: LoopId.make(id), sourceKey: null, title, court: 'you', closeBy: 'you', probeKind: null, probeStatus: 'none',
    lane: 'any', projectKey: null, trust: 'explicit', fulfillment: false, blocking: false, state: 'open', dueAt: null,
    lastTouchedAt: null, waitedWorkUnits: 0, deferCount: 0, surfaceAfter: null, nextVerifyAt: null, closedBy: null,
    closedAt: null, closeNote: null, objectKeys: [], ...overrides,
  }
}

function ledger(overrides: Partial<AttentionLedger> = {}): AttentionLedger {
  return {
    inbound: [], filteredLowNoise: [], goals: [], items: [], active: [], tray: [], presumedDone: [], receipts: [], cards: [],
    budget: { spentTokens: 750, tokenCap: 1000, cardsToday: 1, dailyQuota: 3, prepTokens: 0, prepCap: 0 },
    today: { captured: 2, closed: 1, nextUp: null },
    whisper: [], habits: [], onboarding: { status: 'confirmed', candidates: [], hint: null },
    wrap: { active: false, captured: 0, autoClosed: 0, tomorrowFirst: null, fridayPromise: null, line: '今天没记下新事。' },
    preps: [], silentClose: [],
    ...overrides,
  }
}

function message(id: string, refs: Message['refs']): Message {
  return { id: MessageId.make(id), seq: EventSeq.make(1), threadId: null, role: 'assistant', content: '周三前要回复法务的合同意见。', refs, version: 1, createdAt: stamp }
}

async function mount(context: test.TestContext) {
  const dom = mountDom()
  const observers: Array<{ callback: IntersectionObserverCallback; disconnected: boolean }> = []
  Object.assign(globalThis, {
    IntersectionObserver: class {
      readonly entry: { callback: IntersectionObserverCallback; disconnected: boolean }
      constructor(callback: IntersectionObserverCallback) {
        this.entry = { callback, disconnected: false }
        observers.push(this.entry)
      }
      observe() {}
      unobserve() {}
      disconnect() { this.entry.disconnected = true }
    },
  })
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const root = createRoot(dom.window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity, retry: false } } })
  context.after(async () => {
    await act(() => root.unmount())
    client.clear()
    Reflect.deleteProperty(globalThis, 'IntersectionObserver')
    dom.restore()
  })
  const render = (element: ReturnType<typeof createElement>) => act(() => root.render(createElement(QueryClientProvider, { client }, element)))
  const query = (selector: string) => dom.window.document.querySelector<HTMLElement>(selector)
  const click = async (selector: string) => {
    const node = query(selector)
    assert.ok(node, `missing ${selector}`)
    await act(async () => { node.click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  }
  const intersect = async (intersectionRatio = 1) => {
    await act(async () => {
      for (const observer of observers.filter((entry) => !entry.disconnected)) {
        observer.callback([{ isIntersecting: intersectionRatio > 0, intersectionRatio } as IntersectionObserverEntry], {} as IntersectionObserver)
      }
    })
  }
  const document = dom.window.document
  const setVisibility = async (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange')) })
  }
  return { act, createElement, render, query, click, intersect, setVisibility, document }
}

test('decision card: payload refs decode, at most three buttons, exposure only once on view, react + chain + explain, closed card is inert', async (context) => {
  const ui = await mount(context)
  const { extractMessageMeta } = await import('../src/services/payloads.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const cardRef = {
    kind: 'attention_card', touchId: 'tch_1', loopId: 'loop_1', moment: 'arrival',
    options: [
      { id: 'done', label: '办完了', action: 'done', replyText: null },
      { id: 'defer', label: '晚点', action: 'defer', replyText: null },
      { id: 'drop', label: '不做了', action: 'drop', replyText: null },
    ],
    receipt: '顺手划掉了 2 件：PR #7 已合并、周报已发出。', calmCount: 2, chained: false,
  }
  const cardMessage = message('msg-card', [cardRef as never])
  const meta = extractMessageMeta(cardMessage)
  assert.equal(meta.attentionCard?.touchId, 'tch_1')
  assert.deepEqual(meta.captures, [])
  const tooMany = extractMessageMeta(message('msg-bad', [{ ...cardRef, options: [...cardRef.options, { id: 'ack', label: '知道了', action: 'ack', replyText: null }] } as never]))
  assert.equal(tooMany.attentionCard, undefined, 'a card with more than three options never renders')

  const reactions: Array<{ touchId: string; input: ReactAttentionTouchInput }> = []
  const exposed: string[] = []
  const explained: string[] = []
  let open = true
  const chainResults: Array<Pick<AttentionReactResult, 'nextTouchId' | 'nextStatus'>> = [
    { nextTouchId: null, nextStatus: 'busy' }, { nextTouchId: 'tch_2', nextStatus: 'delivered' },
  ]
  const handlers = {
    react: async (touchId: string, input: ReactAttentionTouchInput): Promise<AttentionReactResult> => {
      reactions.push({ touchId, input })
      return input.next
        ? { touchId, reaction: null, loop: null, remaining: 0, ...chainResults.shift()! }
        : { touchId, reaction: input.optionId ?? null, loop: null, remaining: 2, nextTouchId: null, nextStatus: null }
    },
    expose: (touchId: string) => { exposed.push(touchId) },
    explain: async (loopId: string) => {
      explained.push(loopId)
      return { loopId: LoopId.make(loopId), title: '回复法务', state: 'open' as const, reasonCodes: [], sentences: ['周三到期，你还没回。'], lastTouchAt: null }
    },
    dropLoop: async () => {},
    isOpen: () => open,
  }
  await ui.render(ui.createElement(MessageItem, { key: cardMessage.id, message: cardMessage, attention: handlers }))

  const buttons = ui.document.querySelectorAll('[data-testid^="attention-option-tch_1-"]')
  assert.equal(buttons.length, 3)
  const text = ui.query('[data-testid="attention-card-tch_1"]')!.textContent ?? ''
  assert.match(text, /顺手划掉了 2 件/)
  assert.match(text, /另有 2 件不急/)
  assert.deepEqual(exposed, [], 'rendering alone is not exposure')
  await ui.intersect(0.3)
  assert.deepEqual(exposed, [], 'a sliver of the card in view is not exposure')
  await ui.setVisibility('hidden')
  await ui.intersect(1)
  assert.deepEqual(exposed, [], 'a card in view behind a hidden tab is not exposure')
  await ui.setVisibility('visible')
  assert.deepEqual(exposed, ['tch_1'], 'coming back to the tab with the card in view is exposure')
  await ui.intersect(1)
  await ui.setVisibility('visible')
  assert.deepEqual(exposed, ['tch_1'], 'exposure is reported once')

  await ui.click('[data-testid="attention-explain-tch_1"]')
  assert.deepEqual(explained, ['loop_1'])
  assert.match(ui.query('[data-testid="attention-explanation-tch_1"]')!.textContent ?? '', /周三到期/)

  await ui.click('[data-testid="attention-option-tch_1-defer"]')
  assert.deepEqual(reactions[0], { touchId: 'tch_1', input: { optionId: 'defer' } })
  assert.equal(ui.query<HTMLButtonElement>('[data-testid="attention-option-tch_1-done"]')!.hasAttribute('disabled'), true)
  assert.match(ui.query('[data-testid="attention-chain-tch_1"]')!.textContent ?? '', /还有 2 件，看下一条？/)
  await ui.click('[data-testid="attention-chain-tch_1"]')
  assert.deepEqual(reactions[1], { touchId: 'tch_1', input: { next: true } })
  assert.equal(ui.query('[data-testid="attention-chain-hint-tch_1"]')!.textContent, '当前正在对话中，等这一轮说完再看下一条。',
    'mid-turn is not "nothing left"')
  assert.ok(ui.query('[data-testid="attention-chain-tch_1"]'), 'the chain stays retryable while the user is mid-turn')
  await ui.click('[data-testid="attention-chain-tch_1"]')
  assert.deepEqual(reactions[2], { touchId: 'tch_1', input: { next: true } })
  assert.equal(ui.query('[data-testid="attention-chain-tch_1"]'), null)
  assert.equal(ui.query('[data-testid="attention-chain-hint-tch_1"]'), null, 'a delivered card speaks for itself')

  open = false
  const closedMessage = message('msg-closed', [{ ...cardRef, touchId: 'tch_old' } as never])
  await ui.render(ui.createElement(MessageItem, { key: closedMessage.id, message: closedMessage, attention: handlers }))
  assert.match(ui.query('[data-testid="attention-card-tch_old"]')!.textContent ?? '', /已收起/)
  assert.equal(ui.query<HTMLButtonElement>('[data-testid="attention-option-tch_old-done"]')!.hasAttribute('disabled'), true)
  await ui.intersect()
  assert.deepEqual(exposed, ['tch_1'], 'an answered card is never exposed again')

  open = true
  chainResults.push({ nextTouchId: null, nextStatus: 'empty' })
  const emptyMessage = message('msg-empty', [{ ...cardRef, touchId: 'tch_3' } as never])
  await ui.render(ui.createElement(MessageItem, { key: emptyMessage.id, message: emptyMessage, attention: handlers }))
  await ui.click('[data-testid="attention-option-tch_3-done"]')
  await ui.click('[data-testid="attention-chain-tch_3"]')
  assert.equal(ui.query('[data-testid="attention-chain-hint-tch_3"]')!.textContent, '暂时没有其他需要处理的事项了。')
  assert.equal(ui.query('[data-testid="attention-chain-tch_3"]'), null, 'nothing left: no button to press again')
})

test('capture capsule: 已记下 echo under the reply, the X drops a new loop in one click, an update to an older loop has no X', async (context) => {
  const ui = await mount(context)
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const dropped: string[] = []
  const reply = message('msg-reply', [
    { kind: 'loop_capture', loopId: 'loop_9', title: '周三前回复法务合同意见', echo: '周三前回复法务合同意见 · 周三截止', created: true } as never,
    { kind: 'loop_capture', loopId: 'loop_8', title: '季度总结', echo: '季度总结 · 周五截止', created: false } as never,
  ])
  await ui.render(ui.createElement(MessageItem, {
    message: reply,
    attention: {
      react: async () => { throw new Error('unused') },
      expose: () => {},
      explain: async () => { throw new Error('unused') },
      dropLoop: async (loopId: string) => { dropped.push(loopId) },
      isOpen: () => false,
    },
  }))
  const capsule = ui.query('[data-testid="loop-capture-loop_9"]')!
  assert.match(capsule.textContent ?? '', /已记下：周三前回复法务合同意见 · 周三截止/)
  assert.ok(capsule.querySelector('svg'), 'the cancel affordance is an icon, not a character')
  assert.match(ui.query('[data-testid="loop-capture-loop_8"]')!.textContent ?? '', /季度总结 · 周五截止/)
  assert.equal(ui.query('[data-testid="loop-capture-drop-loop_8"]'), null, 'undoing an update must not drop the whole loop')
  await ui.click('[data-testid="loop-capture-drop-loop_9"]')
  assert.deepEqual(dropped, ['loop_9'])
  assert.match(ui.query('[data-testid="loop-capture-loop_9"]')!.textContent ?? '', /已撤销/)
  assert.equal(ui.query('[data-testid="loop-capture-drop-loop_9"]'), null)
})

test('Live Desk v2: tray apart from active, presumed_done confirm/reopen, 7-day receipts undo, FocusView turns read-only', async (context) => {
  const ui = await mount(context)
  const { FocusView } = await import('../src/components/FocusView.js')
  const updates: Array<{ loopId: string; input: UpdateAttentionLoopInput }> = []
  const calm = loop('loop_calm', '等设计稿', { court: 'them' })
  const user = loop('loop_a', '回复法务合同意见', {
    dueAt: new Date(Date.now() - 60_000).toISOString(), deferCount: 1, sourceKey: '', objectKeys: ['   ', 'JIRA-01'],
  })
  const data = ledger({
    active: [loop('loop_m', '整理资料', { court: 'me' }), loop('loop_t', '等报价', { court: 'them' }),
      loop('loop_d', '通知值班', { court: 'time' }), user, calm],
    tray: [{ loop: calm, reasonCode: 'progress_only', sentence: '有进展但还不需要你出手。' }],
    presumedDone: [loop('loop_p', '修复登录 CI', { state: 'presumed_done', closeNote: 'CI 转绿，但没看到合并。' })],
    receipts: [{ loop: loop('loop_r', 'PR #7 合并', { state: 'soft_closed', closeNote: 'PR #7 已合并。' }), undoUntil: '2026-12-15T09:00:00.000Z' }],
    today: { captured: 2, closed: 1, nextUp: '回复法务合同意见' },
  })
  const render = (snapshot: AttentionLedger) => ui.render(ui.createElement(FocusView, {
    brief: [],
    onOpenThread: () => {},
    attentionDesk: { ledger: snapshot, onUpdateLoop: async (loopId: string, input: UpdateAttentionLoopInput) => { updates.push({ loopId, input }) } },
  }))
  await render(data)

  assert.equal(ui.query('[data-testid="focus-toggle-raw-editor"]'), null, 'v2 has no FOCUS.md raw editor')
  assert.equal(ui.query('[data-testid="focus-items-section"]'), null)
  const summary = ui.query('[data-testid="attention-desk-summary"]')!.textContent ?? ''
  assert.match(summary, /今天新增 2 件，完成 1 件/)
  assert.doesNotMatch(summary, /今日主动提醒/)
  const todo = ui.query('[data-testid="focus-tab-todo"]')!
  assert.equal(todo.getAttribute('aria-selected'), 'true')
  assert.match(todo.textContent ?? '', /待办 2/)
  assert.match(ui.query('[data-testid="focus-view"]')!.textContent ?? '', /待确认 1/)
  const active = ui.query('[data-testid="attention-active-section"]')!
  assert.deepEqual([...active.children].map((section) => section.getAttribute('data-testid')), ['attention-user-section', 'attention-following-section'])
  assert.ok(ui.query('[data-testid="attention-user-section"] [data-testid="attention-loop-loop_a"] [data-tone="danger"]'))
  assert.match(ui.query('[data-testid="attention-loop-loop_a"]')!.textContent ?? '', /待你处理.*已逾期.*已延后 1 次/)
  const objects = ui.query('[data-testid="attention-loop-loop_a"]')!.querySelectorAll('[title]')
  assert.deepEqual([...objects].map((object) => object.getAttribute('title')), ['JIRA-01'])
  const done = ui.query('[data-testid="attention-loop-loop_a-done"]')!
  const confirm = ui.query('[data-testid="attention-loop-loop_p-done"]')!
  assert.equal(done.classList.contains('focus-tone'), false)
  assert.equal(confirm.classList.contains('focus-tone'), false)
  assert.ok(done.classList.contains('hover:bg-[var(--damiao-surface-subtle-hover)]'))
  assert.ok(confirm.classList.contains('bg-linear-to-b'))
  assert.match(ui.query('[data-testid="attention-following-section"]')!.textContent ?? '', /处理中.*等对方.*到点提醒/)
  assert.equal(ui.query('[data-testid="attention-active-section"] [data-testid="attention-loop-loop_calm"]'), null)
  assert.equal(ui.query('[data-testid="focus-goals-section"]'), null)
  assert.equal(ui.query('[data-testid="attention-tray-toggle"]')!.getAttribute('aria-expanded'), 'false')
  assert.equal(ui.query('[data-testid="attention-loop-loop_calm"]'), null)
  await ui.click('[data-testid="attention-tray-toggle"]')
  assert.match(ui.query('[data-testid="attention-tray-section"]')!.textContent ?? '', /有进展但还不需要你出手/)
  await ui.click('[data-testid="attention-tray-toggle"]')
  const receipts = ui.query('[data-testid="attention-receipts-section"]')!
  assert.ok(receipts.closest('[role="tabpanel"][hidden]'))
  await ui.click('[data-testid="focus-tab-records"]')
  assert.equal(receipts.closest('[hidden]'), null)
  assert.ok(active.closest('[role="tabpanel"][hidden]'))
  assert.match(receipts.textContent ?? '', /PR #7 已合并。 · .*前可撤销/)
  assert.match(ui.query('[data-testid="attention-budget-details"]')!.textContent ?? '', /今日智能额度已用 75%/)

  await ui.click('[data-testid="attention-loop-loop_r-undo_close"]')
  await ui.click('[data-testid="focus-tab-todo"]')
  await ui.click('[data-testid="attention-loop-loop_p-done"]')
  await ui.click('[data-testid="attention-loop-loop_p-reopen"]')
  await ui.click('[data-testid="attention-loop-loop_a-defer"]')
  assert.deepEqual(updates, [
    { loopId: 'loop_r', input: { action: 'undo_close' } },
    { loopId: 'loop_p', input: { action: 'done' } },
    { loopId: 'loop_p', input: { action: 'reopen' } },
    { loopId: 'loop_a', input: { action: 'defer' } },
  ])
  await render({ ...data, tray: [], active: [], presumedDone: [] })
  await render({ ...data, active: [calm], presumedDone: [] })
  assert.equal(ui.query('[data-testid="attention-tray-toggle"]')!.getAttribute('aria-expanded'), 'true')
})

test('Settings: working hours go through authenticated PUT, without quota or token inputs', async (context) => {
  const ui = await mount(context)
  const { createApiClient } = await import('../src/services/api.js')
  const { AttentionSettingsPanel } = await import('../src/components/AttentionSettingsPanel.js')
  const on = { work: true, personal: true }
  let config: AttentionConfig = {
    dailyQuota: 3, dailyTokenCap: 20000, arrivalHour: 9, wrapHour: 18, prepDailyCap: 0,
    moments: { arrival: on, shift: on, ps: on, wrap: on }, mutedUntil: null, silentProbes: { gh_pr: true, jira: true, git_ref: true, calendar: true },
  }
  const puts: unknown[] = []
  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    generateRequestId: () => ClientRequestId.make('req-attention'),
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'http://127.0.0.1:17471/v1/attention/config')
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${TOKEN}`)
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Partial<AttentionConfig>
        puts.push(body)
        config = { ...config, ...body }
      }
      return new Response(JSON.stringify(config), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  await ui.render(ui.createElement(AttentionSettingsPanel, { api, hasToken: true }))
  await ui.act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  assert.equal(ui.query('[data-testid^="attention-engine-"]'), null)
  assert.equal(ui.query('[data-testid^="attention-quota-"]'), null)
  assert.equal(ui.query('[data-testid="attention-token-cap"]'), null)
  const [, arrival, wrap] = ui.document.querySelectorAll<HTMLSelectElement>('[data-testid="attention-settings-card"] select')
  assert.deepEqual([arrival!.value, wrap!.value], ['9', '18'])
  await ui.act(async () => {
    arrival!.value = '11'
    arrival!.dispatchEvent(new (arrival!.ownerDocument.defaultView!).Event('change', { bubbles: true }))
  })
  assert.deepEqual(puts, [{ arrivalHour: 11 }])
})
