import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DecisionId, EventSeq, MessageId, type ActionReceiptView, type Bootstrap, type BrainModelSettings, type Decision, type HerdrStatusSnapshot,
  type Message, type OnboardingStatus, type OnboardingUpdatedSummary,
} from '@damiao/contracts'
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DamiaoLiveDesk } from '../src/components/DamiaoLiveDesk.js'
import type { MainTimelineProps } from '../src/components/MainTimeline.js'
import { createComposerSession } from '../src/machines/composerSessions.js'
import { useAnswerDecision, useBrainModelSettings, useProposalHerdrRuntime, useRetryDecisionExecution, useTimelineProposalCards } from '../src/queries/hooks.js'
import { queryKeys, type WorkspaceMetaSnapshot } from '../src/queries/keys.js'
import { refreshOnboardingPreview, useOnboarding } from '../src/queries/onboarding.js'
import { useProviderAuthRuntime } from '../src/queries/providerAuth.js'
import { applyBootstrapSnapshot, applySseEvent } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { createConversationNotifications } from '../src/services/conversationNotifications.js'
import { deriveDamiaoScene } from '../src/services/damiaoScene.js'
import { emptyOnboarding } from '../src/tea/onboarding.js'
import { fixtureTime, sessionId, authSnapshot, brain, catalog, credential, models, provider, unconfigured } from './onboarding-fixtures.js'
import { chooseSelectOption, mountDom, openSelect } from './workspace-dom.js'
import { DecisionCard } from '../src/components/DecisionCard.js'

const sessionsPath = '/v1/system/provider-auth/sessions'
const brainPath = '/v1/system/brain-model'
const providerPath = '/v1/system/providers'
const relayPath = '/v1/system/relay-providers'
const noProbe = { checkedAt: fixtureTime, candidates: [] }
const unusedApi = createApiClient({ getToken: () => 'fixture', fetchImpl: async () => Response.json(null, { status: 404 }) })
const emptyMain: MainTimelineProps = {
  messages: [], pendingDecisions: [], streamingDrafts: [], hasOlderMessages: false,
  isFetchingOlder: false, isLoading: false, onLoadOlder() {}, onOpenThreadById() {},
  async onSendMessage() {}, async onAnswerDecision() {},
}
const greetingPreview: OnboardingStatus['preview'] = { fetchBindable: true, effectiveMaxTokens: 220, authorizedTarget: {
  provider: 'fixture', modelId: 'fixture-model', targetOriginAndPath: 'http://127.0.0.1:8080/v1', modelConfigRevision: 'fixture-revision',
  disclosedPayload: { timeBucket: 'morning', assistantName: '大喵', modelLabel: '当前已连接模型', installedClis: [], enabledSkillsCount: 0 },
} }

const profileDecision: Decision = {
  id: DecisionId.make('fixture-profile'), threadId: null, kind: 'profile_update', version: 1,
  status: 'pending', answer: null, expiresAt: null, createdAt: fixtureTime,
  proposal: {
    cardMessageId: 'fixture-profile-card', sourceMessageId: 'fixture-source',
    draft: { assistantName: 'Fixture assistant', personality: 'Give concise updates.', userPreferredName: 'Example',
      userPreferenceBullets: ['先给证据'] },
    baseline: { soul: 'a'.repeat(64), userMd: 'b'.repeat(64) },
    preview: { soulBefore: 'Old voice', soulAfter: 'New voice', userManagedBefore: '', userManagedAfter: '先给证据' },
  },
}
const partialProfile: Decision = {
  ...profileDecision,
  execution: {
    executionVersion: 3, phase: 'partially_failed', lastError: '文件已在其他地方修改。', updatedAt: fixtureTime,
    steps: [
      { stepKey: 'soul', label: '助手名称与语气 (SOUL.md)', status: 'applied', error: null, appliedAt: fixtureTime },
      { stepKey: 'user_md', label: '你的称呼与偏好 (USER.md)', status: 'failed_conflict', error: '文件已在其他地方修改。', appliedAt: null },
    ],
  },
}
const manualProfile: Decision = {
  ...partialProfile, status: 'approved', version: 2,
  answer: { outcome: 'partial_manual_close', appliedSteps: ['soul'], skippedSteps: ['user_md'], closedAt: fixtureTime },
  execution: { ...partialProfile.execution!, phase: 'resolved_manual', executionVersion: 4 },
}

async function mount(t: TestContext) {
  const dom = mountDom()
  environmentManager.setIsServer(() => typeof window === 'undefined')
  const { window } = dom
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { gcTime: Infinity } } })
  t.after(async () => {
    await act(() => root.unmount())
    await client.cancelQueries()
    client.clear()
    dom.restore()
  })
  function get<T extends HTMLElement = HTMLElement>(selector: string, inElement: ParentNode = window.document) {
    const found = inElement.querySelector<T>(selector)
    assert.ok(found, `Missing ${selector}`)
    return found
  }
  function button(text: string, inElement: ParentNode = window.document) {
    const found = [...inElement.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text)
    assert.ok(found, `Missing button ${text}`)
    return found
  }
  async function until(assertion: () => void) {
    for (let i = 0; i < 250; i++) {
      try { assertion(); return } catch { await act(() => delay(12)) }
    }
    assertion()
  }
  function input(element: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  return { window, client, get, button, until, input,
    render: (element: ReactNode) => act(() => root.render(createElement(QueryClientProvider, { client }, element))),
    text: () => window.document.body.textContent ?? '',
  }
}

test('profile card freezes both HTTP request IDs, surfaces baseline conflicts and keeps manual close in the timeline', async (t) => {
  const ui = await mount(t)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  let current = profileDecision
  const requests: Array<{ path: string; body: Record<string, unknown> }> = []
  const api = createApiClient({
    getToken: () => 'fixture', generateRequestId: () => { throw new Error('API must not generate a new decision request ID') },
    async fetchImpl(url, init) {
      if (init?.method === 'GET') return Response.json(current)
      const path = String(url)
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push({ path, body })
      const retry = path.endsWith('/execution/retry')
      const count = requests.filter((request) => request.path === path).length
      if (count === 1) throw new Error('The response was lost')
      if (retry) {
        current = manualProfile
      } else if (count === 2) {
        return Response.json({ error: '配置基线已变化。', code: 'baseline_changed' }, { status: 409 })
      } else {
        current = partialProfile
      }
      return Response.json(current)
    },
  })
  const message: Message = {
    role: 'assistant', threadId: null, id: MessageId.make('fixture-profile-card'),
    seq: EventSeq.make(7), content: '性格草稿', refs: [{ kind: 'profile_update', decisionId: profileDecision.id }],
    createdAt: fixtureTime, version: 1,
  }
  const messages = [message]
  function Fixture() {
    const cards = useTimelineProposalCards(api, messages, true)
    const answer = useAnswerDecision(api)
    const retry = useRetryDecisionExecution(api)
    return createElement(MainTimeline, {
      ...emptyMain, messages, proposalCards: cards,
      onAnswerDecision: async ({ decision, status, answer: payload, clientRequestId }) => {
        assert.ok(clientRequestId)
        await answer.mutateAsync({ decisionId: decision.id, expectedVersion: decision.version, status, answer: payload, clientRequestId })
      },
      proposalActions: { onRetry: (decision, input) => retry.mutateAsync({ ...input, decisionId: decision.id }) },
    })
  }
  const click = (label: string) => act(async () => { ui.button(label).click() })
  await ui.render(createElement(Fixture))
  await ui.until(() => assert.match(ui.text(), /查看差异/))
  assert.match(ui.text(), /服务端合并保障：完整保留既有其他段落字节不变/)
  await click('确认写入并生效')
  await ui.until(() => assert.match(ui.text(), /The response was lost/))
  await click('确认写入并生效')
  await ui.until(() => assert.match(ui.text(), /配置基线已变化/))
  await click('确认写入并生效')
  await ui.until(() => assert.match(ui.text(), /部分写入未完成/))
  assert.deepEqual(requests.slice(0, 3).map(({ body }) => body.clientRequestId), Array(3).fill(requests[0]?.body.clientRequestId))
  assert.ok(requests[0]?.body.clientRequestId)
  assert.doesNotMatch(ui.text(), /确认写入并生效|再聊两句微调|暂不保存/)
  assert.match(ui.text(), /查看冲突/)
  await click('保留已生效部分并人工结案')
  await ui.until(() => assert.match(ui.text(), /The response was lost/))
  await click('保留已生效部分并人工结案')
  await ui.until(() => assert.match(ui.text(), /部分保留 · 人工结案/))
  assert.equal(requests[3]?.body.clientRequestId, requests[4]?.body.clientRequestId)
  assert.notEqual(requests[3]?.body.clientRequestId, requests[0]?.body.clientRequestId)
  assert.equal(requests[4]?.body.expectedExecutionVersion, 3)
  assert.doesNotMatch(ui.text(), /已写入并生效|重试剩余写入/)
  assert.deepEqual(ui.client.getQueryData(queryKeys.decisions), [])
  assert.doesNotMatch(ui.text(), /\p{Extended_Pictographic}/u)
  current = partialProfile
  await act(() => applySseEvent(ui.client, api, {
    seq: EventSeq.make(8), type: 'decision.execution_updated', entityId: profileDecision.id,
    version: partialProfile.execution!.executionVersion, summary: { kind: profileDecision.kind }, createdAt: fixtureTime,
  }))
  assert.match(ui.text(), /部分保留 · 人工结案/)
  assert.deepEqual(ui.client.getQueryData(queryKeys.decisions), [])
})

