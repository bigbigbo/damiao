import type { LocalCliProbeStatus } from '@damiao/contracts'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { useLocalCliProbes } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { ConnectionStatus, externalHttpUrl } from './ConnectionStatus.js'
import { ConnectorIcon } from './ConnectorIcons.js'
import { Button } from './ui/button.js'

const status = {
  ready: { label: '已就绪', tone: 'success' },
  needs_login: { label: '需要登录', tone: 'warning' },
  missing: { label: '未安装', tone: 'neutral' },
  error: { label: '探测异常', tone: 'danger' },
  stopped: { label: '未启动', tone: 'warning' },
  incompatible: { label: '版本不兼容', tone: 'warning' },
} as const satisfies Record<LocalCliProbeStatus, { label: string; tone: string }>

export function LocalCliProbesPanel({ api, enabled }: { api: ApiClient; enabled: boolean }) {
  const probes = useLocalCliProbes(api, enabled)

  return (
    <section aria-labelledby="cli-probes-heading" className="space-y-3 border-t border-[var(--damiao-border-hairline)] pt-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <ConnectorIcon kind="cli" className="size-8" />
          <h3 id="cli-probes-heading" className="text-sm font-semibold">本机 CLI</h3>
        </div>
        <Button size="xs" disabled={!enabled || probes.isFetching} onClick={() => void probes.refetch()}>
          <RefreshCw aria-hidden="true" className="size-3.5" />
          {probes.isFetching ? '扫描中…' : '重新扫描'}
        </Button>
      </div>
      {probes.error ? <p role="alert" className="text-xs text-[var(--damiao-danger-text)]">{formatApiError(probes.error)}</p> : null}
      {probes.data ? (
        <ul className="grid grid-cols-1 items-start gap-2 max-sm:min-[420px]:grid-cols-2 sm:grid-cols-3">
          {probes.data.items.map((item) => {
            const installUrl = externalHttpUrl(item.installUrl)
            return (
              <li key={item.id} className="min-w-0">
                <details className="rounded-lg border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] text-xs">
                  <summary
                    title={[item.version, item.detail].filter(Boolean).join(' · ') || undefined}
                    className="cursor-pointer rounded-lg px-2.5 py-2 text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)]"
                  >
                    <span className="inline-flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-x-2 gap-y-0.5 align-middle">
                      <code className="font-semibold text-[var(--damiao-text-primary)]">{item.command}</code>
                      <ConnectionStatus {...status[item.status]} />
                    </span>
                    {item.version ? <span className="mt-0.5 block truncate pl-3 text-[11px] text-[var(--damiao-text-muted)]">{item.version}</span> : null}
                  </summary>
                  <div className="space-y-1.5 border-t border-[var(--damiao-border-hairline)] px-2.5 py-2 text-[var(--damiao-text-secondary)]">
                    <p className="font-medium">{item.name}</p>
                    <p className="wrap-anywhere">路径 <code>{item.path ?? '未找到可执行文件'}</code></p>
                    <p className="wrap-anywhere whitespace-pre-wrap">{item.detail}</p>
                    {installUrl ? (
                      <a href={installUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">
                        安装指南 <ArrowUpRight aria-hidden="true" className="size-3" />
                      </a>
                    ) : null}
                  </div>
                </details>
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}
