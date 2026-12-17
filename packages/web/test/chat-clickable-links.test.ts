import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventSeq, MessageId, type Message } from '@damiao/contracts'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BrainStreamingCard } from '../src/components/BrainStreamingCard.js'
import { MarkdownContent } from '../src/components/MarkdownContent.js'
import { MessageItem } from '../src/components/MessageItem.js'
import { classifyLinkTarget, splitTextWithLinks } from '../src/services/linkify.js'

function parseHtml(html: string): Document {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`).window.document
}

function makeMessage(overrides: Partial<Message> & Pick<Message, 'role' | 'content'>): Message {
  return {
    id: MessageId.make('msg-link-test'),
    seq: EventSeq.make(1),
    threadId: null,
    refs: [],
    version: 1,
    createdAt: '2026-12-04T06:00:00.000Z',
    ...overrides,
  }
}

test('MarkdownContent renders Markdown links, angle-bracket autolinks, and bare http/https/www URLs opening in a new window', () => {
  const md = [
    '查看 [官方文档](https://example.com/docs) 与 <https://example.com/auto>。',
    '',
    '也可以访问 https://example.com/https-bare 、http://localhost:3000/api?x=1&y=2 和 www.example.dev/guide。',
  ].join('\n')

  const doc = parseHtml(renderToStaticMarkup(createElement(MarkdownContent, { content: md })))
  const links = [...doc.querySelectorAll('a')].map((a) => ({
    text: a.textContent,
    href: a.getAttribute('href'),
    target: a.getAttribute('target'),
    rel: a.getAttribute('rel'),
    className: a.getAttribute('class') ?? '',
  }))

  assert.deepEqual(
    links.map(({ text, href, target, rel }) => ({ text, href, target, rel })),
    [
      {
        text: '官方文档',
        href: 'https://example.com/docs',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      {
        text: 'https://example.com/auto',
        href: 'https://example.com/auto',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      {
        text: 'https://example.com/https-bare',
        href: 'https://example.com/https-bare',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      {
        text: 'http://localhost:3000/api?x=1&y=2',
        href: 'http://localhost:3000/api?x=1&y=2',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      {
        text: 'www.example.dev/guide',
        href: 'https://www.example.dev/guide',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
    ],
  )

  for (const link of links) {
    assert.match(link.className, /\bunderline\b/)
    assert.match(link.className, /\bdark:text-/)
    assert.match(link.className, /\bhover:/)
  }
})

test('MarkdownContent handles CJK character prefixes and Chinese punctuation boundaries without swallowing punctuation into href', () => {
  const md = [
    '看 https://example.com/a，或者（https://example.com/b）。',
    '',
    '访问https://example.com/c',
    '',
    '打开www.example.com/test！看看',
    '',
    '链接「https://example.com/d」和《https://example.com/e》以及【https://example.com/f】',
    '',
    '分号https://example.com/g；冒号https://example.com/h：顿号https://example.com/i、问号https://example.com/j？',
    '',
    '请访问https://example.com查看详情，或者先看https://a.com再看https://b.com。',
    '',
    '路径 https://example.com/foo(bar) 和 (https://example.com/baz) 以及 https://zh.wikipedia.org/wiki/人工智能，不错。',
  ].join('\n')

  const doc = parseHtml(renderToStaticMarkup(createElement(MarkdownContent, { content: md })))
  const links = [...doc.querySelectorAll('a')].map((a) => ({
    text: a.textContent,
    href: a.getAttribute('href'),
    target: a.getAttribute('target'),
    rel: a.getAttribute('rel'),
  }))

  assert.deepEqual(links, [
    { text: 'https://example.com/a', href: 'https://example.com/a', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/b', href: 'https://example.com/b', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/c', href: 'https://example.com/c', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'www.example.com/test', href: 'https://www.example.com/test', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/d', href: 'https://example.com/d', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/e', href: 'https://example.com/e', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/f', href: 'https://example.com/f', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/g', href: 'https://example.com/g', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/h', href: 'https://example.com/h', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/i', href: 'https://example.com/i', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/j', href: 'https://example.com/j', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com', href: 'https://example.com', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://a.com', href: 'https://a.com', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://b.com', href: 'https://b.com', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/foo(bar)', href: 'https://example.com/foo(bar)', target: '_blank', rel: 'noopener noreferrer' },
    { text: 'https://example.com/baz', href: 'https://example.com/baz', target: '_blank', rel: 'noopener noreferrer' },
    {
      text: 'https://zh.wikipedia.org/wiki/人工智能',
      href: 'https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
  ])

  const paragraphs = [...doc.querySelectorAll('p')].map((p) => p.textContent)
  assert.equal(paragraphs[0], '看 https://example.com/a，或者（https://example.com/b）。')
  assert.equal(paragraphs[1], '访问https://example.com/c')
  assert.equal(paragraphs[2], '打开www.example.com/test！看看')
})

test('MarkdownContent does not linkify URLs inside inline code, fenced code blocks, or existing link labels', () => {
  const md = [
    '行内代码 `https://example.com/inline` 和 `www.example.com/inline` 保持纯代码。',
    '',
    '已有链接 [https://label.example.com](https://target.example.com) 不嵌套。',
    '',
    '```ts',
    'const endpoint = "https://example.com/in-ts-block"',
    '```',
    '',
    '```',
    'https://example.com/in-unlabeled-block',
    '```',
  ].join('\n')

  const doc = parseHtml(renderToStaticMarkup(createElement(MarkdownContent, { content: md })))
  const links = [...doc.querySelectorAll('a')]
  assert.equal(links.length, 1)
  assert.equal(links[0]!.getAttribute('href'), 'https://target.example.com')
  assert.equal(links[0]!.textContent, 'https://label.example.com')
  assert.equal(links[0]!.querySelectorAll('a').length, 0)

  const codeBlocks = doc.querySelectorAll('[data-testid="markdown-code-block"]')
  assert.equal(codeBlocks.length, 2)
  assert.equal(doc.querySelectorAll('[data-testid="markdown-code-copy"]').length, 2)

  // Inline code stays inline <code>, never turned into markdown-code-block.
  const allCodeTexts = [...doc.querySelectorAll('code')].map((el) => el.textContent)
  assert.ok(allCodeTexts.includes('https://example.com/inline'))
  assert.ok(allCodeTexts.includes('www.example.com/inline'))
  assert.ok(allCodeTexts.includes('const endpoint = "https://example.com/in-ts-block"'))
  assert.ok(allCodeTexts.includes('https://example.com/in-unlabeled-block'))
})

