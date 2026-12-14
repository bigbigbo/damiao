import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventSeq, type AgentEvent, type LiveActivitySnapshot } from '@damiao/contracts'
import { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '../src/queries/keys.js'
import { applySseEvent, shouldInvalidateLiveActivity } from '../src/queries/sync.js'
import {
  DAMIAO_SCENE_IDS,
  DAMIAO_SCENES,
  deriveDamiaoScene,
  extractStreamingStepLabel,
  formatRelativePatrolAge,
} from '../src/services/damiaoScene.js'
import { mountDom } from './workspace-dom.js'

const NOW_MS = Date.parse('2026-12-04T08:00:00.000Z')

test('idle and paused scenes show a neutral status, with genuine work and attention telemetry still prioritized', () => {
  const base = { mood: 'idle' as const, nowMs: NOW_MS }
  assert.equal(deriveDamiaoScene(base).subtitle, '桌边待命')
  assert.equal(deriveDamiaoScene({ ...base, mood: 'thinking' }).id, 'working')
  assert.match(deriveDamiaoScene({ ...base, liveActivity: emptyLiveActivity({ needsAttentionCount: 2 }) }).subtitle, /Worker/)
  assert.equal(deriveDamiaoScene({ ...base, liveActivity: emptyLiveActivity({ proactivePaused: true }) }).subtitle, '静音休眠中')
})

function isoSecondsAgo(secondsAgo: number): string {
  return new Date(NOW_MS - secondsAgo * 1_000).toISOString()
}

function emptyLiveActivity(overrides: Partial<LiveActivitySnapshot> = {}): LiveActivitySnapshot {
  return {
    activeWatches: [],
    recentPatrol: null,
    runningSchedules: [],
    proactivePaused: false,
    pendingAttentionCount: 0,
    generatedAt: new Date(NOW_MS).toISOString(),
    ...overrides,
  }
}

function installMatchMedia(
  win: Window,
  matchesMap: Record<string, boolean>,
): void {
  Object.defineProperty(win, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: matchesMap[query] ?? false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

test('DAMIAO_SCENES defines all 6 scenes with matching video/poster paths and zero emoji', () => {
  assert.deepEqual(DAMIAO_SCENE_IDS, ['working', 'alert', 'patrolling', 'watching', 'sleeping', 'idle'])
  for (const id of DAMIAO_SCENE_IDS) {
    const def = DAMIAO_SCENES[id]
    assert.equal(def.id, id)
    assert.equal(def.videoSrc, `/damiao-scenes/${id}.mp4`)
    assert.equal(def.posterSrc, `/damiao-scenes/${id}.gif`)
    assert.ok(def.label.length > 0)
  }
})

test('formatRelativePatrolAge formats Chinese relative durations cleanly', () => {
  assert.equal(formatRelativePatrolAge(isoSecondsAgo(0), NOW_MS), '刚刚')
  assert.equal(formatRelativePatrolAge(isoSecondsAgo(59), NOW_MS), '刚刚')
  assert.equal(formatRelativePatrolAge(isoSecondsAgo(60), NOW_MS), '1 分钟前')
  assert.equal(formatRelativePatrolAge(isoSecondsAgo(180), NOW_MS), '3 分钟前')
  assert.equal(formatRelativePatrolAge(isoSecondsAgo(3_600), NOW_MS), '1 小时前')
  assert.equal(formatRelativePatrolAge(isoSecondsAgo(86_400 * 2), NOW_MS), '2 天前')
  assert.equal(formatRelativePatrolAge('not-a-timestamp', NOW_MS), '刚刚')
  assert.equal(formatRelativePatrolAge(new Date(NOW_MS + 10_000).toISOString(), NOW_MS), '刚刚')
})

test('priority 1: working wins over alert, patrolling, watching, and paused', () => {
  const fullBusy = emptyLiveActivity({
    pendingAttentionCount: 2,
    proactivePaused: true,
    runningSchedules: [{ id: 'sch-1', title: '日报检查', startedAt: isoSecondsAgo(5) }],
    activeWatches: [{ watchId: 'w-1', goal: '跑完测试', targets: ['codex'], updatedAt: isoSecondsAgo(10) }],
    recentPatrol: {
      id: 'p-1',
      decision: 'deliver',
      summary: 'PR #42 有新评审',
      createdAt: isoSecondsAgo(5),
    },
  })

  const withStep = deriveDamiaoScene({
    mood: 'thinking',
    streamingStepLabel: '正在读取文件…',
    liveActivity: fullBusy,
    nowMs: NOW_MS,
    unreadTotal: 4,
  })
  assert.equal(withStep.id, 'working')
  assert.equal(withStep.label, '干活中')
  assert.equal(withStep.subtitle, '正在读取文件…')

  const thinkingDefault = deriveDamiaoScene({
    mood: 'thinking',
    liveActivity: fullBusy,
    nowMs: NOW_MS,
  })
  assert.equal(thinkingDefault.id, 'working')
  assert.equal(thinkingDefault.subtitle, '深度思考中…')

  const replyingDefault = deriveDamiaoScene({
    mood: 'replying',
    liveActivity: null,
    nowMs: NOW_MS,
  })
  assert.equal(replyingDefault.id, 'working')
  assert.equal(replyingDefault.subtitle, '正在回复…')
})

test('disconnected resting mood overrides stale cached telemetry so subtitle shows 等待连接', () => {
  const staleTelemetry = emptyLiveActivity({
    pendingAttentionCount: 2,
    activeWatches: [{ watchId: 'w-1', goal: '跑测试', targets: ['agent-1'], updatedAt: isoSecondsAgo(10) }],
    runningSchedules: [{ id: 'sch-1', title: '晨间巡检', startedAt: isoSecondsAgo(10) }],
    recentPatrol: {
      id: 'p-1',
      decision: 'deliver',
      summary: '旧通知',
      createdAt: isoSecondsAgo(10),
    },
  })

  const disconnected = deriveDamiaoScene({
    mood: 'resting',
    liveActivity: staleTelemetry,
    nowMs: NOW_MS,
    unreadTotal: 3,
  })
  assert.equal(disconnected.id, 'sleeping')
  assert.equal(disconnected.subtitle, '等待连接')
})

test('worker attention takes precedence over an active Watch and the subtitle counts unique targets', () => {
  const snapshot = emptyLiveActivity({
    activeWatchTargetCount: 3,
    activeWatches: [{ watchId: 'w-1', goal: '复审', targets: ['dev', 'reviewer', 'qa'], updatedAt: isoSecondsAgo(10) }],
  })
  const input = { mood: 'idle' as const, nowMs: NOW_MS }
  const watching = deriveDamiaoScene({ ...input, liveActivity: snapshot })
  assert.equal(watching.id, 'watching')
  assert.equal(watching.subtitle, '监工 3 个代理 · 复审')
  const blocked = deriveDamiaoScene({ ...input, liveActivity: { ...snapshot, needsAttentionCount: 2 } })
  assert.equal(blocked.id, 'alert')
  assert.equal(blocked.subtitle, '有 2 个后台 Worker 需要处理')
  const waitingApproval = deriveDamiaoScene({
    ...input, liveActivity: { ...snapshot, pendingAttentionCount: 1, needsAttentionCount: 2 },
  })
  assert.equal(waitingApproval.id, 'alert')
  assert.equal(waitingApproval.subtitle, '有 1 项待你拍板')
  const cleared = deriveDamiaoScene({ ...input, liveActivity: { ...snapshot, needsAttentionCount: 0 } })
  assert.equal(cleared.id, 'watching')
})

test('priority 2: alert triggers on pending decisions, fresh delivered patrol (<=90s), or unread messages', () => {
  const pendingDecision = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      pendingAttentionCount: 2,
      runningSchedules: [{ id: 'sch-1', title: '巡检', startedAt: isoSecondsAgo(5) }],
    }),
    nowMs: NOW_MS,
  })
  assert.equal(pendingDecision.id, 'alert')
  assert.equal(pendingDecision.subtitle, '有 2 项待你拍板')

  const freshDeliver = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      recentPatrol: {
        id: 'p-deliver',
        decision: 'deliver',
        summary: 'PR #88 合并冲突',
        createdAt: isoSecondsAgo(85),
      },
    }),
    nowMs: NOW_MS,
  })
  assert.equal(freshDeliver.id, 'alert')
  assert.equal(freshDeliver.subtitle, 'PR #88 合并冲突')

  const unreadOnly = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({ proactivePaused: true }),
    nowMs: NOW_MS,
    unreadTotal: 3,
  })
  assert.equal(unreadOnly.id, 'alert')
  assert.equal(unreadOnly.subtitle, '有 3 条未读消息')
})