test('profile card can reject an unexecuted draft and reuse the same request ID after a lost response', async (t) => {
  const ui = await mount(t)
  let loseResponse = true
  const answer = t.mock.fn(async (_input: Parameters<Parameters<typeof DecisionCard>[0]['onAnswer']>[0]) => {
    if (loseResponse) {
      loseResponse = false
      throw new Error('Lost rejection response')
    }
  })
  await ui.render(createElement(DecisionCard, { decision: profileDecision, onAnswer: answer }))
  await act(async () => { ui.button('暂不保存').click() })
  await ui.until(() => assert.match(ui.text(), /Lost rejection response/))
  await act(async () => { ui.button('暂不保存').click() })
  assert.deepEqual(answer.mock.calls.map(({ arguments: [input] }) => input.status), ['rejected', 'rejected'])
  assert.ok(answer.mock.calls[0]?.arguments[0].clientRequestId)
  assert.equal(answer.mock.calls[0]?.arguments[0].clientRequestId, answer.mock.calls[1]?.arguments[0].clientRequestId)
  await ui.render(createElement(DecisionCard, { decision: partialProfile, onAnswer: answer }))
  assert.doesNotMatch(ui.text(), /暂不保存/)
})

test('orchestration card separates runtime consent, refresh, unverified CLI login and skill approval', async (t) => {
  const ui = await mount(t)
  const decision: Decision = {
    ...profileDecision, id: DecisionId.make('fixture-orchestration'), kind: 'orchestration_setup',
    proposal: {
      cardMessageId: 'fixture-profile-card', sourceMessageId: 'fixture-source', content: 'Keep the worktree separate.',
      enableHerdr: true, baseline: { orchestration: 'missing', skills: 'missing', skillEnabled: false },
      herdrState: 'absent', codingClis: [{ id: 'codex', name: 'Codex', installed: true, authStatus: 'unknown' }],
    },
  }
  const requests: Array<{ path: string; body?: unknown }> = []
  let state: HerdrStatusSnapshot['state'] = 'absent'
  const api = createApiClient({
    getToken: () => 'fixture',
    async fetchImpl(url, init) {
      requests.push({ path: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
      const status: HerdrStatusSnapshot = {
        state, binaryPath: null, version: null, detail: '', installUrl: 'https://example.test',
        managedInstallPath: '/fixture/bin/herdr', skillEnabled: false, integrationWarnings: [], checkedAt: fixtureTime,
        detectedCodingClis: [{
          id: 'codex', name: 'Codex', command: 'codex', authState: 'unknown', status: 'ready', path: '/fixture/bin/codex',
          version: null, detail: '', installUrl: null,
        }],
      }
      return Response.json(status)
    },
  })
  const answer = t.mock.fn(async (_input: Parameters<Parameters<typeof DecisionCard>[0]['onAnswer']>[0]) => {})
  function Fixture() {
    const herdr = useProposalHerdrRuntime(api, true)
    return createElement(DecisionCard, { decision, onAnswer: answer, proposalActions: { herdr } })
  }
  const assertRulesOnly = () => {
    assert.equal(ui.button('保存规则并启用技能').disabled, true)
    assert.equal(ui.button('仅保存编排规则').disabled, false)
    assert.match(ui.text(), /Herdr 运行时未就绪时仅可保存编排规则/)
  }
  await ui.render(createElement(Fixture))
  await ui.until(() => assert.equal(ui.get<HTMLDetailsElement>('details').open, false))
  assert.match(ui.text(), /Herdr 运行时：未安装.*Herdr 派工技能：未开启.*已安装 · 登录未验证/)
  assert.match(ui.text(), /暂不保存不会自动停止已启动的 Herdr 进程/)
  assertRulesOnly()
  assert.equal(requests.some(({ path }) => path.endsWith('/ensure')), false)
  const consent = ui.get<HTMLDetailsElement>('details')
  await act(() => { consent.open = true })
  await act(async () => { ui.button('确认安装并启动托管 Herdr', consent).click() })
  await ui.until(() => assert.deepEqual(requests.find(({ path }) => path.endsWith('/ensure'))?.body, { installManaged: true }))
  const refreshTo = async (next: HerdrStatusSnapshot['state'], label: string) => {
    await ui.until(() => assert.equal(ui.button('刷新').disabled, false))
    state = next
    await act(async () => { ui.button('刷新').click() })
    await ui.until(() => assert.ok(ui.text().includes(`Herdr 运行时：${label}`)))
  }
  await refreshTo('stopped', '未启动')
  assertRulesOnly()
  await refreshTo('incompatible', '版本不兼容')
  assertRulesOnly()
  await act(async () => { ui.button('保存规则并启用技能').click() })
  assert.equal(answer.mock.callCount(), 0)
  await act(async () => { ui.button('仅保存编排规则').click() })
  await refreshTo('ready', '已就绪')
  assert.equal(requests.filter(({ path }) => path.endsWith('?refresh=1')).length, 3)
  assert.equal(ui.button('保存规则并启用技能').disabled, false)
  assert.doesNotMatch(ui.text(), /运行时未就绪/)
  await act(async () => { ui.button('保存规则并启用技能').click() })
  assert.deepEqual(answer.mock.calls.map(({ arguments: [input] }) => input.answer), [{ enableHerdr: false }, { enableHerdr: true }])
  assert.notEqual(answer.mock.calls[0]?.arguments[0].clientRequestId, answer.mock.calls[1]?.arguments[0].clientRequestId)
  await ui.render(createElement(DecisionCard, {
    decision: { ...decision, execution: partialProfile.execution }, onAnswer: answer,
    proposalActions: { onRetry: t.mock.fn(async () => {}) },
  }))
  assert.match(ui.text(), /部分写入未完成.*重试剩余写入/)
  assert.doesNotMatch(ui.text(), /暂不保存|仅保存编排规则保存规则并启用技能/)
  await ui.render(createElement(DecisionCard, {
    decision: { ...decision, status: 'approved', answer: manualProfile.answer, execution: manualProfile.execution }, onAnswer: answer,
  }))
  assert.match(ui.text(), /部分保留 · 人工结案/)
  assert.doesNotMatch(ui.text(), /已写入并生效/)
})

test('ready consent never infers on mount and yields to draft, attachments, a quote, and IME', async (t) => {
  const ui = await mount(t)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const session = createComposerSession()
  session.actor.start()
  t.after(() => session.dispose())
  const action = t.mock.fn()
  const onboarding = {
    ...emptyOnboarding(1),
    summary: {
      status: 'pending', stateVersion: 1, claimId: null, messageId: null, messageSeq: null, error: null,
      mainTurnCount: 0, declinedCapabilities: [],
      railSteps: { brainConnected: true, personaConfigured: false, orchestrationConfigured: false, railDismissed: false },
      preview: greetingPreview,
    },
  } as const
  await ui.render(createElement(MainTimeline, {
    ...emptyMain, effectiveBrainModel: { ...unconfigured, modelReady: true }, composerSession: session,
    onboarding, onOnboardingAction: action,
  }))
  const ready = () => Boolean(ui.window.document.querySelector('[data-testid=ready-to-wake-card]'))
  assert.equal(ready(), true)
  assert.ok(ui.get('[data-testid=ready-to-wake-card]').closest('[role=dialog]'))
  assert.equal(ui.get('[data-testid=main-timeline-scroll]').querySelector('[data-testid=ready-to-wake-card]'), null)
  const input = ui.get('textarea')
  await act(() => input.dispatchEvent(new ui.window.CompositionEvent('compositionstart', { bubbles: true })))
  assert.equal(ready(), false)
  await act(() => input.dispatchEvent(new ui.window.CompositionEvent('compositionend', { bubbles: true })))
  assert.equal(ready(), true)
  const attachment = { file: new File(['fixture'], 'fixture.png', { type: 'image/png' }), name: 'fixture.png', path: '/fixture/image.png' }
  await act(() => session.actor.send({ type: 'UPLOAD_SUCCEEDED', attachment }))
  assert.equal(ready(), false)
  await act(() => session.actor.send({ type: 'RESET' }))
  await act(() => session.actor.send({
    type: 'CHANGE_QUOTE', quote: { kind: 'quote', messageId: MessageId.make('fixture'), role: 'assistant', excerpt: 'quoted' },
  }))
  assert.equal(ready(), false)
  await act(() => session.actor.send({ type: 'CHANGE_QUOTE', quote: null }))
  await act(() => session.actor.send({ type: 'CHANGE_DRAFT', value: 'draft' }))
  assert.equal(ready(), false)
  assert.equal(action.mock.callCount(), 0)
  assert.equal(ui.get<HTMLTextAreaElement>('textarea').value, 'draft')
  await act(() => session.actor.send({ type: 'CHANGE_DRAFT', value: '' }))
  await act(() => ui.button('唤醒大喵打个招呼').click())
  assert.equal(action.mock.callCount(), 1)
  assert.deepEqual(action.mock.calls[0]?.arguments, ['start', onboarding])
})

test('model setup opens as a dismissible modal, stays closed, and reopens from the composer dock', async (t) => {
  const ui = await mount(t)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  function Timeline({ name }: { name: string }) {
    const runtime = useProviderAuthRuntime(unusedApi, false)
    return createElement(MainTimeline, { ...emptyMain, assistantName: name,
      effectiveBrainModel: unconfigured, providerRuntime: runtime, onOpenModelSettings() {} })
  }
  await ui.render(createElement(Timeline, { name: 'Fixture' }))
  const timeline = ui.get('[data-testid=main-timeline-scroll]')
  const stage = '[data-testid=wakeup-stage-card]'
  const dialog = () => ui.window.document.querySelector('[role=dialog]')
  assert.equal(ui.get(stage).closest('[role=dialog]'), dialog())
  assert.equal(timeline.querySelector(stage), null)
  await act(() => ui.get('[role=dialog] button[aria-label="关闭"]').click())
  await ui.until(() => assert.equal(dialog(), null))
  await ui.render(createElement(Timeline, { name: 'Updated fixture' }))
  assert.equal(dialog(), null)
  const launch = ui.button('连接模型 · 入门引导')
  assert.equal(launch.closest('[data-testid=main-timeline-scroll]'), null)
  assert.equal(launch.getAttribute('aria-haspopup'), 'dialog')
  await act(() => launch.click())
  assert.equal(ui.get(stage).closest('[role=dialog]'), dialog())
  assert.equal(timeline.querySelector(stage), null)
})

const generating: OnboardingUpdatedSummary = {
  status: 'icebreaker_generating', stateVersion: 3, claimId: MessageId.make('fixture-claim'),
  messageId: null, messageSeq: null, error: null, mainTurnCount: 0, declinedCapabilities: [],
  railSteps: { brainConnected: true, personaConfigured: false, orchestrationConfigured: false, railDismissed: false },
}
const greetingBootstrap = (onboarding: Bootstrap['onboarding']): Bootstrap => ({
  messages: [], nextBefore: null, cursorSeq: EventSeq.make(7),
  lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 }, brief: [], pendingDecisions: [], enabledMiniApps: [],
  ...(onboarding && { onboarding }),
})
const greetingStatus = (summary: OnboardingUpdatedSummary): OnboardingStatus => ({
  ...summary, preview: greetingPreview, capabilitySuggestionsEnabled: true, attempt: 1, startedAt: null,
  requestDispatchedAt: null, deadlineAt: null, sentAt: null,
  piSyncedAt: null, firstModelReadyAt: fixtureTime, completedAt: null, updatedAt: fixtureTime,
})

test('onboarding dismissal applies only to the current stage and recovery version', async (t) => {
  const ui = await mount(t)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const settings = t.mock.fn()
  const action = t.mock.fn()
  const session = createComposerSession()
  session.actor.start()
  t.after(() => session.dispose())
  const pending = { ...generating, status: 'pending', stateVersion: 1, claimId: null } as const
  const failed = { ...generating, status: 'icebreaker_failed', stateVersion: 4,
    error: { code: 'model_error', message: 'First failure' } } as const
  function Timeline({ summary, ready, settingsOpen = false, name = 'Fixture' }: {
    summary: OnboardingUpdatedSummary; ready: boolean; settingsOpen?: boolean; name?: string
  }) {
    const runtime = useProviderAuthRuntime(unusedApi, false)
    return createElement(MainTimeline, { ...emptyMain, assistantName: name,
      effectiveBrainModel: { ...unconfigured, modelReady: ready }, providerRuntime: runtime, onOpenModelSettings: settings,
      onboarding: { ...emptyOnboarding(1), summary: greetingStatus(summary) }, settingsOpen, onOnboardingAction: action,
      composerSession: session,
    })
  }
  const dialog = () => ui.window.document.querySelector('[role=dialog]')
  const close = () => act(() => ui.get('[role=dialog] button[aria-label="关闭"]').click())
  await ui.render(createElement(Timeline, { summary: pending, ready: false }))
  await act(() => ui.button('模型设置').click())
  await ui.until(() => assert.equal(dialog(), null))
  assert.equal(settings.mock.callCount(), 1)
  await ui.render(createElement(Timeline, { summary: pending, ready: true, settingsOpen: true }))
  assert.equal(dialog(), null)
  await ui.render(createElement(Timeline, { summary: pending, ready: true }))
  assert.equal(ui.get('[data-testid=ready-to-wake-card]').closest('[role=dialog]'), dialog())
  await close()
  await ui.until(() => assert.equal(dialog(), null))
  await act(() => session.actor.send({ type: 'CHANGE_DRAFT', value: 'draft' }))
  await act(() => session.actor.send({ type: 'CHANGE_DRAFT', value: '' }))
  await ui.render(createElement(Timeline, { summary: pending, ready: true, name: 'Updated fixture' }))
  assert.equal(dialog(), null)

  await ui.render(createElement(Timeline, { summary: failed, ready: true }))
  assert.match(dialog()?.textContent ?? '', /First failure/)
  await act(() => ui.button('换模型').click())
  await ui.until(() => assert.equal(dialog(), null))
  await ui.render(createElement(Timeline, { summary: failed, ready: true, name: 'Updated fixture' }))
  assert.equal(dialog(), null)
  const newFailure = { ...failed, stateVersion: 6, error: { ...failed.error, message: 'Second failure' } }
  await ui.render(createElement(Timeline, { summary: newFailure, ready: true }))
  const recovery = '[data-testid=icebreaker-recovery-card]'
  assert.equal(ui.get(recovery).closest('[role=dialog]'), dialog())
  assert.match(dialog()?.textContent ?? '', /Second failure/)
  assert.equal(ui.get('[data-testid=main-timeline-scroll]').querySelector(recovery), null)
  await act(() => ui.button('改密钥').click())
  await ui.until(() => assert.equal(dialog(), null))
  assert.equal(settings.mock.callCount(), 3)
})

const onboardingEvent = (summary: OnboardingUpdatedSummary) => ({
  seq: EventSeq.make(8), type: 'onboarding.updated', entityId: 'onboarding',
  version: summary.stateVersion, summary, createdAt: fixtureTime,
})

test('onboarding status initializes the capability flag without a bootstrap', async (t) => {
  const client = new QueryClient()
  t.after(() => client.clear())
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url) {
    assert.equal(url, '/v1/onboarding/status')
    return Response.json(greetingStatus(generating))
  } })
  await refreshOnboardingPreview(client, api, 0)
  assert.equal(client.getQueryData<ReturnType<typeof emptyOnboarding>>(queryKeys.onboarding)?.summary?.capabilitySuggestionsEnabled, true)
})

