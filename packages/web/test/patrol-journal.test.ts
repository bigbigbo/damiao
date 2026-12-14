import assert from 'node:assert/strict'
import test from 'node:test'
import type { AttentionLogEntry } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { formatPatrolEntry, PatrolJournalSection } from '../src/components/PatrolJournalSection.js'
import { createApiClient } from '../src/services/api.js'
import { mountDom } from './workspace-dom.js'

const createdAt = '2026-12-08T08:00:00.000Z'
const entry: AttentionLogEntry = { id: 'touch_1', createdAt, kind: 'held', title: '核对发布', reason: '今天的提醒次数已经用完。' }

test('patrol journal maps every event to a plain Chinese label', () => {
  const kinds = ['reminded', 'later', 'completed', 'reviewed', 'prepared', 'held'] as const
  assert.deepEqual(kinds.map((kind) => formatPatrolEntry({ ...entry, kind }).label), [
    '已提醒', '放进稍后清单', '已静默办结', '筛选外部动态', '已准备要点', '暂缓打扰',
  ])
})

test('the shared journal fetches only on expansion, including the Live Desk shortcut', async (context) => {
  const dom = mountDom()
  const { window } = dom
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(window.document.getElementById('root')!)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  context.after(async () => {
    await act(() => root.unmount())
    queryClient.clear()
    dom.restore()
  })

  let calls = 0
  let failNext = false
  const api = createApiClient({ getToken: () => 'token', fetchImpl: async (url, init) => {
    assert.equal(new URL(String(url), window.location.href).pathname, '/v1/attention/logs')
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer token')
    calls++
    if (failNext) return Response.json({ error: 'Unavailable' }, { status: 503 })
    return Response.json({ items: [entry] })
  } })
  const render = (expandSignal = 0) => act(() => root.render(createElement(QueryClientProvider, { client: queryClient },
    createElement(PatrolJournalSection, { api, expandSignal }))))
  const toggle = () => window.document.querySelector<HTMLButtonElement>('[data-testid="patrol-journal-toggle"]')!
  await render()
  assert.equal(toggle().getAttribute('aria-expanded'), 'false')
  assert.equal(calls, 0)
  await act(() => toggle().click())
  const findRow = () => window.document.querySelector('[data-testid="patrol-entry-touch_1"]')
  for (let attempt = 0; attempt < 100 && !findRow(); attempt++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
  }
  const row = findRow()
  assert.ok(row, window.document.body.textContent ?? '')
  assert.match(row.textContent!, /暂缓打扰.*核对发布.*今天的提醒次数已经用完/u)
  assert.equal(calls, 1)
  await act(() => toggle().click())
  assert.equal(window.document.querySelector('[data-testid="patrol-entry-touch_1"]'), null)
  await act(() => queryClient.invalidateQueries({ queryKey: ['attention', 'logs'] }))
  assert.equal(calls, 1)
  await render(1)
  assert.equal(toggle().getAttribute('aria-expanded'), 'true')

  failNext = true
  queryClient.removeQueries({ queryKey: ['attention', 'logs'] })
  const refresh = window.document.querySelector<HTMLButtonElement>('[aria-label="刷新巡逻日志"]')!
  await act(() => refresh.click())
  for (let attempt = 0; attempt < 100 && !window.document.querySelector('[data-testid="patrol-journal-section"] [role="alert"]'); attempt++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
  }
  const error = window.document.querySelector('[data-testid="patrol-journal-section"] .my-2\\.5')
  assert.match(error?.textContent ?? '', /暂时读不到巡逻日志/)
})
