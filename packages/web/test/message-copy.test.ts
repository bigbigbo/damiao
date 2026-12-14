import assert from 'node:assert/strict'
import test from 'node:test'
import { EventSeq, MessageId, type Message } from '@damiao/contracts'
import { JSDOM } from 'jsdom'

test('MessageItem copies raw message content with clipboard API, execCommand fallback, and transient status feedback', async (context) => {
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
  const { MessageItem } = await import('../src/components/MessageItem.js')
  const root = createRoot(window.document.getElementById('root')!)

  context.after(async () => {
    await act(() => root.unmount())
    window.close()
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const stamp = '2026-11-27T08:00:00.000Z'
  const userMessage: Message = {
    id: MessageId.make('msg-user'),
    seq: EventSeq.make(1),
    threadId: null,
    role: 'user',
    content: '帮我记一下明早 9 点开会',
    refs: [],
    version: 1,
    createdAt: stamp,
  }
  const assistantMessage: Message = {
    id: MessageId.make('msg-assistant'),
    seq: EventSeq.make(2),
    threadId: null,
    role: 'assistant',
    content: '**好的**，已经记下：\n- 明早 `09:00` 会议',
    refs: [],
    version: 1,
    createdAt: stamp,
  }
  const systemMessage: Message = {
    id: MessageId.make('msg-system'),
    seq: EventSeq.make(3),
    threadId: null,
    role: 'system',
    content: '定时提醒：明早 9 点开会',
    refs: [],
    version: 1,
    createdAt: stamp,
  }
  const blankMessage: Message = {
    id: MessageId.make('msg-blank'),
    seq: EventSeq.make(4),
    threadId: null,
    role: 'assistant',
    content: '   ',
    refs: [],
    version: 1,
    createdAt: stamp,
  }

  const written: string[] = []
  let failClipboard = false
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (failClipboard) throw new Error('clipboard blocked')
        written.push(text)
      },
    },
  })

  await act(() => root.render(createElement(
    'div',
    null,
    createElement(MessageItem, { message: userMessage }),
    createElement(MessageItem, { message: assistantMessage }),
    createElement(MessageItem, { message: systemMessage }),
    createElement(MessageItem, { message: blankMessage }),
  )))

  const query = (id: string) => window.document.querySelector<HTMLButtonElement>(`[data-testid="message-copy-${id}"]`)
  const userBtn = query('msg-user')!
  const assistantBtn = query('msg-assistant')!
  const systemBtn = query('msg-system')!
  assert.ok(userBtn)
  assert.ok(assistantBtn)
  assert.ok(systemBtn)
  assert.equal(query('msg-blank'), null)

  // Copy via Clipboard API
  await act(async () => { assistantBtn.click() })
  assert.deepEqual(written, [assistantMessage.content])
  assert.equal(assistantBtn.dataset.copyStatus, 'copied')
  assert.equal(assistantBtn.textContent, '已复制')

  // Fallback via execCommand when Clipboard API fails
  failClipboard = true
  let fallbackCopied = ''
  window.document.execCommand = ((command: string) => {
    assert.equal(command, 'copy')
    const active = window.document.activeElement as HTMLTextAreaElement | null
    fallbackCopied = active?.value ?? ''
    return true
  }) as typeof window.document.execCommand

  await act(async () => { userBtn.click() })
  assert.equal(fallbackCopied, userMessage.content)
  assert.equal(userBtn.dataset.copyStatus, 'copied')
  assert.equal(window.document.querySelectorAll('textarea').length, 0)

  // Both Clipboard API and execCommand fail -> shows failed status cleanly
  window.document.execCommand = (() => false) as typeof window.document.execCommand
  await act(async () => { systemBtn.click() })
  assert.equal(systemBtn.dataset.copyStatus, 'failed')
  assert.equal(systemBtn.textContent, '复制失败')
})