for (const outcome of ['interrupted', 'pending', 'target_changed'] as const) {
  test(`SSE ${outcome} refreshes consent and enables the matching greeting action`, async (t) => {
    const ui = await mount(t)
    const { MainTimeline } = await import('../src/components/MainTimeline.js')
    const oldPreview = { ...greetingPreview, authorizedTarget: { ...greetingPreview.authorizedTarget!,
      modelConfigRevision: 'old-revision', disclosedPayload: { ...greetingPreview.authorizedTarget!.disclosedPayload, modelLabel: '旧模型' },
    } }
    const failed = outcome !== 'pending'
    const summary: OnboardingUpdatedSummary = {
      ...generating, status: failed ? 'icebreaker_failed' : 'pending', stateVersion: 4,
      error: outcome === 'pending' ? null : { code: outcome, message: 'fixture failure' },
    }
    const snapshot = outcome === 'target_changed'
      ? { ...summary, stateVersion: 3, error: { code: 'interrupted' as const, message: 'old failure' }, preview: oldPreview }
      : generating
    applyBootstrapSnapshot(ui.client, greetingBootstrap(snapshot))
    const requests: string[] = []
    const response = Promise.withResolvers<Response>()
    const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
      requests.push(`${init?.method ?? 'GET'} ${url}`)
      return response.promise
    } })
    const action = t.mock.fn()
    function Timeline() {
      const onboarding = useOnboarding()
      return createElement(MainTimeline, { ...emptyMain, effectiveBrainModel: { ...unconfigured, modelReady: true },
        onboarding, onOnboardingAction: action })
    }
    await ui.render(createElement(Timeline))
    if (outcome !== 'target_changed') assert.match(ui.text(), /正在生成初次问候/)
    let applying!: Promise<void>
    await act(() => { applying = applySseEvent(ui.client, api, onboardingEvent(summary)) })
    const selector = failed ? '[data-testid=icebreaker-recovery-card]' : '[data-testid=ready-to-wake-card]'
    const transitionText = outcome === 'target_changed' ? /fixture failure/ : failed ? /问候没有完成/ : /大脑已连接，等你唤醒/
    await ui.until(() => assert.match(ui.get(selector).textContent ?? '', transitionText))
    const card = ui.get(selector)
    assert.ok(card.closest('[role=dialog]'))
    assert.equal(ui.get('[data-testid=main-timeline-scroll]').querySelector(selector), null)
    assert.equal(card.querySelector('summary'), null)
    const label = failed ? '重试问候' : '唤醒大喵打个招呼'
    if (failed) assert.equal(ui.button(label, card).disabled, true)
    else assert.ok(!card.textContent?.includes(label))
    assert.deepEqual(requests, ['GET /v1/onboarding/status'])
    await act(async () => { response.resolve(Response.json(greetingStatus(summary))); await applying })
    await ui.until(() => assert.match(card.textContent ?? '', /查看外发摘要.*当前已连接模型/))
    const primary = ui.button(label, card)
    assert.equal(primary.disabled, false)
    await act(() => primary.click())
    assert.equal(action.mock.calls[0]?.arguments[0], failed ? 'retry' : 'start')
  })
}

test('a delayed onboarding preview cannot overwrite a different workspace or a newer SSE state', async (t) => {
  const client = new QueryClient()
  t.after(() => client.clear())
  const pending: OnboardingUpdatedSummary = { ...generating, status: 'pending', stateVersion: 4 }
  for (const switchWorkspace of [true, false]) {
    applyBootstrapSnapshot(client, greetingBootstrap({ ...generating, capabilitySuggestionsEnabled: true }))
    const started = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url) {
      assert.equal(url, '/v1/onboarding/status')
      started.resolve()
      return response.promise
    } })
    const refreshing = applySseEvent(client, api, onboardingEvent(pending))
    await started.promise
    // A new workspace starts at a lower version, so a version check alone cannot reject the response.
    if (switchWorkspace) applyBootstrapSnapshot(client, greetingBootstrap({ ...generating, stateVersion: 1 }))
    else await applySseEvent(client, api, onboardingEvent({ ...generating, stateVersion: 5 }))
    const current = client.getQueryData(queryKeys.onboarding)
    response.resolve(Response.json(greetingStatus(pending)))
    await refreshing
    assert.equal(client.getQueryData(queryKeys.onboarding), current)
  }
})

