import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, MessageId, type Message } from '@damiao/contracts'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageItem } from '../src/components/MessageItem.js'
import { createConversationNotifications } from '../src/services/conversationNotifications.js'
import { createConversationUnread } from '../src/services/conversationUnread.js'

const message: Message = {
  id: MessageId.make('history'), seq: EventSeq.make(2), threadId: null, role: 'assistant',
  content: '', refs: [], version: 1, createdAt: '2026-12-17T06:00:00.000Z',
}

test('a standalone historical note renders its original Markdown body once with safe links', () => {
  const content = '已核实，[DEMO-42](<https://example.test/task?a=1&b=2>)。\n\n另有 [HTTP](http://example.test)；[脚本](javascript:alert%281%29) [数据](data:text/html,unsafe)'
  const html = renderToStaticMarkup(createElement(MessageItem, { message: { ...message, content, refs: [{
    kind: 'attention_ps', touchId: 'touch-1', loopId: 'loop-1', options: [], line: content,
  }] } }))
  const document = new JSDOM(html).window.document
  const links = [...document.querySelectorAll('a')]
  assert.deepEqual(links.map((link) => [link.textContent, link.getAttribute('href'), link.target]), [
    ['DEMO-42', 'https://example.test/task?a=1&b=2', '_blank'], ['HTTP', 'http://example.test', '_blank'],
  ])
  assert.ok(links.every((link) => link.rel.includes('noopener')))
  assert.doesNotMatch(html, /href="(?:javascript|data):/iu)
  const paragraphs = [...document.querySelectorAll('[data-testid="assistant-reply-body-history"] p')]
  assert.deepEqual(paragraphs.map((paragraph) => paragraph.textContent), ['已核实，DEMO-42。', '另有 HTTP；脚本 数据'])
  assert.equal(paragraphs[0]?.parentElement, paragraphs[1]?.parentElement)
})

test('historical attached refs retain missing text, without duplicate content or retired actions', () => {
  const html = renderToStaticMarkup(createElement(MessageItem, { message: {
    ...message,
    content: '已确认工作范围。',
    refs: [
      { kind: 'attention_ps', line: '已确认工作范围。', options: [{ id: 'dismiss', label: '忽略这条' }] },
      { kind: 'attention_ps', line: '另有历史附注', options: [{ id: 'next', label: '下一条' }] },
      { kind: 'attention_card', prep: '另有历史附注', receipt: '旧卡片回执' },
      { kind: 'attention_receipt', title: '旧事项', summary: '已核实交付' },
      { kind: 'loop_capture', echo: '记下发布后的回归检查' },
    ],
  } }))
  const body = new JSDOM(html).window.document.querySelector('[data-testid="assistant-reply-body-history"]')!
  assert.deepEqual([...body.querySelectorAll('p')].map((p) => p.textContent), [
    '已确认工作范围。', '另有历史附注', '旧卡片回执', '已核实交付', '记下发布后的回归检查',
  ])
  assert.doesNotMatch(html, /忽略这条|下一条|撤销|attention-option/)
})

test('historical silent world facts remain one read-only timeline status row', () => {
  const content = '态势：周五 18:00 封版'
  const html = renderToStaticMarkup(createElement(MessageItem, { message: {
    ...message, content, silent: true, refs: [{ kind: 'world_fact_status', factId: 'freeze' }],
  } }))
  const row = new JSDOM(html).window.document.querySelector('[data-testid="world-fact-status-history"]')!
  assert.equal(row.textContent, content)
  assert.equal(row.querySelector('button,[data-testid="assistant-reply-body-history"],[aria-live]'), null)
})

test('a normal quiet assistant message counts as unread without a notification', () => {
  const unread = createConversationUnread()
  const notifications = createConversationNotifications(() => {})
  unread.select(null)
  notifications.select(null)
  const event = {
    type: 'message.created', entityId: message.id, seq: message.seq, version: 1, createdAt: message.createdAt,
    summary: { threadId: null, role: 'assistant', preview: '普通主动消息', quiet: true },
  }
  unread.receive(event)
  notifications.receive(event, '大喵', () => null)
  assert.equal(unread.getSnapshot().main, 1)
  assert.deepEqual(notifications.getToasts(), [])
  unread.dispose()
  notifications.dispose()
})
