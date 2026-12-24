// One decision, two retry IDs plus the initial reservation, two file steps, one
// failed write and one crash. No user choice is fair. Applying work is weakly fair.
type Resolution = 'resume' | 'close'
type Request = 'none' | Resolution
let phase: 'pending' | 'applying' | 'partially_failed' | 'completed' | 'resolved_manual' | 'rejected' | 'superseded' = 'pending'
let decision: 'pending' | 'approved' | 'rejected' = 'pending'
let executionVersion = 0
let step1 = false
let step2 = false
let recorded1 = false
let recorded2 = false
let hitFailure = false
let crashed = false
let expired = false
let authorized = false
let requestA: Request = 'none'
let requestB: Request = 'none'
let audit = false
let staleRetry = false
let replayObserved = false
let replayMatched = false
let replayVersion = 0
let replayCurrent = 0
let invalidOverride = false

// The approval deadline can pass before the first request reaches its transaction.
export function expirePendingDraft() {
  if (phase !== 'pending' || expired) return
  expired = true
}

// decision-execution.ts:answer, atomic global reservation and applying insert.
export function reserveClientRequestAndApplying() {
  if (phase !== 'pending' || expired) return
  authorized = true
  phase = 'applying'
  executionVersion = 1
}

/** @fair */
export function applyFileStep1() {
  // onboarding-proposal-files.ts:apply, rename happens outside the SQLite transaction.
  if (phase !== 'applying' || step1) return
  step1 = true
}

/** @fair */
export function recordFileStep1() {
  // decision-execution.ts:applyAndClose publishes immediately after file apply.
  if (phase !== 'applying' || !step1 || recorded1) return
  recorded1 = true
  executionVersion += 1
}

/** @fair */
export function step2SuccessOrFail(outcome: 'success' | 'io' | 'external_edit') {
  if (phase !== 'applying' || !recorded1 || step2) return
  if (outcome === 'success') step2 = true
  else {
    if (hitFailure) return
    hitFailure = true
    phase = 'partially_failed'
    executionVersion += 1
  }
}

/** @fair */
export function recordFileStep2() {
  if (phase !== 'applying' || !step2 || recorded2) return
  recorded2 = true
  executionVersion += 1
}

export function recoverApplying() {
  // decision-execution.ts:recover + finishApplying classify the durable file facts.
  if (crashed || phase !== 'applying') return
  crashed = true
  recorded1 = step1
  recorded2 = step2
  if (step1 && step2) {
    phase = 'completed'
    decision = 'approved'
  } else phase = 'partially_failed'
  executionVersion += 1
}

export function concurrentRejectOrSupersedeAttempt(action: 'rejected' | 'superseded') {
  // decision-execution.ts:answer and conversation/infra.ts:supersedeProposal.
  if (phase !== 'pending') return
  invalidOverride = authorized
  decision = 'rejected'
  phase = action
}

export function replaySameOrDifferentPayload(id: 'initial' | 'a' | 'b', samePayload: boolean) {
  if (replayObserved || !(id === 'initial' ? authorized : id === 'a' ? requestA !== 'none' : requestB !== 'none')) return
  // checkReplay takes this path before the CAS. A matching request reads the current
  // projection; a different request fails. Neither changes phase nor reservation.
  replayObserved = true
  replayMatched = samePayload
  replayCurrent = executionVersion
  replayVersion = samePayload ? executionVersion : 0
}

export function retryOrManualResolve(id: 'a' | 'b', resolution: Resolution, expected: 1 | 2 | 3 | 4 | 5 | 6) {
  // decision-execution.ts:retry. A miss rolls back BOTH reservation and phase.
  if (id === 'a' ? requestA !== 'none' : requestB !== 'none') return
  if (phase !== 'partially_failed' || expected !== executionVersion) return
  staleRetry = expected !== executionVersion
  if (id === 'a') requestA = resolution
  else requestB = resolution
  executionVersion += 1
  if (resolution === 'resume') phase = 'applying'
  else {
    phase = 'resolved_manual'
    audit = true
    decision = 'approved'
  }
}

/** @fair */
export function commitApproved() {
  // decision-execution.ts:finishApplying verifies every file before close.
  if (phase !== 'applying' || !recorded1 || !recorded2) return
  phase = 'completed'
  decision = 'approved'
  executionVersion += 1
}

/** @invariant */
export const neverRejectedAfterStep1Applied = () => !step1 || decision !== 'rejected'
/** @invariant */
export const neverAuthorizeExpiredDraft = () => !expired || !authorized
/** @invariant */
export const neverSupersededWhileApplyingOrPartial = () => !invalidOverride
/** @invariant */
export const clientRequestIdGlobalIdempotency = () =>
  (authorized || (requestA === 'none' && requestB === 'none'))
  && (!replayObserved || replayVersion === (replayMatched ? replayCurrent : 0))
/** @invariant */
export const retryMustMatchVersion = () => !staleRetry
/** @invariant */
export const approvedImpliesAllStepsVerifiedOrAuditedManualClose = () =>
  decision !== 'approved' || (phase === 'completed' && step1 && step2) || (phase === 'resolved_manual' && audit)
/** @eventually */
export const terminalOrAwaitingUserChoice = () => phase !== 'applying'
/** @leadsTo terminalOrAwaitingUserChoice */
export const applyingSettles = () => phase === 'applying'
