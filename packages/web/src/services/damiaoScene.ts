import type { LiveActivitySnapshot } from '@damiao/contracts'
import type { DamiaoMood } from './assistantMood.js'
import type { StreamingDraft } from '../queries/keys.js'

export type DamiaoSceneId =
  | 'working'
  | 'alert'
  | 'patrolling'
  | 'watching'
  | 'sleeping'
  | 'idle'

export type DamiaoSceneAccent =
  | 'amber'
  | 'coral'
  | 'iris'
  | 'teal'
  | 'slate'
  | 'sage'

export interface DamiaoSceneDefinition {
  readonly id: DamiaoSceneId
  readonly label: string
  readonly videoSrc: string
  readonly posterSrc: string
  readonly accent: DamiaoSceneAccent
}

export const DAMIAO_SCENE_IDS: readonly DamiaoSceneId[] = [
  'working',
  'alert',
  'patrolling',
  'watching',
  'sleeping',
  'idle',
] as const

export const DAMIAO_SCENES: Readonly<Record<DamiaoSceneId, DamiaoSceneDefinition>> = {
  working: {
    id: 'working',
    label: '干活中',
    videoSrc: '/damiao-scenes/working.mp4',
    posterSrc: '/damiao-scenes/working.gif',
    accent: 'amber',
  },
  alert: {
    id: 'alert',
    label: '有新发现',
    videoSrc: '/damiao-scenes/alert.mp4',
    posterSrc: '/damiao-scenes/alert.gif',
    accent: 'coral',
  },
  patrolling: {
    id: 'patrolling',
    label: '巡逻放哨',
    videoSrc: '/damiao-scenes/patrolling.mp4',
    posterSrc: '/damiao-scenes/patrolling.gif',
    accent: 'iris',
  },
  watching: {
    id: 'watching',
    label: '后台监工',
    videoSrc: '/damiao-scenes/watching.mp4',
    posterSrc: '/damiao-scenes/watching.gif',
    accent: 'teal',
  },
  sleeping: {
    id: 'sleeping',
    label: '静音休眠',
    videoSrc: '/damiao-scenes/sleeping.mp4',
    posterSrc: '/damiao-scenes/sleeping.gif',
    accent: 'slate',
  },
  idle: {
    id: 'idle',
    label: '桌边待命',
    videoSrc: '/damiao-scenes/idle.mp4',
    posterSrc: '/damiao-scenes/idle.gif',
    accent: 'sage',
  },
}

export const ALERT_PATROL_WINDOW_MS = 90_000
export const PATROLLING_WINDOW_MS = 35_000
export interface DeriveDamiaoSceneInput {
  readonly mood: DamiaoMood
  readonly streamingStepLabel?: string | null
  readonly liveActivity?: LiveActivitySnapshot | null
  readonly nowMs: number
  readonly unreadTotal?: number
}

export interface DerivedDamiaoScene extends DamiaoSceneDefinition {
  readonly subtitle: string
}

function parsePatrolAgeMs(createdAt: string, nowMs: number): number | null {
  const parsed = Date.parse(createdAt)
  if (Number.isNaN(parsed)) return null
  return Math.max(0, nowMs - parsed)
}

export function formatRelativePatrolAge(createdAt: string, nowMs: number): string {
  const ageMs = parsePatrolAgeMs(createdAt, nowMs)
  if (ageMs === null || ageMs < 60_000) return '刚刚'
  if (ageMs < 3_600_000) {
    return `${Math.floor(ageMs / 60_000)} 分钟前`
  }
  if (ageMs < 86_400_000) {
    return `${Math.floor(ageMs / 3_600_000)} 小时前`
  }
  return `${Math.floor(ageMs / 86_400_000)} 天前`
}

