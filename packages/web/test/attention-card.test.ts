import assert from 'node:assert/strict'
import test from 'node:test'
import { LoopId } from '@damiao/contracts'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AttentionPsBar } from '../src/components/AttentionCard.js'

test('a standalone P.S. renders safe source links in a new tab and blocks dangerous Markdown destinations', () => {
  const html = renderToStaticMarkup(createElement(AttentionPsBar, { ps: {
    kind: 'attention_ps', touchId: 'touch-1', loopId: LoopId.make('loop-1'), options: [],
    line: '已核实，[DEMO-42](<https://example.test/task?a=1&b=2>)。\n\n另有 [HTTP](http://example.test)；[脚本](javascript:alert%281%29) [数据](data:text/html,unsafe)',
  } }))
  const document = new JSDOM(html).window.document
  const links = [...document.querySelectorAll('a')]
  assert.deepEqual(links.map((link) => [link.textContent, link.getAttribute('href'), link.target]), [
    ['DEMO-42', 'https://example.test/task?a=1&b=2', '_blank'], ['HTTP', 'http://example.test', '_blank'],
  ])
  assert.ok(links.every((link) => link.rel.includes('noopener')))
  assert.doesNotMatch(html, /href="(?:javascript|data):/iu)
  const paragraphs = [...document.querySelectorAll('p')]
  assert.deepEqual(paragraphs.map((paragraph) => paragraph.textContent), ['已核实，DEMO-42。', '另有 HTTP；脚本 数据'])
  assert.equal(paragraphs[0]?.parentElement, paragraphs[1]?.parentElement)
  assert.doesNotMatch(html, /(?:\]:inline|text-\[12\.5px\]|damiao-text-primary|items-center)/u)
})
