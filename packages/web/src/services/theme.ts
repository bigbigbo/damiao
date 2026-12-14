import { useSyncExternalStore } from 'react'

export const THEME_STORAGE_KEY = 'damiao.theme.v1'

export const THEME_MODES = ['system', 'light', 'dark'] as const
export type ThemeMode = (typeof THEME_MODES)[number]
type ResolvedTheme = 'light' | 'dark'

interface ThemeSnapshot {
  readonly mode: ThemeMode
  readonly resolved: ResolvedTheme
}

const THEME_COLORS: Readonly<Record<ResolvedTheme, string>> = {
  light: '#faf8f5',
  dark: '#161514',
}

export const THEME_MODE_LABELS: Readonly<Record<ThemeMode, string>> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
}

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)'
const SERVER_SNAPSHOT: ThemeSnapshot = { mode: 'system', resolved: 'light' }

let browser: Window | undefined
let media: MediaQueryList | undefined
let snapshot = SERVER_SNAPSHOT
const listeners = new Set<() => void>()

export function nextThemeMode(mode: ThemeMode): ThemeMode {
  return mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system'
}

function parseThemeMode(raw: string | null): ThemeMode {
  return raw === 'light' || raw === 'dark' ? raw : 'system'
}

function readStoredMode(win: Window): ThemeMode {
  try {
    return parseThemeMode(win.localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return 'system'
  }
}

function getMediaQuery(win: Window): MediaQueryList | undefined {
  try {
    return win.matchMedia?.(DARK_MEDIA_QUERY)
  } catch {
    return undefined
  }
}

function applyTheme(resolved: ResolvedTheme, doc: Document) {
  const color = THEME_COLORS[resolved]
  const root = doc.documentElement
  root.classList.toggle('dark', resolved === 'dark')
  root.dataset.theme = resolved
  root.style.colorScheme = resolved
  root.style.backgroundColor = color
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', color)
}

function updateTheme(mode: ThemeMode) {
  const resolved = mode === 'system' ? (media?.matches ? 'dark' : 'light') : mode
  if (browser) applyTheme(resolved, browser.document)
  if (snapshot.mode !== mode || snapshot.resolved !== resolved) {
    snapshot = { mode, resolved }
    for (const listener of listeners) listener()
  }
}

function handleMediaChange() {
  if (snapshot.mode === 'system') updateTheme('system')
}

function handleStorageChange(event: StorageEvent) {
  if (!browser || (event.key !== null && event.key !== THEME_STORAGE_KEY)) return
  try {
    if (event.storageArea === browser.localStorage) updateTheme(readStoredMode(browser))
  } catch {}
}

export function initTheme(win = typeof window === 'undefined' ? undefined : window): void {
  if (!win || win === browser) return
  if (media?.removeEventListener) media.removeEventListener('change', handleMediaChange)
  else media?.removeListener?.(handleMediaChange)
  browser?.removeEventListener('storage', handleStorageChange)

  browser = win
  media = getMediaQuery(win)
  if (media?.addEventListener) media.addEventListener('change', handleMediaChange)
  else media?.addListener?.(handleMediaChange)
  browser.addEventListener('storage', handleStorageChange)
  updateTheme(readStoredMode(win))
}

export function getThemeSnapshot(): ThemeSnapshot {
  return snapshot
}

function getThemeServerSnapshot(): ThemeSnapshot {
  return SERVER_SNAPSHOT
}

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setThemeMode(mode: ThemeMode): void {
  try {
    browser?.localStorage.setItem(THEME_STORAGE_KEY, mode)
  } catch {}
  updateTheme(mode)
}

function cycleThemeMode(): void {
  setThemeMode(nextThemeMode(snapshot.mode))
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeServerSnapshot)
  return { ...theme, setMode: setThemeMode, cycleMode: cycleThemeMode }
}
