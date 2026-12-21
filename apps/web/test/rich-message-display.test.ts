import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { mountDom } from './workspace-dom.js'

async function setup(context: TestContext) {
  const { window, restore } = mountDom()
  const { act, createElement, StrictMode } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MarkdownContent } = await import('../src/components/MarkdownContent.js')
  const { document } = window
  const root = createRoot(document.getElementById('root')!)
  const clipboard = new Map<string, string>()
  document.execCommand = () => {
    const event = new window.Event('copy', { cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { setData: (type: string, value: string) => clipboard.set(type, value) } })
    document.dispatchEvent(event)
    if (!event.defaultPrevented) clipboard.set('text/plain', document.querySelector('textarea')!.value)
    return true
  }
  context.after(async () => {
    await act(() => root.unmount())
    restore()
  })
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => query<T>(`[data-testid="${id}"]`)
  return {
    act, document, byId, query, clipboard,
    render(content: string, options: { streaming?: boolean; exportMode?: boolean } = {}) {
      return act(async () => { root.render(createElement(StrictMode, null, createElement(MarkdownContent, { content, ...options }))) })
    },
    click(button: HTMLElement) { return act(async () => { button.click() }) },
    async until(check: () => unknown) {
      for (let i = 0; i < 250 && !check(); i += 1) await act(() => delay(10))
      assert.ok(check(), document.getElementById('root')?.textContent ?? '')
    },
  }
}

test('real Shiki tokens upgrade plain streaming code without changing its text or copy payload; diff styles individual lines', async (context) => {
  const { render, query, document, until, click, byId, clipboard } = await setup(context)
  await render('```ts\nconst pending = ', { streaming: true })
  assert.equal(query('pre code')?.textContent, 'const pending = ')
  assert.equal(query('[data-highlighted]'), null)

  const code = 'const ready: boolean = true\n\nconsole.log(ready)'
  const diff = '---\ta/file\n+++\tb/file\n@@ -1 +1 @@\n-old\n+new\n context'
  await render(`\`\`\`ts\n${code}\n\`\`\`\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n\`\`\`unknown-grammar\nfallback\n\`\`\``)
  await until(() => query('[data-highlighted="true"] span[style*="color"]'))
  assert.equal(query('pre code')?.textContent, code)
  const blocks = document.querySelectorAll('[data-testid="markdown-code-block"]')
  assert.equal(blocks[1]?.querySelector('code')?.textContent, diff)
  assert.deepEqual([...blocks[1]!.querySelectorAll('[data-diff-line]')].map((line) => [line.getAttribute('data-diff-line'), line.textContent]), [
    ['hunk', '---\ta/file'], ['hunk', '+++\tb/file'], ['hunk', '@@ -1 +1 @@'], ['remove', '-old'], ['add', '+new'],
  ])
  assert.equal(blocks[2]?.querySelector('code')?.textContent, 'fallback')
  await click(byId('markdown-code-copy')!)
  assert.equal(clipboard.get('text/plain'), code)
  assert.equal(byId('markdown-code-copy')?.dataset.copyStatus, 'copied')
  await click(blocks[1]!.querySelector('button')!)
  assert.equal(clipboard.get('text/plain'), diff)
})

test('all five callout types use semantic cards, copy content without alert chrome, and export without controls', async (context) => {
  const { render, document, byId, click, clipboard } = await setup(context)
  const markdown = [
    '> [!NOTE]\n> **Details**\n>\n> - One\n> - Two',
    '> [!tip]\n>\n> Tip body',
    '> [!IMPORTANT]\n> Important body',
    '> [!wArNiNg] Release **window**\n> Release body',
    '> [!CAUTION]\n> Caution body',
    '> Ordinary quotation',
    '> [!UNKNOWN]\n> Still a quotation',
    '> \\[!NOTE]\n> An escaped marker is a quotation',
  ].join('\n\n')
  await render(markdown)
  const callouts = () => [...document.querySelectorAll<HTMLElement>('[data-testid="markdown-callout"]')]
  assert.deepEqual(callouts().map((card) => card.dataset.calloutType), ['note', 'tip', 'important', 'warning', 'caution'])
  assert.equal(callouts()[0]?.querySelector('ul li')?.textContent, 'One')
  assert.equal(callouts()[3]?.querySelector('.markdown-callout-header span')?.textContent, 'Release window')
  assert.equal(document.querySelectorAll('[data-testid="markdown-blockquote"]').length, 3)
  assert.match(byId('markdown-blockquote')!.textContent!, /Ordinary quotation/)
  await click(callouts()[3]!.querySelector('button')!)
  assert.equal(clipboard.get('text/plain'), 'Release window\n\nRelease body')
  assert.equal(clipboard.get('text/html'), '<p>Release window</p><p>Release body</p>')

  await render(markdown, { exportMode: true })
  assert.equal(callouts().length, 5)
  assert.equal(document.querySelector('.share-card-markdown button'), null)
  assert.equal(document.querySelector('.share-card-markdown blockquote')?.textContent?.trim(), 'Ordinary quotation')
})