test('main timeline receipt buttons open the corresponding sidebar destination', async (t) => {
  const ui = await mount(t)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const message: Message = {
    id: MessageId.make('fixture-origin'), seq: EventSeq.make(4), version: 1, threadId: null,
    content: 'fixture action', role: 'user', refs: [], createdAt: fixtureTime,
  }
  const kinds = ['todo_created', 'focus_set', 'schedule_created'] as const
  const receipts: ActionReceiptView[] = kinds.map((actionKind, index) => ({
    actionKind, id: actionKind, title: actionKind, entityId: `entity-${index}`, originMessageId: message.id, threadId: null,
    nextFireAt: index === 2 ? fixtureTime : null, seq: EventSeq.make(5 + index), createdAt: fixtureTime,
  }))
  const view = t.mock.fn<NonNullable<MainTimelineProps['onViewActionReceipt']>>()
  await ui.render(createElement(MainTimeline, { ...emptyMain, messages: [message], actionReceipts: receipts, onViewActionReceipt: view }))
  const bar = ui.get('[data-testid=action-receipt-bar]')
  for (const actionKind of kinds) await act(() => ui.get(`[aria-label="查看${actionKind}"]`, bar).click())
  assert.deepEqual(view.mock.calls.map(({ arguments: args }) => args[0]), ['focus', 'focus', 'schedules'])
})

test('wakeup first run prioritizes probed loopbacks, opens the three-field relay inline, and saves without inferring', async (t) => {
  const ui = await mount(t)
  const { WakeupStageCard } = await import('../src/components/WakeupStageCard.js')
  const calls: string[] = []
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    calls.push(`${init?.method} ${url}`)
    if (url === providerPath) return Response.json(catalog([provider('anthropic'), provider('openai'), provider('github-copilot')]))
    if (url === sessionsPath) return Response.json([])
    if (url === '/v1/system/local-runtimes/probe') return Response.json({
      ...noProbe, candidates: [{ runtime: 'ollama', baseUrl: 'http://[::1]:11434/v1',
        api: 'openai-completions', authMode: 'none', models: [{ id: 'fixture-local' }] }],
    })
    if (url === relayPath) {
      assert.deepEqual(JSON.parse(String(init?.body)), {
        baseUrl: 'http://[::1]:11434/v1', credential: { mode: 'env_var', envVarName: 'EXAMPLE_KEY' },
        modelId: 'fixture-local', baseModelRef: null, explicitApi: 'openai-completions', selectAsActiveBrain: true,
      })
      return Response.json({ ...brain, providerId: 'relay-fixture-local', modelId: 'fixture-local', provider: provider('relay-fixture-local') }, { status: 201 })
    }
    assert.fail(String(url))
  } })
  function Stage() {
    const runtime = useProviderAuthRuntime(api, true)
    return createElement(WakeupStageCard, { runtime, model: unconfigured, onSettings() {} })
  }
  await ui.render(createElement(Stage))
  await ui.until(() => assert.match(ui.text(), /\[::1\]:11434.*Claude.*OpenAI.*GitHub Copilot.*接入中转站/))
  assert.equal(ui.get('[data-testid=wakeup-stage-card]').dataset.mode, 'connect')
  assert.equal(ui.window.document.querySelector('[role=dialog]'), null)
  await act(() => ui.button('接入中转站').click())
  const form = ui.get<HTMLFormElement>('form')
  assert.equal(ui.get<HTMLDetailsElement>('details', form).open, false)
  assert.deepEqual([...form.querySelectorAll('input:not([type=radio]):not(details input)')].map((el) =>
    el.closest('label')?.textContent?.trim() ?? el.getAttribute('aria-label')), ['Base URL', '输入专用 API Key', '模型 ID'])
  assert.match(form.textContent!, /连接并测试/)
  assert.match(form.textContent!, /可能产生微量模型计费/)
  await act(() => ui.get<HTMLInputElement>('input[type=radio]:not(:checked)', form).click())
  await act(() => {
    ui.input(ui.get<HTMLInputElement>('input[placeholder^=https]', form), 'http://[::1]:11434/v1')
    ui.input(ui.get<HTMLInputElement>('input[aria-label="输入环境变量名"]', form), 'EXAMPLE_KEY')
    ui.input(ui.get<HTMLInputElement>('label input[maxlength="200"]', form), 'fixture-local')
  })
  await act(() => ui.button('仅保存配置', form).click())
  await ui.until(() => assert.match(ui.text(), /配置已保存/))
  assert.equal(calls.filter((call) => call.endsWith(relayPath)).length, 1)
  assert.equal(calls.some((call) => call.endsWith('/test')), false)
  assert.doesNotMatch(ui.text(), /唤醒打招呼/)
})

test('wakeup with discovered credentials selects a model and reports the real test result', async (t) => {
  const ui = await mount(t)
  const { WakeupStageCard } = await import('../src/components/WakeupStageCard.js')
  const writes: { path: string; body: unknown }[] = []
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    if (url === providerPath) return Response.json(catalog([provider('openai', { authStatus: credential('environment') })]))
    if (url === sessionsPath) return Response.json([])
    if (url === `${providerPath}/openai/models`) return Response.json({ providerId: 'openai', models })
    const target = { provider: 'openai', modelId: 'fixture-two' }
    writes.push({ path: String(url), body: JSON.parse(String(init?.body)) })
    if (url === brainPath) return Response.json({ ...brain, effectiveBrainModel: { ...unconfigured, ...target, source: 'configured', modelReady: true } })
    if (url === `${brainPath}/test`) return Response.json({
      ...target, checkedAt: fixtureTime, latencyMs: 17, ok: false, errorCode: 'rate_limited', errorMessage: '测试配额不足', replyPreview: null,
    })
    assert.fail(String(url))
  } })
  function Stage() {
    return createElement(WakeupStageCard, {
      runtime: useProviderAuthRuntime(api, true), model: { ...unconfigured, hasAnyConfiguredProvider: true }, onSettings() {},
    })
  }
  await ui.render(createElement(Stage))
  await ui.until(() => assert.equal(ui.get('[data-testid=wakeup-stage-card]').dataset.mode, 'choose_model'))
  const selector = () => [...ui.get('[data-testid=provider-model-picker]').querySelectorAll<HTMLButtonElement>('[role=combobox]')].at(-1)!
  await ui.until(() => assert.equal(selector().disabled, false))
  const modelList = await openSelect(selector())
  assert.equal(modelList.querySelectorAll('[role=option]').length, 2)
  assert.match(ui.text(), /环境变量.*仅保存模型.*保存并测试连通性/)
  assert.deepEqual(writes, [])
  await chooseSelectOption(selector(), 'fixture-two')
  await act(() => ui.button('保存并测试连通性').click())
  await ui.until(() => assert.match(ui.text(), /连通性测试失败 · rate_limited：测试配额不足 · 17 ms/))
  assert.deepEqual(writes, [brainPath, `${brainPath}/test`].map((path) => ({ path, body: { provider: 'openai', modelId: 'fixture-two' } })))
})

test('OAuth refresh recovery ignores a late poll, displays device actions independently, polls to terminal and refreshes', { timeout: 12_000 }, async (t) => {
  const ui = await mount(t)
  const { WakeupStageCard } = await import('../src/components/WakeupStageCard.js')
  const open = t.mock.method(ui.window, 'open', () => null)
  const clipboard = t.mock.fn(async (_text: string) => {})
  t.mock.getter(globalThis, 'navigator', () => ({ clipboard: { writeText: clipboard } }))
  const now = new Date()
  const device = {
    type: 'device_code', userCode: 'TEST-CODE', verificationUri: 'https://auth.example.invalid/device',
    expiresInSeconds: 30, intervalSeconds: 5, copyCodeOnConfirm: true, openBrowserOnConfirm: true, at: now.toISOString(),
  } as const
  const active = authSnapshot({ notices: [device], expiresAt: new Date(now.valueOf() + 60_000).toISOString() })
  const stale = Promise.withResolvers<Response>()
  const refreshedCatalog = Promise.withResolvers<Response>()
  let sessionReads = 0
  let catalogReads = 0
  let brainReads = 0
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    if (url === sessionsPath) return Response.json([active])
    if (url === `${sessionsPath}/${sessionId}/respond`) {
      assert.deepEqual(JSON.parse(String(init?.body)), { promptId: 'fixture-text', value: '' })
      return Response.json({ ...active, revision: 3, status: 'verifying', activePrompt: null })
    }
    if (url === `${sessionsPath}/${sessionId}` && ++sessionReads === 1) return stale.promise
    if (url === `${sessionsPath}/${sessionId}`) return Response.json({
      ...active, revision: 4, status: 'synced_with_warning', finishedAt: fixtureTime, activePrompt: null, notices: [],
      warning: '凭据已保存，但未能同步模型设置，请重新同步。',
    })
    if (url === providerPath) {
      return ++catalogReads === 1 ? Response.json(catalog([provider('github-copilot')])) : refreshedCatalog.promise
    }
    if (url === `${providerPath}/github-copilot/models`) return Response.json({ providerId: 'github-copilot', models })
    if (url === brainPath) { brainReads++; return Response.json({ ...brain, models: [] }) }
    if (url === '/v1/system/local-runtimes/probe') return Response.json(noProbe)
    assert.fail(String(url))
  } })
  function Stage() {
    useBrainModelSettings(api, true)
    const runtime = useProviderAuthRuntime(api, true)
    return createElement(WakeupStageCard, { runtime, model: unconfigured, onSettings() {} })
  }
  await ui.render(createElement(Stage))
  await ui.until(() => {
    assert.match(ui.text(), /TEST-CODE/)
    assert.match(ui.text(), /设备码有效剩余 0:[23]\d/)
    assert.equal(sessionReads, 1)
  })
  const progress = ui.get<HTMLProgressElement>('progress[aria-label="设备码剩余有效期"]')
  assert.equal(progress.max, 30)
  await ui.until(() => assert.ok(progress.value > 0 && progress.value < progress.max))
  await act(() => ui.button('复制设备码').click())
  await act(() => ui.button('打开授权页').click())
  assert.equal(open.mock.callCount(), 1)
  assert.deepEqual(clipboard.mock.calls[0]?.arguments, ['TEST-CODE'])
  assert.match(ui.text(), /设备码已复制.*弹窗未打开/)
  assert.equal(ui.get<HTMLAnchorElement>('a[href^="https://auth.example.invalid"]').rel, 'noreferrer')
  const replace = t.mock.fn()
  const child = { opener: {}, location: { replace } }
  open.mock.mockImplementation(() => child as unknown as Window)
  clipboard.mock.mockImplementation(async () => { throw new Error('Permission denied') })
  await act(() => ui.button('打开授权页').click())
  await act(() => ui.button('复制设备码').click())
  assert.equal(child.opener, null)
  assert.deepEqual(replace.mock.calls[0]?.arguments, [device.verificationUri])
  assert.match(ui.text(), /剪贴板不可用.*已打开授权页/)
  await act(() => ui.get<HTMLFormElement>('[data-testid=provider-auth-interaction] form')
    .dispatchEvent(new ui.window.Event('submit', { bubbles: true, cancelable: true })))
  await ui.until(() => assert.match(ui.text(), /正在确认授权状态/))
  await act(() => stale.resolve(Response.json({ ...active, revision: 2 })))
  assert.doesNotMatch(ui.text(), /可留空的 OAuth 输入/)
  await ui.until(() => {
    assert.match(ui.text(), /凭据已保存，但未能同步模型设置/)
    assert.match(ui.text(), /正在检查已发现的凭据/)
    assert.equal(catalogReads, 2)
    assert.equal(brainReads, 2)
  })
  assert.equal(sessionReads, 2)
  assert.doesNotMatch(ui.text(), /TEST-CODE|取消会话/)
  assert.doesNotMatch(ui.text(), /没有可选模型/)
  await act(() => refreshedCatalog.resolve(Response.json(catalog([
    provider('github-copilot', { authStatus: credential('stored') }),
  ]))))
  await ui.until(() => assert.match(ui.text(), /fixture-one/))
  await act(() => delay(2_100))
  assert.equal(sessionReads, 2)
})

