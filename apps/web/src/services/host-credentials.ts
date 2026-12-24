const tokenStorageKey = 'damiao.host-token'

type CredentialInput = { initialToken?: string; initialPairCode?: string }
type HostWindow = Pick<Window, 'location' | 'history' | 'localStorage'> & {
  __DAMIAO_PAIR_CODE__?: unknown
  __DAMIAO_TOKEN__?: unknown
}

export function readHostCredentials(host: HostWindow): CredentialInput {
  const { location, history } = host
  const fragment = new URLSearchParams(location.hash.slice(1))
  const pair = fragment.get('pair')
  if (pair !== null) {
    fragment.delete('pair')
    const remaining = fragment.toString()
    history.replaceState(history.state, '', `${location.pathname}${location.search}${remaining ? `#${remaining}` : ''}`)
  }
  const injectedPair = host.__DAMIAO_PAIR_CODE__
  delete host.__DAMIAO_PAIR_CODE__
  if (pair !== null) return { initialPairCode: pair }
  const saved = readStoredToken(host)
  if (saved) return { initialToken: saved }
  if (typeof injectedPair === 'string') return { initialPairCode: injectedPair }
  return typeof host.__DAMIAO_TOKEN__ === 'string' ? { initialToken: host.__DAMIAO_TOKEN__ } : {}
}

function readStoredToken(host?: Pick<Window, 'localStorage'>) {
  try { return host?.localStorage.getItem(tokenStorageKey)?.trim() } catch { return undefined }
}

export function persistHostToken(token: string | null): void {
  if (typeof window === 'undefined') return
  try {
    if (token?.trim()) window.localStorage.setItem(tokenStorageKey, token.trim())
    else window.localStorage.removeItem(tokenStorageKey)
  } catch { /* Storage can be disabled. */ }
}

let startupCredentials: CredentialInput | undefined
export function initializeHostCredentials() {
  startupCredentials = readHostCredentials(window)
}
export const initialHostCredentials = () => startupCredentials
  ?? { initialToken: readStoredToken(typeof window === 'undefined' ? undefined : window) }
