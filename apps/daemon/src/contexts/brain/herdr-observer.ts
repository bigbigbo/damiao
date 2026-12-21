import { Effect } from 'effect'
import type { HerdrGateway } from '../../platform/herdr-gateway.js'
import type { HerdrEventStream, HerdrPaneEvent } from '../../platform/herdr-socket-client.js'
import type { Connection, SqliteStore } from '../../platform/sqlite-store.js'
import { workerColumns, type WorkerRow } from './herdr-ledger.js'
import { markHerdrExit, needsHerdrInput, recordHerdrCompletion, recordHerdrEvent } from './herdr-session.js'
import { matchesHerdrWorker, type LiveHerdrAgent } from './herdr-worker-io.js'

function trackedWorkers(db: Connection) {
  return db.prepare<[], WorkerRow>(`
    SELECT ${workerColumns} FROM herdr_workers WHERE status = 'live' AND state <> 'exited'
      AND session_id IN (SELECT id FROM herdr_sessions WHERE status = 'active')
  `).all()
}

export class HerdrObserver {
  private readonly activity = new Map<string, { status: string; since: number; seq: number | null; completion: number | null; milestone: number; checkedAt: number }>()
  private readonly closed = new Set<string>()
  private readonly abort = new AbortController()
  private subscription?: { stream: HerdrEventStream; key: string }
  private timer?: NodeJS.Timeout
  private polling?: Promise<void>
  private pollAgain = false

  constructor(private readonly store: SqliteStore['Service'], private readonly gateway: HerdrGateway['Service'],
    private readonly enabled: () => boolean, private readonly wakeCoordinator: () => void = () => {}, private readonly interval = 4000) {}

  start() {
    this.timer = setInterval(() => this.refresh(), this.interval)
    this.timer.unref()
    this.refresh()
  }

  async stop() {
    clearInterval(this.timer)
    this.abort.abort()
    this.subscription?.stream.close()
    this.subscription = undefined
    await this.polling
  }

  onPaneEvent(event: HerdrPaneEvent) {
    if (event.event === 'pane_closed' || event.event === 'pane_exited') this.closed.add(event.paneId)
    this.refresh()
  }

  refresh() {
    if (this.abort.signal.aborted) return
    if (this.polling) { this.pollAgain = true; return }
    this.polling = this.poll().catch(() => {}).finally(() => {
      this.polling = undefined
      if (this.pollAgain) { this.pollAgain = false; this.refresh() }
    })
  }

  private async poll() {
    const rows = this.enabled() ? await Effect.runPromise(this.store.read(trackedWorkers)) : []
    const panes = [...new Set(rows.flatMap(({ paneId }) => paneId ? [paneId] : []))].sort()
    const key = JSON.stringify(panes)
    if (key !== this.subscription?.key) {
      this.subscription?.stream.close()
      this.subscription = undefined
      if (panes.length && this.gateway.subscribeToPanes) {
        const invalidate = () => {
          if (this.subscription?.stream !== stream) return
          this.subscription = undefined
          stream.close()
        }
        const stream = this.gateway.subscribeToPanes(panes, { onEvent: (event) => this.onPaneEvent(event), onStale: invalidate })
        this.subscription = { stream, key }
        void stream.ready.catch(invalidate)
      }
    }
    if (!rows.length) {
      this.closed.clear()
      this.activity.clear()
      this.wakeCoordinator()
      return
    }
    const closed = new Set(this.closed)
    const live = await this.gateway.listAgents(this.abort.signal).catch(() => null)
    if (this.abort.signal.aborted) return
    if (live || closed.size) {
      await this.observe(rows, live, closed, Date.now())
      for (const paneId of closed) this.closed.delete(paneId)
    }
    this.wakeCoordinator()
  }

