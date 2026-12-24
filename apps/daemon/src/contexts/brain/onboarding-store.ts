import {
  ConflictError, type DeclinableCapability, type EventSeq, type IcebreakerErrorCode, type InlineWidgetRef, type MessageId,
  type OnboardingUpdatedSummary, type SkipIcebreakerInput,
} from '@damiao/contracts'
import { Effect } from 'effect'
import type { Connection, SqliteStore, WriteTransaction } from '../../platform/sqlite-store.js'
import type { SyncProactivePi } from '../proactive/delivery.js'

type State = {
  status: OnboardingUpdatedSummary['status']
  state_version: number
  icebreaker_claim_id: MessageId | null
  icebreaker_owner_id: string | null
  icebreaker_attempt: number
  icebreaker_model_version: string | null
  icebreaker_started_at: string | null
  icebreaker_request_dispatched_at: string | null
  icebreaker_deadline_at: string | null
  icebreaker_error_code: IcebreakerErrorCode | null
  icebreaker_error_message: string | null
  icebreaker_message_id: MessageId | null
  icebreaker_sent_at: string | null
  icebreaker_pi_synced_at: string | null
  first_model_ready_at: string | null
  completed_at: string | null
  main_turn_count: number
  persona_configured: number
  orchestration_configured: number
  rail_dismissed: number
  declined_capabilities_json: string
  updated_at: string
  message_seq: EventSeq | null
}

export interface IcebreakerLease {
  claimId: MessageId
  ownerId: string
  revision: string
  deadline: string
}

export function readOnboardingState(db: Connection) {
  return db.prepare<[], State>(`SELECT s.*, m.seq AS message_seq FROM onboarding_state s
    LEFT JOIN messages m ON m.id = s.icebreaker_message_id WHERE s.id = 1`).get()!
}

function decodeDeclinedCapabilities(json: string): readonly DeclinableCapability[] {
  return JSON.parse(json)
}

export function readDeclinedCapabilities(db: Connection) {
  return decodeDeclinedCapabilities(db.prepare<[], State['declined_capabilities_json']>(
    'SELECT declined_capabilities_json FROM onboarding_state WHERE id = 1',
  ).pluck().get()!)
}

export function onboardingSummary(state: State): OnboardingUpdatedSummary {
  return {
    status: state.status, stateVersion: state.state_version, claimId: state.icebreaker_claim_id,
    messageId: state.icebreaker_message_id, messageSeq: state.message_seq,
    error: state.icebreaker_error_code && state.icebreaker_error_message ? {
      code: state.icebreaker_error_code, message: state.icebreaker_error_message,
    } : null,
    railSteps: {
      brainConnected: state.first_model_ready_at !== null,
      personaConfigured: Boolean(state.persona_configured), orchestrationConfigured: Boolean(state.orchestration_configured),
      railDismissed: Boolean(state.rail_dismissed),
    },
    mainTurnCount: state.main_turn_count, declinedCapabilities: decodeDeclinedCapabilities(state.declined_capabilities_json),
  }
}

function publish(tx: WriteTransaction) {
  const summary = onboardingSummary(readOnboardingState(tx.db))
  tx.appendEvent({ type: 'onboarding.updated', entityId: 'onboarding', version: summary.stateVersion, summary })
  return summary
}

export function declineCapability(tx: WriteTransaction, capability: DeclinableCapability) {
  const state = readOnboardingState(tx.db)
  const declined = decodeDeclinedCapabilities(state.declined_capabilities_json)
  if (declined.includes(capability)) return onboardingSummary(state)
  const next = [...new Set([...declined, capability])].sort()
  tx.db.prepare(`UPDATE onboarding_state SET declined_capabilities_json = ?,
    state_version = state_version + 1, updated_at = ? WHERE id = 1`).run(JSON.stringify(next), tx.now)
  return publish(tx)
}
const mainEmpty = `NOT EXISTS (SELECT 1 FROM messages WHERE thread_id IS NULL AND role IN ('user', 'assistant'))`
const ownsLease = `id = 1 AND status = 'icebreaker_generating' AND icebreaker_claim_id = ?
  AND icebreaker_owner_id = ? AND icebreaker_model_version = ?`
const leaseArgs = (lease: IcebreakerLease) => [lease.claimId, lease.ownerId, lease.revision] as const
const conflict = () => new ConflictError({ message: '问候状态已变化，请刷新后再试。' })

