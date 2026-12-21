import assert from 'node:assert/strict'
import test from 'node:test'
import { MiniAppId, type MiniAppSummary } from '@damiao/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MiniAppHost } from '../src/components/MiniAppHost.js'
import { queryKeys } from '../src/queries/keys.js'
import { createApiClient, type MiniAppUiPayload } from '../src/services/api.js'

test('Web: MiniAppHost keeps the cached UI mounted and shows a non-blocking banner when refresh fails', () => {
  const refreshStatus = {
    lastRefreshedAt: '2026-11-24T10:55:00.000Z',
    lastTriggerReason: 'manual',
    lastError: 'Upstream GitHub API rate limited',
    lastErrorAt: '2026-11-24T11:10:00.000Z',
    consecutiveFailures: 1,
  }
  const summary: MiniAppSummary = {
    id: 'pr-radar',
    name: 'PR Radar',
    version: '1.0.0',
    previousVersion: null,
    permissions: ['feed.read'],
    refreshStatus,
  }
  const cachedMiniAppUi: MiniAppUiPayload = {
    appId: 'pr-radar',
    version: '1.0.0',
    enabledVersion: '1.0.0',
    previousVersion: null,
    manifest: {
      id: MiniAppId.make('pr-radar'),
      name: 'PR Radar',
      version: '1.0.0',
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      permissions: ['feed.read'],
      refreshTriggers: {
        endpoint: '/refresh',
        onFirstOpen: true,
        dedupeKeyField: 'id',
      },
      endpoints: [
        { method: 'GET', path: '/items', description: 'List items' },
        { method: 'POST', path: '/refresh', description: 'Refresh items' },
      ],
    },
    html: '<!doctype html><html><body><div>Cached Valid PR Board</div></body></html>',
    csp: "default-src 'none'; script-src 'unsafe-inline'",
    refreshStatus,
  }
  const queryClient = new QueryClient()
  queryClient.setQueryData(queryKeys.miniAppUi('pr-radar'), cachedMiniAppUi)

  const miniAppHtml = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(MiniAppHost, {
        api: createApiClient({ getToken: () => 'a'.repeat(64) }),
        appId: 'pr-radar',
        summary,
        updateNotice: null,
        onOpenPending: () => {},
      }),
    ),
  )
  assert.match(miniAppHtml, /data-testid="mini-app-refresh-error-banner"/)
  assert.match(miniAppHtml, /已保留上次有效数据/)
  assert.match(miniAppHtml, /Upstream GitHub API rate limited/)
  assert.match(miniAppHtml, /<iframe[^>]*title="PR Radar"/, 'Iframe with cached valid UI must stay mounted (never white-screen)')
})
