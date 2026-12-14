import assert from 'node:assert/strict'
import test from 'node:test'
import { Effect } from 'effect'
import { JSDOM } from 'jsdom'
import type { ComposerSubmission } from '../src/components/Composer.js'
import { createApiClient } from '../src/services/api.js'

test('the composer selects and pastes images, preserves text paste, and submits only surviving local paths', async (context) => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true })
  const { window } = dom
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const oldGlobals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { Composer } = await import('../src/components/Composer.js')
  const root = createRoot(window.document.getElementById('root')!)
  const revoke = context.mock.method(URL, 'revokeObjectURL')
  context.after(async () => {
    await act(() => root.unmount())
    window.close()
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const uploads: string[] = []
  const submissions: ComposerSubmission[] = []
  let releaseUpload: (() => void) | undefined
  let failSend = false
  const api = createApiClient({
    getToken: () => 'local-token',
    async fetchImpl(url, options) {
      assert.equal(url, '/v1/attachments/images')
      assert.equal(options?.method, 'POST')
      const headers = new Headers(options.headers)
      assert.equal(headers.get('Authorization'), 'Bearer local-token')
      assert.equal(headers.has('Content-Type'), false)
      assert.ok(options.body instanceof FormData)
      const file = options.body.get('file')
      assert.ok(file instanceof File)
      uploads.push(file.name)
      if (file.name === 'pasted.png') await new Promise<void>((resolve) => { releaseUpload = resolve })
      return Response.json({ path: `/tmp/uploads/${file.name}`, filename: file.name, size: file.size, mimeType: file.type })
    },
  })
  await act(() => root.render(createElement(Composer, {
    placeholder: '输入', uploadImage: api.uploadImage,
    async onSubmit(payload) {
      if (failSend) throw new Error('暂时无法发送')
      submissions.push(payload)
    },
  })))
  const get = <Element extends HTMLElement = HTMLElement>(selector: string) => window.document.querySelector<Element>(selector)!
  const fileInput = get<HTMLInputElement>('input[type=file]')
  assert.equal(fileInput.accept, 'image/*')
  assert.equal(fileInput.multiple, true)
  const picker = context.mock.method(fileInput, 'click', () => {})
  await act(() => get('[aria-label="上传图片"]').click())
  assert.equal(picker.mock.callCount(), 1)
  const file = (name: string) => new File(['mock png bytes'], name, { type: 'image/png' })
  await act(async () => {
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file('removed.png'), file('selected.png')] })
    fileInput.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.deepEqual(uploads, ['removed.png', 'selected.png'])
  assert.equal(get('[aria-label="待发送图片"]').querySelectorAll('img[src^="blob:"]').length, 2)
  await act(() => get('[aria-label="移除图片 removed.png"]').click())
  assert.equal(revoke.mock.callCount(), 1)

  const textarea = get<HTMLTextAreaElement>('textarea')
  await act(() => textarea.focus())
  function paste(items: unknown[] = []) {
    const event = new window.Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: [], items } })
    textarea.dispatchEvent(event)
    return event.defaultPrevented
  }
  assert.equal(paste(), false)
  await act(() => assert.equal(paste([{ kind: 'file', type: 'image/png', getAsFile: () => file('pasted.png') }]), true))
  assert.match(get('[role="status"]').textContent, /正在上传图片/)
  assert.equal(get<HTMLButtonElement>('[aria-label="发送消息"]').disabled, true)
  await act(() => releaseUpload!())
  const enter = () => act(async () => { textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  failSend = true
  await enter()
  assert.ok(get('[aria-label="待发送图片"]'))
  assert.match(window.document.body.textContent!, /暂时无法发送/)
  failSend = false
  await enter()
  assert.deepEqual(submissions, [{ content: '/tmp/uploads/selected.png\n/tmp/uploads/pasted.png' }])
  assert.equal(get('[aria-label="待发送图片"]'), null)
  assert.equal(revoke.mock.callCount(), 3)

  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '看一下图片')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
    Object.defineProperty(fileInput, 'files', { value: [file('another.png')] })
    fileInput.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await act(async () => { get('[aria-label="发送消息"]').click() })
  assert.deepEqual(submissions[1], { content: '看一下图片\n/tmp/uploads/another.png' })
  const brokenApi = createApiClient({ getToken: () => 'local-token', fetchImpl: async () => Response.json({ path: '/tmp/image.png' }) })
  await assert.rejects(Effect.runPromise(brokenApi.uploadImage(file('bad-response.png'))), /Missing key/)
})
