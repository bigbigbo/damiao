// The only authority to choose the workbench URL is the daemon we started.
export function workbenchURL(message: unknown): URL | undefined {
  if (!message || typeof message !== 'object') return
  const { type, origin, pairCode } = message as Record<string, unknown>
  if (type !== 'ready' || typeof origin !== 'string' || typeof pairCode !== 'string') return
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || !/^[A-Za-z0-9_-]{43}$/.test(pairCode)) return
  const url = URL.parse(origin)
  if (!url || url.origin !== origin) return
  url.hash = 'pair=' + pairCode
  return url
}

export function externalURL(input: string, origin: string): string | undefined {
  const url = URL.parse(input)
  if (!url || url.origin === origin || url.username || url.password) return
  if (url.protocol === 'https:' || url.protocol === 'http:') return url.href
}

export function canAccess(permission: string, url: string, origin: string) {
  return (permission === 'clipboard-sanitized-write' || permission === 'notifications')
    && URL.parse(url)?.origin === origin
}
