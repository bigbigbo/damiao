import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test, { type TestContext } from 'node:test'
import { EventSeq, MessageId, ThreadId, type AssetContentResponse, type Message } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { JSDOM } from 'jsdom'
import { act, createElement, StrictMode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { queryKeys } from '../src/queries/keys.js'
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
import { mountDom } from './workspace-dom.js'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const bootScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
const indexCss = readFileSync(new URL('../src/styles/index.css', import.meta.url), 'utf8')
const damiaoCss = readFileSync(new URL('../src/styles/damiao.css', import.meta.url), 'utf8')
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

test('read errors fall back to default while write errors still update the current tab in memory and DOM (matching theme.ts)', (context) => {
  const blocked = setup(context)
  Object.defineProperty(blocked.window, 'localStorage', { get() { throw new Error('storage denied') } })
  blocked.initialize()
  assertSize(blocked.window.document, 'default')
  setChatFontSize('large')
  assertSize(blocked.window.document, 'large')

  const quota = setup(context)
  const storage = {
    getItem: () => 'large',
    setItem: context.mock.fn(() => { throw new Error('quota exceeded') }),
  }
  Object.defineProperty(quota.window, 'localStorage', { value: storage })
  quota.initialize()
  assertSize(quota.window.document, 'large')
  setChatFontSize('small')
  assert.deepEqual(storage.setItem.mock.calls[0]?.arguments, [CHAT_FONT_SIZE_STORAGE_KEY, 'small'])
  assertSize(quota.window.document, 'small')
  setChatFontSize('xlarge')
  assert.deepEqual(storage.setItem.mock.calls[1]?.arguments, [CHAT_FONT_SIZE_STORAGE_KEY, 'xlarge'])
  assertSize(quota.window.document, 'xlarge')

  const reload = setup(context)
  Object.defineProperty(reload.window, 'localStorage', { value: storage })
  reload.initialize()
  assertSize(reload.window.document, 'large')
})

test('localStorage storage events from another tab sync chat font size including removeItem and clear while ignoring unrelated events', (context) => {
  const { window, initialize } = setup(context)
  initialize()
  const notify = (key: string | null, storageArea: Storage, newValue: string | null = null, oldValue: string | null = null) => {
    window.dispatchEvent(new window.StorageEvent('storage', { key, storageArea, newValue, oldValue }))
  }

  window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, 'large')
  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.sessionStorage, 'large')
  notify('another-setting', window.localStorage, 'large')
  assertSize(window.document, 'default')

  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.localStorage, 'large', null)
  assertSize(window.document, 'large')

  window.localStorage.removeItem(CHAT_FONT_SIZE_STORAGE_KEY)
  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.localStorage, null, 'large')
  assertSize(window.document, 'default')

  window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, 'corrupted')
  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.localStorage, 'corrupted')
  assertSize(window.document, 'default')

  window.localStorage.setItem(CHAT_FONT_SIZE_STORAGE_KEY, 'xlarge')
  notify(CHAT_FONT_SIZE_STORAGE_KEY, window.localStorage, 'xlarge')
  assertSize(window.document, 'xlarge')

  window.localStorage.clear()
  notify(null, window.localStorage, null)
  assertSize(window.document, 'default')
})

test('SettingsDialog renders accessible chat font size radios, updates CSS var & localStorage immediately, and syncs across tabs', async (context) => {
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
  assert.equal(valueBadge().getAttribute('aria-live'), 'polite')
  assert.deepEqual(pills.map((pill) => pill.textContent), CHAT_FONT_SIZES.map((s) => CHAT_FONT_SIZE_LABELS[s]))
  for (const size of CHAT_FONT_SIZES) {
    assert.equal(
      radio(size).getAttribute('aria-label'),
      `${CHAT_FONT_SIZE_LABELS[size]}，${CHAT_FONT_SIZE_PIXELS[size]} 像素`,
    )
  }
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
      newValue: 'xlarge',
    }))
  })
  assert.equal(radio('xlarge').checked, true)
  assert.equal(valueBadge().textContent, '18px')
  assertSize(window.document, 'xlarge')
})

