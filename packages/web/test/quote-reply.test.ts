import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, MessageId, ThreadId, type Message } from '@damiao/contracts'
import { JSDOM } from 'jsdom'

test('replies focus the composer, cancel, send a quote, and locate the original within the active stream', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true })
  const { window } = dom
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const oldGlobals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => {
    await act(() => root.unmount())
    window.close()
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const sideId = ThreadId.make('side-608')
  const stamp = '2026-11-24T00:00:00.000Z'
  const original: Message = {
    id: MessageId.make('original'), seq: EventSeq.make(1), threadId: null,
    role: 'assistant', content: '原消息\n完整正文', refs: [{ kind: 'thread', threadId: sideId, title: '缓存策略' }],
    version: 1, createdAt: stamp,
  }
  let messages: Message[] = [original]
  let opened: typeof sideId | null = null
  let failNextSend = true
  const submissions: unknown[] = []
  function render() {
    root.render(createElement(MainTimeline, {
      messages, streamingDrafts: [], brief: [],
      briefingCollapsed: true, isAcknowledgingBrief: false, pendingDecisions: [],
      hasOlderMessages: false, isFetchingOlder: false, isLoading: false,
      onLoadOlder() {}, onCollapseBriefing() {}, onExpandBriefing() {}, onOpenPending() {},
      onOpenThreadById(id) { opened = id },
      async onAnswerDecision() {},
      async onSendMessage(payload) {
        if (failNextSend) {
          failNextSend = false
          throw new Error('send failed')
        }
        submissions.push(payload)
        const id = MessageId.make('reply')
        messages = [...messages, { ...original, id, seq: EventSeq.make(2), role: 'user', content: payload.content, refs: payload.quote ? [payload.quote] : [] }]
        render()
        return id
      },
    }))
  }
  const find = <Element extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<Element>(selector)!
  const preview = () => find('[data-testid="composer-quote"]')
  const click = (selector: string) => act(async () => { find(selector).click() })
  const select = () => click('[data-testid="message-reply-original"]')
  await act(render)
  assert.equal(find('[data-testid^="message-start-sidechat"]'), null)
  const shortcut = find('[data-testid="message-open-thread-original"]')
  assert.equal(shortcut.textContent, '进入旁聊：缓存策略')
  await act(() => shortcut.click())
  assert.equal(opened, sideId)
  await select()
  const input = find<HTMLTextAreaElement>('#main-composer-input')
  assert.equal(window.document.activeElement, input)
  assert.match(preview().textContent, /回复 Damiao原消息 完整正文/)
  assert.equal(preview().closest('[data-testid="main-composer"]')?.contains(input), true)
  await act(() => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.equal(preview(), null)
  await select()
  await click('[aria-label="取消引用"]')
  assert.equal(preview(), null)
  await select()
  await act(render)
  assert.ok(preview())
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '我的跟进')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click('[aria-label="发送消息"]')
  assert.ok(preview())
  await click('[aria-label="发送消息"]')
  assert.deepEqual(submissions, [{ content: '我的跟进', quote: {
    kind: 'quote', messageId: original.id, role: 'assistant', excerpt: '原消息 完整正文',
  } }])
  assert.equal(preview(), null)
  await click('[data-testid="message-reply-reply"]')
  assert.match(preview().textContent, /回复 你/)
  const target = find('#message-original')
  const scroll = context.mock.fn()
  const highlight = context.mock.fn()
  Object.assign(target, { scrollIntoView: scroll, animate: highlight })
  await click('[data-testid="message-quote-reply"]')
  assert.deepEqual(scroll.mock.calls[0]?.arguments, [{ behavior: 'smooth', block: 'center' }])
  assert.equal(highlight.mock.callCount(), 1)
  messages = messages.filter(({ id }) => id !== original.id)
  await act(render)
  await click('[data-testid="message-quote-reply"]')
  assert.equal(scroll.mock.callCount(), 1)

  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { ThreadPanel } = await import('../src/components/ThreadPanel.js')
  const { queryKeys } = await import('../src/queries/keys.js')
  const { createApiClient } = await import('../src/services/api.js')
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity }, mutations: { gcTime: Infinity } } })
  context.after(() => queryClient.clear())
  const sideOriginal = { ...original, threadId: sideId, refs: [] }
  const sideThread = { id: sideId, title: '旁聊', summary: null, status: 'open', version: 2, updatedAt: stamp }
  queryClient.setQueryData(queryKeys.thread(sideId), {
    pages: [{ thread: sideThread, messages: [sideOriginal], nextBefore: null }], pageParams: [undefined],
  })
  const sideRequests: unknown[] = []
  const api = createApiClient({
    getToken: () => 'token',
    fetchImpl: async (url, init) => {
      assert.match(String(url), new RegExp(`/v1/threads/${sideId}/messages$`))
      assert.equal(init?.method, 'POST')
      const payload = JSON.parse(String(init?.body))
      sideRequests.push(payload)
      return Response.json({
        threadVersion: 3,
        message: { ...sideOriginal, id: 'side-reply', seq: 2, role: 'user', content: payload.content, refs: payload.refs },
      })
    },
  })
  function renderThread(threadId: typeof sideId) {
    root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ThreadPanel, {
      api, threadId, pendingDecisions: [], streamingDrafts: [],
      onOpenThread() {}, async onAnswerDecision() {},
    })))
  }
  await act(async () => renderThread(sideId))
  await select()
  const sideInput = find<HTMLTextAreaElement>('#thread-composer-input')
  assert.equal(window.document.activeElement, sideInput)
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(sideInput, '旁聊跟进')
    sideInput.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click('[aria-label="发送消息"]')
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  assert.deepEqual(sideRequests.map(({ content, expectedVersion, refs }) => ({ content, expectedVersion, refs })), [{
    content: '旁聊跟进', expectedVersion: 2,
    refs: [{ kind: 'quote', messageId: original.id, role: 'assistant', excerpt: '原消息 完整正文' }],
  }])
  assert.equal(preview(), null)
  const sideQuote = find('[data-testid="message-quote-side-reply"]')
  assert.match(sideQuote.textContent, /原消息 完整正文/)
  assert.ok(sideQuote.classList.contains('damiao-user-quote'))

  const otherThreadId = ThreadId.make('other-side-608')
  queryClient.setQueryData(queryKeys.thread(otherThreadId), {
    pages: [{ thread: { ...sideThread, id: otherThreadId }, messages: [], nextBefore: null }], pageParams: [undefined],
  })
  await select()
  assert.ok(preview())
  await act(async () => renderThread(otherThreadId))
  assert.equal(preview(), null)
  await act(async () => renderThread(sideId))
  assert.equal(preview(), null)
})
