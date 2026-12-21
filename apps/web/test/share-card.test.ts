import assert from 'node:assert/strict'
import { mkdtempDisposable } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { EventSeq, MessageId, ThreadId, type Message } from '@damiao/contracts'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'
import {
  captureShareCard, copyShareCard, defaultShareCardWidth, formatShareDate,
  precedingShareQuestion, saveShareCard, shareCardFilename, SHARE_CARD_THEMES, SHARE_CARD_WIDTHS,
} from '../src/lib/share-card.js'

const stamp = new Date(2026, 11, 11, 12).toISOString()
const threadId = ThreadId.make('share-thread')
const png = new Blob(['fixture image'], { type: 'image/png' })
const message = (seq: number, role: Message['role'], content: string, lane: Message['threadId'] = null): Message => ({
  id: MessageId.make(`msg-${seq}`), seq: EventSeq.make(seq), role, content, threadId: lane,
  version: 1, refs: [], createdAt: stamp,
})

class TestClipboardItem {
  private readonly data: Record<string, Blob | Promise<Blob>>

  static supports(type: string) { return type === 'image/png' }
  constructor(data: Record<string, Blob | Promise<Blob>>) { this.data = data }
  getType(type: string) { return Promise.resolve(this.data[type]!) }
}
const clipboardItem = TestClipboardItem as unknown as typeof ClipboardItem

test('share card presets and local timestamp', () => {
  assert.deepEqual(SHARE_CARD_WIDTHS, { standard: 480, wide: 640 })
  assert.deepEqual(Object.values(SHARE_CARD_THEMES).map(({ label, canvas, surface, text, muted, accent }) =>
    [label, canvas, surface, text, muted, accent]), [
    ['暖纸', '#EFECE6', '#FDFBF7', '#1F1D1A', '#736B62', '#C88A2E'],
    ['曜石', '#121110', '#1C1A18', '#F2EDE4', '#9A9186', '#DFA043'],
    ['雾蓝', '#E9EEF3', '#FFFFFF', '#16202A', '#64748B', '#4A6FA5'],
  ])
  assert.equal(defaultShareCardWidth('正文 ---\n普通文字'), 'standard')
  for (const body of ['```ts\ncode\n```', ' ~~~\ncode\n~~~', '| A | B |\n| --- | :---: |', 'A | B | C\n--- | --- | ---', '| A |\n| --- |']) {
    assert.equal(defaultShareCardWidth(body), 'wide', body)
  }
  assert.equal(formatShareDate(stamp), '2026.12.11')
  assert.equal(formatShareDate('invalid'), '')
})

test('download filenames use a Markdown-free, Unicode-safe excerpt and the message date', () => {
  const filename = (content: string, createdAt = stamp, id = MessageId.make('bad/id:!aBcDef123?')) =>
    shareCardFilename({ content, createdAt, id })
  assert.equal(filename('# **发布 API**\n> [进度](https://example.com/a_(b))\n- ![图表](diagram.png)'), '发布 API 进度 图表-20261211.png')
  assert.equal(filename('```ts\n`setup` ~~配置~~\n```'), 'setup 配置-20261211.png')
  assert.equal(filename(' .- A\\B/C:D*E?F"G<H>I|J\u0001   -.'), 'ABCDEFGHIJ-20261211.png')
  const astral = '\u{2000B}'
  const prefix = 'a'.repeat(19) + astral
  assert.equal(filename(`## ${prefix}这段内容应被截断`), `${prefix}-20261211.png`)
  assert.equal(filename('**!? / … ---**'), 'note-bcdef123-20261211.png')
  assert.equal(filename('---', 'invalid', MessageId.make('中文!?')), 'note-undated.png')
})

