import type { ConnectorStatusSnapshot } from '@damiao/contracts'
import { Activity, ArrowRight } from 'lucide-react'
import { useState } from 'react'
import { useProbeV2Connector, useUpdateV2Connector } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { DisconnectComposioAccount } from './ComposioDialogs.js'
import { ConnectionStatus } from './ConnectionStatus.js'
import { ConnectorIcon } from './ConnectorIcons.js'
import { SchemaConfigForm } from './SchemaConfigForm.js'
import { Button } from './ui/button.js'

const health = {
  ready: { label: '可用', tone: 'success' },
  unconfigured: { label: '未配置', tone: 'neutral' },
  degraded: { label: '异常', tone: 'warning' },
  error: { label: '异常', tone: 'danger' },
  disabled: { label: '已停用', tone: 'neutral' },
} as const

export function isConnectorNotProbed(item: ConnectorStatusSnapshot): boolean {
  return item.config.enabled && item.health.status === 'unconfigured' && item.health.checkedAt === null
}

export function connectorHealth(item: ConnectorStatusSnapshot) {
  if (!item.config.enabled) return health.disabled
  return isConnectorNotProbed(item) ? { label: '尚未检测', tone: 'neutral' } as const : health[item.health.status]
}

export function connectorTitle({ name, accountLabel }: ConnectorStatusSnapshot['descriptor']) {
  const suffix = accountLabel ? ` · ${accountLabel}` : ''
  const base = suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name
  const label = accountLabel && accountLabel !== base ? accountLabel : null
  return { base, label, full: label ? `${base} · ${label}` : base }
}

export function useConnectorActions(api: ApiClient, item: ConnectorStatusSnapshot) {
  const update = useUpdateV2Connector(api)
  const probe = useProbeV2Connector(api)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const id = item.descriptor.id

  return {
    pending: update.isPending || probe.isPending,
    probing: probe.isPending,
    error: toggleError ?? (probe.error ? formatApiError(probe.error) : null),
    probeResult: probe.data,
    toggle: () => {
      setToggleError(null)
      probe.reset()
      update.mutate({ id, patch: { enabled: !item.config.enabled } }, { onError: (error) => setToggleError(formatApiError(error)) })
    },
    probe: () => {
      setToggleError(null)
      probe.mutate(id)
    },
    save: (config: ConnectorStatusSnapshot['config']['config']) => {
      setToggleError(null)
      probe.reset()
      return update.mutateAsync({ id, patch: { config } })
    },
  }
}

export function ConnectorToggle({ name, enabled, pending, onToggle }: {
  name: string
  enabled: boolean
  pending: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={`启用连接 ${name}`}
      disabled={pending}
      onClick={onToggle}
      className="group inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full border border-[var(--damiao-border-strong)] bg-[var(--damiao-surface-chip)] px-0.5 aria-checked:bg-[var(--damiao-choice-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--damiao-focus-color)] disabled:opacity-45"
    >
      <span className="size-4 rounded-full bg-[var(--damiao-text-muted)] transition-transform group-aria-checked:translate-x-4 group-aria-checked:bg-[var(--damiao-choice-text)] motion-reduce:transition-none" />
    </button>
  )
}

export function ConnectorDetails({ api, item, toolkit, onClose, onOpenMcp, onOpenSensors }: {
  api: ApiClient
  item: ConnectorStatusSnapshot
  toolkit?: string
  onClose: () => void
  onOpenMcp: () => void
  onOpenSensors?: () => void
}) {
  const actions = useConnectorActions(api, item)
  const { descriptor, config } = item
  const name = connectorTitle(descriptor)
  const managed = descriptor.managedBy === 'composio'
  const healthDetail = !config.enabled ? '连接已停用。'
    : isConnectorNotProbed(item) ? '尚未检测。点击「检测」查看可用性。' : item.health.detail

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <ConnectorIcon {...descriptor} toolkit={toolkit} />
        <div className="min-w-0 flex-1 space-y-1.5 text-xs">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <ConnectionStatus {...connectorHealth(item)} />
            <span className="text-[var(--damiao-text-muted)]">{item.toolCount} 个工具</span>
          </p>
          <p className="wrap-anywhere text-[var(--damiao-text-secondary)]">{healthDetail}</p>
          {item.health.checkedAt ? <time className="text-[var(--damiao-text-muted)]" dateTime={item.health.checkedAt}>{new Date(item.health.checkedAt).toLocaleString()}</time> : null}
        </div>
        <ConnectorToggle name={name.full} enabled={config.enabled} pending={actions.pending} onToggle={actions.toggle} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="xs" disabled={actions.pending || !config.enabled} onClick={actions.probe}>
          <Activity aria-hidden="true" className="size-3.5" />{actions.probing ? '检测中…' : '检测'}
        </Button>
        {onOpenSensors ? <Button size="xs" variant="ghost" onClick={onOpenSensors}>关联感知 <ArrowRight aria-hidden="true" className="size-3.5" /></Button> : null}
      </div>
      {actions.error ? <p role="alert" className="wrap-anywhere text-xs text-[var(--damiao-danger-text)]">{actions.error}</p> : null}
      {actions.probeResult && !actions.error ? <p role="status" className="sr-only">{actions.probeResult.health.detail}</p> : null}
      {item.readOnlyToolNames.length ? (
        <details className="rounded-lg border border-[var(--damiao-border-default)] p-3 text-xs">
          <summary className="cursor-pointer">只读工具（{item.readOnlyToolNames.length}）</summary>
          <ul className="mt-2 space-y-1 wrap-anywhere font-mono text-[var(--damiao-text-secondary)]">
            {item.readOnlyToolNames.map((tool) => <li key={tool}>{tool}</li>)}
          </ul>
        </details>
      ) : null}
      {managed ? (
        <>
          <dl className="space-y-1.5 text-xs text-[var(--damiao-text-secondary)]">
            <div> <dt className="inline font-medium">授权方式 </dt><dd className="inline">Composio OAuth</dd></div>
            {descriptor.accountLabel ? <div><dt className="inline font-medium">账号备注 </dt><dd className="inline wrap-anywhere">{descriptor.accountLabel}</dd></div> : null}
          </dl>
          <DisconnectComposioAccount
            api={api}
            active
            connectorId={descriptor.id}
            label={name.full}
            hasSensor={item.boundSensorIds.length > 0}
            onDeleted={onClose}
          />
        </>
      ) : descriptor.kind === 'mcp' ? (
        <Button size="xs" onClick={onOpenMcp}>管理自定义 MCP <ArrowRight aria-hidden="true" className="size-3.5" /></Button>
      ) : (
        <SchemaConfigForm
          fields={descriptor.configSchema}
          config={config.config}
          hasSecrets={config.hasSecrets}
          pending={actions.pending}
          onSave={actions.save}
        />
      )}
    </div>
  )
}
