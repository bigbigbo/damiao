import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EventSeq,
  LoopId,
  MessageId,
  type AttentionLedger,
  type AttentionLoop,
  type AttentionReactResult,
  type Message,
  type ReactAttentionTouchInput,
  type UpdateAttentionLoopInput,
} from '@damiao/contracts'
import { mountDom } from './workspace-dom.js'

// Regression tests for the P3 review: web halves of items 5, 9, 11, 13, 14 and 15, and of round-2 items 5 and 9
// (the tests named "review2 ..." at the end).

const stamp = '2026-12-08T09:00:00.000Z'
const on = { work: true, personal: true }

function loop(id: string, title: string): AttentionLoop {
  return {
    id: LoopId.make(id), sourceKey: null, title, court: 'you', closeBy: 'you', probeKind: null, probeStatus: 'none',
    lane: 'any', projectKey: null, trust: 'explicit', fulfillment: false, blocking: false, state: 'open', dueAt: null,
    lastTouchedAt: null, waitedWorkUnits: 0, deferCount: 0, surfaceAfter: null, nextVerifyAt: null, closedBy: null,
    closedAt: null, closeNote: null, objectKeys: [],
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

const options = [
  { id: 'done', label: '办完了', action: 'done' as const, replyText: null },
  { id: 'defer', label: '晚点', action: 'defer' as const, replyText: null },
]

const psRef = (touchId: string, prep: string | null = null) =>
  ({ kind: 'attention_ps', touchId, loopId: 'loop_room', line: '顺便：「订会议室」还在你手里。', options, ...(prep === null ? {} : { prep }) })

const reply = (touchId: string, prep: string | null = null): Message => ({
  id: MessageId.make(`msg-${touchId}`), seq: EventSeq.make(1), threadId: null, role: 'assistant', content: '测试已经补上了。',
  refs: [psRef(touchId, prep) as never], version: 1, createdAt: stamp,
})

const card = (touchId: string, exposedAt: string | null) => ({
  touchId, loopId: LoopId.make('loop_room'), title: '订会议室', moment: 'ps' as const, at: stamp, messageId: `msg-${touchId}`,
  exposedAt, surface: 'ps' as const,
})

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
  const intersect = async () => {
    await act(async () => {
      for (const observer of observers.filter((entry) => !entry.disconnected)) {
        observer.callback([{ isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry], {} as IntersectionObserver)
      }
    })
    await settle()
  }
  /** Settles until the condition holds (bounded), so a loaded machine never races a mutation's state update. */
  const until = async (condition: () => boolean, rounds = 50) => {
    for (let round = 0; round < rounds && !condition(); round++) await settle()
    return condition()
  }
  return { createElement, render, query, click, intersect, settle, until, document, client }
}

const actions = (exposed: string[], expose: (touchId: string) => Promise<unknown> | void = (touchId) => { exposed.push(touchId) }) => ({
  react: async (touchId: string, input: ReactAttentionTouchInput): Promise<AttentionReactResult> =>
    ({ touchId, reaction: 'optionId' in input ? input.optionId : null, loop: null, remaining: 0, nextTouchId: null, nextStatus: null }),
  expose,
  explain: async (loopId: string) => ({ loopId: LoopId.make(loopId), title: '订会议室', state: 'open' as const, reasonCodes: [], sentences: [], lastTouchAt: null }),
  dropLoop: async () => {},
})

// --- 5: presence ------------------------------------------------------------------------------------------------------

test('review 5 (web): a keydown right after a heartbeat reaches the daemon at once; interactions are throttled apart from the heartbeat', async () => {
  const { createPresenceTracker, PRESENCE_INTERACTION_MS } = await import('../src/queries/presence.js')
  let clock = Date.parse(stamp)
  let visible = true
  const sent: Array<{ at: number; visible: boolean; lastInteractionAt: string | null }> = []
  const tracker = createPresenceTracker({ send: (report) => sent.push({ at: clock, ...report }), isVisible: () => visible, now: () => clock })

  tracker.heartbeat()
  clock += 100
  tracker.interaction()
  assert.equal(sent.length, 2, 'the heartbeat never swallows the next keydown')
  assert.equal(sent[1]!.lastInteractionAt, new Date(clock).toISOString())

  clock += 500
  tracker.interaction()
  assert.equal(sent.length, 2, 'a burst of typing is one report per window')
  clock += PRESENCE_INTERACTION_MS
  tracker.interaction()
  assert.equal(sent.length, 3, 'the next window reports again on its leading edge')

  clock += 30_000
  tracker.heartbeat()
  assert.equal(sent.at(-1)!.lastInteractionAt, new Date(clock - 30_000).toISOString(), 'the heartbeat carries the last interaction, not now')
  visible = false
  tracker.visibility()
  assert.deepEqual({ visible: sent.at(-1)!.visible, last: sent.at(-1)!.lastInteractionAt }, { visible: false, last: null })
})

// --- 13: rollback hides the interactive refs ------------------------------------------------------------------------------

test('review 13: stored reminders become interactive after the ledger loads', async (context) => {
  const ui = await mount(context)
  const { attentionHandlersFor } = await import('../src/components/AttentionCard.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const exposed: string[] = []
  const cards = [card('tch_ps', null)]

  assert.equal(attentionHandlersFor(undefined, actions(exposed)), undefined)
  const live = attentionHandlersFor(ledger({ cards }), actions(exposed))
  assert.ok(live)
  await ui.render(ui.createElement(MessageItem, { message: reply('tch_ps'), attention: live }))
  assert.ok(ui.query('[data-testid="attention-ps-tch_ps"]'), 'v2 again: the P.S. is back')
})

// --- 14: exposure is persisted and retried ---------------------------------------------------------------------------

test('review 14: exposure the ledger holds is never reported again; a failed report is retried; one report in flight at a time', async (context) => {
  const ui = await mount(context)
  const { attentionHandlersFor } = await import('../src/components/AttentionCard.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')

  // Already exposed per the ledger (a reload or remount): no report at all.
  const seen: string[] = []
  const persisted = attentionHandlersFor(ledger({ cards: [card('tch_seen', stamp)] }), actions(seen))!
  assert.equal(persisted.isExposed!('tch_seen'), true)
  await ui.render(ui.createElement(MessageItem, { message: reply('tch_seen'), attention: persisted }))
  assert.ok(ui.query('[data-testid="attention-ps-tch_seen"]'))
  await ui.intersect()
  assert.deepEqual(seen, [], 'persisted exposure is not reported twice')

  // A failing report: tried again on the next view, then never after it lands.
  const calls: string[] = []
  let fail = true
  let release: (() => void) | undefined
  const flaky = attentionHandlersFor(ledger({ cards: [card('tch_new', null)] }), actions(calls, (touchId) => {
    calls.push(touchId)
    if (fail) return Promise.reject(new Error('network'))
    return new Promise<void>((resolve) => { release = resolve })
  }))!
  await ui.render(ui.createElement(MessageItem, { message: reply('tch_new'), attention: flaky }))
  await ui.intersect()
  assert.deepEqual(calls, ['tch_new'])
  fail = false
  await ui.intersect()
  assert.deepEqual(calls, ['tch_new', 'tch_new'], 'retried after the failure')
  await ui.intersect()
  assert.deepEqual(calls, ['tch_new', 'tch_new'], 'no second report while one is in flight')
  release!()
  await ui.settle()
  await ui.intersect()
  assert.deepEqual(calls, ['tch_new', 'tch_new'], 'once recorded, it stops watching')
})

// --- 11: live prep -----------------------------------------------------------------------------------------------------

test('review 11 (web): the P.S. shows the ledger prep that landed after it, and hides prep the ledger no longer has', async (context) => {
  const ui = await mount(context)
  const { attentionHandlersFor } = await import('../src/components/AttentionCard.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const cards = [card('tch_ps', stamp)]

  const landed = attentionHandlersFor(ledger({ cards, preps: [{ loopId: LoopId.make('loop_room'), text: '- 3 号会议室周四空', at: stamp }] }), actions([]))!
  assert.equal(landed.prepFor!('loop_room'), '- 3 号会议室周四空')
  await ui.render(ui.createElement(MessageItem, { message: reply('tch_ps'), attention: landed }))
  await ui.click('[data-testid="attention-prep-tch_ps-toggle"]')
  assert.match(ui.query('[data-testid="attention-prep-tch_ps"]')!.textContent ?? '', /3 号会议室周四空/, 'prep that landed after the P.S. shows')

  const stale = attentionHandlersFor(ledger({ cards, preps: [] }), actions([]))!
  await ui.render(ui.createElement(MessageItem, { message: reply('tch_ps', '- 旧的料'), attention: stale }))
  assert.equal(ui.query('[data-testid="attention-prep-tch_ps"]'), null, 'stale prep carried by the ref is not shown')
})

// --- 9 + 15: tray pulls; the desk carries no silent-close switches ---------------------------------------------------------

test('review 9/15: only [办完了] from the tray is a pull; the desk shows no hardcoded channel checkboxes, even for a tripped breaker', async (context) => {
  const ui = await mount(context)
  const { AttentionDesk } = await import('../src/components/AttentionDesk.js')
  const updates: Array<{ loopId: string; input: UpdateAttentionLoopInput }> = []
  const calm = loop('loop_calm', '整理周报')
  const data = ledger({
    items: [calm], active: [calm], tray: [{ loop: calm, reasonCode: 'shift_whisper', sentence: '趁你刚告一段落，发在对话里顺手提醒一下，不会弹窗打扰。' }],
    silentClose: [
      { probe: 'gh_pr', enabled: true, circuitOpen: true }, { probe: 'jira', enabled: true, circuitOpen: false },
      { probe: 'git_ref', enabled: true, circuitOpen: false }, { probe: 'calendar', enabled: false, circuitOpen: false },
    ],
  })
  await ui.render(ui.createElement(AttentionDesk, {
    ledger: data,
    onUpdateLoop: async (loopId: string, input: UpdateAttentionLoopInput) => { updates.push({ loopId, input }) },
    onAnswerOnboarding: async () => {},
    onConfirmOnboarding: async () => {},
    onUpdateHabit: async () => {},
  }))

  const tray = '[data-testid="attention-tray-section"]'
  await ui.click(`${tray} [data-testid="attention-loop-loop_calm-defer"]`)
  await ui.click(`${tray} [data-testid="attention-loop-loop_calm-drop"]`)
  await ui.click(`${tray} [data-testid="attention-loop-loop_calm-done"]`)
  assert.deepEqual(updates.map(({ input }) => input), [{ action: 'defer' }, { action: 'drop' }, { action: 'done', from: 'tray' }],
    'deferring or dropping from the tray is not a pull')

  assert.equal(ui.query('[data-testid="attention-silent-section"]'), null, 'no 自动完成 section on the desk')
  assert.equal(ui.document.querySelectorAll('[data-testid^="attention-silent-"]').length, 0, 'no channel checkbox, tripped mark or reset button')
  await ui.render(ui.createElement('div'))
  await ui.settle()
})

// --- round 2 ---------------------------------------------------------------------------------------------------------

test('review2 9: a recorded exposure lands in the cached ledger at once, so a remount before the next refetch never reports it again', async (context) => {
  const ui = await mount(context)
  const { Effect } = await import('effect')
  const { attentionHandlersFor } = await import('../src/components/AttentionCard.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const { useAttentionLedger, useExposeAttentionTouch } = await import('../src/queries/hooks.js')
  const { queryKeys } = await import('../src/queries/keys.js')
  const exposedAt = '2026-12-08T09:00:05.000Z'
  const reported: string[] = []
  let fetches = 0
  // The server copy is fetched once; the fix must not depend on a refetch arriving before the remount.
  const api = {
    getAttentionLedger: () => Effect.sync(() => { fetches++; return ledger({ cards: [card('tch_ps', null)] }) }),
    exposeAttentionTouch: (touchId: string) => Effect.sync(() => { reported.push(touchId); return { touchId, exposedAt } }),
  } as unknown as import('../src/services/api.js').ApiClient
  function Harness() {
    const ledgerQuery = useAttentionLedger(api, true)
    const expose = useExposeAttentionTouch(api).mutateAsync
    const handlers = attentionHandlersFor(ledgerQuery.data, { ...actions([]), expose: async (touchId) => { await expose(touchId) } })
    return handlers ? ui.createElement(MessageItem, { message: reply('tch_ps'), attention: handlers }) : null
  }

  await ui.render(ui.createElement(Harness))
  assert.ok(await ui.until(() => ui.query('[data-testid="attention-ps-tch_ps"]') !== null))
  await ui.intersect()
  assert.deepEqual(reported, ['tch_ps'])
  const cached = () => ui.client.getQueryData<AttentionLedger>(queryKeys.attentionLedger)?.cards.find((entry) => entry.touchId === 'tch_ps')
  assert.ok(await ui.until(() => cached()?.exposedAt === exposedAt), 'the cached card carries the exposure the daemon recorded')

  await ui.render(ui.createElement('div'))
  await ui.render(ui.createElement(Harness))
  assert.ok(await ui.until(() => ui.query('[data-testid="attention-ps-tch_ps"]') !== null))
  await ui.intersect()
  await ui.settle()
  assert.deepEqual(reported, ['tch_ps'], 'the remounted card is not reported twice')
  assert.equal(fetches, 1, 'no refetch was needed for that')
  await ui.render(ui.createElement('div'))
  await ui.settle()
})

test('review2 5 (web): a scan in progress says so instead of showing nothing', async (context) => {
  const ui = await mount(context)
  const { AttentionDesk } = await import('../src/components/AttentionDesk.js')
  await ui.render(ui.createElement(AttentionDesk, {
    ledger: ledger({ onboarding: { status: 'scanning', candidates: [], hint: null } }),
    onUpdateLoop: async () => {},
    onAnswerOnboarding: async () => {},
    onConfirmOnboarding: async () => {},
  }))
  const status = ui.query('[data-testid="attention-onboarding-scanning"]')
  assert.ok(status)
  assert.equal(status.getAttribute('role'), 'status')
  assert.equal(ui.query('[data-testid="attention-onboarding-yes"]'), null, 'no second consent prompt while scanning')
})

test('Focus exposes only safe original links in a protected new tab', async (context) => {
  const ui = await mount(context)
  const { AttentionDesk } = await import('../src/components/AttentionDesk.js')
  const href = 'https://work.example.test/item?id=42&view=full'
  const active = [{ ...loop('valid', '核对上线'), sourceUrl: href }, { ...loop('unsafe', '不可信链接'), sourceUrl: 'javascript:alert(1)' }]
  await ui.render(ui.createElement(AttentionDesk, {
    ledger: ledger({ items: active, active }), onUpdateLoop: async () => {},
  }))
  const link = ui.query<HTMLAnchorElement>('[data-testid="attention-loop-valid"] a[aria-label="打开原文"]')
  assert.ok(link)
  assert.deepEqual([link.getAttribute('href'), link.target, link.rel], [href, '_blank', 'noopener noreferrer'])
  assert.equal(ui.query('[data-testid="attention-loop-unsafe"] a'), null)
})

test('Live Desk renders unlimited continuation spend and distinguishes waivers from ordinary extensions and fuses', async (context) => {
  const ui = await mount(context)
  const { AttentionDesk } = await import('../src/components/AttentionDesk.js')
  const paused = { status: 'escalated', hopsUsed: 1, maxHops: 5, stageNote: null, startedAt: stamp, nextCheckAt: null, canExtend: true } as const
  const items = [
    { ...loop('daily', '今日额度用完'), continuation: { ...paused, extendKind: 'daily_budget_waiver' as const } },
    { ...loop('normal', '达到轮数上限'), continuation: paused },
    { ...loop('fuse', '单轮熔断'), continuation: { ...paused, canExtend: false } },
  ]
  const state = ledger({ items, active: items })
  const calls: unknown[] = []
  await ui.render(ui.createElement(AttentionDesk, {
    ledger: { ...state, budget: { ...state.budget, continuationCap: null, continuationTokens: 12_345 } },
    onUpdateLoop: async (id, input) => { calls.push([id, input]) },
  }))
  const text = ui.query('[data-testid="attention-budget-details"]')?.textContent ?? ''
  assert.ok(text.includes(`后台核实 ${(12_345).toLocaleString()} tokens（不限）`))
  assert.doesNotMatch(text, /\/null/)
  const extend = (id: string) => `[data-testid="attention-loop-${id}-extend_continuation"]`
  assert.equal(ui.query(extend('daily'))?.textContent, '豁免今日上限并继续盯 5 轮')
  assert.equal(ui.query(extend('normal'))?.textContent, '继续盯 5 轮')
  assert.equal(ui.query(extend('fuse')), null)
  await ui.click(extend('daily'))
  assert.deepEqual(calls, [['daily', { action: 'extend_continuation' }]])
})

test('review2 M5 (web): usePresenceReporter reports interaction on input, compositionstart, and compositionupdate', async (context) => {
  const ui = await mount(context)
  const { Effect } = await import('effect')
  const { usePresenceReporter } = await import('../src/queries/hooks.js')

  for (const eventName of ['input', 'compositionstart', 'compositionupdate'] as const) {
    const reports: Array<{ visible: boolean; lastInteractionAt: string | null }> = []
    const api = {
      reportPresence: (report: { visible: boolean; lastInteractionAt: string | null }) => Effect.sync(() => {
        reports.push(report)
        return { state: 'present' as const, visible: report.visible, lastInteractionAt: report.lastInteractionAt }
      }),
    } as unknown as import('../src/services/api.js').ApiClient

    function PresenceHarness() {
      usePresenceReporter(api, true)
      return ui.createElement('div', { 'data-testid': `presence-${eventName}` })
    }

    await ui.render(ui.createElement(PresenceHarness))
    assert.equal(reports.length, 1, `${eventName}: initial visibility report fires on mount`)

    window.dispatchEvent(new window.Event(eventName))
    assert.equal(reports.length, 2, `${eventName}: dispatches an immediate interaction presence report`)
    assert.equal(reports[1]!.visible, true)
    assert.ok(reports[1]!.lastInteractionAt !== null, `${eventName}: sets lastInteractionAt`)

    await ui.render(ui.createElement('div'))
    await ui.settle()
    window.dispatchEvent(new window.Event(eventName))
    assert.equal(reports.length, 2, `${eventName}: listener cleaned up on unmount`)
  }
})
