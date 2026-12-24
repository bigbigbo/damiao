import { isDeepStrictEqual } from 'node:util'
import {
  AgentHomeUnavailable, ConflictError, DecisionId, OnboardingDecisionKind, OrchestrationSetupAnswer,
  OrchestrationSetupProposal, ProfileUpdateAnswer, ProfileUpdateProposal, ValidationError,
  type AnswerDecision, type ClientRequestId, type Decision, type DecisionExecutionOutcome, type DecisionExecutionStepSummary,
  type JsonValue, type RetryDecisionExecutionInput,
} from '@damiao/contracts'
import { Context, Effect, Layer, Random, Schema } from 'effect'
import { AgentHomeConfigLock } from '../../platform/agent-home-config-lock.js'
import { DaemonConfig } from '../../platform/config.js'
import { SqliteStore, type Connection, type WriteTransaction } from '../../platform/sqlite-store.js'
import { getDecision } from '../conversation/decision-projection.js'
import { CapabilitySettings } from './capabilities.js'
import { makeOnboardingProposalFiles, normalizeProfileDraft, stepLabel, type FileTarget } from './onboarding-proposal-files.js'
import { updateOnboardingRail } from './onboarding-store.js'

type Files = ReturnType<typeof makeOnboardingProposalFiles>
type Execution = {
  decision_version: number
  kind: OnboardingDecisionKind
  targets_json: string
  frozen_answer_json: string
  authorized_at: string
}

const execution = (db: Connection, id: DecisionId) =>
  db.prepare<[DecisionId], Execution>(`SELECT decision_version, kind, targets_json, frozen_answer_json, authorized_at
    FROM decision_executions WHERE decision_id = ?`).get(id)

const conflict = (decision: Decision) => new ConflictError({
  code: 'execution_conflict', message: '决策或执行阶段已更新，请查看最新状态。', decision,
})
const strict = { onExcessProperty: 'error' } as const
const orchestrationAnswer = Schema.decodeUnknownOption(OrchestrationSetupAnswer, strict)
const profileAnswer = Schema.decodeUnknownOption(ProfileUpdateAnswer, strict)
const profileProposal = Schema.decodeUnknownOption(ProfileUpdateProposal)
const orchestrationProposal = Schema.decodeUnknownOption(OrchestrationSetupProposal)

function checkReplay(db: Connection, requestId: ClientRequestId, operation: string, request: JsonValue) {
  const saved = db.prepare<[ClientRequestId], { operation: string; request_json: string; decision_id: DecisionId | null }>(`
    SELECT r.operation, r.request_json, m.decision_id FROM client_requests r
    LEFT JOIN decision_execution_requests m ON r.id = m.client_request_id WHERE r.id = ?
  `).get(requestId)
  if (!saved) return undefined
  if (saved.operation !== operation || !isDeepStrictEqual(JSON.parse(saved.request_json), request)) {
    throw new ConflictError({ message: 'clientRequestId already belongs to another command' })
  }
  if (!saved.decision_id) throw new Error('Onboarding decision request has no decision mapping')
  return getDecision(db, saved.decision_id)
}

function reserve(tx: WriteTransaction, requestId: ClientRequestId, operation: string, request: JsonValue) {
  tx.db.prepare("INSERT INTO client_requests (id, operation, request_json, response_json) VALUES (?, ?, ?, 'null')")
    .run(requestId, operation, JSON.stringify(request))
}

function mapRequest(tx: WriteTransaction, requestId: ClientRequestId, decisionId: DecisionId) {
  tx.db.prepare('INSERT INTO decision_execution_requests (client_request_id, decision_id) VALUES (?, ?)').run(requestId, decisionId)
}

function publishExecution(tx: WriteTransaction, id: DecisionId) {
  const decision = getDecision(tx.db, id)
  const view = decision.execution!
  tx.appendEvent({
    type: 'decision.execution_updated', entityId: id, version: view.executionVersion,
    summary: { kind: decision.kind, threadId: decision.threadId, execution: view },
  })
  return decision
}

function publishAnswer(tx: WriteTransaction, decision: Decision, outcome?: DecisionExecutionOutcome) {
  tx.appendEvent({
    type: 'decision.answered', entityId: decision.id, version: decision.version,
    summary: { kind: decision.kind, status: decision.status, threadId: decision.threadId, ...(outcome && { outcome }) },
  })
}

