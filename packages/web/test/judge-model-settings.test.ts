import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createApiClient } from '../src/services/api.js'
import { createConversationNotifications } from '../src/services/conversationNotifications.js'
import { mountDom } from './workspace-dom.js'

test('Settings › 模型 contains judge card, saves explicit/follow source, tests samples and displays degraded status', async (t) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog } = await import('../src/components/SettingsDialog.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  t.after(async () => { await act(() => root.unmount()); client.clear(); dom.restore() })
  const calls: { path: string; method: string; body: any }[] = []
  let judge: null | { provider: string; modelId: string; kind: string } = null
  let degraded = false
  let config = { dailyQuota: 3, dailyTokenCap: 100_000, arrivalHour: 10, wrapHour: 18, prepDailyCap: 0,
    moments: Object.fromEntries(['arrival', 'shift', 'ps', 'wrap'].map((key) => [key, { work: true, personal: true }])),
    mutedUntil: null, silentProbes: { gh_pr: true, jira: true, git_ref: true, calendar: true },
    judgeDailyCostCapUsd: 1, interruptLevel: 'normal' }
  const api = createApiClient({ getToken: () => 'f'.repeat(64), fetchImpl: async (input, init) => {
    const path = new URL(String(input), 'http://fixture.test').pathname
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
    if (path === '/v1/system/brain-model') return json({
      models: [{ provider: 'local', id: 'fast', name: '快速模型', reasoning: false, strengths: [], recommendedFor: '判断' }],
      brainConfig: { provider: null, modelId: null, thinkingLevel: null, updatedAt: null },
      effectiveBrainModel: { provider: 'local', modelId: 'main', thinkingLevel: null, source: 'pi_global_default' },
    })
    if (path === '/v1/system/judge-model') {
      if (method === 'PUT') { judge = body.judge; return json(body) }
      return json({ judge, phrase: null, classifierModels: [{ provider: 'pi', modelId: 'classifier' }],
        status: { state: degraded ? 'degraded' : 'normal', degraded, reason: degraded ? '专用模型暂不可用' : null,
          since: degraded ? '2026-12-09T10:00:00.000Z' : null, callsToday: 3, costTodayUsd: 0.012, averageLatencyMs: 42 } })
    }
    if (path === '/v1/attention/config') {
      if (method === 'PUT') config = { ...config, ...body }
      return json(config)
    }
    if (path === '/v1/attention/judge/test') return json({ results: body?.mode === 'recent' ? [
      { sample: '接口确认消息', verdict: 'fact', summary: '同事发来了接口确认。', latencyMs: 15, costUsd: 0.003 },
    ] : [
      { sample: '请审核变更', verdict: 'intake', summary: '同事等你审核变更。', latencyMs: 40, costUsd: 0.001 },
      { sample: '无关闲聊', verdict: 'ignore', summary: '无需处理。', latencyMs: 30, costUsd: 0.001 },
      { sample: '线上故障', verdict: 'notify_urgent', summary: '请立即确认回滚。', latencyMs: 50, costUsd: 0.001 },
    ] })
    return json({})
  } })
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(SettingsDialog, {
    open: true, activeTab: 'model', api, hasToken: true, connectionState: 'connected', cursorSeq: null,
    notifications: createConversationNotifications({ api, getToken: () => 'f'.repeat(64) } as never),
    onOpenChange() {}, onSelectTab() {}, onUpdateToken() {}, onClearToken() {}, onForceResync() {},
  }))))
  const settle = async () => { await act(async () => { await delay(50) }) }
  await settle()
  const card = window.document.querySelector('[data-testid="judge-model-card"]')!
  const brain = window.document.querySelector('[data-testid="brain-model-config-card"]')!
  assert.ok(card)
  assert.ok(brain.compareDocumentPosition(card) & window.Node.DOCUMENT_POSITION_FOLLOWING)
  assert.match(card.textContent!, /决策模型/)
  assert.match(card.textContent!, /跟随秘书模型/)
  assert.match(card.textContent!, /今日 3 次/)
  assert.match(card.textContent!, /\$0.0120/)
  const select = async (label: string, value: string) => {
    const element = card.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement
    await act(() => { element.value = value; element.dispatchEvent(new window.Event('change', { bubbles: true })) })
  }
  const click = async (label: string) => {
    const button = [...card.querySelectorAll('button')].find((item) => item.textContent === label)!
    assert.ok(button)
    await act(() => button.click())
    await settle()
  }
  await select('决策模型来源', 'chat')
  await select('快速对话模型', JSON.stringify(['local', 'fast']))
  await select('提醒松紧', 'quiet')
  await click('保存决策模型')
  assert.deepEqual(calls.find((call) => call.path === '/v1/system/judge-model' && call.method === 'PUT')!.body,
    { judge: { provider: 'local', modelId: 'fast', kind: 'chat' }, phrase: null })
  assert.equal(config.interruptLevel, 'quiet')
  await click('试判 3 条样例')
  assert.equal(card.querySelectorAll('ol li').length, 3)
  assert.match(card.textContent!, /请立即确认回滚/)
  await select('决策模型来源', 'classifier')
  assert.match(card.textContent!, /pi \/ classifier/)
  await select('专用分类器', JSON.stringify(['pi', 'classifier']))
  await click('保存决策模型')
  assert.deepEqual(judge, { provider: 'pi', modelId: 'classifier', kind: 'classifier' })
  await click('用最近 10 条真实消息试判')
  assert.deepEqual(calls.filter(({ path }) => path === '/v1/attention/judge/test').at(-1)?.body, { mode: 'recent' })
  assert.equal(card.querySelectorAll('ol li').length, 1)
  assert.match(card.textContent!, /同事发来了接口确认。.*15 ms.*\$0\.0030/s)
  await select('决策模型来源', 'follow')
  await click('保存决策模型')
  assert.equal(judge, null)
  degraded = true
  await act(async () => { await client.invalidateQueries({ queryKey: ['judge-model'] }) })
  await settle()
  assert.match(card.textContent!, /已临时回退/)
  assert.match(card.textContent!, /专用模型暂不可用/)
  assert.match(card.textContent!, /起始时间/)
  assert.ok(!window.document.querySelector('[role="tab"]')?.textContent?.includes('决策模型'), 'no new settings tab')
})