test('authorization links accept only HTTP(S), and unsafe prompt input explains why it cannot submit', async (t) => {
  const ui = await mount(t)
  const { ProviderAuthInteraction } = await import('../src/components/ProviderAuthInteraction.js')
  const onRespond = t.mock.fn()
  const open = t.mock.method(ui.window, 'open', () => null)
  const valid = 'https://auth.example.invalid/link'
  const blocked = 'data:text/plain,fixture'
  const active = authSnapshot({ notices: [
    { type: 'auth_url', url: blocked, at: fixtureTime, instructions: null },
    { type: 'info', at: fixtureTime, message: '授权帮助', links: [
      { url: blocked, label: '不可打开' }, { url: valid, label: '查看说明' }, { url: '/relative', label: '相对地址' },
    ] },
  ] })
  await ui.render(createElement(ProviderAuthInteraction, { session: active, busy: false, onRespond, onCancel() {} }))
  assert.deepEqual([...ui.window.document.querySelectorAll('a')].map(({ href }) => href), [valid])
  assert.doesNotMatch(ui.text(), /打开授权页/)
  assert.equal(open.mock.callCount(), 0)
  const input = ui.get<HTMLInputElement>('form input')
  await act(() => ui.input(input, '  !fixture'))
  assert.equal(input.getAttribute('aria-invalid'), 'true')
  assert.match(ui.get('[role=alert]').textContent ?? '', /不能以 ! 开头/)
  assert.equal(ui.button('继续').disabled, true)
  await act(() => ui.input(input, 'fixture\tvalue'))
  assert.match(ui.get('[role=alert]').textContent ?? '', /不能包含控制字符/)
  assert.equal(ui.button('继续').disabled, true)
  assert.equal(onRespond.mock.callCount(), 0)
})

test('model settings has no manual fallback, protects read-only entries, and confirms shared overwrite, cancel and logout', async (t) => {
  const ui = await mount(t)
  const { SettingsDialog } = await import('../src/components/SettingsDialog.js')
  const calls: { method: string; url: string; body: unknown }[] = []
  const shared = provider('openai', { authStatus: credential('stored', true) })
  const readonly = provider('fixture-readonly', { origin: 'models_json', authStatus: credential('models_json_command', true) })
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ method, url: String(url), body })
    if (url === providerPath || url === `${providerPath}?refresh=1`) return Response.json(catalog([shared, readonly]))
    if (url === brainPath) return Response.json({ ...brain, models: [] })
    if (url === sessionsPath && method === 'GET') return Response.json([])
    if (url === sessionsPath && method === 'POST') return Response.json(authSnapshot({
      providerId: 'openai', method: 'api_key', activePrompt: { type: 'secret', promptId: 'key', message: '输入 API Key' },
    }))
    if (url === `${sessionsPath}/${sessionId}`) return Response.json(authSnapshot({ providerId: 'openai', method: 'api_key' }))
    if (url === `${sessionsPath}/${sessionId}/cancel`) return Response.json(authSnapshot({
      providerId: 'openai', method: 'api_key', revision: 2, status: 'cancelled', finishedAt: fixtureTime,
      warning: '取消前凭据可能已保存，请检查共享配置。',
    }))
    if (url === `${providerPath}/openai/auth?confirmShared=1`) return Response.json(brain)
    assert.fail(String(url))
  } })
  function Settings() {
    const runtime = useProviderAuthRuntime(api, true)
    return createElement(SettingsDialog, {
      api, open: true, activeTab: 'model', providerRuntime: runtime, hasToken: true, connectionState: 'streaming',
      cursorSeq: null, effectiveBrainModel: unconfigured, notifications: createConversationNotifications(() => {}),
      onOpenChange() {}, onSelectTab() {}, onUpdateToken() {}, onClearToken() {}, onForceResync() {},
      onOpenThread() {}, async onReopenThread() {},
    })
  }
  await ui.render(createElement(Settings))
  await ui.until(() => assert.match(ui.text(), /fixture-readonly/))
  assert.equal(ui.get('[data-testid=brain-provider-select]').getAttribute('role'), 'combobox')
  assert.equal(ui.get('[data-testid=brain-model-select]').getAttribute('role'), 'combobox')
  assert.equal(ui.get<HTMLButtonElement>('[data-testid=save-brain-model-button]').disabled, true)
  const readonlyRow = [...ui.window.document.querySelectorAll('li')].find((el) => el.textContent?.includes('fixture-readonly'))!
  assert.match(readonlyRow.textContent!, /只读配置/)
  assert.doesNotMatch(readonlyRow.textContent!, /编辑|删除|登出/)
  await act(() => ui.input(ui.get<HTMLInputElement>('input[type=search]'), 'fixture-readonly'))
  assert.equal(ui.window.document.querySelectorAll('[aria-label=提供方列表] li').length, 1)
  await act(() => ui.input(ui.get<HTMLInputElement>('input[type=search]'), 'openai'))
  await act(() => ui.button('API Key').click())
  assert.match(ui.text(), /替换凭据.*~\/.pi\/agent\/auth.json/)
  assert.equal(calls.some(({ method }) => method === 'POST'), false)
  await act(() => ui.button('确认替换共享凭据').click())
  await ui.until(() => assert.equal(ui.get<HTMLInputElement>('[data-testid=provider-auth-interaction] input').type, 'password'))
  assert.deepEqual(calls.find(({ method }) => method === 'POST')?.body,
    { providerId: 'openai', method: 'api_key', confirmOverwrite: true })
  await act(() => ui.button('取消会话').click())
  await ui.until(() => assert.match(ui.text(), /取消前凭据可能已保存/))
  await act(() => ui.button('返回提供方').click())
  await act(() => ui.button('登出').click())
  assert.equal(calls.some(({ method }) => method === 'DELETE'), false)
  await act(() => ui.button('确认登出').click())
  await ui.until(() => assert.ok(calls.some(({ method, url }) => method === 'DELETE' && url.endsWith('?confirmShared=1'))))
  await ui.until(() => assert.equal(ui.button('刷新').disabled, false))
  await act(() => ui.button('刷新').click())
  await ui.until(() => assert.ok(calls.some(({ url }) => url === `${providerPath}?refresh=1`)))
})

