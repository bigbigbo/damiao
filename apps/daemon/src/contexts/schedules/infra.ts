import { randomUUID } from 'node:crypto'
import {
  ConflictError, NotFoundError, ValidationError, quoteExcerpt, type CreateSchedule, type DomainError, type Schedule, type ScheduleAction,
  type ScheduleCommandInput, type ScheduleDefinition, ScheduleList as ScheduleListSchema, type ScheduleRule, type ScheduleRun, type UpdateSchedule,
} from '@damiao/contracts'
import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Scope } from 'effect'
import { SqliteStore, type Connection, type WriteTransaction } from '../../platform/sqlite-store.js'
import { appendActionReceipt, findActionReceipt, type TurnActionContext } from '../conversation/action-receipts.js'
import { postOriginReply } from '../conversation/infra.js'
import { dueScheduleSlot, exactScheduleInstant, nextScheduleFire, scheduleLocalTime } from './clock.js'

const columns = `id, kind, title, message_text AS messageText, query_prompt AS queryPrompt, report_mode AS reportMode,
  origin_message_id AS originMessageId, thread_id AS threadId, focus_id AS focusId, timezone,
  rule_json AS ruleJson, next_fire_at AS nextFireAt, status, version, consecutive_failures AS consecutiveFailures,
  last_fired_at AS lastFiredAt, last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt,
  last_state_json AS lastStateJson`
const runColumns = `id, schedule_id AS scheduleId, scheduled_at AS scheduledAt, actual_started_at AS actualStartedAt,
  finished_at AS finishedAt, status, missed_count AS missedCount, delivered_message_id AS deliveredMessageId,
  delivered_thread_id AS deliveredThreadId, tokens_used AS tokensUsed, summary, error`

type Row = Omit<Schedule, 'runs' | 'rule'> & { ruleJson: string; lastStateJson: string | null }
type ScheduleList = typeof ScheduleListSchema.Type
type Store = SqliteStore['Service']
type Reply = ReturnType<typeof postOriginReply>
type Claim = { row: Row; run: ScheduleRun }
// Persist the trigger type in the run ID so restart recovery can settle it without a migration.
const manualRunPrefix = 'manual:'
export type ScheduleQueryResult =
  | { ok: true; summary: string | null; tokens: number }
  | { ok: false; error: string; tokens: number }