test('share questions stay in the current turn and skip status, system and silent messages', () => {
  const reply = message(9, 'assistant', '回复')
  const proactive = message(10, 'assistant', '主动消息')
  const messages = [
    message(1, 'assistant', '没有前文'), message(2, 'user', '早先提问'), message(3, 'user', ' 最近提问\n第二行 '),
    message(4, 'user', '其他会话', threadId), message(5, 'user', '\t '), message(6, 'system', '提醒'),
    { ...message(7, 'assistant', '静默回复'), silent: true as const },
    { ...message(8, 'assistant', '世界事实状态'), refs: [{ kind: 'world_fact_status' }] },
    reply, proactive, message(11, 'user', '未来提问'),
  ]
  assert.equal(precedingShareQuestion(messages, MessageId.make('msg-1')), undefined)
  assert.equal(precedingShareQuestion(messages, MessageId.make('msg-6')), undefined)
  assert.equal(precedingShareQuestion(messages, MessageId.make('msg-11')), undefined)
  assert.equal(precedingShareQuestion(messages, MessageId.make('missing')), undefined)
  assert.equal(precedingShareQuestion(messages, reply.id), '最近提问\n第二行')
  assert.equal(precedingShareQuestion(messages, proactive.id), undefined)
})

test('the lazy screenshot import bypasses Vite’s replaceable dependency cache', async () => {
  const cache = await mkdtempDisposable(join(tmpdir(), 'share-card-vite-'))
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir: cache.path,
    server: { host: '127.0.0.1', port: 0, ws: false },
    logLevel: 'silent',
  })
  try {
    await server.listen()
    const address = server.httpServer?.address()
    assert.ok(address && typeof address !== 'string')
    const origin = `http://127.0.0.1:${address.port}`
    const source = await fetch(`${origin}/src/lib/share-card.ts`)
    assert.equal(source.status, 200)
    const moduleUrl = (await source.text()).match(/import\(["']([^"']*modern-screenshot[^"']*)["']\)/)?.[1]
    assert.ok(moduleUrl, 'Vite serves a lazy screenshot import')
    assert.doesNotMatch(moduleUrl, /\/deps\/modern-screenshot\.js(?:\?|$)/)
    const screenshot = await fetch(new URL(moduleUrl, origin))
    assert.equal(screenshot.status, 200)
    assert.match(screenshot.headers.get('Content-Type') ?? '', /javascript/)
    await screenshot.text()
  } finally {
    await server.close()
    await cache.remove()
  }
})

test('capture waits for fonts and uses unscaled layout dimensions at 2x', async () => {
  const dom = new JSDOM()
  try {
    const node = dom.window.document.createElement('div')
    const fonts = Promise.withResolvers<void>()
    Object.defineProperty(dom.window.document, 'fonts', { value: { ready: fonts.promise } })
    Object.defineProperties(node, { offsetWidth: { value: 640 }, offsetHeight: { value: 800 } })
    let rendered = false
    const result = captureShareCard(node, async (target, options) => {
      rendered = true
      assert.equal(target, node)
      assert.deepEqual(options, { type: 'image/png', scale: 2, width: 640, height: 800, maximumCanvasSize: 16_384 })
      return png
    })
    assert.equal(rendered, false)
    fonts.resolve()
    assert.equal(await result, png)
    await assert.rejects(captureShareCard(node, async () => { throw new Error('render failed') }), /render failed/)
  } finally {
    dom.window.close()
  }
})

test('long share cards preserve their layout and reduce output scale to fit both canvas limits', async (context) => {
  const dom = new JSDOM()
  context.after(() => dom.window.close())
  const node = dom.window.document.createElement('div')
  for (const [height, expectedScale] of [[7_000, Math.sqrt(16_000_000 / (640 * 7_000))], [20_000, 16_384 / 20_000]]) {
    Object.defineProperties(node, { offsetWidth: { value: 640, configurable: true }, offsetHeight: { value: height, configurable: true } })
    await captureShareCard(node, async (_target, options) => {
      assert.deepEqual(options, { type: 'image/png', scale: expectedScale, width: 640, height, maximumCanvasSize: 16_384 })
      return png
    })
  }
})

