import type { ComposioManagedAccount, ConnectorStatusSnapshot, SourceId } from '@damiao/contracts'
import { Activity, ArrowRight, ChevronRight, KeyRound, Plus } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useCapabilities, useComposioStatus, useReloadV2Plugins, useV2Connectors, useV2Plugins } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { accountStatusLabels, ComposioAuthDialog, ComposioKeyForm, DisconnectComposioAccount, type ComposioAuthTarget } from './ComposioDialogs.js'
import { ConnectionStatus } from './ConnectionStatus.js'
import { connectorHealth, ConnectorDetails, connectorTitle, ConnectorToggle, useConnectorActions } from './ConnectorDetails.js'
import { ConnectorIcon } from './ConnectorIcons.js'
import { LocalCliProbesPanel } from './LocalCliProbesPanel.js'
import { McpSettingsPanel } from './McpSettingsPanel.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'
import { ModalDialog } from './ui/dialog.js'

const grid = 'grid grid-cols-1 gap-2.5 sm:grid-cols-2'
const tile = 'min-w-0 rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)]'
const muted = 'text-xs text-[var(--damiao-text-secondary)]'
const alert = 'wrap-anywhere text-xs text-[var(--damiao-danger-text)]'
const highlight = 'ring-2 ring-[var(--damiao-focus-color)]'

type ConnectionDialog =
  | { type: 'connector'; id: SourceId }
  | { type: 'auth'; target: ComposioAuthTarget }
  | { type: 'account'; account: ComposioManagedAccount }
  | { type: 'key' | 'mcp' | 'plugins' }

function useHighlight<T extends HTMLElement>(highlighted: boolean) {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [highlighted])
  return ref
}

function ActiveCard({ api, item, toolkit, highlighted, onConfigure, onOpenSensors }: {
  api: ApiClient
  item: ConnectorStatusSnapshot
  toolkit?: string
  highlighted: boolean
  onConfigure: () => void
  onOpenSensors?: () => void
}) {
  const ref = useHighlight<HTMLElement>(highlighted)
  const actions = useConnectorActions(api, item)
  const name = connectorTitle(item.descriptor)

  return (
    <article
      ref={ref}
      aria-label={name.full}
      data-testid={`connector-${item.descriptor.id}-card`}
      className={cn(tile, 'space-y-2.5 p-3', highlighted && highlight)}
    >
      <div className="flex items-start gap-2.5">
        <ConnectorIcon {...item.descriptor} toolkit={toolkit} />
        <div className="min-w-0 flex-1 space-y-1">
          <h4 className="flex flex-wrap items-center gap-1.5 text-sm font-semibold leading-5">
            <span className="wrap-anywhere">{name.base}</span>
            {name.label ? <Badge className="max-w-full wrap-anywhere">{name.label}</Badge> : null}
          </h4>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[var(--damiao-text-secondary)]">
            <ConnectionStatus {...connectorHealth(item)} />
            <span>{item.toolCount} 个工具</span>
          </div>
        </div>
        <ConnectorToggle name={name.full} enabled={item.config.enabled} pending={actions.pending} onToggle={actions.toggle} />
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--damiao-border-hairline)] pt-2">
        <Button size="xs" disabled={actions.pending} onClick={onConfigure}>配置</Button>
        <Button variant="ghost" size="xs" disabled={actions.pending || !item.config.enabled} onClick={actions.probe}>
          <Activity aria-hidden="true" className="size-3.5" />{actions.probing ? '检测中…' : '检测'}
        </Button>
        {onOpenSensors ? <Button variant="ghost" size="xs" onClick={onOpenSensors}>关联感知<ArrowRight aria-hidden="true" className="size-3" /></Button> : null}
      </div>
      {actions.error ? <p role="alert" className={alert}>{actions.error}</p> : null}
      {actions.probeResult && !actions.error ? <p role="status" className="wrap-anywhere text-xs text-[var(--damiao-text-secondary)]">{actions.probeResult.health.detail}</p> : null}
    </article>
  )
}

function DirectoryCard({ title, icon, children, connectorId, highlighted = false, onClick }: {
  title: string
  icon: ReactNode
  children: ReactNode
  connectorId?: SourceId
  highlighted?: boolean
  onClick: () => void
}) {
  const ref = useHighlight<HTMLButtonElement>(highlighted)

  return (
    <button
      ref={ref}
      type="button"
      data-testid={connectorId ? `connector-${connectorId}-card` : undefined}
      onClick={onClick}
      className={cn(
        tile,
        'flex w-full cursor-pointer items-center gap-2.5 p-2.5 text-left hover:border-[var(--damiao-border-strong)] hover:bg-[var(--damiao-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--damiao-focus-color)]',
        highlighted && highlight,
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="block wrap-anywhere text-sm font-medium">{title}</span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--damiao-text-secondary)]">{children}</span>
      </span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-[var(--damiao-text-muted)]" />
    </button>
  )
}

