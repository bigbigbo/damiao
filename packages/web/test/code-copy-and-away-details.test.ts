import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, type BriefingItem } from '@damiao/contracts'
import { JSDOM } from 'jsdom'
import { mountDom } from './workspace-dom.js'

test('MarkdownContent renders a copy button on fenced code blocks (including text/unlabeled) and copies exact code', async (context) => {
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

  const copied: string[] = []
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text)
      },
    },
  })

  const md = [
    '```text',
    'load-testing/',
    '├── cli/',
    '└── k6/',
    '```',
    '',
    '```',
    'plain block without language',
    '```',
  ].join('\n')

  await act(() => root.render(createElement(MarkdownContent, { content: md })))

  const blocks = window.document.querySelectorAll('[data-testid="markdown-code-block"]')
  assert.equal(blocks.length, 2)
  const copyButtons = window.document.querySelectorAll<HTMLButtonElement>('[data-testid="markdown-code-copy"]')
  assert.equal(copyButtons.length, 2)

  await act(async () => { copyButtons[0]!.click() })
  assert.equal(copied[0], 'load-testing/\n├── cli/\n└── k6/')
  assert.equal(copyButtons[0]!.dataset.copyStatus, 'copied')
  assert.equal(copyButtons[0]!.textContent, '已复制')

  await act(async () => { copyButtons[1]!.click() })
  assert.equal(copied[1], 'plain block without language')
  assert.equal(copyButtons[1]!.dataset.copyStatus, 'copied')
})

test('FocusView away updates wrap cleanly without duplicating prefix headlines and expand to show full details', async (context) => {
  const { window, restore } = mountDom()
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { FocusView } = await import('../src/components/FocusView.js')
  const root = createRoot(window.document.getElementById('root')!)

  context.after(async () => {
    await act(() => root.unmount())
    restore()
  })

  const fullSummary = 'DEMO-14 已于 14:20 合入示例笔记应用的主分支，导出功能明天继续测试。周五的分享会还有四天，演示用的空白笔记本已经建好，等示例图片齐了再预览，这里附上超长补充说明确保展开后全部完整呈现。'
  const brief: BriefingItem[] = [
    {
      count: 4,
      category: 'proactive_shelved',
      headline: `${fullSummary.slice(0, 36)}…`,
      summaryText: `${fullSummary.slice(0, 80)}…`,
      threadId: null,
      appId: null,
      latest: {
        seq: EventSeq.make(101),
        type: 'proactive.shelved',
        entityId: 'F-02',
        version: 1,
        createdAt: '2026-11-30T06:20:00.000Z',
        summary: {
          focusId: 'F-02',
          headline: fullSummary,
          summary: fullSummary,
        },
      },
    },
  ]

  await act(() => root.render(createElement(FocusView, {
    brief, onOpenThread: () => {},
  })))

  const briefRow = window.document.querySelector('[data-testid="focus-away-brief-101"]')!
  assert.ok(briefRow)
  // Full unclipped summary appears once (not duplicated alongside a clipped prefix headline)
  assert.equal(briefRow.textContent?.split('DEMO-14 已于 14:20').length, 2)
  assert.match(briefRow.textContent ?? '', /这里附上超长补充说明确保展开后全部完整呈现/)
  assert.equal(window.document.querySelector('[data-testid="focus-away-detail-101"]'), null)

  // Click to expand brief item details
  const toggleBtn = window.document.querySelector<HTMLButtonElement>('[data-testid="focus-away-toggle-101"]')!
  await act(async () => { toggleBtn.click() })
  const detail = window.document.querySelector('[data-testid="focus-away-detail-101"]')!
  assert.ok(detail)
  assert.match(detail.textContent ?? '', /关联项：F-02/)
  assert.match(detail.textContent ?? '', /合并次数：4 次/)
})