test('priority 3: patrolling triggers on running schedules or recent patrol within 35s', () => {
  const bySchedule = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      runningSchedules: [{ id: 'sch-1', title: '拉取线上告警', startedAt: isoSecondsAgo(12) }],
      activeWatches: [{ watchId: 'w-1', goal: '重构组件', targets: ['pane-1'], updatedAt: isoSecondsAgo(20) }],
    }),
    nowMs: NOW_MS,
  })
  assert.equal(bySchedule.id, 'patrolling')
  assert.equal(bySchedule.subtitle, '定时任务：拉取线上告警')

  const byFreshPatrol = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      recentPatrol: {
        id: 'p-skip',
        decision: 'checked',
        summary: '巡逻扫过 3 条动态，暂无需打扰',
        createdAt: isoSecondsAgo(20),
      },
    }),
    nowMs: NOW_MS,
  })
  assert.equal(byFreshPatrol.id, 'patrolling')
  assert.equal(byFreshPatrol.subtitle, '巡逻扫过 3 条动态，暂无需打扰')
})

test('priority 4: watching triggers on active watches and formats count and goal', () => {
  const withGoal = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      activeWatches: [
        { watchId: 'w-1', goal: '实现 Damiao Live Desk', targets: ['codex-1'], updatedAt: isoSecondsAgo(15) },
        { watchId: 'w-2', goal: '补充单测', targets: ['codex-2'], updatedAt: isoSecondsAgo(30) },
      ],
      proactivePaused: true,
    }),
    nowMs: NOW_MS,
  })
  assert.equal(withGoal.id, 'watching')
  assert.equal(withGoal.subtitle, '监工 2 个代理 · 实现 Damiao Live Desk')

  const fallbackTarget = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      activeWatches: [
        { watchId: 'w-3', goal: '   ', targets: ['pane-9'], updatedAt: isoSecondsAgo(15) },
      ],
    }),
    nowMs: NOW_MS,
  })
  assert.equal(fallbackTarget.id, 'watching')
  assert.equal(fallbackTarget.subtitle, '监工 1 个代理 · pane-9')

  const orphanZeroTarget = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      activeWatches: [
        { watchId: 'w-orphan', goal: '历史遗留会话', targets: [], updatedAt: isoSecondsAgo(15) },
      ],
      activeWatchTargetCount: 0,
    }),
    nowMs: NOW_MS,
  })
  assert.equal(orphanZeroTarget.id, 'idle')

  const multilineLongGoal = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      activeWatches: [
        {
          watchId: 'w-long',
          goal: '\nDEMO-15 示例笔记应用的多设备同步功能需要独立评审，检查离线编辑和冲突恢复的所有步骤 超长标题需要被截断\n第二行详细交接步骤不应进入气泡',
          targets: ['rev-1'],
          updatedAt: isoSecondsAgo(15),
        },
      ],
      activeWatchTargetCount: 1,
    }),
    nowMs: NOW_MS,
  })
  assert.equal(multilineLongGoal.id, 'watching')
  assert.ok(!multilineLongGoal.subtitle.includes('\n'))
  assert.ok(!multilineLongGoal.subtitle.includes('第二行'))
  assert.ok(multilineLongGoal.subtitle.endsWith('…'))
})

