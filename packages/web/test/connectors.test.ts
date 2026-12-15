import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ClientRequestId,
  defaultConnectorsConfig,
  EventSeq,
  type AgentEvent,
  type Bootstrap,
  type ConnectorsConfig,
  type ConnectorsStatusSnapshot,
  type CapabilitiesSnapshot,
} from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Effect } from 'effect'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createActor } from 'xstate'
import { McpSettingsPanel } from '../src/components/McpSettingsPanel.js'
import { ConnectorsSettingsPanel, SettingsDialog } from '../src/components/SettingsDialog.js'
import { Sidebar } from '../src/components/Sidebar.js'
import { workspaceMachine, type SettingsTab } from '../src/machines/workspaceMachine.js'
import { queryKeys } from '../src/queries/keys.js'
import { applyBootstrapSnapshot, applySseEvent } from '../src/queries/sync.js'
import { createApiClient } from '../src/services/api.js'
import { connector, capabilities as v2Capabilities } from './connectors-sensors-fixtures.js'
import { createConversationNotifications } from '../src/services/conversationNotifications.js'

const TOKEN = 'f'.repeat(64)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('settings tabs, single sidebar settings entry, connector probe and MCP capability contracts', async () => {
  const connectorStatus: ConnectorsStatusSnapshot = {
    config: defaultConnectorsConfig, totalFragments: 7,
    countsBySource: { slack: 0, jira: 0, github: 7 },
    latestBySource: { slack: null, jira: null, github: '2026-11-24T01:00:00.000Z' },
    connectors: [{ connector: 'github', enabled: true, baselineEstablished: true, ingestedCount: 7,
      lastSyncedAt: '2026-11-24T01:00:00.000Z', lastError: 'GitHub fixture failed', cursorSummary: null }],
    probes: [{ connector: 'github', tool: 'gh', status: 'missing', detail: 'fixture missing',
      path: null, version: null, installUrl: 'https://cli.github.com/' }],
  }
  const capabilities: CapabilitiesSnapshot = {
    skills: [{ name: 'fixture-skill', path: '/fixture/skills/SKILL.md', sources: ['/fixture/skills'],
      description: 'Fixture Skill', enabled: true, defaultEnabled: false }],
    configuredMcp: [{ name: 'fixture-damiao', source: '/damiao/mcp.json', transport: 'streamable-http',
      command: null, args: [], url: 'https://example.test/mcp', envKeys: [], headerKeys: ['Authorization'],
      enabled: true, exposure: 'direct', imported: true }],
    discoveredMcp: [{ name: 'fixture-local', source: '/pi/mcp.json', transport: 'stdio', command: 'node',
      args: ['server.mjs'], url: null, envKeys: ['API_KEY'], headerKeys: [], enabled: false, exposure: 'deferred', imported: false }],
    warnings: [],
  }
  const api = createApiClient({ getToken: () => TOKEN, fetchImpl: async (input, init) => {
    const url = String(input)
    if (url.endsWith('/v1/connectors/probe')) {
      assert.equal(init?.method, 'POST')
      return jsonResponse(connectorStatus)
    }
    assert.ok(url.endsWith('/v1/capabilities'))
    if (init?.method === 'POST') assert.deepEqual(JSON.parse(String(init.body)), { action: 'skill', name: 'fixture-skill', enabled: true })
    return jsonResponse(capabilities)
  } })
  const client = new QueryClient()
  client.setQueryData(queryKeys.connectorsStatus, await Effect.runPromise(api.probeConnectors()))
  client.setQueryData(queryKeys.capabilities, await Effect.runPromise(api.getCapabilities()))
  assert.deepEqual(await Effect.runPromise(api.updateCapabilities({ action: 'skill', name: 'fixture-skill', enabled: true })), capabilities)
  const actor = createActor(workspaceMachine).start()
  const sidebar = renderToStaticMarkup(createElement(Sidebar, {
    layoutState: 'mainOnly', activeMiniAppId: null, miniApps: [], connectionTone: 'neutral', connectionLabel: '测试',
    onSelectMain() {}, onSelectMiniApp() {}, onOpenSettings(tab) { actor.send({ type: 'OPEN_SETTINGS', tab }) },
  }))
  assert.match(sidebar, /data-testid="sidebar-settings-button"[^>]*>.*?设置/)
  assert.doesNotMatch(sidebar, /data-testid="sidebar-(?:connectors|skills)-button"/)
  const notifications = createConversationNotifications(() => {})
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(SettingsDialog, {
    open: actor.getSnapshot().matches({ overlay: 'settingsModal' }), activeTab: actor.getSnapshot().context.settingsTab,
    api, connectionState: 'streaming', cursorSeq: EventSeq.make(0), hasToken: true, notifications, assistantName: 'Nova',
    onOpenChange() {}, onSelectTab() {}, onUpdateToken() {}, onClearToken() {}, onForceResync() {},
  })))
  actor.send({ type: 'OPEN_SETTINGS', tab: 'connectors' })
  const directory = render()
  assert.match(directory, /data-testid="settings-tab-connectors"/)
  assert.match(directory, /自定义 MCP.*已配 1 个/)
  assert.doesNotMatch(directory, /导入到 Nova/)
  const mcp = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(McpSettingsPanel, { api, assistantName: 'Nova' })))
  for (const text of ['Nova 已配置的 MCP', '本机发现的 MCP', '未导入', 'API_KEY', '导入到 Nova']) assert.ok(mcp.includes(text), text)
  assert.doesNotMatch(mcp, /\bDamiao\b/u)
  client.setQueryData(queryKeys.v2Connectors, { items: [connector] })
  actor.send({ type: 'OPEN_SETTINGS', tab: 'connectors' })
  const connectors = render()
  assert.match(connectors, /data-testid="settings-tab-connectors"/)
  for (const text of ['GitHub', '配置', '检测', '2 个工具', '已停用']) assert.ok(connectors.includes(text), text)
  assert.doesNotMatch(connectors, /访问密钥|保存配置/)
  actor.send({ type: 'OPEN_SETTINGS', tab: 'skills' })
  const skills = render()
  assert.match(skills, /Fixture Skill/)
  assert.doesNotMatch(skills, /新增 MCP/)
  client.setQueryData(queryKeys.assistantSoul, { name: 'Damiao', personality: '直接可靠，结论先行。' })
  actor.send({ type: 'OPEN_SETTINGS', tab: 'soul' })
  const soul = render()
  for (const text of ['名称与人格', 'SOUL.md', '直接可靠，结论先行。']) assert.ok(soul.includes(text), text)
  actor.send({ type: 'OPEN_SETTINGS', tab: 'model' })
  const model = render()
  for (const text of ['<span>模型</span>', 'brain-model-config-card', '本机 Daemon 连接与凭证']) assert.ok(model.includes(text), text)
  actor.stop()
})