test('details support nested Markdown and native toggling, preserve fenced literals, and strip raw HTML', async (context) => {
  const { render, query, document, click } = await setup(context)
  const markdown = [
    '<details><summary>Release notes</summary>',
    '**Contiguous Markdown**',
    '',
    '- First',
    '- Second',
    '',
    '<details open="">',
    '',
    '<summary>',
    'More',
    'notes',
    '</summary>',
    'Nested **body**',
    '</details>',
    '',
    '```html',
    '<details><summary>Literal</summary>',
    '</details>',
    '```',
    '',
    '<script>ignored</script>',
    '<img src="https://invalid.test/image" onerror="ignored">',
    '</details>',
    '',
    '<details open="open"><summary>Compact</summary>**Inline body**</details>',
    '',
    '<details onclick="ignored"><summary style="color:red">Raw</summary></details>',
    '',
    '<iframe src="https://invalid.test/frame"></iframe>',
    '',
    '[unsafe](javascript:ignored) and ![external alt](https://example.test/a.png)',
  ].join('\n')
  await render(markdown)
  const details = () => [...document.querySelectorAll<HTMLDetailsElement>('[data-testid="markdown-details"]')]
  assert.equal(details().length, 3)
  assert.equal(details()[0]?.open, false)
  assert.equal(details()[0]?.firstElementChild?.textContent, 'Release notes')
  assert.equal(details()[0]?.querySelector('strong')?.textContent, 'Contiguous Markdown')
  assert.equal(details()[1]?.open, true)
  assert.equal(details()[1]?.firstElementChild?.textContent, 'More notes')
  assert.equal(details()[1]?.querySelector('strong')?.textContent, 'body')
  assert.equal(details()[2]?.open, true)
  assert.equal(details()[2]?.querySelector('strong')?.textContent, 'Inline body')
  assert.equal(query('pre code')?.textContent, '<details><summary>Literal</summary>\n</details>')
  assert.equal(query('script, iframe, img, [onclick], [onerror], [href^="javascript:"]'), null)
  assert.equal(query('a[href="https://example.test/a.png"]')?.textContent, 'external alt')
  await click(details()[0]!.querySelector('summary')!)
  assert.equal(details()[0]?.open, true)
  await click(details()[0]!.querySelector('summary')!)
  assert.equal(details()[0]?.open, false)

  await render(markdown, { exportMode: true })
  assert.ok(details().every((detail) => detail.open))
  assert.match(details()[0]!.textContent!, /Second/)
  await render('<details><summary>Pending</summary>\n**Unfinished**', { streaming: true })
  assert.equal(query('strong')?.textContent, 'Unfinished')
})

test('CJK bare URL repair preserves details and callouts and reparses their Markdown bodies', async (context) => {
  const { render, query, document } = await setup(context)
  await render([
    '查看 https://example.com/a，**重要**',
    '',
    '<details><summary>展开</summary>',
    '阅读 https://example.com/b，*详情*',
    '',
    '> [!tip]',
    '> 参阅 https://example.com/c，**说明**',
    '</details>',
    '',
    '> [!NOTE] 自定义标题',
    '> 提示内容',
    '',
    '> \\[!NOTE]',
    '> 转义后的引用',
  ].join('\n'))
  assert.equal(query('p > strong')?.textContent, '重要')
  assert.equal(query('details > summary')?.textContent, '展开')
  assert.equal(query('details em')?.textContent, '详情')
  assert.equal(query('details [data-callout-type="tip"] .markdown-rich-body strong')?.textContent, '说明')
  assert.match(query('[data-callout-type="note"]')?.textContent ?? '', /自定义标题.*提示内容/s)
  assert.match(query('[data-testid="markdown-blockquote"]')?.textContent ?? '', /\[!NOTE\]/)
  assert.deepEqual([...document.querySelectorAll('a[href]')].map((link) => link.getAttribute('href')), [
    'https://example.com/a', 'https://example.com/b', 'https://example.com/c',
  ])
  assert.doesNotMatch(document.getElementById('root')?.textContent ?? '', /\uFEFF/)
})

