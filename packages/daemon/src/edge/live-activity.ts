import type { LiveActivitySnapshot } from '@damiao/contracts'
import { Effect } from 'effect'
import type { AttentionServiceShape } from '../contexts/attention/infra.js'
import { Conversation } from '../contexts/conversation/domain.js'
import type { Schedules } from '../contexts/schedules/infra.js'
import { SqliteStore, type Connection } from '../platform/sqlite-store.js'

function summarizeSessionGoal(goal: string): string {
  const firstLine = goal
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? ''
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine
}

export function collectHerdrWatchActivity(db: Connection, now = Date.now()) {
  const sessions = db.prepare<[], { watchId: string; goal: string; updatedAt: string }>(`
    SELECT id AS watchId, goal, updated_at AS updatedAt FROM herdr_sessions
    WHERE status = 'active' ORDER BY updated_at DESC, id ASC
  `).all()
  const workers = db.prepare<[], { id: string; paneId: string | null; sessionId: string; name: string; questionId: string | null }>(`
    SELECT w.id, w.pane_id AS paneId, w.session_id AS sessionId, w.agent_name AS name, CASE WHEN w.status = 'live' THEN w.question_message_id END AS questionId
    FROM herdr_workers w JOIN herdr_sessions s ON s.id = w.session_id
    WHERE s.status = 'active' AND w.status <> 'released' AND w.state <> 'exited' ORDER BY w.created_at, w.id
  `).all()
  const paused = db.prepare<[string], string>(`SELECT id FROM herdr_sessions WHERE status = 'active'
    AND needs_attention = 1 AND julianday(updated_at) > julianday(?)`).pluck().all(new Date(now - 86_400_000).toISOString())
  const questions = new Set<string>()
  const parkedSessions = new Set<string>()
  for (const { sessionId, questionId } of workers) {
    if (!questionId) continue
    questions.add(questionId)
    parkedSessions.add(sessionId)
  }
  const activeWatches = sessions.map((session) => ({
    ...session,
    goal: summarizeSessionGoal(session.goal),
    targets: workers.filter(({ sessionId }) => sessionId === session.watchId).map(({ name }) => name),
  }))
  return {
    activeWatches,
    activeWatchTargetCount: new Set(workers.map(({ id, paneId }) => paneId ?? id)).size,
    needsAttentionCount: questions.size + paused.filter((id) => !parkedSessions.has(id)).length,
  }
}

export interface LiveActivityOptions {
  readonly schedules?: Schedules['Service']
  readonly attention?: Pick<AttentionServiceShape, 'logs' | 'isMuted'>
}

export function collectLiveActivitySnapshot(
  options: LiveActivityOptions = {},
): Effect.Effect<
  LiveActivitySnapshot,
  never,
  SqliteStore | Conversation
> {
  return Effect.gen(function* () {
    const store = yield* SqliteStore

    const watchActivity = yield* store.read((db) => collectHerdrWatchActivity(db)).pipe(
      Effect.catch(() => Effect.succeed({ activeWatches: [], needsAttentionCount: 0, activeWatchTargetCount: 0 })),
    )

    const latest = options.attention ? (yield* options.attention.logs(1)).items[0] : undefined
    const recentPatrol = latest ? {
      id: latest.id, decision: latest.kind === 'reminded' ? 'deliver' as const : 'checked' as const,
      summary: latest.title ? `${latest.title}：${latest.reason}` : latest.reason,
      createdAt: latest.createdAt,
    } : null

    const runningSchedules = options.schedules
      ? yield* options.schedules.listRunningRuns().pipe(
          Effect.catch(() => Effect.succeed([])),
        )
      : []

    const proactivePaused = options.attention ? yield* options.attention.isMuted() : false

    const pendingAttentionCount = yield* Conversation.use((service) => service.pendingDecisions()).pipe(
      Effect.map((decisions) => decisions.length),
      Effect.catch(() => Effect.succeed(0)),
    )

    return {
      ...watchActivity,
      recentPatrol,
      runningSchedules,
      proactivePaused,
      pendingAttentionCount,
      generatedAt: new Date().toISOString(),
    }
  })
}
