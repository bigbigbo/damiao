import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ProactivePresenceInput, ProactiveRunsPayload } from '@damiao/contracts'
import { createApiClient } from '../src/services/api.js'
import { mountDom } from './workspace-dom.js'

test('a running composer keeps keyboard focus and clears each submitted draft without waiting for inference', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { Composer } = await import('../src/components/Composer.js')
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => { await act(() => root.unmount()); restore() })

  const firstPost = Promise.withResolvers<void>()
  const sent: string[] = []
  await act(() => root.render(createElement(Composer, {
    placeholder: 'Message', testId: 'running-composer', isRunning: true,
    async onSubmit({ content }) {
      sent.push(content)
      if (sent.length === 1) await firstPost.promise
      if (sent.length === 3) throw new Error('Offline')
    },
  })))
  const input = window.document.querySelector<HTMLTextAreaElement>('#running-composer-input')!
  assert.match(window.document.querySelector('[data-testid="running-composer"]')?.textContent ?? '', /Enter 发送并排队/)
  const send = async (value: string) => {
    await act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  }
  await act(() => input.focus())
  await send('B')
  assert.equal(input.value, '')
  assert.equal(input.disabled, false)
  assert.equal(window.document.activeElement, input)
  await act(async () => firstPost.resolve())
  await send('C')
  assert.deepEqual(sent, ['B', 'C'])
  assert.equal(input.value, '')
  assert.equal(window.document.activeElement, input)
  await send('D')
  assert.equal(input.value, 'D', 'A failed HTTP write restores the unsent draft')
})

test('main composer reports anonymous typing, renews IME without activity, and never replays after reconnect', async (context) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const { useProactivePresence } = await import('../src/hooks/useProactivePresence.js')
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => { await act(() => root.unmount()); dom.restore() })
  context.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-12-17T06:00:00.000Z') })

  const reports: ProactivePresenceInput[] = []
  const signals: AbortSignal[] = []
  const submissions: string[] = []
  const api = createApiClient({
    getToken: () => 'f'.repeat(64),
    fetchImpl: async (url, init) => {
      assert.match(String(url), /\/v1\/proactive\/presence$/)
      assert.equal(init?.method, 'POST')
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${'f'.repeat(64)}`)
      assert.ok(init?.signal)
      signals.push(init.signal)
      reports.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true })
    },
  })

  function Main({ connected }: { connected: boolean }) {
    const presence = useProactivePresence(api, connected)
    return createElement(MainTimeline, {
      presence, messages: [], pendingDecisions: [], streamingDrafts: [], hasOlderMessages: false, isFetchingOlder: false,
      isLoading: false, onLoadOlder() {}, onOpenThreadById() {}, async onAnswerDecision() {},
      async onSendMessage({ content }) { submissions.push(content) },
    })
  }
  const render = (connected: boolean) => act(() => root.render(createElement(Main, { connected })))
  await render(true)
  const input = window.document.querySelector<HTMLTextAreaElement>('#main-composer-input')!
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const compose = (type: 'compositionstart' | 'compositionend') => act(() => {
    input.dispatchEvent(new window.CompositionEvent(type, { bubbles: true, data: '秘密' }))
  })
  const enter = () => act(async () => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const tick = (ms: number) => act(() => { context.mock.timers.tick(ms) })

  await act(() => input.focus())
  await tick(16_000)
  assert.deepEqual(reports, [])
  await edit('私密草稿')
  const windowId = reports[0]?.windowId
  assert.ok(windowId)
  assert.deepEqual(reports, [{ windowId, seq: 1, composing: true, interacted: true }])
  await tick(16_000)
  assert.equal(reports.length, 1, 'a focused, unchanged draft does not renew or report activity')

  await compose('compositionstart')
  await enter()
  assert.deepEqual(submissions, [], 'an IME-confirming Enter does not submit even without native isComposing')
  await tick(5_000)
  assert.deepEqual(reports.slice(1), [
    { windowId, seq: 2, composing: true, interacted: true },
    { windowId, seq: 3, composing: true, interacted: false },
  ])
  await render(false)
  assert.ok(signals.every((signal) => signal.aborted))
  await tick(10_000)
  await edit('断线期间的输入')
  await render(true)
  await tick(10_000)
  assert.equal(reports.length, 3)

  await compose('compositionend')
  await enter()
  assert.deepEqual(submissions, ['断线期间的输入'])
  assert.deepEqual(reports.slice(3), [
    { windowId, seq: 4, composing: true, interacted: true },
    { windowId, seq: 5, composing: false, interacted: false },
  ])
})

test('proactive settings fetch authenticated diagnostics and recover without blocking preferences', async (context) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { ProactiveSettings } = await import('../src/components/ProactiveSettings.js')
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  context.after(async () => { await act(() => root.unmount()); client.clear(); dom.restore() })

  const startedAt = '2026-12-17T06:00:00.000Z'
  const diagnostics: ProactiveRunsPayload = {
    engine: 'jev', dayKey: '2026-12-17', inputTokens: 200, outputTokens: 39, costMicroUsd: 75, sent: 1,
    runs: [{ id: 'run-1', engine: 'jev', status: 'skipped', reason: 'composing', startedAt, finishedAt: null }],
  }
  let diagnosticsRequests = 0
  const api = createApiClient({
    getToken: () => 'a'.repeat(64),
    fetchImpl: async (url, init) => {
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${'a'.repeat(64)}`)
      assert.equal(init?.method, 'GET')
      if (String(url).endsWith('/v1/proactive/state')) {
        return Response.json({ todos: [], facts: [], focus: null, preferences: {
          enabled: true, muted: false, engine: 'auto', dailyUsdCap: 1, dailyMessages: 5, windowHours: 48, excludedSources: [], rules: [],
        } })
      }
      assert.match(String(url), /\/v1\/proactive\/runs$/)
      if (++diagnosticsRequests === 1) return Response.json({ error: 'unavailable' }, { status: 503 })
      return Response.json(diagnostics)
    },
  })
  await act(() => root.render(createElement(QueryClientProvider, { client }, createElement(ProactiveSettings, { api }))))
  await act(async () => { await delay(30) })
  const section = window.document.querySelector('[aria-labelledby="proactive-runs-heading"]')!
  assert.ok(window.document.querySelector('input[type="checkbox"]:checked'))
  assert.match(section.querySelector('[role="alert"]')!.textContent, /暂时读不到/)
  await act(() => section.querySelector('button')!.click())
  await act(async () => { await delay(30) })
  assert.match(section.textContent, /最近运行引擎：Jev.*统计日：2026-12-17/u)
  assert.match(section.textContent, /200 \/ 39.*0\.000075.*已发送：1/u)
  assert.match(section.textContent, /jev · skipped · composing/u)
  assert.equal(section.querySelector('time')?.dateTime, startedAt)
})
