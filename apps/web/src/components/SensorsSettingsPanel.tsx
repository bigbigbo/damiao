import {
  type SourceId,
  type ConnectorStatusSnapshot,
  type SensorMode,
  type SensorRunSkipReason,
  type SensorStatusSnapshot,
} from '@damiao/contracts'
import { Clock, Effect } from 'effect'
import { ChevronDown, Database, Play, RefreshCw, SlidersHorizontal, Telescope, Zap } from 'lucide-react'
import { useEffect, useId, useReducer, useRef, type FormEvent } from 'react'
import {
  useColdIndex,
  useRunV2Sensor,
  useUpdateColdIndex,
  useUpdateV2Sensor,
  useV2Connectors,
  useV2Sensors,
} from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import {
  buildCapacityCommand, buildIntervalPatch, describeSensorMoment, initSensor, initialCapacity, MAX_INTERVAL_SEC,
  MAX_MAX_FRAGMENTS, MIN_INTERVAL_PATROL_SEC, MIN_MAX_FRAGMENTS, parseMoment, selectCapacity,
  selectSensorCard, selectSensorsPanel, updateCapacity, updateSensor,
} from '../tea/sensors.js'
import { ConnectionStatus } from './ConnectionStatus.js'
import { SchemaConfigForm } from './SchemaConfigForm.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'
import { cn } from './ui/cn.js'
import { Switch } from './ui/switch.js'

type Tone = 'success' | 'warning' | 'danger' | 'neutral'

const healthMeta = {
  idle: { label: '等待同步', tone: 'neutral' },
  running: { label: '同步中', tone: 'success' },
  listening: { label: '正在监听', tone: 'success' },
  backoff: { label: '等待重试', tone: 'warning' },
  error: { label: '运行异常', tone: 'danger' },
  disabled: { label: '已停用', tone: 'neutral' },
} as const satisfies Record<SensorStatusSnapshot['health'], { label: string; tone: Tone }>

const modeMeta = {
  pull: { label: '拉取', icon: RefreshCw },
  push: { label: '事件流', icon: Zap },
  'agent-patrol': { label: '巡检', icon: Telescope },
} as const satisfies Record<SensorMode, { label: string; icon: typeof RefreshCw }>

const skipLabels: Record<SensorRunSkipReason, string> = {
  disabled: '感知已停用',
  connector_disabled: '绑定连接不可用',
  backoff: '等待退避重试',
  already_running: '已有任务在运行',
}

const meta = 'flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] leading-4 text-[var(--damiao-text-secondary)]'
const strip = 'flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px] leading-4'
const dangerStrip = `${strip} border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 text-[var(--damiao-danger-text)]`
const infoStrip = `${strip} border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] text-[var(--damiao-text-secondary)]`

export { parseMoment } from '../tea/sensors.js'

export function describePast(iso: string | null, fallback = '尚未同步'): string {
  return describeSensorMoment(iso, Effect.runSync(Clock.currentTimeMillis), 'past', fallback)
}

export function describeRetry(iso: string | null, fallback = '时间异常'): string {
  return describeSensorMoment(iso, Effect.runSync(Clock.currentTimeMillis), 'retry', fallback)
}

