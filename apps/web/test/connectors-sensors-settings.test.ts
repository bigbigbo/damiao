import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { EventSeq, SourceId, type AgentEvent, type ColdIndexSnapshot, type ComposioManagedAccount, type ConfigFieldSchema } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Effect } from 'effect'
import { queryKeys } from '../src/queries/keys.js'
import { applySseEvent } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { createConversationNotifications } from '../src/services/conversationNotifications.js'
import { chooseSelectOption, mountDom } from './workspace-dom.js'
import { capabilities, cliProbes, composio, connector, makeComposioAccount, makeComposioConnection, plugins, pushSensor, sensor, stamp } from './connectors-sensors-fixtures.js'

function backend(preferencesSave?: Promise<void>) {
  const calls: { path: string; method: string; body: any }[] = []
  let connectors = structuredClone([connector])
  let sensors = structuredClone([sensor, pushSensor])
  let caps = structuredClone(capabilities)
  let pluginState = structuredClone(plugins)
  let maxFragments = 1000
  let proactivePreferences = { enabled: true, muted: false, engine: 'auto', dailyUsdCap: 0.25, windowHours: 48, dailyMessages: 3, excludedSources: [], rules: [] }
  let totalFragments = 42
  let statusFailure = false
  let runFailure = false
  let runSkip = false
  let connectorPatchFailure = false
  let delayConnectorsMs = 0
  let composioState = structuredClone(composio)
  let activateOnPoll = false
  let holdPoll = false
  const pollFailures: (number | 'network')[] = []
  const replacedByAuth = new Map<string, string>()
  let cliScanCount = 0
  let nextAuthId = 10
  const pollSignals: AbortSignal[] = []
  const api = createApiClient({ getToken: () => 'f'.repeat(64), fetchImpl: async (input, init) => {
    const path = new URL(String(input), 'http://fixture.test').pathname
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
    if (path === '/v1/v2/composio/status') return json(composioState)
    if (path === '/v1/v2/composio/config') {
      assert.equal(method, 'PATCH')
      composioState = { ...composioState, hasApiKey: Boolean(body.apiKey), apiKey: body.apiKey ? '********' : null }
      return json(composioState)
    }
    if (path === '/v1/v2/composio/authorize') {
      assert.equal(method, 'POST')
      assert.equal(composioState.hasApiKey, true)
      const account = makeComposioAccount(nextAuthId++, body.label || body.toolkit, 'pending', body.toolkit)
      if (body.replaceAuthId) replacedByAuth.set(account.authId, body.replaceAuthId)
      composioState = { ...composioState, accounts: [...composioState.accounts, account] }
      return json({ ...account, redirectUrl: 'https://auth.example.test/authorize' }, 201)
    }
    if (path.startsWith('/v1/v2/composio/authorize/')) {
      assert.equal(method, 'GET')
      if (init?.signal) pollSignals.push(init.signal)
      const failure = pollFailures.shift()
      if (failure === 'network') throw new TypeError('Network unavailable')
      if (failure) return json({ error: '授权检查失败详情' }, failure)
      if (holdPoll) {
        const signal = init?.signal
        assert.ok(signal)
        await new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason)
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      const id = decodeURIComponent(path.split('/')[5]!)
      const account = composioState.accounts.find((item) => item.authId === id)!
      assert.ok(account, path)
      if (activateOnPoll && account.status === 'pending') {
        const active = makeComposioAccount(Number(account.authId.slice(-12)), account.label, 'active', account.toolkit)
        composioState = { ...composioState, accounts: composioState.accounts
          .filter((item) => item.authId !== replacedByAuth.get(id))
          .map((item) => item.authId === id ? active : item) }
        const connected = makeComposioConnection(active)
        if (connected.connector) connectors.push(connected.connector)
        if (connected.sensor) sensors.push(connected.sensor)
        return json(connected)
      }
      return json(account.status === 'active' ? makeComposioConnection(account) : { account, connector: null, sensor: null })
    }
    if (path.startsWith('/v1/v2/composio/accounts/')) {
      assert.equal(method, 'DELETE')
      const id = decodeURIComponent(path.split('/')[5]!)
      const account = composioState.accounts.find((item) => item.connectorId === id)!
      assert.ok(account, path)
      composioState = { ...composioState, accounts: composioState.accounts.filter((item) => item.connectorId !== id) }
      connectors = connectors.filter((item) => item.descriptor.id !== id)
      sensors = sensors.filter((item) => item.descriptor.id !== account.sensorId)
      return json({ ok: true, connectorId: id, sensorId: account.sensorId })
    }
    if (path === '/v1/v2/cli-probes') {
      cliScanCount++
      return json(cliScanCount === 1 ? cliProbes : {
        ...cliProbes, items: [{ ...cliProbes.items[0], version: '2.91.0' }, ...cliProbes.items.slice(1)],
      })
    }
    if (path === '/v1/v2/connectors') {
      if (delayConnectorsMs > 0) await delay(delayConnectorsMs)
      return json({ items: connectors })
    }
    if (path === '/v1/sensors') return json({ items: sensors, maxFragments })
    if (path === '/v1/v2/cold-index') {
      if (method === 'PATCH' && typeof body?.maxFragments === 'number') maxFragments = body.maxFragments
      if (statusFailure) return json({ error: '冷索引用量不可用' }, 500)
      const status: ColdIndexSnapshot = {
        maxFragments,
        totalFragments,
        countsBySource: { slack: 10, jira: 12, 'user:wiki': 20 },
        latestBySource: { slack: stamp, jira: stamp, 'user:wiki': stamp },
      }
      return json(status)
    }
    if (path.startsWith('/v1/v2/connectors/')) {
      const id = decodeURIComponent(path.split('/')[4]!)
      const item = connectors.find((entry) => entry.descriptor.id === id)!
      assert.ok(item, path)
      if (path.endsWith('/probe')) {
        assert.equal(method, 'POST')
        if (!item.config.enabled) return json({ error: '请先启用连接' }, 400)
        item.health = { status: 'ready', detail: '检测通过', checkedAt: stamp }
      }
      else {
        assert.equal(method, 'PATCH')
        if (connectorPatchFailure) return json({ error: '连接保存被拒绝' }, 500)
        item.config = { ...item.config, ...body, config: { ...item.config.config, ...body.config } }
        item.health = item.config.enabled
          ? { status: 'unconfigured', detail: 'Not probed yet.', checkedAt: null }
          : { status: 'disabled', detail: 'Connector is disabled.', checkedAt: null }
      }
      return json(item)
    }
    if (path.startsWith('/v1/sensors/')) {
      const id = decodeURIComponent(path.split('/')[3]!)
      let item = sensors.find((entry) => entry.descriptor.id === id)
      if (!item && id === 'jira-assigned' && method === 'PATCH') {
        item = {
          ...structuredClone(sensor),
          descriptor: { ...sensor.descriptor, id: SourceId.make(id), name: 'Jira 工单池感知', connectorId: SourceId.make('jira'), configSchema: [] },
          config: { ...sensor.config, id: SourceId.make(id), connectorId: SourceId.make('jira'), enabled: false, config: {} },
        }
        sensors.push(item)
      }
      assert.ok(item, path)
      if (path.endsWith('/run')) {
        assert.equal(method, 'POST')
        assert.notEqual(item.descriptor.mode, 'push', 'push must never call run')
        return json({ sensorId: item.descriptor.id, ok: !runFailure && !runSkip, skipped: runSkip, ...(runSkip ? { reason: 'connector_disabled' } : {}), baselineEstablished: true, isBaselineRun: false,
          fragmentCount: 3, changeCount: 2, insertedCount: 2, deduplicatedCount: 1, error: runFailure ? '试跑连接失败' : null, syncedAt: stamp, status: item })
      }
      assert.equal(method, 'PATCH')
      item.config = { ...item.config, ...body, config: { ...item.config.config, ...body.config } }
      item.health = item.config.enabled ? (item.descriptor.mode === 'push' ? 'listening' : 'idle') : 'disabled'
      return json(item)
    }
    if (path === '/v1/proactive/state') return json({ todos: [], focus: null, facts: [], preferences: proactivePreferences })
    if (path === '/v1/proactive/preferences') {
      assert.equal(method, 'PUT')
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${'f'.repeat(64)}`)
      if (preferencesSave) await preferencesSave
      proactivePreferences = { ...proactivePreferences, ...body }
      return json(proactivePreferences)
    }
    if (path === '/v1/v2/plugins') return json(pluginState)
    if (path === '/v1/v2/plugins/reload') {
      assert.equal(method, 'POST')
      const custom = structuredClone(connector)
      custom.descriptor = { ...custom.descriptor, id: SourceId.make('user:demo'), name: '自定义连接', builtIn: false }
      custom.config = { ...custom.config, id: custom.descriptor.id, enabled: true }
      connectors = [...connectors.filter((item) => item.descriptor.id !== custom.descriptor.id), custom]
      pluginState = { ...plugins, loadedConnectorIds: [custom.descriptor.id], loadedSensorIds: [pushSensor.descriptor.id], lastReloadedAt: stamp,
        diagnostics: [{ kind: 'sensor', fileName: 'broken.mjs', filePath: '/tmp/fixture/sensors/broken.mjs', pluginId: null, error: '加载失败：******** <script>bad()</script>', detectedAt: stamp }] }
      return json({ ...pluginState, connectorsLoaded: 1, sensorsLoaded: 1, reloadedAt: stamp })
    }
    if (path === '/v1/capabilities') {
      if (method === 'POST') {
        if (body.action === 'remove') caps.configuredMcp = caps.configuredMcp.filter((entry) => entry.name !== body.name)
        if (body.action === 'edit') caps.configuredMcp = caps.configuredMcp.map((entry) => entry.name === body.name ? { ...entry, ...body } : entry)
        if (body.action === 'skill') caps.skills = caps.skills.map((entry) => ({ ...entry, enabled: body.enabled }))
        if (body.action === 'add') caps.configuredMcp = [...caps.configuredMcp, { ...caps.configuredMcp[0]!, name: body.name, command: body.definition.command ?? null, url: body.definition.url ?? null, transport: body.definition.type === 'stdio' ? 'stdio' : 'streamable-http', args: body.definition.args ?? [] }]
      }
      return json(caps)
    }
    throw new Error(`Unexpected request: ${method} ${path}`)
  } })
  return {
    api,
    calls,
    failRun: () => { runFailure = true },
    skipRun: () => { runFailure = false; runSkip = true },
    failConnectorPatch: (fail: boolean) => { connectorPatchFailure = fail },
    setDelayConnectors: (ms: number) => { delayConnectorsMs = ms },
    setConnectors: (items: typeof connectors) => { connectors = items },
    getMaxFragments: () => maxFragments,
    setTotalFragments: (value: number) => { totalFragments = value },
    failStatus: (fail: boolean) => { statusFailure = fail },
    setComposio: (accounts: ComposioManagedAccount[] = []) => {
      composioState = { ...composio, hasApiKey: true, apiKey: '********', accounts }
      for (const account of accounts.filter(({ status }) => status === 'active')) {
        const connected = makeComposioConnection(account)
        if (connected.connector) connectors.push(connected.connector)
        if (connected.sensor) sensors.push(connected.sensor)
      }
    },
    activateOnPoll: () => { activateOnPoll = true },
    holdPoll: (hold: boolean) => { holdPoll = hold },
    failPoll: (...failures: (number | 'network')[]) => pollFailures.push(...failures),
    pollSignals,
    sensors,
  }
}

async function harness(context: test.TestContext) {
  const dom = mountDom()
  const previousFormData = globalThis.FormData
  globalThis.FormData = dom.window.FormData
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } })
  context.after(async () => { await act(() => root.unmount()); client.clear(); globalThis.FormData = previousFormData; dom.restore() })
  const find = <T extends HTMLElement = HTMLElement>(selector: string, within: ParentNode = dom.window.document): T => {
    const result = within.querySelector<T>(selector)
    assert.ok(result, selector)
    return result
  }
  const settle = () => act(async () => { await delay(35) })
  const click = async (element: HTMLElement) => { await act(async () => { element.click(); await delay(35) }) }
  const button = (text: string, within: ParentNode = dom.window.document) => {
    const found = [...within.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === text)
    assert.ok(found, `button: ${text}`)
    return found
  }
  const type = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, value)
      element.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
  }
  const render = async (component: any, props: any) => { await act(() => root.render(createElement(QueryClientProvider, { client }, createElement(component, props)))); await settle() }
  const text = () => dom.window.document.body.textContent ?? ''
  return { ...dom, act, createElement, root, client, find, settle, click, button, type, render, text }
}

test('SchemaConfigForm handles all six types and omits unchanged secrets, replaces and explicitly clears them', async (context) => {
  const h = await harness(context)
  const { SchemaConfigForm } = await import('../src/components/SchemaConfigForm.js')
  const fields: ConfigFieldSchema[] = [
    { key: 'title', label: '标题', type: 'string', required: true }, { key: 'secret', label: '密钥', type: 'secret', required: true },
    { key: 'number', label: '数量', type: 'number' }, { key: 'enabled', label: '布尔值', type: 'boolean', defaultValue: true },
    { key: 'choice', label: '选择', type: 'select', options: [{ label: '选项 A', value: 'a' }, { label: '选项 B', value: 'b' }] },
    { key: 'list', label: '列表', type: 'string_list' },
  ]
  const writes: unknown[] = []
  const props = { fields, config: { title: 'old', secret: '********', number: 3, choice: 'a', list: ['one', 'two'] }, hasSecrets: { secret: true }, onSave: async (patch: unknown) => { writes.push(patch) } }
  await h.render(SchemaConfigForm, props)
  assert.equal(h.find<HTMLInputElement>('[name=secret]').value, '')
  assert.equal(h.find<HTMLInputElement>('[name=secret]').type, 'password')
  assert.equal(h.find<HTMLInputElement>('[name=enabled]').checked, true)
  assert.equal(h.find<HTMLTextAreaElement>('[name=list]').value, 'one\ntwo')
  assert.ok(!h.window.document.querySelector('[aria-label="显示密钥"]'))
  await h.type(h.find('[name=title]'), 'new')
  await h.type(h.find('[name=number]'), '2.5')
  await chooseSelectOption(h.find(`button[id="${h.find<HTMLLabelElement>('label[for$="-choice"]').htmlFor}"]`), '选项 B')
  assert.equal(new h.window.FormData(h.find('form')).get('choice'), 'b')
  await h.type(h.find('[name=list]'), '/example/Notes, 2026\n关键词，测试\n/example/Notes, 2026')
  await h.click(h.find('[name=enabled]'))
  await h.click(h.button('保存配置'))
  assert.deepEqual(writes[0], { title: 'new', number: 2.5, enabled: false, choice: 'b', list: ['/example/Notes, 2026', '关键词，测试'] })
  await h.type(h.find('[name=secret]'), 'new-secret')
  await h.click(h.find('[aria-label="显示密钥"]'))
  assert.equal(h.find<HTMLInputElement>('[name=secret]').type, 'text')
  await h.click(h.button('保存配置'))
  assert.equal((writes[1] as any).secret, 'new-secret')
  assert.equal(h.find<HTMLInputElement>('[name=secret]').type, 'password')
  assert.equal(h.find<HTMLInputElement>('[name=secret]').value, '')
  await h.click(h.button('清除密钥'))
  assert.match(h.text(), /该字段为必填/)
  await h.click(h.button('保存配置'))
  assert.equal((writes[2] as any).secret, null)
  await h.type(h.find('[name=secret]'), '********')
  await h.click(h.button('保存配置'))
  assert.equal(writes.length, 3)
  assert.match(h.find('[role=alert]').textContent!, /脱敏占位符/)
})

test('SchemaConfigForm preserves commas in untouched string_list when editing another field', async (context) => {
  const h = await harness(context)
  const { SchemaConfigForm } = await import('../src/components/SchemaConfigForm.js')
  const fields: ConfigFieldSchema[] = [
    { key: 'directories', label: '目录', type: 'string_list' },
    { key: 'debounceMs', label: '防抖时间', type: 'number' },
  ]
  const writes: unknown[] = []
  await h.render(SchemaConfigForm, {
    fields,
    config: { directories: ['/example/Notes, 2026', '项目，文档'], debounceMs: 500 },
    onSave: async (patch: unknown) => { writes.push(patch) },
  })
  await h.type(h.find('[name=debounceMs]'), '800')
  await h.click(h.button('保存配置'))
  assert.deepEqual(writes[0], { directories: ['/example/Notes, 2026', '项目，文档'], debounceMs: 800 })
})

test('SchemaConfigForm validates required fields and preserves unsaved drafts on refresh and rejected saves', async (context) => {
  const h = await harness(context)
  const { SchemaConfigForm } = await import('../src/components/SchemaConfigForm.js')
  let saves = 0
  const props = { fields: [{ key: 'title', label: '标题', type: 'string', required: true }, { key: 'number', label: '数量', type: 'number', required: true }], config: { title: '', number: null }, onSave: async () => { saves++; throw new Error('保存失败') } }
  await h.render(SchemaConfigForm, props)
  await h.click(h.button('保存配置'))
  assert.equal(saves, 0)
  assert.match(h.text(), /请填写标题/)
  await h.type(h.find('[name=title]'), 'draft')
  await h.click(h.button('保存配置'))
  assert.equal(saves, 0)
  assert.match(h.text(), /请填写数量/)
  await h.type(h.find('[name=number]'), '4')
  await h.render(SchemaConfigForm, { ...props, config: { title: 'remote', number: 9 } })
  assert.equal(h.find<HTMLInputElement>('[name=title]').value, 'draft')
  await h.click(h.button('保存配置'))
  assert.equal(saves, 1)
  assert.equal(h.find<HTMLInputElement>('[name=title]').value, 'draft')
  assert.match(h.text(), /保存失败/)
})

test('V2 API uses exact routes, encoded IDs, payloads and response decoders', async () => {
  const b = backend()
  await Effect.runPromise(b.api.getV2Connectors())
  await Effect.runPromise(b.api.updateV2Connector(connector.descriptor.id, { enabled: true, config: { token: null } }))
  await Effect.runPromise(b.api.probeV2Connector(connector.descriptor.id))
  await Effect.runPromise(b.api.getV2Sensors())
  await Effect.runPromise(b.api.updateV2Sensor(sensor.descriptor.id, { intervalSec: 30 }))
  await Effect.runPromise(b.api.runV2Sensor(sensor.descriptor.id))
  await Effect.runPromise(b.api.getV2Plugins())
  await Effect.runPromise(b.api.reloadV2Plugins())
  await Effect.runPromise(b.api.probeV2Connector(SourceId.make('user:demo')))
  assert.deepEqual(b.calls.map(({ path, method }) => [path, method]), [
    ['/v1/v2/connectors', 'GET'], ['/v1/v2/connectors/github', 'PATCH'], ['/v1/v2/connectors/github/probe', 'POST'], ['/v1/sensors', 'GET'],
    ['/v1/sensors/github-prs', 'PATCH'], ['/v1/sensors/github-prs/run', 'POST'], ['/v1/v2/plugins', 'GET'], ['/v1/v2/plugins/reload', 'POST'], ['/v1/v2/connectors/user%3Ademo/probe', 'POST'],
  ])
  assert.deepEqual(b.calls[1]!.body, { enabled: true, config: { token: null } })
  assert.deepEqual(b.calls[5]!.body, {})
  const bad = createApiClient({ getToken: () => 'x', fetchImpl: async () => new Response(JSON.stringify({ items: [{}] })) })
  await assert.rejects(Effect.runPromise(bad.getV2Sensors()))
})

test('connector cards keep details in a modal and preserve safe save, toggle, probe, focus and plugin reload', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  const jiraId = SourceId.make('jira')
  b.setConnectors([structuredClone(connector), {
    ...structuredClone(connector),
    descriptor: { ...connector.descriptor, id: jiraId, name: 'Jira' },
    config: { ...connector.config, id: jiraId, updatedAt: null },
  }])
  let jumped: string | undefined
  h.client.setQueryData(queryKeys.v2Sensors, { items: [sensor], maxFragments: 1000 })
  await h.render(ConnectorsSettingsPanel, { api: b.api, hasToken: true, focusConnectorId: jiraId, onOpenSensors: (id: string) => { jumped = id } })
  const card = h.find('[data-testid="connector-github-card"]')
  const jiraCard = h.find('[data-testid="connector-jira-card"]')
  assert.ok(h.find('#add-connections-heading')?.parentElement?.contains(jiraCard))
  assert.match(jiraCard.className, /ring-2/)
  assert.match(card.textContent!, /2 个工具/)
  assert.equal(card.querySelector('form'), null)
  assert.equal(card.getAttribute('aria-label'), 'GitHub')
  await h.click(h.button('配置', card))
  const modal = h.find('[role=dialog]')
  assert.match(modal.textContent!, /list_prs/)
  await h.click(h.button('保存配置', modal))
  assert.deepEqual(b.calls.find((call) => call.method === 'PATCH')!.body, { config: { endpoint: 'https://example.test' } })
  await h.click(h.find('[role=switch][aria-label="启用连接 GitHub"]', modal))
  assert.ok(b.calls.some((call) => call.body?.enabled === true))
  assert.equal(h.client.getQueryState(queryKeys.v2Sensors)?.isInvalidated, true)
  assert.match(modal.textContent!, /尚未检测/)
  assert.doesNotMatch(modal.textContent!, /Not probed yet|未配置/)
  await h.click(h.button('检测', modal))
  assert.match(modal.textContent!, /检测通过/)
  b.failConnectorPatch(true)
  await h.click(h.button('保存配置', modal))
  assert.equal(modal.querySelectorAll('[role=alert]').length, 1)
  b.failConnectorPatch(false)
  await h.click(h.button('关联感知', modal))
  assert.equal(jumped, 'github')
  await h.click(h.button('检测', card))
  assert.match(card.querySelector('[role=status]')?.textContent ?? '', /检测通过/)
  await h.click(jiraCard)
  const jiraDialog = h.find('[role=dialog]')
  assert.match(jiraDialog.querySelector('h2')?.textContent ?? '', /Jira/)
  await h.click(h.find('[role=switch]', jiraDialog))
  assert.match(h.find('[data-testid="connector-jira-card"]').textContent!, /尚未检测/)
  await h.click(h.find('[aria-label=关闭]', jiraDialog))
  await h.click(h.find<HTMLButtonElement>('button:has([data-connector-icon=plugin])'))
  await h.click(h.button('重载用户插件'))
  assert.match(h.text(), /自定义连接|user:demo/)
  assert.match(h.text(), /重载完成：连接 1 个，感知 1 个/)
  assert.match(h.text(), /broken.mjs/)
  assert.match(h.text(), /\*{8}/)
  assert.equal(h.window.document.querySelector('script'), null, 'diagnostics must render as text')
  assert.deepEqual(h.client.getQueryData<any>(queryKeys.v2Plugins).loadedConnectorIds, ['user:demo'])
  assert.match(h.find('button:has([data-connector-icon=plugin])').textContent!, /已加载 2 个.*1 项诊断/)
})

test('MCP supports add stdio and remote HTTP/SSE, edit, clear, import, exposure, delete; skills are separate', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { McpSettingsPanel } = await import('../src/components/McpSettingsPanel.js')
  const { SkillsSettingsPanel } = await import('../src/components/SkillsSettingsPanel.js')
  h.client.setQueryData(queryKeys.v2Connectors, { items: [connector] })
  h.client.setQueryData(queryKeys.v2Sensors, { items: [sensor], maxFragments: 1000 })
  await h.render(McpSettingsPanel, { api: b.api })
  assert.doesNotMatch(h.text(), /Fixture Skill/)
  await h.click(h.button('新增 MCP'))
  await h.type(h.find('[name=name]'), 'stdio-new')
  await h.type(h.find('[name=command]'), 'node')
  await h.type(h.find('[name=args]'), 'server.mjs\n--verbose')
  await h.type(h.find('[name=secretKey-0]'), 'API_KEY')
  const secretValueInput = h.find<HTMLInputElement>('[name=secretValue-0]')
  assert.equal(secretValueInput.type, 'password')
  await h.type(secretValueInput, 'new-token')
  await h.click(h.button('显示新键值'))
  assert.equal(h.find<HTMLInputElement>('[name=secretValue-0]').type, 'text')
  await h.click(h.button('隐藏新键值'))
  assert.equal(h.find<HTMLInputElement>('[name=secretValue-0]').type, 'password')
  await h.click(h.button('保存服务'))
  assert.deepEqual(b.calls.find((call) => call.body?.action === 'add')!.body, { action: 'add', name: 'stdio-new', definition: { type: 'stdio', command: 'node', args: ['server.mjs', '--verbose'], env: { API_KEY: 'new-token' } } })
  assert.equal(h.client.getQueryState(queryKeys.v2Connectors)?.isInvalidated, true)
  assert.equal(h.client.getQueryState(queryKeys.v2Sensors)?.isInvalidated, true)
  await h.click(h.button('新增 MCP'))
  await h.type(h.find('[name=name]'), 'remote-new')
  await chooseSelectOption(h.find('form [role=combobox]'), 'Remote HTTP / SSE（自动协商）')
  await h.type(h.find('[name=url]'), 'https://remote.test/sse')
  await h.click(h.button('保存服务'))
  assert.deepEqual(b.calls.filter((call) => call.body?.action === 'add').at(-1)!.body.definition, { type: 'http', url: 'https://remote.test/sse' })
  await h.click(h.button('编辑'))
  await h.click(h.button('保存服务'))
  assert.deepEqual(b.calls.filter((call) => call.body?.action === 'edit').at(-1)!.body, { action: 'edit', name: 'fixture-mcp' })
  await h.click(h.button('编辑'))
  await h.type(h.find('[name=url]'), 'https://new.test/mcp')
  await h.click(h.find('[name=clearSecrets]'))
  await h.click(h.button('保存服务'))
  assert.deepEqual(b.calls.filter((call) => call.body?.action === 'edit').at(-1)!.body, { action: 'edit', name: 'fixture-mcp', url: 'https://new.test/mcp', headers: {} })
  await h.click(h.find('[aria-label="启用 fixture-mcp"]'))
  await chooseSelectOption(h.find('[aria-label="fixture-mcp 的工具可见性"]'), 'hidden')
  await h.settle()
  assert.equal(b.calls.filter((call) => call.body?.action === 'edit').at(-1)!.body.exposure, 'hidden')
  await h.click(h.button('导入到 Damiao'))
  assert.ok(b.calls.some((call) => call.body?.action === 'import' && call.body.source === '/pi/mcp.json'))
  await h.click(h.find('[aria-label="删除 fixture-mcp"]'))
  await h.click(h.button('确认删除'))
  assert.ok(b.calls.some((call) => call.body?.action === 'remove'))
  await h.click(h.button('编辑'))
  await h.type(h.find('[name=command]'), 'node-new')
  await h.click(h.find('[name=clearArgs]'))
  await h.click(h.find('[name=clearSecrets]'))
  await h.click(h.button('保存服务'))
  assert.deepEqual(b.calls.filter((call) => call.body?.action === 'edit').at(-1)!.body, { action: 'edit', name: 'stdio-new', command: 'node-new', args: [], env: {} })
  await h.render(SkillsSettingsPanel, { api: b.api })
  assert.match(h.text(), /Fixture Skill/)
  assert.doesNotMatch(h.text(), /新增 MCP|Composio/)
  await h.click(h.find('[aria-label="启用 Skill fixture-skill"]'))
  assert.ok(b.calls.some((call) => call.body?.action === 'skill' && call.body.enabled === false))
})

test('sensors separate bound and standalone, warn and jump, save interval, run with counts and show push lifecycle', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { SensorsSettingsPanel } = await import('../src/components/SensorsSettingsPanel.js')
  let jumps = 0
  await h.render(SensorsSettingsPanel, { api: b.api, hasToken: true, onOpenConnectors: () => { jumps++ } })
  const bound = h.find('[aria-label="连接支持的感知"]')
  const standalone = h.find('[aria-label="独立感知"]')
  assert.match(bound.textContent!, /PR 感知/)
  assert.doesNotMatch(bound.textContent!, /目录监听/)
  assert.match(standalone.textContent!, /目录监听/)
  assert.match(bound.textContent!, /绑定连接已停用/)
  await h.click(h.button('前往连接'))
  assert.equal(jumps, 1)
  assert.match(bound.textContent!, /累计事件：4/)
  const prCard = h.find('[data-testid="sensor-github-prs-card"]')
  assert.equal(h.find('[aria-label="启用感知 PR 感知"]').getAttribute('role'), 'switch')
  assert.equal(prCard.querySelector('[data-tone]')?.getAttribute('data-tone'), 'neutral', 'idle sensor shows a neutral status dot')
  assert.equal(h.find('[data-testid="sensor-fs-watch-card"] [data-tone]').getAttribute('data-tone'), 'success')
  const configToggle = h.button('配置', prCard)
  const configPanel = h.window.document.getElementById(configToggle.getAttribute('aria-controls')!)!
  assert.equal(configToggle.getAttribute('aria-expanded'), 'false')
  assert.equal(configPanel.hidden, true, 'schema config stays collapsed until it is asked for')
  await h.click(configToggle)
  assert.equal(configToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(configPanel.hidden, false)
  await h.type(h.find('[aria-label="PR 感知 轮询间隔"]'), '120')
  await h.type(h.find('[name=repositories]'), 'org/one\norg/two')
  await h.click(h.button('保存配置', bound))
  assert.deepEqual(b.calls.find((call) => call.method === 'PATCH')!.body, { config: { repositories: ['org/one', 'org/two'] }, intervalSec: 120 })
  await h.click(h.button('立即试跑', bound))
  assert.deepEqual(b.calls.find((call) => call.path.endsWith('/run'))!.body, { force: true, ignoreBackoff: true })
  assert.match(bound.textContent!, /试跑完成/)
  assert.match(bound.textContent!, /片段 3 · 变化 2 · 入库 2 · 去重 1/)
  b.failRun()
  await h.click(h.button('立即试跑', bound))
  assert.match(bound.textContent!, /试跑连接失败/)
  b.skipRun()
  await h.click(h.button('立即试跑', bound))
  assert.match(bound.textContent!, /已跳过：绑定连接不可用/)
  assert.match(standalone.textContent!, /Push 正在监听/)
  assert.doesNotMatch(standalone.textContent!, /立即试跑|轮询间隔/)
  await h.click(h.find('[aria-label="启用感知 目录监听"]'))
  assert.match(standalone.textContent!, /Push 监听已关闭/)
  await h.click(h.find('[aria-label="启用感知 目录监听"]'))
  assert.match(standalone.textContent!, /Push 正在监听/)
  assert.ok(!b.calls.some((call) => call.path === '/v1/sensors/fs-watch/run'))
})

test('patrol status reuses sensor statuses and shows only agent-patrol runs and errors', async (context) => {
  const h = await harness(context)
  const b = backend()
  b.sensors[0]!.descriptor = { ...sensor.descriptor, mode: 'agent-patrol' }
  b.sensors[0]!.health = 'backoff'
  b.sensors[0]!.lastSyncAt = '2026-12-17T06:00:00.000Z'
  b.sensors[0]!.lastSuccessAt = stamp
  b.sensors[0]!.lastError = '巡检连接超时'
  const { SensorsSettingsPanel } = await import('../src/components/SensorsSettingsPanel.js')
  await h.render(SensorsSettingsPanel, { api: b.api, hasToken: true })
  const status = h.find<HTMLDetailsElement>('[data-testid=patrol-status]')
  assert.equal(status.open, false)
  await h.click(h.find('summary', status))
  assert.equal(status.open, true)
  assert.match(status.textContent!, /PR 感知.*等待重试.*上次运行.*上次成功.*巡检连接超时/)
  assert.doesNotMatch(status.textContent!, /目录监听/)
  assert.deepEqual([...status.querySelectorAll('time')].map((time) => time.dateTime), [b.sensors[0]!.lastSyncAt, stamp])
  assert.equal(b.calls.filter(({ path }) => path === '/v1/sensors').length, 1)
  assert.ok(b.calls.every(({ path }) => !path.startsWith('/v1/attention/')))
})

test('uninstalled presets need an explicit install, then use the existing enable switch', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { SensorsSettingsPanel } = await import('../src/components/SensorsSettingsPanel.js')
  await h.render(SensorsSettingsPanel, { api: b.api, hasToken: true })
  const presets = h.find('[aria-label="可安装的感知预设"]')
  assert.doesNotMatch(presets.textContent!, /GitHub|本地目录监听/)
  assert.ok(b.calls.every(({ method }) => method === 'GET'))
  await h.click(h.find('[aria-label="安装预设 Jira 工单池感知"]', presets))
  const toggle = h.find<HTMLInputElement>('[aria-label="启用感知 Jira 工单池感知"]')
  assert.equal(toggle.checked, false)
  assert.doesNotMatch(presets.textContent!, /Jira 工单池感知/)
  await h.click(toggle)
  assert.equal(toggle.checked, true)
  assert.deepEqual(b.calls.filter(({ method }) => method === 'PATCH'), [
    { path: '/v1/sensors/jira-assigned', method: 'PATCH', body: {} },
    { path: '/v1/sensors/jira-assigned', method: 'PATCH', body: { enabled: true } },
  ])
})

test('sensor warning distinguishes unprobed vs probed unhealthy connectors, avoids loading flash, validates patrol interval, and supports cold-index capacity', async (context) => {
  const h = await harness(context)
  const b = backend()
  // 1. Enabled connector with empty health cache (checkedAt: null, Not probed yet.) must NOT trigger red alert
  b.setConnectors([{
    ...connector,
    config: { ...connector.config, enabled: true },
    health: { status: 'unconfigured', detail: 'Not probed yet.', checkedAt: null },
  }])
  b.sensors[0]!.descriptor = { ...sensor.descriptor, mode: 'agent-patrol' }
  b.sensors[0]!.config = { ...sensor.config, intervalSec: null }
  const { SensorsSettingsPanel } = await import('../src/components/SensorsSettingsPanel.js')
  await h.render(SensorsSettingsPanel, { api: b.api, hasToken: true, onOpenConnectors() {} })
  assert.equal(h.window.document.querySelectorAll('[role=alert]').length, 0, 'unprobed enabled connector must not show red alert')
  assert.match(h.text(), /绑定连接尚未检测/)
  assert.doesNotMatch(h.text(), /Not probed yet/)
  // Localized mode badges (巡检 / 事件流) instead of raw English mode strings
  assert.match(h.text(), /巡检/)
  assert.match(h.text(), /事件流/)
  assert.doesNotMatch(h.text(), /agent-patrol/)
  // Saving form without touching intervalSec must NOT lock in defaultIntervalSec
  const patrolCard = h.find('[data-testid="sensor-github-prs-card"]')
  await h.click(h.button('配置', patrolCard))
  await h.click(h.button('保存配置', patrolCard))
  assert.equal('intervalSec' in b.calls.find((call) => call.method === 'PATCH')!.body, false)
  // Agent-patrol rejects < 60s interval
  const input = h.find<HTMLInputElement>('[aria-label="PR 感知 轮询间隔"]')
  await h.type(input, '30')
  await h.act(async () => { input.form!.dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true })); await delay(35) })
  assert.match(h.text(), /60 至 86400 秒的整数/)
  // Cold-index capacity card displays dynamic source counts, validates bounds, and updates capacity.
  const capCard = h.find('[data-testid="cold-index-capacity-card"]')
  assert.match(capCard.textContent!, /42 \/ 1000/)
  assert.match(capCard.textContent!, /已占用 4%/)
  assert.match(capCard.textContent!, /user:wiki 片段/)
  const capInput = h.find<HTMLInputElement>('[aria-label="冷索引容量上限"]', capCard)
  await h.type(capInput, '10')
  await h.act(async () => { capInput.form!.dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true })); await delay(35) })
  assert.match(capCard.textContent!, /50 至 100000 的整数/)
  await h.type(capInput, '2500')
  await h.click(h.button('保存上限', capCard))
  assert.equal(b.getMaxFragments(), 2500)
  assert.match(capCard.textContent!, /42 \/ 2500/)
  // 2. Genuinely probed unconfigured connector (checkedAt !== null) MUST show red alert
  await h.act(async () => {
    h.client.setQueryData(queryKeys.v2Connectors, {
      items: [{ ...connector, config: { ...connector.config, enabled: true }, health: { status: 'unconfigured', detail: '缺少凭证', checkedAt: stamp } }],
    })
    await delay(35)
  })
  assert.match(h.find('[role=alert]').textContent!, /绑定连接尚未就绪：缺少凭证/)
  await h.click(h.button('立即试跑'))
  assert.ok(b.calls.some((call) => call.path.endsWith('/run')))
  // 3. Missing connector shows red alert
  await h.act(async () => { h.client.setQueryData(queryKeys.v2Connectors, { items: [] }); await delay(35) })
  assert.match(h.find('[role=alert]').textContent!, /绑定连接不存在/)
})

test('sensor timestamps stay relative, highlighted cards open their config, schema-less push sensors hide it, and capacity reports strain or failure', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { SensorsSettingsPanel, describePast, describeRetry } = await import('../src/components/SensorsSettingsPanel.js')
  assert.equal(describePast(null), '尚未同步')
  assert.equal(describePast('not-a-date'), '尚未同步')
  assert.equal(describePast(new Date(Date.now() + 20_000).toISOString()), '刚刚', 'a clock skewed stamp never counts up into the future')
  assert.equal(describePast(new Date(Date.now() - 7_200_000).toISOString()), '2 小时前')
  assert.equal(describeRetry(null), '时间异常')
  assert.equal(describeRetry(new Date(Date.now() - 5_000).toISOString()), '即将重试', 'an overdue retry stops counting down')
  assert.equal(describeRetry(new Date(Date.now() + 30_000).toISOString()), '不到 1 分钟后')
  assert.equal(describeRetry(new Date(Date.now() + 1_800_000).toISOString()), '30 分钟后')

  const retryAt = new Date(Date.now() - 1_000).toISOString()
  b.sensors[0]!.consecutiveFailures = 2
  b.sensors[0]!.nextRetryAt = retryAt
  b.sensors[1]!.descriptor = { ...pushSensor.descriptor, configSchema: [] }
  b.failStatus(true)
  await h.render(SensorsSettingsPanel, { api: b.api, hasToken: true, focusConnectorId: connector.descriptor.id, onOpenConnectors() {} })

  const prCard = h.find('[data-testid="sensor-github-prs-card"]')
  assert.match(prCard.textContent!, /连续失败 2/)
  assert.match(prCard.textContent!, /下次重试 即将重试/)
  assert.equal(h.find<HTMLElement>(`time[datetime="${retryAt}"]`, prCard).title, new Date(retryAt).toLocaleString(), 'relative labels keep the exact time in a tooltip')
  const configToggle = h.button('配置', prCard)
  assert.equal(configToggle.getAttribute('aria-expanded'), 'true', 'a jumped-to sensor opens its config right away')
  assert.equal(configToggle.title, '')
  await h.type(h.find('[aria-label="PR 感知 轮询间隔"]', prCard), '300')
  assert.equal(h.button('配置', prCard).title, '配置 · 有未保存修改')

  const pushCard = h.find('[data-testid="sensor-fs-watch-card"]')
  assert.equal(
    [...pushCard.querySelectorAll('button')].some((item) => item.textContent?.trim() === '配置'),
    false,
    'a push sensor without config fields never offers an empty form',
  )

  const capCard = h.find('[data-testid="cold-index-capacity-card"]')
  assert.match(capCard.textContent!, /用量读取失败/)
  assert.doesNotMatch(capCard.textContent!, /已占用/)
  assert.equal(h.find('[role=progressbar]', capCard).hasAttribute('aria-valuenow'), false)
  b.failStatus(false)
  b.setTotalFragments(950)
  await h.act(async () => { await h.client.invalidateQueries({ queryKey: queryKeys.coldIndex }); await delay(35) })
  assert.match(capCard.textContent!, /已占用 95%/)
  const bar = h.find('[role=progressbar]', capCard)
  assert.equal(bar.getAttribute('aria-valuenow'), '95')
  assert.match(bar.firstElementChild!.className, /damiao-warning-text/, 'a nearly full cold index turns amber')
})

test('MCP connector card renders read-only MCP branch without SchemaConfigForm and hides zero-sensor button', async (context) => {
  const h = await harness(context)
  const b = backend()
  b.setConnectors([{
    ...connector,
    descriptor: { ...connector.descriptor, id: SourceId.make('mcp:demo'), kind: 'mcp', name: 'Demo MCP', builtIn: false, configSchema: [] },
    config: { ...connector.config, id: SourceId.make('mcp:demo'), kind: 'mcp', enabled: true, config: {}, hasSecrets: {} },
    health: { status: 'unconfigured', detail: 'Not probed yet.', checkedAt: null },
    boundSensorIds: [],
  }])
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  await h.render(ConnectorsSettingsPanel, { api: b.api, hasToken: true, onOpenSensors() {} })
  const mcpCard = h.find('[data-testid="connector-mcp:demo-card"]')
  assert.match(mcpCard.textContent!, /MCP/)
  assert.match(mcpCard.textContent!, /尚未检测/)
  assert.equal(mcpCard.querySelector('form'), null)
  assert.doesNotMatch(mcpCard.textContent!, /关联感知/)
  assert.equal(mcpCard.querySelector('[role=status]'), null, 'static health detail must not use role=status')
  await h.click(h.button('配置', mcpCard))
  const modal = h.find('[role=dialog]')
  assert.equal(modal.querySelector('form'), null)
  await h.click(h.button('管理自定义 MCP', modal))
  assert.ok(h.find('[data-testid=mcp-settings-panel]'))
  assert.match(h.find('[role=dialog] h2').textContent!, /自定义 MCP/)
})

test('first-load race where sensors arrive before connectors does not flash a red alert', async (context) => {
  const h = await harness(context)
  const b = backend()
  b.setDelayConnectors(120)
  const { SensorsSettingsPanel } = await import('../src/components/SensorsSettingsPanel.js')
  await h.render(SensorsSettingsPanel, { api: b.api, hasToken: true, onOpenConnectors() {} })
  assert.equal(h.window.document.querySelectorAll('[role=alert]').length, 0, 'loading connectors must not flash alert')
  await h.act(async () => { await delay(150) })
})

test('settings tabs navigate by keyboard and cross-panel links, closed settings never fetch even after invalidation', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { SettingsDialog } = await import('../src/components/SettingsDialog.js')
  const { useState } = await import('react')
  const notifications = createConversationNotifications(() => {})
  const props = { api: b.api, hasToken: true, notifications, connectionState: 'streaming', cursorSeq: EventSeq.make(1), onOpenChange() {}, onUpdateToken() {}, onClearToken() {}, onForceResync() {}, onOpenThread() {}, async onReopenThread() {} }
  const tabs = ['soul', 'model', 'connectors', 'sensors', 'skills', 'herdr', 'proactive', 'privacy'] as const
  for (const activeTab of tabs) await h.render(SettingsDialog, { ...props, open: false, activeTab, onSelectTab() {} })
  assert.equal(b.calls.length, 0)
  function Dialog({ open }: { open: boolean }) {
    const [activeTab, onSelectTab] = useState('connectors')
    return h.createElement(SettingsDialog, { ...props, open, activeTab: activeTab as any, onSelectTab })
  }
  await h.render(Dialog, { open: true })
  assert.deepEqual([...h.window.document.querySelectorAll('[role=tab]')].map((tab) => tab.textContent?.trim()),
    ['助手', '模型', '连接', '感知', '技能', 'Herdr', '主动与通知', '数据和隐私'])
  assert.deepEqual(new Set(b.calls.map((call) => call.path)), new Set(['/v1/v2/connectors', '/v1/v2/plugins', '/v1/capabilities', '/v1/v2/composio/status', '/v1/v2/cli-probes']))
  await h.click(h.button('关联感知'))
  assert.ok(h.window.document.querySelector('[data-testid=sensors-settings-panel]'))
  const sensorSelector = '[data-testid="sensor-github-prs-card"]'
  for (let attempt = 0; attempt < 20 && !h.window.document.querySelector(sensorSelector); attempt += 1) {
    await h.settle()
  }
  assert.match(h.find(sensorSelector).className, /ring-2/)
  await h.click(h.button('前往连接'))
  assert.ok(h.window.document.querySelector('[data-testid=connectors-settings-panel]'))
  assert.match(h.find('[data-testid="connector-github-card"]').className, /ring-2/)
  await h.click(h.find('[data-testid=settings-tab-proactive]'))
  const connectionCalls = () => b.calls.filter(({ path }) => path === '/v1/v2/composio/status' || path === '/v1/v2/cli-probes').length
  const offTabCount = connectionCalls()
  await h.act(async () => {
    await Promise.all([h.client.invalidateQueries({ queryKey: queryKeys.composioStatus }), h.client.invalidateQueries({ queryKey: queryKeys.cliProbes })])
    await delay(60)
  })
  assert.equal(connectionCalls(), offTabCount)
  assert.match(h.text(), /消息通知/)
  assert.match(h.text(), /主动偏好/)
  assert.doesNotMatch(h.text(), /已启用的感知/)
  assert.equal(h.window.document.querySelector('[data-testid="patrol-status"]'), null)
  await h.click(h.find('[data-testid=settings-tab-sensors]'))
  assert.ok(h.window.document.querySelector('[data-testid=sensors-settings-panel]'))
  assert.match(h.find('[data-testid=patrol-status]').textContent!, /暂无已安装的巡检感知/)
  await h.act(async () => {
    const tab = h.find('[data-testid=settings-tab-sensors]')
    tab.focus()
    tab.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await delay(35)
  })
  await h.settle()
  assert.equal(h.window.document.activeElement?.textContent?.trim(), '技能')
  await h.render(Dialog, { open: false })
  const count = b.calls.length
  await h.act(async () => { await h.client.invalidateQueries(); await delay(60) })
  assert.equal(b.calls.length, count)
  assert.equal(h.client.getQueryCache().getAll().filter((query) => query.isActive()).length, 0)
})

test('real connector SSE events invalidate V2 caches without issuing inactive requests', async () => {
  const b = backend()
  for (const type of ['connectors.synced', 'connectors.config_updated']) {
    const client = new QueryClient()
    for (const key of [queryKeys.coldIndex, queryKeys.v2Connectors, queryKeys.v2Sensors, queryKeys.proactiveState, queryKeys.proactiveFeeds]) client.setQueryData(key, {})
    client.setQueryData(queryKeys.composioStatus, composio)
    const event: AgentEvent = { seq: EventSeq.make(2), type, entityId: 'github', version: 1, summary: {}, createdAt: stamp }
    await applySseEvent(client, b.api, event, null)
    for (const key of [queryKeys.coldIndex, queryKeys.v2Connectors, queryKeys.v2Sensors]) assert.equal(client.getQueryState(key)?.isInvalidated, true)
    assert.equal(client.getQueryState(queryKeys.composioStatus)?.isInvalidated, true)
    assert.equal(client.getQueryState(queryKeys.proactiveFeeds)?.isInvalidated, true)
    assert.equal(client.getQueryState(queryKeys.proactiveState)?.isInvalidated, false)
    client.clear()
  }
  assert.equal(b.calls.length, 0)
})

test('proactive settings save only edited preferences and normalize excluded sources', async (context) => {
  const h = await harness(context)
  const save = Promise.withResolvers<void>()
  const b = backend(save.promise)
  const { ProactiveSettings } = await import('../src/components/ProactiveSettings.js')
  await h.render(ProactiveSettings, { api: b.api })
  const input = (label: RegExp) => {
    const element = [...h.window.document.querySelectorAll('label')].find((item) => label.test(item.textContent ?? ''))
    assert.ok(element, String(label))
    return h.find<HTMLInputElement>('input', element)
  }
  const muted = input(/全局静音/)
  const engine = h.find('[role=combobox]')
  assert.equal(muted.checked, false)
  assert.match(engine.textContent!, /自动/)
  assert.equal(h.button('保存主动偏好').disabled, true)
  await h.click(muted)
  await chooseSelectOption(engine, 'Gemini Decision')
  await h.type(input(/排除来源/), 'source-a, source-b，source-a, ')
  await h.click(h.button('保存主动偏好'))
  assert.equal(engine.hasAttribute('data-disabled'), true)
  await h.act(() => save.resolve())
  await h.settle()
  assert.deepEqual(b.calls.filter(({ method }) => method === 'PUT'), [
    { path: '/v1/proactive/preferences', method: 'PUT', body: { muted: true, engine: 'gemini', excludedSources: ['source-a', 'source-b'] } },
  ])
  assert.equal(muted.checked, true)
  assert.equal(engine.textContent, 'Gemini Decision')
  assert.equal(engine.hasAttribute('data-disabled'), false)
  assert.equal(input(/排除来源/).value, 'source-a, source-b')
  assert.equal(h.button('保存主动偏好').disabled, true)
})

test('six Slice A APIs use matching methods, request bodies, signals, encoded parameters and strict response contracts', async () => {
  const account = makeComposioAccount(1, '个人', 'active')
  const started = { authId: account.authId, connectorId: account.connectorId, toolkit: 'gmail', label: '个人', redirectUrl: 'https://auth.example.test', status: 'pending' }
  const polled = makeComposioConnection(account)
  const removed = { ok: true, connectorId: account.connectorId, sensorId: account.sensorId }
  const controller = new AbortController()
  const tests = [
    { run: (api: ReturnType<typeof createApiClient>) => api.getComposioStatus(controller.signal),
      path: '/v1/v2/composio/status', method: 'GET', output: composio, malformed: { ...composio, apiKey: 'secret' }, signal: controller.signal },
    { run: (api: ReturnType<typeof createApiClient>) => api.updateComposioConfig({ apiKey: null }),
      path: '/v1/v2/composio/config', method: 'PATCH', body: { apiKey: null }, output: composio, malformed: { ...composio, accounts: [{}] } },
    { run: (api: ReturnType<typeof createApiClient>) => api.startComposioAuth({ toolkit: 'gmail', label: '个人' }),
      path: '/v1/v2/composio/authorize', method: 'POST', body: { toolkit: 'gmail', label: '个人' }, output: started, malformed: { ...started, redirectUrl: 'javascript:open()' } },
    { run: (api: ReturnType<typeof createApiClient>) => api.pollComposioAuth('id /#?', controller.signal),
      path: '/v1/v2/composio/authorize/id%20%2F%23%3F', method: 'GET', output: polled, malformed: { ...polled, account: { ...account, status: 'unknown' } }, signal: controller.signal },
    { run: (api: ReturnType<typeof createApiClient>) => api.deleteComposioAccount(account.connectorId),
      path: '/v1/v2/composio/accounts/mcp%3Acomposio-gmail-1', method: 'DELETE', output: removed, malformed: { ...removed, ok: 'true' } },
    { run: (api: ReturnType<typeof createApiClient>) => api.getLocalCliProbes(controller.signal),
      path: '/v1/v2/cli-probes', method: 'GET', output: cliProbes, malformed: { ...cliProbes, checkedAt: 'invalid date' }, signal: controller.signal },
  ]
  for (const route of tests) {
    let malformed = false
    const api = createApiClient({ getToken: () => 'test-token', fetchImpl: async (input, init) => {
      const path = new URL(String(input), 'https://fixture.test').pathname
      assert.equal(path, route.path)
      assert.equal(init?.method, route.method)
      assert.equal(init?.signal, route.signal)
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-token')
      assert.deepEqual(init?.body ? JSON.parse(String(init.body)) : undefined, route.body)
      return new Response(JSON.stringify(malformed ? route.malformed : route.output))
    } })
    assert.deepEqual(await Effect.runPromise(route.run(api)), route.output)
    malformed = true
    await assert.rejects(Effect.runPromise(route.run(api)), { _tag: 'DecodeError' })
  }
})

test('connector icons render SVG marks and match brands and fallbacks by metadata', async (context) => {
  const h = await harness(context)
  const { ConnectorIcon } = await import('../src/components/ConnectorIcons.js')
  const cases = [
    ['gmail', { icon: 'gmail', toolkit: 'linear' }],
    ['googlecalendar', { toolkit: 'google_calendar' }],
    ['notion', { id: 'mcp:composio-notion-account' }],
    ['linear', { id: 'linear' }],
    ['github', { id: 'github' }],
    ['jira', { id: 'jira' }],
    ['slack', { id: 'slack' }],
    ['composio', { toolkit: 'unknown', managedBy: 'composio', kind: 'mcp' }],
    ['mcp', { id: 'mcp:unknown', kind: 'mcp' }],
    ['cli', { kind: 'cli' }],
    ['plugin', { id: 'user:sample', managedBy: 'user-plugin', kind: 'local-plugin' }],
    ['custom', { id: 'unknown' }],
  ] as const
  function Icons() {
    return cases.map(([brand, metadata]) => h.createElement(ConnectorIcon, { ...metadata, key: brand }))
  }
  await h.render(Icons, {})
  for (const [brand] of cases) {
    const mark = h.find(`[data-connector-icon=${brand}]`)
    assert.equal(mark.getAttribute('aria-hidden'), 'true')
    assert.ok(mark.querySelector('svg path'))
    assert.equal(mark.textContent, '')
  }
})

test('active Gmail accounts stay distinct and disconnecting one requires confirmation', async (context) => {
  const h = await harness(context)
  const b = backend()
  const personal = makeComposioAccount(1, '个人', 'active')
  const work = makeComposioAccount(2, '工作', 'active')
  b.setComposio([personal, work])
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  await h.render(ConnectorsSettingsPanel, { api: b.api, hasToken: true })
  const personalCard = h.find('article[aria-label="Gmail · 个人"]')
  const workCard = h.find('article[aria-label="Gmail · 工作"]')
  assert.equal(personalCard.querySelector('h4')?.textContent, 'Gmail个人')
  assert.equal(workCard.querySelector('h4')?.textContent, 'Gmail工作')
  const catalogCard = h.find('button:has([data-connector-icon=gmail])')
  assert.match(catalogCard.textContent!, /支持多账号.*已连 2 个/)
  await h.click(h.button('配置', workCard))
  const dialog = h.find('[role=dialog]')
  assert.match(dialog.textContent!, /Composio OAuth/)
  assert.match(dialog.textContent!, /GMAIL_LIST_MESSAGES/)
  assert.equal(dialog.querySelector('form'), null)
  await h.click(h.button('断开连接', dialog))
  assert.match(dialog.textContent!, /配套感知器也会移除/)
  assert.equal(b.calls.filter(({ method }) => method === 'DELETE').length, 0)
  await h.click(h.button('取消', dialog))
  assert.ok(workCard.isConnected)
  await h.click(h.button('断开连接', dialog))
  await h.click(h.button('确认断开连接', dialog))
  assert.ok(b.calls.some(({ method, path }) => method === 'DELETE' && path === '/v1/v2/composio/accounts/mcp%3Acomposio-gmail-2'))
  assert.ok(!workCard.isConnected)
  assert.ok(personalCard.isConnected)
  assert.match(catalogCard.textContent!, /已连 1 个/)
})

test('OAuth saves a first Key in place, automatically polls, and navigates to the newly registered Gmail sensor', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { SettingsDialog } = await import('../src/components/SettingsDialog.js')
  const { useState } = await import('react')
  const opened: unknown[][] = []
  h.window.open = (...args: unknown[]) => { opened.push(args); return null }
  function Settings() {
    const [activeTab, onSelectTab] = useState<'connectors' | 'sensors'>('connectors')
    return h.createElement(SettingsDialog, {
      activeTab, onSelectTab, open: true, api: b.api, hasToken: true, connectionState: 'streaming', cursorSeq: EventSeq.make(1),
      notifications: createConversationNotifications(() => {}), onOpenChange() {}, onUpdateToken() {}, onClearToken() {}, onForceResync() {},
      onOpenThread() {}, async onReopenThread() {},
    })
  }
  await h.render(Settings, {})
  await h.click(h.find('button:has([data-connector-icon=gmail])'))
  const dialog = h.find('[role=dialog]:has(input[type=password])')
  assert.equal(h.button('前往授权连接', dialog).disabled, true)
  await h.type(h.find<HTMLInputElement>('input[type=password]', dialog), 'first-test-key')
  await h.click(h.button('保存 Key', dialog))
  assert.ok(b.calls.some(({ path, body }) => path === '/v1/v2/composio/config' && body.apiKey === 'first-test-key'))
  assert.ok(dialog.isConnected)
  assert.equal(dialog.querySelector('input[type=password]'), null)
  assert.doesNotMatch(h.text(), /first-test-key/)
  await h.type(h.find<HTMLInputElement>('input[placeholder="例如 个人或工作邮箱"]', dialog), '个人 Gmail')
  await h.click(h.button('前往授权连接', dialog))
  assert.ok(b.calls.some(({ method, path, body }) => method === 'POST' && path === '/v1/v2/composio/authorize' && body.label === '个人 Gmail'))
  assert.deepEqual(opened, [['https://auth.example.test/authorize', '_blank', 'noopener,noreferrer']])
  const link = h.find<HTMLAnchorElement>('a[href="https://auth.example.test/authorize"]', dialog)
  assert.equal(link.rel, 'noopener noreferrer')
  assert.match(dialog.textContent!, /正在检查授权/)
  assert.equal(b.pollSignals.length, 1)
  b.activateOnPoll()
  await h.act(async () => { await delay(2_100) })
  assert.match(dialog.textContent!, /已连接 · 发现 3 个工具/)
  assert.equal(b.pollSignals.length, 2)
  assert.ok(h.find('article[aria-label="Gmail · 个人 Gmail"]'))
  await h.click(h.button('去开启感知', dialog))
  assert.equal(dialog.isConnected, false)
  await h.settle()
  const gmailSensor = h.window.document.querySelector('[data-testid="sensor-gmail-10-card"]')
  assert.ok(gmailSensor, h.text())
  assert.match(gmailSensor.className, /ring-2/)
  assert.ok(b.pollSignals.every((signal) => signal.aborted))
  assert.ok(b.calls.filter(({ path }) => path === '/v1/v2/connectors').length > 1)
})

test('custom toolkit validation, Key replacement and explicit Key clearing use safe payloads', async (context) => {
  const h = await harness(context)
  const b = backend()
  b.setComposio()
  h.window.open = () => null
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  await h.render(ConnectorsSettingsPanel, { api: b.api, hasToken: true })
  await h.click(h.button('更换 Key'))
  const keyDialog = h.find('[role=dialog]')
  const key = h.find<HTMLInputElement>('input[type=password]', keyDialog)
  assert.equal(key.value, '')
  assert.equal(key.placeholder, '********')
  await h.type(key, '********')
  await h.click(h.button('保存 Key', keyDialog))
  assert.match(keyDialog.textContent!, /请输入完整的 API Key/)
  assert.equal(b.calls.some(({ method }) => method === 'PATCH'), false)
  assert.match(keyDialog.textContent!, /请使用 Open Platform 项目设置中 ak_ 开头的 Project API Key/)
  await h.type(key, '  CK_fixture_key  ')
  assert.equal(key.getAttribute('aria-invalid'), 'true')
  assert.match(h.find('[role=alert]', keyDialog).textContent!, /Settings → API Keys.*ak_/)
  assert.equal(h.button('保存 Key', keyDialog).disabled, true)
  await h.act(() => {
    key.form!.dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true }))
  })
  assert.equal(b.calls.some(({ method }) => method === 'PATCH'), false)
  await h.type(key, 'replacement')
  assert.equal(key.getAttribute('aria-invalid'), 'false')
  await h.click(h.button('保存 Key', keyDialog))
  await h.click(h.button('更换 Key'))
  await h.click(h.button('清除 Key'))
  assert.equal(b.calls.filter(({ method }) => method === 'PATCH').length, 1)
  await h.click(h.button('确认清除 Key'))
  assert.deepEqual(b.calls.filter(({ method }) => method === 'PATCH').map(({ body }) => body), [{ apiKey: 'replacement' }, { apiKey: null }])
  assert.match(h.text(), /Key 未配置/)
  await h.click(h.button('设置 Key'))
  await h.type(h.find<HTMLInputElement>('input[type=password]'), 'custom-test-key')
  await h.click(h.button('保存 Key'))
  await h.click(h.find('button[ type="button"]:has(.border-dashed)'))
  const dialog = h.find('[role=dialog]')
  const slug = h.find<HTMLInputElement>('input[placeholder="例如 hubspot"]', dialog)
  await h.type(slug, 'invalid/toolkit')
  await h.click(h.button('前往授权连接', dialog))
  assert.match(dialog.textContent!, /应用标识需以字母或数字开头/)
  assert.equal(b.calls.some(({ method }) => method === 'POST'), false)
  await h.type(slug, 'HUBSPOT')
  await h.click(h.button('前往授权连接', dialog))
  assert.deepEqual(b.calls.find(({ path, method }) => path.endsWith('/authorize') && method === 'POST')?.body, { toolkit: 'hubspot', label: null })
})

test('unfinished accounts can resume, time out, refresh manually, retry, and be cleaned up', async (context) => {
  const h = await harness(context)
  const b = backend()
  const failed = makeComposioAccount(2, '失败记录', 'failed')
  b.setComposio([
    makeComposioAccount(1, '待授权', 'pending'),
    failed,
    makeComposioAccount(3, '过期记录', 'expired'),
  ])
  b.holdPoll(true)
  const schedule = h.window.setTimeout.bind(h.window)
  h.window.setTimeout = (handler, timeout, ...args) => schedule(handler, timeout === 120_000 ? 80 : timeout, ...args)
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  await h.render(ConnectorsSettingsPanel, { api: b.api, hasToken: true })
  await h.click(h.find('[aria-label="管理授权 待授权"]'))
  await h.click(h.button('继续检查'))
  await h.act(async () => { await delay(100) })
  assert.match(h.text(), /等待授权超时/)
  assert.equal(b.pollSignals[0]?.aborted, true)
  await h.click(h.button('立即检查'))
  assert.equal(b.pollSignals.at(-1)?.aborted, false)
  await h.click(h.find('[role=dialog] [aria-label=关闭]'))
  assert.equal(b.pollSignals.at(-1)?.aborted, true)
  b.holdPoll(false)
  h.window.open = () => null
  await h.click(h.find('[aria-label="管理授权 失败记录"]'))
  await h.click(h.button('重试授权'))
  assert.equal(h.find<HTMLInputElement>('[placeholder="例如 个人或工作邮箱"]').value, '失败记录')
  b.activateOnPoll()
  await h.click(h.button('前往授权连接'))
  assert.deepEqual(b.calls.find(({ path }) => path === '/v1/v2/composio/authorize')?.body, {
    toolkit: 'gmail', label: '失败记录', replaceAuthId: failed.authId,
  })
  assert.match(h.find('[role=dialog]').textContent!, /已连接 · 发现/)
  assert.equal(h.window.document.querySelector('[aria-label="管理授权 失败记录"]'), null)
  await h.click(h.find('[role=dialog] [aria-label=关闭]'))
  await h.click(h.find('[aria-label="管理授权 过期记录"]'))
  assert.match(h.find('[role=dialog]').textContent!, /授权已过期/)
  await h.click(h.button('清理授权记录'))
  await h.click(h.button('确认清理授权记录'))
  assert.equal(h.window.document.querySelector('[aria-label="管理授权 过期记录"]'), null)
})

test('OAuth polling stops on permanent client errors and continues after network or server failures', async (context) => {
  const h = await harness(context)
  const b = backend()
  b.setComposio([makeComposioAccount(1, '待授权', 'pending')])
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  const schedule = h.window.setTimeout.bind(h.window)
  let scheduledRetries = 0
  h.window.setTimeout = (handler, timeout, ...args) => {
    if (timeout === 2_000) {
      scheduledRetries += 1
      timeout = 20
    }
    return schedule(handler, timeout, ...args)
  }
  await h.render(ConnectorsSettingsPanel, { api: b.api, hasToken: true })
  async function resume() {
    await h.click(h.find('[aria-label="管理授权 待授权"]'))
    await h.click(h.button('继续检查'))
    return h.find('[role=dialog]')
  }
  for (const status of [400, 401, 403, 404, 409]) {
    const calls = b.pollSignals.length
    b.failPoll(status)
    const dialog = await resume()
    assert.match(h.find('[role=alert]', dialog).textContent!, status === 401 ? /本机访问凭证/ : /授权检查失败详情/)
    assert.match(h.find('[role=status]', dialog).textContent!, /等待授权/)
    assert.equal(b.pollSignals.length, calls + 1)
    assert.equal(scheduledRetries, 0)
    await h.click(h.find('[aria-label=关闭]', dialog))
  }
  b.failPoll('network', 502)
  b.activateOnPoll()
  const dialog = await resume()
  await h.settle()
  assert.match(dialog.textContent!, /已连接 · 发现/)
  assert.equal(scheduledRetries, 2)
})

test('closing an OAuth dialog cancels the scheduled poll and switching settings tabs aborts in-flight polling', async (context) => {
  const h = await harness(context)
  const b = backend()
  b.setComposio([makeComposioAccount(1, '待授权', 'pending')])
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  function SettingsTab({ active }: { active: boolean }) {
    return active ? h.createElement(ConnectorsSettingsPanel, { api: b.api, hasToken: true }) : null
  }
  const schedule = h.window.setTimeout.bind(h.window)
  const clear = h.window.clearTimeout.bind(h.window)
  const scheduledPolls = new Set<number>()
  const cancelled = new Set<number>()
  h.window.setTimeout = (handler, timeout, ...args) => {
    const id = schedule(handler, timeout, ...args)
    if (timeout === 2_000) scheduledPolls.add(id)
    return id
  }
  h.window.clearTimeout = (id) => { if (scheduledPolls.has(id)) cancelled.add(id); clear(id) }
  await h.render(SettingsTab, { active: true })
  async function resume() {
    await h.click(h.find('[aria-label="管理授权 待授权"]'))
    await h.click(h.button('继续检查'))
  }
  await resume()
  assert.equal(scheduledPolls.size, 1)
  await h.click(h.find('[role=dialog] [aria-label=关闭]'))
  assert.deepEqual(cancelled, scheduledPolls)
  b.holdPoll(true)
  await resume()
  assert.equal(b.pollSignals.at(-1)?.aborted, false)
  await h.render(SettingsTab, { active: false })
  assert.equal(b.pollSignals.at(-1)?.aborted, true)
})

test('CLI chips show four tones, details, safe install links, and refreshed versions', async (context) => {
  const h = await harness(context)
  const b = backend()
  const { ConnectorsSettingsPanel } = await import('../src/components/ConnectorsSettingsPanel.js')
  await h.render(ConnectorsSettingsPanel, { api: b.api, hasToken: true })
  const section = h.find('[aria-labelledby=cli-probes-heading]')
  const chips = [...section.querySelectorAll('details')]
  assert.deepEqual(chips.map((chip) => chip.querySelector('[data-tone]')?.getAttribute('data-tone')), ['success', 'warning', 'neutral', 'danger'])
  assert.deepEqual(chips.map((chip) => chip.querySelector('summary code')?.textContent), ['gh', 'kubectl', 'docker', 'aws'])
  assert.match(section.textContent!, /已就绪.*需要登录.*未安装.*探测异常/s)
  await h.click(chips[0]!.querySelector('summary')!)
  assert.equal(chips[0]!.open, true)
  assert.match(chips[0]!.textContent!, /\/usr\/local\/bin\/gh.*已登录 GitHub/s)
  assert.deepEqual([...section.querySelectorAll('a')].map((a) => [a.href, a.target, a.rel]), [
    ['https://cli.github.com/', '_blank', 'noopener noreferrer'],
    ['http://example.test/kube', '_blank', 'noopener noreferrer'],
  ])
  await h.click(h.button('重新扫描', section))
  assert.match(section.textContent!, /2\.91\.0/)
  assert.equal(b.calls.filter(({ path }) => path === '/v1/v2/cli-probes').length, 2)
})
