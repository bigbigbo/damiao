import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ClientRequestId,
  EventSeq,
  LoopId,
  MessageId,
  type AgentEvent,
  type AttentionCardRef,
  type AttentionConfig,
  type AttentionHabit,
  type AttentionLedger,
  type AttentionLoop,
  type AttentionPsRef,
  type AttentionReactResult,
  type Message,
  type ReactAttentionTouchInput,
  type UpdateAttentionConfigInput,
  type UpdateAttentionHabitInput,
  type UpdateAttentionLoopInput,
} from '@damiao/contracts'
import { mountDom } from './workspace-dom.js'

const TOKEN = 'f'.repeat(64)
const stamp = '2026-12-08T09:00:00.000Z'
const on = { work: true, personal: true }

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
    budget: { spentTokens: 0, tokenCap: 20000, cardsToday: 0, dailyQuota: 3, prepTokens: 0, prepCap: 20000 },
    today: { captured: 0, closed: 0, nextUp: null },
    whisper: [], habits: [], onboarding: { status: 'confirmed', candidates: [], hint: null },
    wrap: { active: false, captured: 0, autoClosed: 0, tomorrowFirst: null, fridayPromise: null, line: '今天没记下新事。' },
    preps: [], silentClose: [],
    ...overrides,
  }
}

function config(overrides: Partial<AttentionConfig> = {}): AttentionConfig {
  return {
    dailyQuota: 3, dailyTokenCap: 20000, arrivalHour: 9, wrapHour: 18, prepDailyCap: 20000,
    moments: { arrival: on, shift: on, ps: on, wrap: on }, mutedUntil: null,
    silentProbes: { gh_pr: true, jira: true, git_ref: true, calendar: true }, ...overrides,
  }
}

const options = [
  { id: 'done', label: '办完了', action: 'done' as const, replyText: null },
  { id: 'defer', label: '晚点', action: 'defer' as const, replyText: null },
]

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
  const document = dom.window.document
  const render = (element: ReturnType<typeof createElement>) => act(() => root.render(createElement(QueryClientProvider, { client }, element)))
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const click = async (selector: string) => {
    const node = query(selector)
    assert.ok(node, `missing ${selector}`)
    await act(async () => { node.click() })
    await settle()
  }
  const type = async (selector: string, value: string) => {
    const input = query<HTMLInputElement>(selector)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value)
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
  }
  const intersect = async () => {
    await act(async () => {
      for (const observer of observers.filter((entry) => !entry.disconnected)) {
        observer.callback([{ isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry], {} as IntersectionObserver)
      }
    })
  }
  return { act, createElement, render, query, click, type, intersect, settle, document }
}

function handlers(open: Set<string>) {
  const reactions: Array<{ touchId: string; input: ReactAttentionTouchInput }> = []
  const exposed: string[] = []
  return {
    reactions,
    exposed,
    value: {
      react: async (touchId: string, input: ReactAttentionTouchInput): Promise<AttentionReactResult> => {
        reactions.push({ touchId, input })
        open.delete(touchId)
        return { touchId, reaction: input.optionId ?? (input.dismiss ? 'dismiss' : null), loop: null, remaining: 0, nextTouchId: null, nextStatus: null }
      },
      expose: (touchId: string) => { exposed.push(touchId) },
      explain: async (loopId: string) => ({
        loopId: LoopId.make(loopId), title: '订会议室', state: 'open' as const, reasonCodes: [], sentences: ['换挡时顺手提一句，不进主线。'], lastTouchAt: null,
      }),
      dropLoop: async () => {},
      isOpen: (touchId: string) => open.has(touchId),
    },
  }
}