  async observe(rows: readonly WorkerRow[], agents: readonly LiveHerdrAgent[] | null, closed: ReadonlySet<string>, now: number) {
    const live = new Map(agents?.map((agent) => [agent.paneId, agent]))
    const snapshot = new Map(rows.map((worker) => [worker.id, worker]))
    for (const id of this.activity.keys()) if (!snapshot.has(id)) this.activity.delete(id)
    await Effect.runPromise(this.store.write(({ db }) => {
      for (const worker of trackedWorkers(db)) {
        const prior = snapshot.get(worker.id)
        if (!prior || prior.sessionId !== worker.sessionId || prior.paneId !== worker.paneId || prior.terminalId !== worker.terminalId
          || prior.updatedAt !== worker.updatedAt || prior.state !== worker.state || prior.seenStateSeq !== worker.seenStateSeq
          || prior.seenCompletionSeq !== worker.seenCompletionSeq || prior.autoStreak !== worker.autoStreak
          || prior.questionMessageId !== worker.questionMessageId) continue
        const agent = worker.paneId ? live.get(worker.paneId) : agents?.find(({ name }) => name === worker.agentName)
        const unboundPane = worker.control === 'observe' && !worker.terminalId && worker.agentName === worker.paneId
        if (worker.origin === 'adopted' && (!worker.paneId || unboundPane) && !closed.has(worker.paneId ?? '')) {
          if (!agents) continue
          const bound = agent && { ...worker, paneId: agent.paneId, agentName: unboundPane ? agent.name ?? agent.paneId : worker.agentName }
          if (bound && matchesHerdrWorker(bound, agent)) {
            db.prepare(`UPDATE herdr_workers SET pane_id = ?, workspace_id = ?, terminal_id = ?, agent_session_id = ?, agent_name = ?,
              cwd = COALESCE(?, cwd), kind = COALESCE(?, kind) WHERE id = ?`)
              .run(agent.paneId, agent.paneId.split(':')[0], agent.terminalId, agent.agentSessionId, bound.agentName, agent.cwd, agent.agentKind, worker.id)
          } else markHerdrExit(db, worker, now)
          continue
        }
        if (!worker.paneId) {
          if (agents && worker.lastError === 'dispatch_interrupted' && now - Date.parse(worker.updatedAt) >= 30_000) markHerdrExit(db, worker, now)
          continue
        }
        if (closed.has(worker.paneId!) || (agents && (!agent || (worker.terminalId && !matchesHerdrWorker(worker, agent))))) {
          if (!closed.has(worker.paneId!) && !agent && worker.state === 'starting' && now - Date.parse(prior.updatedAt) < 30_000) continue
          markHerdrExit(db, worker, now)
          this.activity.delete(worker.id)
          continue
        }
        if (!agent || !matchesHerdrWorker(worker, agent)) continue
        const previous = this.activity.get(worker.id)
        const unchanged = previous?.seq === agent.stateChangeSeq && previous.status === agent.status
          && previous.completion === agent.completionSeq
        const since = unchanged ? previous.since : now
        const activity = unchanged ? previous : { seq: agent.stateChangeSeq, status: agent.status,
          completion: agent.completionSeq, since, milestone: 0, checkedAt: since }
        this.activity.set(worker.id, activity)
        const advanced = agent.completionSeq !== null && worker.seenCompletionSeq !== null
          && agent.completionSeq > worker.seenCompletionSeq
        const stateAdvanced = agent.stateChangeSeq !== null && worker.seenStateSeq !== null && agent.stateChangeSeq > worker.seenStateSeq
        const settledAfterQuestion = Boolean(worker.questionMessageId) && worker.state === 'needs_input' && stateAdvanced
        const completed = ['idle', 'done'].includes(agent.status) && (advanced || settledAfterQuestion
          || worker.state === 'working' || (agent.status === 'done' && worker.state !== 'completed' && worker.state !== 'starting'
            && previous?.status !== 'done' && (worker.seenStateSeq !== agent.stateChangeSeq || worker.state === 'needs_input')))
        const stalled = agent.status !== 'working' && now - since >= 45_000
        const startupReady = worker.state === 'starting'
          && (worker.autoStreak > 0 || !worker.terminalId || worker.seenStateSeq !== agent.stateChangeSeq)
          && ['idle', 'done'].includes(agent.status) && agent.interactiveReady !== false && !agent.launchPending
        const reason = agent.status === 'blocked' ? 'blocked' : startupReady ? 'startup' : stalled ? 'stalled' : null
        const state = agent.status === 'working' ? 'working' : completed ? 'completed'
          : worker.state === 'starting' && worker.control === 'drive' ? 'starting'
          : agent.status === 'blocked' || (stalled && worker.state !== 'completed') ? 'needs_input' : worker.state
        const stableWorking = agent.status === 'working' && now - since >= 60_000
        const alreadySettled = state === 'completed' && ['idle', 'done'].includes(agent.status)
        const resumed = Boolean(worker.questionMessageId) && (completed || alreadySettled || stableWorking
          || (agent.status === 'working' || startupReady) && stateAdvanced)
        const reset = completed || stableWorking || resumed
        if (completed || (alreadySettled && resumed)) recordHerdrCompletion(db, worker, agent.completionSeq, agent.stateChangeSeq, now)
        const interval = Math.min(40, 10 * 2 ** activity.milestone) * 60_000
        if (state === 'working' && now - activity.checkedAt >= interval) {
          activity.checkedAt = now
          recordHerdrEvent(db, worker, 'milestone', `${agent.stateChangeSeq}:${agent.completionSeq}:${++activity.milestone}`,
            { workingForMs: now - since }, now)
        }
        db.prepare(`UPDATE herdr_workers SET state = ?, seen_state_seq = ?, seen_completion_seq = ?,
          terminal_id = COALESCE(terminal_id, ?), agent_session_id = COALESCE(agent_session_id, ?),
          auto_streak = ?, same_block_count = ?, block_hash = ?, question_message_id = ?, updated_at = ? WHERE id = ?`)
          .run(state, agent.stateChangeSeq, completed || !advanced ? agent.completionSeq ?? worker.seenCompletionSeq : worker.seenCompletionSeq, agent.terminalId, agent.agentSessionId,
            reset ? 0 : worker.autoStreak, reset ? 0 : worker.sameBlockCount, reset ? null : worker.blockHash, resumed ? null : worker.questionMessageId,
            state !== worker.state || resumed ? new Date(now).toISOString() : worker.updatedAt, worker.id)
        if (resumed && state !== 'completed') {
          recordHerdrEvent(db, worker, 'milestone', `resumed:${worker.questionMessageId}`, { reason: 'terminal_resume' }, now)
        }
        if ((!worker.questionMessageId || resumed) && !completed && state !== 'completed' && reason) {
          needsHerdrInput(db, { ...worker, seenStateSeq: agent.stateChangeSeq, autoStreak: reset ? 0 : worker.autoStreak }, reason, now)
        }
      }
    }))
  }
}