test('MarkdownContent preserves local file path badges (relative and file://) and rejects dangerous protocols', () => {
  const md = [
    '相对路径 [MessageItem.tsx](packages/web/src/components/MessageItem.tsx)',
    '',
    '绝对路径 [index.ts](file:///example/project/index.ts)',
    '',
    '危险链接 [js](javascript:alert(1)) / [data](data:text/html,<script>alert(1)</script>) / [vbs](vbscript:msgbox(1))',
    '',
    '裸危险协议 javascript:alert(1) 和 data:text/html,hi 和 vbscript:msgbox(1)',
  ].join('\n')

  const html = renderToStaticMarkup(createElement(MarkdownContent, { content: md }))
  const doc = parseHtml(html)

  assert.equal(doc.querySelectorAll('a').length, 0)
  assert.doesNotMatch(html, /href="/)

  const badges = [...doc.querySelectorAll('[data-file-path]')].map((el) => ({
    tag: el.tagName,
    text: el.textContent,
    path: el.getAttribute('data-file-path'),
    title: el.getAttribute('title'),
  }))
  assert.deepEqual(badges, [
    {
      tag: 'SPAN',
      text: 'MessageItem.tsx',
      path: 'packages/web/src/components/MessageItem.tsx',
      title: 'packages/web/src/components/MessageItem.tsx',
    },
    {
      tag: 'SPAN',
      text: 'index.ts',
      path: '/example/project/index.ts',
      title: '/example/project/index.ts',
    },
  ])

  assert.equal(classifyLinkTarget('javascript:alert(1)').kind, 'unsafe')
  assert.equal(classifyLinkTarget('  JaVa\tScRiPt:alert(1)').kind, 'unsafe')
  assert.equal(classifyLinkTarget('data:text/html;base64,PHNjcmlwdD4=').kind, 'unsafe')
  assert.equal(classifyLinkTarget('vbscript:msgbox(1)').kind, 'unsafe')
})

test('MarkdownContent renders GFM tables, strikethrough, and streaming unclosed code blocks cleanly', () => {
  const md = [
    '~~旧方案~~ 新方案，参考：',
    '',
    '| 名称 | 地址 |',
    '| --- | --- |',
    '| 示例 | https://example.com/table，可用 |',
    '',
    '```ts',
    'const streaming = "https://example.com/not-a-link"',
  ].join('\n')

  const html = renderToStaticMarkup(createElement(BrainStreamingCard, {
    assistantName: 'Damiao',
    draft: {
      id: 'stream-links',
      threadId: null,
      content: md,
      updatedAt: '2026-12-04T06:01:00.000Z',
    },
  }))
  const doc = parseHtml(html)

  assert.equal(doc.querySelector('del')?.textContent, '旧方案')
  assert.ok(doc.querySelector('table'))
  const links = [...doc.querySelectorAll('a')]
  assert.equal(links.length, 1)
  assert.equal(links[0]!.getAttribute('href'), 'https://example.com/table')
  assert.equal(links[0]!.getAttribute('target'), '_blank')
  assert.equal(links[0]!.getAttribute('rel'), 'noopener noreferrer')

  const codeBlock = doc.querySelector('[data-testid="markdown-code-block"]')
  assert.ok(codeBlock)
  assert.equal(codeBlock.querySelector('pre code')?.textContent, 'const streaming = "https://example.com/not-a-link"')
})

test('MessageItem user bubble renders clickable links in new window while preserving whitespace and raw Markdown characters', () => {
  const userMessage = makeMessage({
    id: MessageId.make('msg-user-links'),
    role: 'user',
    content: [
      '请看 https://example.com/a，或者（https://example.com/b）。',
      '访问https://example.com/c 和打开www.example.org/docs！',
      '保留 **raw** 与 a_b_c 以及 # 标题',
      '不要点 javascript:alert(1) 或 data:text/html,hi',
    ].join('\n'),
  })

  const html = renderToStaticMarkup(createElement(MessageItem, { message: userMessage }))
  const doc = parseHtml(html)
  const contentBox = doc.querySelector('.damiao-user-bubble .whitespace-pre-wrap')
  assert.ok(contentBox)

  // Raw Markdown symbols are NOT converted to HTML formatting tags.
  assert.equal(contentBox.querySelectorAll('strong, em, h1, code').length, 0)
  assert.ok(contentBox.textContent?.includes('保留 **raw** 与 a_b_c 以及 # 标题'))
  assert.ok(contentBox.textContent?.includes('\n'))

  const links = [...contentBox.querySelectorAll('a')].map((a) => ({
    text: a.textContent,
    href: a.getAttribute('href'),
    target: a.getAttribute('target'),
    rel: a.getAttribute('rel'),
    className: a.getAttribute('class') ?? '',
  }))

  assert.deepEqual(
    links.map(({ text, href, target, rel }) => ({ text, href, target, rel })),
    [
      { text: 'https://example.com/a', href: 'https://example.com/a', target: '_blank', rel: 'noopener noreferrer' },
      { text: 'https://example.com/b', href: 'https://example.com/b', target: '_blank', rel: 'noopener noreferrer' },
      { text: 'https://example.com/c', href: 'https://example.com/c', target: '_blank', rel: 'noopener noreferrer' },
      { text: 'www.example.org/docs', href: 'https://www.example.org/docs', target: '_blank', rel: 'noopener noreferrer' },
    ],
  )

  for (const link of links) {
    assert.match(link.className, /\bunderline\b/)
    assert.match(link.className, /\bhover:/)
  }

  // System messages also render clickable links via MarkdownContent.
  const systemMessage = makeMessage({
    id: MessageId.make('msg-sys-links'),
    role: 'system',
    content: '系统提示：请查看https://status.example.com/ok。',
  })
  const sysDoc = parseHtml(renderToStaticMarkup(createElement(MessageItem, { message: systemMessage })))
  const sysLink = sysDoc.querySelector('a')
  assert.ok(sysLink)
  assert.equal(sysLink.getAttribute('href'), 'https://status.example.com/ok')
  assert.equal(sysLink.getAttribute('target'), '_blank')
  assert.equal(sysLink.getAttribute('rel'), 'noopener noreferrer')

  // Direct splitTextWithLinks sanity check for plain text without links.
  assert.deepEqual(splitTextWithLinks('普通文本 **bold** a_b_c'), [
    { type: 'text', value: '普通文本 **bold** a_b_c' },
  ])
})

test('MarkdownContent blocks <img> auto-loading and SSR image preloads while degrading safe external images to links', () => {
  const md = [
    '![alt](https://attacker.example/p.png?d=secret)',
    '',
    '![](https://attacker.example/no-alt.png)',
    '',
    '![y](/api/messages)',
    '',
    '![](javascript:alert(1))',
    '',
    '[![badge](https://img.example/b.svg)](https://example.com/repo)',
  ].join('\n')

  const html = renderToStaticMarkup(createElement(MarkdownContent, { content: md }))
  const doc = parseHtml(html)

  assert.equal(doc.querySelectorAll('img').length, 0)
  assert.doesNotMatch(html, /<img\b/i)
  assert.doesNotMatch(html, /rel="preload"/i)
  assert.doesNotMatch(html, /as="image"/i)
  assert.doesNotMatch(html, /\/api\/messages/)
  assert.doesNotMatch(html, /javascript:alert/)

  const links = [...doc.querySelectorAll('a')].map((a) => ({
    text: a.textContent,
    href: a.getAttribute('href'),
    target: a.getAttribute('target'),
    rel: a.getAttribute('rel'),
    nestedLinks: a.querySelectorAll('a').length,
  }))
  assert.deepEqual(links, [
    {
      text: 'alt',
      href: 'https://attacker.example/p.png?d=secret',
      target: '_blank',
      rel: 'noopener noreferrer',
      nestedLinks: 0,
    },
    {
      text: 'https://attacker.example/no-alt.png',
      href: 'https://attacker.example/no-alt.png',
      target: '_blank',
      rel: 'noopener noreferrer',
      nestedLinks: 0,
    },
    {
      text: 'badge',
      href: 'https://example.com/repo',
      target: '_blank',
      rel: 'noopener noreferrer',
      nestedLinks: 0,
    },
  ])

  const paragraphs = [...doc.querySelectorAll('p')].map((p) => p.textContent)
  assert.ok(paragraphs.includes('y'))
})

test('MarkdownContent preserves single line breaks via remark-breaks in paragraphs, blockquotes, and line-ending URLs', () => {
  const md = [
    '第一行',
    '第二行',
    '第三行',
    '',
    '> 引用一',
    '> 引用二',
    '',
    '行末链接 https://example.com/line1',
    '下一行 https://example.com/line2',
  ].join('\n')

  const doc = parseHtml(renderToStaticMarkup(createElement(MarkdownContent, { content: md })))
  const paragraphs = [...doc.querySelectorAll('div > p')]
  assert.equal(paragraphs[0]?.querySelectorAll('br').length, 2)
  assert.equal(doc.querySelector('blockquote p')?.querySelectorAll('br').length, 1)

  const lineEndPara = paragraphs[1]
  assert.equal(lineEndPara?.querySelectorAll('br').length, 1)
  const links = [...(lineEndPara?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href'))
  assert.deepEqual(links, ['https://example.com/line1', 'https://example.com/line2'])
})

test('MarkdownContent decodes percent-encoded local file paths and Windows drive paths while blocking encoded XSS schemes', () => {
  const md = [
    '[文件](notes/中文.md)',
    '[a](<my file.ts>)',
    '[win](C:\\Users\\me\\a.ts)',
    '[enc](java%73cript:alert(1))',
  ].join('\n')

  const html = renderToStaticMarkup(createElement(MarkdownContent, { content: md }))
  const doc = parseHtml(html)

  assert.equal(doc.querySelectorAll('a').length, 0)
  assert.doesNotMatch(html, /javascript:/i)

  const badges = [...doc.querySelectorAll('[data-file-path]')].map((el) => ({
    text: el.textContent,
    path: el.getAttribute('data-file-path'),
    title: el.getAttribute('title'),
  }))
  assert.deepEqual(badges, [
    { text: '文件', path: 'notes/中文.md', title: 'notes/中文.md' },
    { text: 'a', path: 'my file.ts', title: 'my file.ts' },
    { text: 'win', path: 'C:\\Users\\me\\a.ts', title: 'C:\\Users\\me\\a.ts' },
  ])
})

test('MarkdownContent renders #anchor links and GFM footnotes without file badges, target=_blank, or visible Footnotes heading, and isolates IDs across messages', () => {
  const md1 = [
    '先看 [跳到](#section)，再看结论[^1]。',
    '',
    '[^1]: 来源说明一',
  ].join('\n')
  const md2 = [
    '第二条消息的结论[^1]。',
    '',
    '[^1]: 来源说明二',
  ].join('\n')

  const doc = parseHtml(
    renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(MarkdownContent, { content: md1 }),
        createElement(MarkdownContent, { content: md2 }),
      ),
    ),
  )

  assert.equal(doc.querySelectorAll('[data-file-path]').length, 0)

  const sectionLink = doc.querySelector('a[href="#section"]')
  assert.ok(sectionLink)
  assert.equal(sectionLink.getAttribute('target'), null)
  assert.equal(sectionLink.getAttribute('rel'), null)

  const fnRefs = [...doc.querySelectorAll('a[data-footnote-ref]')]
  const fnBackrefs = [...doc.querySelectorAll('a[data-footnote-backref]')]
  const fnItems = [...doc.querySelectorAll('section[data-footnotes] li[id]')]
  assert.equal(fnRefs.length, 2)
  assert.equal(fnBackrefs.length, 2)
  assert.equal(fnItems.length, 2)

  // Footnote IDs across the two rendered messages must be unique and match each message's own hrefs.
  const refIds = fnRefs.map((el) => el.getAttribute('id'))
  const itemIds = fnItems.map((el) => el.getAttribute('id'))
  assert.notEqual(refIds[0], refIds[1])
  assert.notEqual(itemIds[0], itemIds[1])
  for (let i = 0; i < 2; i += 1) {
    assert.match(refIds[i] ?? '', /^md-[a-zA-Z0-9_-]+-fnref-1$/)
    assert.match(itemIds[i] ?? '', /^md-[a-zA-Z0-9_-]+-fn-1$/)
    assert.equal(fnRefs[i]?.getAttribute('href'), `#${itemIds[i]}`)
    assert.equal(fnRefs[i]?.getAttribute('target'), null)
    assert.equal(fnBackrefs[i]?.getAttribute('href'), `#${refIds[i]}`)
    assert.equal(fnBackrefs[i]?.getAttribute('target'), null)
  }

  const fnHeadings = [...doc.querySelectorAll('section[data-footnotes] h2')]
  assert.equal(fnHeadings.length, 2)
  for (const heading of fnHeadings) {
    assert.match(heading.getAttribute('class') ?? '', /\bsr-only\b/)
  }
})

test('MarkdownContent preserves bare URLs containing _, *, and ~ without emphasis or strikethrough slicing', () => {
  const md = [
    '代码 https://github.com/x/y/blob/main/src/__init__.py，完整保留。',
    '波浪 https://example.com/~a~ 以及 https://example.com/~a~/b。',
    '星号 https://example.com/*foo*/bar 和访问https://github.com/org/repo/blob/main/__main__.py。',
  ].join('\n')

  const doc = parseHtml(renderToStaticMarkup(createElement(MarkdownContent, { content: md })))

  assert.equal(doc.querySelectorAll('strong, em, del').length, 0)
  const links = [...doc.querySelectorAll('a')].map((a) => ({
    text: a.textContent,
    href: a.getAttribute('href'),
    target: a.getAttribute('target'),
    rel: a.getAttribute('rel'),
  }))
  assert.deepEqual(links, [
    {
      text: 'https://github.com/x/y/blob/main/src/__init__.py',
      href: 'https://github.com/x/y/blob/main/src/__init__.py',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      text: 'https://example.com/~a',
      href: 'https://example.com/~a',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      text: 'https://example.com/~a~/b',
      href: 'https://example.com/~a~/b',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      text: 'https://example.com/*foo*/bar',
      href: 'https://example.com/*foo*/bar',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    {
      text: 'https://github.com/org/repo/blob/main/__main__.py',
      href: 'https://github.com/org/repo/blob/main/__main__.py',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
  ])
})

test('MarkdownContent styles GFM task lists without bullet dots and handles link title and mailto links cleanly', () => {
  const md = [
    '- [x] done',
    '- [ ] todo',
    '',
    '[提示链接](https://example.com/hint "悬浮提示") 与 [发邮件](mailto:hi@example.com) 以及裸邮箱 user@example.com',
  ].join('\n')

  const doc = parseHtml(renderToStaticMarkup(createElement(MarkdownContent, { content: md })))
  const taskList = doc.querySelector('ul.contains-task-list')
  assert.ok(taskList)
  const ulClass = taskList.getAttribute('class') ?? ''
  assert.match(ulClass, /\blist-none\b/)
  assert.doesNotMatch(ulClass, /\blist-disc\b/)

  const items = [...taskList.querySelectorAll('li.task-list-item')]
  assert.equal(items.length, 2)
  const checkboxes = [...taskList.querySelectorAll('[role="checkbox"][aria-disabled="true"]')]
  assert.equal(checkboxes.length, 2)
  assert.equal(checkboxes[0]?.getAttribute('aria-checked'), 'true')
  assert.equal(checkboxes[1]?.getAttribute('aria-checked'), 'false')

  const links = [...doc.querySelectorAll('a')]
  assert.equal(links.length, 2)

  assert.equal(links[0]?.getAttribute('href'), 'https://example.com/hint')
  assert.equal(links[0]?.getAttribute('title'), '悬浮提示')
  assert.equal(links[0]?.getAttribute('target'), '_blank')
  assert.equal(links[0]?.getAttribute('rel'), 'noopener noreferrer')

  assert.equal(links[1]?.getAttribute('href'), 'mailto:hi@example.com')
  assert.equal(links[1]?.getAttribute('target'), null)
  assert.equal(links[1]?.getAttribute('rel'), null)
})

test('MarkdownContent parses trailing Markdown syntax after CJK-bounded bare URLs without leaking boundary markers', () => {
  const md = [
    '见 https://example.com/a，**重要**说明',
    '见 https://example.com/b，链接 [B](https://b.com)。',
    '见 https://example.com/c，`code` 片段',
    '见 https://example.com/d，~~删~~ 和 _斜体_',
    '见 https://example.com/e，[^1]',
    '先看 https://a.com，再看https://b.com，**完成**\r\n下一行 https://c.com/x/__init__.py，_好_',
    '',
    '[^1]: 脚注说明',
  ].join('\n')

  const html = renderToStaticMarkup(createElement(MarkdownContent, { content: md }))
  const doc = parseHtml(html)

  // No invisible boundary markers leaked into rendered HTML.
  assert.doesNotMatch(html, /\uFEFF/)

  // Trailing Markdown constructs are properly parsed into HTML elements.
  assert.deepEqual(
    [...doc.querySelectorAll('strong')].map((el) => el.textContent),
    ['重要', '完成'],
  )
  assert.deepEqual(
    [...doc.querySelectorAll('code')].map((el) => el.textContent),
    ['code'],
  )
  assert.deepEqual(
    [...doc.querySelectorAll('del')].map((el) => el.textContent),
    ['删'],
  )
  assert.deepEqual(
    [...doc.querySelectorAll('em')].map((el) => el.textContent),
    ['斜体', '好'],
  )

  // Single line breaks (including CRLF) are preserved via remark-breaks.
  const mainParagraph = doc.querySelector('div > p')
  assert.ok(mainParagraph)
  assert.equal(mainParagraph.querySelectorAll('br').length, 6)

  // External links + explicit Markdown link [B](https://b.com) are all intact (including __init__.py).
  const externalLinks = [...doc.querySelectorAll('a[target="_blank"]')].map((a) => ({
    text: a.textContent,
    href: a.getAttribute('href'),
  }))
  assert.deepEqual(externalLinks, [
    { text: 'https://example.com/a', href: 'https://example.com/a' },
    { text: 'https://example.com/b', href: 'https://example.com/b' },
    { text: 'B', href: 'https://b.com' },
    { text: 'https://example.com/c', href: 'https://example.com/c' },
    { text: 'https://example.com/d', href: 'https://example.com/d' },
    { text: 'https://example.com/e', href: 'https://example.com/e' },
    { text: 'https://a.com', href: 'https://a.com' },
    { text: 'https://b.com', href: 'https://b.com' },
    { text: 'https://c.com/x/__init__.py', href: 'https://c.com/x/__init__.py' },
  ])

  // Footnote after URL + Chinese comma resolves cleanly.
  assert.equal(doc.querySelectorAll('a[data-footnote-ref]').length, 1)
  assert.match(doc.querySelector('section[data-footnotes] li')?.textContent ?? '', /脚注说明/)
})

test('MarkdownContent preserves explicit angle-bracket and Markdown links intact and degrades empty # links to plain text', () => {
  const md = [
    '尖括号 <https://example.com/a，b>',
    '',
    '显式链接 [https://a.com，看](https://a.com，看)',
    '',
    '空锚点 [x](#)',
  ].join('\n')

  const doc = parseHtml(renderToStaticMarkup(createElement(MarkdownContent, { content: md })))
  assert.equal(doc.querySelectorAll('[data-file-path]').length, 0)

  const links = [...doc.querySelectorAll('a')].map((a) => ({
    text: a.textContent,
    href: a.getAttribute('href'),
    target: a.getAttribute('target'),
  }))
  assert.deepEqual(links, [
    {
      text: 'https://example.com/a，b',
      href: 'https://example.com/a%EF%BC%8Cb',
      target: '_blank',
    },
    {
      text: 'https://a.com，看',
      href: 'https://a.com%EF%BC%8C%E7%9C%8B',
      target: '_blank',
    },
  ])

  const paragraphs = [...doc.querySelectorAll('p')].map((p) => p.textContent)
  assert.equal(paragraphs[2], '空锚点 x')
  assert.equal(classifyLinkTarget('#').kind, 'unsafe')
})

test('MarkdownContent does not pollute explicit link or image destinations with boundary markers and handles leading UTF-8 BOM', () => {
  const cases = [
    {
      md: 'https://a.com，[链接](https://b.com)。',
      expectedLinks: [
        { text: 'https://a.com', href: 'https://a.com' },
        { text: '链接', href: 'https://b.com' },
      ],
    },
    {
      md: 'https://a.com，[链接](https://b.com/x?y=1)。',
      expectedLinks: [
        { text: 'https://a.com', href: 'https://a.com' },
        { text: '链接', href: 'https://b.com/x?y=1' },
      ],
    },
    {
      md: 'https://a.com，![图](https://b.com/p.png)。',
      expectedLinks: [
        { text: 'https://a.com', href: 'https://a.com' },
        { text: '图', href: 'https://b.com/p.png' },
      ],
    },
    {
      md: 'https://a.com，https://b.com，[链接](https://c.com/p?k=v)，**重点**。',
      expectedLinks: [
        { text: 'https://a.com', href: 'https://a.com' },
        { text: 'https://b.com', href: 'https://b.com' },
        { text: '链接', href: 'https://c.com/p?k=v' },
      ],
      expectedStrong: ['重点'],
    },
  ]

  for (const { md, expectedLinks, expectedStrong } of cases) {
    const html = renderToStaticMarkup(createElement(MarkdownContent, { content: md }))
    const doc = parseHtml(html)

    assert.equal(doc.querySelectorAll('img').length, 0)
    assert.doesNotMatch(html, /\uFEFF|%EF%BB%BF/i)

    const links = [...doc.querySelectorAll('a')].map((a) => ({
      text: a.textContent,
      href: a.getAttribute('href'),
    }))
    assert.deepEqual(links, expectedLinks)

    if (expectedStrong) {
      assert.deepEqual(
        [...doc.querySelectorAll('strong')].map((el) => el.textContent),
        expectedStrong,
      )
    }
  }

  // Leading UTF-8 BOM must not shift micromark offsets and prevent re-parsing trailing Markdown.
  const bomHtml = renderToStaticMarkup(
    createElement(MarkdownContent, { content: '\uFEFF开头 https://a.com，**粗**' }),
  )
  const bomDoc = parseHtml(bomHtml)
  assert.doesNotMatch(bomHtml, /\uFEFF|%EF%BB%BF/i)
  assert.deepEqual(
    [...bomDoc.querySelectorAll('a')].map((a) => ({
      text: a.textContent,
      href: a.getAttribute('href'),
    })),
    [{ text: 'https://a.com', href: 'https://a.com' }],
  )
  assert.deepEqual(
    [...bomDoc.querySelectorAll('strong')].map((el) => el.textContent),
    ['粗'],
  )

  // Trailing punctuation trimmed by GFM (_, ., *, ~, !) must not leave U+FEFF behind in DOM text.
  const trailingPunctMd = [
    '见 https://a.com/x.，看',
    '见 https://a.com/x_，看',
    '见 https://a.com/x*，看',
    '见 https://a.com/x~，看',
    '见 https://a.com/x!，**强调**',
  ].join('\n')
  const trailingPunctHtml = renderToStaticMarkup(
    createElement(MarkdownContent, { content: trailingPunctMd }),
  )
  const trailingPunctDoc = parseHtml(trailingPunctHtml)
  assert.doesNotMatch(trailingPunctHtml, /\uFEFF/)
  assert.deepEqual(
    [...trailingPunctDoc.querySelectorAll('strong')].map((el) => el.textContent),
    ['强调'],
  )
  assert.equal(trailingPunctDoc.querySelectorAll('a[target="_blank"]').length, 5)

  // Author-supplied percent-encoded %EF%BB%BF in an explicit URL must remain intact.
  const encodedBomDoc = parseHtml(
    renderToStaticMarkup(
      createElement(MarkdownContent, {
        content: '原文 [x](https://b.com/%EF%BB%BF) 与 https://a.com，**粗**',
      }),
    ),
  )
  assert.equal(
    encodedBomDoc.querySelector('a')?.getAttribute('href'),
    'https://b.com/%EF%BB%BF',
  )
})
