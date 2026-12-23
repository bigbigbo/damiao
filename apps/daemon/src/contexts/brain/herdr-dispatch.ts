import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ValidationError, type HerdrCleanupResult, type JsonValue, type MessageId, type ThreadId } from '@damiao/contracts'
import { Context, Effect, Layer, Schema } from 'effect'
import { CommandRunner } from '../../platform/command-runner.js'
import { DaemonConfig } from '../../platform/config.js'
import { HERDR_AGENT_START_TIMEOUT_MS, HERDR_NAME_PATTERN, HERDR_PANE_PATTERN, HERDR_WORKSPACE_PATTERN, HerdrCommandFailure, HerdrGateway } from '../../platform/herdr-gateway.js'
import { sanitizeHerdrExcerpt } from '../../platform/herdr-redaction.js'
import { SqliteStore, type Connection, type WriteTransaction } from '../../platform/sqlite-store.js'
import { CapabilitySettings } from './capabilities.js'
import type { BrainTool } from './domain.js'
import {
  activeHerdrSession, closeHerdrSession, herdrSpawnLimit, needsHerdrInput, recordHerdrCompletion,
  recordHerdrEvent, saveHerdrSession, sessionWorkers, type HerdrSession,
} from './herdr-session.js'
import { authorizedHerdrDirectory } from './herdr-files.js'
import { herdrPromptState, matchesHerdrWorker, promptHerdrWorker, readHerdrWorker } from './herdr-worker-io.js'
import { isBlockedDispatch, ownedWorkspace, reconcileHerdrLedger, releaseWorker, retiredWorkspaceLabels, workerArgs, workerColumns, workerLabel, workersInLedger, workspaceOf, type WorkerRow } from './herdr-ledger.js'

const nonempty = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0 && !value.includes('\0')))
const path = nonempty.check(Schema.makeFilter(isAbsolute))
const cliValue = nonempty.check(Schema.makeFilter((value) => !value.startsWith('-')))
const placementSchema = Schema.Union([
  Schema.Struct({ worktree: Schema.Struct({ repo: path, branch: cliValue, base: Schema.optionalKey(cliValue),
    trustRepository: Schema.optionalKey(Schema.Boolean) }) }),
  Schema.Struct({ workspace: Schema.Struct({ cwd: path }) }),
  Schema.Struct({ tab: Schema.Struct({ workspaceId: nonempty.check(Schema.isPattern(HERDR_WORKSPACE_PATTERN)), cwd: path }) }),
  Schema.Struct({ pane: Schema.Struct({ paneId: nonempty.check(Schema.isPattern(HERDR_PANE_PATTERN)) }) }),
])
const argsSchema = Schema.Array(Schema.String.check(Schema.makeFilter((arg) => !arg.includes('\0'))))
const workerFields = { name: nonempty, kind: cliValue, args: Schema.optionalKey(argsSchema), placement: placementSchema, prompt: nonempty }
export const spawnWorkerSchema = Schema.Struct({ ...workerFields, replaces: Schema.optionalKey(nonempty) })
const dispatchSchema = Schema.Struct({
  workers: Schema.Array(Schema.Struct({
    ...workerFields, mode: Schema.optionalKey(Schema.Literals(['spawn', 'prompt', 'adopt'])),
    kind: Schema.optionalKey(cliValue), placement: Schema.optionalKey(placementSchema), prompt: Schema.optionalKey(nonempty),
    control: Schema.optionalKey(Schema.Literals(['observe', 'drive'])),
  })).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  goal: nonempty,
  contextFiles: Schema.optionalKey(Schema.Array(path).check(Schema.isMaxLength(3))),
  sessionId: Schema.optionalKey(nonempty),
})
const cleanupSchema = Schema.Struct({
  workspaceId: Schema.optionalKey(nonempty), worktreePath: Schema.optionalKey(path),
  workerId: Schema.optionalKey(nonempty), confirmToken: Schema.optionalKey(nonempty.check(Schema.isMaxLength(128))),
  dryRun: Schema.optionalKey(Schema.Boolean),
  sessionId: Schema.optionalKey(nonempty), mode: Schema.optionalKey(Schema.Literals(['stop', 'release'])),
})
const statusSchema = Schema.Struct({ sessionId: Schema.optionalKey(nonempty) })
const strict = { onExcessProperty: 'error' } as const
const decodeDispatch = Schema.decodeUnknownSync(dispatchSchema, strict)
const decodeCleanup = Schema.decodeUnknownSync(cleanupSchema, strict)
type Dispatch = typeof dispatchSchema.Type
type Cleanup = typeof cleanupSchema.Type
type Worker = Dispatch['workers'][number]
type Scope = {
  originMessageId: MessageId
  threadId: ThreadId | null
  onChange(): void
  onDispatched?: (event: { sessionId: string; goal: string }) => Promise<void> | void
}
const CLEANUP_CONFIRMATION_MS = 5 * 60_000

type CleanupConfirmation = {
  token: string
  threadId: ThreadId | null
  originMessageId: MessageId
  seq: number
  snapshot: string
  expiresAt: number
}

type Agent = Awaited<ReturnType<HerdrGateway['Service']['listAgents']>>[number]
type LaunchResult = {
  name: string; workerId: string; paneId: string | null; kind: string; args: string[]; status: string
  agent?: Agent
  state?: WorkerRow['state']
  completionBaseline?: number | null
  promptRefused?: boolean
  replacementRetained?: boolean
}
type Plan = { spec: Worker; id: string; existing?: WorkerRow; target?: Agent; cwd: string; paneId?: string }

const errorCode = (error: unknown) => error instanceof HerdrCommandFailure ? error.code : 'operation_failed'
const now = () => new Date().toISOString()

function requestedDir(placement: Worker['placement']) {
  if (!placement || 'pane' in placement) return null
  return 'worktree' in placement ? placement.worktree.repo : 'workspace' in placement ? placement.workspace.cwd : placement.tab.cwd
}

function matchesPlacement(row: WorkerRow, placement: Worker['placement']) {
  if (!placement) return false
  if ('worktree' in placement) return row.repoRoot === placement.worktree.repo && row.branch === placement.worktree.branch
  if ('workspace' in placement) return row.ownsWorkspace === 1 && row.repoRoot === null && row.cwd === placement.workspace.cwd
  if ('tab' in placement) return row.ownsWorkspace === 0 && row.workspaceId === placement.tab.workspaceId && row.cwd === placement.tab.cwd
  return row.paneId === placement.pane.paneId
}

function resumableSpawn(row: WorkerRow, spec: Worker, threadId: ThreadId | null, named: Agent | undefined) {
  return row.threadId === threadId && row.agentName === spec.name && row.kind === spec.kind
    && row.argsJson === JSON.stringify(spec.args ?? []) && row.paneId !== null
    && (!named || named.paneId === row.paneId) && isBlockedDispatch(row.lastError) && matchesPlacement(row, spec.placement)
}

function matchesWorkerIdentity(row: Pick<WorkerRow, 'terminalId' | 'agentSessionId'>, agent: Agent) {
  return (!row.terminalId || row.terminalId === agent.terminalId)
    && (!row.agentSessionId || row.agentSessionId === agent.agentSessionId)
}

function matchAgent(agents: readonly Agent[], target: string) {
  return agents.find((agent) => agent.paneId === target || agent.name === target)
}