export function recoverStaleIcebreakerOnBoot(tx: WriteTransaction) {
  const { changes } = tx.db.prepare(`UPDATE onboarding_state SET
    status = CASE WHEN icebreaker_request_dispatched_at IS NULL THEN 'pending' ELSE 'icebreaker_failed' END,
    icebreaker_error_code = CASE WHEN icebreaker_request_dispatched_at IS NOT NULL THEN 'interrupted' END,
    icebreaker_error_message = CASE WHEN icebreaker_request_dispatched_at IS NOT NULL THEN '上次问候已中断，不会自动重试。' END,
    icebreaker_owner_id = NULL, state_version = state_version + 1, updated_at = ?
    WHERE id = 1 AND status = 'icebreaker_generating'`).run(tx.now)
  if (changes) publish(tx)
}

export function claimIcebreaker(tx: WriteTransaction, lease: IcebreakerLease, version: number, retry: boolean) {
  const { changes } = tx.db.prepare(`UPDATE onboarding_state SET status = 'icebreaker_generating',
    state_version = state_version + 1, icebreaker_claim_id = ?, icebreaker_owner_id = ?,
    icebreaker_attempt = icebreaker_attempt + 1, icebreaker_model_version = ?, icebreaker_started_at = ?,
    icebreaker_request_dispatched_at = NULL, icebreaker_deadline_at = ?, icebreaker_error_code = NULL,
    icebreaker_error_message = NULL, icebreaker_message_id = NULL, icebreaker_sent_at = NULL,
    icebreaker_pi_synced_at = NULL, first_model_ready_at = COALESCE(first_model_ready_at, ?), updated_at = ?
    WHERE id = 1 AND status = ? AND state_version = ? AND ${mainEmpty}`)
    .run(...leaseArgs(lease), tx.now, lease.deadline, tx.now, tx.now, retry ? 'icebreaker_failed' : 'pending', version)
  if (changes !== 1) throw conflict()
  return publish(tx)
}

export function markRequestDispatched(tx: WriteTransaction, lease: IcebreakerLease) {
  return tx.db.prepare(`UPDATE onboarding_state SET icebreaker_request_dispatched_at = ?, updated_at = ?
    WHERE ${ownsLease} AND icebreaker_deadline_at >= ?
    AND icebreaker_request_dispatched_at IS NULL AND ${mainEmpty}`)
    .run(tx.now, tx.now, ...leaseArgs(lease), tx.now).changes === 1
}

const errors: Record<IcebreakerErrorCode, string> = {
  auth_invalid: '模型未接受凭据，请检查密钥或登录状态。',
  rate_limited: '模型暂时限流，可稍后重试或直接提问。',
  timeout: '问候等待超时，可重试或直接提问。',
  network: '未能连接到模型，可重试或直接提问。',
  truncated: '问候超出长度上限，未保留半句。',
  interrupted: '问候已中断，不会自动重试。',
  target_changed: '模型配置或请求目标已变化，未发送问候。',
  model_error: '模型未能完成问候，可重试或直接提问。',
  tool_use: '模型尝试调用工具，未保存问候。',
  deferred: '模型没有即时完成问候，未保存问候。',
  empty: '模型未返回问候正文。',
}

export function failIcebreaker(tx: WriteTransaction, lease: IcebreakerLease, code: IcebreakerErrorCode, detail?: string) {
  const { changes } = tx.db.prepare(`UPDATE onboarding_state SET status = 'icebreaker_failed',
    state_version = state_version + 1, icebreaker_owner_id = NULL,
    icebreaker_error_code = ?, icebreaker_error_message = ?, updated_at = ? WHERE ${ownsLease}`)
    .run(code, detail ?? errors[code], tx.now, ...leaseArgs(lease))
  if (changes) return publish(tx)
}

export function commitIcebreaker(tx: WriteTransaction, lease: IcebreakerLease, content: string, refs: readonly InlineWidgetRef[]) {
  const current = tx.db.prepare<[...ReturnType<typeof leaseArgs>],
    Pick<State, 'icebreaker_deadline_at' | 'icebreaker_request_dispatched_at'>>(
      `SELECT icebreaker_deadline_at, icebreaker_request_dispatched_at FROM onboarding_state WHERE ${ownsLease} AND ${mainEmpty}`,
    ).get(...leaseArgs(lease))
  if (!current) return 'not_owned'
  if (current.icebreaker_deadline_at === null) throw conflict()
  if (current.icebreaker_deadline_at < tx.now) return 'deadline_elapsed'
  if (current.icebreaker_request_dispatched_at === null) return 'not_dispatched'
  const event = tx.appendEvent({
    type: 'message.created', entityId: lease.claimId, version: 1,
    summary: { threadId: null, threadVersion: null, role: 'assistant', preview: content.slice(0, 160), quiet: true,
      purpose: 'onboarding_icebreaker' },
  })
  tx.db.prepare(`INSERT INTO messages (id, seq, thread_id, role, content, refs_json, created_at)
    VALUES (?, ?, NULL, 'assistant', ?, ?, ?)`).run(lease.claimId, event.seq, content, JSON.stringify(refs), event.createdAt)
  const { changes } = tx.db.prepare(`UPDATE onboarding_state SET status = 'icebreaker_sent',
    state_version = state_version + 1, icebreaker_owner_id = NULL, icebreaker_message_id = ?,
    icebreaker_sent_at = ?, updated_at = ? WHERE ${ownsLease}`)
    .run(lease.claimId, tx.now, tx.now, ...leaseArgs(lease))
  if (changes !== 1) throw conflict()
  publish(tx)
  return 'committed'
}

