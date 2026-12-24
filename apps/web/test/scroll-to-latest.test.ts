import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, MessageId, ThreadId, type Message, type Thread } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Effect } from 'effect'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { MainTimeline } from '../src/components/MainTimeline.js'
import { ScrollToLatestButton } from '../src/components/ScrollToLatestButton.js'
import { ThreadPanel } from '../src/components/ThreadPanel.js'
import type { ApiClient } from '../src/services/api.js'
import { mountDom } from './workspace-dom.js'

const stamp = '2026-12-15T10:00:00.000Z'

test('SSR keeps the glass jump button accessible without a browser', () => {
  const render = (visible: boolean) => renderToStaticMarkup(createElement(ScrollToLatestButton, {
    visible, unreadCount: 2, onClick() {},
  }))
  assert.equal(render(false), '')
  const markup = render(true)
  assert.match(markup, /<button[^>]+aria-label="滚动到最新消息，有 2 条新消息"/)
  assert.match(markup, /data-testid="scroll-to-latest-button"/)
})

function makeMessage(seq: number, role: Message['role'] = 'assistant', threadId: ThreadId | null = null): Message {
  return {
    id: MessageId.make(`msg-${threadId ?? 'main'}-${seq}`),
    seq: EventSeq.make(seq),
    threadId,
    role,
    content: `消息 ${seq}`,
    refs: [],
    version: 1,
    createdAt: stamp,
  }
}

function attachScrollMetrics(element: HTMLElement, initial: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  let { scrollHeight, clientHeight, scrollTop } = initial
  const scrollCalls: Array<{ top: number; behavior: ScrollBehavior | undefined }> = []

  Object.defineProperties(element, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, get: () => clientHeight },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    },
  })

  element.scrollTo = ((arg: ScrollToOptions | number) => {
    if (typeof arg === 'number') {
      scrollTop = arg
      scrollCalls.push({ top: arg, behavior: undefined })
      return
    }
    const top = arg.top ?? scrollTop
    scrollCalls.push({ top, behavior: arg.behavior })
    scrollTop = top
  }) as HTMLElement['scrollTo']

  return {
    scrollCalls,
    setScrollTop(value: number) {
      scrollTop = value
      element.dispatchEvent(new window.Event('scroll'))
    },
    setScrollHeight(value: number) {
      scrollHeight = value
    },
  }
}

test('MainTimeline shows scroll-to-latest button when scrolled up, tracks unread messages without yanking, and jumps back smoothly', async (context) => {
  const { restore, window } = mountDom()
  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  context.after(() => {
    act(() => root.unmount())
    restore()
  })

  const initialMessages = [makeMessage(1, 'user'), makeMessage(2, 'assistant')]

  const renderTimeline = (messages: ReadonlyArray<Message>) => {
    act(() => {
      root.render(createElement(MainTimeline, {
        messages,
        pendingDecisions: [],
        streamingDrafts: [],
        hasOlderMessages: false,
        isFetchingOlder: false,
        isLoading: false,
        onLoadOlder: () => {},
        onOpenThreadById: () => {},
        onSendMessage: async () => {},
        onAnswerDecision: async () => {},
      }))
    })
  }

  renderTimeline(initialMessages)

  const scrollEl = container.querySelector<HTMLElement>('[data-testid="main-timeline-scroll"]')
  assert.ok(scrollEl, 'expected main timeline scroll container')

  const metrics = attachScrollMetrics(scrollEl, { scrollHeight: 2400, clientHeight: 600, scrollTop: 1800 })
  assert.equal(container.querySelector('[data-testid="scroll-to-latest-button"]'), null)

  // Scrolling slightly up within threshold keeps the button hidden.
  act(() => metrics.setScrollTop(1700))
  assert.equal(container.querySelector('[data-testid="scroll-to-latest-button"]'), null)

  // Scrolling far up reveals the button.
  act(() => metrics.setScrollTop(400))
  const button = container.querySelector<HTMLButtonElement>('[data-testid="scroll-to-latest-button"]')
  assert.ok(button, 'expected scroll-to-latest button after scrolling up')
  assert.match(button.textContent ?? '', /回到最新/)

  // New assistant message arriving while scrolled up should NOT yank the user down; it updates the badge instead.
  const callsBeforeNewReply = metrics.scrollCalls.length
  renderTimeline([...initialMessages, makeMessage(3, 'assistant')])
  assert.equal(metrics.scrollCalls.length, callsBeforeNewReply, 'should not auto-scroll while user is reading history')
  assert.match(container.querySelector('[data-testid="scroll-to-latest-button"]')?.textContent ?? '', /1 条新消息/)

  // Another assistant message increments the unread count.
  renderTimeline([...initialMessages, makeMessage(3, 'assistant'), makeMessage(4, 'assistant')])
  assert.match(container.querySelector('[data-testid="scroll-to-latest-button"]')?.textContent ?? '', /2 条新消息/)

  // Clicking the button scrolls to the latest message and hides the button without flickering during smooth scroll.
  const jumpButton = container.querySelector<HTMLButtonElement>('[data-testid="scroll-to-latest-button"]')!
  act(() => jumpButton.click())
  assert.equal(metrics.scrollCalls.at(-1)?.top, 2400)
  assert.equal(metrics.scrollCalls.at(-1)?.behavior, 'smooth')
  assert.equal(container.querySelector('[data-testid="scroll-to-latest-button"]'), null)

  // Scrolling up again and then sending a user message auto-scrolls to latest.
  act(() => metrics.setScrollTop(300))
  assert.ok(container.querySelector('[data-testid="scroll-to-latest-button"]'))
  renderTimeline([...initialMessages, makeMessage(3, 'assistant'), makeMessage(4, 'assistant'), makeMessage(5, 'user')])
  assert.equal(metrics.scrollCalls.at(-1)?.top, 2400)
  assert.equal(container.querySelector('[data-testid="scroll-to-latest-button"]'), null)
})

