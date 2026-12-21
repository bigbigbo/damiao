import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { EventSeq, ThreadId, type AgentEvent } from '@damiao/contracts'
import { JSDOM } from 'jsdom'
import {
  createConversationNotifications,
  NOTIFICATION_PREFS_STORAGE,
} from '../src/services/conversationNotifications.js'
import { threadConversation } from '../src/services/conversationStorage.js'

const side = ThreadId.make('side-review')
const lane = threadConversation(side)
const stamp = '2026-11-27T00:00:00.000Z'

function message(
  seq: number,
  threadId: ThreadId | null,
  preview = '检查结果',
  role = 'assistant',
  entityId = `msg-${seq}`,
): AgentEvent {
  return {
    seq: EventSeq.make(seq), entityId, type: 'message.created', version: 1, createdAt: stamp,
    summary: { threadId, role, preview },
  }
}

function setup(context: TestContext) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://notifications.test', pretendToBeVisual: true })
  const { window } = dom
  let focused = true
  let visible = true
  let focusCalls = 0
  let requestCalls = 0
  let requestResult: NotificationPermission = 'granted'
  const shown: FakeNotification[] = []
  const navigations: (ThreadId | null)[] = []
  class FakeNotification {
    static permission: NotificationPermission = 'granted'

    static async requestPermission() {
      requestCalls += 1
      FakeNotification.permission = requestResult
      return requestResult
    }

    onclick: (() => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    closed = false
    readonly title: string
    readonly options: NotificationOptions

    constructor(title: string, options: NotificationOptions) {
      if (FakeNotification.permission !== 'granted') throw new Error('Permission required')
      this.title = title
      this.options = options
      const replaced = shown.findLast((item) => !item.closed && item.options.tag === options.tag)
      replaced?.close()
      shown.push(this)
    }

    close() {
      this.closed = true
      this.onclose?.()
    }
  }

  Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true })
  Object.defineProperty(window.document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' })
  window.document.hasFocus = () => focused
  window.focus = () => { focusCalls += 1 }
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  const notifications = createConversationNotifications((id) => navigations.push(id))
  const receive = (event: AgentEvent) => notifications.receive(event, 'Damiao', () => '**发布核对**')
  let unmount: (() => Promise<void>) | undefined
  context.after(async () => {
    await unmount?.()
    notifications.dispose()
    window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  return {
    window, shown, navigations, notifications, receive, FakeNotification,
    setVisible(value: boolean) { visible = value },
    setFocused(value: boolean) { focused = value },
    setRequestResult(value: NotificationPermission) { requestResult = value },
    onCleanup(callback: () => Promise<void>) { unmount = callback },
    get focusCalls() { return focusCalls },
    get requestCalls() { return requestCalls },
  }
}

test('foreground routing skips current conversation, bootstrap history, user, and duplicate messages', (context) => {
  const { receive, notifications, shown } = setup(context)
  notifications.bootstrap({ cursorSeq: EventSeq.make(10) })
  notifications.select('main')
  receive(message(10, side))
  receive(message(11, null))
  receive(message(12, side, '用户内容', 'user'))
  assert.deepEqual(notifications.getToasts(), [])
  receive(message(13, side, '# 核对完毕\n> **请看** [结果](https://example.test) 与 `pnpm verify` (`a < b && c > d` <b>OK</b>)'))
  receive(message(13, side, '同一序号', 'assistant', 'different-id'))
  receive(message(14, side, '同一消息', 'assistant', 'msg-13'))
  assert.deepEqual(notifications.getToasts(), [
    { key: lane, threadId: side, source: '旁聊 · 发布核对', body: '核对完毕 请看 结果 与 pnpm verify (a < b && c > d OK)', count: 1 },
  ])
  receive(message(15, side, '- 第二条 *完成*'))
  assert.equal(notifications.getToasts().length, 1)
  assert.equal(notifications.getToasts()[0]?.count, 2)
  assert.equal(notifications.getToasts()[0]?.body, '第二条 完成')
  notifications.select(lane)
  assert.deepEqual(notifications.getToasts(), [])
  receive(message(16, side))
  receive(message(17, null))
  assert.equal(notifications.getToasts()[0]?.source, '主对话')
  notifications.setPreference('inAppEnabled', false)
  receive(message(18, null))
  assert.deepEqual(notifications.getToasts(), [])
  assert.deepEqual(shown, [])
})

test('silent side chat openings and global facts skip notifications while later replies use the normal channels', (context) => {
  const { receive, notifications, shown, setFocused } = setup(context)
  const otherSide = ThreadId.make('side-background')
  const opening = (seq: number, id: ThreadId): AgentEvent => ({
    ...message(seq, id),
    summary: { threadId: id, role: 'assistant', preview: '我们在这儿接着聊。', silent: true },
  })

  notifications.select('main')
  receive(opening(1, side))
  setFocused(false)
  receive(opening(2, otherSide))
  receive({ ...message(3, null), summary: { threadId: null, role: 'assistant', preview: '态势：周五封版', silent: true } })
  assert.deepEqual(notifications.getToasts(), [])
  assert.deepEqual(shown, [])

  receive(message(4, otherSide, '后台任务完成'))
  assert.deepEqual(notifications.getToasts(), [])
  assert.deepEqual(shown.map(({ options }) => options.body), ['后台任务完成'])

  setFocused(true)
  receive(message(5, side, '旁聊的后续回复'))
  assert.deepEqual(notifications.getToasts().map(({ body, count }) => [body, count]), [['旁聊的后续回复', 1]])
  assert.equal(shown.length, 1)
})

test('hidden or unfocused sends site notifications only, replaces by tag, and clears on return or click', (context) => {
  const fixture = setup(context)
  const { notifications, receive, shown, navigations } = fixture
  notifications.select('main')
  fixture.setFocused(false)
  receive(message(1, null, '## 主对话更新'))
  assert.equal(shown[0]?.title, 'Damiao · 主对话')
  assert.deepEqual(shown[0]?.options, { body: '主对话更新', tag: 'damiao-conversation:main' })
  assert.deepEqual(notifications.getToasts(), [])

  fixture.setFocused(true)
  fixture.setVisible(false)
  receive(message(2, side, '1. **旁聊更新**'))
  receive(message(3, side, '最新一条'))
  assert.equal(shown[1]?.closed, true)
  assert.equal(shown[2]?.title, 'Damiao · 发布核对')
  assert.deepEqual(shown[2]?.options, { body: '最新一条', tag: `damiao-conversation:${lane}` })
  assert.deepEqual(notifications.getToasts(), [])

  fixture.setVisible(true)
  notifications.select('main')
  assert.equal(shown[0]?.closed, true)
  receive(message(2, side))
  receive(message(4, side, '旧站点通知', 'assistant', 'msg-3'))
  assert.deepEqual(notifications.getToasts(), [])
  shown[2]?.onclick?.()
  assert.deepEqual(navigations, [side])
  assert.equal(fixture.focusCalls, 1)
  assert.equal(shown[2]?.closed, true)
  assert.equal(shown[2]?.onclick, null)

  fixture.setFocused(false)
  receive(message(5, side))
  notifications.discard(lane)
  assert.equal(shown[3]?.closed, true)
  receive(message(6, side))
  assert.equal(shown.length, 4)
})

test('desktop notifications resume after explicit reopen or a bootstrap showing the thread open', (context) => {
  const { notifications, receive, shown, setFocused } = setup(context)
  const openThread = { id: side, title: '发布核对', summary: null, status: 'open', version: 3, updatedAt: stamp } as const
  setFocused(false)
  notifications.discard(lane)
  receive(message(1, side))
  assert.deepEqual(shown, [])

  notifications.reopen(lane)
  receive(message(2, side, '取消归档后的后台消息'))
  assert.equal(shown[0]?.options.body, '取消归档后的后台消息')

  notifications.discard(lane)
  notifications.bootstrap({ cursorSeq: EventSeq.make(3), threads: [{ ...openThread, status: 'closed', version: 4 }] })
  receive(message(4, side))
  assert.equal(shown.length, 1)
  assert.equal(shown[0]?.closed, true)
  notifications.bootstrap({ cursorSeq: EventSeq.make(5), threads: [{ ...openThread, version: 5 }] })
  receive(message(5, side, '快照中已恢复的历史消息'))
  receive(message(6, side, '快照恢复后的后台消息'))
  assert.deepEqual(shown.map(({ options }) => options.body), ['取消归档后的后台消息', '快照恢复后的后台消息'])
})

test('cross-channel updates clear stale notification, bootstrap prunes closed threads, and batch clear publishes once', (context) => {
  const fixture = setup(context)
  const { notifications, receive, shown } = fixture
  const openSide = ThreadId.make('side-open')
  const openLane = threadConversation(openSide)
  notifications.select('main')

  // Foreground toast -> blur -> new message on same thread sends site notification and clears stale toast.
  receive(message(1, side, '前台第一条'))
  assert.equal(notifications.getToasts().length, 1)
  fixture.setFocused(false)
  receive(message(2, side, '后台第二条'))
  assert.deepEqual(notifications.getToasts(), [])
  assert.equal(shown.length, 1)
  assert.equal(shown[0]?.closed, false)

  // Background site notification -> focus (still on main) -> new message on same thread shows toast and closes stale site notification.
  fixture.setFocused(true)
  receive(message(3, side, '回到前台第三条'))
  assert.equal(shown[0]?.closed, true)
  assert.equal(notifications.getToasts().length, 1)
  assert.equal(notifications.getToasts()[0]?.body, '回到前台第三条')

  // Bootstrap snapshot prunes closed side-chats from both toast and desktop channels while keeping open threads and main.
  receive(message(4, openSide, '保持开放的旁聊'))
  fixture.setFocused(false)
  receive(message(5, null, '主对话后台'))
  const closingSide = ThreadId.make('side-closing')
  receive(message(6, closingSide, '即将关闭的旁聊'))
  assert.equal(shown[1]?.closed, false)
  assert.equal(shown[2]?.closed, false)
  notifications.bootstrap({
    cursorSeq: EventSeq.make(6),
    threads: [
      { id: openSide, title: '开放旁聊', status: 'open', version: 1, updatedAt: stamp, createdAt: stamp, parentMessageId: null },
      { id: side, title: '已关闭旁聊', status: 'closed', version: 2, updatedAt: stamp, createdAt: stamp, parentMessageId: null },
    ],
  })
  assert.deepEqual(notifications.getToasts().map((item) => item.key), [openLane])
  assert.equal(shown[1]?.closed, false)
  assert.equal(shown[2]?.closed, true)

  // Batch disabling inAppEnabled publishes only once even when multiple toasts exist.
  fixture.setFocused(true)
  receive(message(7, ThreadId.make('t1'), '一'))
  receive(message(8, ThreadId.make('t2'), '二'))
  assert.equal(notifications.getToasts().length, 3)
  let publishes = 0
  const unsubscribe = notifications.subscribe(() => { publishes += 1 })
  notifications.setPreference('inAppEnabled', false)
  assert.equal(publishes, 1)
  assert.deepEqual(notifications.getToasts(), [])
  unsubscribe()
})

test('background with permission unavailable or disabled stays silent and preferences survive reload', (context) => {
  const fixture = setup(context)
  const { notifications, receive, shown, window, FakeNotification } = fixture
  assert.deepEqual(notifications.getPreferences(), { inAppEnabled: true, desktopEnabled: true })
  fixture.setFocused(false)
  FakeNotification.permission = 'default'
  receive(message(1, side))
  FakeNotification.permission = 'denied'
  receive(message(2, side))
  Reflect.deleteProperty(window, 'Notification')
  receive(message(3, side))
  Object.defineProperty(window, 'Notification', { value: FakeNotification })
  FakeNotification.permission = 'granted'
  notifications.setPreference('desktopEnabled', false)
  receive(message(4, side))
  notifications.setPreference('inAppEnabled', false)
  assert.equal(fixture.requestCalls, 0)
  assert.deepEqual(notifications.getToasts(), [])
  assert.deepEqual(shown, [])
  const saved = { inAppEnabled: false, desktopEnabled: false }
  assert.deepEqual(JSON.parse(window.localStorage.getItem(NOTIFICATION_PREFS_STORAGE)!), saved)
  assert.deepEqual(createConversationNotifications(() => {}).getPreferences(), saved)
  window.localStorage.setItem(NOTIFICATION_PREFS_STORAGE, '{')
  assert.deepEqual(createConversationNotifications(() => {}).getPreferences(), { inAppEnabled: true, desktopEnabled: true })
})

test('toast stack limits conversations, keeps remaining time across hover and focus, and disposes under StrictMode', async (context) => {
  const { window, notifications, receive, navigations, shown, setFocused } = setup(context)
  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { NotificationToastStack } = await import('../src/components/NotificationToastStack.js')
  const { useDisposeOnUnmount } = await import('../src/hooks/useDisposeOnUnmount.js')
  const root = createRoot(window.document.getElementById('root')!)
  function Stack() {
    useDisposeOnUnmount(notifications)
    return createElement(NotificationToastStack, { notifications })
  }
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  context.mock.method(performance, 'now', () => Date.now())
  const advance = (time: number) => act(() => context.mock.timers.tick(time))
  const cards = () => [...window.document.querySelectorAll<HTMLElement>('[data-testid="conversation-toast"]')]
  const button = () => cards()[0]!.querySelector('button')!
  const click = (target: HTMLElement) => act(() => target.click())

  // A pending notification created before mounting must survive StrictMode's effect replay.
  receive(message(1, null, '最早'))
  await act(() => root.render(createElement(StrictMode, null, createElement(Stack))))
  assert.equal(cards().length, 1)
  await act(() => {
    receive(message(2, ThreadId.make('old')))
    receive(message(3, ThreadId.make('other')))
    receive(message(4, side, '第一条'))
    receive(message(5, side, '第二条'))
  })
  assert.equal(cards().length, 3)
  assert.match(cards()[0]!.textContent!, /2 条新消息.*第二条/)
  assert.ok(cards().every((card) => !card.textContent!.includes('最早')))
  await advance(2_000)
  await act(() => button().dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })))
  await act(() => button().focus())
  await act(() => button().dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true })))
  await act(() => receive(message(6, side, '暂停时合并')))
  await advance(10_000)
  assert.equal(cards().length, 1)
  await act(() => button().blur())
  await advance(5_999)
  assert.match(cards()[0]?.textContent ?? '', /暂停时合并/)
  await advance(1)
  assert.equal(cards().length, 0)

  await act(() => receive(message(7, side)))
  await click(button())
  assert.deepEqual(navigations, [side])
  assert.equal(cards().length, 0)
  await act(() => receive(message(8, null)))
  await click(cards()[0]!.querySelectorAll('button')[1]!)
  assert.equal(cards().length, 0)
  assert.deepEqual(navigations, [side])

  await act(() => receive(message(9, side)))
  await act(() => notifications.discard(lane))
  assert.equal(cards().length, 0)
  await act(() => receive(message(10, null)))
  setFocused(false)
  await act(() => receive(message(11, ThreadId.make('dispose'))))
  assert.equal(cards().length, 1)
  assert.equal(shown[0]?.closed, false)
  await act(() => root.unmount())
  assert.deepEqual(notifications.getToasts(), [])
  assert.equal(shown[0]?.closed, true)
  await advance(10_000)
})