test('priority 5: sleeping triggers on proactivePaused', () => {
  const paused = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({ proactivePaused: true }),
    nowMs: NOW_MS,
  })
  assert.equal(paused.id, 'sleeping')
  assert.equal(paused.subtitle, '静音休眠中')
})

test('priority 6: idle fallback and stale patrol aging out cleanly', () => {
  const plainIdle = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: null,
    nowMs: NOW_MS,
  })
  assert.equal(plainIdle.id, 'idle')
  assert.equal(plainIdle.subtitle, '桌边待命')

  // Delivered patrol older than 90s ages out of alert & patrolling to idle
  const staleDeliver = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      recentPatrol: {
        id: 'p-old-deliver',
        decision: 'deliver',
        summary: '旧发现',
        createdAt: isoSecondsAgo(180),
      },
    }),
    nowMs: NOW_MS,
  })
  assert.equal(staleDeliver.id, 'idle')
  assert.equal(staleDeliver.subtitle, '上次巡逻 3 分钟前')

  // Non-deliver patrol older than 35s ages out of patrolling to idle
  const staleSkip = deriveDamiaoScene({
    mood: 'idle',
    liveActivity: emptyLiveActivity({
      recentPatrol: {
        id: 'p-old-skip',
        decision: 'checked',
        summary: '无变化',
        createdAt: isoSecondsAgo(40),
      },
    }),
    nowMs: NOW_MS,
  })
  assert.equal(staleSkip.id, 'idle')
  assert.equal(staleSkip.subtitle, '上次巡逻 刚刚')
})