test('image clipboard starts inside the click and reports unavailable, denied and capture failure', async () => {
  const dom = new JSDOM()
  try {
    const node = dom.window.document.createElement('div')
    const image = Promise.withResolvers<Blob>()
    let writing = false
    const result = copyShareCard(node, () => image.promise, {
      async write([item]) {
        writing = true
        assert.equal(await item!.getType('image/png'), png)
      },
    }, clipboardItem)
    assert.ok(writing)
    image.resolve(png)
    assert.equal(await result, 'copied')
    assert.equal(await copyShareCard(node, async () => assert.fail('must not capture without a clipboard'), undefined, clipboardItem), 'unavailable')
    class UnsupportedClipboardItem extends TestClipboardItem { static supports() { return false } }
    assert.equal(await copyShareCard(node, async () => assert.fail('must not capture without PNG support'), {
      async write() { assert.fail('must not write unsupported item') },
    }, UnsupportedClipboardItem as unknown as typeof ClipboardItem), 'unavailable')
    const blocked = { async write() { throw new Error('denied') } }
    assert.equal(await copyShareCard(node, async () => png, blocked, clipboardItem), 'denied')
    await assert.rejects(copyShareCard(node, async () => { throw new Error('capture failed') }, blocked, clipboardItem), /capture failed/)
  } finally {
    dom.window.close()
  }
})

test('save clicks a named download, revokes its object URL and propagates capture failure', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const dom = new JSDOM()
  context.after(() => dom.window.close())
  const node = dom.window.document.createElement('div')
  const create = context.mock.method(URL, 'createObjectURL', () => 'blob:share-test')
  const revoke = context.mock.method(URL, 'revokeObjectURL', () => {})
  const click = context.mock.method(dom.window.HTMLAnchorElement.prototype, 'click', function (this: HTMLAnchorElement) {
    assert.ok(this.isConnected)
    assert.equal(this.download, 'reply-20261211.png')
    assert.equal(this.href, 'blob:share-test')
  })
  await saveShareCard(node, shareCardFilename(message(2, 'assistant', 'reply')), async () => png)
  assert.deepEqual(create.mock.calls[0]?.arguments, [png])
  assert.equal(click.mock.callCount(), 1)
  assert.equal(dom.window.document.querySelector('a'), null)
  context.mock.timers.tick(1000)
  assert.deepEqual(revoke.mock.calls[0]?.arguments, ['blob:share-test'])
  await assert.rejects(saveShareCard(node, 'test.png', async () => { throw new Error('capture failed') }), /capture failed/)
  assert.equal(click.mock.callCount(), 1)
})