test('message settings toggle preferences and request permission only from the authorization button', async (context) => {
  const fixture = setup(context)
  const { window, notifications, FakeNotification } = fixture
  FakeNotification.permission = 'default'
  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { NotificationSettings } = await import('../src/components/NotificationSettings.js')
  const container = window.document.getElementById('root')!
  const root = createRoot(container)
  fixture.onCleanup(async () => { await act(() => root.unmount()) })
  await act(() => root.render(createElement(StrictMode, null, createElement(NotificationSettings, { notifications }))))
  const switchFor = (label: string) => container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!
  const auth = () => [...container.querySelectorAll('button')].find((button) => button.textContent === '授权通知')!
  const click = (button: HTMLButtonElement) => act(async () => button.click())
  const refreshPermission = () => act(() => window.dispatchEvent(new window.Event('focus')))
  assert.match(container.textContent!, /未授权/)
  assert.equal(fixture.requestCalls, 0)
  assert.equal(switchFor('站内通知').getAttribute('aria-checked'), 'true')
  assert.equal(switchFor('站内通知').textContent, '已开启')
  await click(switchFor('站内通知'))
  assert.equal(switchFor('站内通知').getAttribute('aria-checked'), 'false')
  assert.equal(switchFor('站内通知').textContent, '已关闭')
  assert.equal(fixture.requestCalls, 0)

  // External permission change before clicking authorization button syncs UI instead of silently no-oping.
  FakeNotification.permission = 'denied'
  await click(auth())
  assert.equal(fixture.requestCalls, 0)
  assert.match(container.textContent!, /已被浏览器拦截/)

  FakeNotification.permission = 'default'
  await refreshPermission()
  fixture.setRequestResult('denied')
  await click(auth())
  assert.equal(fixture.requestCalls, 1)
  assert.match(container.textContent!, /已被浏览器拦截/)
  assert.equal(auth(), undefined)

  FakeNotification.permission = 'default'
  fixture.setRequestResult('granted')
  await act(() => notifications.setPreference('desktopEnabled', false))
  await refreshPermission()
  await click(auth())
  assert.equal(fixture.requestCalls, 2)
  assert.equal(switchFor('浏览器站点通知').getAttribute('aria-checked'), 'true')
  assert.equal(switchFor('浏览器站点通知').textContent, '已开启')
  assert.match(container.textContent!, /已授权/)
  await click(switchFor('浏览器站点通知'))
  assert.equal(switchFor('浏览器站点通知').getAttribute('aria-checked'), 'false')
  assert.equal(switchFor('浏览器站点通知').textContent, '已关闭')
  assert.match(container.textContent!, /已授权/)
  assert.equal(fixture.requestCalls, 2)

  Reflect.deleteProperty(window, 'Notification')
  await refreshPermission()
  assert.match(container.textContent!, /当前环境不支持/)
})

