import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { HerdrAvailabilityState, HerdrStatusSnapshot, LocalCliProbeItem, OrchestrationPreferencesPayload } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SettingsTab } from '../src/machines/workspaceMachine.js'
import { queryKeys } from '../src/queries/keys.js'
import { createApiClient } from '../src/services/api.js'
import { createConversationNotifications } from '../src/services/conversationNotifications.js'
import { mountDom } from './workspace-dom.js'

test('Herdr settings gates queries, renders status, shares the skill toggle, and saves generated previews with a revision', async (context) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog } = await import('../src/components/SettingsDialog.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  context.after(async () => { await act(() => root.unmount()); client.clear(); dom.restore() })

  let state: HerdrAvailabilityState = 'absent'
  let enabled = true
  let preferences: OrchestrationPreferencesPayload = {
    path: '/fixture/memory/ORCHESTRATION.md', content: '', exists: false, maxChars: 4096, revision: 'missing', fallbackSource: 'user_md',
  }
  const calls: { path: string; method: string; body: unknown }[] = []
  let holdRefresh: Promise<void> | undefined
  let failRefresh = false
  const clis: Pick<LocalCliProbeItem, 'id' | 'status' | 'authState' | 'authHint' | 'detail'>[] = [
    { id: 'codex', status: 'ready', authState: 'unknown', authHint: '在终端运行 codex login' },
    { id: 'claude', status: 'needs_login', authHint: '在终端运行 claude' },
    { id: 'gemini', status: 'ready', authState: 'needs_login', authHint: '在终端运行 gemini' },
    { id: 'opencode', status: 'ready' },
    { id: 'agy', status: 'missing', authState: 'not_applicable', authHint: null },
    { id: 'copilot', status: 'error', authState: 'unknown', detail: '读取版本失败或超时。' },
  ]
  const status = (): HerdrStatusSnapshot => ({
    state, skillEnabled: enabled, detail: '本机环境检查', binaryPath: state === 'absent' ? null : '/bin/herdr',
    version: state === 'absent' ? null : '0.9.5', checkedAt: '2026-12-06T12:00:00.000Z', installUrl: 'https://herdr.dev/',
    integrationWarnings: state === 'ready' ? ['codex: outdated (v7 < v10)'] : [],
    detectedCodingClis: clis.map(({ id, ...evidence }) => ({
      id, name: id, command: id, path: null, version: null, detail: '', installUrl: null, ...evidence,
    })),
  })
  const caps = () => ({
    skills: [{ name: 'herdr', description: 'Herdr skill', path: '/fixture/herdr/SKILL.md', sources: ['/fixture'], enabled, defaultEnabled: true }],
    configuredMcp: [], discoveredMcp: [], warnings: [],
  })
  const api = createApiClient({ getToken: () => 'f'.repeat(64), fetchImpl: async (input, init) => {
    const url = new URL(String(input), 'http://fixture.test')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path: url.pathname + url.search, method, body })
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
    switch (url.pathname) {
      case '/v1/v2/herdr/status':
        if (url.searchParams.has('refresh')) {
          await holdRefresh
          if (failRefresh) return json({ error: '本机 CLI 刷新失败' }, 503)
        }
        return json(status())
      case '/v1/v2/herdr/enabled':
        enabled = body.enabled
        return json({ skillEnabled: enabled })
      case '/v1/capabilities':
        if (method === 'POST') {
          assert.deepEqual(body, { action: 'skill', name: 'herdr', enabled: true })
          enabled = body.enabled
        }
        return json(caps())
      case '/v1/v2/herdr/orchestration/generate':
        assert.deepEqual(body, { prompt: '独立复审', currentMarkdown: '本地未保存偏好' })
        return json({ draft: '## 分工\n独立复审' })
      case '/v1/v2/herdr/orchestration':
        if (method === 'GET') return json(preferences)
        if (body.expectedRevision !== preferences.revision) return json({ error: '编排偏好已更新' }, 409)
        preferences = { ...preferences, content: body.content, revision: 'saved', exists: true, fallbackSource: null }
        return json(preferences)
      default: assert.fail(url.pathname)
    }
  } })
  const notifications = createConversationNotifications(() => {})
  function Dialog({ open }: { open: boolean }) {
    const [activeTab, onSelectTab] = useState<SettingsTab>('herdr')
    return createElement(SettingsDialog, {
      api, open, activeTab, onSelectTab, hasToken: true, connectionState: 'streaming', cursorSeq: null, notifications,
      onOpenChange() {}, onUpdateToken() {}, onClearToken() {}, onForceResync() {}, onOpenThread() {}, async onReopenThread() {},
    })
  }
  const render = async (open: boolean) => {
    await act(() => root.render(createElement(QueryClientProvider, { client }, createElement(Dialog, { open }))))
    await act(async () => { await delay(35) })
  }
  function find<T extends HTMLElement>(selector: string) {
    const node = window.document.querySelector<T>(selector)
    assert.ok(node, selector)
    return node
  }
  function button(label: string) {
    const node = [...window.document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
    assert.ok(node, label)
    return node
  }
  async function click(node: HTMLElement) {
    await act(() => node.click())
    await act(async () => { await delay(35) })
  }
  async function type(node: HTMLInputElement | HTMLTextAreaElement, value: string) {
    await act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value)
      node.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }
  const content = () => window.document.body.textContent ?? ''
  const editor = () => find<HTMLTextAreaElement>('textarea')
  const enabledSwitch = () => find<HTMLInputElement>('[role=switch]')
  const writes = () => calls.filter(({ path, method }) => path.endsWith('/orchestration') && method === 'PUT')
  await render(false)
  assert.equal(calls.length, 0)
  await render(true)
  const tablist = find('[role=tablist][aria-label="设置分类"]')
  const groups = [...tablist.querySelectorAll<HTMLElement>('[data-tab-group]')]
  assert.deepEqual(groups.map((group) => [
    group.dataset.tabGroup,
    group.getAttribute('role'),
    group.querySelector(':scope > [aria-hidden=true]')?.textContent,
    [...group.querySelectorAll('[role=tab]')].map((tab) => tab.textContent?.trim()),
  ]), [
    ['basic', 'presentation', '基础', ['助手', '模型']],
    ['extensions', 'presentation', '进阶扩展', ['连接', '感知', '技能', '子代理与编排 (Herdr)', '主动与通知', '数据和隐私']],
  ])
  const tabs = [...tablist.querySelectorAll<HTMLElement>('[role=tab]')]
  assert.equal(tabs.length, 8)
  assert.ok([...tablist.querySelectorAll('[role]:not([role=presentation])')].every((node) => node.getAttribute('role') === 'tab'))
  assert.deepEqual(tabs.slice(2).map((tab) => tab.dataset.testid),
    ['connectors', 'sensors', 'skills', 'herdr', 'proactive', 'privacy'].map((id) => `settings-tab-${id}`))
  assert.equal(tabs[5]?.getAttribute('aria-selected'), 'true')
  assert.equal(window.document.getElementById(tabs[5]!.getAttribute('aria-controls')!)?.getAttribute('role'), 'tabpanel')
  await act(() => tabs[1]!.focus())
  for (const [key, label] of [['ArrowRight', '连接'], ['ArrowLeft', '模型'], ['Home', '助手'], ['End', '数据和隐私']] as const) {
    await act(async () => {
      window.document.activeElement?.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    assert.equal(window.document.activeElement?.textContent?.trim(), label, key)
  }
  assert.match(content(), /Herdr 状态.*未安装.*安装与启动指南/s)
  assert.match(content(), /USER.md.*编排偏好会继续生效/)
  for (const [next, label] of [['stopped', '未启动'], ['incompatible', '版本不兼容'], ['ready', '已就绪']] as const) {
    state = next
    await click(button('刷新状态'))
    assert.equal(calls.at(-1)?.path, '/v1/v2/herdr/status?refresh=1')
    assert.match(content(), new RegExp(label))
  }
  assert.match(content(), /\/bin\/herdr.*codex: outdated/s)
  const cliRefresh = find<HTMLButtonElement>('[aria-label="刷新本机 Coding CLI"]')
  const cliSection = cliRefresh.closest('section')!
  assert.equal(window.document.getElementById(cliSection.getAttribute('aria-labelledby')!)?.textContent, '本机 Coding CLI')
  const available = find('[aria-label="可用"]')
  assert.match(available.textContent ?? '', /codex.*已安装 · 登录未验证.*在终端运行 codex login.*opencode.*可用/s)
  assert.deepEqual([...available.querySelectorAll('[data-tone]')].map((dot) => dot.getAttribute('data-tone')), ['neutral', 'success'])
  assert.match(find('[aria-label="需登录"]').textContent ?? '', /claude.*需要登录.*在终端运行 claude.*gemini.*需要登录.*在终端运行 gemini/s)
  const unavailable = cliSection.querySelector('details')!
  assert.equal(unavailable.open, false)
  assert.equal(unavailable.querySelector('summary')?.textContent?.trim(), '未安装 / 异常 (2)')
  assert.match(unavailable.textContent ?? '', /agy.*未安装.*copilot.*检测失败.*读取版本失败或超时。/s)

  const refreshGate = Promise.withResolvers<void>()
  context.after(() => refreshGate.resolve())
  holdRefresh = refreshGate.promise
  const refreshCalls = () => calls.filter(({ path }) => path === '/v1/v2/herdr/status?refresh=1').length
  const beforeRefresh = refreshCalls()
  await click(cliRefresh)
  assert.equal(cliRefresh.disabled, true)
  assert.equal(cliRefresh.getAttribute('aria-busy'), 'true')
  assert.match(cliRefresh.textContent ?? '', /刷新中/)
  await click(cliRefresh)
  assert.equal(refreshCalls(), beforeRefresh + 1)
  clis.splice(0, 1, { id: 'codex', status: 'ready', authState: 'authenticated' })
  await act(() => refreshGate.resolve())
  await act(async () => { await delay(35) })
  assert.equal(cliRefresh.disabled, false)
  assert.match(available.textContent ?? '', /codex.*可用/s)
  assert.doesNotMatch(available.textContent ?? '', /登录未验证/)

  failRefresh = true
  await click(cliRefresh)
  assert.equal(refreshCalls(), beforeRefresh + 2)
  const cliAlert = cliSection.querySelector('[role=alert]')
  assert.match(cliAlert?.textContent ?? '', /本机 CLI 刷新失败/)
  const alerts = cliSection.closest('[role=tabpanel]')!.querySelectorAll('[role=alert]')
  assert.equal(alerts.length, 1, 'refresh failure does not render a second alert under Herdr status')
  assert.ok(alerts[0] === cliAlert)
  assert.equal(cliRefresh.disabled, false)
  failRefresh = false

  assert.ok(enabledSwitch().checked)
  await click(enabledSwitch())
  assert.equal(enabledSwitch().checked, false)
  await click(button('管理技能'))
  const skill = find<HTMLInputElement>('[aria-label="启用 Skill herdr"]')
  assert.equal(skill.checked, false)
  await click(skill)
  await click(find('[data-testid=settings-tab-herdr]'))
  assert.ok(enabledSwitch().checked)

  assert.equal(window.document.querySelectorAll('[role=switch]').length, 1)
  assert.doesNotMatch(content(), /后台监听与 Worktree 运维|托管工位与 Worktree|强制清理|自动通过启动弹窗/)
  const switchLabel = [...window.document.querySelectorAll('label')].find((item) => item.htmlFor === enabledSwitch().id)
  assert.match(switchLabel?.textContent ?? '', /启用 Herdr 技能/)
  const switchHint = window.document.getElementById(enabledSwitch().getAttribute('aria-describedby') ?? '')
  assert.match(switchHint?.textContent ?? '', /已有协调任务保持不变/)

  await type(editor(), '本地未保存偏好')
  find('input[placeholder^="描述你的习惯"]').closest('details')!.open = true
  await type(find<HTMLInputElement>('input[placeholder^="描述你的习惯"]'), '独立复审')
  await click(button('生成草稿'))
  assert.equal(editor().value, '## 分工\n独立复审')
  assert.match(content(), /已生成草稿，请核对后点击「保存」生效/)
  assert.equal(writes().length, 0)
  await click(button('保存'))
  assert.deepEqual(writes()[0]?.body, { content: '## 分工\n独立复审', expectedRevision: 'missing' })
  assert.match(content(), /已保存/)
  await type(editor(), '我的草稿')
  preferences = { ...preferences, content: '外部更新', revision: 'external' }
  await click(button('保存'))
  assert.match(content(), /编排偏好已更新/)
  assert.equal(editor().value, '我的草稿')
  await click(button('加载最新版本'))
  assert.equal(editor().value, '外部更新')
  await type(editor(), '最终版')
  await click(button('保存'))
  assert.deepEqual(writes().at(-1)?.body, { content: '最终版', expectedRevision: 'external' })

  const overlong = 'a'.repeat(4096) + '保留文件结尾'
  preferences = { ...preferences, content: overlong, revision: 'overlong' }
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.orchestration }) })
  await act(async () => { await delay(35) })
  assert.equal(editor().value, overlong)
  assert.match(content(), /超过长度上限/)
  assert.equal(button('生成草稿').disabled, true)
  await type(editor(), overlong + '继续编辑')
  assert.equal(button('保存').disabled, true)
  await type(editor(), '已手动精简')
  await click(button('保存'))
  assert.deepEqual(writes().at(-1)?.body, { content: '已手动精简', expectedRevision: 'overlong' })

  const source = await readFile(new URL('../src/components/HerdrSettingsPanel.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\p{Extended_Pictographic}/u)

  await render(false)
  const callsBefore = calls.length
  await act(async () => {
    await client.invalidateQueries({ queryKey: queryKeys.herdrStatus })
    await client.invalidateQueries({ queryKey: queryKeys.orchestration })
  })
  assert.equal(calls.length, callsBefore)
})