test('Web: connector status, config, SSE sync, and settings integrate cleanly', async () => {
  // 1. ApiClient contracts for connector config and status
  let savedConfig: ConnectorsConfig = {
    ...defaultConnectorsConfig,
    slack: {
      enabled: true,
      pollIntervalSec: 60,
      endpointUrl: 'https://slack.com/api',
      token: '********',
      hasToken: true,
      channelAllowlist: ['#demo-notes'],
      mentionHandles: ['@casey'],
    },
    jira: {
      enabled: true,
      pollIntervalSec: 120,
      baseUrl: 'https://org.jira.example.test',
      email: 'casey@org.example.test',
      apiToken: '********',
      hasApiToken: true,
      jql: defaultConnectorsConfig.jira.jql,
      projectAllowlist: ['DEMO', 'TOOLS'],
    },
    updatedAt: '2026-11-24T09:00:00.000Z',
  }

  const statusSnapshot: ConnectorsStatusSnapshot = {
    config: savedConfig,
    totalFragments: 7,
    countsBySource: { slack: 4, jira: 3, github: 0 },
    latestBySource: {
      slack: '2026-11-24T09:10:00.000Z',
      jira: '2026-11-24T08:50:00.000Z',
      github: null,
    },
    connectors: [
      {
        connector: 'slack',
        enabled: true,
        baselineEstablished: true,
        lastSyncedAt: '2026-11-24T09:10:00.000Z',
        lastError: null,
        ingestedCount: 4,
        cursorSummary: '1 cursor key(s)',
      },
      {
        connector: 'jira',
        enabled: true,
        baselineEstablished: true,
        lastSyncedAt: '2026-11-24T08:50:00.000Z',
        lastError: null,
        ingestedCount: 3,
        cursorSummary: '2 cursor key(s)',
      },
    ],
  }

  const api = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    generateRequestId: () => ClientRequestId.make('req-fixture'),
    fetchImpl: async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined

      if (url.endsWith('/v1/connectors/status') && method === 'GET') {
        return jsonResponse(statusSnapshot)
      }
      if (url.endsWith('/v1/connectors/config') && method === 'PUT') {
        savedConfig = {
          ...savedConfig,
          ...(body as Partial<ConnectorsConfig>),
        }
        return jsonResponse(savedConfig)
      }
      return jsonResponse({ error: 'Not found' }, 404)
    },
  })

  const fetchedStatus = await Effect.runPromise(api.getConnectorsStatus())
  assert.equal(fetchedStatus.totalFragments, 7)
  assert.equal('openJiraIssueCount' in fetchedStatus, false)
  const updatedConfig = await Effect.runPromise(api.updateConnectorsConfig({ maxFragments: 1000 }))
  assert.equal(updatedConfig.maxFragments, 1000)

  // 2. XState workspaceMachine pure UI transitions for the connectors settings tab
  const actor = createActor(workspaceMachine)
  actor.start()
  actor.send({ type: 'OPEN_SETTINGS', tab: 'connectors' })
  assert.equal(actor.getSnapshot().matches({ overlay: 'settingsModal' }), true)
  assert.equal(actor.getSnapshot().context.settingsTab, 'connectors')
  assert.equal('connectorsStatus' in actor.getSnapshot().context, false)
  actor.stop()

  // 3. SSE sync invalidates connector queries on connectors.synced
  const queryClient = new QueryClient()
  const bootSnapshot: Bootstrap = {
    messages: [],
    nextBefore: null,
    cursorSeq: EventSeq.make(1),
    lastSeen: { userLastSeenSeq: EventSeq.make(1), version: 1 },
    brief: [],
    pendingDecisions: [],
    enabledMiniApps: [],
  }
  applyBootstrapSnapshot(queryClient, bootSnapshot)
  queryClient.setQueryData(queryKeys.connectorsStatus, statusSnapshot)
  const syncedEvent: AgentEvent = {
    seq: EventSeq.make(2),
    type: 'connectors.synced',
    entityId: 'slack',
    version: 1,
    summary: { connector: 'slack', insertedCount: 1, totalFragments: 8 },
    createdAt: '2026-11-24T09:35:00.000Z',
  }
  await applySseEvent(queryClient, api, syncedEvent, null)
  assert.equal(queryClient.getQueryState(queryKeys.connectorsStatus)?.isInvalidated, true)

  queryClient.setQueryData(queryKeys.v2Connectors, { items: [connector] })
  queryClient.setQueryData(queryKeys.capabilities, v2Capabilities)
  const settingsHtml = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(ConnectorsSettingsPanel, {
        api,
        hasToken: true,

      }),
    ),
  )
  assert.doesNotMatch(settingsHtml, /connector-archived-card/)
  assert.match(settingsHtml, /GitHub/)
  assert.match(settingsHtml, />检测<\//)
  assert.match(settingsHtml, />配置<\//)
  assert.doesNotMatch(settingsHtml, /保存配置/)

})