function UserPluginsDetails({ api, enabled }: { api: ApiClient; enabled: boolean }) {
  const plugins = useV2Plugins(api, enabled)
  const reload = useReloadV2Plugins(api)
  const data = plugins.data

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={muted}>将 .mjs 文件放入对应目录后重载。</p>
        <Button disabled={reload.isPending} onClick={() => reload.mutate()}>
          {reload.isPending ? '重载中…' : '重载用户插件'}
        </Button>
      </div>
      {plugins.isLoading ? <p role="status">正在读取插件…</p> : null}
      {plugins.error || reload.error ? <p role="alert" className={alert}>{formatApiError(plugins.error ?? reload.error)}</p> : null}
      {reload.data ? <p role="status">重载完成：连接 {reload.data.connectorsLoaded} 个，感知 {reload.data.sensorsLoaded} 个。</p> : null}
      {data ? (
        <>
          <dl className="space-y-3 rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)] p-3">
            <div>
              <dt className="font-medium">连接目录（{data.loadedConnectorIds.length} 个）</dt>
              <dd className="mt-0.5 wrap-anywhere text-[var(--damiao-text-secondary)]"><code>{data.connectorsDir}</code></dd>
              {data.loadedConnectorIds.length ? <dd className="mt-1 wrap-anywhere">{data.loadedConnectorIds.join('、')}</dd> : null}
            </div>
            <div>
              <dt className="font-medium">感知目录（{data.loadedSensorIds.length} 个）</dt>
              <dd className="mt-0.5 wrap-anywhere text-[var(--damiao-text-secondary)]"><code>{data.sensorsDir}</code></dd>
              {data.loadedSensorIds.length ? <dd className="mt-1 wrap-anywhere">{data.loadedSensorIds.join('、')}</dd> : null}
            </div>
          </dl>
          {data.diagnostics.length ? data.diagnostics.map((diagnostic) => (
            <div
              role="alert"
              key={`${diagnostic.kind}:${diagnostic.filePath}`}
              className={cn(alert, 'space-y-1 rounded-lg border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)] p-2.5')}
            >
              <p className="font-medium">{diagnostic.fileName}{diagnostic.pluginId ? ` · ${diagnostic.pluginId}` : ''}</p>
              <p>{diagnostic.error}</p>
            </div>
          )) : <p className={muted}>无插件加载错误。</p>}
        </>
      ) : null}
    </div>
  )
}

