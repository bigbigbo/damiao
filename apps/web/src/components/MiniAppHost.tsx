import type { MiniAppSummary } from '@damiao/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { Effect } from 'effect'
import {
  AlertCircle,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useMiniAppUi, useRefreshMiniApp } from '../queries/hooks.js'
import { queryKeys, type MiniAppUpdateNotice } from '../queries/keys.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { formatShortTime } from '../services/payloads.js'
import {
  MINI_APP_BRIDGE_CHANNEL,
  buildSandboxedSrcDoc,
  createSandboxNonce,
  getMiniAppSandboxAttr,
  parseBridgeMessage,
} from '../services/mini-app-sandbox.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'

export interface MiniAppHostProps {
  readonly api: ApiClient
  readonly appId: string
  readonly summary: MiniAppSummary | null
  readonly updateNotice: MiniAppUpdateNotice | null
  readonly versionSlot?: HTMLElement | null
  readonly actionsSlot?: HTMLElement | null
}

export function MiniAppHost({
  api,
  appId,
  summary,
  updateNotice,
  versionSlot,
  actionsSlot,
}: MiniAppHostProps) {
  const queryClient = useQueryClient()
  const uiQuery = useMiniAppUi(api, appId)
  const refreshMutation = useRefreshMiniApp(api)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [reloadCounter, setReloadCounter] = useState(0)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [gateNotice, setGateNotice] = useState<string | null>(null)

  const displayName = summary?.name ?? uiQuery.data?.manifest.name ?? appId
  const activeVersion = uiQuery.data?.version ?? summary?.version ?? null
  const refreshStatus = uiQuery.data?.refreshStatus ?? summary?.refreshStatus ?? null
  const hasRefreshTrigger = Boolean(uiQuery.data?.manifest.refreshTriggers)

  const instanceNonce = useMemo(
    () => createSandboxNonce(),
    [appId, activeVersion, reloadCounter],
  )

  const sandboxAttr = getMiniAppSandboxAttr({
    trustedBuiltinPopups: uiQuery.data?.trustedBuiltinPopups === true,
  })

  const srcDoc = useMemo(() => {
    if (!uiQuery.data) return ''
    return buildSandboxedSrcDoc(uiQuery.data.html, instanceNonce)
  }, [uiQuery.data, instanceNonce])

  useEffect(() => {
    setRuntimeError(null)
    setGateNotice(null)
  }, [appId, activeVersion, reloadCounter])

  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      const iframeWindow = iframeRef.current?.contentWindow
      if (!iframeWindow || event.source !== iframeWindow) return

      const parsed = parseBridgeMessage(event.data, instanceNonce)
      if (!parsed) return

      if (parsed.kind === 'rpc:runtime_error') {
        setRuntimeError(`小应用前端脚本异常：${parsed.message}`)
        return
      }

      void Effect.runPromise(
        api.invokeMiniAppApi(appId, {
          method: parsed.method,
          path: parsed.path,
          query: parsed.query,
          body: parsed.body,
        }),
      )
        .then((response) => {
          const isPendingDecision =
            response.status === 202
            && typeof response.body === 'object'
            && response.body !== null
            && !Array.isArray(response.body)
            && 'status' in response.body
            && response.body.status === 'pending_decision'

          if (isPendingDecision) {
            setGateNotice('该小应用发起的外部写入请求已拦截并进入宿主强确认队列。')
            void queryClient.invalidateQueries({ queryKey: queryKeys.decisions })
          } else if (!response.ok && (response.status >= 500 || response.code === 'crashed' || response.code === 'timeout')) {
            const label = response.code === 'timeout' ? '执行超时已熔断' : '子进程异常'
            setRuntimeError(`小应用后端${label}：${response.error ?? `HTTP ${response.status}`}`)
          } else if (response.ok) {
            setRuntimeError(null)
          }

          iframeRef.current?.contentWindow?.postMessage(
            {
              channel: MINI_APP_BRIDGE_CHANNEL,
              nonce: instanceNonce,
              type: 'rpc:response',
              requestId: parsed.requestId,
              status: response.status,
              ok: response.ok,
              body: response.body,
              code: response.code,
              error: response.error,
            },
            '*',
          )
        })
        .catch((error: unknown) => {
          const message = formatApiError(error)
          setRuntimeError(message)
          iframeRef.current?.contentWindow?.postMessage(
            {
              channel: MINI_APP_BRIDGE_CHANNEL,
              nonce: instanceNonce,
              type: 'rpc:response',
              requestId: parsed.requestId,
              status: 502,
              ok: false,
              body: { error: message },
              error: message,
            },
            '*',
          )
        })
    }

    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [api, appId, instanceNonce, queryClient])

  useEffect(() => {
    if (!updateNotice) return
    iframeRef.current?.contentWindow?.postMessage(
      {
        channel: MINI_APP_BRIDGE_CHANNEL,
        nonce: instanceNonce,
        type: 'host:app_updated',
        payload: {
          appId: updateNotice.appId,
          seq: updateNotice.seq,
          action: updateNotice.action,
          version: updateNotice.version,
          updatedAt: updateNotice.updatedAt,
        },
      },
      '*',
    )
  }, [instanceNonce, updateNotice])

  return (
    <section
      data-testid="mini-app-host"
      className="damiao-miniapp-host flex h-full w-full min-h-0 min-w-0 flex-col bg-[var(--damiao-surface-card)] wrap-anywhere"
    >
      {versionSlot ? createPortal(<>
          {activeVersion ? (
            <Badge variant="outline" className="min-w-0 border-[var(--damiao-border-hairline)] font-mono" title={activeVersion}>
              <span className="truncate">{activeVersion}</span>
            </Badge>
          ) : null}
          {refreshStatus?.lastRefreshedAt ? (
            <span
              data-testid="mini-app-last-refreshed"
              className="hidden whitespace-nowrap font-mono text-[11px] text-[var(--damiao-text-muted)] xl:inline"
            >
              上次刷新 {formatShortTime(refreshStatus.lastRefreshedAt)}
            </span>
          ) : null}
      </>, versionSlot) : null}

      {actionsSlot ? createPortal(<>
          <Button
            variant="ghost"
            size="icon"
            disabled={refreshMutation.isPending}
            onClick={() => {
              setRuntimeError(null)
              if (hasRefreshTrigger) {
                void refreshMutation
                  .mutateAsync({ appId, reason: 'manual' })
                  .catch(() => undefined)
                  .finally(() => {
                    setReloadCounter((count) => count + 1)
                    void uiQuery.refetch()
                  })
              } else {
                setReloadCounter((count) => count + 1)
                void uiQuery.refetch()
              }
            }}
            aria-label="刷新小应用"
            title="刷新小应用"
            className="size-10 rounded-full text-[var(--damiao-text-secondary)] md:size-7"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshMutation.isPending ? 'animate-spin' : ''}`} strokeWidth={1.5} />
          </Button>

      </>, actionsSlot) : null}

      {refreshStatus?.lastError ? (
        <div
          role="status"
          data-testid="mini-app-refresh-error-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--damiao-warning-border)] bg-[var(--damiao-warning-surface)]/80 px-4 py-2 text-xs text-[var(--damiao-warning-text)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={1.5} />
            <span className="break-words">
              数据刷新异常（已保留上次有效数据
              {refreshStatus.lastRefreshedAt ? ` · 上次成功 ${formatShortTime(refreshStatus.lastRefreshedAt)}` : ''}
              ）：{refreshStatus.lastError}
            </span>
          </div>
        </div>
      ) : null}

      {runtimeError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/75 px-4 py-2.5 text-xs text-[var(--damiao-danger-text)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-[var(--damiao-danger-text)]" strokeWidth={1.5} />
            <span className="break-words">{runtimeError}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setRuntimeError(null)
                setReloadCounter((count) => count + 1)
              }}
            >
              重试
            </Button>
          </div>
        </div>
      ) : null}

      {gateNotice ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)] px-4 py-2 text-xs text-[var(--damiao-text-secondary)]">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--damiao-warning-text)]" strokeWidth={1.5} />
            <span>{gateNotice}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="ghost" size="xs" onClick={() => setGateNotice(null)}>
              关闭
            </Button>
          </div>
        </div>
      ) : null}

      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--damiao-bg-canvas)]">
        {uiQuery.isLoading ? (
          <div className="flex h-full items-center justify-center text-xs text-[var(--damiao-text-muted)]">
            正在加载小应用沙盒...
          </div>
        ) : uiQuery.isError ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <AlertCircle className="h-5 w-5 text-[var(--damiao-danger-text)]" strokeWidth={1.5} />
            <div className="space-y-1">
              <p className="text-sm font-medium text-[var(--damiao-text-primary)]">无法加载小应用界面</p>
              <p className="max-w-md text-xs text-[var(--damiao-text-muted)]">{formatApiError(uiQuery.error)}</p>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => void uiQuery.refetch()}>
                重试加载
              </Button>
            </div>
          </div>
        ) : (
          <iframe
            ref={iframeRef}
            key={`${appId}:${activeVersion ?? 'live'}:${reloadCounter}`}
            title={displayName}
            sandbox={sandboxAttr}
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
            className="block h-full w-full min-w-0 border-0 bg-[var(--damiao-bg-canvas)]"
          />
        )}
      </div>
    </section>
  )
}
