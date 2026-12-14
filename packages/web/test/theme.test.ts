import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { JSDOM } from 'jsdom'
import { act, createElement, StrictMode } from 'react'
import {
  getThemeSnapshot,
  initTheme,
  setThemeMode,
  THEME_STORAGE_KEY,
  type ThemeMode,
} from '../src/services/theme.js'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const bootScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
const mediaQuery = '(prefers-color-scheme: dark)'

function setup(context: TestContext, prefersDark = false) {
  const dom = new JSDOM(html, { url: 'https://theme.test', runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom
  const media = Object.assign(new window.EventTarget(), { matches: prefersDark, media: mediaQuery })
  const matchMedia = context.mock.fn((query: string) => query === mediaQuery
    ? media
    : Object.assign(new window.EventTarget(), { matches: false, media: query }))
  Object.assign(window, { matchMedia })
  context.after(() => window.close())
  return {
    window,
    matchMedia,
    initialize: () => initTheme(window as unknown as Window),
    setSystemDark(dark: boolean) {
      media.matches = dark
      media.dispatchEvent(new window.Event('change'))
    },
  }
}

function assertDocument(doc: Document, resolved: 'dark' | 'light') {
  const root = doc.documentElement
  assert.equal(root.classList.contains('dark'), resolved === 'dark')
  assert.equal(root.dataset.theme, resolved)
  assert.equal(root.style.colorScheme, resolved)
  assert.equal(root.style.backgroundColor, resolved === 'dark' ? 'rgb(22, 21, 20)' : 'rgb(250, 248, 245)')
  assert.equal(doc.querySelector('meta[name="theme-color"]')?.getAttribute('content'), resolved === 'dark' ? '#161514' : '#faf8f5')
}

function assertMode(doc: Document, mode: ThemeMode, resolved: 'dark' | 'light') {
  assert.deepEqual(getThemeSnapshot(), { mode, resolved })
  assertDocument(doc, resolved)
}

test('inline bootstrap paints the selected canvas before app scripts or styles load', async (context) => {
  assert.ok(bootScript)
  for (const scenario of [
    { stored: null, systemDark: false, expected: 'light' },
    { stored: 'system', systemDark: true, expected: 'dark' },
    { stored: 'light', systemDark: true, expected: 'light' },
    { stored: 'dark', systemDark: false, expected: 'dark' },
    { stored: 'invalid', systemDark: true, expected: 'dark' },
    { stored: 'blocked', systemDark: true, expected: 'dark' },
  ] as const) {
    await context.test(JSON.stringify(scenario), (subtest) => {
      const { window, initialize } = setup(subtest, scenario.systemDark)
      if (scenario.stored === 'blocked') {
        Object.defineProperty(window, 'localStorage', { get() { throw new Error('storage denied') } })
      } else if (scenario.stored) {
        window.localStorage.setItem(THEME_STORAGE_KEY, scenario.stored)
      }

      window.eval(bootScript)
      assertDocument(window.document, scenario.expected)
      initialize()
      assertDocument(window.document, scenario.expected)
    })
  }
  await context.test('missing theme-color meta and throwing matchMedia degrade safely', (subtest) => {
    const { window, initialize } = setup(subtest, true)
    window.document.querySelector('meta[name="theme-color"]')?.remove()
    Object.assign(window, { matchMedia: () => { throw new Error('matchMedia unavailable') } })
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark')

    window.eval(bootScript)
    assert.equal(window.document.documentElement.classList.contains('dark'), true)
    assert.equal(window.document.documentElement.dataset.theme, 'dark')
    assert.equal(window.document.documentElement.style.colorScheme, 'dark')
    assert.equal(window.document.documentElement.style.backgroundColor, 'rgb(22, 21, 20)')

    initialize()
    assert.deepEqual(getThemeSnapshot(), { mode: 'dark', resolved: 'dark' })
    setThemeMode('system')
    assert.deepEqual(getThemeSnapshot(), { mode: 'system', resolved: 'light' })
    assert.equal(window.document.documentElement.classList.contains('dark'), false)
    assert.equal(window.document.documentElement.dataset.theme, 'light')
  })
})

test('system updates without mounted components, manual modes stay fixed, and choices persist', (context) => {
  const { window, initialize, matchMedia, setSystemDark } = setup(context)
  initialize()
  const initial = getThemeSnapshot()
  initialize()
  assert.equal(matchMedia.mock.callCount(), 1)
  assert.equal(getThemeSnapshot(), initial)
  assertMode(window.document, 'system', 'light')
  assert.equal(window.localStorage.getItem(THEME_STORAGE_KEY), null)

  setSystemDark(true)
  assertMode(window.document, 'system', 'dark')
  setThemeMode('light')
  assert.equal(window.localStorage.getItem(THEME_STORAGE_KEY), 'light')
  assertMode(window.document, 'light', 'light')
  setSystemDark(false)
  setSystemDark(true)
  assertMode(window.document, 'light', 'light')

  setThemeMode('dark')
  assert.equal(window.localStorage.getItem(THEME_STORAGE_KEY), 'dark')
  setSystemDark(false)
  assertMode(window.document, 'dark', 'dark')
  const reload = setup(context)
  reload.window.localStorage.setItem(THEME_STORAGE_KEY, window.localStorage.getItem(THEME_STORAGE_KEY)!)
  reload.initialize()
  assertMode(reload.window.document, 'dark', 'dark')
  setThemeMode('system')
  assert.equal(reload.window.localStorage.getItem(THEME_STORAGE_KEY), 'system')
  assertMode(reload.window.document, 'system', 'light')
  reload.setSystemDark(true)
  assertMode(reload.window.document, 'system', 'dark')
})

test('an unavailable storage getter or failing reads and writes still allow theme switching', (context) => {
  const blocked = setup(context, true)
  Object.defineProperty(blocked.window, 'localStorage', { get() { throw new Error('storage denied') } })
  blocked.initialize()
  assertMode(blocked.window.document, 'system', 'dark')
  setThemeMode('light')
  assertMode(blocked.window.document, 'light', 'light')

  const quota = setup(context)
  const storage = {
    getItem() { throw new Error('unavailable') },
    setItem: context.mock.fn(() => { throw new Error('quota exceeded') }),
  }
  Object.defineProperty(quota.window, 'localStorage', { value: storage })
  quota.initialize()
  assertMode(quota.window.document, 'system', 'light')
  setThemeMode('dark')
  assert.deepEqual(storage.setItem.mock.calls[0]?.arguments, [THEME_STORAGE_KEY, 'dark'])
  assertMode(quota.window.document, 'dark', 'dark')
  setThemeMode('system')
  quota.setSystemDark(true)
  assertMode(quota.window.document, 'system', 'dark')
})

test('localStorage changes from another tab sync while sessionStorage and unrelated keys are ignored', (context) => {
  const { window, initialize } = setup(context, true)
  initialize()
  const notify = (key: string | null, storageArea: Storage) => {
    window.dispatchEvent(new window.StorageEvent('storage', { key, storageArea }))
  }
  window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
  notify(THEME_STORAGE_KEY, window.sessionStorage)
  notify('another-setting', window.localStorage)
  assertMode(window.document, 'system', 'dark')
  notify(THEME_STORAGE_KEY, window.localStorage)
  assertMode(window.document, 'light', 'light')
  window.localStorage.clear()
  notify(null, window.localStorage)
  assertMode(window.document, 'system', 'dark')
})

test('expanded and collapsed sidebar controls and settings radios stay in sync under StrictMode', async (context) => {
  const { window, initialize, matchMedia, setSystemDark } = setup(context, true)
  const globals = {
    window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    MutationObserver: window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    CSS: { escape: (value: string) => value },
  }
  const savedGlobals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  initialize()
  const { createRoot } = await import('react-dom/client')
  const { Sidebar } = await import('../src/components/Sidebar.js')
  const { SettingsDialog } = await import('../src/components/SettingsDialog.js')
  const { createApiClient } = await import('../src/services/api.js')
  const { createConversationNotifications } = await import('../src/services/conversationNotifications.js')
  const notifications = createConversationNotifications(() => {})
  const api = createApiClient({ getToken: () => null })
  const client = new QueryClient()
  const root = createRoot(window.document.getElementById('root')!)
  context.after(async () => {
    await act(() => root.unmount())
    client.clear()
    notifications.dispose()
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const render = (collapsed: boolean, open: boolean) => act(() => root.render(
    createElement(StrictMode, null, createElement(QueryClientProvider, { client },
      createElement(Sidebar, {
        collapsed, layoutState: 'mainOnly', activeMiniAppId: null, miniApps: [],
        connectionTone: 'active', connectionLabel: '已连接',
        onSelectMain() {}, onSelectMiniApp() {}, onOpenSettings() {},
      }),
      createElement(SettingsDialog, {
        open, activeTab: 'soul', api, hasToken: false, connectionState: 'connected',
        cursorSeq: null, notifications,
        onOpenChange() {}, onSelectTab() {}, onUpdateToken() {}, onClearToken() {}, onForceResync() {},
      }),
    )),
  ))
  const shortcut = () => window.document.querySelector<HTMLButtonElement>('[data-testid="sidebar-theme-button"]')!
  const radio = (mode: ThemeMode) => window.document.querySelector<HTMLInputElement>(`[role="radiogroup"] input[value="${mode}"]`)!
  const checkShortcut = (label: string, icon: string) => {
    assert.match(shortcut().getAttribute('aria-label') ?? '', new RegExp(label))
    assert.ok(shortcut().querySelector(`.lucide-${icon}`))
  }

  await render(false, false)
  assert.equal(shortcut().textContent, '跟随系统')
  checkShortcut('外观：跟随系统', 'monitor')
  await act(() => shortcut().click())
  assertMode(window.document, 'light', 'light')
  checkShortcut('外观：浅色', 'sun')
  await render(false, true)
  assert.equal(radio('light').checked, true)
  await act(() => radio('dark').click())
  assertMode(window.document, 'dark', 'dark')
  checkShortcut('外观：深色', 'moon')

  await render(true, false)
  assert.equal(shortcut().textContent, '')
  checkShortcut('外观：深色', 'moon')
  await act(() => shortcut().click())
  await render(true, true)
  assert.equal(radio('system').checked, true)
  await act(() => setSystemDark(false))
  assertMode(window.document, 'system', 'light')
  assert.equal(radio('system').checked, true)
  checkShortcut('外观：跟随系统', 'monitor')
  assert.equal(matchMedia.mock.calls.filter((call) => call.arguments[0] === mediaQuery).length, 1)
})
