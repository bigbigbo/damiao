import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { EventSeq, MessageId, ThreadId, type Message } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { JSDOM } from 'jsdom'
import { mountDom } from './workspace-dom.js'
import { act, createElement, StrictMode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CHAT_FONT_SIZE_CSS_VAR,
  CHAT_FONT_SIZE_LABELS,
  CHAT_FONT_SIZE_PIXELS,
  CHAT_FONT_SIZE_STORAGE_KEY,
  CHAT_FONT_SIZES,
  getChatFontSizeSnapshot,
  initChatFontSize,
  parseChatFontSize,
  setChatFontSize,
  type ChatFontSize,
} from '../src/services/chatFontSize.js'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const bootScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
const indexCss = readFileSync(new URL('../src/styles/index.css', import.meta.url), 'utf8')
const damiaoCss = readFileSync(new URL('../src/styles/damiao.css', import.meta.url), 'utf8')
const richMessageCss = readFileSync(new URL('../src/styles/rich-message.css', import.meta.url), 'utf8')
const shareCardCss = readFileSync(new URL('../src/styles/share-card.css', import.meta.url), 'utf8')

function setup(context: TestContext) {
  const dom = new JSDOM(html, { url: 'https://font-size.test', runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom
  context.after(() => window.close())
  return {
    window,
    initialize: () => initChatFontSize(window as unknown as Window),
  }
}

function assertDocument(doc: Document, size: ChatFontSize) {
  const root = doc.documentElement
  const expectedPx = `${CHAT_FONT_SIZE_PIXELS[size]}px`
  assert.equal(root.dataset.chatFontSize, size)
  assert.equal(root.style.getPropertyValue(CHAT_FONT_SIZE_CSS_VAR), expectedPx)
  assert.equal(root.style.fontSize, '')
}

function assertSize(doc: Document, size: ChatFontSize) {
  assert.deepEqual(getChatFontSizeSnapshot(), { size, px: CHAT_FONT_SIZE_PIXELS[size] })
  assertDocument(doc, size)
}

test('inline bootstrap applies stored chat font size before app scripts load without touching root font-size', async (context) => {
  assert.ok(bootScript)
  for (const scenario of [
    { stored: null, expected: 'default' },
    { stored: 'small', expected: 'small' },
    { stored: 'default', expected: 'default' },
    { stored: 'large', expected: 'large' },
    { stored: 'xlarge', expected: 'xlarge' },
    { stored: 'huge', expected: 'default' },
    { stored: '__proto__', expected: 'default' },
    { stored: 'blocked', expected: 'default' },
  ] as const) {
    await context.test(JSON.stringify(scenario), (subtest) => {
      const { window, initialize } = setup(subtest)
      if (scenario.stored === 'blocked') {
        Object.defineProperty(window, 'localStorage', { get() { throw new Error('storage denied') } })
      } else if (scenario.stored) {
        window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, scenario.stored)
      }

      window.eval(bootScript)
      assertDocument(window.document, scenario.expected)
      initialize()
      assertSize(window.document, scenario.expected)
    })
  }
})

test('chat font size defaults cleanly, switches and persists across reloads, and falls back on invalid values', (context) => {
  const { window, initialize } = setup(context)
  initialize()
  const initial = getChatFontSizeSnapshot()
  initialize()
  assert.equal(getChatFontSizeSnapshot(), initial)
  assertSize(window.document, 'default')
  assert.equal(window.localStorage.getItem(CHAT_FONT_SIZE_STORAGE_KEY), null)

  for (const size of CHAT_FONT_SIZES) {
    setChatFontSize(size)
    assert.equal(window.localStorage.getItem(CHAT_FONT_SIZE_STORAGE_KEY), size)
    assertSize(window.document, size)
  }

  const reload = setup(context)
  reload.window.localStorage.setItem(
    CHAT_FONT_SIZE_STORAGE_KEY,
    window.localStorage.getItem(CHAT_FONT_SIZE_STORAGE_KEY)!,
  )
  reload.initialize()
  assertSize(reload.window.document, 'xlarge')

  assert.equal(parseChatFontSize(null), 'default')
  assert.equal(parseChatFontSize('18px'), 'default')
  assert.equal(parseChatFontSize(''), 'default')
  setChatFontSize('invalid' as ChatFontSize)
  assert.equal(reload.window.localStorage.getItem(CHAT_FONT_SIZE_STORAGE_KEY), 'default')
  assertSize(reload.window.document, 'default')
})

test('unavailable or throwing localStorage still allows switching chat font size in memory', (context) => {
  const blocked = setup(context)
  Object.defineProperty(blocked.window, 'localStorage', { get() { throw new Error('storage denied') } })
  blocked.initialize()
  assertSize(blocked.window.document, 'default')
  setChatFontSize('large')
  assertSize(blocked.window.document, 'large')

  const quota = setup(context)
  const storage = {
    getItem() { throw new Error('unavailable') },
    setItem: context.mock.fn(() => { throw new Error('quota exceeded') }),
  }
  Object.defineProperty(quota.window, 'localStorage', { value: storage })
  quota.initialize()
  assertSize(quota.window.document, 'default')
  setChatFontSize('small')
  assert.deepEqual(storage.setItem.mock.calls[0]?.arguments, [CHAT_FONT_SIZE_STORAGE_KEY, 'small'])
  assertSize(quota.window.document, 'small')
})

test('localStorage storage events from another tab sync chat font size while ignoring unrelated events', (context) => {
  const { window, initialize } = setup(context)
  initialize()
  const notify = (key: string | null, storageArea: Storage) => {
    window.dispatchEvent(new window.StorageEvent('storage', { key, storageArea }))
  }

  window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, 'large')
  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.sessionStorage)
  notify('another-setting', window.localStorage)
  assertSize(window.document, 'default')

  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.localStorage)
  assertSize(window.document, 'large')

  window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, 'corrupted')
  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.localStorage)
  assertSize(window.document, 'default')

  window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, 'xlarge')
  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.localStorage)
  assertSize(window.document, 'xlarge')

  window.localStorage.clear()
  notify(null, window.localStorage)
  assertSize(window.document, 'default')
})

