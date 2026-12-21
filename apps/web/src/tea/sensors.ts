import {
  SourceId, type ColdIndexSnapshot, type ConnectorStatusSnapshot, type SensorMode, type SensorStatusSnapshot,
} from '@damiao/contracts'
import { isConnectorNotProbed } from './connectorHealth.js'

export const MIN_INTERVAL_PATROL_SEC = 60
export const MAX_INTERVAL_SEC = 86_400
export const MIN_MAX_FRAGMENTS = 50
export const MAX_MAX_FRAGMENTS = 100_000
const minInterval = (mode: SensorMode) => mode === 'agent-patrol' ? MIN_INTERVAL_PATROL_SEC : 5

// /sensors lists installed instances only; these presets can be installed by ID.
const sensorPresets = [
  { id: SourceId.make('github-prs'), name: 'GitHub PR 动态感知' },
  { id: SourceId.make('jira-assigned'), name: 'Jira 工单池感知' },
  { id: SourceId.make('slack-mentions'), name: 'Slack 频道与提及感知' },
  { id: SourceId.make('fs-watch'), name: '本地目录监听' },
]

export const connectorIdFor = (item: SensorStatusSnapshot): SourceId | null =>
  item.config.connectorId ?? item.descriptor.connectorId ?? null

export function selectSensorsPanel(items: readonly SensorStatusSnapshot[], focus: SourceId | null) {
  return {
    sections: [true, false].map((bound) => {
      const entries = items.flatMap((item) => {
        const id = connectorIdFor(item)
        return Boolean(id) === bound ? [{ item, highlighted: focus !== null && focus === id }] : []
      })
      return {
        bound, title: bound ? '连接支持的感知' : '独立感知',
        entries, activeCount: entries.filter(({ item }) => item.config.enabled).length,
      }
    }),
    patrols: items.filter(({ descriptor }) => descriptor.mode === 'agent-patrol'),
    available: sensorPresets.filter(({ id }) => !items.some(({ descriptor }) => descriptor.id === id)),
  }
}

function selectConnectorNotice(id: SourceId | null, loaded: boolean, connector?: ConnectorStatusSnapshot) {
  if (!id || !loaded) return null
  if (!connector) return { tone: 'danger', text: '绑定连接不存在，请检查插件或 MCP 配置。' } as const
  if (!connector.config.enabled) return { tone: 'danger', text: '绑定连接已停用，请先启用连接。' } as const
  if (isConnectorNotProbed(connector)) return { tone: 'info', text: '绑定连接尚未检测，可前往连接检测可用性。' } as const
  if (connector.health.status !== 'ready') {
    return { tone: 'danger', text: `绑定连接尚未就绪：${connector.health.detail}` } as const
  }
  return null
}

export interface SensorState {
  readonly highlighted: boolean
  readonly expanded: boolean
  readonly intervalDraft: string | null
  readonly toggleError: string | null
}

export type SensorMsg =
  | { readonly type: 'highlightChanged'; readonly highlighted: boolean }
  | { readonly type: 'toggleExpanded' | 'configurationSaved' }
  | { readonly type: 'intervalEdited'; readonly value: string }
  | { readonly type: 'toggleFeedback'; readonly error: string | null }

export function initSensor(highlighted: boolean): SensorState {
  return { highlighted, expanded: highlighted, intervalDraft: null, toggleError: null }
}

export function updateSensor(state: SensorState, msg: SensorMsg): SensorState {
  switch (msg.type) {
    case 'highlightChanged':
      return state.highlighted === msg.highlighted ? state : {
        ...state, highlighted: msg.highlighted, expanded: msg.highlighted || state.expanded,
      }
    case 'toggleExpanded': return { ...state, expanded: !state.expanded }
    case 'intervalEdited': return { ...state, intervalDraft: msg.value }
    case 'configurationSaved': return { ...state, intervalDraft: null }
    case 'toggleFeedback': return { ...state, toggleError: msg.error }
  }
}

