import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, MessageId, MiniAppId, ThreadId, type Message } from '@damiao/contracts'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MiniAppHost } from '../src/components/MiniAppHost.js'
import { Sidebar } from '../src/components/Sidebar.js'
import { TopBar } from '../src/components/TopBar.js'
import { queryKeys } from '../src/queries/keys.js'
import { createApiClient, type MiniAppUiPayload } from '../src/services/api.js'
import { selectBrainActivity } from '../src/tea/workspace.js'
import type { SidebarProps } from '../src/components/Sidebar.js'
import { mountDom } from './workspace-dom.js'

test('the sidebar retains icon navigation and the app consolidates its controls into one header', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(window.document.getElementById('root')!)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  context.after(async () => {
    await queryClient.cancelQueries()
    // Flush the refresh notification before removing the jsdom window.
    await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)))
    await act(() => root.unmount())
    queryClient.clear()
    restore()
  })
  const query = <Element extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<Element>(selector)!
  const click = async (selector: string) => act(async () => { query(selector).click() })
  const appId = MiniAppId.make('herdr-pixel-office')
  const appName = 'Herdr 像素办公室'
  const threadId = ThreadId.make('picture-thread')
  const opened: string[] = []
  function SidebarHarness() {
    const [collapsed, setCollapsed] = useState(false)
    const props: SidebarProps = {
      collapsed, onToggleCollapsed: () => setCollapsed((value) => !value),
      layoutState: 'mainOnly', activeMiniAppId: null,
      connectionLabel: '已连接', connectionTone: 'active',
      threads: [{ id: threadId, title: '截图旁聊', summary: null, status: 'open', version: 1, updatedAt: '2026-11-25T00:00:00Z' }],
      miniApps: [{ id: appId, name: appName, version: 'v3', previousVersion: 'v2', permissions: [] }],
      onSelectMain: () => opened.push('main'), onSelectFocus: () => opened.push('focus'),
      onSelectThread: (id) => opened.push(id), onSelectMiniApp: (id) => opened.push(id),
      onOpenSettings: () => opened.push('settings'), onCreateSideChat() {},
    }
    return createElement(Sidebar, props)
  }
  await act(() => root.render(createElement(SidebarHarness)))
  assert.equal(query('[aria-label="我的应用"]').firstElementChild?.textContent?.trim(), '我的应用')
  assert.equal(query('[aria-label="收起侧栏"]').getAttribute('aria-expanded'), 'true')
  assert.ok(query('.damiao-sidebar [data-testid="damiao-live-desk"]'))
  assert.equal(query('[data-testid="damiao-live-desk"]').nextElementSibling, query('[data-testid="sidebar-settings-button"]').parentElement)
  await click('[aria-label="收起侧栏"]')
  assert.equal(query('.damiao-sidebar').dataset.collapsed, 'true')
  assert.equal(query('[aria-label="展开侧栏"]').getAttribute('aria-expanded'), 'false')
  assert.ok(query('.damiao-sidebar [data-testid="damiao-live-desk"]'))
  await click('[data-testid="damiao-collapsed-badge"]')
  for (const label of ['主对话', '在跟的事', '截图旁聊', appName, '设置']) await click(`button[title="${label}"]`)
  assert.deepEqual(opened, ['focus', 'main', 'focus', threadId, appId, 'settings'])
  await click('[aria-label="新建独立旁聊"]')
  assert.equal(query('.damiao-sidebar').dataset.collapsed, 'false')
  assert.ok(query('[data-testid="sidebar-sidechat-form"]'))

  const ui: MiniAppUiPayload = {
    appId, version: 'v3', previousVersion: 'v2', enabledVersion: 'v3',
    manifest: { id: appId, name: appName, version: 'v3', uiEntry: 'ui/index.html', permissions: [], endpoints: [] },
    html: '<p>办公室</p>', csp: "default-src 'none'",
  }
  const calls: string[] = []
  const api = createApiClient({ getToken: () => 'token', fetchImpl: async (url) => {
    calls.push(String(url))
    if (String(url).endsWith('/rollback')) return Response.json({ id: appId, name: appName, version: 'v2', previousVersion: 'v3', permissions: [] })
    return Response.json(ui)
  } })
  queryClient.setQueryData(queryKeys.miniAppUi(appId), ui)
  function AppHarness() {
    const [split, setSplit] = useState(false)
    const [versionSlot, setVersionSlot] = useState<HTMLDivElement | null>(null)
    const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null)
    return createElement(QueryClientProvider, { client: queryClient },
      createElement(TopBar, {
        title: appName, connectionState: 'streaming', connectionError: null,
        showMiniAppSplitToggle: true, isMiniAppSplit: split, appVersionSlot: setVersionSlot, appActionsSlot: setActionsSlot,
        onToggleMiniAppSplit: () => setSplit((value) => !value), onReturnMain: () => opened.push('return'),
        onRetryConnection() {},
      }),
      createElement(MiniAppHost, { api, appId, summary: null, updateNotice: null, versionSlot, actionsSlot }),
    )
  }
  await act(async () => root.render(createElement(AppHarness)))
  const splitLabels = query('[data-split-label="closed"]').parentElement
  for (const [label, state] of [['分屏对话', 'closed'], ['全宽查看', 'open']]) {
    assert.equal(window.document.querySelectorAll('header').length, 1)
    assert.equal(query('header h1').textContent, appName)
    assert.match(query('header').textContent!, /v3/)
    const toggle = query(`button[aria-label="${label}"]`)
    assert.equal(toggle.dataset.state, state)
    assert.equal(toggle.querySelector(`[data-split-label="${state}"]`)?.parentElement, splitLabels)
    assert.equal(toggle.querySelector('[data-glass-in]'), null)
    assert.equal(query('[data-testid="mini-app-host"]').querySelector('button[aria-label="刷新小应用"]'), null)
    await click(`button[aria-label="${label}"]`)
  }
  assert.equal(window.document.querySelector('header button[aria-label="回退 v2"]'), null)
  assert.equal(window.document.querySelector('[data-testid="topbar-pending-button"]'), null)
  for (const label of ['返回主对话', '刷新小应用']) {
    await click(`header button[aria-label="${label}"]`)
  }
  assert.deepEqual(opened.slice(-1), ['return'])
  assert.ok(calls.includes(`/v1/apps/${appId}/ui`))
  assert.equal(calls.includes(`/v1/apps/${appId}/rollback`), false)
})

