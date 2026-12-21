import {
  StartComposioAuthInput,
  type ComposioManagedAccount,
  type PollComposioAuthResult,
  type SourceId,
} from '@damiao/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { Effect, Schema } from 'effect'
import { ArrowRight, CircleCheck, ExternalLink, KeyRound, RefreshCw } from 'lucide-react'
import { useEffect, useId, useState, type FormEvent } from 'react'
import {
  invalidateComposioConnections,
  useDeleteComposioAccount,
  useStartComposioAuth,
  useUpdateComposioConfig,
} from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError, HttpError, NetworkError } from '../services/errors.js'
import { externalHttpUrl } from './ConnectionStatus.js'
import { Button } from './ui/button.js'

const field = 'damiao-field w-full rounded-lg border px-3 py-2 text-sm'
const alertClass = 'text-xs text-[var(--damiao-danger-text)]'
const pollEveryMs = 2_000
const pollTimeoutMs = 120_000

export function ComposioKeyForm({ api, hasKey, onSaved }: {
  api: ApiClient
  hasKey: boolean
  onSaved?: () => void
}) {
  const update = useUpdateComposioConfig(api)
  const [key, setKey] = useState('')
  const [clearing, setClearing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hintId = useId()
  const errorId = useId()
  const hasConnectKey = /^ck_/i.test(key.trim())

  async function save(apiKey: string | null) {
    if (apiKey && /^ck_/i.test(apiKey)) return
    setError(null)
    if (apiKey === '********') {
      setError('请输入完整的 API Key。')
      return
    }
    try {
      await update.mutateAsync({ apiKey })
      setKey('')
      setClearing(false)
      onSaved?.()
    } catch (cause) {
      setError(formatApiError(cause))
    } finally {
      update.reset()
    }
  }

  return (
    <form
      className="space-y-3 rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)] p-3"
      onSubmit={(event) => { event.preventDefault(); if (key.trim()) void save(key.trim()) }}
    >
      <label className="block space-y-1.5 text-xs font-medium">
        <span className="flex items-center gap-1.5"><KeyRound aria-hidden="true" className="size-3.5" /> COMPOSIO_API_KEY</span>
        <input
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={key}
          placeholder={hasKey ? '********' : '粘贴 API Key'}
          className={field}
          aria-describedby={hasConnectKey ? `${hintId} ${errorId}` : hintId}
          aria-invalid={hasConnectKey}
          onChange={(event) => { setKey(event.target.value); setError(null) }}
        />
      </label>
      <p id={hintId} className="text-xs text-[var(--damiao-text-secondary)]">
        请使用 Open Platform 项目设置中 ak_ 开头的 Project API Key（非 Connect 的 ck_ Key）
      </p>
      {hasConnectKey ? (
        <p id={errorId} role="alert" className={alertClass}>
          检测到 Composio Connect Key。请到 Open Platform 的 Settings → API Keys 复制 ak_ 开头的 Project API Key。
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="default" disabled={!key.trim() || hasConnectKey || update.isPending || clearing}>
          {update.isPending && !clearing ? '保存中…' : '保存 Key'}
        </Button>
        {hasKey && !clearing ? (
          <Button variant="ghost" disabled={update.isPending} onClick={() => setClearing(true)}>清除 Key</Button>
        ) : null}
      </div>
      {clearing ? (
        <div className="space-y-2 text-xs">
          <p>清除后，现有 Composio 账号需要重新设置 Key 才能访问工具。</p>
          <div className="flex gap-2">
            <Button variant="danger" disabled={update.isPending} onClick={() => void save(null)}>确认清除 Key</Button>
            <Button variant="ghost" disabled={update.isPending} onClick={() => setClearing(false)}>取消</Button>
          </div>
        </div>
      ) : null}
      {error ? <p role="alert" className={alertClass}>{error}</p> : null}
    </form>
  )
}

export const accountStatusLabels = { pending: '等待授权', failed: '授权失败', expired: '授权已过期', active: '已授权' } as const

export function DisconnectComposioAccount({ api, connectorId, label, hasSensor, active, onDeleted }: {
  api: ApiClient
  connectorId: SourceId
  label: string
  hasSensor: boolean
  active: boolean
  onDeleted: () => void
}) {
  const remove = useDeleteComposioAccount(api)
  const [confirm, setConfirm] = useState(false)
  const action = active ? '断开连接' : '清理授权记录'

  return (
    <div className="space-y-2 border-t border-[var(--damiao-border-hairline)] pt-3">
      {confirm ? (
        <>
          <p className="text-xs">确认{action}「{label}」？{hasSensor ? '配套感知器也会移除。' : ''}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(connectorId, { onSuccess: onDeleted })}>
              {remove.isPending ? '处理中…' : `确认${action}`}
            </Button>
            <Button variant="ghost" disabled={remove.isPending} onClick={() => { remove.reset(); setConfirm(false) }}>取消</Button>
          </div>
        </>
      ) : <Button variant="danger" onClick={() => setConfirm(true)}>{action}</Button>}
      {remove.error ? <p role="alert" className={alertClass}>{formatApiError(remove.error)}</p> : null}
    </div>
  )
}

export interface ComposioAuthTarget {
  readonly name: string
  readonly toolkit?: string
  readonly account?: ComposioManagedAccount
}

export function ComposioAuthDialog({ api, hasKey, target, onClose, onOpenSensors }: {
  api: ApiClient
  hasKey: boolean
  target: ComposioAuthTarget
  onClose: () => void
  onOpenSensors?: (connectorId: SourceId) => void
}) {
  const client = useQueryClient()
  const start = useStartComposioAuth(api)
  const [label, setLabel] = useState(target.account?.label ?? '')
  const [customToolkit, setCustomToolkit] = useState('')
  const account = target.account
  const canResume = account?.status === 'pending' || account?.status === 'active'
  const [retryAccount, setRetryAccount] = useState(canResume ? undefined : account)
  const [auth, setAuth] = useState<{ id: string; url: string | null } | null>(
    canResume ? { id: account.authId, url: null } : null,
  )
  const [result, setResult] = useState<PollComposioAuthResult | null>(null)
  const [check, setCheck] = useState<number | null>(canResume && hasKey ? 1 : null)
  const [timedOut, setTimedOut] = useState(false)
  const [pollError, setPollError] = useState<string | null>(null)
  const [inputError, setInputError] = useState<string | null>(null)
  const authId = auth?.id

  useEffect(() => {
    if (!authId || !check) return
    const controller = new AbortController()
    let nextPoll: number | undefined
    const deadline = window.setTimeout(() => {
      controller.abort()
      window.clearTimeout(nextPoll)
      setTimedOut(true)
      setCheck(null)
    }, pollTimeoutMs)

    async function poll(id: string) {
      try {
        const next = await Effect.runPromise(api.pollComposioAuth(id, controller.signal), { signal: controller.signal })
        if (controller.signal.aborted) return
        setPollError(null)
        setResult(next)
        if (next.account.status !== 'pending') {
          window.clearTimeout(deadline)
          setCheck(null)
          invalidateComposioConnections(client)
          return
        }
      } catch (error) {
        if (controller.signal.aborted) return
        setPollError(formatApiError(error))
        if (!(error instanceof NetworkError || (error instanceof HttpError && error.status >= 500))) {
          window.clearTimeout(deadline)
          setCheck(null)
          return
        }
      }
      nextPoll = window.setTimeout(() => void poll(id), pollEveryMs)
    }

    void poll(authId)
    return () => {
      controller.abort()
      window.clearTimeout(deadline)
      window.clearTimeout(nextPoll)
    }
  }, [api, authId, check, client])

  function checkNow() {
    setTimedOut(false)
    setPollError(null)
    setCheck((previous) => (previous ?? 0) + 1)
  }

  function authorize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const toolkit = target.toolkit ?? customToolkit.trim().toLowerCase()
    const input = Schema.decodeUnknownOption(StartComposioAuthInput)({
      toolkit,
      label: label.trim() || null,
      ...(retryAccount?.toolkit === toolkit ? { replaceAuthId: retryAccount.authId } : {}),
    })
    if (input._tag === 'None') {
      setInputError('应用标识需以字母或数字开头，仅可使用字母、数字、下划线和连字符，最多 64 个字符。')
      return
    }
    setInputError(null)
    start.mutate(input.value, {
      onSuccess: (started) => {
        const url = externalHttpUrl(started.redirectUrl)
        setAuth({ id: started.authId, url })
        checkNow()
        if (url) window.open(url, '_blank', 'noopener,noreferrer')
      },
    })
  }

  const current = result?.account ?? (target.account?.authId === authId ? target.account : undefined)
  const status = current?.status ?? 'pending'
  if (result?.account.status === 'active') {
    const connectorId = result.account.connectorId
    return (
      <div className="space-y-3 rounded-xl border border-[var(--damiao-success-border)] bg-[var(--damiao-success-surface)] p-4 text-[var(--damiao-success-text)]">
        <p role="status" className="flex items-center gap-2 text-sm font-semibold">
          <CircleCheck aria-hidden="true" className="size-5" /> 已连接 · 发现 {result.connector?.toolCount ?? 0} 个工具
        </p>
        {result.sensor && onOpenSensors ? (
          <Button variant="default" onClick={() => { onClose(); onOpenSensors(connectorId) }}>
            去开启感知 <ArrowRight aria-hidden="true" className="size-3.5" />
          </Button>
        ) : null}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {!hasKey ? (
        <div className="space-y-2">
          <p className="text-xs text-[var(--damiao-text-secondary)]">首次授权需要保存一次 Composio API Key。保存后可在这里继续。</p>
          <ComposioKeyForm api={api} hasKey={false} />
        </div>
      ) : null}
      {auth ? (
        <div className="space-y-3 rounded-xl border border-[var(--damiao-border-default)] p-3 text-xs">
          <p role="status" className="font-medium">{check ? '正在检查授权…' : accountStatusLabels[status]}</p>
          {auth.url && status === 'pending' ? (
            <p className="text-[var(--damiao-text-secondary)]">
              在新标签页完成授权。
              <a href={auth.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium underline underline-offset-2">
                打开授权链接 <ExternalLink aria-hidden="true" className="size-3" />
              </a>
            </p>
          ) : null}
          {timedOut ? <p role="status">等待授权超时。完成授权后，可手动检查。</p> : null}
          {pollError || current?.error ? <p role="alert" className={alertClass}>{pollError ?? current?.error}</p> : null}
          <div className="flex flex-wrap gap-2">
            {status === 'pending' || status === 'active' ? (
              <Button size="xs" disabled={!hasKey} onClick={checkNow}>
                <RefreshCw aria-hidden="true" className="size-3" />立即检查
              </Button>
            ) : null}
            {!check && (!auth.url || status !== 'pending' || timedOut) ? (
              <Button size="xs" variant="ghost" onClick={() => {
                if (current?.status === 'failed' || current?.status === 'expired') setRetryAccount(current)
                setCheck(null)
                setAuth(null)
                setResult(null)
                setTimedOut(false)
                setPollError(null)
              }}>重新授权</Button>
            ) : null}
          </div>
        </div>
      ) : (
        <form onSubmit={authorize} className="space-y-3">
          {!target.toolkit ? (
            <label className="block space-y-1.5 text-xs font-medium">
              <span>应用标识（toolkit slug）</span>
              <input required value={customToolkit} onChange={(event) => setCustomToolkit(event.target.value)} placeholder="例如 hubspot" className={field} spellCheck={false} />
            </label>
          ) : null}
          <label className="block space-y-1.5 text-xs font-medium">
            <span>账号备注（选填）</span>
            <input value={label} onChange={(event) => setLabel(event.target.value)} maxLength={64} placeholder="例如 个人或工作邮箱" className={field} />
          </label>
          {inputError || start.error ? <p role="alert" className={alertClass}>{inputError ?? formatApiError(start.error)}</p> : null}
          <Button type="submit" variant="default" disabled={!hasKey || start.isPending}>
            {start.isPending ? '正在发起授权…' : '前往授权连接'} <ArrowRight aria-hidden="true" className="size-3.5" />
          </Button>
        </form>
      )}
    </div>
  )
}