test('Web Regression: SettingsDialog gates /v1/connectors/status when closed and switches to connectors tab cleanly', () => {
  let statusFetchCount = 0
  const statusSnapshot: ConnectorsStatusSnapshot = {
    config: {
      ...defaultConnectorsConfig,
      slack: {
        ...defaultConnectorsConfig.slack,
        enabled: true,
        channelAllowlist: ['#demo-notes'],
      },
      updatedAt: '2026-11-24T10:00:00.000Z',
    },
    totalFragments: 3,
    countsBySource: { slack: 2, jira: 1, github: 0 },
    latestBySource: {
      slack: '2026-11-24T09:40:00.000Z',
      jira: '2026-11-24T09:00:00.000Z',
      github: null,
    },
    connectors: [
      {
        connector: 'slack',
        enabled: true,
        lastSyncedAt: '2026-11-24T09:40:00.000Z',
        lastError: null,
        ingestedCount: 2,
        cursorSummary: '1 cursor key(s)',
      },
      {
        connector: 'jira',
        enabled: false,
        lastSyncedAt: null,
        lastError: null,
        ingestedCount: 1,
        cursorSummary: 'empty',
      },
    ],
  }

  const countingApi = createApiClient({
    baseUrl: 'http://127.0.0.1:17471',
    getToken: () => TOKEN,
    fetchImpl: async (input) => {
      const url = String(input)
      if (url.endsWith('/v1/connectors/status')) {
        statusFetchCount += 1
        return jsonResponse(statusSnapshot)
      }
      return jsonResponse({ error: 'Not found' }, 404)
    },
  })

  const notifications = createConversationNotifications(() => {})
  // 1. When SettingsDialog is mounted in App with open={false}, it must NOT fire background /v1/connectors/status requests!
  const closedClient = new QueryClient()
  const closedHtml = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: closedClient },
      createElement(SettingsDialog, {
        open: false,
        activeTab: 'connectors',
        api: countingApi,
        notifications,
        connectionState: 'streaming',
        cursorSeq: EventSeq.make(1),
        hasToken: true,
        onOpenChange: () => {},
        onSelectTab: () => {},
        onUpdateToken: () => {},
        onClearToken: () => {},
        onForceResync: () => {},
      }),
    ),
  )
  assert.equal(statusFetchCount, 0, 'Closed SettingsDialog must never fetch /v1/connectors/status in background')
  assert.doesNotMatch(closedHtml, /connectors-settings-panel/)

  // 2. Direct render of parent <SettingsDialog open={true} activeTab="connectors" ... /> resolves 'connectors' tab and renders panel
  const openClient = new QueryClient()
  openClient.setQueryData(queryKeys.v2Connectors, { items: [connector] })
  openClient.setQueryData(queryKeys.capabilities, v2Capabilities)

  const directConnectorsHtml = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: openClient },
      createElement(SettingsDialog, {
        open: true,
        activeTab: 'connectors',
        api: countingApi,
        notifications,
        connectionState: 'streaming',
        cursorSeq: EventSeq.make(1),
        hasToken: true,
        onOpenChange: () => {},
        onSelectTab: () => {},
        onUpdateToken: () => {},
        onClearToken: () => {},
        onForceResync: () => {},
      }),
    ),
  )
  assert.match(directConnectorsHtml, /data-testid="settings-tab-connectors"/)
  assert.match(directConnectorsHtml, /data-testid="connectors-settings-panel"/)
  assert.match(directConnectorsHtml, /已连接.*添加连接.*本机 CLI/)
  assert.match(directConnectorsHtml, /GitHub/)

  // 3. Interactive tab switch flow from 'model' -> clicking/selecting 'connectors' tab updates workspaceMachine & renders panel!
  const actor = createActor(workspaceMachine)
  actor.start()
  actor.send({ type: 'OPEN_SETTINGS' })
  assert.equal(actor.getSnapshot().context.settingsTab, 'model')

  let capturedSelectTab: ((tab: SettingsTab) => void) | null = null
  const renderCurrentDialog = () => {
    const onSelectTab = (tab: SettingsTab) => {
      actor.send({ type: 'SELECT_SETTINGS_TAB', tab })
    }
    capturedSelectTab = onSelectTab
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: openClient },
        createElement(SettingsDialog, {
          open: actor.getSnapshot().matches({ overlay: 'settingsModal' }),
          activeTab: actor.getSnapshot().context.settingsTab,
          api: countingApi,
          notifications,
          connectionState: 'streaming',
          cursorSeq: EventSeq.make(1),
          hasToken: true,
          onOpenChange: () => {},
          onSelectTab,
          onUpdateToken: () => {},
          onClearToken: () => {},
          onForceResync: () => {},
        }),
      ),
    )
  }

  const beforeClickHtml = renderCurrentDialog()
  assert.match(beforeClickHtml, /data-testid="settings-tab-connectors"/)
  assert.doesNotMatch(beforeClickHtml, /data-testid="connectors-settings-panel"/)

  // Simulate user clicking the '连接' TabsTrigger (`value="connectors"` -> `onSelectTab('connectors')`)
  assert.ok(capturedSelectTab)
  ;(capturedSelectTab as (tab: SettingsTab) => void)('connectors')
  assert.equal(actor.getSnapshot().context.settingsTab, 'connectors')

  const afterClickHtml = renderCurrentDialog()
  assert.match(afterClickHtml, /data-testid="connectors-settings-panel"/)
  assert.match(afterClickHtml, /GitHub/)
  assert.doesNotMatch(afterClickHtml, /connector-archived-card/)
  actor.stop()
})