function markStep(
  stepKey: FileTarget['stepKey'], status: DecisionExecutionStepSummary['status'], now: string, previous?: DecisionExecutionStepSummary,
): DecisionExecutionStepSummary {
  return {
    stepKey, label: stepLabel(stepKey), status,
    appliedAt: status === 'applied' ? previous?.appliedAt ?? now : null,
    error: status === 'failed_conflict' ? '文件已在其他地方修改。'
      : status === 'failed_io' ? '无法写入或验证文件，请检查文件权限和可用空间。' : null,
  }
}

function classify(files: Files, file: FileTarget): DecisionExecutionStepSummary['status'] {
  try { return files.fact(file) } catch { return 'failed_io' }
}

function inspect(tx: WriteTransaction, decision: Decision, files: Files, targets: readonly FileTarget[]) {
  return targets.map((file) => markStep(file.stepKey, classify(files, file), tx.now,
    decision.execution?.steps.find((step) => step.stepKey === file.stepKey)))
}

function advance(
  tx: WriteTransaction, id: DecisionId, phase: 'applying' | 'partially_failed',
  steps: readonly DecisionExecutionStepSummary[], lastError = steps.find((step) => step.error)?.error ?? null,
) {
  tx.db.prepare(`UPDATE decision_executions SET phase = ?, execution_version = execution_version + 1,
    steps_summary_json = ?, last_error = ?, updated_at = ? WHERE decision_id = ? AND phase = 'applying'`)
    .run(phase, JSON.stringify(steps), lastError, tx.now, id)
  return publishExecution(tx, id)
}

function close(
  tx: WriteTransaction, id: DecisionId, row: Execution, outcome: DecisionExecutionOutcome, steps: readonly DecisionExecutionStepSummary[],
) {
  const appliedSteps = steps.filter((step) => step.status === 'applied').map(({ stepKey }) => stepKey)
  const skippedSteps = steps.filter((step) => step.status !== 'applied').map(({ stepKey }) => stepKey)
  const completed = outcome === 'completed'
  const answer = completed
    ? { outcome, appliedSteps, completedAt: tx.now, confirmed: JSON.parse(row.frozen_answer_json) }
    : { outcome, appliedSteps, skippedSteps, closedAt: tx.now }
  const { changes } = tx.db.prepare(`UPDATE decisions SET status = 'approved', version = version + 1, answer_json = ?
    WHERE id = ? AND status = 'pending' AND version = ?`).run(JSON.stringify(answer), id, row.decision_version)
  if (changes !== 1) throw conflict(getDecision(tx.db, id))
  if (completed) {
    tx.db.prepare(`UPDATE decision_executions SET phase = 'completed', execution_version = execution_version + 1,
      steps_summary_json = ?, updated_at = ?, last_error = NULL WHERE decision_id = ? AND phase = 'applying'`)
      .run(JSON.stringify(steps), tx.now, id)
  } else {
    tx.db.prepare('UPDATE decision_executions SET steps_summary_json = ? WHERE decision_id = ?')
      .run(JSON.stringify(steps), id)
  }
  const decision = publishExecution(tx, id)
  publishAnswer(tx, decision, outcome)
  tx.db.prepare(`UPDATE client_requests SET response_json = ? WHERE id IN
    (SELECT client_request_id FROM decision_execution_requests WHERE decision_id = ?)`).run(JSON.stringify(decision), id)
  if (completed) {
    if (row.kind === 'profile_update') {
      tx.appendEvent({ type: 'soul.updated', entityId: id, version: decision.version, summary: null })
    }
    const step = row.kind === 'profile_update' ? 'persona' : 'orchestration'
    updateOnboardingRail(tx, step, true)
  }
  return decision
}

function finishApplying(tx: WriteTransaction, id: DecisionId, files: Files, failure?: DecisionExecutionStepSummary) {
  const row = execution(tx.db, id)!
  const decision = getDecision(tx.db, id)
  const targets: FileTarget[] = JSON.parse(row.targets_json)
  const steps = inspect(tx, decision, files, targets).map((step) =>
    failure && step.stepKey === failure.stepKey && step.status === 'pending' ? failure : step)
  return !failure && steps.every((step) => step.status === 'applied')
    ? close(tx, id, row, 'completed', steps)
    : advance(tx, id, 'partially_failed', steps, failure?.error ?? undefined)
}