test('ThreadPanel supports scroll-to-latest and respects prefers-reduced-motion', async (context) => {
  const { restore, window } = mountDom()

  const reduced = Object.assign(new window.EventTarget(), { matches: true })
  window.matchMedia = () => reduced

  const threadId = ThreadId.make('side-scroll-test')
  const thread: Thread = {
    id: threadId,
    title: '滚动测试旁聊',
    summary: null,
    status: 'open',
    version: 1,
    updatedAt: stamp,
  }
  const messages = [
    makeMessage(1, 'user', threadId),
    makeMessage(2, 'assistant', threadId),
  ]

  const api = {
    getThread: () => Effect.succeed({ thread, messages, nextBefore: null, readReceipts: [] }),
    listAssets: () => Effect.succeed({ items: [] }),
    replyThread: () => Effect.succeed({ message: makeMessage(3, 'user', threadId), thread }),
    uploadImage: async () => ({ id: 'img-1', path: '/tmp/a.png', url: '/a.png', mimeType: 'image/png', size: 1 }),
  } as unknown as ApiClient

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  context.after(() => {
    act(() => root.unmount())
    restore()
  })

  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ThreadPanel, {
          api,
          threadId,
          pendingDecisions: [],
          streamingDrafts: [],
          onOpenThread: () => {},
          onAnswerDecision: async () => {},
        }),
      ),
    )
    await Promise.resolve()
  })

  const scrollEl = container.querySelector<HTMLElement>('[data-testid="thread-timeline-scroll"]')
  assert.ok(scrollEl, 'expected thread timeline scroll container')

  const metrics = attachScrollMetrics(scrollEl, { scrollHeight: 3000, clientHeight: 700, scrollTop: 2300 })
  assert.equal(container.querySelector('[data-testid="scroll-to-latest-button"]'), null)

  act(() => metrics.setScrollTop(200))
  const jumpButton = container.querySelector<HTMLButtonElement>('[data-testid="scroll-to-latest-button"]')
  assert.ok(jumpButton, 'expected scroll-to-latest button in ThreadPanel')

  act(() => jumpButton.click())
  assert.equal(metrics.scrollCalls.at(-1)?.top, 3000)
  assert.equal(metrics.scrollCalls.at(-1)?.behavior, 'auto')
  assert.equal(container.querySelector('[data-testid="scroll-to-latest-button"]'), null)
})

test('dock height changes keep the bottom pinned without moving readers, even when a tall dock collapses', (context) => {
  const { restore, window } = mountDom()
  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  context.after(() => {
    act(() => root.unmount())
    restore()
  })

  const observed = new Set<Element>()
  let resize = () => {}
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) { resize = () => callback([], this) }
    observe(element: Element) { observed.add(element) }
    unobserve(element: Element) { observed.delete(element) }
    disconnect() { observed.clear() }
  }

  act(() => root.render(createElement(MainTimeline, {
    messages: [],
    pendingDecisions: [],
    streamingDrafts: [],
    hasOlderMessages: false,
    isFetchingOlder: false,
    isLoading: false,
    onLoadOlder() {},
    onOpenThreadById() {},
    async onSendMessage() {},
    async onAnswerDecision() {},
  })))
  const scroll = container.querySelector<HTMLElement>('.damiao-timeline-scroll')!
  const content = container.querySelector<HTMLElement>('.damiao-timeline-content')!
  const dock = container.querySelector<HTMLElement>('.damiao-timeline-dock')!
  assert.deepEqual([...observed], [scroll, content, dock])

  let dockHeight = 100
  let top = 0
  const dockSize = () => scroll.style.getPropertyValue('--damiao-dock-size')
  const maxTop = () => 1000 + Number.parseFloat(scroll.style.getPropertyValue('--damiao-dock-reserve') || dockSize())
  Object.defineProperties(dock, { offsetHeight: { get: () => dockHeight } })
  Object.defineProperties(scroll, {
    offsetWidth: { value: 808 },
    clientWidth: { value: 800 },
    clientHeight: { value: 500 },
    scrollHeight: { get: () => maxTop() + 500 },
    scrollTop: { get: () => (top = Math.min(top, maxTop())), set: (value: number) => { top = Math.min(value, maxTop()) } },
  })
  const changeHeight = (height: number) => {
    dockHeight = height
    act(resize)
    assert.equal(dockSize(), `${height}px`)
  }
  const scrollTo = (position: number) => act(() => {
    scroll.scrollTop = position
    scroll.dispatchEvent(new window.Event('scroll'))
  })
  const jumpButton = () => container.querySelector('[data-testid="scroll-to-latest-button"]')

  changeHeight(100)
  assert.equal(dock.style.getPropertyValue('--damiao-scrollbar-gutter'), '8px')
  scrollTo(maxTop())
  changeHeight(340)
  assert.equal(scroll.scrollTop, 1340)
  assert.equal(jumpButton(), null)

  scrollTo(1175)
  assert.ok(jumpButton())
  changeHeight(100)
  assert.equal(scroll.scrollTop, 1175)
  assert.ok(jumpButton())
  changeHeight(140)
  assert.equal(scroll.scrollTop, 1175)
  assert.ok(jumpButton())

  scrollTo(500)
  assert.equal(scroll.scrollTop, 500)
  assert.equal(maxTop(), 1140)
  scrollTo(maxTop())
  changeHeight(100)
  assert.equal(scroll.scrollTop, 1100)
  assert.equal(jumpButton(), null)
})