function ColdIndexCapacityCard({ api, hasToken }: {
  readonly api: ApiClient
  readonly hasToken: boolean
}) {
  const statusQuery = useColdIndex(api, hasToken)
  const updateConfig = useUpdateColdIndex(api)
  const [state, dispatch] = useReducer(updateCapacity, initialCapacity)
  const { feedback } = state
  const { effectiveMax, displayedValue, total, usage, breakdown } = selectCapacity(statusQuery.data, state)

  async function handleSaveMaxFragments(event: FormEvent) {
    event.preventDefault()
    if (updateConfig.isPending) return
    const command = buildCapacityCommand(displayedValue)
    if ('error' in command) {
      dispatch({ type: 'feedback', feedback: { error: true, text: command.error } })
      return
    }
    dispatch({ type: 'feedback', feedback: null })
    try {
      await updateConfig.mutateAsync(command.patch)
      dispatch({ type: 'saved' })
    } catch (error) {
      dispatch({ type: 'feedback', feedback: { error: true, text: formatApiError(error) } })
    }
  }

  return (
    <Card data-testid="cold-index-capacity-card">
      <CardHeader className="pb-2.5">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-1.5">
              <Database className="size-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
              <span>冷索引容量</span>
            </CardTitle>
            <CardDescription>采集到的片段去重后写入本地冷索引，超出上限自动淘汰最早片段。</CardDescription>
          </div>
          <div className="shrink-0 text-right">
            <div className="font-mono text-base font-semibold tabular-nums text-[var(--damiao-text-primary)]">
              {total ?? '—'} / {effectiveMax}
            </div>
            <div
              className={cn(
                'text-[11px]',
                statusQuery.isError ? 'text-[var(--damiao-danger-text)]' : 'text-[var(--damiao-text-muted)]',
              )}
            >
              {statusQuery.isError ? '用量读取失败' : usage === null ? '正在读取用量' : `已占用 ${usage}%`}
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 pb-3.5">
        <div
          role="progressbar"
          aria-label="冷索引用量"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={usage ?? undefined}
          className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--damiao-surface-chip)]"
        >
          <div
            className={cn(
              'h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none',
              usage !== null && usage >= 85
                ? 'bg-[var(--damiao-warning-text)]'
                : 'bg-[var(--damiao-choice-bg)] dark:bg-[var(--damiao-text-secondary)]',
            )}
            style={{ width: `${usage ?? 0}%` }}
          />
        </div>

        {breakdown.length ? (
          <dl className="flex flex-wrap gap-x-6 gap-y-2">
            {breakdown.map((entry) => (
              <div key={entry.label} className="min-w-0">
                <dt className="text-[11px] leading-4 text-[var(--damiao-text-muted)]">{entry.label}</dt>
                <dd className="font-mono text-xs font-semibold tabular-nums text-[var(--damiao-text-primary)]">
                  {entry.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}

        <form
          className="flex flex-wrap items-center gap-2 border-t border-[var(--damiao-border-hairline)] pt-3"
          onSubmit={(event) => void handleSaveMaxFragments(event)}
        >
          <label className="flex flex-wrap items-center gap-2 text-xs text-[var(--damiao-text-secondary)]">
            <span>滚动保留容量上限</span>
            <input
              type="number"
              aria-label="冷索引容量上限"
              min={MIN_MAX_FRAGMENTS}
              max={MAX_MAX_FRAGMENTS}
              step={1}
              value={displayedValue}
              disabled={!hasToken || updateConfig.isPending}
              onChange={(event) => dispatch({ type: 'edit', value: event.target.value })}
              className="damiao-field h-7 w-24 rounded-md border px-2 font-mono text-xs tabular-nums"
            />
            <span className="text-[var(--damiao-text-muted)]">条</span>
          </label>
          <Button type="submit" size="xs" disabled={!hasToken || updateConfig.isPending}>
            {updateConfig.isPending ? '保存中…' : '保存上限'}
          </Button>
          {feedback ? (
            <p
              role={feedback.error ? 'alert' : 'status'}
              className={cn(
                'text-[11px] leading-4',
                feedback.error ? 'text-[var(--damiao-danger-text)]' : 'text-[var(--damiao-text-secondary)]',
              )}
            >
              {feedback.text}
            </p>
          ) : null}
        </form>
      </CardContent>
    </Card>
  )
}

function SensorCard({
  item,
  connectors,
  api,
  highlighted,
  onOpenConnectors,
}: {
  readonly item: SensorStatusSnapshot
  readonly connectors: readonly ConnectorStatusSnapshot[] | undefined
  readonly api: ApiClient
  readonly highlighted: boolean
  readonly onOpenConnectors?: (connectorId?: SourceId) => void
}) {
  const update = useUpdateV2Sensor(api)
  const run = useRunV2Sensor(api)
  const panelId = useId()
  const [state, dispatch] = useReducer(updateSensor, highlighted, initSensor)
  if (state.highlighted !== highlighted) dispatch({ type: 'highlightChanged', highlighted })
  const { intervalDraft, toggleError, expanded } = state
  const cardRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (highlighted) cardRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [highlighted])

  const {
    connectorId, connectorLabel, notice, push, patrol, minIntervalSec, intervalDisplay,
    intervalPlaceholder, unsavedInterval, hasConfigPanel, pushHint,
  } = selectSensorCard(item, connectors, state)
  const pending = update.isPending || run.isPending
  const result = run.data
  const health = healthMeta[item.health]
  const ModeIcon = modeMeta[item.descriptor.mode].icon

  async function handleToggle(enabled: boolean) {
    dispatch({ type: 'toggleFeedback', error: null })
    run.reset()
    try {
      await update.mutateAsync({ id: item.descriptor.id, patch: { enabled } })
    } catch (error) {
      dispatch({ type: 'toggleFeedback', error: formatApiError(error) })
    }
  }

  const cardActionError = toggleError ?? (run.error ? formatApiError(run.error) : null)
  const lastSync = parseMoment(item.lastSyncAt)
  const nextRetry = parseMoment(item.nextRetryAt)

  return (
    <article
      ref={cardRef}
      aria-label={item.descriptor.name}
      data-testid={`sensor-${item.descriptor.id}-card`}
      className={cn(
        'overflow-hidden rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] transition-colors',
        !item.config.enabled && 'bg-[var(--damiao-surface-recessed)]/60',
        highlighted && 'ring-2 ring-[var(--damiao-focus-color)]',
      )}
    >
      <div className="flex items-start gap-2.5 p-3">
        <span
          aria-hidden="true"
          className="grid size-8 shrink-0 place-items-center rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] text-[var(--damiao-text-secondary)]"
        >
          <ModeIcon className="size-4" strokeWidth={1.5} />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h4 className="wrap-anywhere text-sm font-semibold leading-5">{item.descriptor.name}</h4>
            <Badge>{modeMeta[item.descriptor.mode].label}</Badge>
          </div>
          {item.descriptor.description ? (
            <p className="wrap-anywhere text-[11px] leading-4 text-[var(--damiao-text-muted)]">
              {item.descriptor.description}
            </p>
          ) : null}
          <div className={meta}>
            <ConnectionStatus label={health.label} tone={health.tone} />
            {connectorId ? <span className="wrap-anywhere">绑定 {connectorLabel}</span> : null}
            <span>
              上次同步{' '}
              {lastSync ? (
                <time dateTime={item.lastSyncAt!} title={lastSync.toLocaleString()}>
                  {describePast(item.lastSyncAt)}
                </time>
              ) : (
                '尚未同步'
              )}
            </span>
            <span className="tabular-nums">累计事件：{item.eventCount}</span>
            {!item.baselineEstablished ? <span>首次同步将建立基准线</span> : null}
            {item.consecutiveFailures > 0 ? (
              <span className="text-[var(--damiao-danger-text)]">连续失败 {item.consecutiveFailures}</span>
            ) : null}
            {item.nextRetryAt ? (
              <span>
                下次重试{' '}
                {nextRetry ? (
                  <time dateTime={item.nextRetryAt} title={nextRetry.toLocaleString()}>
                    {describeRetry(item.nextRetryAt)}
                  </time>
                ) : (
                  describeRetry(item.nextRetryAt)
                )}
              </span>
            ) : null}
          </div>
        </div>
        <Switch
          checked={item.config.enabled}
          disabled={pending}
          aria-label={`启用感知 ${item.descriptor.name}`}
          onChange={(event) => void handleToggle(event.target.checked)}
        />
      </div>

      {notice || item.lastError || cardActionError ? (
        <div className="space-y-1.5 px-3 pb-2.5">
          {notice ? (
            <div
              {...(notice.tone === 'danger' ? { role: 'alert' } : {})}
              className={notice.tone === 'danger' ? dangerStrip : infoStrip}
            >
              <span className="wrap-anywhere">{notice.text}</span>
              {onOpenConnectors ? (
                <Button size="xs" variant="outline" onClick={() => onOpenConnectors(connectorId ?? undefined)}>
                  前往连接
                </Button>
              ) : null}
            </div>
          ) : null}
          {item.lastError ? (
            <p role="alert" className={cn(dangerStrip, 'block wrap-anywhere')}>
              最近错误：{item.lastError}
            </p>
          ) : null}
          {cardActionError ? (
            <p role="alert" className={cn(dangerStrip, 'block wrap-anywhere')}>
              {cardActionError}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--damiao-border-hairline)] px-2.5 py-1.5">
        {hasConfigPanel ? (
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            aria-controls={panelId}
            title={unsavedInterval ? '配置 · 有未保存修改' : undefined}
            onClick={() => dispatch({ type: 'toggleExpanded' })}
          >
            <SlidersHorizontal aria-hidden="true" className="size-3.5" />
            配置
            {unsavedInterval ? (
              <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--damiao-warning-text)]" />
            ) : null}
            <ChevronDown
              aria-hidden="true"
              className={cn('size-3.5 transition-transform duration-150 motion-reduce:transition-none', expanded && 'rotate-180')}
            />
          </Button>
        ) : null}
        {push ? (
          <p role="status" className="min-w-0 text-[11px] leading-4 text-[var(--damiao-text-muted)]">
            {pushHint}
          </p>
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              dispatch({ type: 'toggleFeedback', error: null })
              run.mutate({ id: item.descriptor.id, opts: { force: true, ignoreBackoff: true } })
            }}
          >
            <Play aria-hidden="true" className="size-3.5" />
            {run.isPending ? '试跑中…' : '立即试跑'}
          </Button>
        )}
      </div>

      <div
        id={panelId}
        hidden={!expanded || !hasConfigPanel}
        className="space-y-2.5 border-t border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)]/60 px-3 py-3"
      >
        <SchemaConfigForm
          fields={item.descriptor.configSchema}
          config={item.config.config}
          hasSecrets={item.config.hasSecrets}
          pending={pending}
          onSave={async (config) => {
            dispatch({ type: 'toggleFeedback', error: null })
            const interval = buildIntervalPatch(item.descriptor.mode, intervalDraft)
            if ('error' in interval) throw new Error(interval.error)
            await update.mutateAsync({
              id: item.descriptor.id,
              patch: { config, ...interval.patch },
            })
            dispatch({ type: 'configurationSaved' })
            run.reset()
          }}
        >
          {!push ? (
            <label className="block space-y-1">
              <span className="block font-medium text-[var(--damiao-text-secondary)]">
                轮询间隔（秒，{patrol ? `最低 ${MIN_INTERVAL_PATROL_SEC} 秒，` : ''}留空使用默认值）
              </span>
              <input
                aria-label={`${item.descriptor.name} 轮询间隔`}
                className="damiao-field block w-full rounded-md border px-2.5 py-1.5 font-mono tabular-nums"
                type="number"
                min={minIntervalSec}
                max={MAX_INTERVAL_SEC}
                step={1}
                placeholder={intervalPlaceholder}
                value={intervalDisplay}
                onChange={(event) => dispatch({ type: 'intervalEdited', value: event.target.value })}
              />
            </label>
          ) : null}
        </SchemaConfigForm>
        <p className="text-[11px] leading-4 text-[var(--damiao-text-muted)]">
          {push
            ? '启用后开始监听，保存配置会重启监听，停用后停止。'
            : `试跑会执行一次采集并写入冷索引，跳过停用与退避等待；绑定连接仍需启用。${patrol ? '巡检会调用模型。' : ''}`}
        </p>
      </div>

      {result ? (
        <div
          role={result.ok ? 'status' : 'alert'}
          className="space-y-0.5 border-t border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-subtle)] px-3 py-2 text-[11px] leading-4"
        >
          <p className="font-medium text-[var(--damiao-text-primary)]">
            {result.skipped
              ? `已跳过：${result.reason ? skipLabels[result.reason] : '未执行'}`
              : result.ok
                ? '试跑完成'
                : '试跑失败'}
            {result.isBaselineRun ? ' · 已建立基准线' : ''}
          </p>
          <p className="font-mono tabular-nums text-[var(--damiao-text-secondary)]">
            片段 {result.fragmentCount} · 变化 {result.changeCount} · 入库{' '}
            {result.insertedCount ?? 0} · 去重 {result.deduplicatedCount ?? 0}
          </p>
          {result.error ? <p className="wrap-anywhere text-[var(--damiao-danger-text)]">{result.error}</p> : null}
        </div>
      ) : null}
    </article>
  )
}

