import { JSDOM } from 'jsdom'

export function mountDom() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://workspace.test', pretendToBeVisual: true })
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
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    CSS: { escape: (value: string) => value },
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