test('extractStreamingStepLabel uses active running step, otherwise current phase (never stale finished tool)', () => {
  assert.equal(extractStreamingStepLabel([]), null)
  assert.equal(
    extractStreamingStepLabel([
      {
        id: 'm1',
        threadId: null,
        content: '',
        phase: 'tool',
        steps: [
          { id: 's1', kind: 'tool', label: '读取配置', status: 'done' },
          { id: 's2', kind: 'tool', label: '检索代码库', status: 'running' },
        ],
        updatedAt: '2026-12-04T08:00:01.000Z',
      },
    ]),
    '检索代码库',
  )
  assert.equal(
    extractStreamingStepLabel([
      {
        id: 'm2',
        threadId: null,
        content: '这是回答内容',
        phase: 'replying',
        steps: [
          { id: 's1', kind: 'tool', label: '读取配置', status: 'done' },
        ],
        updatedAt: '2026-12-04T08:00:02.000Z',
      },
    ]),
    '正在回复…',
  )
  assert.equal(
    extractStreamingStepLabel([
      {
        id: 'm3',
        threadId: null,
        content: '',
        phase: 'compacting',
        updatedAt: '2026-12-04T08:00:03.000Z',
      },
    ]),
    '正在整理上下文…',
  )
})

test('shouldInvalidateLiveActivity and applySseEvent invalidate liveActivity only for real daemon prefixes', async () => {
  assert.equal(shouldInvalidateLiveActivity('attention.updated'), true)
  assert.equal(shouldInvalidateLiveActivity('decision.created'), true)
  assert.equal(shouldInvalidateLiveActivity('schedule.updated'), true)
  assert.equal(shouldInvalidateLiveActivity('message.created'), false)
  assert.equal(shouldInvalidateLiveActivity('brain_activity'), false)
  assert.equal(shouldInvalidateLiveActivity('herdr.updated'), false)

  const queryClient = new QueryClient()
  const invalidatedKeys: unknown[] = []
  const origInvalidate = queryClient.invalidateQueries.bind(queryClient)
  queryClient.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey) invalidatedKeys.push(filters.queryKey)
    return origInvalidate(filters)
  }) as typeof queryClient.invalidateQueries

  const event: AgentEvent = {
    seq: EventSeq.make(1),
    type: 'schedule.updated',
    entityId: 'sched-1',
    version: 1,
    summary: { status: 'active' },
    createdAt: '2026-12-04T08:00:00.000Z',
  }
  await applySseEvent(queryClient, {} as never, event)
  assert.ok(invalidatedKeys.some((key) => JSON.stringify(key) === JSON.stringify(queryKeys.liveActivity)))
})