test('judge settings wait for attention config and preserve the unavailable selected model', async (t) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { JudgeModelCard } = await import('../src/components/JudgeModelCard.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const configReady = Promise.withResolvers<void>()
  t.after(async () => { configReady.resolve(); await act(() => root.unmount()); client.clear(); dom.restore() })
  const writes: unknown[] = []
  const judge = { provider: 'local', modelId: 'retired', kind: 'chat' }
  const config = { dailyQuota: 3, dailyTokenCap: 100_000, arrivalHour: 10, wrapHour: 18, prepDailyCap: 0,
    moments: Object.fromEntries(['arrival', 'shift', 'ps', 'wrap'].map((key) => [key, { work: true, personal: true }])),
    mutedUntil: null, silentProbes: { gh_pr: true, jira: true, git_ref: true, calendar: true },
    judgeDailyCostCapUsd: 2.5, interruptLevel: 'eager' }
  const api = createApiClient({ getToken: () => 'f'.repeat(64), fetchImpl: async (input, init) => {
    const path = new URL(String(input), 'http://fixture.test').pathname
    if (init?.method === 'PUT') writes.push(JSON.parse(String(init.body)))
    if (path === '/v1/system/judge-model') return Response.json(init?.method === 'PUT' ? { judge, phrase: null } : {
      judge, phrase: null, classifierModels: [], status: { state: 'degraded', degraded: true, reason: '已退役', since: null,
        callsToday: 0, averageLatencyMs: 0, costTodayUsd: 0 },
    })
    await configReady.promise
    return Response.json(config)
  } })
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(JudgeModelCard, { api, enabled: true, models: [] }))))
  await act(async () => { await delay(50) })
  const select = window.document.querySelector<HTMLSelectElement>('[aria-label="快速对话模型"]')!
  const save = [...window.document.querySelectorAll('button')].find(({ textContent }) => textContent === '保存决策模型')!
  assert.equal(select.value, JSON.stringify(['local', 'retired']))
  assert.match(select.selectedOptions[0]!.text, /local \/ retired（当前不可用）/)
  assert.equal(save.disabled, true)
  await act(() => save.click())
  assert.deepEqual(writes, [])
  await act(async () => { configReady.resolve(); await delay(50) })
  assert.equal(save.disabled, false)
  await act(async () => { save.click(); await delay(50) })
  assert.deepEqual(writes, [{ judge, phrase: null }, { judgeDailyCostCapUsd: 2.5, interruptLevel: 'eager' }])
})

test('judge card uses Light/Dark theme tokens; entire web source remains zero Emoji', async () => {
  const card = await readFile(new URL('../src/components/JudgeModelCard.tsx', import.meta.url), 'utf8')
  assert.match(card, /--damiao-surface-card/)
  assert.match(card, /--damiao-text-primary/)
  assert.doesNotMatch(card, /(?:bg|text|border)-(?:white|black|zinc|gray)-/)
  const walk = async (directory: string): Promise<string[]> => (await Promise.all(
    (await readdir(directory, { withFileTypes: true })).map((entry) => entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)]),
  )).flat()
  const files = await walk(new URL('../src', import.meta.url).pathname)
  for (const file of files.filter((path) => /\.(?:ts|tsx|css)$/.test(path))) {
    assert.doesNotMatch(await readFile(file, 'utf8'), /\p{Extended_Pictographic}/u, file)
  }
})