test('chat messages, streaming replies and TurnTrace use chat sizing while LibraryView and share cards opt out', async (context) => {
  const { BrainStreamingCard } = await import('../src/components/BrainStreamingCard.js')
  const { Composer } = await import('../src/components/Composer.js')
  const { LibraryView } = await import('../src/components/LibraryView.js')
  const { MarkdownContent } = await import('../src/components/MarkdownContent.js')
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const { TurnTrace } = await import('../src/components/TurnTrace.js')
  const { createApiClient } = await import('../src/services/api.js')

  assert.match(indexCss, /:root\s*\{[\s\S]*--damiao-chat-font-size:\s*14px;/)
  assert.match(damiaoCss, /\.damiao-user-bubble-body\s*\{[\s\S]*font-size:\s*var\(--damiao-chat-font-size,\s*14px\);/)
  assert.doesNotMatch(shareCardCss, /--damiao-chat-font-size|--damiao-markdown-base-size/)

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
    '# 一级标题 `h1Code()`',
    '## 二级标题',
    '### 三级标题',
    '#### 四级标题',
    '',
    '普通段落，包含 `inlineCode()` 与 [`chatFontSize.ts`](apps/web/src/services/chatFontSize.ts)。',
    '',
    '| 列 A | 列 B |',
    '| --- | --- |',
    '| `tableCode` | [`path.ts`](apps/web/src/styles/rich-message.css) |',
    '',
    '```ts',
    'const size = 18',
    '```',
  ].join('\n')

  const markdownHtml = renderToStaticMarkup(createElement(MarkdownContent, { content: richMarkdown }))
  assert.match(markdownHtml, /class="markdown-prose\b/)
  assert.doesNotMatch(markdownHtml, /data-compact="true"/)
  assert.doesNotMatch(markdownHtml, /data-fixed-font-size="true"/)
  assert.doesNotMatch(markdownHtml, /text-\[(0\.86|0\.875|0\.929|1|1\.143|1\.286)em\]/)
  assert.doesNotMatch(markdownHtml, /text-\[(12|12\.5|13|14|16|18)px\]/)
  assert.doesNotMatch(markdownHtml, /<table[^>]*\btext-xs\b/)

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
  assert.match(mainAssistantHtml, /text-\[12\.5px\].*Damiao/)
  assert.match(mainAssistantHtml, /text-\[11px\]/)

  const sidechatAssistantMessage: Message = {
    ...mainAssistantMessage,
    id: MessageId.make('msg-font-sidechat'),
    threadId: ThreadId.make('thr-font-1'),
  }
  const sidechatHtml = renderToStaticMarkup(createElement(MessageItem, { message: sidechatAssistantMessage }))
  assert.match(sidechatHtml, /data-compact="true"[^>]*class="markdown-prose\b|class="markdown-prose[^"]*"[^>]*data-compact="true"/)

  const traceHtml = renderToStaticMarkup(createElement(TurnTrace, {
    finalTextId: 'answer',
    final: '最终回复',
    blocks: [
      { id: 'txt-mid', kind: 'text', text: '中间步骤说明与 `traceCode`', status: 'done' },
      { id: 'tool-1', kind: 'tool', toolName: 'read', label: '读取文件', status: 'done', durationMs: 120 },
      { id: 'answer', kind: 'text', text: '最终回复', status: 'done' },
    ],
  }))
  assert.match(traceHtml, /class="markdown-prose\b/)
  assert.match(traceHtml, /中间步骤说明与/)
  assert.match(traceHtml, /traceCode/)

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

  const libraryClient = new QueryClient()
  const assetId = 'library/architecture.md'
  const assetContent: AssetContentResponse = {
    asset: {
      id: assetId,
      title: '架构说明.md',
      relativePath: assetId,
      absolutePath: '/agent-home/library/architecture.md',
      zone: 'library',
      summary: null,
      sha256: null,
      isDirectory: false,
      fileCount: 0,
      kind: 'document',
      mimeType: 'text/markdown',
      bytes: 128,
      status: 'active',
      inLibrary: true,
      threadId: null,
      messageId: null,
      focusId: null,
      createdAt: '2026-12-29T07:00:00.000Z',
      updatedAt: '2026-12-29T07:00:00.000Z',
    },
    contentType: 'markdown',
    truncated: false,
    textContent: '# 资料库文档\n\n保持固定 14px 字号与 `fixedCode`。',
  }
  libraryClient.setQueryData(queryKeys.assetContent(assetId), assetContent)
  const libraryHtml = renderToStaticMarkup(
    createElement(QueryClientProvider, { client: libraryClient },
      createElement(LibraryView, {
        api: createApiClient({ getToken: () => null }),
        queriesEnabled: true,
        selectedAssetId: assetId,
        onSelectAsset() {},
        onOpenThread() {},
      }),
    ),
  )
  libraryClient.clear()
  assert.match(libraryHtml, /固定 14px/)
  assert.match(libraryHtml, /data-fixed-font-size="true"[^>]*class="markdown-prose\b|class="markdown-prose[^"]*"[^>]*data-fixed-font-size="true"/)

  const exportHtml = renderToStaticMarkup(createElement(MarkdownContent, {
    content: richMarkdown,
    exportMode: true,
  }))
  assert.match(exportHtml, /class="share-card-markdown"/)
  assert.doesNotMatch(exportHtml, /markdown-prose/)
  assert.doesNotMatch(exportHtml, /data-fixed-font-size/)

  const composerHtml = renderToStaticMarkup(createElement(Composer, {
    placeholder: '输入消息',
    onSubmit: async () => {},
  }))
  const markup = [
    userHtml, mainAssistantHtml, sidechatHtml, traceHtml, libraryHtml,
    `<div class="share-card">${exportHtml}</div>`, composerHtml,
  ].join('')
  await context.test('Chrome resolves all four sizes against production CSS', async (browserTest) => {
    const chrome = process.env.CHROME_BIN ?? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    ].find(existsSync)
    if (!chrome) return browserTest.skip('Chrome unavailable (set CHROME_BIN to run the cascade check)')

    const { build } = await import('vite')
    const result = await build({ logLevel: 'error', build: { write: false } })
    assert.ok('output' in result)
    const css = result.output.find(file => file.fileName.match(/^assets\/index-.*\.css$/))
    assert.ok(css?.type === 'asset')

    const dir = mkdtempSync(join(tmpdir(), 'chat-font-size-'))
    browserTest.after(() => rmSync(dir, { recursive: true, force: true }))
    const page = join(dir, 'sizes.html')
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${css.source}</style>
      ${markup}
      <script>
        const rows = [13, 14, 16, 18].map(px => {
          document.documentElement.style.setProperty('--damiao-chat-font-size', px + 'px')
          const read = selector => parseFloat(getComputedStyle(document.querySelector(selector)).fontSize)
          const main = '[data-testid="assistant-reply-body-msg-font-assistant"] '
          const pathCode = getComputedStyle(document.querySelector(main + '.markdown-file-path code'))
          if (pathCode.borderTopWidth !== '0px' || pathCode.paddingInlineStart !== '0px') {
            throw new Error('Nested code must not add a second border or padding to the file path')
          }
          const compact = '[data-compact="true"] '
          return {
            user: read('.damiao-user-bubble-body'),
            body: read(main + 'p'),
            heading: read(main + 'h1'),
            headingCode: read(main + 'h1 code'),
            inlineCode: read(main + 'p code'),
            cell: read(main + 'td'),
            cellCode: read(main + 'td code'),
            path: read(main + '.markdown-file-path'),
            pathCode: read(main + '.markdown-file-path code'),
            fenced: read(main + 'pre code'),
            compact: read(compact + 'p'),
            compactCode: read(compact + 'pre code'),
            trace: read('[data-testid="turn-trace"] p'),
            library: read('[data-testid="library-view"] .markdown-prose p'),
            libraryCode: read('[data-testid="library-view"] .markdown-prose code'),
            share: read('.share-card-markdown p'),
            root: read('html'),
            composer: read('textarea'),
          }
        })
        document.body.innerHTML = '<pre id="sizes">' + JSON.stringify(rows) + '</pre>'
      </script>`)
    const output = execFileSync(chrome, [
      '--headless', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--window-size=1280,900', `--user-data-dir=${dir}/profile`, '--dump-dom', pathToFileURL(page).href,
    ], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const sizes = output.match(/<pre id="sizes">([^<]+)<\/pre>/)
    assert.ok(sizes, 'Chrome did not return computed sizes')
    const rows = JSON.parse(sizes[1])
    assert.equal(rows.length, CHAT_FONT_SIZES.length)
    for (const [i, size] of CHAT_FONT_SIZES.entries()) {
      const px = CHAT_FONT_SIZE_PIXELS[size]
      const compact = Math.max(12, px - 1.5)
      const cell = Math.max(11.5, px * 0.86)
      const code = Math.max(11.5, px * 0.875)
      const expected = {
        user: px, body: px, heading: px * 1.286, headingCode: code, inlineCode: code,
        cell, cellCode: cell, path: cell, pathCode: cell, fenced: Math.max(12, px * 0.86),
        compact, compactCode: Math.max(12, compact * 0.86), trace: px,
        library: 14, libraryCode: 12.25, share: 15, root: 16, composer: 13.5,
      }
      for (const [name, value] of Object.entries(expected)) {
        const actual = rows[i][name]
        assert.ok(Math.abs(actual - value) < 0.001, `${size} ${name}: expected ${value}px, got ${actual}px`)
      }
    }
  })
})