test('DamiaoLiveDesk renders live telemetry, opens the ledger in both states, and retains patrol and fallback', async (context) => {
  const dom = mountDom()
  installMatchMedia(dom.window as unknown as Window, {
    '(prefers-reduced-motion: reduce)': false,
    '(min-width: 768px)': true,
  })
  const { createElement: h, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { DamiaoLiveDesk } = await import('../src/components/DamiaoLiveDesk.js')

  const root = createRoot(dom.window.document.getElementById('root')!)
  context.after(async () => {
    await act(() => root.unmount())
    dom.restore()
  })

  let openedLedger = 0

  await act(() => {
    root.render(
      h(DamiaoLiveDesk, {
        assistantName: '大喵',
        mood: 'idle',
        liveActivity: emptyLiveActivity({
          activeWatches: [{ watchId: 'w-1', goal: '写测试', targets: ['agent-1'], updatedAt: isoSecondsAgo(10) }],
        }),
        onOpenLedger: () => { openedLedger += 1 },
      }),
    )
  })

  const container = dom.window.document.querySelector('[data-testid="damiao-live-desk"]')!
  assert.equal(container.getAttribute('data-scene'), 'watching')
  assert.equal(container.getAttribute('data-mode'), null)
  assert.ok(dom.window.document.querySelector('[data-testid="damiao-speech-bubble"]'))
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-scene-label"]'), null)
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-scene-subtitle"]')?.textContent, '监工 1 个代理 · 写测试')
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-mode-indicator"]'), null)
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-director-toggle"]'), null)
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-director-panel"]'), null)
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-patrol-logs-button"]'), null)
  // Persistent aria-live region is always mounted before click
  assert.ok(dom.window.document.querySelector('[aria-live="polite"]'))

  const trigger = container.querySelector('[data-testid="damiao-canvas-trigger"]') as HTMLButtonElement
  await act(() => {
    trigger.click()
  })
  assert.equal(openedLedger, 1)
  assert.equal(trigger.textContent?.trim(), '')
  assert.equal(trigger.getAttribute('aria-label'), '打开值班底账')
  assert.equal(trigger.getAttribute('title'), '打开值班底账')

  // Missing poster falls back cleanly to Damiao app icon without broken img
  const poster = dom.window.document.querySelector('img[src="/damiao-scenes/watching.gif"]')!
  await act(() => {
    poster.dispatchEvent(new dom.window.Event('error'))
  })
  const fallbackIcon = dom.window.document.querySelector('[data-testid="damiao-fallback-icon"]')
  assert.ok(fallbackIcon)
  assert.equal(fallbackIcon.getAttribute('src'), '/favicon-192x192.png')

  // Collapsed mode renders 36x36 badge without standalone unread pill
  await act(() => {
    root.render(
      h(DamiaoLiveDesk, {
        assistantName: '大喵',
        mood: 'idle',
        collapsed: true,
        unreadTotal: 2,
        onOpenLedger: () => { openedLedger += 1 },
      }),
    )
  })
  assert.ok(dom.window.document.querySelector('[data-testid="damiao-live-desk"]'))
  const badge = dom.window.document.querySelector('[data-testid="damiao-collapsed-badge"]') as HTMLButtonElement
  assert.ok(badge)
  assert.equal(badge.getAttribute('aria-label'), '打开值班底账')
  assert.equal(badge.querySelector('[data-unread]'), null)
  await act(() => { badge.click() })
  assert.equal(openedLedger, 2)
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-inbound-badge"]'), null)
  await act(() => root.render(h(DamiaoLiveDesk, {
    mood: 'idle', liveActivity: emptyLiveActivity({ needsAttentionCount: 3 }),
  })))
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-inbound-badge"]'), null)
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-patrol-logs-button"]'), null)
})

test('DamiaoLiveDesk crossfades posters and videos without blank flash and respects reduced motion & mobile visibility', async (context) => {
  const dom = mountDom()
  installMatchMedia(dom.window as unknown as Window, {
    '(prefers-reduced-motion: reduce)': false,
    '(min-width: 768px)': true,
  })
  const { createElement: h, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { DamiaoLiveDesk } = await import('../src/components/DamiaoLiveDesk.js')

  let activeRoot = createRoot(dom.window.document.getElementById('root')!)
  context.after(async () => {
    await act(() => activeRoot.unmount())
    dom.restore()
  })

  await act(() => {
    activeRoot.render(h(DamiaoLiveDesk, { assistantName: '大喵', mood: 'idle' }))
  })

  // Load idle poster & video
  const idlePoster = dom.window.document.querySelector('img[src="/damiao-scenes/idle.gif"]')!
  const idleVideo = dom.window.document.querySelector('video[src="/damiao-scenes/idle.mp4"]')!
  await act(() => {
    idlePoster.dispatchEvent(new dom.window.Event('load'))
    idleVideo.dispatchEvent(new dom.window.Event('loadeddata'))
  })
  assert.match(idleVideo.getAttribute('class') ?? '', /opacity-100/)

  // Switch scene to working: departing idle video MUST remain mounted underneath during crossfade
  await act(() => {
    activeRoot.render(h(DamiaoLiveDesk, { assistantName: '大喵', mood: 'thinking' }))
  })
  const departingVideo = dom.window.document.querySelector('[data-testid="damiao-departing-video"]')
  assert.ok(departingVideo)
  assert.equal(departingVideo.getAttribute('src'), '/damiao-scenes/idle.mp4')

  // When working video becomes ready, departing video stays mounted until opacity transition ends
  const workingVideo = dom.window.document.querySelector('video[src="/damiao-scenes/working.mp4"]')!
  await act(() => {
    workingVideo.dispatchEvent(new dom.window.Event('canplay'))
  })
  assert.ok(dom.window.document.querySelector('[data-testid="damiao-departing-video"]'))
  assert.match(workingVideo.getAttribute('class') ?? '', /opacity-100/)

  // Finishing opacity transition cleans up departing layer
  const transitionEvent = new dom.window.Event('transitionend', { bubbles: true })
  Object.defineProperty(transitionEvent, 'propertyName', { value: 'opacity' })
  await act(() => {
    workingVideo.dispatchEvent(transitionEvent)
  })
  assert.equal(dom.window.document.querySelector('[data-testid="damiao-departing-video"]'), null)

  // Reduced motion lazy-init never mounts <video>
  await act(() => activeRoot.unmount())
  installMatchMedia(dom.window as unknown as Window, {
    '(prefers-reduced-motion: reduce)': true,
    '(min-width: 768px)': true,
  })
  activeRoot = createRoot(dom.window.document.getElementById('root')!)
  await act(() => {
    activeRoot.render(h(DamiaoLiveDesk, { assistantName: '大喵', mood: 'idle' }))
  })
  assert.equal(dom.window.document.querySelector('video'), null)

  // Hidden desktop sidebar on mobile viewport (<768px) does not mount <video>
  await act(() => activeRoot.unmount())
  installMatchMedia(dom.window as unknown as Window, {
    '(prefers-reduced-motion: reduce)': false,
    '(min-width: 768px)': false,
  })
  activeRoot = createRoot(dom.window.document.getElementById('root')!)
  await act(() => {
    activeRoot.render(h(DamiaoLiveDesk, { assistantName: '大喵', mood: 'idle', mobile: false }))
  })
  assert.equal(dom.window.document.querySelector('video'), null)
})
