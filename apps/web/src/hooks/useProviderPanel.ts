import type { AuthMethod, ProviderAuthSessionSnapshot, ProviderCatalogItem } from '@damiao/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { Effect } from 'effect'
import { useReducer, useRef } from 'react'
import { commitProviderChange, type ProviderAuthRuntime } from '../queries/providerAuth.js'
import { VersionConflictError } from '../services/errors.js'
import {
  initialProviderAuth, isActiveSession, providerError, selectProviderView, updateProviderAuth,
  validPromptValue, type ProviderAuthMsg, type ProviderView,
} from '../tea/providerAuth.js'

export function useProviderPanel(runtime: ProviderAuthRuntime) {
  const { api } = runtime
  const client = useQueryClient()
  const [state, dispatch] = useReducer(updateProviderAuth, initialProviderAuth)
  const inFlight = useRef(false)
  const view = selectProviderView(state, runtime.sessions)
  if (state.view === null && view.type === 'session') dispatch({ type: 'view', view })
  const navigate = (view: ProviderView) => dispatch({ type: 'view', view })

  async function run(action: () => Promise<ProviderView | void>, failure?: (error: unknown) => ProviderAuthMsg) {
    if (inFlight.current) return
    inFlight.current = true
    dispatch({ type: 'pending' })
    try {
      const view = await action()
      dispatch({ type: 'settled', ...(view ? { view } : {}) })
    } catch (error) {
      dispatch(failure?.(error) ?? { type: 'settled', feedback: providerError(error) })
    } finally {
      inFlight.current = false
    }
  }

  const start = (provider: ProviderCatalogItem, method: AuthMethod, overwrite = false) => run(async () => {
    const session = await Effect.runPromise(api.startProviderAuthSession({
      providerId: provider.id, method, ...(overwrite ? { confirmOverwrite: true } : {}),
    }))
    runtime.accept(session)
    return { type: 'session', id: session.sessionId }
  }, (error) => !overwrite && error instanceof VersionConflictError && error.message === '请确认替换与 Pi CLI 共享的现有凭据。'
    ? { type: 'settled', confirmation: { type: 'overwrite', provider, method } }
    : { type: 'settled', feedback: providerError(error) })

  function login(provider: ProviderCatalogItem, method: AuthMethod) {
    const existing = runtime.sessions.find((item) => item.providerId === provider.id && isActiveSession(item))
    if (existing) navigate({ type: 'session', id: existing.sessionId })
    else if (provider.authStatus.sharedWithPiCli) dispatch({ type: 'confirm', confirmation: { type: 'overwrite', provider, method } })
    else void start(provider, method)
  }

  function confirm() {
    const confirmation = state.confirmation
    if (!confirmation) return
    const { provider } = confirmation
    if (confirmation.type === 'overwrite') return void start(provider, confirmation.method, true)
    void run(async () => {
      const result = await Effect.runPromise(confirmation.type === 'logout'
        ? api.logoutProviderAuth(provider.id, true) : api.deleteCustomProvider(provider.id))
      await commitProviderChange(client, result)
      return { type: 'home' }
    })
  }

  return {
    state, view, navigate, dispatch, login, confirm,
    refresh: () => void run(async () => { await runtime.refresh() }),
    respond: (session: ProviderAuthSessionSnapshot, value: string) => {
      const prompt = session.activePrompt
      if (prompt && isActiveSession(session) && validPromptValue(prompt, value)) {
        void run(async () => runtime.accept(await Effect.runPromise(api.respondProviderAuthSession(session.sessionId, {
          promptId: prompt.promptId, value,
        }))))
      }
    },
    cancel: (session: ProviderAuthSessionSnapshot) => void run(async () => {
      runtime.accept(await Effect.runPromise(api.cancelProviderAuthSession(session.sessionId)))
    }),
  }
}