test('Mermaid renders real inert SVG, reacts to dark mode, toggles source, previews, and falls back without error DOM', async (context) => {
  const { render, query, byId, document, until, act, click, clipboard } = await setup(context)
  const blobs: Blob[] = []
  context.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    blobs.push(blob)
    return `blob:diagram-${blobs.length}`
  })
  const revoke = context.mock.method(URL, 'revokeObjectURL', () => {})
  const source = 'flowchart LR\n  A[Start] --> B[End]'
  const fence = (code: string) => `\`\`\`mermaid\n${code}\n\`\`\``
  await render('```mermaid\nflowchart LR\n A[', { streaming: true })
  await render(fence(source), { streaming: true })
  assert.match(query('[role="status"]')!.textContent!, /生成后/)
  assert.equal(query('pre code')?.textContent, source)
  assert.equal(blobs.length, 0)
  await render(fence(source), { exportMode: true })
  assert.equal(byId('markdown-mermaid-block'), null)
  assert.equal(query('pre code')?.textContent?.trimEnd(), source)
  assert.equal(blobs.length, 0)

  await render(fence(source))
  await until(() => query('img[alt="Mermaid 图表"]'))
  const image = (index: number) => query(`img[src="blob:diagram-${index}"]`)
  const light = await blobs[0]!.text()
  assert.equal(blobs[0]?.type, 'image/svg+xml')
  assert.match(light, /<svg[\s\S]+Start[\s\S]+End/)
  assert.ok(image(1))
  const button = (label: string) => [...byId('markdown-mermaid-block')!.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)!
  await click(button('源码'))
  assert.equal(button('源码').getAttribute('aria-pressed'), 'true')
  assert.equal(query('pre code')?.textContent, source)
  await click(byId('markdown-mermaid-copy')!)
  assert.equal(clipboard.get('text/plain'), source)
  await click(button('图表'))
  assert.ok(image(1))
  await click(button('放大'))
  await until(() => query('[role="dialog"] [aria-label="图表预览画布"] img'))
  assert.ok(query('[role="dialog"] input[type="range"]'))
  await click(query('[role="dialog"] [aria-label="关闭"]')!)
  await until(() => !query('[role="dialog"]'))

  await act(async () => { document.documentElement.classList.add('dark') })
  await until(() => image(2))
  const dark = await blobs[1]!.text()
  assert.notEqual(dark.replaceAll('damiao-mermaid-2', 'damiao-mermaid-1'), light)
  assert.deepEqual(revoke.mock.calls[0]?.arguments, ['blob:diagram-1'])

  for (const invalid of ['flowchart LR\n A[', '---\nconfig:\n  theme: forest\n---\n' + source, '%% note\n\n %% another note\n---\nconfig:\n  theme: forest\n---\n' + source]) {
    await render(fence(invalid))
    await until(() => query('[role="status"]')?.textContent?.includes('暂时无法显示'))
    assert.equal(query('pre code')?.textContent, invalid)
    assert.equal(document.body.children.length, 1)
    assert.equal(document.querySelector('svg[id^="damiao-mermaid"], [id^="dmermaid"], .error-icon'), null)
    assert.equal(blobs.length, 2)
  }
})

test('nested and ordered checklists count direct tasks only and preserve table, path and export semantics', async (context) => {
  const { render, document, query, byId } = await setup(context)
  const markdown = [
    '# Release plan',
    'See [`config.ts`](/tmp/config.ts) and `ready`.',
    '3. [x] Deploy\n   - [ ] Follow-up\n4. [ ] Announce\n5. Ordinary step',
    '- [ ] Single',
    'Another list:',
    '- [x] Loose done\n\n- [ ] Loose open',
    '| Status | Count |\n| --- | ---: |\n| Ready | 12 |',
  ].join('\n\n')
  await render(markdown)
  const badges = [...document.querySelectorAll('[data-testid="markdown-checklist-progress"]')]
  assert.deepEqual(badges.map((badge) => badge.textContent), ['1/2', '1/2'])
  assert.equal(badges[0]?.getAttribute('aria-label'), '已完成 1 / 2 项')
  assert.equal(query('ol')?.getAttribute('start'), '3')
  assert.equal(query('ol li[data-task-complete="true"] > .markdown-task-label')?.textContent?.trim(), 'Deploy')
  assert.equal(query('ol ul [role="checkbox"]')?.getAttribute('aria-checked'), 'false')
  assert.match(query('li[data-task-complete="true"] > p')?.textContent ?? '', /Loose done/)
  assert.equal(document.querySelectorAll('[role="checkbox"][aria-disabled="true"]').length, 6)
  assert.equal(query('input'), null)
  assert.ok(query('[data-file-path="/tmp/config.ts"]'))
  assert.equal(byId('markdown-table')?.querySelector('td:last-child')?.textContent, '12')
  assert.ok(byId('markdown-table-copy'))
  await render(markdown, { exportMode: true })
  assert.ok(query('.share-card-checkbox[data-checked="true"] svg'))
  assert.equal(byId('markdown-table-copy'), null)
})