export function ConnectorsSettingsPanel({
  api,
  hasToken,
  assistantName,
  focusConnectorId = null,
  onOpenSensors,
}: {
  readonly api: ApiClient
  readonly hasToken: boolean
  readonly assistantName?: string
  readonly focusConnectorId?: SourceId | null
  readonly onOpenSensors?: (connectorId?: SourceId) => void
}) {
  const connectors = useV2Connectors(api, hasToken)
  const composio = useComposioStatus(api, hasToken)
  const plugins = useV2Plugins(api, hasToken)
  const capabilities = useCapabilities(api, hasToken)
  const [dialog, setDialog] = useState<ConnectionDialog | null>(null)
  const items = connectors.data?.items ?? []
  const accounts = composio.data?.accounts ?? []
  const accountsById = new Map(accounts.map((account) => [account.connectorId, account]))
  const catalog = composio.data?.catalog ?? []
  const catalogBySlug = new Map(catalog.map((app) => [app.slug, app]))
  const accountCounts = new Map<string, number>()
  for (const account of accounts) {
    if (account.status === 'active') accountCounts.set(account.toolkit, (accountCounts.get(account.toolkit) ?? 0) + 1)
  }

  const active = items.filter((item) => {
    if (item.descriptor.builtIn) return item.config.enabled || item.config.updatedAt !== null
    return item.config.config.removedFromMcpJson !== true
  })
  const builtIn = items.filter((item) => item.descriptor.builtIn && !item.config.enabled && item.config.updatedAt === null)
  const unfinished = accounts.filter((account) => account.status !== 'active' || (
    connectors.data && !items.some((item) => item.descriptor.id === account.connectorId)
  ))
  const pluginCount = (plugins.data?.loadedConnectorIds.length ?? 0) + (plugins.data?.loadedSensorIds.length ?? 0)
  const diagnostics = plugins.data?.diagnostics.length ?? 0
  const mcpCount = capabilities.data?.configuredMcp.length
  const hasKey = composio.data?.hasApiKey === true
  const close = () => setDialog(null)

  let modal: { title: string; description?: string; content: ReactNode } | undefined
  if (dialog?.type === 'connector') {
    const item = items.find((entry) => entry.descriptor.id === dialog.id)
    if (item) {
      modal = {
        title: connectorTitle(item.descriptor).full,
        description: item.descriptor.description || undefined,
        content: <ConnectorDetails
          api={api}
          item={item}
          toolkit={accountsById.get(dialog.id)?.toolkit}
          onClose={close}
          onOpenMcp={() => setDialog({ type: 'mcp' })}
          onOpenSensors={onOpenSensors && item.boundSensorIds.length ? () => { close(); onOpenSensors(dialog.id) } : undefined}
        />,
      }
    }
  } else if (dialog?.type === 'auth') {
    const { target } = dialog
    const resuming = target.account?.status === 'pending' || target.account?.status === 'active'
    modal = {
      title: resuming ? `检查授权 · ${target.name}` : `连接 ${target.name}`,
      content: <ComposioAuthDialog api={api} hasKey={hasKey} target={target} onClose={close} onOpenSensors={onOpenSensors} />,
    }
  } else if (dialog?.type === 'key') {
    modal = { title: 'Composio API Key', content: <ComposioKeyForm api={api} hasKey={hasKey} onSaved={close} /> }
  } else if (dialog?.type === 'mcp') {
    modal = { title: '自定义 MCP', content: <McpSettingsPanel api={api} assistantName={assistantName} /> }
  } else if (dialog?.type === 'plugins') {
    modal = { title: '用户插件目录', content: <UserPluginsDetails api={api} enabled={hasToken} /> }
  } else if (dialog?.type === 'account') {
    const { account } = dialog
    const name = catalogBySlug.get(account.toolkit)?.name ?? account.toolkit
    modal = {
      title: account.label === name ? name : `${name} · ${account.label}`,
      content: (
        <div className="space-y-3">
          <p className={muted}>{accountStatusLabels[account.status]}</p>
          {account.error ? <p role="alert" className={alert}>{account.error}</p> : null}
          <Button onClick={() => setDialog({ type: 'auth', target: { name, toolkit: account.toolkit, account } })}>
            {account.status === 'pending' || account.status === 'active' ? '继续检查' : '重试授权'}
          </Button>
          <DisconnectComposioAccount
            api={api}
            connectorId={account.connectorId}
            label={account.label}
            active={account.status === 'active'}
            hasSensor={account.sensorId !== null}
            onDeleted={close}
          />
        </div>
      ),
    }
  }

  return (
    <div className="space-y-5" data-testid="connectors-settings-panel">
      <section aria-labelledby="active-connections-heading" className="space-y-3">
        <div className="flex items-center gap-2">
          <h3 id="active-connections-heading" className="text-sm font-semibold">已连接</h3>
          {connectors.data ? <Badge>{active.length}</Badge> : null}
        </div>
        {connectors.isLoading ? <p role="status" className={muted}>正在读取连接…</p> : null}
        {connectors.error ? <p role="alert" className={alert}>{formatApiError(connectors.error)}</p> : null}
        {connectors.data && !active.length ? (
          <p className={cn(tile, muted, 'border-dashed px-3 py-4')}>还没有连接。可从下方目录添加应用或服务。</p>
        ) : null}
        <div className={grid}>
          {active.map((item) => {
            const id = item.descriptor.id
            return <ActiveCard
              key={id}
              api={api}
              item={item}
              toolkit={accountsById.get(id)?.toolkit}
              highlighted={focusConnectorId === id}
              onConfigure={() => setDialog({ type: 'connector', id })}
              onOpenSensors={onOpenSensors && item.boundSensorIds.length ? () => onOpenSensors(id) : undefined}
            />
          })}
        </div>
      </section>

      <section aria-labelledby="add-connections-heading" className="space-y-4 border-t border-[var(--damiao-border-hairline)] pt-4">
        <h3 id="add-connections-heading" className="text-sm font-semibold">添加连接</h3>
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-subtle)] px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <ConnectorIcon icon="composio" className="size-8" />
              <h4 className="text-xs font-semibold">Composio OAuth</h4>
              {composio.data ? <span className={muted}><ConnectionStatus label={hasKey ? 'Key 已配置' : 'Key 未配置'} tone={hasKey ? 'success' : 'neutral'} /></span> : null}
            </div>
            <Button size="xs" disabled={!composio.data} onClick={() => setDialog({ type: 'key' })}>
              <KeyRound aria-hidden="true" className="size-3.5" />{hasKey ? '更换 Key' : '设置 Key'}
            </Button>
          </div>
          {composio.isLoading ? <p role="status" className={muted}>正在读取 Composio 应用…</p> : null}
          {composio.error ? <p role="alert" className={alert}>{formatApiError(composio.error)} <Button size="xs" onClick={() => void composio.refetch()}>重试</Button></p> : null}
          {composio.data ? (
            <div className={grid}>
              {catalog.map((app) => (
                <DirectoryCard
                  key={app.slug}
                  title={app.name}
                  icon={<ConnectorIcon toolkit={app.slug} managedBy="composio" />}
                  onClick={() => setDialog({ type: 'auth', target: { name: app.name, toolkit: app.slug } })}
                >
                  <span>{app.description}</span>
                  {app.supportsMultiAccount ? <span>支持多账号</span> : null}
                  <Badge className="px-1.5 py-0 text-[10px]">已连 {accountCounts.get(app.slug) ?? 0} 个</Badge>
                </DirectoryCard>
              ))}
              <DirectoryCard
                title="更多 Composio 应用…"
                icon={<span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-dashed border-[var(--damiao-border-strong)]"><Plus aria-hidden="true" className="size-4" /></span>}
                onClick={() => setDialog({ type: 'auth', target: { name: '其他 Composio 应用' } })}
              >
                输入应用标识连接
              </DirectoryCard>
            </div>
          ) : null}
          {unfinished.length ? (
            <div className="space-y-1 rounded-xl border border-[var(--damiao-border-default)] px-3 py-2">
              {unfinished.map((account) => (
                <div key={account.connectorId} className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <ConnectorIcon toolkit={account.toolkit} managedBy="composio" className="size-7" />
                    <span className="wrap-anywhere">{account.label}</span>
                    <ConnectionStatus label={accountStatusLabels[account.status]} tone={account.status === 'pending' ? 'warning' : 'neutral'} />
                  </span>
                  <Button size="xs" variant="ghost" aria-label={`管理授权 ${account.label}`} onClick={() => setDialog({ type: 'account', account })}>管理</Button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
        {builtIn.length ? (
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-[var(--damiao-text-secondary)]">内置直连</h4>
            <div className={grid}>
              {builtIn.map(({ descriptor }) => <DirectoryCard
                key={descriptor.id}
                connectorId={descriptor.id}
                title={descriptor.name}
                icon={<ConnectorIcon {...descriptor} />}
                highlighted={focusConnectorId === descriptor.id}
                onClick={() => setDialog({ type: 'connector', id: descriptor.id })}
              >{descriptor.description}</DirectoryCard>)}
            </div>
          </div>
        ) : null}
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-[var(--damiao-text-secondary)]">自定义接入</h4>
          <div className={grid}>
            <DirectoryCard title="自定义 MCP" icon={<ConnectorIcon icon="mcp" />} onClick={() => setDialog({ type: 'mcp' })}>
              <span>stdio / HTTP / SSE</span>
              {mcpCount !== undefined ? <Badge className="px-1.5 py-0 text-[10px]">已配 {mcpCount} 个</Badge> : null}
            </DirectoryCard>
            <DirectoryCard title="用户插件目录" icon={<ConnectorIcon icon="plugin" />} onClick={() => setDialog({ type: 'plugins' })}>
              <span>.mjs 插件</span>
              {plugins.data ? <Badge className="px-1.5 py-0 text-[10px]">已加载 {pluginCount} 个</Badge> : null}
              {diagnostics || plugins.error ? <Badge className="px-1.5 py-0 text-[10px] text-[var(--damiao-danger-text)]">{diagnostics ? `${diagnostics} 项诊断` : '读取失败'}</Badge> : null}
            </DirectoryCard>
          </div>
        </div>
      </section>
      <LocalCliProbesPanel api={api} enabled={hasToken} />
      {modal ? (
        <ModalDialog open onOpenChange={(open) => { if (!open) close() }} title={modal.title} description={modal.description} className="w-[min(570px,calc(100vw-32px))]">
          <div className="p-4 sm:p-5">{modal.content}</div>
        </ModalDialog>
      ) : null}
    </div>
  )
}