function PatrolStatus({ patrols }: { patrols: readonly SensorStatusSnapshot[] }) {
  return (
    <details className="space-y-2 rounded-xl border border-[var(--damiao-border-default)] p-3" data-testid="patrol-status">
      <summary className="cursor-pointer text-sm font-semibold">巡检状态</summary>
      {patrols.length ? (
        <ul className="divide-y divide-[var(--damiao-border-hairline)]">
          {patrols.map(({ descriptor, health, lastSyncAt, lastSuccessAt, lastError }) => (
            <li key={descriptor.id} className="space-y-1 py-2">
              <div className="flex flex-wrap items-baseline gap-2 text-sm">
                <span className="wrap-anywhere font-medium">{descriptor.name}</span>
                <ConnectionStatus label={healthMeta[health].label} tone={healthMeta[health].tone} />
              </div>
              <div className={meta}>
                <span>上次运行 {lastSyncAt ? <time dateTime={lastSyncAt} title={new Date(lastSyncAt).toLocaleString()}>{describePast(lastSyncAt)}</time> : '尚未运行'}</span>
                {lastSuccessAt ? <span>上次成功 <time dateTime={lastSuccessAt} title={new Date(lastSuccessAt).toLocaleString()}>{describePast(lastSuccessAt)}</time></span> : null}
              </div>
              {lastError ? <p className="wrap-anywhere text-xs text-[var(--damiao-danger-text)]">{lastError}</p> : null}
            </li>
          ))}
        </ul>
      ) : <p className={meta}>暂无已安装的巡检感知。</p>}
    </details>
  )
}