test('message settings tracks permissions.query change events and guards against unmount before resolve', async (context) => {
  const fixture = setup(context)
  const { window, notifications, FakeNotification } = fixture
  FakeNotification.permission = 'default'

  let addCalls = 0
  let removeCalls = 0
  const status = new window.EventTarget()
  const origAdd = status.addEventListener.bind(status)
  const origRemove = status.removeEventListener.bind(status)
  status.addEventListener = (...args: Parameters<EventTarget['addEventListener']>) => {
    addCalls += 1
    origAdd(...args)
  }
  status.removeEventListener = (...args: Parameters<EventTarget['removeEventListener']>) => {
    removeCalls += 1
    origRemove(...args)
  }
  let resolvePending: ((value: EventTarget) => void) | undefined
  let queryCount = 0
  Object.defineProperty(window.navigator, 'permissions', {
    configurable: true,
    value: {
      query: () => {
        queryCount += 1
        if (queryCount <= 2) return Promise.resolve(status)
        return new Promise<EventTarget>((resolve) => { resolvePending = resolve })
      },
    },
  })

  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { NotificationSettings } = await import('../src/components/NotificationSettings.js')
  const container = window.document.getElementById('root')!
  let root = createRoot(container)
  fixture.onCleanup(async () => { await act(() => root.unmount()) })

  await act(() => root.render(createElement(StrictMode, null, createElement(NotificationSettings, { notifications }))))
  assert.match(container.textContent!, /未授权/)
  FakeNotification.permission = 'granted'
  await act(() => { status.dispatchEvent(new window.Event('change')) })
  assert.match(container.textContent!, /已授权/)
  assert.equal(container.querySelector('[role="switch"][aria-label="浏览器站点通知"]')?.textContent, '已开启')
  await act(() => root.unmount())
  assert.equal(addCalls, removeCalls)

  // Unmounting before permissions.query resolves must not attach a leaked change listener.
  const beforePendingAdd = addCalls
  root = createRoot(container)
  await act(() => root.render(createElement(NotificationSettings, { notifications })))
  await act(() => root.unmount())
  await act(async () => {
    resolvePending?.(status)
    await Promise.resolve()
  })
  assert.equal(addCalls, beforePendingAdd)
})