test('custom endpoints can be saved from a direct local probe and removed only after confirmation', async (t) => {
  const ui = await mount(t)
  const { ProviderAuthPanel } = await import('../src/components/ProviderAuthPanel.js')
  const localPath = '/v1/system/custom-providers/local-ollama-ipv6'
  const writes: string[] = []
  const save = Promise.withResolvers<void>()
  let entry: ReturnType<typeof provider> | null = null
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    if (url === providerPath) return Response.json(catalog(entry ? [entry] : []))
    if (url === sessionsPath) return Response.json([])
    if (url === '/v1/system/local-runtimes/probe') return Response.json({
      ...noProbe, candidates: [{ runtime: 'ollama', baseUrl: 'http://[::1]:11434/v1', api: 'openai-completions',
        authMode: 'none', models: [{ id: 'fixture-local' }] }],
    })
    if (url === localPath && init?.method === 'PUT') {
      assert.deepEqual(JSON.parse(String(init.body)), {
        providerId: 'local-ollama-ipv6', name: 'Ollama 本机', baseUrl: 'http://[::1]:11434/v1',
        api: 'openai-completions', models: [{ id: 'fixture-local' }], authMode: 'none',
      })
      entry = provider('local-ollama-ipv6', { origin: 'models_json', editableCustom: true,
        customAuthMode: 'none', supportsApiKeyLogin: false, authStatus: credential('models_json_key') })
      writes.push('upsert')
      await save.promise
      return Response.json(entry)
    }
    if (url === brainPath && init?.method === 'PUT') {
      writes.push('select')
      assert.deepEqual(JSON.parse(String(init.body)), { provider: 'local-ollama-ipv6', modelId: 'fixture-local' })
      return Response.json(brain)
    }
    if (url === localPath && init?.method === 'DELETE') {
      entry = null
      writes.push('delete')
      return Response.json(brain)
    }
    if (url === `${providerPath}/local-ollama-ipv6/models`) return Response.json({ providerId: 'local-ollama-ipv6', models })
    assert.fail(String(url))
  } })
  function Panel() {
    const runtime = useProviderAuthRuntime(api, true)
    return createElement(ProviderAuthPanel, { runtime, wakeup: true, effectiveModel: unconfigured })
  }
  await ui.render(createElement(Panel))
  await ui.until(() => assert.match(ui.text(), /使用本机模型/))
  await act(() => ui.button('使用本机模型').click())
  assert.equal(ui.get<HTMLInputElement>('input[placeholder^=https]').value, 'http://[::1]:11434/v1')
  assert.match(ui.text(), /本地无鉴权/)
  const protocol = ui.get<HTMLButtonElement>('form [role=combobox]')
  assert.equal(protocol.hasAttribute('data-disabled'), false)
  await act(() => ui.button('仅保存配置').click())
  assert.equal(protocol.hasAttribute('data-disabled'), true)
  await act(() => save.resolve())
  await ui.until(() => assert.match(ui.text(), /配置已保存/))
  await act(() => ui.button('完成').click())
  await ui.until(() => assert.match(ui.text(), /删除/))
  await act(() => ui.button('删除').click())
  assert.deepEqual(writes, ['upsert', 'select'])
  await act(() => ui.button('确认删除').click())
  await ui.until(() => assert.deepEqual(writes, ['upsert', 'select', 'delete']))
})

test('the ready-model add entry keeps discovery visible and tests relay and local endpoints without activating them', async (t) => {
  const ui = await mount(t)
  const { WakeupStageCard } = await import('../src/components/WakeupStageCard.js')
  const ready = { ...unconfigured, provider: 'openai', modelId: 'fixture-one', modelReady: true, hasAnyConfiguredProvider: true }
  const calls: string[] = []
  const localId = 'local-ollama-ipv6'
  const relayId = 'relay-fixture-model'
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    if (url === providerPath) return Response.json(catalog([
      provider('openai', { authStatus: credential('environment') }), provider('anthropic'), provider('github-copilot'),
    ]))
    if (url === sessionsPath) return Response.json([])
    if (url === '/v1/system/local-runtimes/probe') return Response.json({
      ...noProbe, candidates: [{ runtime: 'ollama', baseUrl: 'http://[::1]:11434/v1',
        api: 'openai-completions', authMode: 'none', models: [{ id: 'fixture-local' }] }],
    })
    if (url === relayPath) {
      calls.push('relay')
      assert.equal(JSON.parse(String(init?.body)).selectAsActiveBrain, false)
      return Response.json({
        ...brain, effectiveBrainModel: ready, providerId: relayId, modelId: 'fixture-relay', provider: provider(relayId),
      }, { status: 201 })
    }
    if (url === `/v1/system/custom-providers/${localId}` && init?.method === 'PUT') {
      calls.push('custom')
      return Response.json(provider(localId, { origin: 'models_json', editableCustom: true, customAuthMode: 'none' }))
    }
    if (url === brainPath && init?.method === 'PUT') calls.push('unexpected activation')
    if (url === `${brainPath}/test`) {
      const target = JSON.parse(String(init?.body))
      calls.push(target.provider)
      return Response.json({ ...target, checkedAt: fixtureTime, latencyMs: 5, ok: true,
        replyPreview: 'OK', errorCode: null, errorMessage: null })
    }
    assert.fail(String(url))
  } })
  function ReadyAddStage() {
    const runtime = useProviderAuthRuntime(api, true)
    return createElement(WakeupStageCard, { runtime, model: ready, onSettings() {} })
  }
  await ui.render(createElement(ReadyAddStage))
  const stage = ui.get('[data-testid=wakeup-stage-card]')
  await ui.until(() => assert.match(stage.textContent ?? '', /\[::1\]:11434.*Claude.*OpenAI.*GitHub Copilot.*接入中转站/))
  assert.equal(stage.querySelector('[data-testid=provider-model-picker]'), null)
  await act(() => ui.button('接入中转站', stage).click())
  const form = ui.get<HTMLFormElement>('form', stage)
  assert.equal(ui.get<HTMLInputElement>('input[type=checkbox]', form).checked, false)
  await act(() => {
    ui.input(ui.get<HTMLInputElement>('input[placeholder^=https]', form), 'https://relay.example.invalid/v1')
    ui.input(ui.get<HTMLInputElement>('input[type=password]', form), 'fixture-key')
    ui.input(ui.get<HTMLInputElement>('input[maxlength="200"]', form), 'fixture-relay')
  })
  await act(() => ui.button('保存并测试', form).click())
  await ui.until(() => assert.match(stage.textContent ?? '', /连通性测试通过/))
  assert.ok(ui.button('测试连通性', form))
  await act(() => ui.button('完成', form).click())
  await act(() => ui.button('使用本机模型', stage).click())
  const custom = ui.get<HTMLFormElement>('form', stage)
  assert.equal(ui.get<HTMLInputElement>('input[type=checkbox]', custom).checked, false)
  await act(() => ui.button('保存并测试', custom).click())
  await ui.until(() => assert.deepEqual(calls, ['relay', relayId, 'custom', localId]))
})