test('SettingsDialog renders chat font size radios, updates CSS var & localStorage immediately, and syncs across tabs', async (context) => {
  const { window, restore } = mountDom('https://font-size.test')
  initChatFontSize(window as unknown as Window)

  const { createRoot } = await import('react-dom/client')
  const { SettingsDialog } = await import('../src/components/SettingsDialog.js')
  const { createApiClient } = await import('../src/services/api.js')
  const { createConversationNotifications } = await import('../src/services/conversationNotifications.js')
  const notifications = createConversationNotifications(() => {})
  const api = createApiClient({ getToken: () => null })
  const client = new QueryClient()
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => {
    await act(async () => { root.unmount() })
    client.clear()
    notifications.dispose()
    restore()
  })

  await act(async () => {
    root.render(
      createElement(StrictMode, null, createElement(QueryClientProvider, { client },
        createElement(SettingsDialog, {
          open: true,
          activeTab: 'soul',
          api,
          hasToken: false,
          connectionState: 'connected',
          cursorSeq: null,
          notifications,
          onOpenChange() {},
          onSelectTab() {},
          onUpdateToken() {},
          onClearToken() {},
          onForceResync() {},
          onOpenThread() {},
          onReopenThread: async () => {},
        }),
      )),
    )
  })

  const group = window.document.querySelector<HTMLElement>('[data-testid="chat-font-size-radiogroup"]')
  assert.ok(group)
  assert.equal(group.getAttribute('role'), 'radiogroup')
  const labelId = group.getAttribute('aria-labelledby')
  assert.ok(labelId)
  assert.equal(window.document.getElementById(labelId)?.textContent, '聊天字号')

  const valueBadge = () => window.document.querySelector<HTMLElement>('[data-testid="chat-font-size-value"]')!
  const radio = (size: ChatFontSize) => group.querySelector<HTMLInputElement>(`input[type="radio"][value="${size}"]`)!
  const pills = [...group.querySelectorAll<HTMLElement>('label > span')]
  assert.deepEqual(pills.map((pill) => pill.textContent), CHAT_FONT_SIZES.map((s) => CHAT_FONT_SIZE_LABELS[s]))
  for (const pill of pills) {
    assert.match(pill.className, /\bmin-h-9\b/)
    assert.match(pill.className, /\bmd:min-h-7\b/)
    assert.match(pill.className, /peer-focus-visible:outline-2/)
  }

  assert.equal(radio('default').checked, true)
  assert.equal(valueBadge().textContent, '14px')

  for (const size of ['xlarge', 'small', 'large', 'default'] as const) {
    await act(() => radio(size).click())
    assert.equal(radio(size).checked, true)
    assert.equal(valueBadge().textContent, `${CHAT_FONT_SIZE_PIXELS[size]}px`)
    assert.equal(window.localStorage.getItem(CHAT_FONT_SIZE_STORAGE_KEY), size)
    assertSize(window.document, size)
  }

  await act(() => {
    window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, 'xlarge')
    window.dispatchEvent(new window.StorageEvent('storage', {
      key: CHAT_FONT_SIZE_STORAGE_KEY,
      storageArea: window.localStorage,
    }))
  })
  assert.equal(radio('xlarge').checked, true)
  assert.equal(valueBadge().textContent, '18px')
  assertSize(window.document, 'xlarge')
})

