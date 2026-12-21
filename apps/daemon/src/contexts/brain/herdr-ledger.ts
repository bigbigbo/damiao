import { stat } from 'node:fs/promises'
import type { MessageId, ThreadId } from '@damiao/contracts'
import { Effect } from 'effect'
import type { HerdrGateway } from '../../platform/herdr-gateway.js'
import type { Connection, SqliteStore, WriteTransaction } from '../../platform/sqlite-store.js'
export type WorkerRow = {
  id: string
  agentName: string
  kind: string
  workspaceId: string | null
  paneId: string | null
  worktreePath: string | null
  branch: string | null
  status: 'starting' | 'live' | 'released'
  lastError: string | null
  originMessageId: MessageId
  threadId: ThreadId | null
  argsJson: string
  origin: 'damiao' | 'adopted'
  ownsWorkspace: number
  trustedRepository: number
  cwd: string
  repoRoot: string | null
  baseRef: string | null
  terminalId: string | null
  agentSessionId: string | null
  lastPrompt: string | null
  sessionId: string | null
  control: 'drive' | 'observe'
  state: 'starting' | 'working' | 'needs_input' | 'completed' | 'exited'
  seenStateSeq: number | null
  seenCompletionSeq: number | null
  blockHash: string | null
  autoStreak: number
  sameBlockCount: number
  updatedAt: string
  questionMessageId: MessageId | null
}

export const workerColumns = `id, origin_message_id AS originMessageId, thread_id AS threadId, origin,
  agent_name AS agentName, kind, args_json AS argsJson, workspace_id AS workspaceId, pane_id AS paneId,
  owns_workspace AS ownsWorkspace, trusted_repository AS trustedRepository, cwd, repo_root AS repoRoot, worktree_path AS worktreePath, branch,
  base_ref AS baseRef, status, last_error AS lastError, terminal_id AS terminalId, agent_session_id AS agentSessionId, last_prompt AS lastPrompt,
  session_id AS sessionId, control, state, seen_state_seq AS seenStateSeq,
  seen_completion_seq AS seenCompletionSeq, block_hash AS blockHash, auto_streak AS autoStreak,
  same_block_count AS sameBlockCount, updated_at AS updatedAt, question_message_id AS questionMessageId`

export function workersInLedger(db: Connection) {
  return db.prepare<[], WorkerRow>(`SELECT ${workerColumns} FROM herdr_workers
    WHERE status <> 'released' ORDER BY created_at, rowid`).all()
}

export const isBlockedDispatch = (code: string | null) => code !== null && ['agent_not_ready', 'agent_blocked', 'blocked'].includes(code)
export const workerLabel = (workerId: string) => `Damiao ${workerId}`
export const workspaceOf = (paneId: string) => paneId.split(':')[0]!
export const workerArgs = (row: Pick<WorkerRow, 'argsJson'>) => JSON.parse(row.argsJson) as string[]

export function releaseWorker(tx: WriteTransaction, id: string, now: string) {
  tx.db.prepare(`UPDATE herdr_workers SET status = 'released', released_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id)
}

type Workspaces = Awaited<ReturnType<HerdrGateway['Service']['listWorkspaces']>>

export function retiredWorkspaceLabels(db: Connection) {
  const rows = db.prepare<[], { id: string; workspaceId: string }>(`
    SELECT id, workspace_id AS workspaceId FROM herdr_workers
    WHERE status = 'released' AND owns_workspace = 1 AND workspace_id IS NOT NULL
  `).all()
  return new Set(rows.map(({ id, workspaceId }) => `${workspaceId}:${workerLabel(id)}`))
}

export function ownedWorkspace(worker: WorkerRow, workspaces: Workspaces, retiredLabels: ReadonlySet<string>) {
  const byCheckout = worker.worktreePath && workspaces.find((item) => item.checkoutPath === worker.worktreePath)
  return byCheckout || workspaces.find(({ id, label }) => label === workerLabel(worker.id)
    || (id === worker.workspaceId && retiredLabels.has(`${id}:${label}`)))
}

// A failed listing is never interpreted as an empty session.
export async function reconcileHerdrLedger(store: SqliteStore['Service'], gateway: HerdrGateway['Service']): Promise<void> {
  const observed = await Promise.all([gateway.listWorkspaces(), gateway.listAgents()]).catch(() => null)
  if (!observed) return
  const detachedRemoved = new Set<string>()
  const recoveredPanes = new Map<string, string | null>()
  const [workspaces, agents] = observed
  const { ledger, retiredLabels } = await Effect.runPromise(store.read((db) => ({
    ledger: workersInLedger(db), retiredLabels: retiredWorkspaceLabels(db),
  })))
  await Promise.all(ledger.filter(({ ownsWorkspace }) => ownsWorkspace).map(async (row) => {
    const workspace = ownedWorkspace(row, workspaces, retiredLabels)
    if (!workspace && row.worktreePath) {
      try { await stat(row.worktreePath) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') detachedRemoved.add(row.id)
      }
    }
    // A row with a verified terminal and no pane can retain workspace ownership after an explicit close.
    if (!workspace || (!row.paneId && row.terminalId) || (row.paneId && workspace.id === row.workspaceId)) return
    const agent = agents.find(({ paneId, name }) => name === row.agentName && workspaceOf(paneId) === workspace.id)
    const panes = agent ? [] : await gateway.listPanes(workspace.id).catch(() => [])
    recoveredPanes.set(row.id, agent?.paneId ?? (panes.length === 1 ? panes[0]!.paneId : null))
  }))
  await Effect.runPromise(store.write((tx) => {
    const { db } = tx
    const now = new Date().toISOString()
    const active = new Set(db.prepare<[], string>("SELECT id FROM herdr_sessions WHERE status = 'active'").pluck().all())
    for (const row of workersInLedger(db)) {
      const workspace = row.ownsWorkspace
        ? ownedWorkspace(row, workspaces, retiredLabels)
        : workspaces.find(({ id }) => id === row.workspaceId)
      // Keep detached linked worktrees in the ledger so they can be removed safely through Git.
      const paneId = recoveredPanes.has(row.id) ? recoveredPanes.get(row.id) ?? null : row.paneId
      const live = agents.find((agent) => agent.paneId === paneId)
      const registered = row.sessionId !== null && active.has(row.sessionId) && row.state !== 'exited'
      const endedBorrowedWorker = !row.ownsWorkspace && !live && row.status !== 'starting' && !isBlockedDispatch(row.lastError)
      if (!registered && (endedBorrowedWorker || (!live && !workspace && (!row.worktreePath || detachedRemoved.has(row.id))))) {
        releaseWorker(tx, row.id, now)
        continue
      }
      const checkoutPath = row.repoRoot ? workspace?.checkoutPath ?? null : null
      if (workspace && (workspace.id !== row.workspaceId || paneId !== row.paneId || (checkoutPath && !row.worktreePath))) {
        db.prepare(`UPDATE herdr_workers SET workspace_id = ?, pane_id = ?, worktree_path = COALESCE(worktree_path, ?), cwd = COALESCE(?, cwd), updated_at = ?
          WHERE id = ?`).run(workspace.id, paneId, checkoutPath, checkoutPath, now, row.id)
        if (checkoutPath && row.sessionId && registered && row.origin === 'damiao') {
          db.prepare(`UPDATE herdr_sessions SET roots_json = (SELECT json_group_array(DISTINCT value)
            FROM (SELECT value FROM json_each(roots_json) UNION ALL SELECT ?)) WHERE id = ?`).run(checkoutPath, row.sessionId)
        }
      }
    }
  }))
}
