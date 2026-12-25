import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act } from 'react'

export async function openSelect(trigger: HTMLElement) {
  const { ownerDocument } = trigger
  await act(() => {
    trigger.focus()
    trigger.dispatchEvent(new ownerDocument.defaultView!.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  const list = ownerDocument.getElementById(trigger.getAttribute('aria-controls')!)
  assert.equal(list?.getAttribute('role'), 'listbox')
  return list!
}

export async function chooseSelectOption(trigger: HTMLElement, label: string) {
  const list = trigger.getAttribute('aria-expanded') === 'true'
    ? trigger.ownerDocument.getElementById(trigger.getAttribute('aria-controls')!)!
    : await openSelect(trigger)
  const option = [...list.querySelectorAll<HTMLElement>('[role=option]')].find((item) => item.textContent === label)
  assert.ok(option, `Missing option: ${label}`)
  await act(() => {
    option.dispatchEvent(new trigger.ownerDocument.defaultView!.PointerEvent('pointerdown', { pointerType: 'mouse', bubbles: true }))
    option.click()
  })
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
}

export function mountDom(url = 'https://workspace.test') {
  const dom = new JSDOM('<div id="root"></div>', {
    url,
    pretendToBeVisual: true,
    beforeParse(window) {
      // Exercise the no-renderer path without jsdom's unimplemented canvas diagnostics.
      window.HTMLCanvasElement.prototype.getContext = () => null
    },
  })
  const { window } = dom
  let focused = true
  window.document.hasFocus = () => focused
  const desktop = Object.assign(new window.EventTarget(), { matches: false })
  const reduced = Object.assign(new window.EventTarget(), { matches: false })
  window.matchMedia = (query: string) => query === '(min-width: 48rem)' ? desktop : reduced
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const globals = {
    window, self: window, document: window.document, scrollTo() {}, IS_REACT_ACT_ENVIRONMENT: true,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    Event: window.Event, KeyboardEvent: window.KeyboardEvent,
    HTMLButtonElement: window.HTMLButtonElement, HTMLFieldSetElement: window.HTMLFieldSetElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLSlotElement: window.HTMLSlotElement,
    HTMLIFrameElement: window.HTMLIFrameElement, ShadowRoot: window.ShadowRoot,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    CSS: { escape: (value: string) => value, supports: () => false },
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  return {
    window,
    setFocused(value: boolean) {
      focused = value
      window.dispatchEvent(new window.Event(value ? 'focus' : 'blur'))
    },
    setDesktop(value: boolean) {
      desktop.matches = value
      desktop.dispatchEvent(new window.Event('change'))
    },
    restore() {
      window.close()
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      }
    },
  }
}