function AvailableSensorPresets({ api, available }: {
  api: ApiClient; available: ReturnType<typeof selectSensorsPanel>['available']
}) {
  const install = useUpdateV2Sensor(api)
  if (!available.length) return null
  return (
    <section className="space-y-2" aria-label="可安装的感知预设">
      <h3 className="text-sm font-semibold">可安装的感知预设</h3>
      <p className={meta}>安装后可先配置，再启用采集。</p>
      <ul className="divide-y divide-[var(--damiao-border-hairline)] rounded-xl border border-[var(--damiao-border-default)] px-3">
        {available.map(({ id, name }) => (
          <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <span>{name}</span>
            <Button size="xs" aria-label={`安装预设 ${name}`} disabled={install.isPending} onClick={() => install.mutate({ id, patch: {} })}>
              {install.isPending && install.variables?.id === id ? '安装中…' : '安装预设'}
            </Button>
          </li>
        ))}
      </ul>
      {install.error ? <p role="alert" className={dangerStrip}>{formatApiError(install.error)}</p> : null}
    </section>
  )
}

export function SensorsSettingsPanel({
  api,
  hasToken,
  focusConnectorId = null,
  onOpenConnectors,
}: {
  readonly api: ApiClient
  readonly hasToken: boolean
  readonly focusConnectorId?: SourceId | null
  readonly onOpenConnectors?: (connectorId?: SourceId) => void
}) {
  const sensors = useV2Sensors(api, hasToken)
  const connectors = useV2Connectors(api, hasToken)
  const { sections, patrols, available } = selectSensorsPanel(sensors.data?.items ?? [], focusConnectorId)

  return (
    <div className="space-y-5" data-testid="sensors-settings-panel">
      <ColdIndexCapacityCard
        api={api}
        hasToken={hasToken}
      />
      {sensors.isLoading ? (
        <p role="status" className="text-xs text-[var(--damiao-text-secondary)]">正在读取感知…</p>
      ) : null}
      {sensors.error || connectors.error ? (
        <p role="alert" className="text-xs text-[var(--damiao-danger-text)]">
          {formatApiError(sensors.error ?? connectors.error)}
        </p>
      ) : null}
      {sections.map(({ bound, title, entries, activeCount }) => (
        <section key={String(bound)} className="space-y-2.5" aria-label={title}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">{title}</h3>
            {entries.length ? (
              <span className="text-[11px] tabular-nums text-[var(--damiao-text-muted)]">
                已启用 {activeCount} / {entries.length}
              </span>
            ) : null}
          </div>
          {entries.map(({ item, highlighted }) => (
            <SensorCard
              key={item.descriptor.id}
              item={item}
              connectors={connectors.data?.items}
              api={api}
              highlighted={highlighted}
              onOpenConnectors={onOpenConnectors}
            />
          ))}
          {sensors.data && entries.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--damiao-border-default)] px-3 py-4 text-xs text-[var(--damiao-text-muted)]">
              暂无此类感知。
            </p>
          ) : null}
        </section>
      ))}
      {hasToken && sensors.data ? (
        <>
          <PatrolStatus patrols={patrols} />
          <AvailableSensorPresets api={api} available={available} />
        </>
      ) : null}
    </div>
  )
}