test('Herdr Settings keeps runtime and Hook configuration without terminal intervention controls', async (context) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { HerdrSettingsPanel } = await import('../src/components/HerdrSettingsPanel.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  context.after(async () => { await act(() => root.unmount()); client.clear(); dom.restore() })
  const timestamp = '2026-12-09T00:00:00Z'
  let status: HerdrStatusSnapshot = {
    state: 'absent', detail: '找不到 Herdr', binaryPath: null, version: null, checkedAt: timestamp, installUrl: 'https://herdr.dev/',
    skillEnabled: true, integrationWarnings: [], detectedCodingClis: [],
    runtime: { source: null, socketMode: 'shared', serverVersion: null, protocol: null,
      integrations: [{ target: 'claude', label: 'Claude', command: 'claude', available: false, state: 'not_installed' }] },
  }
  const calls: unknown[] = []
  const api = createApiClient({ getToken: () => 'f'.repeat(64), fetchImpl: async (input, init) => {
    const path = new URL(String(input), 'http://fixture.test').pathname
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (body) calls.push([path, body])
    switch (path) {
      case '/v1/v2/herdr/status': return Response.json(status)
      case '/v1/v2/herdr/orchestration': return Response.json({ path: '/agent/ORCHESTRATION.md', maxChars: 4096,
        exists: false, revision: 'missing', fallbackSource: null, content: '' })
      case '/v1/v2/herdr/runtime/ensure':
        status = { ...status, binaryPath: '/agent/bin/herdr', state: 'ready', version: '0.9.5', detail: 'Herdr 已连接。',
          runtime: { source: 'managed', socketMode: 'shared', protocol: 22, serverVersion: '0.9.5',
            integrations: [{ target: 'antigravity_cli', label: 'Antigravity', command: 'agy', available: true, state: 'outdated' }] } }
        return Response.json(status)
      case '/v1/v2/herdr/integrations/install':
        status = { ...status, runtime: { ...status.runtime!, integrations: [{ ...status.runtime!.integrations[0]!, state: 'current' }] } }
        return Response.json(status)
      default: assert.fail(path)
    }
  } })
  const flush = () => act(async () => { await delay(35) })
  const text = () => window.document.body.textContent ?? ''
  async function click(label: string) {
    const button = [...window.document.querySelectorAll('button')].find((node) => node.textContent?.trim() === label || node.getAttribute('aria-label') === label)
    assert.ok(button, label)
    await act(() => button.click())
    await flush()
    assert.match(text(), /本机未检测到可用的 Coding CLI/)
  }
  await act(() => root.render(createElement(QueryClientProvider, { client }, createElement(HerdrSettingsPanel, { api, onOpenSkills() {} }))))
  await flush()
  assert.doesNotMatch(text(), /等待选择更新选项|<img src=x onerror/)
  assert.equal(window.document.querySelector('section[aria-label="Agent Hook"]'), null)
  await click('安装并启动托管 Herdr')
  assert.deepEqual(calls.at(-1), ['/v1/v2/herdr/runtime/ensure', { installManaged: true }])
  assert.match(text(), /托管.*共享连接.*服务端 0\.9\.5 · 协议 22/s)
  await click('更新 Antigravity Hook')
  assert.deepEqual(calls.at(-1), ['/v1/v2/herdr/integrations/install', { target: 'antigravity_cli' }])
  assert.match(text(), /Antigravity · 已就绪/)
  assert.equal(window.document.querySelector('section[aria-label="终端故障"], [aria-label="发到终端的文本"]'), null)
  assert.doesNotMatch(text(), /后台监听与 Worktree 运维|强制清理|自动通过启动弹窗|等待选择更新选项|定位终端/)
})


test('Neither sidebar layout offers an incident shortcut when a worker is blocked', async (context) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { Sidebar } = await import('../src/components/Sidebar.js')
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => { await act(() => root.unmount()); dom.restore() })
  const timestamp = '2026-12-09T00:00:00Z'
  for (const collapsed of [true, false]) {
    await act(() => root.render(createElement(Sidebar, {
      collapsed, layoutState: 'mainOnly', activeMiniAppId: null, miniApps: [], connectionTone: 'active', connectionLabel: '已连接',
      onSelectMain() {}, onSelectMiniApp() {}, onOpenSettings() {},
      liveActivity: {
        activeWatches: [], pendingAttentionCount: 0, runningSchedules: [], proactivePaused: false, generatedAt: timestamp,
      },
    })))
    assert.doesNotMatch(window.document.body.innerHTML, /Herdr 工位故障/)
  }
})
