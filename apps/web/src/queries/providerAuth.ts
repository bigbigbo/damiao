import type { BrainModelConfig, EffectiveBrainModel, ProviderAuthSessionSnapshot, ProviderCatalogItem } from '@damiao/contracts'
import { skipToken, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Effect } from 'effect'
import type { ApiClient } from '../services/api.js'
import { HttpError } from '../services/errors.js'
import {
  applyAuthSnapshot, authPollMs, emptyAuthRegistry, isActiveSession, markAuthSessionUnavailable, type AuthSessionRegistry,
} from '../tea/providerAuth.js'
import { queryKeys } from './keys.js'
import { applyBrainModelUpdate } from './sync.js'

const emptyProviders: readonly ProviderCatalogItem[] = []
export function commitProviderChange(client: QueryClient, update?: {
  readonly brainConfig: BrainModelConfig
  readonly effectiveBrainModel: EffectiveBrainModel
}) {
  void client.cancelQueries({ queryKey: queryKeys.providers })
  void client.cancelQueries({ queryKey: queryKeys.brainModelSettings })
  if (update) applyBrainModelUpdate(client, update)
  void client.invalidateQueries({ queryKey: queryKeys.providers })
  void client.invalidateQueries({ queryKey: queryKeys.brainModelSettings })
}

export function cacheAuthSession(client: QueryClient, incoming: ProviderAuthSessionSnapshot) {
  const current = client.getQueryData<AuthSessionRegistry>(queryKeys.providerAuthSessions) ?? emptyAuthRegistry
  const next = applyAuthSnapshot(current, incoming)
  if (next === current) return
  // Start the refresh before the terminal result exposes the model picker.
  if (!isActiveSession(incoming)) commitProviderChange(client)
  client.setQueryData(queryKeys.providerAuthSessions, next)
}

export function useProviderAuthRuntime(api: ApiClient, enabled: boolean) {
  const client = useQueryClient()
  const catalog = useQuery({
    queryKey: queryKeys.providers, queryFn: ({ signal }) => Effect.runPromise(api.getProviders({}, signal)),
    enabled, staleTime: 30_000,
  })
  const registry = useQuery<AuthSessionRegistry>({
    queryKey: queryKeys.providerAuthSessions, queryFn: skipToken,
  })
  const sessions = (registry.data ?? emptyAuthRegistry).snapshots
  const discovery = useQuery({
    queryKey: [...queryKeys.providerAuthSessions, 'discovery'],
    enabled, retry: false, staleTime: 0,
    queryFn: async ({ signal }) => {
      const snapshots = await Effect.runPromise(api.listProviderAuthSessions(signal))
      signal.throwIfAborted()
      for (const snapshot of snapshots) cacheAuthSession(client, snapshot)
      return true
    },
  })
  const polling = useQuery({
    queryKey: [...queryKeys.providerAuthSessions, 'poll'],
    enabled: enabled && sessions.some(isActiveSession),
    refetchInterval: () => enabled && client.getQueryData<AuthSessionRegistry>(queryKeys.providerAuthSessions)
      ?.snapshots.some(isActiveSession) ? authPollMs : false,
    refetchIntervalInBackground: true, refetchOnWindowFocus: false, retry: false,
    queryFn: async ({ signal }) => {
      const active = client.getQueryData<AuthSessionRegistry>(queryKeys.providerAuthSessions)
        ?.snapshots.filter(isActiveSession) ?? []
      const outcomes = await Promise.allSettled(active.map(async (snapshot) => {
        try {
          const next = await Effect.runPromise(api.getProviderAuthSession(snapshot.sessionId, signal))
          signal.throwIfAborted()
          cacheAuthSession(client, next)
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof HttpError && error.status === 404) {
            let changed = false
            client.setQueryData<AuthSessionRegistry>(queryKeys.providerAuthSessions, (current) => {
              if (!current) return current
              const next = markAuthSessionUnavailable(current, snapshot.sessionId)
              changed = next !== current
              return next
            })
            if (changed) commitProviderChange(client)
          } else throw error
        }
      }))
      const failure = outcomes.find((result) => result.status === 'rejected')
      if (failure) throw failure.reason
      return true
    },
  })
  return {
    api, enabled, catalog: catalog.data, providers: catalog.data?.providers ?? emptyProviders, sessions,
    catalogLoading: enabled && (catalog.isPending || catalog.isFetching), catalogError: catalog.error,
    sessionError: (sessions.some(isActiveSession) ? polling.error : null) ?? discovery.error,
    accept: (snapshot: ProviderAuthSessionSnapshot) => cacheAuthSession(client, snapshot),
    refresh: async () => {
      await client.cancelQueries({ queryKey: queryKeys.providers, exact: true })
      const snapshot = await client.fetchQuery({
        queryKey: queryKeys.providers,
        queryFn: ({ signal }) => Effect.runPromise(api.getProviders({ refresh: true }, signal)), staleTime: 0,
      })
      await client.invalidateQueries({ queryKey: queryKeys.brainModelSettings })
      return snapshot
    },
  }
}

export type ProviderAuthRuntime = ReturnType<typeof useProviderAuthRuntime>

export function useProviderModels(api: ApiClient, id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.providerModels(id ?? ''), enabled: Boolean(id), staleTime: 30_000,
    queryFn: ({ signal }) => Effect.runPromise(api.getProviderModels(id!, signal)),
  })
}

export function useLocalRuntimes(api: ApiClient, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.localRuntimes,
    queryFn: ({ signal }) => Effect.runPromise(api.probeLocalRuntimes(signal)),
    enabled, staleTime: 30_000, retry: false,
  })
}
