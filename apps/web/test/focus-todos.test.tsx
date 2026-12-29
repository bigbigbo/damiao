import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { MessageId, type ProactiveState, type ProactiveTodo } from '@damiao/contracts'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, type ReactNode } from 'react'
import { createApiClient, type ApiClient } from '../src/services/api.js'
import { mountDom } from './workspace-dom.js'

const updatedAt = '2026-12-29T06:00:00.000Z'
const preferences: ProactiveState['preferences'] = {
  enabled: true, muted: false, engine: 'auto', dailyUsdCap: 0.25, windowHours: 48,
  dailyMessages: 3, excludedSources: [], rules: [],
}

function todo(id: string, title: string, fields: Partial<ProactiveTodo> = {}): ProactiveTodo {
  return {
    id, legacyRef: null, title, subject: `manual:${id}`, intentKey: 'todo', materialKey: 'initial',
    origin: 'explicit', state: 'open', owner: 'assistant', completion: 'manual', reportRequired: false,
    dueAt: null, snoozedUntil: null, fadeAt: null, closedAt: null, closeReason: null, version: 1,
    createdAt: updatedAt, updatedAt, ...fields,
  }
}

function fakeApi(fetchImpl: typeof fetch): ApiClient {
  return createApiClient({ getToken: () => 'fixture', fetchImpl })
}

function requestUrl(input: RequestInfo | URL) {
  return new URL(String(input), 'https://workspace.test')
}

async function mount(t: TestContext) {
  const { window, restore } = mountDom()
  const [{ createRoot }, { FocusView }] = await Promise.all([
    import('react-dom/client'), import('../src/components/FocusView.js'),
  ])
  const root = createRoot(window.document.getElementById('root')!)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const flush = () => act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)))
  t.after(async () => {
    await act(() => client.cancelQueries())
    await flush()
    await act(() => root.unmount())
    client.clear()
    restore()
  })
  const query = <E extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<E>(selector)
  async function until(condition: () => boolean, label: string) {
    for (let i = 0; i < 100; i++) {
      if (condition()) return
      await flush()
    }
    assert.fail(label)
  }
  const button = (label: string, scope: ParentNode = window.document) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === label)
  const item = (title: string) => [...window.document.querySelectorAll('[data-testid="focus-view"] aside li')]
    .find((entry) => entry.querySelector('p')?.textContent === title)
  return {
    window, query, until, button, item,
    render: (content: ReactNode) => act(() => root.render(<QueryClientProvider client={client}>{content}</QueryClientProvider>)),
    click: (target: HTMLElement) => act(async () => { target.click() }),
    FocusView,
  }
}

