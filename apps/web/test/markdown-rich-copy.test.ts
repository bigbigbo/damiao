import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

interface RecordedRichItem {
  readonly plain: string
  readonly html: string
}

async function setupDom(context: test.TestContext) {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true })
  const { window } = dom
  const globals = {
    window,
    document: window.document,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const oldGlobals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MarkdownContent } = await import('../src/components/MarkdownContent.js')
  const root = createRoot(window.document.getElementById('root')!)

  context.after(async () => {
    await act(() => root.unmount())
    window.close()
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  return { window, act, createElement, root, MarkdownContent }
}

test('MarkdownContent copies top-level blockquote with clean semantic HTML and Markdown (no duplicate button on nested quote)', async (context) => {
  const { window, act, createElement, root, MarkdownContent } = await setupDom(context)

  const recorded: RecordedRichItem[] = []
  const oldClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem')
  class MockClipboardItem {
    readonly items: Record<string, Blob>
    constructor(items: Record<string, Blob>) {
      this.items = items
    }
  }
  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    writable: true,
    value: MockClipboardItem,
  })
  context.after(() => {
    if (oldClipboardItem) Object.defineProperty(globalThis, 'ClipboardItem', oldClipboardItem)
    else Reflect.deleteProperty(globalThis, 'ClipboardItem')
  })

  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      write: async (items: MockClipboardItem[]) => {
        const first = items[0]!
        recorded.push({
          plain: await first.items['text/plain']!.text(),
          html: await first.items['text/html']!.text(),
        })
      },
    },
  })

  const md = [
    '> Hey Sam! Merged latest `develop` and pushed updates:',
    '>',
    '> - **Demo notebooks**: open the `Example Notes` folder and see [PR #17](https://github.com/org/repo/pull/17).',
    '> - **Unsafe link**: [click](javascript:alert(1)) stays plain.',
    '>',
    '> > Nested quote note',
    '>',
    '> Everything is green locally!',
  ].join('\n')

  await act(() => root.render(createElement(MarkdownContent, { content: md })))

  const copyButtons = window.document.querySelectorAll<HTMLButtonElement>('[data-testid="markdown-blockquote-copy"]')
  assert.equal(copyButtons.length, 1, 'only outermost blockquote should render a copy button')

  await act(async () => { copyButtons[0]!.click() })

  assert.equal(copyButtons[0]!.dataset.copyStatus, 'copied')
  assert.equal(copyButtons[0]!.textContent, '')
  assert.equal(copyButtons[0]!.getAttribute('aria-label'), '已复制引用内容')
  assert.equal(recorded.length, 1)

  const { html, plain } = recorded[0]!
  // Unwrapped from outer <blockquote> so Slack / email drafts paste cleanly without an unwanted quote bar
  assert.ok(!html.startsWith('<blockquote>'), `expected unwrapped html, got: ${html}`)
  assert.ok(!html.includes('class='), `expected clean semantic html without classes, got: ${html}`)
  assert.match(html, /^<p>Hey Sam! Merged latest <code>develop<\/code> and pushed updates:<\/p>/)
  assert.match(html, /<ul><li><strong>Demo notebooks<\/strong>: open the <code>Example Notes<\/code> folder and see <a href="https:\/\/github\.com\/org\/repo\/pull\/17">PR #17<\/a>\.<\/li>/)
  assert.ok(!html.includes('javascript:'), 'unsafe links must be stripped from copied html')
  assert.match(html, /<blockquote><p>Nested quote note<\/p><\/blockquote>/)
  assert.match(html, /<p>Everything is green locally!<\/p>$/)

  assert.equal(
    plain,
    [
      'Hey Sam! Merged latest `develop` and pushed updates:',
      '',
      '- **Demo notebooks**: open the `Example Notes` folder and see [PR #17](https://github.com/org/repo/pull/17).',
      '- **Unsafe link**: click stays plain.',
      '',
      '> Nested quote note',
      '',
      'Everything is green locally!',
    ].join('\n'),
  )
})