function deriveLiveScene(input: DeriveDamiaoSceneInput): {
  readonly id: DamiaoSceneId
  readonly subtitle: string
} {
  const { mood, streamingStepLabel, liveActivity, nowMs } = input
  const unreadTotal = Math.max(0, Math.floor(input.unreadTotal ?? 0))

  // 1. working: actively thinking or replying
  if (mood === 'thinking' || mood === 'replying') {
    const stepText = streamingStepLabel?.trim()
    const subtitle = stepText && stepText.length > 0
      ? stepText
      : mood === 'thinking'
        ? '深度思考中…'
        : '正在回复…'
    return { id: 'working', subtitle }
  }

  // Disconnected/resting overrides stale cached telemetry so we don't show outdated alerts/watches
  if (mood === 'resting') {
    return { id: 'sleeping', subtitle: '等待连接' }
  }

  const pendingAttentionCount = Math.max(0, Math.floor(liveActivity?.pendingAttentionCount ?? 0))
  if (pendingAttentionCount > 0) {
    return { id: 'alert', subtitle: `有 ${pendingAttentionCount} 项待你拍板` }
  }

  const needsAttentionCount = liveActivity?.needsAttentionCount ?? 0
  if (needsAttentionCount > 0) {
    return { id: 'alert', subtitle: `有 ${needsAttentionCount} 个后台 Worker 需要处理` }
  }

  const recentPatrol = liveActivity?.recentPatrol ?? null
  const patrolAgeMs = recentPatrol ? parsePatrolAgeMs(recentPatrol.createdAt, nowMs) : null
  const recentPatrolDelivered =
    recentPatrol !== null
    && recentPatrol.decision === 'deliver'
    && patrolAgeMs !== null
    && patrolAgeMs <= ALERT_PATROL_WINDOW_MS

  if (recentPatrolDelivered) {
    return { id: 'alert', subtitle: recentPatrol.summary.trim() || '刚发现新动态' }
  }
  if (unreadTotal > 0) return { id: 'alert', subtitle: `有 ${unreadTotal} 条未读消息` }

  const runningSchedules = liveActivity?.runningSchedules ?? []
  const recentPatrolActive =
    recentPatrol !== null
    && patrolAgeMs !== null
    && patrolAgeMs <= PATROLLING_WINDOW_MS

  // 3. patrolling: running schedule or very recent patrol (<= 35s)
  if (runningSchedules.length > 0 || recentPatrolActive) {
    if (runningSchedules.length > 0) {
      const firstTitle = runningSchedules[0]!.title.trim()
      return {
        id: 'patrolling',
        subtitle: firstTitle ? `定时任务：${firstTitle}` : '正在执行定时任务…',
      }
    }
    const summary = recentPatrol?.summary.trim()
    return { id: 'patrolling', subtitle: summary || '正在巡逻检查…' }
  }

  const activeWatches = (liveActivity?.activeWatches ?? []).filter(
    (watch) => watch.targets.length > 0 || (liveActivity?.activeWatchTargetCount ?? 0) > 0,
  )

  // 4. watching: active background watches on sub-agents
  if (activeWatches.length > 0) {
    const first = activeWatches[0]!
    const targetCount = liveActivity?.activeWatchTargetCount ?? activeWatches.length
    const firstLineGoal = (first.goal.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '')
      || first.targets[0]?.trim()
      || ''
    const goal = firstLineGoal.length > 36 ? `${firstLineGoal.slice(0, 35)}…` : firstLineGoal
    return {
      id: 'watching',
      subtitle: targetCount > 0
        ? (goal ? `监工 ${targetCount} 个代理 · ${goal}` : `监工 ${targetCount} 个代理`)
        : (goal || '后台监工中'),
    }
  }

  // 5. sleeping: proactive paused (mood === 'resting' handled above before stale telemetry)
  if (liveActivity?.proactivePaused === true) {
    return {
      id: 'sleeping',
      subtitle: '静音休眠中',
    }
  }

  // 6. idle: fallback
  if (recentPatrol) {
    return {
      id: 'idle',
      subtitle: `上次巡逻 ${formatRelativePatrolAge(recentPatrol.createdAt, nowMs)}`,
    }
  }
  return { id: 'idle', subtitle: '桌边待命' }
}

export function deriveDamiaoScene(input: DeriveDamiaoSceneInput): DerivedDamiaoScene {
  const live = deriveLiveScene(input)
  return {
    ...DAMIAO_SCENES[live.id],
    subtitle: live.subtitle,
  }
}

export const resolveDamiaoScene = deriveDamiaoScene

export function extractStreamingStepLabel(drafts: ReadonlyArray<StreamingDraft>): string | null {
  if (drafts.length === 0) return null
  let latest = drafts[0]!
  for (let i = 1; i < drafts.length; i += 1) {
    const candidate = drafts[i]!
    if (candidate.updatedAt >= latest.updatedAt) {
      latest = candidate
    }
  }

  const steps = latest.steps
  if (steps && steps.length > 0) {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i]!
      if (step.status === 'running' && step.label.trim()) {
        return step.label.trim()
      }
    }
  }

  switch (latest.phase) {
    case 'thinking':
      return '深度思考中…'
    case 'tool':
      return '正在调用工具…'
    case 'compacting':
      return '正在整理上下文…'
    case 'replying':
      return '正在回复…'
    default:
      return null
  }
}