test('chat bubbles, markdown prose, streaming replies, and CSS rules bind to --damiao-chat-font-size while keeping share cards fixed', async () => {
  const { BrainStreamingCard } = await import('../src/components/BrainStreamingCard.js')
  const { MarkdownContent } = await import('../src/components/MarkdownContent.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  assert.match(indexCss, /:root\s*\{[\s\S]*--damiao-chat-font-size:\s*14px;/)
  assert.match(damiaoCss, /\.damiao-user-bubble-body\s*\{[\s\S]*font-size:\s*var\(--damiao-chat-font-size,\s*14px\);/)
  assert.match(richMessageCss, /\.markdown-prose\s*\{[\s\S]*font-size:\s*var\(--damiao-chat-font-size,\s*14px\);/)
  assert.match(richMessageCss, /\.markdown-prose\[data-compact="true"\]\s*\{[\s\S]*var\(--damiao-chat-font-size,\s*14px\)/)
  assert.match(richMessageCss, /\.markdown-code-scroll\s*\{[\s\S]*font-size:\s*0\.86em;/)
  assert.doesNotMatch(shareCardCss, /--damiao-chat-font-size/)

  const userMessage: Message = {
    id: MessageId.make('msg-font-user'),
    seq: EventSeq.make(1),
    threadId: null,
    role: 'user',
    content: '检查一下字号缩放效果',
    refs: [],
    version: 1,
    createdAt: '2026-12-29T07:00:00.000Z',
  }
  const userHtml = renderToStaticMarkup(createElement(MessageItem, { message: userMessage }))
  assert.match(userHtml, /damiao-user-bubble-body/)
  assert.doesNotMatch(userHtml, /text-\[14px\]/)

  const richMarkdown = [
    '# 一级标题',
    '## 二级标题',
    '### 三级标题',
    '#### 四级标题',
    '',
    '普通段落，包含 `inlineCode()` 与 [chatFontSize.ts](apps/web/src/services/chatFontSize.ts)。',
    '',
    '| 列 A | 列 B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```ts',
    'const size = 18',
    '```',
  ].join('\n')

  const markdownHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: richMarkdown }))
  assert.match(markdownHtml, /class="markdown-prose\b/)
  assert.doesNotMatch(markdownHtml, /data-compact="true"/)
  assert.match(markdownHtml, /<h1[^>]*text-\[1\.286em\]/)
  assert.match(markdownHtml, /<h2[^>]*text-\[1\.143em\]/)
  assert.match(markdownHtml, /<h3[^>]*text-\[1em\]/)
  assert.match(markdownHtml, /<h4[^>]*text-\[0\.929em\]/)
  assert.match(markdownHtml, /<code[^>]*text-\[0\.875em\]/)
  assert.match(markdownHtml, /markdown-file-path[^>]*text-\[0\.86em\]/)
  assert.match(markdownHtml, /<table[^>]*text-\[0\.86em\]/)
  assert.doesNotMatch(markdownHtml, /text-\[(12|12\.5|13|14|16|18)px\]/)

  const mainAssistantMessage: Message = {
    id: MessageId.make('msg-font-assistant'),
    seq: EventSeq.make(2),
    threadId: null,
    role: 'assistant',
    content: richMarkdown,
    refs: [],
    version: 1,
    createdAt: '2026-12-29T07:01:00.000Z',
  }
  const mainAssistantHtml = renderToStaticMarkup(createElement(MessageItem, { message: mainAssistantMessage }))
  assert.match(mainAssistantHtml, /class="markdown-prose\b/)
  assert.doesNotMatch(mainAssistantHtml, /data-compact="true"/)
  // Assistant metadata chrome (name, timestamp, actions) stays fixed instead of scaling with chat prose.
  assert.match(mainAssistantHtml, /text-\[12\.5px\].*Damiao/)
  assert.match(mainAssistantHtml, /text-\[11px\]/)

  const sidechatAssistantMessage: Message = {
    ...mainAssistantMessage,
    id: MessageId.make('msg-font-sidechat'),
    threadId: ThreadId.make('thr-font-1'),
  }
  const sidechatHtml = renderToStaticMarkup(createElement(MessageItem, { message: sidechatAssistantMessage }))
  assert.match(sidechatHtml, /data-compact="true"[^>]*class="markdown-prose\b|class="markdown-prose[^"]*"[^>]*data-compact="true"/)

  const streamingHtml = renderToStaticMarkup(createElement(BrainStreamingCard, {
    assistantName: '大苗',
    draft: {
      id: 'draft-font-1',
      threadId: null,
      content: '流式回复中的 **正文** 与 `code`',
      updatedAt: '2026-12-29T07:02:00.000Z',
    },
  }))
  assert.match(streamingHtml, /data-testid="streaming-final-reply"/)
  assert.match(streamingHtml, /class="markdown-prose\b/)

  const exportHtml = renderToStaticMarkup(createElement(MarkdownContent, {
    content: richMarkdown,
    exportMode: true,
  }))
  assert.match(exportHtml, /class="share-card-markdown"/)
  assert.doesNotMatch(exportHtml, /markdown-prose/)
})