export type ScheduleBridge = {
  query(schedule: Schedule, previousReport: string | null, signal: AbortSignal, options?: { manual: boolean }): Promise<ScheduleQueryResult>
  writeSession(message: Reply, signal: AbortSignal): Promise<void>
}
export type ScheduleServiceOptions = {
  now?: () => number
  intervalMs?: number
  timeoutMs?: number
  deliveryGraceMs?: number
  retryDelaysMs?: readonly number[]
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

const scheduleQueryTimeoutMs = 600_000
const maxFailures = 3

export function isTransientNetworkError(message: string): boolean {
  if (/\b(?:400|401|403|404|429|quota|rate limit|validation|schema)\b|没有配置可用的推理服务|服务已停止，任务中断|任务超时/i.test(message)) return false
  return /no such host|\b(?:enotfound|eai_again|econnrefused|econnreset|ehostunreach|enetunreach|etimedout|502|503|504)\b|socket hang up|fetch failed|network error|tls handshake timeout|connection reset|bad gateway|service unavailable|gateway timeout/i.test(message)
}

function getRow(db: Connection, id: string) {
  const row = db.prepare<[string], Row>(`SELECT ${columns} FROM schedules WHERE id = ?`).get(id)
  if (!row) throw new NotFoundError({ message: '找不到这条时间约定' })
  return row
}

function toSchedule(row: Row, runs: ScheduleRun[]): Schedule {
  const { ruleJson, lastStateJson, ...publicRow } = row
  return { ...publicRow, rule: JSON.parse(ruleJson) as ScheduleRule, runs }
}

function view(db: Connection, row: Row): Schedule {
  const runs = db.prepare<[string], ScheduleRun>(`SELECT ${runColumns} FROM schedule_runs
    WHERE schedule_id = ? ORDER BY status = 'running' DESC, substr(scheduled_at, 1, 23) DESC, rowid DESC LIMIT 5`).all(row.id)
  return toSchedule(row, runs)
}

function emit(tx: WriteTransaction, row: Row) {
  tx.appendEvent({ type: 'schedule.updated', entityId: row.id, version: row.version, summary: { status: row.status } })
  return row
}

function normalize(input: ScheduleDefinition) {
  const timezone = input.timezone.trim()
  const title = input.title.trim()
  const messageText = input.messageText?.trim() ?? null
  const queryPrompt = input.queryPrompt?.trim() ?? null
  const reportMode = input.reportMode ?? 'always'
  if (!title) throw new ValidationError({ message: '请提供时间约定的标题' })
  if ((input.kind === 'reminder' && (!messageText || queryPrompt !== null || reportMode !== 'always'))
    || (input.kind === 'readonly_query' && (!queryPrompt || messageText !== null))
    || (input.rule.kind === 'once' && reportMode !== 'always')) {
    throw new ValidationError({ message: '请提供对应的提醒正文或定时任务指令；仅周期任务支持有变化才告知' })
  }
  const rule = input.rule.kind === 'once' ? { kind: 'once' as const, at: exactScheduleInstant(input.rule.at) } : input.rule
  return { timezone, title, messageText, queryPrompt, reportMode, rule, focusId: input.focusId?.trim() ?? null }
}

function nextOrThrow(rule: ScheduleRule, timezone: string, now: number, last: string | null = null) {
  const next = nextScheduleFire(rule, timezone, last ? Math.max(now, Date.parse(last)) : now)
  if (!next) throw new ValidationError({ message: '请提供在未来且尚未执行的时间' })
  return next
}

function checkVersion(row: Row, expected: number) {
  if (row.version !== expected) throw new ConflictError({ message: '时间约定已变更，请刷新后再试' })
}

function deliver(tx: WriteTransaction, row: Row, run: ScheduleRun, stamp: string, text: string) {
  const label = row.kind === 'reminder' ? '提醒' : `定时任务「${row.title}」`
  const clock = run.missedCount ? scheduleLocalTime(run.scheduledAt, row.timezone, stamp) : ''
  const timing = run.missedCount === 0 ? '' : JSON.parse(row.ruleJson).kind === 'once'
    ? `（原定 ${clock}，已错过）`
    : `（已错过 ${run.missedCount} 次，仅补最近一次，原定 ${clock}）`
  const origin = tx.db.prepare<[string], { content: string }>('SELECT content FROM messages WHERE id = ?').get(row.originMessageId)!
  const excerpt = quoteExcerpt(origin.content)
  return postOriginReply(tx, { id: row.originMessageId, threadId: row.threadId }, `${label}${timing}：${text}`, [
    { kind: 'schedule', scheduleId: row.id, scheduledAt: run.scheduledAt },
    ...(excerpt ? [{ kind: 'quote', role: 'user', messageId: row.originMessageId, excerpt }] : []),
  ])
}

export function makeSchedules(store: Store, {
  now: readTime, intervalMs = 1_000, timeoutMs = scheduleQueryTimeoutMs, deliveryGraceMs = 30_000,
  retryDelaysMs = [30_000, 120_000], sleep: sleepOverride,
}: ScheduleServiceOptions = {}, context = Context.empty()) {
  const run = Effect.runPromiseWith(context)
  const time = readTime ? Effect.sync(readTime) : Clock.currentTimeMillis
  const now = () => Effect.runSyncWith(context)(time)
  const sleep = sleepOverride ?? ((ms: number, signal: AbortSignal) => run(Effect.sleep(ms), { signal }))
  let bridge: ScheduleBridge | undefined
  let pollScope: Scope.Closeable | undefined
  let controller = new AbortController()
  let scan: Deferred.Deferred<void, DomainError> | undefined
  let query: Promise<void> | undefined
  let sync: Promise<void> | undefined

  const list = () => store.read((db): ScheduleList => ({
    items: db.prepare<[], Row>(`SELECT ${columns} FROM schedules ORDER BY created_at DESC, id`).all().map((row) => view(db, row)),
    legacy: db.prepare<[], ScheduleList['legacy'][number]>(`SELECT focus_key AS focusKey, title, remind_at AS remindAt, status, reason
      FROM legacy_focus_reminders WHERE status <> 'migrated' ORDER BY id`).all(),
  }))

  const get = (id: string) => store.read((db) => view(db, getRow(db, id)))

  const create = (input: typeof CreateSchedule.Type, context?: TurnActionContext) => store.command('schedule.create', input, (tx) => {
    if (input.expectedVersion !== 0) throw new ConflictError({ message: '新时间约定的版本必须为 0' })
    if (context && context.originMessageId !== input.originMessageId) throw new ValidationError({ message: '时间约定与工具回执的来源不一致。' })
    const saved = context && findActionReceipt(tx.db, context, 'schedule_created')
    if (saved) return { ...view(tx.db, getRow(tx.db, saved.entityId)), receipt: saved }
    const origin = tx.db.prepare<[string], Pick<Schedule, 'threadId'>>(`SELECT thread_id AS threadId FROM messages WHERE id = ? AND role = 'user'`).get(input.originMessageId)
    if (!origin) throw new ValidationError({ message: '时间约定必须关联真实的用户发起消息' })
    const definition = normalize(input)
    const id = randomUUID()
    const current = now()
    const stamp = new Date(current).toISOString()
    const next = nextOrThrow(definition.rule, definition.timezone, current)
    tx.db.prepare(`INSERT INTO schedules (id, kind, title, message_text, query_prompt, report_mode, origin_message_id, thread_id,
      focus_id, timezone, rule_kind, rule_json, next_fire_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
      .run(id, input.kind, definition.title, definition.messageText, definition.queryPrompt, definition.reportMode, input.originMessageId,
        origin.threadId, definition.focusId, definition.timezone, definition.rule.kind, JSON.stringify(definition.rule), next, stamp, stamp)
    const result = view(tx.db, emit(tx, getRow(tx.db, id)))
    return context ? { ...result, receipt: appendActionReceipt(tx, context, {
      actionKind: 'schedule_created', entityId: result.id, title: result.title, nextFireAt: result.nextFireAt,
    }) } : result
  })

  const update = (id: string, input: typeof UpdateSchedule.Type) => store.command(`schedule.update:${id}`, input, (tx) => {
    const row = getRow(tx.db, id)
    checkVersion(row, input.expectedVersion)
    if (row.status === 'cancelled' || row.status === 'completed') throw new ConflictError({ message: '已结束的时间约定不能修改' })
    if (input.timezone !== undefined && input.timezone.trim() !== row.timezone) {
      throw new ValidationError({ message: '创建时区固定，若要更换请新建时间约定' })
    }
    const definition = normalize({
      kind: row.kind, title: input.title ?? row.title, timezone: row.timezone,
      rule: input.rule ?? JSON.parse(row.ruleJson), reportMode: input.reportMode ?? row.reportMode,
      messageText: input.messageText ?? row.messageText ?? undefined, queryPrompt: input.queryPrompt ?? row.queryPrompt ?? undefined,
      focusId: (input.focusId === undefined ? row.focusId : input.focusId) ?? undefined,
    })
    const current = now()
    const changedQuery = row.queryPrompt !== definition.queryPrompt || row.reportMode !== definition.reportMode
    const changedRule = row.ruleJson !== JSON.stringify(definition.rule)
    const changedNext = changedRule ? nextOrThrow(definition.rule, definition.timezone, current, row.lastFiredAt) : row.nextFireAt
    const next = row.status === 'active' ? changedNext : null
    const stillRunning = markInterrupted(tx, row, '约定已修改，本次查询结果不再投递', current)
    const status = row.status === 'active' && !next && stillRunning ? 'needs_attention' : row.status
    tx.db.prepare(`UPDATE schedules SET title = ?, message_text = ?, query_prompt = ?, report_mode = ?, focus_id = ?, rule_kind = ?,
      rule_json = ?, next_fire_at = ?, status = ?, last_state_json = ?, last_error = ?, updated_at = ?,
      version = version + 1 WHERE id = ?`)
      .run(definition.title, definition.messageText, definition.queryPrompt, definition.reportMode, definition.focusId, definition.rule.kind,
        JSON.stringify(definition.rule), next, status, changedQuery ? null : row.lastStateJson,
        stillRunning ? '约定已修改，本次查询已停止' : row.lastError, new Date(current).toISOString(), id)
    return view(tx.db, emit(tx, getRow(tx.db, id)))
  })

  function markInterrupted(tx: WriteTransaction, row: Row, reason: string, current: number) {
    return tx.db.prepare(`UPDATE schedule_runs SET status = 'missed_skipped', finished_at = ?, error = ?
      WHERE schedule_id = ? AND status = 'running'`).run(new Date(current).toISOString(), reason, row.id).changes > 0
  }

  function checkNotRunning(db: Connection, id: string) {
    if (db.prepare(`SELECT 1 FROM schedule_runs WHERE schedule_id = ? AND status = 'running'`).get(id)) {
      throw new ConflictError({ message: '该定时任务正在运行中，请稍候' })
    }
  }

  const change = (id: string, action: ScheduleAction, input: ScheduleCommandInput) =>
    store.command(`schedule.${action}:${id}`, input, (tx) => {
      const row = getRow(tx.db, id)
      checkVersion(row, input.expectedVersion)
      const allowed = action === 'resume' ? ['paused', 'needs_attention'] : action === 'pause' ? ['active'] : ['active', 'paused', 'needs_attention']
      if (!allowed.includes(row.status)) throw new ConflictError({ message: '当前状态不支持该操作' })
      if (action !== 'cancel') checkNotRunning(tx.db, id)
      const current = now()
      const next = action === 'resume' ? nextOrThrow(JSON.parse(row.ruleJson), row.timezone, current, row.lastFiredAt) : null
      if (action === 'cancel') markInterrupted(tx, row, '用户已取消', current)
      tx.db.prepare(`UPDATE schedules SET status = ?, next_fire_at = ?, last_error = NULL,
        consecutive_failures = ?, version = version + 1, updated_at = ? WHERE id = ?`)
        .run(action === 'resume' ? 'active' : action === 'pause' ? 'paused' : 'cancelled', next,
          action === 'resume' ? 0 : row.consecutiveFailures, new Date(current).toISOString(), id)
      return view(tx.db, emit(tx, getRow(tx.db, id)))
    })

  const runNow = (id: string, input: ScheduleCommandInput) => Effect.suspend(() => {
    let claim: Claim | undefined
    const activeBridge = bridge
    const signal = controller.signal
    return store.command(`schedule.run-now:${id}`, input, (tx) => {
      if (signal.aborted) throw new ValidationError({ message: '定时任务服务已停止，暂无法立即运行' })
      const row = getRow(tx.db, id)
      if (row.status === 'cancelled') throw new ValidationError({ message: '已取消的定时任务无法立即运行' })
      if (row.status === 'completed') throw new ValidationError({ message: '已完成的定时任务无法立即运行' })
      checkNotRunning(tx.db, id)
      checkVersion(row, input.expectedVersion)
      if (row.kind === 'readonly_query') {
        if (query) throw new ConflictError({ message: '当前已有其他后台定时任务正在运行，请稍后再试' })
        if (!activeBridge) throw new ValidationError({ message: '推理服务尚未就绪，暂无法立即运行' })
      }
      const stamp = new Date(now()).toISOString()
      const runId = `${manualRunPrefix}${randomUUID()}`
      const occupied = tx.db.prepare('SELECT 1 FROM schedule_runs WHERE schedule_id = ? AND scheduled_at = ?')
      let scheduledAt = stamp
      // Extra fractional zeros keep the same instant without colliding with a prior run.
      while (occupied.get(id, scheduledAt)) scheduledAt = scheduledAt.replace(/Z$/, '0Z')
      const run = insertRun(tx.db, runId, id, scheduledAt, stamp, 0)!
      if (row.kind === 'reminder') {
        const message = deliver(tx, row, run, stamp, row.messageText!)
        finishRun(tx.db, run.id, 'delivered', stamp, 0, row.messageText, null, message)
        tx.db.prepare('UPDATE schedules SET consecutive_failures = 0, last_error = NULL WHERE id = ?').run(id)
      }
      tx.db.prepare(`UPDATE schedules SET updated_at = ?, version = version + 1 WHERE id = ?`).run(stamp, id)
      const updated = emit(tx, getRow(tx.db, id))
      if (row.kind === 'readonly_query') claim = { row: updated, run }
      return view(tx.db, updated)
    }).pipe(Effect.map((schedule) => {
      if (claim) launchQuery(claim, activeBridge, signal)
      return schedule
    }), Effect.uninterruptible)
  })

  function insertRun(db: Connection, id: string, scheduleId: string, scheduledAt: string, stamp: string, missedCount: number) {
    const inserted = db.prepare(`INSERT INTO schedule_runs (id, schedule_id, scheduled_at, actual_started_at, status, missed_count)
      VALUES (?, ?, ?, ?, 'running', ?) ON CONFLICT(schedule_id, scheduled_at) DO NOTHING`)
      .run(id, scheduleId, scheduledAt, stamp, missedCount)
    return inserted.changes ? db.prepare<[string], ScheduleRun>(`SELECT ${runColumns} FROM schedule_runs WHERE id = ?`).get(id) : undefined
  }

  function claimDue(tx: WriteTransaction, current: number, canQuery: boolean): Claim | undefined {
    const stamp = new Date(current).toISOString()
    const due = tx.db.prepare<[string, number], Row>(`SELECT ${columns} FROM schedules WHERE status = 'active'
      AND next_fire_at <= ? AND (kind = 'reminder' OR ? = 1) AND NOT EXISTS (
        SELECT 1 FROM schedule_runs WHERE schedule_id = schedules.id AND status = 'running')
      ORDER BY kind = 'readonly_query', next_fire_at, id`).all(stamp, Number(canQuery))
    let claimed: Claim | undefined
    for (const row of due) {
      if (row.kind === 'readonly_query' && claimed) break
      const slot = dueScheduleSlot(JSON.parse(row.ruleJson), row.timezone, row.nextFireAt!, current, deliveryGraceMs)
      if (!slot) continue
      const id = randomUUID()
      let run = insertRun(tx.db, id, row.id, slot.scheduledAt, stamp, slot.missedCount)
      if (!run) {
        const occupying = tx.db.prepare<[string, string], { id: string }>(
          'SELECT id FROM schedule_runs WHERE schedule_id = ? AND scheduled_at = ?').get(row.id, slot.scheduledAt)
        // A manual run at the exact due instant must not consume the automatic slot.
        if (occupying?.id.startsWith(manualRunPrefix)) {
          run = insertRun(tx.db, id, row.id, slot.scheduledAt.replace(/Z$/, '+00:00'), stamp, slot.missedCount)
        }
      }
      tx.db.prepare(`UPDATE schedules SET next_fire_at = ?, last_fired_at = ?, updated_at = ?, version = version + 1, status = ? WHERE id = ?`)
        .run(slot.nextFireAt, slot.scheduledAt, stamp, row.kind === 'reminder' && !slot.nextFireAt ? 'completed' : 'active', row.id)
      const updated = emit(tx, getRow(tx.db, row.id))
      if (!run) continue
      if (row.kind === 'reminder') {
        const message = deliver(tx, row, run, stamp, row.messageText!)
        finishRun(tx.db, id, 'delivered', stamp, 0, row.messageText, null, message)
      } else {
        claimed = { row: updated, run }
      }
    }
    return claimed
  }

  function finishRun(db: Connection, id: string, status: ScheduleRun['status'], stamp: string, tokens: number,
    summary: string | null, error: string | null, message?: Reply) {
    db.prepare(`UPDATE schedule_runs SET status = ?, finished_at = ?, tokens_used = ?, summary = ?, error = ?, delivered_message_id = ?,
      delivered_thread_id = ? WHERE id = ?`).run(status, stamp, tokens, summary, error, message?.id ?? null, message?.threadId ?? null, id)
  }

  function settle(tx: WriteTransaction, claim: Claim, result: ScheduleQueryResult, current: number) {
    const stamp = new Date(current).toISOString()
    const { run } = claim
    const manual = run.id.startsWith(manualRunPrefix)
    const row = getRow(tx.db, claim.row.id)
    const running = tx.db.prepare(`SELECT 1 FROM schedule_runs WHERE id = ? AND status = 'running'`).get(run.id)
    const used = Number.isSafeInteger(result.tokens) && result.tokens >= 0 ? result.tokens : 0
    if (!running || (!manual && row.status !== 'active') || row.version !== claim.row.version) {
      if (!running) tx.db.prepare(`UPDATE schedule_runs SET tokens_used = ? WHERE id = ? AND status = 'missed_skipped'`).run(used, run.id)
      return
    }
    if (manual) {
      const summary = result.ok ? result.summary ?? '无值得告知的变化' : null
      const error = result.ok ? null : result.error.slice(0, 1000)
      const message = summary === null ? undefined : deliver(tx, row, run, stamp, summary)
      finishRun(tx.db, run.id, result.ok ? 'delivered' : 'failed', stamp, used, summary, error, message)
      tx.db.prepare(`UPDATE schedules SET consecutive_failures = ?, last_error = ?, updated_at = ?, version = version + 1
        WHERE id = ?`).run(result.ok ? 0 : row.consecutiveFailures, error, stamp, row.id)
      emit(tx, getRow(tx.db, row.id))
      return
    }
    let status: Schedule['status'] = row.nextFireAt ? 'active' : 'completed'
    let failures = 0
    let error: string | null = null
    if (!result.ok) {
      failures = row.consecutiveFailures + 1
      error = result.error.slice(0, 1000)
      const stop = !row.nextFireAt || failures >= maxFailures
      status = stop ? 'needs_attention' : 'active'
      const message = stop ? deliver(tx, row, run, stamp, failures >= maxFailures
        ? `连续 ${failures} 次执行失败，已暂停。最近一次失败：${error}` : `执行失败，请检查任务。${error}`) : undefined
      finishRun(tx.db, run.id, 'failed', stamp, used, null, error, message)
    } else {
      const message = result.summary === null ? undefined : deliver(tx, row, run, stamp, result.summary)
      finishRun(tx.db, run.id, message ? 'delivered' : 'no_change', stamp, used, result.summary ?? '无值得告知的变化', null, message)
      if (message && row.reportMode === 'on_change') {
        tx.db.prepare('UPDATE schedules SET last_state_json = ? WHERE id = ?').run(JSON.stringify(result.summary), row.id)
      }
    }
    tx.db.prepare(`UPDATE schedules SET status = ?, next_fire_at = ?, consecutive_failures = ?, last_error = ?, updated_at = ?, version = version + 1
      WHERE id = ?`).run(status, status === 'active' ? row.nextFireAt : null, failures, error, stamp, row.id)
    emit(tx, getRow(tx.db, row.id))
  }

  async function runQuery(claim: Claim, activeBridge: ScheduleBridge | undefined, signal: AbortSignal) {
    const manual = claim.run.id.startsWith(manualRunPrefix)
    const schedule = toSchedule(claim.row, [claim.run])
    let result: ScheduleQueryResult
    let totalTokens = 0
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) {
        result = { ok: false, error: '服务已停止，任务中断', tokens: totalTokens }
        break
      }
      const timeout = new AbortController()
      const taskSignal = AbortSignal.any([signal, timeout.signal])
      result = await run(Effect.scoped(Effect.sleep(timeoutMs).pipe(
        Effect.andThen(Effect.sync(() => timeout.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')))),
        Effect.forkScoped({ startImmediately: true }),
        Effect.andThen(Effect.promise(async (): Promise<ScheduleQueryResult> => {
          try {
            if (!activeBridge) throw new Error('没有配置可用的推理服务')
            const saved = manual ? null : claim.row.lastStateJson
            const previous = saved === null ? null : JSON.parse(saved) as unknown
            return await activeBridge.query(manual ? { ...schedule, reportMode: 'always' } : schedule,
              typeof previous === 'string' ? previous : saved, taskSignal, { manual })
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error), tokens: 0 }
          }
        })),
      )))
      totalTokens += result.tokens
      result = { ...result, tokens: totalTokens }
      if (taskSignal.aborted) result = { ok: false, error: signal.aborted ? '服务已停止，任务中断' : '任务超时', tokens: totalTokens }
      if (result.ok || taskSignal.aborted || !isTransientNetworkError(result.error) || attempt >= retryDelaysMs.length) break
      try {
        await sleep(retryDelaysMs[attempt]!, signal)
      } catch (error) {
        result = { ok: false, error: signal.aborted ? '服务已停止，任务中断'
          : error instanceof Error ? error.message : String(error), tokens: totalTokens }
        break
      }
    }
    await run(store.write((tx) => {
      settle(tx, claim, result, now())
      // The next scan must see the slot as free as soon as the settled run is visible.
      query = undefined
    }))
  }

  function launchQuery(claim: Claim, activeBridge: ScheduleBridge | undefined, signal: AbortSignal) {
    const task = Promise.resolve().then(() => runQuery(claim, activeBridge, signal))
      .catch(console.error).finally(() => { if (query === task) query = undefined })
    query = task
  }

  async function syncReplies(activeBridge: ScheduleBridge, signal: AbortSignal) {
    const replies = await run(store.read((db) => db.prepare<[], Omit<Reply, 'refs'>>(`
      SELECT messages.id, messages.seq, messages.thread_id AS threadId, messages.role, messages.content, messages.version,
        messages.created_at AS createdAt FROM schedule_runs JOIN messages ON messages.id = delivered_message_id
      WHERE delivered_message_id IS NOT NULL AND pi_synced_at IS NULL ORDER BY messages.seq LIMIT 25`).all()))
    for (const reply of replies) {
      if (signal.aborted) return
      await activeBridge.writeSession({ ...reply, refs: [] }, signal)
      await run(store.write(({ db }) => db.prepare('UPDATE schedule_runs SET pi_synced_at = ? WHERE delivered_message_id = ?')
        .run(new Date(now()).toISOString(), reply.id)))
    }
  }

  const recover = Effect.fnUntraced(function* (current: number, startup = false) {
    const expiresBefore = new Date(current - timeoutMs * 2).toISOString()
    const hasStale = yield* store.read((db) => db.prepare(`SELECT 1 FROM schedule_runs
      WHERE status = 'running' AND (actual_started_at <= ? OR ? = 1) LIMIT 1`).get(expiresBefore, Number(startup)))
    if (!hasStale) return
    yield* store.write((tx) => {
      if (query) return
      const stale = tx.db.prepare<[string, number], ScheduleRun>(`SELECT ${runColumns} FROM schedule_runs
        WHERE status = 'running' AND (actual_started_at <= ? OR ? = 1)`).all(expiresBefore, Number(startup))
      for (const run of stale) {
        const row = getRow(tx.db, run.scheduleId)
        settle(tx, { row, run }, {
          ok: false, error: '上次任务执行中断，未重复运行该时刻', tokens: run.tokensUsed,
        }, current)
      }
    })
  })

  const scanOnce = (signal: AbortSignal) => Effect.suspend(() => {
    if (signal.aborted) return Effect.void
    if (scan) return Deferred.await(scan)
    const done = scan = Deferred.makeUnsafe<void, DomainError>()
    return Effect.gen(function* () {
      const current = yield* time
      if (!query) yield* recover(current)
      const hasDue = yield* store.read((db) => db.prepare(`SELECT 1 FROM schedules WHERE status = 'active'
        AND next_fire_at <= ? AND (kind = 'reminder' OR ? = 1) LIMIT 1`).get(new Date(current).toISOString(), Number(!query)))
      if (hasDue) {
        const claim = yield* store.write((tx) => signal.aborted ? undefined : claimDue(tx, current, !query))
        if (claim) launchQuery(claim, bridge, signal)
      }
      if (!sync && bridge && !signal.aborted) {
        sync = syncReplies(bridge, signal).catch((error) => { if (!signal.aborted) console.error(error) }).finally(() => { sync = undefined })
      }
    }).pipe(Effect.onExit((exit) => Effect.sync(() => {
      scan = undefined
      Deferred.doneUnsafe(done, exit)
    })))
  }).pipe(Effect.uninterruptible)

  const tick = (signal?: AbortSignal) =>
    run(scanOnce(signal ? AbortSignal.any([controller.signal, signal]) : controller.signal))

  const listRunningRuns = () => store.read((db) =>
    db.prepare<[], { readonly id: string; readonly title: string; readonly startedAt: string }>(`
      SELECT r.schedule_id AS id, s.title AS title, r.actual_started_at AS startedAt
      FROM schedule_runs r
      JOIN schedules s ON s.id = r.schedule_id
      WHERE r.status = 'running'
      ORDER BY r.actual_started_at DESC, r.id ASC
    `).all(),
  )

  async function stop() {
    controller.abort()
    if (pollScope) {
      const scope = pollScope
      pollScope = undefined
      await run(Scope.close(scope, Exit.void))
    }
    if (scan) await run(Deferred.await(scan).pipe(Effect.ignoreCause))
    await Promise.all([query, sync])
  }

  return {
    list, get, create, update, change, runNow, tick, listRunningRuns,
    currentTime: () => new Date(now()).toISOString(),
    bind(next: ScheduleBridge) { bridge = next },
    async start() {
      if (pollScope) return
      const scope = pollScope = Scope.makeUnsafe()
      const signal = (controller = new AbortController()).signal
      const poll = scanOnce(signal).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(Cause.squash(cause)))))
      try {
        await run(time.pipe(
          Effect.flatMap((current) => recover(current, true)),
          Effect.andThen(poll),
          Effect.andThen(Effect.sleep(Math.max(1, intervalMs)).pipe(
            Effect.andThen(poll), Effect.forever, Effect.forkIn(scope, { startImmediately: true }),
          )),
        ))
      } catch (error) {
        await stop()
        throw error
      }
    },
    stop,
  }
}

export class Schedules extends Context.Service<Schedules, ReturnType<typeof makeSchedules>>()('@damiao/daemon/Schedules') {
  static layer(options?: Parameters<typeof makeSchedules>[1]) {
    return Layer.effect(this, Effect.gen(function* () {
      const store = yield* SqliteStore
      return makeSchedules(store, options, yield* Effect.context())
    }))
  }
}