test('selectBrainActivity and Sidebar track per-conversation running status without marking queued-only sessions as running', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => {
    await act(() => root.unmount())
    restore()
  })
  const threadRunning = ThreadId.make('thread-running')
  const threadIdle = ThreadId.make('thread-idle')
  const mainQueuedId = MessageId.make('main-queued')
  const sideRunningId = MessageId.make('side-running')
  const timeline: Message[] = [{
    id: mainQueuedId, seq: EventSeq.make(1), threadId: null, role: 'user', content: 'queued in main',
    refs: [], version: 1, createdAt: '2026-11-25T00:00:00Z',
  }]
  const activity = selectBrainActivity({
    connected: true,
    posting: false,
    drafts: {},
    activeMessages: [sideRunningId, mainQueuedId],
    brainQueue: {
      queuedMessageIds: [mainQueuedId],
      running: [{ messageId: sideRunningId, threadId: threadRunning, canSteer: true }],
    },
    timeline,
    activeThreadId: null,
  })
  assert.equal(activity.isMainBrainRunning, false)
  assert.equal(activity.runningMain, false)
  assert.deepEqual([...activity.runningThreadIds], [threadRunning])
  assert.equal(activity.assistantMood, 'thinking')

  await act(() => root.render(createElement(Sidebar, {
    layoutState: 'mainOnly',
    activeMiniAppId: null,
    connectionLabel: '已连接',
    connectionTone: 'active',
    runningMain: activity.runningMain,
    runningThreadIds: activity.runningThreadIds,
    threads: [
      { id: threadRunning, title: '运行中旁聊', summary: null, status: 'open', version: 1, updatedAt: '2026-11-25T00:00:00Z' },
      { id: threadIdle, title: '空闲旁聊', summary: null, status: 'open', version: 1, updatedAt: '2026-11-25T00:00:00Z' },
    ],
    miniApps: [],
    onSelectMain() {},
    onSelectMiniApp() {},
    onOpenSettings() {},
  })))
  assert.equal(window.document.querySelector('[data-testid="sidebar-main-button"] [data-running-indicator="true"]'), null)
  assert.ok(window.document.querySelector(`[data-testid="sidebar-thread-${threadRunning}"] [data-running-indicator="true"]`))
  assert.equal(window.document.querySelector(`[data-testid="sidebar-thread-${threadIdle}"] [data-running-indicator="true"]`), null)
})