export function skipIcebreaker(tx: WriteTransaction, input?: SkipIcebreakerInput) {
  const state = readOnboardingState(tx.db)
  if (input && (state.state_version !== input.expectedStateVersion || state.icebreaker_claim_id !== input.claimId)) throw conflict()
  if (!['pending', 'icebreaker_generating', 'icebreaker_failed'].includes(state.status)) {
    if (input && state.status !== 'skipped') throw conflict()
    return onboardingSummary(state)
  }
  tx.db.prepare(`UPDATE onboarding_state SET status = 'skipped', state_version = state_version + 1,
    icebreaker_owner_id = NULL, icebreaker_error_code = NULL, icebreaker_error_message = NULL, updated_at = ? WHERE id = 1`)
    .run(tx.now)
  const preemptedOwnerId = state.icebreaker_owner_id
  if (preemptedOwnerId) tx.afterCommit(() => tx.abortIcebreakerOwner(preemptedOwnerId))
  return publish(tx)
}

export function updateOnboardingRail(tx: WriteTransaction, step: 'brain' | 'persona' | 'orchestration' | 'dismiss', publishUnchanged = false) {
  const column = {
    brain: 'first_model_ready_at', persona: 'persona_configured', orchestration: 'orchestration_configured', dismiss: 'rail_dismissed',
  }[step]
  const { changes } = tx.db.prepare(`UPDATE onboarding_state SET ${column} = ?,
    state_version = state_version + 1, updated_at = ? WHERE id = 1 AND ${column} IS ?`)
    .run(step === 'brain' ? tx.now : 1, tx.now, step === 'brain' ? null : 0)
  return changes ? completeRail(tx) : publishUnchanged ? publish(tx) : onboardingSummary(readOnboardingState(tx.db))
}

function completeRail(tx: WriteTransaction) {
  tx.db.prepare(`UPDATE onboarding_state SET status = 'completed', completed_at = ?
    WHERE id = 1 AND status IN ('skipped', 'icebreaker_sent')
    AND (main_turn_count >= 5 OR (first_model_ready_at IS NOT NULL AND persona_configured = 1 AND orchestration_configured = 1))`)
    .run(tx.now)
  return publish(tx)
}

export function countOnboardingTurn(tx: WriteTransaction, userMessageId: MessageId) {
  const { changes } = tx.db.prepare(`UPDATE onboarding_state SET main_turn_count = main_turn_count + 1,
    counted_user_message_ids_json = json_insert(counted_user_message_ids_json, '$[#]', ?),
    state_version = state_version + 1, updated_at = ?
    WHERE id = 1 AND main_turn_count < 5 AND status NOT IN ('completed_legacy', 'completed')
    AND NOT EXISTS (SELECT 1 FROM json_each(counted_user_message_ids_json) WHERE value = ?)`)
    .run(userMessageId, tx.now, userMessageId)
  if (changes) completeRail(tx)
}

export const syncPendingOnboardingMessages = (store: SqliteStore['Service'], sync: SyncProactivePi) => Effect.gen(function* () {
  const pending = yield* store.read((db) => db.prepare<[], Parameters<SyncProactivePi>[0]>(`
    SELECT m.id, m.content, m.created_at AS createdAt FROM onboarding_state s JOIN messages m ON m.id = s.icebreaker_message_id
    WHERE s.id = 1 AND s.icebreaker_pi_synced_at IS NULL`).get())
  if (!pending || !(yield* Effect.tryPromise(() => sync(pending)))) return
  yield* store.write(({ db, now }) => {
    db.prepare(`UPDATE onboarding_state SET icebreaker_pi_synced_at = ? WHERE id = 1
      AND icebreaker_message_id = ? AND icebreaker_pi_synced_at IS NULL`).run(now, pending.id)
  })
})