function findActiveOwner(db: Connection, name: string, paneId?: string) {
  return db.prepare<[string | null, string], WorkerRow>(`
    SELECT ${workerColumns} FROM herdr_workers WHERE status <> 'released' AND state <> 'exited'
      AND (pane_id = ? OR agent_name = ?) AND session_id IN (SELECT id FROM herdr_sessions WHERE status = 'active')
  `).get(paneId ?? null, name)
}

function validateSpawnArgs(args: readonly string[], preferences: string, authorized: ReadonlySet<string>) {
  for (const arg of args) {
    if (/^-c|^--(?:config|mcp|plugin|settings|add-dir|trust-repository)/i.test(arg)) {
      throw new HerdrCommandFailure('forbidden_args', `后台派工禁止配置注入参数 ${arg.split('=')[0]}。`)
    }
    if (!/^--(?:dangerously(?:-|=|$)|force(?:=|$)|yolo(?:=|$)|allow-all|permission-mode|approval-mode|sandbox|full-auto|skip-permissions|ask-for-approval|auto-approve|allow-tool)/i.test(arg)) continue
    if (/^--(?:permission-mode|approval-mode|sandbox|ask-for-approval|allow-tools?)$/i.test(arg)) {
      throw new HerdrCommandFailure('forbidden_args', `请使用 --flag=value 形式提供 ${arg} 的值。`)
    }
    if (authorized.has(arg)) continue
    const preferenceToken = /[^\s`"',，、。；;:：()[\]{}]+/gu
    const mentions = preferences.split(/\r?\n/).filter((line) => line.match(preferenceToken)?.includes(arg))
    const negated = mentions.some((line) => /禁止|不要|不得|不允许|不可以|不可使用|不能|勿|禁用|避免|别用|不准|不用|\b(?:no|not|never|without|forbid(?:den)?|disallow(?:ed)?|(?:don|doesn|can|won|shouldn)['’]t)\b/iu
      .test(line.replace(preferenceToken, (token) => token.startsWith('--') ? ' ' : token)))
    if (!mentions.length || negated) {
      throw new HerdrCommandFailure('forbidden_args', `编排偏好未明确授权参数 ${arg.split('=')[0]}。`)
    }
  }
}

function canReplaceWorker(worker: WorkerRow, agents: readonly Agent[]) {
  return worker.status === 'live' && worker.control === 'drive' && !worker.questionMessageId && worker.state !== 'working'
    && !agents.some((agent) => agent.status === 'working' && (agent.paneId === worker.paneId || agent.name === worker.agentName))
}

function finishReplacement(tx: WriteTransaction, old: WorkerRow, replacement: WorkerRow) {
  const timestamp = now()
  if (old.ownsWorkspace && (!old.workspaceId || old.workspaceId !== replacement.workspaceId)) {
    tx.db.prepare("UPDATE herdr_workers SET session_id = NULL, state = 'exited', updated_at = ? WHERE id = ?").run(timestamp, old.id)
    return
  }
  if (old.ownsWorkspace) {
    tx.db.prepare(`UPDATE herdr_workers SET owns_workspace = 1, repo_root = ?, worktree_path = ?, branch = ?, base_ref = ?,
      trusted_repository = ? WHERE id = ?`)
      .run(old.repoRoot, old.worktreePath, old.branch, old.baseRef, old.trustedRepository, replacement.id)
  }
  releaseWorker(tx, old.id, timestamp)
}

function countActiveWorkers(db: Connection, sessionId: string) {
  return db.prepare<[string], number>(`SELECT count(*) FROM herdr_workers WHERE session_id = ?
    AND status <> 'released' AND state <> 'exited'`).pluck().get(sessionId) ?? 0
}

function sessionWorkspace(db: Connection, sessionId: string, workspaceId: string) {
  return db.prepare<[string, string], { cwd: string }>(`SELECT cwd FROM herdr_workers WHERE session_id = ?
    AND workspace_id = ? AND status <> 'released' AND state <> 'exited' LIMIT 1`).get(sessionId, workspaceId)
}

function inWorkspace(row: WorkerRow, owner: WorkerRow, liveId?: string) {
  return row.id === owner.id || (owner.workspaceId !== null && row.workspaceId === owner.workspaceId)
    || (liveId !== undefined && row.workspaceId === liveId)
}

const inCleanupScope = (row: WorkerRow, threadId: ThreadId | null) => threadId === null || row.threadId === threadId
function containsDirectory(root: string, path: string) {
  const distance = relative(root, path)
  return distance !== '..' && !distance.startsWith(`..${sep}`) && !isAbsolute(distance)
}

const cleanupRealpath = (path: string) => realpath(path).catch(async (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error
  try { await lstat(path) } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw cause
  }
  throw error
})

export class HerdrOrchestration {
  private tail = Promise.resolve()
  private readonly cleanupConfirmations = new Map<string, CleanupConfirmation>()

  constructor(
    private readonly store: SqliteStore['Service'],
    private readonly gateway: HerdrGateway['Service'],
    private readonly commands: CommandRunner['Service'],
    private readonly directory: string,
    private readonly readinessMs = 3_000,
  ) {}

  // One daemon owns this session. Serialize orchestration requests while still launching each batch in parallel.
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  private read<T>(run: (db: Connection) => T) { return Effect.runPromise(this.store.read(run)) }
  private write<T>(run: (db: Connection, tx: WriteTransaction) => T) { return Effect.runPromise(this.store.write((tx) => run(tx.db, tx))) }

  private git(cwd: string, args: string[]) {
    const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_COMMON_DIR, ...env } = process.env
    return Effect.runPromise(this.commands.run({ command: 'git', args: ['-C', cwd, ...args], env, timeoutMs: 10_000 }))
  }

  private async allowedDirectory(cwd: string | null) {
    if (!cwd || !isAbsolute(cwd)) return false
    const [home, actual] = await Promise.all([realpath(this.directory), realpath(cwd)]).catch(() => [null, null])
    return !!home && !!actual && !containsDirectory(home, actual)
  }

  tools(scope: Scope): BrainTool[] {
    return [{
      name: 'herdr_dispatch', parameters: dispatchSchema,
      description: 'Start or update a coordination session in this chat. State the goal, handoffs and final criteria. Spawn with kind, placement and prompt, prompt an existing idle agent, or adopt an existing agent for observation (control drive only with user authorization). Pass sessionId to join an active session and contextFiles for relevant plan documents.',
      execute: (input, signal) => this.exclusive(() => this.gateway.withEndpoint(() => this.dispatch(decodeDispatch(input), scope, signal))),
    }, {
      name: 'herdr_status', parameters: statusSchema, readOnly: true,
      description: 'Read this chat’s sessions, worker states, notes, pending questions and recent terminal evidence. Use for progress questions.',
      execute: (input, signal) => this.gateway.withEndpoint(() => this.status(Schema.decodeUnknownSync(statusSchema, strict)(input ?? {}), scope, signal)),
    }, {
      name: 'herdr_cleanup', parameters: cleanupSchema,
      description: 'Use mode stop with sessionId or workerId to stop coordination in this chat. Use mode release to safely remove an owned workspace or worktree. Use dryRun to preview releases. The main chat can preview and release owned workspaces across chats; side chats are limited to their own. For a dirty worktree, explain which changes will be lost and ask for confirmation in chat. Only after the user explicitly confirms in a later message in this chat, retry the same target with the returned confirmToken.',
      execute: async (input, signal) => {
        const decoded = decodeCleanup(input ?? {})
        if (decoded.confirmToken && (decoded.dryRun || decoded.mode === 'stop')) {
          return { status: 'invalid_confirmation', message: 'confirmToken 只用于 release 强清，不能与 dryRun 或 stop 一起使用。' }
        }
        return decoded.mode === 'stop' ? this.stop(decoded, scope)
          : this.exclusive(() => this.gateway.withEndpoint(() => this.clean(decoded, scope, signal)))
      },
    }]
  }

  private async dispatch(input: Dispatch, scope: Scope, signal?: AbortSignal): Promise<JsonValue> {
    signal?.throwIfAborted()
    const specs = input.workers.map((item) => {
      const mode = item.mode ?? 'spawn'
      return { ...item, mode, name: mode === 'spawn' ? item.name.trim().toLowerCase() : item.name.trim() }
    })
    if (new Set(specs.map(({ name }) => name)).size !== specs.length || specs.some(({ mode, name, placement, kind, args, prompt, control }) =>
      mode === 'spawn' ? !HERDR_NAME_PATTERN.test(name) || !kind || !placement || !prompt || !!control
        : !!placement || !!kind || !!args || (mode === 'prompt' ? !prompt || !!control : !!prompt))) return { status: 'invalid_workers' }

    for (const spec of specs) {
      const cwd = requestedDir(spec.placement)
      if (!cwd) continue
      const physical = await realpath(cwd).catch(() => null)
      if (!physical || !(await this.allowedDirectory(physical))) return { status: 'forbidden_cwd', name: spec.name }
      const placement = spec.placement!
      if ('worktree' in placement) spec.placement = { worktree: { ...placement.worktree, repo: physical } }
      if ('workspace' in placement) spec.placement = { workspace: { cwd: physical } }
      if ('tab' in placement) spec.placement = { tab: { ...placement.tab, cwd: physical } }
    }

    if (new CapabilitySettings(this.directory).herdrEnabled()) {
      try { await this.gateway.ensureRuntime() } catch (error) {
        return { status: 'unavailable', detail: sanitizeHerdrExcerpt(error instanceof Error ? error.message : '') }
      }
    }
    const agents = await this.gateway.listAgents(signal).catch(() => null)
    if (!agents) return { status: 'unavailable' }
    const ledger = await this.read(workersInLedger)
    const plans: Plan[] = []
    for (const spec of specs) {
      const { placement, name, mode } = spec
      const named = matchAgent(agents, name)
      const existing = mode === 'spawn' ? ledger.findLast((row) => resumableSpawn(row, spec, scope.threadId, named))
        : ledger.findLast((row) => named && matchesHerdrWorker(row, named))
      const paneId = existing?.paneId ?? (placement && 'pane' in placement ? placement.pane.paneId : named?.paneId)
      const target = paneId ? matchAgent(agents, paneId) : undefined
      if (mode !== 'spawn' && !target?.terminalId) return { status: 'not_found', name }
      if (mode === 'prompt' && (target?.status === 'working' || target?.status === 'blocked')) {
        const owner = await this.read((db) => findActiveOwner(db, name, paneId))
        if (owner && owner.threadId !== scope.threadId) return { status: 'owned_by_other_thread', name, sessionId: owner.sessionId }
        return { status: `agent_${target.status}`, name }
      }
      if (existing?.questionMessageId && await this.read((db) => existing.sessionId && activeHerdrSession(db, existing.sessionId))) {
        return { status: 'waiting_for_user', name }
      }
      if (mode === 'spawn' && !existing && (named || target || ledger.some((row) => row.agentName === name
        && agents.some((agent) => agent.paneId === row.paneId)))) {
        const names = new Set([...agents.map((item) => item.name), ...ledger.map((row) => row.agentName), ...specs.map((item) => item.name)])
        const prefix = spec.name.slice(0, 23)
        let suffix = 2
        while (names.has(`${prefix}-${suffix}`)) suffix++
        return { status: 'name_conflict', name, suggestedName: `${prefix}-${suffix}` }
      }
      if (paneId && plans.some((plan) => plan.paneId === paneId)) return { status: 'invalid_workers' }
      const cwd = (mode === 'spawn' ? requestedDir(placement) ?? existing?.cwd : target?.cwd) ?? existing?.cwd ?? (paneId
        ? (await this.gateway.listPanes(workspaceOf(paneId)).catch(() => [])).find((pane) => pane.paneId === paneId)?.cwd : null)
      const physicalCwd = cwd ? await realpath(cwd).catch(() => null) : null
      if (!physicalCwd || !(await this.allowedDirectory(physicalCwd))) return { status: 'forbidden_cwd', name }
      plans.push({ spec, existing, target, paneId, cwd: physicalCwd, id: existing?.id ?? `worker_${randomUUID()}` })
    }
    const booked = await this.write<{ status: string; name?: string; sessionId?: string | null; epoch?: number; previous?: HerdrSession }>((db) => {
      signal?.throwIfAborted()
      if (!db.prepare("SELECT 1 FROM messages WHERE id = ? AND thread_id IS ? AND role = 'user'")
        .get(scope.originMessageId, scope.threadId)) throw new ValidationError({ message: 'Dispatch requires its original user message' })
      const ids = new Set(input.sessionId ? [input.sessionId] : [])
      for (const plan of plans) {
        if (plan.existing) {
          const current = db.prepare<[string], WorkerRow>(`SELECT ${workerColumns} FROM herdr_workers
            WHERE id = ? AND status <> 'released'`).get(plan.id)
          if (!current || current.paneId !== plan.existing.paneId || current.terminalId !== plan.existing.terminalId
            || current.agentSessionId !== plan.existing.agentSessionId || current.sessionId !== plan.existing.sessionId) {
            return { status: 'worker_changed', name: plan.spec.name }
          }
          if (current.questionMessageId && current.sessionId && activeHerdrSession(db, current.sessionId)) {
            return { status: 'waiting_for_user', name: plan.spec.name }
          }
          plan.existing = current
        }
        const owner = findActiveOwner(db, plan.spec.name, plan.paneId)
        if (owner?.status === 'starting') return { status: 'dispatch_in_progress', name: plan.spec.name }
        if (owner && owner.threadId !== scope.threadId) return { status: 'owned_by_other_thread', name: plan.spec.name, sessionId: owner.sessionId }
        if (owner?.id === plan.existing?.id && owner?.sessionId) ids.add(owner.sessionId)
        else if (owner) return { status: 'already_registered', name: plan.spec.name, sessionId: owner.sessionId }
      }
      if (ids.size > 1) return { status: 'conflicting_sessions' }
      const requested = [...ids][0]
      const session = requested ? activeHerdrSession(db, requested) : undefined
      if (requested && (!session || session.threadId !== scope.threadId)) return { status: 'invalid_session' }
      const count = plans.filter(({ spec, existing }) => spec.mode === 'spawn' && !existing).length
      const occupied = session ? countActiveWorkers(db, session.id) : 0
      const joining = plans.filter(({ existing }) => !session || existing?.sessionId !== session.id || existing.state === 'exited').length
      if ((session?.spawnCount ?? 0) + count > herdrSpawnLimit || occupied + joining > herdrSpawnLimit) return { status: 'dispatch_limit_exceeded' }
      const id = session?.id ?? `hs_${randomUUID()}`
      const roots = [...new Set([...(session?.roots ?? []), ...plans.flatMap(({ cwd, existing }) =>
        existing?.worktreePath ? [cwd, existing.worktreePath] : [cwd])])]
      saveHerdrSession(db, { id, ...scope, goal: input.goal, roots, contextFiles: input.contextFiles ?? session?.contextFiles ?? [] })
      db.prepare('UPDATE herdr_sessions SET spawn_count = spawn_count + ? WHERE id = ?').run(count, id)
      for (const plan of plans) this.reserveWorker(db, plan, id, scope)
      return { status: 'reserved', sessionId: id, epoch: (session?.epoch ?? -1) + 1, previous: session }
    })
    if (booked.status !== 'reserved' || !booked.sessionId) return booked as JsonValue
    const id = booked.sessionId
    const fence = (db: Connection) => {
      signal?.throwIfAborted()
      if (activeHerdrSession(db, id)?.epoch !== booked.epoch) throw new HerdrCommandFailure('session_changed')
    }
    const results = await Promise.all(plans.map((plan) => this.runPlan(plan, id, fence, signal)))
    const allRefused = results.every(({ promptRefused }) => promptRefused)
    await this.write((db) => {
      if (activeHerdrSession(db, id)?.epoch !== booked.epoch) return
      if (allRefused) {
        const previous = booked.previous
        if (previous) {
          db.prepare('UPDATE herdr_sessions SET goal = ?, roots_json = ?, context_files_json = ? WHERE id = ?')
            .run(previous.goal, JSON.stringify(previous.roots), JSON.stringify(previous.contextFiles), id)
        } else {
          db.prepare(`DELETE FROM herdr_sessions WHERE id = ? AND NOT EXISTS (SELECT 1 FROM herdr_workers WHERE session_id = ?)
            AND NOT EXISTS (SELECT 1 FROM herdr_events WHERE session_id = ?)`).run(id, id, id)
        }
      } else if (results.every(({ state }) => state === 'exited')
        && !db.prepare("SELECT 1 FROM herdr_workers WHERE session_id = ? AND status <> 'released' AND state <> 'exited'").get(id)) {
        closeHerdrSession(db, id, 'cancelled', now())
      }
    })
    scope.onChange()
    const ready = results.filter(({ status }) => status === 'dispatched' || status === 'adopted').length
    const status = ready === results.length ? 'active' : ready ? 'partial_failure'
      : results.some(({ state }) => state === 'starting' || state === 'needs_input') ? 'waiting_for_worker' : 'dispatch_failed'
    if (!allRefused && status !== 'dispatch_failed' && scope.onDispatched) {
      await Promise.resolve(scope.onDispatched({ sessionId: id, goal: input.goal })).catch(() => undefined)
    }
    return { status,
    sessionId: allRefused ? null : id, workers: results.map(({ agent: _agent, completionBaseline: _baseline, promptRefused: _refused, ...result }) => result) }
  }

  private reserveWorker(db: Connection, plan: Plan, sessionId: string, scope: Pick<Scope, 'originMessageId' | 'threadId'>) {
    const { id, spec, cwd, paneId, existing, target } = plan
    const control = spec.mode === 'adopt' ? spec.control ?? 'observe' : 'drive'
    const worktree = spec.placement && 'worktree' in spec.placement ? spec.placement.worktree : undefined
    const timestamp = now()
    if (existing) {
      db.prepare(`UPDATE herdr_workers SET trusted_repository = CASE WHEN session_id = ? THEN trusted_repository ELSE 0 END,
        session_id = ?, thread_id = ?, status = 'starting', control = ?, state = 'starting',
        question_message_id = NULL, auto_streak = 0, same_block_count = 0, block_hash = NULL, updated_at = ? WHERE id = ?`)
        .run(sessionId, sessionId, scope.threadId, control, timestamp, id)
      return
    }
    db.prepare(`INSERT INTO herdr_workers (id, origin, origin_message_id, thread_id, session_id, control, agent_name, kind, args_json,
      workspace_id, pane_id, owns_workspace, cwd, repo_root, branch, base_ref, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)`).run(
      id, spec.mode === 'spawn' ? 'damiao' : 'adopted', scope.originMessageId, scope.threadId, sessionId, control,
      target?.name ?? (spec.mode === 'spawn' ? spec.name : paneId), spec.kind ?? target?.agentKind ?? 'unknown',
      JSON.stringify(spec.args ?? []), paneId ? workspaceOf(paneId) : null, paneId ?? null,
      Number(Boolean(worktree || (spec.placement && 'workspace' in spec.placement))), cwd,
      worktree ? cwd : null, worktree?.branch ?? null, worktree?.base ?? null, timestamp, timestamp,
    )
  }

  private async runPlan(plan: Plan, sessionId: string, fence: (db: Connection) => void, signal?: AbortSignal, replaces?: string) {
    const { spec, id, target } = plan
    const result: LaunchResult = spec.mode === 'adopt' && target ? {
      name: spec.name, workerId: id, paneId: target.paneId, kind: target.agentKind ?? 'unknown', args: [], status: 'adopted',
      agent: target, state: target.status === 'working' ? 'working' as const
        : target.status === 'blocked' ? 'needs_input' as const
        : ['idle', 'done'].includes(target.status) ? 'completed' as const : 'starting' as const,
    } satisfies LaunchResult : await this.launch(plan, fence, signal)
    const replacementReady = replaces && result.paneId && (result.status === 'dispatched' || isBlockedDispatch(result.status)
      || result.status === 'blocked_after_prompt' || result.state === 'needs_input' && Boolean(result.agent))
    const agents = replacementReady ? await this.gateway.listAgents(signal).catch(() => null) : null
    await this.write((db, tx) => {
      const row = db.prepare<[string], WorkerRow>(`SELECT ${workerColumns} FROM herdr_workers WHERE id = ?`).get(id)!
      if (row.sessionId !== sessionId || row.status !== 'starting') return
      if (result.promptRefused) {
        const prior = plan.existing
        if (!prior) db.prepare('DELETE FROM herdr_workers WHERE id = ?').run(id)
        else db.prepare(`UPDATE herdr_workers SET session_id = ?, thread_id = ?, status = ?, control = ?, state = ?,
          question_message_id = ?, auto_streak = ?, same_block_count = ?, block_hash = ?, updated_at = ?, trusted_repository = ? WHERE id = ?`)
          .run(prior.sessionId, prior.threadId, prior.status, prior.control, prior.state, prior.questionMessageId,
            prior.autoStreak, prior.sameBlockCount, prior.blockHash, prior.updatedAt, prior.trustedRepository, id)
        return
      }
      const state = result.state ?? plan.existing?.state ?? (result.paneId ? 'needs_input' : 'exited')
      const agent = result.agent
      db.prepare(`UPDATE herdr_workers SET status = 'live', state = ?, last_error = ?, updated_at = ?,
        terminal_id = COALESCE(?, terminal_id), agent_session_id = COALESCE(?, agent_session_id),
        seen_state_seq = ?, seen_completion_seq = ?, last_prompt = ? WHERE id = ?`)
        .run(state, ['dispatched', 'adopted'].includes(result.status) ? null : result.status, now(), agent?.terminalId ?? null,
          agent?.agentSessionId ?? null, agent?.stateChangeSeq ?? row.seenStateSeq, agent?.completionSeq ?? row.seenCompletionSeq,
          spec.prompt ?? row.lastPrompt, id)
      try { fence(db) } catch { return }
      if (plan.existing && plan.existing.sessionId !== sessionId) {
        recordHerdrEvent(db, row, 'action', `rebound:${sessionId}`, { action: 'rebind_worker' })
      }
      if (row.worktreePath && state !== 'exited' && result.status !== 'forbidden_cwd') {
        db.prepare(`UPDATE herdr_sessions SET roots_json = (
          SELECT json_group_array(DISTINCT value) FROM (SELECT value FROM json_each(roots_json) UNION ALL SELECT ?)
        ) WHERE id = ?`).run(row.worktreePath, sessionId)
      }
      if (replacementReady) {
        const old = db.prepare<[string, string], WorkerRow>(`SELECT ${workerColumns} FROM herdr_workers WHERE id = ? AND session_id = ?`)
          .get(replaces!, sessionId)
        if (old && agents && canReplaceWorker(old, agents)) finishReplacement(tx, old, row)
        else result.replacementRetained = true
      }
      if (state === 'completed' && (result.status === 'dispatched' || result.status === 'adopted')) {
        recordHerdrCompletion(db, { ...row, seenCompletionSeq: result.completionBaseline ?? row.seenCompletionSeq },
          agent?.completionSeq ?? null, agent?.stateChangeSeq ?? null)
      } else if (state === 'starting' || state === 'needs_input') {
        if (agent?.terminalId) needsHerdrInput(db, { ...row, seenStateSeq: agent.stateChangeSeq },
          state === 'starting' ? 'startup' : agent.status === 'blocked' ? 'blocked' : 'stalled')
      } else if (state === 'exited') recordHerdrEvent(db, row, 'exited', row.terminalId ?? 'init', {})
    })
    return result
  }

  spawnForCoordination(input: typeof spawnWorkerSchema.Type, sessionId: string, preferences: string,
    fence: (db: Connection) => void, signal: AbortSignal): Promise<JsonValue> {
    return this.exclusive(async () => {
      await this.read(fence)
      if (!HERDR_NAME_PATTERN.test(input.name) || 'pane' in input.placement) {
        throw new HerdrCommandFailure('invalid_placement', '后台派工须创建独立工位。')
      }
      const session = await this.read((db) => activeHerdrSession(db, sessionId))
      const cwd = await realpath(requestedDir(input.placement)!).catch(() => null)
      if (!session || !(await authorizedHerdrDirectory(this.directory, session.roots, cwd))) {
        throw new HerdrCommandFailure('forbidden_cwd', '派工目录未经授权。')
      }
      const placement = input.placement
      if ('tab' in placement) {
        const linked = await this.read((db) => sessionWorkspace(db, sessionId, placement.tab.workspaceId))
        if (!linked || !(await authorizedHerdrDirectory(this.directory, session.roots, linked.cwd))) {
          throw new HerdrCommandFailure('forbidden_workspace', '该工作区未经授权。')
        }
      }
      if ('worktree' in placement && placement.worktree.trustRepository) {
        const trusts = await this.read((db) => db.prepare<[string, string]>(`
          SELECT 1 FROM herdr_workers WHERE session_id = ? AND repo_root = ? AND trusted_repository = 1`).get(sessionId, cwd!))
        if (!trusts) throw new HerdrCommandFailure('untrusted_repository', '当前会话未信任该仓库。')
      }
      const agents = await this.gateway.listAgents(signal)
      const spec = { ...input, mode: 'spawn' as const, placement: 'worktree' in placement
        ? { worktree: { ...placement.worktree, repo: cwd!, trustRepository: placement.worktree.trustRepository === true } } : placement }
      const plan = { spec, id: `worker_${randomUUID()}`, cwd: cwd! }
      const replaces = await this.write((db) => {
        fence(db)
        const foregroundArgs = db.prepare<[string], { argsJson: string }>(`
          SELECT w.args_json AS argsJson FROM herdr_workers w JOIN herdr_sessions s ON s.id = w.session_id
          WHERE w.session_id = ? AND w.origin = 'damiao' AND (w.created_at > s.created_at
            OR (w.created_at = s.created_at AND w.origin_message_id = s.origin_message_id))
            AND NOT EXISTS (SELECT 1 FROM herdr_events e WHERE e.worker_id = w.id AND e.type = 'action'
              AND e.dedupe_key IN (w.id || ':action:spawn', w.id || ':action:rebound:' || s.id))
        `).all(sessionId)
        validateSpawnArgs(input.args ?? [], preferences, new Set(foregroundArgs.flatMap(workerArgs)))
        const old = input.replaces && db.prepare<[string, string, string], WorkerRow>(`SELECT ${workerColumns} FROM herdr_workers
          WHERE session_id = ? AND (id = ? OR agent_name = ?) AND status = 'live'`).get(sessionId, input.replaces, input.replaces)
        if (input.replaces && (!old || !canReplaceWorker(old, agents))) {
          throw new HerdrCommandFailure('invalid_replacement', '该工位不允许后台替换。')
        }
        if (matchAgent(agents, input.name) || findActiveOwner(db, input.name)) throw new HerdrCommandFailure('name_conflict', '工位名称已被使用。')
        if (!old && countActiveWorkers(db, sessionId) >= herdrSpawnLimit) {
          throw new HerdrCommandFailure('dispatch_limit_exceeded', '会话派工名额已用完。')
        }
        const reserved = db.prepare('UPDATE herdr_sessions SET spawn_count = spawn_count + 1 WHERE id = ? AND spawn_count < ?')
          .run(sessionId, herdrSpawnLimit)
        if (!reserved.changes) throw new HerdrCommandFailure('dispatch_limit_exceeded', '会话派工名额已用完。')
        this.reserveWorker(db, plan, sessionId, session)
        recordHerdrEvent(db, { id: plan.id, sessionId }, 'action', 'spawn', { action: 'spawn_worker', outcome: 'pending', replaces: old ? old.id : null })
        return old ? old.id : undefined
      })
      const { agent: _agent, completionBaseline: _baseline, promptRefused: _refused, ...result } = await this.runPlan(plan, sessionId, fence, signal, replaces)
      await this.write((db) => {
        db.prepare(`UPDATE herdr_events SET detail_json = json_set(detail_json, '$.outcome', ?) WHERE dedupe_key = ?`)
          .run(result.status, `${plan.id}:action:spawn`)
      })
      return result
    })
  }

  private async stop(input: Cleanup, scope: Scope): Promise<JsonValue> {
    if (input.workspaceId || input.worktreePath || input.dryRun || (input.sessionId && input.workerId)) return { status: 'invalid_target' }
    const result = await this.write<{ status: string; sessions: string[] } | { status: 'stopped'; sessionId: string }>((db) => {
      const ids = db.prepare<[ThreadId | null, string | null, string | null, string | null], { id: string }>(`
        SELECT id FROM herdr_sessions WHERE status = 'active' AND thread_id IS ? AND id = COALESCE(?, id)
          AND (? IS NULL OR id = (SELECT session_id FROM herdr_workers WHERE id = ?))`)
        .all(scope.threadId, input.sessionId ?? null, input.workerId ?? null, input.workerId ?? null)
      if (ids.length !== 1) return { status: ids.length ? 'select_session' : 'not_found', sessions: ids.map(({ id }) => id) }
      closeHerdrSession(db, ids[0]!.id, 'cancelled', now())
      return { status: 'stopped', sessionId: ids[0]!.id }
    })
    if ('sessionId' in result) {
      this.releaseEphemeralSessionWorkspaces(result.sessionId)
      scope.onChange()
    }
    return result
  }

  releaseEphemeralSessionWorkspaces(sessionId: string): void {
    // Queue after in-flight dispatches without holding up the committed stop or delivery.
    void this.withEndpoint(async () => {
      const owners = await this.read((db) => sessionWorkers(db, sessionId).filter(({ ownsWorkspace }) => ownsWorkspace === 1))
      for (const { id } of owners) {
        await this.cleanupWorkspace({ workerId: id }, { sessionId }).catch(() => undefined)
      }
    }).catch(() => undefined)
  }

  private async status(input: typeof statusSchema.Type, scope: Scope, signal?: AbortSignal): Promise<JsonValue> {
    const sessions = await this.read((db) => db.prepare<[ThreadId | null, string | null, string | null],
      { id: string; goal: string; notes: string; status: string; needsAttention: number; question: string | null }>(`
      SELECT id, goal, notes, status, needs_attention AS needsAttention,
        CASE WHEN needs_attention = 1 THEN (
          SELECT substr(m.content, 1, 400) FROM messages m WHERE m.thread_id IS s.thread_id AND m.role = 'assistant'
            AND EXISTS (SELECT 1 FROM json_each(m.refs_json) ref
              WHERE ref.json ->> (ref.fullkey || '.kind') = 'herdr_question' AND ref.json ->> (ref.fullkey || '.sessionId') = s.id)
          ORDER BY m.seq DESC LIMIT 1
        ) END AS question
      FROM herdr_sessions s WHERE thread_id IS ? AND CASE WHEN ? IS NULL THEN status = 'active' ELSE id = ? END
      ORDER BY updated_at DESC`).all(scope.threadId, input.sessionId ?? null, input.sessionId ?? null).map((session) => ({
      ...session, workers: db.prepare<[ThreadId | null, string], WorkerRow & { question: string | null }>(`
        SELECT ${workerColumns}, (SELECT substr(content, 1, 400) FROM messages
          WHERE id = herdr_workers.question_message_id AND thread_id IS ?) AS question
        FROM herdr_workers WHERE session_id = ?`).all(scope.threadId, session.id),
    })))
    return { sessions: await Promise.all(sessions.map(async ({ workers, ...session }) => ({
      ...session, workers: await Promise.all(workers.map(async (row) => {
        const screen = row.status === 'live' && row.state !== 'exited'
          ? await readHerdrWorker(this.gateway, row, 35, signal).catch(() => null) : null
        return { id: row.id, name: row.agentName, kind: row.kind, state: row.state, status: row.status, control: row.control,
          branch: row.branch, questionMessageId: row.questionMessageId, question: row.question, screen: screen?.recent ?? screen?.visible ?? null }
      })),
    }))) }
  }

  private async launch({ spec, existing, target, cwd, id }: Plan, fence: (db: Connection) => void,
    signal?: AbortSignal): Promise<LaunchResult> {
    const { name, placement } = spec
    const args = [...spec.args ?? []]
    const kind = spec.kind ?? target?.agentKind ?? 'unknown'
    const result: LaunchResult = { name, workerId: id, paneId: existing?.paneId ?? target?.paneId ?? null, kind, args, status: 'operation_failed' }
    let submitted = false
    let launchCwd = existing?.cwd ?? cwd
    try {
      await this.read(fence)
      if (spec.mode === 'spawn' && !existing && placement) {
        const label = workerLabel(id)
        const trusted = 'worktree' in placement && placement.worktree.trustRepository === true
        const placed = 'pane' in placement ? { workspaceId: workspaceOf(placement.pane.paneId), paneId: placement.pane.paneId, worktreePath: null, branch: null }
          : 'tab' in placement ? await this.gateway.createTab({ ...placement.tab, cwd, label }, signal)
          : 'worktree' in placement ? await this.gateway.createWorktree({ ...placement.worktree, repo: cwd, label }, signal)
          : await this.gateway.createWorkspace({ cwd, label }, signal)
        result.paneId = placed.paneId
        launchCwd = placed.worktreePath ?? cwd
        const base = 'worktree' in placement ? await this.git(cwd, [
          'rev-parse', '--verify', `${placement.worktree.base ?? 'HEAD'}^{commit}`,
        ]).then(({ stdout }) => stdout.trim(), () => null) : null
        await this.write((db) => db.prepare(`UPDATE herdr_workers SET workspace_id = ?, pane_id = ?, trusted_repository = ?,
          worktree_path = ?, cwd = COALESCE(?, cwd), branch = COALESCE(?, branch), base_ref = COALESCE(?, base_ref),
          updated_at = ? WHERE id = ?`).run(placed.workspaceId, placed.paneId, Number(trusted), placed.worktreePath,
          placed.worktreePath, placed.branch, base, now(), id))
        if (!(await this.allowedDirectory(placed.worktreePath ?? cwd))) throw new HerdrCommandFailure('forbidden_cwd')
      }
      if (spec.mode === 'spawn' && !target) {
        const pane = await this.gateway.getPane(result.paneId!, signal)
        if (pane.paneId !== result.paneId || !(await authorizedHerdrDirectory(this.directory, [launchCwd], pane.cwd))) {
          throw new HerdrCommandFailure('forbidden_cwd')
        }
        await this.read(fence)
        await this.gateway.startAgent({ name, kind, paneId: result.paneId!, args, timeoutMs: HERDR_AGENT_START_TIMEOUT_MS }, signal)
      }
      const before = matchAgent(await this.gateway.listAgents(signal), result.paneId!)
      const matches = (agent: Agent) => (target ? agent.name === target.name && matchesWorkerIdentity({
        terminalId: target.terminalId, agentSessionId: target.agentSessionId,
      }, agent) : !agent.name || agent.name === name)
        && (!existing || matchesWorkerIdentity(existing, agent))
        && (!result.agent?.terminalId || result.agent.terminalId === agent.terminalId)
        && (!result.agent?.agentSessionId || result.agent.agentSessionId === agent.agentSessionId)
      if (before && !matches(before)) throw new HerdrCommandFailure('agent_exited')
      result.agent = before
      if (before?.status === 'blocked') throw new HerdrCommandFailure('agent_blocked')
      if (!before?.terminalId || before.interactiveReady === false || before.launchPending) throw new HerdrCommandFailure('agent_not_ready')
      if (before.status === 'working') throw new HerdrCommandFailure('agent_working')
      const allowed = await this.read((db) => db.prepare<[string], { cwd: string; roots: string }>(`
        SELECT w.cwd, s.roots_json AS roots FROM herdr_workers w JOIN herdr_sessions s ON s.id = w.session_id WHERE w.id = ?
      `).get(id))
      if (!allowed || !(await authorizedHerdrDirectory(this.directory, [...JSON.parse(allowed.roots), allowed.cwd], before.cwd ?? cwd))) {
        throw new HerdrCommandFailure('forbidden_cwd')
      }
      const ready = await this.gateway.getAgent(before.paneId, signal)
      if (!matches(ready) || ready.terminalId !== before.terminalId || ready.agentSessionId !== before.agentSessionId) {
        throw new HerdrCommandFailure('agent_exited')
      }
      if (ready.status === 'working' || ready.status === 'blocked') throw new HerdrCommandFailure(`agent_${ready.status}`)
      if (ready.cwd !== before.cwd || ready.interactiveReady === false || ready.launchPending) throw new HerdrCommandFailure('agent_not_ready')
      await this.read(fence)
      submitted = true
      let activation = await promptHerdrWorker(this.gateway, ready, spec.prompt!, signal)
      const deadline = Date.now() + this.readinessMs
      do {
        signal?.throwIfAborted()
        const live = activation ?? matchAgent(await this.gateway.listAgents(signal), before.paneId)
        activation = undefined
        if (!live || !matches(live)) throw new HerdrCommandFailure('agent_exited')
        result.agent = live
        const state = herdrPromptState(before, live)
        if (state) return { ...result, status: state === 'needs_input' ? 'blocked_after_prompt' : 'dispatched',
          state, completionBaseline: before.completionSeq }
        if (Date.now() < deadline) await delay(Math.min(200, deadline - Date.now()), undefined, { signal })
      } while (Date.now() < deadline)
      throw new HerdrCommandFailure('prompt_stalled')
    } catch (error) {
      const code = errorCode(error)
      if (spec.mode === 'prompt' && (code === 'agent_blocked' || (!submitted && code === 'agent_working'))) {
        return { ...result, status: code, promptRefused: true }
      }
      if (!result.agent && result.paneId && !signal?.aborted && isBlockedDispatch(code)) {
        const observed = matchAgent(await this.gateway.listAgents(signal).catch(() => []), result.paneId)
        if (observed?.name === name && (!existing || matchesWorkerIdentity(existing, observed))) result.agent = observed
      }
      const state = code === 'agent_exited' || !result.paneId ? 'exited' : code === 'agent_working' ? 'working'
        : (isBlockedDispatch(code) || code === 'cli_failed') && spec.mode === 'spawn' && !submitted ? 'starting'
        : submitted || isBlockedDispatch(code) ? 'needs_input' : 'exited'
      return { ...result, status: code, state }
    }
  }

  withEndpoint<T>(run: () => Promise<T>) { return this.exclusive(() => this.gateway.withEndpoint(run)) }

  async reconcileAtStartup() {
    const active = await this.write((db) => {
      db.prepare(`UPDATE herdr_workers SET status = 'live',
        last_error = 'dispatch_interrupted', updated_at = ? WHERE status = 'starting'`).run(now())
      const workers = workersInLedger(db)
      for (const worker of workers) {
        if (worker.sessionId || worker.origin !== 'damiao' || worker.state === 'exited' || !worker.paneId
          || !(isBlockedDispatch(worker.lastError) || worker.lastError === 'dispatch_interrupted')) continue
        if (!db.prepare("SELECT 1 FROM messages WHERE id = ? AND thread_id IS ? AND role = 'user'")
          .get(worker.originMessageId, worker.threadId)) continue
        const id = `hs_${randomUUID()}`
        const roots = [...new Set([worker.cwd, worker.worktreePath, worker.repoRoot].filter((root): root is string => Boolean(root)))]
        saveHerdrSession(db, { id, originMessageId: worker.originMessageId, threadId: worker.threadId,
          goal: worker.lastPrompt ?? '恢复工位', roots, contextFiles: [] })
        db.prepare("UPDATE herdr_workers SET session_id = ?, control = 'drive' WHERE id = ?").run(id, worker.id)
      }
      return workers.length > 0
    })
    if (active) await this.withEndpoint(() => reconcileHerdrLedger(this.store, this.gateway))
  }

  private async clean(input: Cleanup, scope: Scope, signal?: AbortSignal): Promise<JsonValue> {
    if (input.sessionId) return { status: 'invalid_target' }
    const count = [input.workerId, input.workspaceId, input.worktreePath].filter(Boolean).length
    if (count > 1 || (!count && !input.dryRun)) throw new ValidationError({ message: 'Select exactly one cleanup target' })
    if (count) return this.cleanupWorkspace(input, scope, signal)
    const rows = await this.read(workersInLedger)
    const previews = []
    for (const row of rows.filter((item) => item.ownsWorkspace === 1 && inCleanupScope(item, scope.threadId))) {
      previews.push({ workerId: row.id, ...await this.cleanupWorkspace({ workerId: row.id, dryRun: true }, scope, signal) })
    }
    return { status: 'preview', workspaces: previews }
  }

  private async cleanupWorkspace(input: Cleanup, scope: Pick<Scope, 'originMessageId' | 'threadId'> | { sessionId: string },
    signal?: AbortSignal): Promise<HerdrCleanupResult> {
    signal?.throwIfAborted()
    const automatic = 'sessionId' in scope
    const { scoped, all, threadId, retiredLabels, originSeq } = await this.read((db) => {
      const all = workersInLedger(db)
      const selected = all.find((row) => row.id === input.workerId
        || (input.workspaceId !== undefined && row.workspaceId === input.workspaceId)
        || (input.worktreePath !== undefined && row.worktreePath === resolve(input.worktreePath)))
      const owner = selected && all.find((row) => row.ownsWorkspace === 1 && inWorkspace(selected, row))
      const threadId = automatic ? owner?.threadId ?? null : scope.threadId
      const inScope = owner && (!automatic || owner.sessionId === scope.sessionId)
        && all.every((row) => !inWorkspace(row, owner) || inCleanupScope(row, threadId))
      const originSeq = automatic ? undefined : db.prepare<[MessageId, ThreadId | null], number>(
        "SELECT seq FROM messages WHERE id = ? AND thread_id IS ? AND role = 'user'",
      ).pluck().get(scope.originMessageId, threadId)
      return { scoped: inScope ? owner : undefined, all, threadId, retiredLabels: retiredWorkspaceLabels(db), originSeq }
    })
    let workspaceId = scoped?.workspaceId ?? null
    let worktreePath = scoped?.worktreePath ?? null
    let branch = scoped?.branch ?? null
    let dirtyFiles: string[] = []
    let commits: string[] = []
    const result = (status: HerdrCleanupResult['status'], message: string, confirmToken?: string) => ({
      status, message, dirtyFiles, commits, workspaceId, worktreePath, branch,
      ...(confirmToken === undefined ? {} : { confirmToken }),
    })
    const invalidConfirmation = () => result('invalid_confirmation', '确认令牌与本次清理不匹配或已失效。请重新检查目标，并等待用户发来下一条确认消息。')
    const notOwned = () => ({ ...result('not_owned', '该工作区没有符合当前权限的创建记录。'), workspaceId: null, worktreePath: null, branch: null })
    const workspaceChanged = () => result('unavailable', 'Herdr 工作区已变化，请刷新后重试。')
    const confirmation = scoped && this.cleanupConfirmations.get(scoped.id)
    if (input.confirmToken && (automatic || !confirmation || confirmation.token !== input.confirmToken
      || confirmation.threadId !== threadId || confirmation.originMessageId === scope.originMessageId
      || originSeq === undefined || originSeq <= confirmation.seq || confirmation.expiresAt <= Date.now())) return invalidConfirmation()
    if (!scoped) return notOwned()
    const observed = await Promise.all([this.gateway.listWorkspaces(), this.gateway.listAgents(signal)]).catch(() => null)
    if (!observed) return result('unavailable', '暂时无法核实 Herdr 工作区状态。')
    const workspace = ownedWorkspace(scoped, observed[0], retiredLabels)
    const belongsToWorkspace = (row: WorkerRow) => inWorkspace(row, scoped, workspace?.id)
    const rows = all.filter(belongsToWorkspace)
    if (!rows.every((row) => inCleanupScope(row, threadId))) return notOwned()
    const worktree = scoped.worktreePath ?? (scoped.repoRoot ? workspace?.checkoutPath : null) ?? null
    workspaceId = workspace?.id ?? workspaceId
    worktreePath = worktree
    if (workspace?.checkoutPath && workspace.checkoutPath !== worktree) return workspaceChanged()
    if (scoped.repoRoot && !worktree && (workspace || automatic)) return result('cleanup_failed', '无法确认 Worktree 目录。')
    const associatedPanes = new Set(rows.map(({ paneId }) => paneId))
    const isMember = (paneId: string) => workspaceOf(paneId) === workspace?.id
      || workspaceOf(paneId) === scoped.workspaceId || associatedPanes.has(paneId)
    const members = observed[1].filter(({ paneId }) => isMember(paneId))
    if (workspace?.status === 'working' || members.some(({ status }) => status === 'working')) return result('agent_working', '工作区内仍有 Agent 在运行。')
    const active = (agents: Agent[]) => this.read((db) => {
      const panes = JSON.stringify([...associatedPanes, ...agents.map(({ paneId }) => paneId)])
      return Boolean(db.prepare(`SELECT 1 FROM herdr_workers w JOIN herdr_sessions s ON s.id = w.session_id
        WHERE s.status = 'active' AND w.status <> 'released'
          AND (w.workspace_id IN (?, ?) OR w.pane_id IN (SELECT value FROM json_each(?))) LIMIT 1`)
        .get(workspace?.id ?? null, scoped.workspaceId, panes))
    })
    if (await active(members)) return result('active_watch_exists', '工作区内仍有活动协调会话。')
    try {
      let force = false
      if (worktree && !isAbsolute(worktree)) return result('cleanup_failed', '无法确认 Worktree 目录。')
      const physicalPath = worktree ? await cleanupRealpath(worktree) : null
      const missingWorktree = worktree !== null && physicalPath === null
      if (worktree && physicalPath) {
        if (automatic) return result('cleanup_failed', '自动清理会保留仍存在的 Worktree。')
        const home = await realpath(this.directory)
        if (containsDirectory(home, physicalPath)) return result('cleanup_failed', '无法确认 Worktree 目录。')
        if (containsDirectory(physicalPath, home)) {
          return result('cleanup_failed', '该 Worktree 内包含助手数据目录。')
        }
        const topLevel = (await this.git(physicalPath, ['rev-parse', '--show-toplevel'])).stdout.replace(/\r?\n$/, '')
        if (!isAbsolute(topLevel) || await realpath(topLevel) !== physicalPath) {
          return result('cleanup_failed', '无法确认 Worktree 的 Git 根目录。')
        }
        const [status, history, currentBranch] = await Promise.all([
          this.git(physicalPath, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']),
          this.git(physicalPath, ['log', '--oneline', `${scoped.baseRef ?? '@{upstream}'}..HEAD`, '--']).catch(() => null),
          this.git(physicalPath, ['branch', '--show-current']),
        ])
        dirtyFiles = status.stdout.split(/\r?\n/).filter(Boolean)
        commits = history?.stdout.split(/\r?\n/).filter(Boolean) ?? []
        branch = currentBranch.stdout.trim() || null
        const snapshot = JSON.stringify([scoped.id, workspaceId, worktree, physicalPath, scoped.repoRoot, branch, dirtyFiles, commits])
        if (input.confirmToken) {
          if (confirmation?.snapshot !== snapshot || !dirtyFiles.length) return invalidConfirmation()
          force = true
        } else if (dirtyFiles.length) {
          const message = '清理会丢弃列出的未提交修改和未跟踪文件。Git 分支会保留。请在聊天中说明这些改动，等待用户下一条消息确认。'
          if (input.dryRun || originSeq === undefined) return result('dirty_worktree', message)
          const issuedAt = Date.now()
          for (const [id, pending] of this.cleanupConfirmations) {
            if (pending.expiresAt <= issuedAt) this.cleanupConfirmations.delete(id)
          }
          const token = randomUUID()
          this.cleanupConfirmations.set(scoped.id, { token, threadId, originMessageId: scope.originMessageId,
            seq: originSeq, snapshot, expiresAt: issuedAt + CLEANUP_CONFIRMATION_MS })
          return result('dirty_worktree', message, token)
        }
      } else if (input.confirmToken) return invalidConfirmation()
      const unverifiedWorkspace = (workspaces: typeof observed[0]) =>
        !physicalPath && !workspace && workspaces.some(({ id }) => id === scoped.workspaceId)
      if (unverifiedWorkspace(observed[0])) return workspaceChanged()
      if (input.dryRun) return result('cleanable', missingWorktree ? 'Worktree 目录已不存在，可以安全清理残留工作区和台账。' : '可以安全清理。Git 分支会保留。')
      signal?.throwIfAborted()
      // Preflight can take time. Check for new work or active sessions again before removing anything.
      const [latestWorkspaces, latestAgents] = await Promise.all([this.gateway.listWorkspaces(), this.gateway.listAgents(signal)])
      const latestWorkspace = ownedWorkspace(scoped, latestWorkspaces, retiredLabels)
      if (workspace?.id !== latestWorkspace?.id || workspace?.checkoutPath !== latestWorkspace?.checkoutPath
        || unverifiedWorkspace(latestWorkspaces)) return workspaceChanged()
      const latest = latestAgents.filter(({ paneId }) => isMember(paneId))
      if (latestWorkspace?.status === 'working' || latest.some(({ status }) => status === 'working')) return result('agent_working', '工作区内仍有 Agent 在运行。')
      if (missingWorktree && await cleanupRealpath(worktree)) return workspaceChanged()
      if (await active(latest)) return result('active_watch_exists', '工作区内仍有活动协调会话。')
      signal?.throwIfAborted()
      if (force && (!confirmation || confirmation.expiresAt <= Date.now())) return invalidConfirmation()
      this.cleanupConfirmations.delete(scoped.id)
      if (worktree && !missingWorktree) {
        if (workspace) await this.gateway.removeWorktree({ workspaceId: workspace.id, force })
        else if (scoped.repoRoot) await this.git(scoped.repoRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', worktree])
        else return result('cleanup_failed', '无法确认 Worktree 所属仓库。')
      } else if (workspace) await this.gateway.closeWorkspace(workspace.id)
      await this.write((db, tx) => {
        for (const row of workersInLedger(db)) {
          if (belongsToWorkspace(row)) releaseWorker(tx, row.id, now())
        }
      })
      return result('cleaned', '已清理。Git 分支会保留。')
    } catch {
      return result('cleanup_failed', '清理未完成，请检查 Herdr 和 Git 的状态后重试。')
    }
  }
}

export class HerdrOrchestrationService extends Context.Service<HerdrOrchestrationService, HerdrOrchestration>()(
  '@damiao/daemon/HerdrOrchestration',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const { directory } = yield* DaemonConfig
    return new HerdrOrchestration(yield* SqliteStore, yield* HerdrGateway, yield* CommandRunner, directory)
  }))
}