test('P.S. bar: the ref decodes beside the reply (never in its text), reacts, dismisses, explains, shows prep and hides once answered', async (context) => {
  const ui = await mount(context)
  const { extractMessageMeta } = await import('../src/services/payloads.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const ps = { kind: 'attention_ps', touchId: 'tch_ps', loopId: 'loop_room', line: '顺便：「订会议室」还在你手里。', options, prep: '- 周四下午 3 点有空房\n草稿：我订了 3 号会议室。' }
  const reply: Message = {
    id: MessageId.make('msg-reply'), seq: EventSeq.make(1), threadId: null, role: 'assistant', content: '测试已经补上了。',
    refs: [ps as never], version: 1, createdAt: stamp,
  }
  const meta = extractMessageMeta(reply)
  assert.equal(meta.attentionPs?.touchId, 'tch_ps')
  assert.equal(meta.attentionCard, undefined)
  assert.equal(extractMessageMeta({ ...reply, refs: [{ ...ps, options: [...options, ...options] } as never] }).attentionPs, undefined, 'more than three options never renders')

  const open = new Set(['tch_ps'])
  const h = handlers(open)
  await ui.render(ui.createElement(MessageItem, { message: reply, attention: h.value }))
  const bar = ui.query('[data-testid="attention-ps-tch_ps"]')!
  assert.match(bar.textContent ?? '', /P\.S\.顺便：「订会议室」还在你手里。/)
  assert.ok(!(reply.content.includes('订会议室')), 'the P.S. is never part of the reply text')
  assert.deepEqual(h.exposed, [])
  await ui.intersect()
  assert.deepEqual(h.exposed, ['tch_ps'], 'seen once in view')

  await ui.click('[data-testid="attention-ps-tch_ps-explain"]')
  assert.match(ui.query('[data-testid="attention-ps-tch_ps-explanation"]')!.textContent ?? '', /换挡时顺手提一句/)
  assert.equal(ui.query('[data-testid="attention-prep-tch_ps"]')!.textContent?.includes('草稿'), false, 'prep stays folded until asked')
  await ui.click('[data-testid="attention-prep-tch_ps-toggle"]')
  assert.match(ui.query('[data-testid="attention-prep-tch_ps"]')!.textContent ?? '', /草稿：我订了 3 号会议室。.*不会替你发出/)

  await ui.click('[data-testid="attention-ps-tch_ps-dismiss"]')
  assert.deepEqual(h.reactions, [{ touchId: 'tch_ps', input: { dismiss: true } }])
  assert.equal(ui.query('[data-testid="attention-ps-tch_ps"]'), null, 'gone once dismissed')

  // An answered or expired P.S. is not in the ledger's open cards: nothing renders.
  const old: Message = { ...reply, id: MessageId.make('msg-old'), refs: [{ ...ps, touchId: 'tch_old' } as never] }
  await ui.render(ui.createElement(MessageItem, { message: old, attention: h.value }))
  assert.equal(ui.query('[data-testid="attention-ps-tch_old"]'), null)
})

test('MainTimeline: zero composer WhisperBar; shift reminders render as normal timeline AttentionCard with explicit defer time while P.S. stays intact; quiet events never notify', async (context) => {
  const ui = await mount(context)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const { parseEventSummary } = await import('../src/services/payloads.js')
  const shiftCard: AttentionCardRef = {
    kind: 'attention_card',
    touchId: 'tch_shift',
    loopId: LoopId.make('loop_b'),
    moment: 'shift',
    options: [
      { id: 'done', label: '已完成', action: 'done', replyText: null },
      { id: 'defer', label: '明早 10:00', action: 'defer', replyText: null },
      { id: 'drop', label: '不再跟进', action: 'drop', replyText: null },
    ],
    receipt: null,
    calmCount: 0,
    chained: false,
  }
  const psRef: AttentionPsRef = {
    kind: 'attention_ps',
    touchId: 'tch_ps2',
    loopId: LoopId.make('loop_a'),
    line: '「回邮件」还没处理，现在要看下吗？',
    options: [
      { id: 'done', label: '已完成', action: 'done', replyText: null },
      { id: 'defer', label: '明早 10:00', action: 'defer', replyText: null },
    ],
  }
  const timelineMessages: Message[] = [
    {
      id: MessageId.make('msg-shift'),
      seq: EventSeq.make(1),
      threadId: null,
      role: 'assistant',
      content: '「订会议室」还没处理，现在要看下吗？',
      refs: [shiftCard as never],
      createdAt: stamp,
      clientRequestId: ClientRequestId.make('req-shift'),
    },
    {
      id: MessageId.make('msg-reply-ps'),
      seq: EventSeq.make(2),
      threadId: null,
      role: 'assistant',
      content: '好的，帮你记好了。',
      refs: [psRef as never],
      createdAt: stamp,
      clientRequestId: ClientRequestId.make('req-reply-ps'),
    },
  ]
  const h = handlers(new Set(['tch_shift', 'tch_ps2']))
  await ui.render(ui.createElement(MainTimeline, {
    messages: timelineMessages,
    pendingDecisions: [],
    streamingDrafts: [],
    hasOlderMessages: false,
    isFetchingOlder: false,
    isLoading: false,
    onLoadOlder: () => {},
    onOpenThreadById: () => {},
    onSendMessage: async () => {},
    onAnswerDecision: async () => {},
    attention: h.value,
  }))

  assert.equal(ui.query('[data-testid="attention-whisper-bar"]'), null, 'floating composer WhisperBar is completely gone')
  assert.ok(ui.query('[data-testid="attention-card-tch_shift"]'), 'shift reminder renders as a normal timeline AttentionCard')
  assert.equal(ui.query('[data-testid="attention-option-tch_shift-defer"]')?.textContent?.trim(), '明早 10:00')
  assert.ok(ui.query('[data-testid="attention-ps-tch_ps2"]'), 'P.S. bar remains intact under replies')

  await ui.intersect()
  await ui.intersect()
  assert.ok(h.exposed.includes('tch_shift'))
  assert.equal(h.exposed.filter((id) => id === 'tch_shift').length, 1, 'exposure reported at most once')

  await ui.click('[data-testid="attention-option-tch_shift-defer"]')
  assert.deepEqual(h.reactions, [{ touchId: 'tch_shift', input: { optionId: 'defer' } }])

  const event = (quiet: boolean): AgentEvent => ({
    seq: EventSeq.make(3), entityId: 'msg-card', type: 'message.created', version: 1, createdAt: stamp,
    summary: { threadId: null, role: 'assistant', preview: '「回邮件」还在你手里', ...(quiet ? { quiet: true } : {}) },
  })
  assert.equal(parseEventSummary(event(true)).quiet, true, 'a non-fulfillment card is unread but never a desktop notification')
  assert.equal(parseEventSummary(event(false)).quiet, false)
})

test('a global world fact shows as one status line in the main timeline without unread or toast', async (context) => {
  const ui = await mount(context)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const { createConversationUnread } = await import('../src/services/conversationUnread.js')
  const { createConversationNotifications } = await import('../src/services/conversationNotifications.js')
  const notice: Message = {
    id: MessageId.make('freeze'), seq: EventSeq.make(2), threadId: null, role: 'assistant',
    content: '态势：周五 18:00 封版', refs: [{ kind: 'world_fact_status', factId: 'freeze' }],
    silent: true, createdAt: stamp, version: 1,
  }
  const updated = { ...notice, id: MessageId.make('freeze-update'), seq: EventSeq.make(3), content: '态势：封版改为周五 19:00' }
  const dismissed = { ...notice, id: MessageId.make('freeze-dismissed'), seq: EventSeq.make(4), content: '态势解除：封版改为周五 19:00' }
  const normal = { ...notice, id: MessageId.make('normal-reply'), seq: EventSeq.make(5), content: '这是正常回复', refs: [], silent: undefined }
  await ui.render(ui.createElement(MainTimeline, {
    messages: [notice, updated, dismissed, normal], pendingDecisions: [], streamingDrafts: [], hasOlderMessages: false,
    isFetchingOlder: false, isLoading: false, onLoadOlder() {}, onOpenThreadById() {},
    async onSendMessage() {}, async onAnswerDecision() {},
  }))
  const unread = createConversationUnread()
  unread.select(null)
  const notifications = createConversationNotifications(() => {})
  notifications.select(null)
  for (const message of [notice, updated, dismissed]) {
    const row = ui.query(`[data-testid="world-fact-status-${message.id}"]`)
    assert.equal(row?.textContent, message.content)
    assert.equal(row?.querySelector('button, .damiao-assistant-bubble, [aria-live]'), null)
    const event: AgentEvent = { type: 'message.created', entityId: message.id, seq: message.seq, version: 1, createdAt: stamp,
      summary: { threadId: null, role: message.role, preview: message.content, silent: true } }
    unread.receive(event)
    notifications.receive(event, '大喵', () => null)
  }
  assert.match(ui.query('.damiao-assistant-bubble')?.textContent ?? '', /这是正常回复/)
  assert.deepEqual(unread.getSnapshot(), {})
  assert.deepEqual(notifications.getToasts(), [])
  notifications.dispose()
})

test('Live Desk P3: Day-1 invite never scans before yes, ticks at most three; wrap receipt; prep; tray pulls are marked; no channel checkboxes', async (context) => {
  const ui = await mount(context)
  const { AttentionDesk } = await import('../src/components/AttentionDesk.js')
  const answers: boolean[] = []
  const confirmed: string[][] = []
  const updates: Array<{ loopId: string; input: UpdateAttentionLoopInput }> = []
  const calm = loop('loop_calm', '整理周报')
  const props = (data: AttentionLedger) => ({
    ledger: data,
    onUpdateLoop: async (loopId: string, input: UpdateAttentionLoopInput) => { updates.push({ loopId, input }) },
    onAnswerOnboarding: async (consent: boolean) => { answers.push(consent) },
    onConfirmOnboarding: async (ids: ReadonlyArray<string>) => { confirmed.push([...ids]) },
    onUpdateHabit: async () => {},
  })

  await ui.render(ui.createElement(AttentionDesk, props(ledger({ onboarding: { status: 'pending', candidates: [], hint: null } }))))
  assert.match(ui.query('[data-testid="attention-onboarding"]')!.textContent ?? '', /未经你同意不会读取任何内容/)
  await ui.click('[data-testid="attention-onboarding-no"]')
  await ui.click('[data-testid="attention-onboarding-yes"]')
  assert.deepEqual(answers, [false, true])

  const candidates = [
    { id: 'c1', kind: 'branch' as const, title: '合入 feat/login', detail: 'app · 2 天前', at: stamp },
    { id: 'c2', kind: 'review' as const, title: 'review org/app#12', detail: '', at: stamp },
    { id: 'c3', kind: 'calendar' as const, title: '周会后跟进', detail: '', at: stamp },
  ]
  await ui.render(ui.createElement(AttentionDesk, props(ledger({
    onboarding: { status: 'scanned', candidates, hint: null },
    wrap: { active: true, captured: 3, autoClosed: 1, tomorrowFirst: '回复报价', fridayPromise: { count: 2, titles: ['回复报价', '整理周报'] }, line: '今天记下 3 件，替你划掉 1 件。明天第一件：回复报价。工作上的这 2 件我周一再提。' },
    items: [calm], active: [calm], tray: [{ loop: calm, reasonCode: 'shift_whisper', sentence: '趁你刚告一段落，发在对话里顺手提醒一下，不会弹窗打扰。' }],
    preps: [{ loopId: calm.id, text: '- 本周合了 4 个 PR', at: stamp }],
    silentClose: [
      { probe: 'gh_pr', enabled: true, circuitOpen: false }, { probe: 'jira', enabled: true, circuitOpen: true },
      { probe: 'git_ref', enabled: true, circuitOpen: false }, { probe: 'calendar', enabled: false, circuitOpen: false },
    ],
  }))))
  assert.equal(ui.document.querySelectorAll('[data-testid^="attention-onboarding-pick-"]').length, 3)
  await ui.click('[data-testid="attention-onboarding-pick-c2"]')
  assert.match(ui.query('[data-testid="attention-onboarding-confirm"]')!.textContent ?? '', /跟进这 2 件/)
  await ui.click('[data-testid="attention-onboarding-confirm"]')
  assert.deepEqual(confirmed, [['c1', 'c3']])

  const wrap = ui.query('[data-testid="attention-wrap"]')!.textContent ?? ''
  assert.match(wrap, /明天第一件：回复报价/)
  assert.match(wrap, /工作上的这 2 件我周一再提/)
  assert.match(ui.query('[data-testid="attention-preps-section"]')!.textContent ?? '', /整理周报/)
  await ui.click('[data-testid="attention-desk-prep-loop_calm-toggle"]')
  assert.match(ui.query('[data-testid="attention-desk-prep-loop_calm"]')!.textContent ?? '', /本周合了 4 个 PR/)

  await ui.click('[data-testid="attention-tray-section"] [data-testid="attention-loop-loop_calm-done"]')
  assert.deepEqual(updates, [{ loopId: 'loop_calm', input: { action: 'done', from: 'tray' } }], 'pulling from the tray is a learning signal')

  assert.equal(ui.query('[data-testid="attention-silent-section"]'), null, 'the desk never shows hardcoded channel checkboxes')
  assert.equal(ui.document.querySelectorAll('[data-testid^="attention-silent-"]').length, 0, 'not even for a tripped breaker')

  // An empty scan stays honest: one silent hint, no card.
  await ui.render(ui.createElement(AttentionDesk, props(ledger({ onboarding: { status: 'empty', candidates: [], hint: '最近 3 天没找到在你手里的事，从聊天开始记就好。' } }))))
  assert.equal(ui.query('[data-testid="attention-onboarding"]'), null)
  assert.match(ui.query('[data-testid="attention-onboarding-hint"]')!.textContent ?? '', /从聊天开始记/)
  assert.equal(ui.query('[data-testid="attention-wrap"]'), null, 'no receipt outside the wrap window')
})

test('habits notebook: [对] pins, [不对] removes, [改] edits a sentence or an hour; a proposal and an auto-quiet say so', async (context) => {
  const ui = await mount(context)
  const { AttentionDesk } = await import('../src/components/AttentionDesk.js')
  const calls: Array<{ key: string; input: UpdateAttentionHabitInput }> = []
  const habit = (key: string, sentence: string, overrides: Partial<AttentionHabit> = {}): AttentionHabit => ({
    key, sentence, pinned: false, notice: false, proposal: false, hour: null, updatedAt: stamp, ...overrides,
  })
  const habits = [
    habit('window:arrival', '你一般 10 点开工。', { hour: 10 }),
    habit('quiet:shift:work', '工作上换挡时先不提了：连着 3 次没理。', { notice: true }),
    habit('propose:quota:4', '你常去「不急」里翻，要不要每天多递一张？', { proposal: true }),
    habit('rule:abc', '周末别提工作', { pinned: true }),
  ]
  await ui.render(ui.createElement(AttentionDesk, {
    ledger: ledger({ habits }),
    onUpdateLoop: async () => {},
    onUpdateHabit: async (key: string, input: UpdateAttentionHabitInput) => { calls.push({ key, input }) },
  }))
  const section = ui.query('[data-testid="attention-habits-section"]')!
  assert.match(section.textContent ?? '', /这是系统根据你的习惯自动调整的/)
  assert.match(section.textContent ?? '', /这是一条建议，点「对」确认后才会生效/)
  assert.equal(ui.query('[data-testid="attention-habit-rule:abc-confirm"]'), null, 'a pinned row needs no [对]')

  await ui.click('[data-testid="attention-habit-propose:quota:4-confirm"]')
  await ui.click('[data-testid="attention-habit-quiet:shift:work-reject"]')
  await ui.click('[data-testid="attention-habit-window:arrival-edit"]')
  await ui.type('[data-testid="attention-habit-window:arrival-draft"]', '9')
  await ui.click('[data-testid="attention-habit-window:arrival-save"]')
  await ui.click('[data-testid="attention-habit-rule:abc-edit"]')
  await ui.type('[data-testid="attention-habit-rule:abc-draft"]', '周末只提生活的事')
  await ui.click('[data-testid="attention-habit-rule:abc-save"]')
  assert.deepEqual(calls, [
    { key: 'propose:quota:4', input: { action: 'confirm' } },
    { key: 'quiet:shift:work', input: { action: 'reject' } },
    { key: 'window:arrival', input: { action: 'edit', hour: 9 } },
    { key: 'rule:abc', input: { action: 'edit', sentence: '周末只提生活的事' } },
  ])
})

test('Settings: mute and interrupt level stay available without the old moment matrix', async (context) => {
  const ui = await mount(context)
  const { createApiClient } = await import('../src/services/api.js')
  const { AttentionSettingsPanel } = await import('../src/components/AttentionSettingsPanel.js')
  let current = config()
  const puts: UpdateAttentionConfigInput[] = []
  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    generateRequestId: () => ClientRequestId.make('req-attention'),
    fetchImpl: async (input, init) => {
      assert.equal(String(input), 'http://127.0.0.1:17471/v1/attention/config')
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${TOKEN}`)
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as UpdateAttentionConfigInput
        puts.push(body)
        current = { ...current, mutedUntil: body.mutedUntil === undefined ? current.mutedUntil : body.mutedUntil,
          interruptLevel: body.interruptLevel ?? current.interruptLevel }
      }
      return new Response(JSON.stringify(current), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  await ui.render(ui.createElement(AttentionSettingsPanel, { api, hasToken: true }))
  await ui.act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  assert.equal(ui.query('[data-testid="attention-moment-grid"]'), null)
  assert.equal(ui.query('[data-testid="attention-prep-cap"]'), null)
  const level = ui.query<HTMLSelectElement>('[data-testid="attention-settings-card"] select')!
  await ui.act(async () => {
    level.value = 'quiet'
    level.dispatchEvent(new (level.ownerDocument.defaultView!).Event('change', { bubbles: true }))
  })
  await ui.click('[data-testid="attention-mute"]')
  assert.match(ui.query('[data-testid="attention-mute"]')!.textContent ?? '', /取消静音/)
  assert.match(ui.query('[data-testid="attention-settings-card"]')!.textContent ?? '', /已静音至 \d\d:\d\d/)
  await ui.click('[data-testid="attention-mute"]')
  assert.deepEqual(puts[0], { interruptLevel: 'quiet' })
  assert.equal(typeof puts[1]!.mutedUntil, 'string')
  assert.ok(Date.parse(puts[1]!.mutedUntil!) > Date.now())
  assert.deepEqual(puts.slice(2), [{ mutedUntil: null }])
})
