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

export interface DeriveDamiaoSceneInput {
  readonly mood: DamiaoMood
  readonly modelReady?: boolean
  readonly streamingStepLabel?: string | null
  readonly liveActivity?: LiveActivitySnapshot | null
  readonly unreadTotal?: number
}

export interface DerivedDamiaoScene extends DamiaoSceneDefinition {
  readonly subtitle: string
}

function deriveLiveScene(input: DeriveDamiaoSceneInput): {
  readonly id: DamiaoSceneId
  readonly subtitle: string
  readonly label?: string
} {
  const { mood, streamingStepLabel, liveActivity } = input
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

  if (input.modelReady === false) {
    return { id: 'sleeping', label: '小憩待唤醒', subtitle: '等待唤醒 · 先连上大脑' }
  }

  const pendingAttentionCount = Math.max(0, Math.floor(liveActivity?.pendingAttentionCount ?? 0))
  if (pendingAttentionCount > 0) {
    return { id: 'alert', subtitle: `有 ${pendingAttentionCount} 项待你拍板` }
  }

  const needsAttentionCount = liveActivity?.needsAttentionCount ?? 0
  if (needsAttentionCount > 0) {
    return { id: 'alert', subtitle: `有 ${needsAttentionCount} 个后台 Worker 需要处理` }
  }

  if (unreadTotal > 0) return { id: 'alert', subtitle: `有 ${unreadTotal} 条未读消息` }

  const runningSchedule = liveActivity?.runningSchedules[0]
  if (runningSchedule) {
    const title = runningSchedule.title.trim()
    return {
      id: 'patrolling',
      subtitle: title ? `定时任务：${title}` : '正在执行定时任务…',
    }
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

  return { id: 'idle', subtitle: '桌边待命' }
}

export function deriveDamiaoScene(input: DeriveDamiaoSceneInput): DerivedDamiaoScene {
  const live = deriveLiveScene(input)
  return {
    ...DAMIAO_SCENES[live.id],
    ...(live.label ? { label: live.label } : {}),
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