function prepareTargets(files: Files, decision: Decision, answer: JsonValue) {
  if (decision.kind === 'profile_update') {
    const proposal = profileProposal(decision.proposal)
    if (proposal._tag === 'None') throw new ValidationError({ message: '性格草稿格式无效。' })
    if (answer !== null) {
      const submitted = profileAnswer(answer)
      if (submitted._tag === 'None' || !isDeepStrictEqual(submitted.value, proposal.value.draft)) {
        throw new ValidationError({ message: '确认时不能修改草稿；请在对话中微调并生成新版本。' })
      }
    }
    return { targets: files.profileTargets(proposal.value), frozenAnswer: proposal.value.draft }
  }
  const proposal = orchestrationProposal(decision.proposal)
  const submitted = orchestrationAnswer(answer)
  if (proposal._tag === 'None' || submitted._tag === 'None') {
    throw new ValidationError({ message: '请选择仅保存规则或保存并启用技能。' })
  }
  return { targets: files.orchestrationTargets(proposal.value, submitted.value.enableHerdr), frozenAnswer: submitted.value }
}

export function makeDecisionExecution(store: SqliteStore['Service'], lock: AgentHomeConfigLock['Service'], files: Files) {
  function applyAndClose(id: DecisionId, targets: readonly FileTarget[]) {
    return Effect.gen(function* () {
      const started = yield* store.read((db) => getDecision(db, id))
      for (const file of targets) {
        if (started.execution?.steps.some((step) => step.stepKey === file.stepKey && step.status === 'applied')) continue
        const nonce = `${yield* Random.nextInt}-${yield* Random.nextInt}`
        const result = yield* Effect.sync(() => {
          try {
            return files.apply(id, file, nonce) ? 'applied' as const : 'failed_conflict' as const
          } catch (error) {
            return error instanceof AgentHomeUnavailable ? error : 'failed_io' as const
          }
        })
        if (result instanceof AgentHomeUnavailable) return yield* result
        if (result !== 'applied') return yield* store.write((tx) =>
          finishApplying(tx, id, files, markStep(file.stepKey, result, tx.now)))
        yield* store.write((tx) => {
          const steps = getDecision(tx.db, id).execution!.steps.map((step) =>
            step.stepKey === file.stepKey ? markStep(file.stepKey, 'applied', tx.now, step) : step)
          advance(tx, id, 'applying', steps)
        })
      }
      return yield* store.write((tx) => finishApplying(tx, id, files))
    })
  }

  function answer(id: DecisionId, input: AnswerDecision) {
    const operation = `decision.answer:${id}`
    const { clientRequestId, expectedVersion, status } = input
    return lock.withLock(Effect.gen(function* () {
      const staged = yield* store.write((tx) => {
        const decision = getDecision(tx.db, id)
        const fields = decision.kind === 'profile_update' ? profileAnswer(input.answer) : undefined
        const request = {
          decisionId: id, expectedVersion, status,
          answer: fields?._tag === 'Some' ? normalizeProfileDraft(fields.value) : input.answer ?? null,
        }
        const replay = checkReplay(tx.db, clientRequestId, operation, request)
        if (replay) return { decision: replay }
        if (!Schema.is(OnboardingDecisionKind)(decision.kind) || decision.threadId !== null) {
          throw new ValidationError({ message: '不是主对话的上手草稿。' })
        }
        if (decision.execution || decision.status !== 'pending' || decision.version !== expectedVersion) {
          throw conflict(decision)
        }
        if (status === 'rejected') {
          reserve(tx, clientRequestId, operation, request)
          mapRequest(tx, clientRequestId, id)
          tx.db.prepare("UPDATE decisions SET status = 'rejected', version = version + 1, answer_json = 'null' WHERE id = ?").run(id)
          const rejected = getDecision(tx.db, id)
          tx.db.prepare('UPDATE client_requests SET response_json = ? WHERE id = ?').run(JSON.stringify(rejected), clientRequestId)
          publishAnswer(tx, rejected)
          return { decision: rejected }
        }
        if (decision.expiresAt !== null && Date.parse(decision.expiresAt) <= Date.parse(tx.now)) {
          throw conflict(decision)
        }
        if (tx.db.prepare(`SELECT 1 FROM decision_executions
            WHERE kind = ? AND phase IN ('applying', 'partially_failed')`).get(decision.kind)) {
          throw conflict(decision)
        }
        const { targets, frozenAnswer } = prepareTargets(files, decision, request.answer)
        reserve(tx, clientRequestId, operation, request)
        tx.db.prepare(`INSERT INTO decision_executions (decision_id, decision_version, active_request_id, kind, phase,
          frozen_answer_json, targets_json, steps_summary_json, authorized_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'applying', ?, ?, ?, ?, ?, ?)`).run(
          id, decision.version, clientRequestId, decision.kind, JSON.stringify(frozenAnswer), JSON.stringify(targets),
          JSON.stringify(targets.map(({ stepKey }) => markStep(stepKey, 'pending', tx.now))), tx.now, tx.now, tx.now,
        )
        mapRequest(tx, clientRequestId, id)
        publishExecution(tx, id)
        return { targets }
      })
      return staged.targets ? yield* applyAndClose(id, staged.targets) : staged.decision
    }).pipe(Effect.uninterruptible))
  }

  function retry(id: DecisionId, { clientRequestId, expectedExecutionVersion, resolution }: RetryDecisionExecutionInput) {
    const operation = `decision.execution.retry:${id}`
    const request = { decisionId: id, expectedExecutionVersion, resolution }
    return lock.withLock(Effect.gen(function* () {
      const staged = yield* store.write((tx) => {
        const replay = checkReplay(tx.db, clientRequestId, operation, request)
        if (replay) return { decision: replay }
        const decision = getDecision(tx.db, id)
        const manual = resolution === 'accept_partial_and_close'
        reserve(tx, clientRequestId, operation, request)
        const { changes } = tx.db.prepare(`UPDATE decision_executions SET phase = ?,
          execution_version = execution_version + 1, active_request_id = ?, updated_at = ?, last_error = NULL
          WHERE decision_id = ? AND phase = 'partially_failed' AND execution_version = ?`)
          .run(manual ? 'resolved_manual' : 'applying', clientRequestId, tx.now, id, expectedExecutionVersion)
        if (changes !== 1) throw conflict(decision)
        mapRequest(tx, clientRequestId, id)
        const row = execution(tx.db, id)!
        const authorizedAt = Date.parse(row.authorized_at)
        if (!Number.isFinite(authorizedAt) || (decision.expiresAt !== null && authorizedAt > Date.parse(decision.expiresAt))) {
          throw conflict(decision)
        }
        const targets: FileTarget[] = JSON.parse(row.targets_json)
        if (manual) return { decision: close(tx, id, row, 'partial_manual_close', inspect(tx, decision, files, targets)) }
        publishExecution(tx, id)
        return { targets }
      })
      return staged.targets ? yield* applyAndClose(id, staged.targets) : staged.decision
    }).pipe(Effect.uninterruptible))
  }

  const recover = lock.withLock(Effect.gen(function* () {
    const rows = yield* store.read((db) => db.prepare<[], { decision_id: string }>(
      "SELECT decision_id FROM decision_executions WHERE phase = 'applying' ORDER BY created_at, decision_id",
    ).all())
    for (const { decision_id } of rows) yield* store.write((tx) => finishApplying(tx, DecisionId.make(decision_id), files))
  }))
  return { answer, retry, recover }
}

export class DecisionExecutionService extends Context.Service<DecisionExecutionService, ReturnType<typeof makeDecisionExecution>>()(
  '@damiao/daemon/DecisionExecutionService',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const store = yield* SqliteStore
    const lock = yield* AgentHomeConfigLock
    const { directory, home, piAgentDir } = yield* DaemonConfig
    const service = makeDecisionExecution(store, lock, makeOnboardingProposalFiles(directory, new CapabilitySettings(directory, home, piAgentDir), lock))
    yield* service.recover
    return service
  }))
}