export function selectSensorCard(
  item: SensorStatusSnapshot, connectors: readonly ConnectorStatusSnapshot[] | undefined, state: SensorState,
) {
  const { mode, defaultIntervalSec, configSchema } = item.descriptor
  const connectorId = connectorIdFor(item)
  const connector = connectors?.find((entry) => entry.descriptor.id === connectorId)
  const push = mode === 'push'
  return {
    connectorId, connectorLabel: connector?.descriptor.name ?? connectorId,
    notice: selectConnectorNotice(connectorId, connectors !== undefined, connector),
    push, patrol: mode === 'agent-patrol', minIntervalSec: minInterval(mode),
    intervalDisplay: state.intervalDraft ?? (item.config.intervalSec != null ? String(item.config.intervalSec) : ''),
    intervalPlaceholder: defaultIntervalSec != null ? `默认 ${defaultIntervalSec} 秒` : '留空使用默认值',
    unsavedInterval: state.intervalDraft !== null,
    hasConfigPanel: !push || configSchema.length > 0,
    pushHint: item.health === 'listening'
      ? 'Push 正在监听，事件到达后自动采集。'
      : item.config.enabled
        ? 'Push 已启用，当前尚未监听，请查看运行状态或错误。'
        : 'Push 监听已关闭。',
  }
}

export function buildIntervalPatch(mode: SensorMode, draft: string | null):
  | { readonly patch: { readonly intervalSec?: number | null } }
  | { readonly error: string } {
  if (mode === 'push' || draft === null) return { patch: {} }
  const trimmed = draft.trim()
  if (!trimmed) return { patch: { intervalSec: null } }
  const intervalSec = Number(trimmed)
  const min = minInterval(mode)
  if (!Number.isInteger(intervalSec) || intervalSec < min || intervalSec > MAX_INTERVAL_SEC) {
    const prefix = mode === 'agent-patrol' ? '巡检模式的' : ''
    return { error: `${prefix}轮询间隔须为 ${min} 至 ${MAX_INTERVAL_SEC} 秒的整数。` }
  }
  return { patch: { intervalSec } }
}

interface CapacityFeedback { readonly error: boolean; readonly text: string }
export interface CapacityState { readonly draft: string | null; readonly feedback: CapacityFeedback | null }
export const initialCapacity: CapacityState = { draft: null, feedback: null }
export type CapacityMsg =
  | { readonly type: 'edit'; readonly value: string }
  | { readonly type: 'feedback'; readonly feedback: CapacityFeedback | null }
  | { readonly type: 'saved' }

export function updateCapacity(state: CapacityState, msg: CapacityMsg): CapacityState {
  switch (msg.type) {
    case 'edit': return { draft: msg.value, feedback: null }
    case 'feedback': return { ...state, feedback: msg.feedback }
    case 'saved': return { draft: null, feedback: { error: false, text: '冷索引容量上限已更新。' } }
  }
}

export function selectCapacity(snapshot: ColdIndexSnapshot | undefined, state: CapacityState) {
  const effectiveMax = snapshot?.maxFragments ?? 5000
  const total = snapshot?.totalFragments
  const counts = snapshot?.countsBySource
  return {
    effectiveMax, total, displayedValue: state.draft ?? String(effectiveMax),
    usage: total === undefined || effectiveMax <= 0 ? null : Math.max(0, Math.min(100, Math.round((total / effectiveMax) * 100))),
    breakdown: counts ? Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))
      .map(([source, value]) => ({ label: `${source} 片段`, value })) : [],
  }
}

export function buildCapacityCommand(input: string):
  | { readonly error: string }
  | { readonly patch: { readonly maxFragments: number } } {
  const value = input.trim()
  const maxFragments = Number(value)
  if (!value || !Number.isInteger(maxFragments) || maxFragments < MIN_MAX_FRAGMENTS || maxFragments > MAX_MAX_FRAGMENTS) {
    return { error: `冷索引容量上限须为 ${MIN_MAX_FRAGMENTS} 至 ${MAX_MAX_FRAGMENTS} 的整数。` } as const
  }
  return { patch: { maxFragments } } as const
}

export function parseMoment(iso: string | null | undefined): Date | null {
  if (!iso) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

export function describeSensorMoment(iso: string | null, now: number, kind: 'past' | 'retry', fallback: string): string {
  const date = parseMoment(iso)
  if (!date) return fallback
  const delta = date.getTime() - now
  if (kind === 'retry' && delta <= 0) return '即将重试'
  const duration = kind === 'past' ? -delta : delta
  if (duration < 60_000) return kind === 'past' ? '刚刚' : '不到 1 分钟后'
  const suffix = kind === 'past' ? '前' : '后'
  if (duration < 3_600_000) return `${Math.floor(duration / 60_000)} 分钟${suffix}`
  if (duration < 86_400_000) return `${Math.floor(duration / 3_600_000)} 小时${suffix}`
  return date.toLocaleDateString()
}