test('composer protects draft, image and quote until readiness, and recovery actions remain explicit', async (t) => {
  const ui = await mount(t)
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const copy = t.mock.fn(async (_text: string) => {})
  t.mock.getter(globalThis, 'navigator', () => ({ clipboard: { writeText: copy } }))
  const session = createComposerSession()
  t.after(() => session.dispose())
  session.actor.start()
  const quote = { kind: 'quote', messageId: MessageId.make('fixture-quote'), role: 'assistant', excerpt: '原文摘录' } as const
  const attachment = { file: new File(['fixture'], 'fixture.png', { type: 'image/png' }), name: 'fixture.png', path: '/fixture/image.png' }
  session.actor.send({ type: 'CHANGE_DRAFT', value: '请查看这张图' })
  session.actor.send({ type: 'UPLOAD_SUCCEEDED', attachment })
  session.actor.send({ type: 'CHANGE_QUOTE', quote })
  const old: Message = {
    id: MessageId.make('fixture-old-message'), role: 'user', threadId: null, content: '原失败问题',
    refs: [quote], version: 1, seq: EventSeq.make(7), createdAt: fixtureTime,
  }
  const reason = '一段应完整保留的失败原因\n上游返回模型暂不可用'
  const failedModel = { provider: 'github-copilot', modelId: 'gemini-4-neon' }
  await applySseEvent(ui.client, unusedApi, {
    seq: EventSeq.make(8), type: 'brain.failed', entityId: old.id, version: 1, createdAt: fixtureTime,
    summary: { reason, model: failedModel },
  })
  const onSendMessage = t.mock.fn(async (_payload: unknown) => {})
  const onOpenModelSettings = t.mock.fn()
  function Timeline({ ready }: { ready: boolean | null }) {
    const runtime = useProviderAuthRuntime(unusedApi, false)
    return createElement(MainTimeline, {
      ...emptyMain, messages: [old], brainFailures: ui.client.getQueryData(queryKeys.brainFailures), providerRuntime: runtime,
      isLoading: ready === null,
      effectiveBrainModel: ready === null ? null : ready
        ? { ...unconfigured, modelReady: true, provider: 'openai', modelId: 'org/fixture-one' } : unconfigured,
      composerSession: session, onSendMessage, onOpenModelSettings,
    })
  }
  await ui.render(createElement(Timeline, { ready: null }))
  assert.equal(ui.get<HTMLButtonElement>('[aria-label="发送消息"]').disabled, true)
  await act(() => ui.get('textarea').dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  assert.equal(onSendMessage.mock.callCount(), 0)
  assert.equal(ui.get<HTMLTextAreaElement>('textarea').value, '请查看这张图')
  assert.match(ui.get('[aria-label="待发送图片"]').textContent ?? '', /fixture.png/)
  await ui.render(createElement(Timeline, { ready: false }))
  assert.equal(ui.window.document.querySelector('[role=dialog]'), null)
  assert.match(ui.text(), /未连接模型/)
  await act(() => ui.get('[aria-label="发送消息"]').click())
  await act(() => ui.get('textarea').dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  assert.match(ui.text(), /先连接模型再发送。草稿和附件已保留/)
  assert.equal(onSendMessage.mock.callCount(), 0)
  assert.equal(ui.get<HTMLTextAreaElement>('textarea').value, '请查看这张图')
  assert.match(ui.get('[aria-label="待发送图片"]').textContent ?? '', /fixture.png/)
  assert.match(ui.get('[data-testid=composer-quote]').textContent ?? '', /原文摘录/)
  await act(() => ui.button('去配置模型', ui.get('[data-testid=main-composer]')).click())
  assert.ok(ui.get('[data-testid=wakeup-stage-card]').closest('[role=dialog]'))
  assert.equal(ui.get('[data-testid=main-timeline-scroll]').querySelector('[data-testid=wakeup-stage-card]'), null)
  await act(() => ui.get('[role=dialog] button[aria-label="关闭"]').click())
  await ui.until(() => assert.equal(ui.window.document.querySelector('[role=dialog]'), null))

  const recovery = ui.get(`[data-testid=message-brain-failure-${old.id}]`)
  await act(() => ui.get('summary', recovery).click())
  assert.equal(ui.get<HTMLDetailsElement>('details', recovery).open, true)
  assert.equal(ui.get('pre', recovery).textContent, reason)
  await act(async () => { ui.button('复制原因', recovery).click() })
  assert.deepEqual(copy.mock.calls[0]?.arguments, [reason])
  assert.equal(ui.button('重试本条消息', recovery).disabled, true)
  await ui.render(createElement(Timeline, { ready: true }))
  assert.match(ui.text(), /fixture-one/)
  assert.match(recovery.textContent ?? '', /失败模型：github-copilot \/ gemini-4-neon/)
  await act(() => ui.button('去配置模型', recovery).click())
  assert.equal(onOpenModelSettings.mock.callCount(), 1)
  await act(async () => { ui.button('重试本条消息', recovery).click() })
  await ui.until(() => assert.match(recovery.textContent!, /已重发/))
  assert.deepEqual(onSendMessage.mock.calls[0]?.arguments, [{ content: old.content, quote }])
  assert.equal(ui.get<HTMLTextAreaElement>('textarea').value, '请查看这张图')
  await act(async () => { ui.get('[aria-label="发送消息"]').click() })
  await ui.until(() => assert.equal(ui.get<HTMLTextAreaElement>('textarea').value, ''))
  assert.deepEqual(onSendMessage.mock.calls[1]?.arguments, [{ content: `请查看这张图\n${attachment.path}`, quote }])
})

test('quick chip renders flat model list, context window, effort controls, filter, error state, and settings trigger', async (t) => {
  const ui = await mount(t)
  const { BrainModelQuickChip } = await import('../src/components/BrainModelQuickChip.js')
  const updates: Array<{ provider: string | null; modelId: string | null; thinkingLevel?: string | null }> = []
  let failNext = false
  let deferred: Promise<Response> | undefined
  let current = {
    ...unconfigured,
    provider: 'prov-alpha',
    modelId: 'model-reasoner',
    thinkingLevel: 'medium' as string | null,
    source: 'configured' as const,
    modelReady: true,
    hasAnyConfiguredProvider: true,
  }
  const discovered = [
    { provider: 'prov-alpha', id: 'model-reasoner', name: 'Reasoner Pro', reasoning: true, contextWindow: 1_000_000, recommendedFor: '', strengths: [] },
    { provider: 'prov-alpha', id: 'model-balanced', name: 'Balanced Plus', reasoning: true, contextWindow: 200_000, recommendedFor: '', strengths: [] },
    { provider: 'prov-beta', id: 'model-fast', name: 'Fast Lite', reasoning: false, contextWindow: null, recommendedFor: '', strengths: [] },
  ]
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    if (url === providerPath) {
      return Response.json(catalog([
        provider('prov-alpha', { name: 'Alpha Cloud', authStatus: credential('environment') }),
        provider('prov-beta', { name: 'Beta Local', authStatus: credential('environment') }),
      ]))
    }
    if (url === sessionsPath) return Response.json([])
    if (url === brainPath) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { provider: string | null; modelId: string | null; thinkingLevel?: string | null }
        updates.push(body)
        if (deferred) {
          const response = deferred
          deferred = undefined
          return response
        }
        if (failNext) {
          failNext = false
          return Response.json({ error: '模型切换暂不可用' }, { status: 500 })
        }
        current = { ...current, provider: body.provider, modelId: body.modelId, thinkingLevel: body.thinkingLevel ?? null }
      }
      return Response.json({
        brainConfig: { provider: current.provider, modelId: current.modelId, thinkingLevel: current.thinkingLevel, updatedAt: fixtureTime },
        effectiveBrainModel: current,
        models: discovered,
      })
    }
    assert.fail(String(url))
  } })
  const settings = t.mock.fn()
  function Quick() {
    const runtime = useProviderAuthRuntime(api, true)
    const result = useBrainModelSettings(api, true).data
    return createElement(BrainModelQuickChip, {
      runtime,
      model: result?.effectiveBrainModel ?? null,
      models: result?.models ?? [],
      onSettings: settings,
    })
  }
  await ui.render(createElement(Quick))
  await ui.until(() => assert.equal(ui.get('.damiao-model-chip').textContent, 'Reasoner Pro'))
  await act(() => ui.get('.damiao-model-chip').click())

  const popup = ui.get('[data-testid=brain-model-quick-popover]')
  assert.equal(popup.querySelector('[role=combobox]'), null)
  assert.equal(popup.querySelector('[data-testid=quick-model-filter]'), null)
  for (const legacyText of ['当前大脑', '快速切换模型', '将发送极简测试请求', '测试连通性', '新增提供方']) {
    assert.equal(popup.textContent?.includes(legacyText), false, `Unexpected legacy text: ${legacyText}`)
  }
  assert.equal(ui.get('[data-testid=quick-context-value]', popup).textContent, '1M')
  // Both groups use native buttons with independent Tab stops and pressed state.
  for (const name of ['可用模型', '思考强度']) {
    const group = ui.get(`[role=group][aria-label="${name}"]`, popup)
    const buttons = group.querySelectorAll('button')
    assert.ok(buttons.length > 1)
    assert.equal(group.querySelectorAll('button[aria-pressed=true]').length, 1)
    for (const button of buttons) {
      assert.equal(button.tabIndex, 0)
      assert.equal(button.hasAttribute('role'), false)
    }
  }
  assert.equal(ui.get('[data-testid=quick-effort-medium]', popup).getAttribute('aria-pressed'), 'true')
  assert.equal(ui.get('[data-testid=quick-model-option-prov-alpha-model-reasoner]', popup).getAttribute('aria-pressed'), 'true')
  assert.match(ui.get('[data-testid=quick-model-option-prov-alpha-model-balanced]', popup).textContent ?? '', /Balanced Plus.*Alpha Cloud.*200K/)

  // Clicking an Effort option persists immediately and keeps popover open.
  await act(() => ui.get('[data-testid=quick-effort-high]', popup).click())
  await ui.until(() => assert.equal(ui.get('[data-testid=quick-effort-high]', popup).getAttribute('aria-pressed'), 'true'))
  assert.deepEqual(updates.at(-1), { provider: 'prov-alpha', modelId: 'model-reasoner', thinkingLevel: 'high' })
  assert.equal(ui.get('.damiao-model-chip').getAttribute('aria-expanded'), 'true')

  // Switching to another reasoning model preserves valid thinkingLevel and keeps popover open.
  await act(() => ui.get('[data-testid=quick-model-option-prov-alpha-model-balanced]', popup).click())
  await ui.until(() => assert.equal(ui.get('.damiao-model-chip').textContent, 'Balanced Plus'))
  assert.deepEqual(updates.at(-1), { provider: 'prov-alpha', modelId: 'model-balanced', thinkingLevel: 'high' })
  assert.equal(ui.get('[data-testid=quick-context-value]', popup).textContent, '200K')
  assert.equal(ui.get('.damiao-model-chip').getAttribute('aria-expanded'), 'true')

  // Switching to default effort sends thinkingLevel: null.
  await act(() => ui.get('[data-testid=quick-effort-default]', popup).click())
  await ui.until(() => assert.equal(ui.get('[data-testid=quick-effort-default]', popup).getAttribute('aria-pressed'), 'true'))
  assert.deepEqual(updates.at(-1), { provider: 'prov-alpha', modelId: 'model-balanced', thinkingLevel: null })

  // Switching to a non-reasoning model resets thinkingLevel to null, displays 未提供 for null contextWindow, and shows 不支持 for Effort.
  await act(() => ui.get('[data-testid=quick-model-option-prov-beta-model-fast]', popup).click())
  await ui.until(() => assert.equal(ui.get('.damiao-model-chip').textContent, 'Fast Lite'))
  assert.deepEqual(updates.at(-1), { provider: 'prov-beta', modelId: 'model-fast', thinkingLevel: null })
  assert.equal(ui.get('[data-testid=quick-context-value]', popup).textContent, '未提供')
  assert.equal(ui.get('[data-testid=quick-effort-unsupported]', popup).textContent, '不支持')
  assert.equal(popup.querySelector('[role=group][aria-label="思考强度"]'), null)

  // A mutation can finish after the popup closes. Reopening must start without its error.
  const trigger = ui.get('.damiao-model-chip')
  const reasoner = '[data-testid=quick-model-option-prov-alpha-model-reasoner]'
  const delayedFailure = Promise.withResolvers<Response>()
  deferred = delayedFailure.promise
  await act(() => ui.get(reasoner, popup).click())
  await ui.until(() => assert.equal(ui.get(reasoner, popup).getAttribute('aria-disabled'), 'true'))
  await act(() => trigger.click())
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  await act(() => delayedFailure.resolve(Response.json({ error: '迟到的保存失败' }, { status: 500 })))
  await ui.until(() => assert.equal(ui.client.getMutationCache().getAll().at(-1)?.state.status, 'error'))
  await act(() => trigger.click())
  const reopened = ui.get('[data-testid=brain-model-quick-popover]')
  assert.equal(reopened.querySelector('[data-testid=quick-model-error]'), null)

  // Two clicks before the pending render can overlap. The older success must not clear the newer error.
  const older = Promise.withResolvers<Response>()
  deferred = older.promise
  failNext = true
  await act(() => {
    ui.get(reasoner, reopened).click()
    ui.get('[data-testid=quick-model-option-prov-alpha-model-balanced]', reopened).click()
  })
  await ui.until(() => assert.match(ui.get('[data-testid=quick-model-error]', reopened).textContent ?? '', /模型切换暂不可用/))
  assert.deepEqual(updates.slice(-2).map(({ modelId }) => modelId), ['model-reasoner', 'model-balanced'])
  await act(() => older.resolve(Response.json({
    brainConfig: { provider: current.provider, modelId: current.modelId, thinkingLevel: null, updatedAt: fixtureTime },
    effectiveBrainModel: current,
    models: discovered,
  })))
  await ui.until(() => assert.equal(ui.client.getMutationCache().getAll().at(-2)?.state.status, 'success'))
  assert.match(ui.get('[data-testid=quick-model-error]', reopened).textContent ?? '', /模型切换暂不可用/)

  // Settings gear icon closes popover and invokes onSettings.
  await act(() => ui.get('[aria-label="模型设置"]', reopened).click())
  assert.equal(settings.mock.callCount(), 1)
  assert.equal(ui.get('.damiao-model-chip').getAttribute('aria-expanded'), 'false')
})