test('MarkdownContent copies GFM table with semantic HTML table and aligned Markdown pipe table', async (context) => {
  const { window, act, createElement, root, MarkdownContent } = await setupDom(context)

  const recorded: RecordedRichItem[] = []
  const oldClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem')
  class MockClipboardItem {
    readonly items: Record<string, Blob>
    constructor(items: Record<string, Blob>) {
      this.items = items
    }
  }
  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    writable: true,
    value: MockClipboardItem,
  })
  context.after(() => {
    if (oldClipboardItem) Object.defineProperty(globalThis, 'ClipboardItem', oldClipboardItem)
    else Reflect.deleteProperty(globalThis, 'ClipboardItem')
  })

  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      write: async (items: MockClipboardItem[]) => {
        const first = items[0]!
        recorded.push({
          plain: await first.items['text/plain']!.text(),
          html: await first.items['text/html']!.text(),
        })
      },
    },
  })

  const md = [
    '| Field | Status | Count |',
    '| :--- | :---: | ---: |',
    '| **Filter** | `ready` | 12 |',
    '| a \\| b | ok | 3 |',
  ].join('\n')

  await act(() => root.render(createElement(MarkdownContent, { content: md })))

  const tableCopyButtons = window.document.querySelectorAll<HTMLButtonElement>('[data-testid="markdown-table-copy"]')
  assert.equal(tableCopyButtons.length, 1)

  await act(async () => { tableCopyButtons[0]!.click() })

  assert.equal(tableCopyButtons[0]!.dataset.copyStatus, 'copied')
  assert.equal(tableCopyButtons[0]!.textContent, '')
  assert.equal(tableCopyButtons[0]!.getAttribute('aria-label'), '已复制表格')
  assert.equal(recorded.length, 1)

  const { html, plain } = recorded[0]!
  assert.match(html, /^<table><thead><tr><th style="text-align:left">Field<\/th><th style="text-align:center">Status<\/th><th style="text-align:right">Count<\/th><\/tr><\/thead>/)
  assert.match(html, /<tbody><tr><td style="text-align:left"><strong>Filter<\/strong><\/td><td style="text-align:center"><code>ready<\/code><\/td><td style="text-align:right">12<\/td><\/tr>/)
  assert.ok(!html.includes('class='))

  assert.equal(
    plain,
    [
      '| Field | Status | Count |',
      '| :--- | :---: | ---: |',
      '| **Filter** | `ready` | 12 |',
      '| a \\| b | ok | 3 |',
    ].join('\n'),
  )
})

test('copyRichContentToClipboard preserves HTML+plain via copy-event fallback and degrades cleanly on failure', async (context) => {
  const { window, act, createElement, root, MarkdownContent } = await setupDom(context)

  // Simulate non-HTTPS origin where navigator.clipboard.write throws
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      write: async () => {
        throw new Error('blocked in insecure context')
      },
      writeText: async () => {
        throw new Error('blocked in insecure context')
      },
    },
  })

  const fallbackData = new Map<string, string>()
  window.document.execCommand = ((command: string) => {
    assert.equal(command, 'copy')
    const event = new window.Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        setData: (type: string, value: string) => {
          fallbackData.set(type, value)
        },
      },
    })
    window.document.dispatchEvent(event)
    return true
  }) as typeof window.document.execCommand

  await act(() => root.render(createElement(MarkdownContent, { content: '> **Hello** `world`' })))

  const btn = window.document.querySelector<HTMLButtonElement>('[data-testid="markdown-blockquote-copy"]')!
  await act(async () => { btn.click() })

  assert.equal(btn.dataset.copyStatus, 'copied')
  assert.equal(fallbackData.get('text/html'), '<p><strong>Hello</strong> <code>world</code></p>')
  assert.equal(fallbackData.get('text/plain'), '**Hello** `world`')

  // When execCommand also fails, status becomes failed
  window.document.execCommand = (() => false) as typeof window.document.execCommand
  await act(async () => { btn.click() })
  assert.equal(btn.dataset.copyStatus, 'failed')
  assert.equal(btn.textContent, '')
  assert.equal(btn.getAttribute('aria-label'), '复制引用内容失败')
})