test('main timeline and Thread share real messages with clean Markdown, resettable controls and export feedback', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true })
  const { window } = dom
  const document = window.document
  window.HTMLElement.prototype.scrollIntoView = () => {}
  let capture = async (_node: HTMLElement) => png
  const resizeCallbacks = new Map<Element, () => void>()
  class TestResizeObserver {
    private readonly callback: () => void
    private target?: Element
    constructor(callback: () => void) { this.callback = callback }
    observe(target: Element) { this.target = target; resizeCallbacks.set(target, this.callback) }
    disconnect() { if (this.target) resizeCallbacks.delete(this.target) }
  }
  const globals = {
    window, document, navigator: window.navigator, Element: window.Element, HTMLElement: window.HTMLElement,
    Node: window.Node, MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    ResizeObserver: TestResizeObserver,
    ClipboardItem: clipboardItem, IS_REACT_ACT_ENVIRONMENT: true,
    shareCardTestCapture: (node: HTMLElement) => capture(node),
  }
  const descriptors = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const hooks = registerHooks({
    resolve(specifier, loaderContext, nextResolve) {
      if (specifier === 'modern-screenshot') {
        return { url: 'data:text/javascript,export const domToBlob = (...args) => globalThis.shareCardTestCapture(...args)', shortCircuit: true }
      }
      return nextResolve(specifier, loaderContext)
    },
  })
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { MainTimeline } = await import('../src/components/MainTimeline.js')
  const { ThreadPanel } = await import('../src/components/ThreadPanel.js')
  const { queryKeys } = await import('../src/queries/keys.js')
  const { createApiClient } = await import('../src/services/api.js')
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
  const root = createRoot(document.getElementById('root')!)
  context.after(async () => {
    await act(async () => {
      root.unmount()
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    queryClient.clear()
    hooks.deregister()
    dom.window.close()
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const firstReply = message(1, 'assistant', '没有提问的回复')
  const user = message(2, 'user', '前一条提问\n保留 **原始纯文本**')
  const markdown = [
    '# 标题', '正文', '> 引用', '```ts\nconst value = 1\n```', '| 表头 |\n| --- |\n| 单元格 |',
    '[配置](/tmp/config.ts) 和 [`config.ts`](/tmp/config.ts)', '![样例图片](https://example.com/image.png)',
    '- [x] 已完成\n- [ ] 待完成', '- 一级\n  - 二级', '查看说明[^1]。', '[^1]: 脚注内容。',
  ].join('\n\n')
  const assistant = message(4, 'assistant', markdown)
  const status = { ...message(5, 'assistant', '世界事实状态'), silent: true as const, refs: [{ kind: 'world_fact_status' }] }
  const system = message(6, 'system', '系统提示')
  const undated = { ...message(12, 'user', '无有效日期'), createdAt: 'invalid' }
  const commonProps = { assistantName: '大喵', pendingDecisions: [], streamingDrafts: [], async onAnswerDecision() {} }
  await act(() => root.render(createElement(MainTimeline, {
    ...commonProps, messages: [firstReply, user, message(3, 'user', '  '), assistant, status, system, undated],
    hasOlderMessages: false, isFetchingOlder: false, isLoading: false, onLoadOlder() {}, onOpenThreadById() {}, async onSendMessage() {},
  })))

  const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const card = () => byId('share-card')!
  const dialog = () => byId('share-card-dialog')!
  const button = (label: string) => [...dialog().querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!
  const statusText = () => dialog().querySelector('[role="status"]')?.textContent
  const closeButton = () => dialog().querySelector<HTMLButtonElement>('[aria-label="关闭分享"]')!
  const press = async (target: HTMLElement) => {
    await act(async () => {
      target.click()
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })
  }
  const close = async () => {
    await press(closeButton())
    assert.equal(byId('share-card-dialog'), null)
  }
  const share = (msg: Message) => press(byId(`message-share-${msg.id}`)!)
  const escape = () => act(() => {
    dialog().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })

  assert.ok(byId('world-fact-status-msg-5'))
  assert.equal(byId('message-share-msg-5'), null)
  assert.equal(byId('message-share-msg-3'), null)
  assert.ok(byId('message-share-msg-6'))
  await share(user)
  assert.equal(card().dataset.width, 'standard')
  assert.equal(card().querySelector('.share-card-plain')?.textContent, user.content)
  assert.equal(button('附带提问'), undefined)
  await close()
  await share(undated)
  assert.equal(button('显示日期').getAttribute('aria-checked'), 'true')
  assert.equal(card().querySelector('footer'), null)
  await close()
  await share(firstReply)
  assert.equal(button('附带提问'), undefined)
  await close()

  await share(assistant)
  assert.equal(card().dataset.theme, 'paper')
  assert.equal(card().dataset.width, 'wide')
  assert.equal(card().style.width, '640px')
  const preview = card().closest('[role="region"]')!
  const scaledFrame = preview.firstElementChild as HTMLElement
  assert.equal(scaledFrame.style.width, '640px', 'initial zero clientWidth keeps the default width')
  async function measurePreview(width: number) {
    Object.defineProperty(preview, 'clientWidth', { configurable: true, value: width })
    await act(() => resizeCallbacks.get(preview)!())
  }
  await measurePreview(390)
  assert.equal(scaledFrame.style.width, '366px')
  await measurePreview(0)
  assert.equal(scaledFrame.style.width, '366px')
  assert.equal(card().querySelector('time')?.textContent, '2026.12.11')
  assert.equal(button('附带提问').getAttribute('aria-checked'), 'false')
  assert.equal(card().querySelector('.share-card-question'), null)
  assert.ok(card().querySelector('.share-card-rule'))
  await press(button('附带提问'))
  assert.equal(card().querySelector('.share-card-question')?.textContent, user.content)
  assert.equal(card().querySelector('.share-card-rule'), null)
  assert.equal(card().querySelector('h1')?.textContent, '标题')
  assert.equal(card().querySelector('pre')?.textContent?.trim(), 'const value = 1')
  assert.equal(card().querySelector('table td')?.textContent, '单元格')
  assert.equal(card().querySelector('blockquote')?.textContent?.trim(), '引用')
  assert.deepEqual([...card().querySelectorAll('p code')].map((item) => item.textContent), ['配置', 'config.ts'])
  assert.equal(card().querySelector('code code'), null)
  assert.equal(card().querySelector('img, input, button, [data-file-path]'), null)
  assert.equal(card().querySelector('.task-list-item [data-checked="true"] svg')?.localName, 'svg')
  assert.equal(card().querySelector('.task-list-item [data-checked="false"] svg'), null)
  assert.equal(card().querySelector('ul ul li')?.textContent, '二级')
  const footnotes = card().querySelector('section[data-footnotes]')!
  assert.match(footnotes.textContent ?? '', /脚注内容/)
  assert.equal(footnotes.querySelector('[data-footnote-backref]'), null)
  assert.doesNotMatch(footnotes.textContent ?? '', /\u21a9/)
  assert.equal(card().querySelector('sup')?.textContent, '1')
  assert.doesNotMatch(card().textContent ?? '', /大喵|Damiao/)
  for (const id of ['markdown-code-copy', 'markdown-table-copy', 'markdown-blockquote-copy']) {
    assert.ok(byId(id), `${id} must remain available in the conversation`)
  }
  await press(button('曜石'))
  assert.equal(card().dataset.theme, 'ink')
  assert.equal(card().style.getPropertyValue('--share-text'), '#F2EDE4')
  document.documentElement.classList.add('dark')
  await press(button('雾蓝'))
  assert.equal(card().dataset.theme, 'mist')
  assert.equal(card().style.getPropertyValue('--share-text'), '#16202A')
  await press(button('暖纸'))
  assert.equal(card().dataset.theme, 'paper')
  await press(button('标准'))
  assert.equal(card().style.width, '480px')
  await press(button('宽幅'))
  assert.equal(card().style.width, '640px')
  await press(button('显示日期'))
  assert.equal(card().querySelector('time'), null)
  await press(button('显示日期'))
  assert.ok(card().querySelector('time'))

  const clipboard = (value: { write: Clipboard['write'] } | undefined) => {
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value })
  }
  clipboard(undefined)
  await press(button('复制图片'))
  assert.match(statusText() ?? '', /不支持复制图片.*保存 PNG/)
  await press(button('曜石'))
  assert.equal(statusText(), '')
  clipboard({ async write() { throw new Error('denied') } })
  for (const option of ['标准', '显示日期', '附带提问']) {
    await press(button('复制图片'))
    assert.match(statusText() ?? '', /剪贴板写入失败.*保存 PNG/)
    await press(button(option))
    assert.equal(statusText(), '')
  }
  const image = Promise.withResolvers<Blob>()
  capture = (node) => {
    assert.equal(node, card())
    return image.promise
  }
  clipboard({ async write([item]) { assert.equal(await item!.getType('image/png'), png) } })
  await press(button('复制图片'))
  assert.ok(button('正在复制…').disabled)
  assert.ok(button('保存 PNG').disabled)
  assert.ok(button('曜石').disabled)
  assert.ok(closeButton().disabled)
  await press(closeButton())
  await escape()
  assert.ok(dialog())
  context.mock.timers.enable({ apis: ['setTimeout'] })
  await act(() => image.resolve(png))
  assert.ok(button('已复制图片'))
  await act(() => context.mock.timers.tick(2_000))
  assert.ok(button('复制图片'))
  context.mock.timers.reset()
  await press(button('复制图片'))
  assert.ok(button('已复制图片'))
  await press(button('雾蓝'))
  assert.ok(button('复制图片'))
  assert.equal(statusText(), '')

  let downloaded = ''
  context.mock.method(window.HTMLAnchorElement.prototype, 'click', function (this: HTMLAnchorElement) { downloaded = this.download })
  const captureError = new TypeError('Failed to fetch dynamically imported module')
  const logError = context.mock.method(console, 'error', () => {})
  capture = async () => { throw captureError }
  await press(button('复制图片'))
  assert.equal(statusText(), '生成图片失败，请重试或使用「保存 PNG」。')
  await press(button('保存 PNG'))
  assert.equal(statusText(), '保存 PNG 失败，请重试。')
  assert.equal(downloaded, '')
  assert.deepEqual(logError.mock.calls.map(({ arguments: args }) => args), [
    ['Share card copy failed', captureError],
    ['Share card save failed', captureError],
  ])
  logError.mock.restore()
  capture = async () => png
  await press(button('保存 PNG'))
  assert.equal(downloaded, '标题 正文 引用 const value-20261211.png')
  const previousDialog = dialog()
  await share(user)
  assert.notEqual(dialog(), previousDialog)
  assert.equal(card().dataset.theme, 'paper')
  assert.equal(card().dataset.width, 'standard')
  assert.equal(button('显示日期').getAttribute('aria-checked'), 'true')
  await escape()
  assert.equal(byId('share-card-dialog'), null)
  await share(assistant)
  assert.equal(button('附带提问').getAttribute('aria-checked'), 'false')
  assert.equal(card().dataset.theme, 'paper')
  await close()

  const sideMessages = [message(7, 'assistant', '旁聊开场', threadId), message(8, 'user', '旁聊里的提问', threadId),
    message(9, 'assistant', '旁聊里的回复', threadId)]
  const otherThreadId = ThreadId.make('other-share-thread')
  for (const id of [threadId, otherThreadId]) {
    queryClient.setQueryData(queryKeys.thread(id), {
      pages: [{ thread: { id, title: '旁聊', summary: null, status: 'open', version: 1, updatedAt: stamp },
        messages: id === threadId ? sideMessages : [], nextBefore: null }],
      pageParams: [undefined],
    })
  }
  const api = createApiClient({ getToken: () => null })
  const renderThread = (id: ThreadId) => act(() => root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(ThreadPanel, {
    ...commonProps, api, threadId: id, onOpenThread() {},
  }))))
  await renderThread(threadId)
  const panel = byId('thread-panel')
  await share(sideMessages[0]!)
  assert.equal(button('附带提问'), undefined)
  await close()
  await share(sideMessages[2]!)
  assert.equal(button('附带提问').getAttribute('aria-checked'), 'false')
  await press(button('附带提问'))
  assert.equal(card().querySelector('.share-card-question')?.textContent, '旁聊里的提问')
  assert.match(card().textContent ?? '', /旁聊里的回复/)
  await press(button('曜石'))
  await renderThread(otherThreadId)
  assert.equal(byId('thread-panel'), panel)
  assert.equal(byId('share-card-dialog'), null)
  await renderThread(threadId)
  assert.equal(byId('thread-panel'), panel)
  assert.equal(byId('share-card-dialog'), null)
  await share(sideMessages[2]!)
  assert.equal(card().dataset.theme, 'paper')
  assert.equal(button('附带提问').getAttribute('aria-checked'), 'false')
  await close()
})