for (const scenario of ['same render', 'remount', 'during cancellation'] as const) {
  test(`quick chip keeps the newer successful model in both caches and the UI (${scenario})`, async (t) => {
    const ui = await mount(t)
    const { BrainModelQuickChip } = await import('../src/components/BrainModelQuickChip.js')
    const discovered = [0, 1, 2].map((index) => ({
      provider: 'fixture', id: `model-${index}`, name: `Model ${index}`, reasoning: true,
      contextWindow: (index + 1) * 100_000, recommendedFor: '', strengths: [],
    }))
    const results = discovered.map(({ provider, id }, index) => ({
      brainConfig: { provider, modelId: id, thinkingLevel: null, updatedAt: `2026-01-01T00:00:0${index}.000Z` },
      effectiveBrainModel: { ...unconfigured, provider, modelId: id, source: 'configured' as const, modelReady: true },
    }))
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
      assert.equal(url, brainPath)
      assert.equal(init?.method, 'PUT')
      const { modelId } = JSON.parse(String(init.body))
      if (modelId === discovered[1]!.id) return first.promise
      assert.equal(modelId, discovered[2]!.id)
      return second.promise
    } })
    ui.client.setQueryData(queryKeys.providers, catalog([provider('fixture', { authStatus: credential('environment') })]))
    ui.client.setQueryData<BrainModelSettings>(queryKeys.brainModelSettings, { ...results[0]!, models: discovered })
    ui.client.setQueryData<WorkspaceMetaSnapshot>(queryKeys.meta, {
      cursorSeq: EventSeq.make(0), lastSeen: { userLastSeenSeq: EventSeq.make(0), version: 0 },
      brief: [], enabledMiniApps: [], effectiveBrainModel: results[0]!.effectiveBrainModel,
    })
    function Quick() {
      const runtime = useProviderAuthRuntime(api, false)
      const settings = useBrainModelSettings(api, false).data!
      return createElement(BrainModelQuickChip, {
        runtime, model: settings.effectiveBrainModel, models: settings.models, onSettings() {},
      })
    }
    const open = () => act(() => ui.get('.damiao-model-chip').click())
    const option = (index: number) => ui.get(`[data-testid=quick-model-option-fixture-model-${index}]`)
    const assertLatest = () => {
      assert.deepEqual(ui.client.getQueryData<BrainModelSettings>(queryKeys.brainModelSettings), {
        ...results[2], models: discovered,
      })
      assert.deepEqual(ui.client.getQueryData<WorkspaceMetaSnapshot>(queryKeys.meta)?.effectiveBrainModel, results[2]!.effectiveBrainModel)
      assert.equal(ui.get('.damiao-model-chip').textContent, 'Model 2')
      assert.equal(ui.get('[data-testid=quick-context-value]').textContent, '300K')
      assert.equal(option(2).getAttribute('aria-pressed'), 'true')
      assert.equal(option(1).getAttribute('aria-pressed'), 'false')
    }
    await ui.render(createElement(Quick))
    await open()
    const release = Promise.withResolvers<void>()
    if (scenario === 'same render') {
      await act(() => { option(1).click(); option(2).click() })
    } else {
      await act(() => option(1).click())
      await ui.until(() => assert.equal(option(1).getAttribute('aria-disabled'), 'true'))
      if (scenario === 'during cancellation') {
        const cancel = t.mock.method(ui.client, 'cancelQueries', () => release.promise, { times: 1 })
        await act(() => first.resolve(Response.json(results[1])))
        await ui.until(() => assert.equal(cancel.mock.callCount(), 1))
      }
      await open()
      await ui.render(createElement(Quick, { key: 'remounted' }))
      await open()
      await act(() => option(2).click())
    }
    await act(() => second.resolve(Response.json(results[2])))
    await ui.until(assertLatest)
    await act(() => {
      if (scenario === 'during cancellation') release.resolve()
      else first.resolve(Response.json(results[1]))
    })
    await ui.until(() => assert.deepEqual(ui.client.getMutationCache().getAll().map(m => m.state.status), ['success', 'success']))
    assertLatest()
  })
}

test('quick chip shows filter input when more than 8 models exist and renders empty state with settings entry', async (t) => {
  const ui = await mount(t)
  const { BrainModelQuickChip } = await import('../src/components/BrainModelQuickChip.js')
  const manyModels = Array.from({ length: 10 }, (_, index) => ({
    provider: index % 2 === 0 ? 'prov-alpha' : 'prov-beta',
    id: `model-${index + 1}`,
    name: `Fixture Model ${index + 1}`,
    reasoning: true,
    contextWindow: index === 0 ? 128_000 : 200_000,
    recommendedFor: '',
    strengths: [],
  }))
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url) {
    if (url === providerPath) {
      return Response.json(catalog([
        provider('prov-alpha', { name: 'Alpha Cloud', authStatus: credential('environment') }),
        provider('prov-beta', { name: 'Beta Local', authStatus: credential('environment') }),
      ]))
    }
    if (url === sessionsPath) return Response.json([])
    assert.fail(String(url))
  } })
  const settings = t.mock.fn()
  const active = { ...unconfigured, provider: 'prov-alpha', modelId: 'model-1', thinkingLevel: 'off', modelReady: true }

  function Quick({ list }: { list: typeof manyModels }) {
    const runtime = useProviderAuthRuntime(api, true)
    return createElement(BrainModelQuickChip, {
      runtime,
      model: list.length ? active : unconfigured,
      models: list,
      onSettings: settings,
    })
  }

  await ui.render(createElement(Quick, { list: manyModels }))
  await ui.until(() => assert.equal(ui.get('.damiao-model-chip').textContent, 'Fixture Model 1'))
  await act(() => ui.get('.damiao-model-chip').click())

  const filter = ui.get<HTMLInputElement>('[data-testid=quick-model-filter]')
  assert.equal(ui.get('[data-testid=quick-context-value]').textContent, '128K')
  assert.equal(ui.get('[data-testid=quick-effort-default]').getAttribute('aria-pressed'), 'true')
  await act(() => { ui.input(filter, 'beta model-10') })
  const options = ui.get('[data-testid=quick-model-list]').querySelectorAll('button')
  assert.equal(options.length, 1)
  assert.match(options[0]?.textContent ?? '', /Fixture Model 10/)
  // ArrowDown moves focus to the first visible button. Native Enter and Space activate it.
  const arrowDown = () => filter.dispatchEvent(new ui.window.KeyboardEvent('keydown', {
    key: 'ArrowDown', bubbles: true, cancelable: true,
  }))
  await act(() => { filter.focus(); arrowDown() })
  assert.equal(ui.window.document.activeElement, options[0])
  await act(() => { filter.focus(); ui.input(filter, 'missing'); arrowDown() })
  assert.equal(ui.window.document.activeElement, filter)

  await ui.render(createElement(Quick, { list: [] }))
  await ui.until(() => assert.ok(ui.get('[data-testid=quick-model-empty]')))
  await act(() => ui.button('前往模型设置').click())
  assert.equal(settings.mock.callCount(), 1)
})

test('Live Desk rests only when the unready model is not working or disconnected', () => {
  const scene = deriveDamiaoScene({ mood: 'idle', modelReady: false, unreadTotal: 2 })
  assert.equal(scene.label, '小憩待唤醒')
  assert.equal(deriveDamiaoScene({ mood: 'replying', modelReady: false }).id, 'working')
  assert.equal(deriveDamiaoScene({ mood: 'resting', modelReady: false }).subtitle, '等待连接')
  const markup = renderToStaticMarkup(createElement(DamiaoLiveDesk, { mood: 'idle', modelReady: false }))
  assert.match(markup, /sleeping/)
  assert.match(markup, /等待唤醒 · 先连上大脑/)
  assert.doesNotMatch(markup, /桌边待命/)
})

test('timeline renders a linked unknown decision safely, rejects a forged card, and keeps legacy standalone decisions', async () => {
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const client = new QueryClient()
  const message: Message = {
    id: MessageId.make('fixture-proposal-card'), role: 'assistant', threadId: null, content: '提案说明',
    seq: EventSeq.make(3), createdAt: fixtureTime, version: 1,
    refs: [{ kind: 'future_kind', decisionId: 'fixture-proposal' }, { kind: 'external_write', decisionId: 'fixture-spoof' }],
  }
  const future: Decision = {
    id: DecisionId.make('fixture-proposal'), kind: 'future_kind', proposal: { cardMessageId: message.id }, answer: null,
    threadId: null, status: 'pending', expiresAt: null, createdAt: fixtureTime, version: 1,
  }
  const spoof = { ...future, id: DecisionId.make('fixture-spoof'), kind: 'external_write',
    proposal: { cardMessageId: 'other-message', title: '不可见伪造提案' } }
  const standalone = { ...future, id: DecisionId.make('fixture-legacy'), kind: 'external_write', proposal: { title: '独立旧提案' } }
  const standaloneNull = { ...standalone, id: DecisionId.make('fixture-null'), proposal: { cardMessageId: null, title: '空值独立提案' } }
  const standaloneEmpty = { ...standalone, id: DecisionId.make('fixture-empty'), proposal: { cardMessageId: '', title: '空串独立提案' } }
  const markup = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MainTimeline, {
    ...emptyMain, messages: [message], pendingDecisions: [future, spoof, standalone, standaloneNull, standaloneEmpty],
  })))
  assert.equal(markup.match(/unknown-decision-card/g)?.length, 1)
  assert.match(markup, /future_kind · 只读/)
  assert.match(markup, /独立旧提案/)
  assert.match(markup, /空值独立提案/)
  assert.match(markup, /空串独立提案/)
  assert.doesNotMatch(markup, /不可见伪造提案/)
})