test('FocusView lists multiple open todos with time, jumps to the origin message and completes with pending state', async (t) => {
  const ui = await mount(t)
  let todos: ProactiveTodo[] = [
    todo('todo-1', '核对发布清单', { originMessageId: MessageId.make('message-origin-1') }),
    todo('todo-2', '整理回归结果', { updatedAt: '2026-12-29T05:00:00.000Z' }),
  ]
  const patches: Array<{ id: string; body: unknown }> = []
  const pending = Promise.withResolvers<void>()
  const jumped: MessageId[] = []
  const api = fakeApi(async (input, init = {}) => {
    const url = requestUrl(input)
    if (url.pathname === '/v1/proactive/state') {
      return Response.json({ todos, focus: null, facts: [], preferences })
    }
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    const match = /^\/v1\/proactive\/todos\/([^/]+)$/.exec(url.pathname)
    if (match && init.method === 'PATCH') {
      const id = decodeURIComponent(match[1]!)
      const body = JSON.parse(String(init.body)) as { state?: ProactiveTodo['state']; version: number }
      patches.push({ id, body })
      await pending.promise
      const current = todos.find((entry) => entry.id === id)!
      const updated: ProactiveTodo = {
        ...current, ...body, version: current.version + 1, closedAt: updatedAt, closeReason: 'manual',
      }
      todos = todos.map((entry) => entry.id === id ? updated : entry)
      return Response.json(updated)
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  })
  await ui.render(<ui.FocusView api={api} brief={[]} onJumpToMessage={(messageId) => jumped.push(messageId)} />)
  await ui.until(() => Boolean(ui.query('[aria-label="2 项开放待办"]')), '两条开放待办应渲染')
  const first = ui.item('核对发布清单')!
  const second = ui.item('整理回归结果')!
  assert.equal(first.querySelector('time')?.getAttribute('datetime'), updatedAt)
  assert.equal(second.querySelector('time')?.getAttribute('datetime'), '2026-12-29T05:00:00.000Z')
  assert.ok(ui.button('回原消息', first))
  assert.equal(ui.button('回原消息', second), undefined)
  await ui.click(ui.button('回原消息', first)!)
  assert.deepEqual(jumped, [MessageId.make('message-origin-1')])

  await ui.click(ui.button('完成', first)!)
  await ui.until(() => patches.length === 1, '完成按钮应调用 PATCH')
  await ui.until(() => Boolean(ui.button('完成', first)?.disabled && ui.button('搁置', first)?.disabled), '更新期间按钮应禁用')
  pending.resolve()
  await ui.until(() => Boolean(ui.query('[aria-label="1 项开放待办"]')), '完成后开放数量应减少')
  assert.deepEqual(patches, [{ id: 'todo-1', body: { version: 1, state: 'done' } }])
  assert.equal(ui.item('核对发布清单'), undefined)
})

test('FocusView shelves an open todo and surfaces update errors with re-enabled controls', async (t) => {
  const ui = await mount(t)
  let todos: ProactiveTodo[] = [
    todo('todo-1', '核对发布清单'),
    todo('todo-2', '整理回归结果'),
  ]
  const patches: Array<{ id: string; body: unknown }> = []
  const api = fakeApi(async (input, init = {}) => {
    const url = requestUrl(input)
    if (url.pathname === '/v1/proactive/state') {
      return Response.json({ todos, focus: null, facts: [], preferences })
    }
    if (url.pathname === '/v1/proactive/feeds') return Response.json({ feeds: [], nextBefore: null })
    const match = /^\/v1\/proactive\/todos\/([^/]+)$/.exec(url.pathname)
    if (match && init.method === 'PATCH') {
      const id = decodeURIComponent(match[1]!)
      const body = JSON.parse(String(init.body)) as { state?: ProactiveTodo['state']; version: number; reviewNote?: string }
      patches.push({ id, body })
      if (id === 'todo-2') return Response.json({ error: 'Conflict' }, { status: 409 })
      const current = todos.find((entry) => entry.id === id)!
      const updated: ProactiveTodo = {
        ...current, ...body, version: current.version + 1, closedAt: updatedAt, closeReason: 'reviewed',
        ...(body.reviewNote ? { reviewNote: body.reviewNote } : {}),
      }
      todos = todos.map((entry) => entry.id === id ? updated : entry)
      return Response.json(updated)
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  })
  await ui.render(<ui.FocusView api={api} brief={[]} />)
  await ui.until(() => Boolean(ui.query('[aria-label="2 项开放待办"]')), '两条开放待办应渲染')
  await ui.click(ui.button('搁置', ui.item('核对发布清单')!)!)
  await ui.until(() => Boolean(ui.query('[aria-label="1 项开放待办"]')), '搁置后开放数量应减少')
  assert.deepEqual(patches[0], {
    id: 'todo-1', body: { version: 1, state: 'faded', reviewNote: '用户手动搁置' },
  })

  await ui.click(ui.button('搁置', ui.item('整理回归结果')!)!)
  await ui.until(() => Boolean(ui.query('[role="alert"]')), '搁置失败应显示错误')
  assert.match(ui.query('[role="alert"]')?.textContent ?? '', /未能搁置待办/)
  assert.equal(ui.button('完成', ui.item('整理回归结果')!)?.disabled, false)
  assert.equal(ui.button('搁置', ui.item('整理回归结果')!)?.disabled, false)
  assert.deepEqual(patches[1], {
    id: 'todo-2', body: { version: 1, state: 'faded', reviewNote: '用户手动搁置' },
  })
})
