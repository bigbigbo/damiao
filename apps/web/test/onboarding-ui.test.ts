import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DecisionId, EventSeq, MessageId, type Decision, type Message } from '@damiao/contracts'
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DamiaoLiveDesk } from '../src/components/DamiaoLiveDesk.js'
import type { MainTimelineProps } from '../src/components/MainTimeline.js'
import { createComposerSession } from '../src/machines/composerSessions.js'
import { useBrainModelSettings } from '../src/queries/hooks.js'
import { useProviderAuthRuntime } from '../src/queries/providerAuth.js'
import { createApiClient } from '../src/services/api.js'
import { createConversationNotifications } from '../src/services/conversationNotifications.js'
import { deriveDamiaoScene } from '../src/services/damiaoScene.js'
import { fixtureTime, sessionId, authSnapshot, brain, catalog, credential, models, provider, unconfigured } from './onboarding-fixtures.js'
import { mountDom } from './workspace-dom.js'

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
  function input(element: HTMLInputElement | HTMLSelectElement, value: string) {
    if (element instanceof window.HTMLSelectElement) {
      element.value = value
      element.dispatchEvent(new window.Event('change', { bubbles: true }))
    } else {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(element, value)
      element.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
  }
  return { window, client, get, button, until, input,
    render: (element: ReactNode) => act(() => root.render(createElement(QueryClientProvider, { client }, element))),
    text: () => window.document.body.textContent ?? '',
  }
}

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
  const selector = () => [...ui.get('[data-testid=provider-model-picker]').querySelectorAll('select')].at(-1)!
  await ui.until(() => assert.equal(selector().options.length, 2))
  assert.match(ui.text(), /环境变量.*仅保存模型.*保存并测试连通性/)
  assert.deepEqual(writes, [])
  await act(() => ui.input(selector(), 'fixture-two'))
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
    if (url === providerPath) { catalogReads++; return Response.json(catalog([provider('github-copilot')])) }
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
    assert.equal(catalogReads, 2)
    assert.equal(brainReads, 2)
  })
  assert.equal(sessionReads, 2)
  assert.doesNotMatch(ui.text(), /TEST-CODE|取消会话/)
  await act(() => delay(2_100))
  assert.equal(sessionReads, 2)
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
  assert.equal(ui.get('[data-testid=brain-provider-select]').tagName, 'SELECT')
  assert.equal(ui.get('[data-testid=brain-model-select]').tagName, 'SELECT')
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
  await act(() => ui.button('仅保存配置').click())
  await ui.until(() => assert.match(ui.text(), /配置已保存/))
  await act(() => ui.button('完成').click())
  await ui.until(() => assert.match(ui.text(), /删除/))
  await act(() => ui.button('删除').click())
  assert.deepEqual(writes, ['upsert', 'select'])
  await act(() => ui.button('确认删除').click())
  await ui.until(() => assert.deepEqual(writes, ['upsert', 'select', 'delete']))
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
  const onSendMessage = t.mock.fn(async (_payload: unknown) => {})
  const onOpenModelSettings = t.mock.fn()
  function Timeline({ ready }: { ready: boolean }) {
    const runtime = useProviderAuthRuntime(unusedApi, false)
    return createElement(MainTimeline, {
      ...emptyMain, messages: [old], brainFailures: { [old.id]: reason }, providerRuntime: runtime,
      effectiveBrainModel: ready ? { ...unconfigured, modelReady: true, provider: 'openai', modelId: 'org/fixture-one' } : unconfigured,
      composerSession: session, onSendMessage, onOpenModelSettings,
    })
  }
  await ui.render(createElement(Timeline, { ready: false }))
  assert.match(ui.text(), /草稿、图片和引用会留在原处/)
  assert.match(ui.text(), /未连接模型/)
  await act(() => ui.get('[aria-label="发送消息"]').click())
  await act(() => ui.get('textarea').dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  assert.match(ui.text(), /先连接模型再发送。草稿和附件已保留/)
  assert.equal(onSendMessage.mock.callCount(), 0)
  assert.equal(ui.get<HTMLTextAreaElement>('textarea').value, '请查看这张图')
  assert.match(ui.get('[aria-label="待发送图片"]').textContent ?? '', /fixture.png/)
  assert.match(ui.get('[data-testid=composer-quote]').textContent ?? '', /原文摘录/)
  await act(() => ui.button('去配置模型', ui.get('[data-testid=main-composer]')).click())
  assert.equal(ui.window.document.activeElement, ui.get('[data-testid=wakeup-stage-card] [tabindex="-1"]'))
  assert.equal(ui.window.document.querySelector('[data-testid=wakeup-stage-card] [hidden]'), null)

  const recovery = ui.get(`[data-testid=message-brain-failure-${old.id}]`)
  await act(() => ui.get('summary', recovery).click())
  assert.equal(ui.get<HTMLDetailsElement>('details', recovery).open, true)
  assert.equal(ui.get('pre', recovery).textContent, reason)
  await act(async () => { ui.button('复制原因', recovery).click() })
  assert.deepEqual(copy.mock.calls[0]?.arguments, [reason])
  assert.equal(ui.button('重试本条消息', recovery).disabled, true)
  await ui.render(createElement(Timeline, { ready: true }))
  assert.match(ui.text(), /fixture-one/)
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

test('quick chip tests the current model, then switches without reusing the old connectivity result', async (t) => {
  const ui = await mount(t)
  const { BrainModelQuickChip } = await import('../src/components/BrainModelQuickChip.js')
  const called: string[] = []
  let current = { ...unconfigured, provider: 'openai', modelId: 'fixture-one', modelReady: true }
  const discovered = models.map(({ id, name, reasoning }) => ({ id, name, reasoning, provider: 'openai', recommendedFor: '', strengths: [] }))
  const api = createApiClient({ getToken: () => 'fixture', async fetchImpl(url, init) {
    if (url === providerPath) return Response.json(catalog([provider('openai', { authStatus: credential('environment') })]))
    if (url === sessionsPath) return Response.json([])
    if (url === `${brainPath}/test`) {
      called.push('test')
      return Response.json({ provider: 'openai', modelId: current.modelId, checkedAt: fixtureTime, latencyMs: 5,
        ok: true, replyPreview: 'OK', errorCode: null, errorMessage: null })
    }
    if (url === brainPath) {
      if (init?.method === 'PUT') {
        called.push('switch')
        current = { ...current, modelId: JSON.parse(String(init.body)).modelId }
      }
      return Response.json({ ...brain, effectiveBrainModel: current, models: discovered })
    }
    assert.fail(String(url))
  } })
  const settings = t.mock.fn()
  const add = t.mock.fn()
  function Quick() {
    const runtime = useProviderAuthRuntime(api, true)
    const result = useBrainModelSettings(api, true).data
    return createElement(BrainModelQuickChip, { runtime, model: result?.effectiveBrainModel ?? null,
      models: result?.models ?? [], onSettings: settings, onAdd: add })
  }
  await ui.render(createElement(Quick))
  await ui.until(() => assert.equal(ui.get('.damiao-model-chip').textContent, 'fixture-one'))
  await act(() => ui.get('.damiao-model-chip').click())
  await ui.until(() => assert.equal(ui.get<HTMLSelectElement>('select').options.length, 2))
  await act(() => ui.button('测试连通性').click())
  await ui.until(() => assert.match(ui.text(), /连通性测试通过 · 5 ms/))
  const choices = ui.get<HTMLSelectElement>('select')
  await act(() => ui.input(choices, choices.options[1]!.value))
  await ui.until(() => assert.equal(ui.get('.damiao-model-chip').textContent, 'fixture-two'))
  assert.doesNotMatch(ui.text(), /连通性测试通过/)
  assert.deepEqual(called, ['test', 'switch'])
  await act(() => ui.button('模型设置').click())
  assert.equal(settings.mock.callCount(), 1)
  await act(() => ui.get('.damiao-model-chip').click())
  await act(() => ui.button('新增提供方').click())
  assert.equal(add.mock.callCount(), 1)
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
  const markup = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MainTimeline, {
    ...emptyMain, messages: [message], pendingDecisions: [future, spoof, standalone],
  })))
  assert.equal(markup.match(/unknown-decision-card/g)?.length, 1)
  assert.match(markup, /future_kind · 只读/)
  assert.match(markup, /独立旧提案/)
  assert.doesNotMatch(markup, /不可见伪造提案/)
})
