// One active session, one tracked worker, and one sibling's temporary parking link. Booleans abstract the queued event batch
// and its epoch fence; bound follow-up prompts, session continuations, and worker replies to one each.
let session: 'active' | 'delivered' | 'stopped' = 'active'
let worker: 'working' | 'needs_input' | 'completed' | 'exited' = 'working'
let turn: 'idle' | 'inference' | 'prompt_ready' | 'prompt_sent' | 'pause_committed' | 'delivery_committed' = 'idle'
let currentLease = false
let queued = false
let parked: 'none' | 'worker' | 'session' | 'legacy' | 'legacy_pause' = 'none'
let siblingParked = false
let paused = false
let failures = 0
let finalReports = 0
let finalJournalSettled = false
let followUpSent = false
let answered = false
let continued = false
let reply: 'none' | 'pending' | 'sent' = 'none'

// apps/daemon/src/contexts/brain/herdr-observer.ts:131-171.
/** @fair */
export function observeWorker(next: 'needs_input' | 'completed') {
  if (session !== 'active' || worker !== 'working') return
  worker = next
  if (parked === 'legacy') parked = next === 'completed' ? 'none' : 'legacy_pause'
  queued = true
}

/** @fair */
export function observeSettledLegacyWorker() {
  if (session !== 'active' || worker !== 'completed' || parked !== 'legacy') return
  parked = 'none'
  queued = true
}

// apps/daemon/src/contexts/brain/herdr-observer.ts:117-121; herdr-session.ts:99-104.
// Pane loss is optional; observing it queues an exit without clearing a genuine question.
export function paneExit() {
  if (session !== 'active' || worker === 'exited') return
  // Preserve the last legacy pause link as a worker question unless already settled.
  if (parked === 'legacy') parked = worker === 'completed' ? 'none' : 'legacy_pause'
  worker = 'exited'
  queued = true
}

// herdr-coordinator.ts:128-149,183-198:
// wake/backoff expires, then claim the session lease and snapshot pending events.
/** @fair */
export function claimTurn() {
  if (session !== 'active' || paused || !queued || turn !== 'idle') return
  turn = 'inference'
  currentLease = true
}

// herdr-worker-io.ts:29-36; herdr-coordinator.ts:473-509: the prompt tool
// journals the action, then starts the gateway call inside the final fence.
export function prepareFollowUp() {
  if (!currentLease || turn !== 'inference' || worker !== 'completed' || parked !== 'none' || followUpSent) return
  turn = 'prompt_ready'
}

/** @fair */
export function dispatchFollowUp() {
  if (!currentLease || turn !== 'prompt_ready' || worker === 'exited') return
  followUpSent = true
  turn = 'prompt_sent'
}

/** @fair */
export function confirmFollowUp() {
  if (!currentLease || turn !== 'prompt_sent' || worker === 'exited') return
  worker = 'working'
  finishTurn()
}

// herdr-coordinator.ts:296-326,546-565.
/** @fair */
export function askUser() {
  if (!currentLease || turn !== 'inference' || worker !== 'needs_input' || parked !== 'none') return
  parked = 'worker'
  finishTurn()
}

// herdr-coordinator.ts:546-565:
// Session decisions pause without linking a question to a worker. Also explore
// previously persisted last-turn escalations, mislabeled as worker questions.
export function pauseForDecision(legacy: boolean) {
  if (!currentLease || turn !== 'inference' || continued) return
  if (legacy) {
    if (parked !== 'none' || worker === 'exited') return
    if (worker === 'needs_input') {
      parked = 'legacy_pause'
      siblingParked = true
    } else parked = 'legacy'
  }
  paused = true
  if (legacy) finishTurn()
  else turn = 'pause_committed'
}

// herdr-coordinator.ts:296-326,347-360: settlement consumes events on success; the failure
// transaction skips the breaker for a paused, still-current lease.
/** @fair */
export function finishPausedTurn(failed: boolean) {
  if (!currentLease || turn !== 'pause_committed') return
  if (failed) {
    turn = 'idle'
    currentLease = false
  } else finishTurn()
}

// herdr-coordinator.ts:65-74,347-360:
// an unsettled/failed turn keeps events queued; the fourth failure parks the session.
export function failTurn(siblingBlocked: boolean) {
  if (!currentLease || turn === 'idle' || turn === 'pause_committed') return
  failures += 1
  if (failures === 4) {
    paused = true
    siblingParked = siblingBlocked
    if (parked === 'none' && worker === 'needs_input') parked = 'session'
  }
  turn = 'idle'
  currentLease = false
}

function finishTurn() {
  queued = false
  failures = 0
  turn = 'idle'
  currentLease = false
}

// herdr-reply.ts:58-98;
// herdr-session.ts:106-157. Reserve, fence gateway dispatch, then commit the
// confirmed reply, which invalidates an in-flight turn by changing the epoch.
export function beginReply() {
  if (session === 'active' && parked !== 'none' && !answered && reply === 'none' && worker !== 'exited') reply = 'pending'
}

/** @fair */
export function dispatchReply() {
  if (session === 'active' && parked !== 'none' && worker !== 'exited' && reply === 'pending') reply = 'sent'
}

/** @fair */
export function commitReply() {
  if (session !== 'active' || parked === 'none' || reply !== 'sent') return
  if (worker !== 'exited') worker = 'working'
  finishWorkerReply()
}

export function acknowledgeExited() {
  if (session !== 'active' || parked === 'none' || worker !== 'exited' || answered) return
  finishWorkerReply()
}

function finishWorkerReply() {
  const answersPause = paused && (parked === 'session' || parked === 'legacy' || parked === 'legacy_pause')
  answered = true
  parked = 'none'
  if (answersPause) clearSessionPause()
  invalidateTurnForReply()
}

/** @fair */
export function rejectReplyToClosedPane() {
  if (session === 'active' && reply === 'pending' && worker === 'exited') reply = 'none'
}

// apps/daemon/src/contexts/brain/herdr-observer.ts:131-171: a human can also
// answer at the terminal; observed completion is durable evidence of resolution.
export function answerInTerminal() {
  if (session !== 'active' || worker !== 'needs_input' || parked === 'none' || answered) return
  answered = true
  parked = 'none'
  reply = 'none'
  worker = 'completed'
  queued = true
}

// apps/daemon/src/contexts/brain/herdr-session.ts:122-157.
export function continueSession() {
  if (session !== 'active' || !paused || continued) return
  continued = true
  clearSessionPause()
  invalidateTurnForReply()
}

function clearSessionPause() {
  if (parked === 'session' || parked === 'legacy') parked = 'none'
  if (parked === 'legacy_pause') parked = 'worker'
  siblingParked = false
  paused = false
}

function invalidateTurnForReply() {
  failures = 0
  currentLease = false
  reply = 'none'
  queued = true
}

// herdr-coordinator.ts:566-593: deliver_final commits the message, consumes events and
// closes the lease together. A stale busy listing matters only for non-exited workers.
/** @fair */
export function deliverFinal(staleBusyListing: boolean) {
  if (!currentLease || turn !== 'inference' || (worker !== 'completed' && worker !== 'exited') || parked !== 'none' || siblingParked) return
  if (staleBusyListing && worker !== 'exited') return
  finalReports += 1
  session = 'delivered'
  queued = false
  failures = 0
  currentLease = false
  turn = 'delivery_committed'
}

// pi-session.ts terminates the SDK turn on the committed result. Whether the
// inference bridge returns or throws while unwinding, attempt() journals settlement.
/** @fair */
export function finishDelivery() {
  if (turn !== 'delivery_committed') return
  finalJournalSettled = true
  finishTurn()
}

// apps/daemon/src/contexts/brain/herdr-dispatch.ts:527-541; herdr-session.ts:48-52.
export function stopSession() {
  if (session !== 'active') return
  session = 'stopped'
  paused = false
  failures = 0
  currentLease = false
}

/** @fair */
export function releaseStaleTurn() {
  if (!currentLease && turn !== 'idle' && turn !== 'delivery_committed') turn = 'idle'
}

/** @fair */
export function finishRefusedPrompt() {
  if ((turn === 'prompt_ready' || turn === 'prompt_sent') && worker === 'exited') turn = 'inference'
}

export const oneFinalReport = () =>
  finalReports <= 1 && (session === 'delivered') === (finalReports === 1) &&
  (session !== 'delivered' || (parked === 'none' && !siblingParked))
export const committedDeliveryNeverRetries = () =>
  session !== 'delivered' || (!queued && !currentLease && failures === 0 && (finalJournalSettled || turn === 'delivery_committed'))
export const breakerPauses = () => failures < 4 || (paused && turn === 'idle' && !currentLease)
export const noStaleParkingAfterResume = () =>
  session !== 'active' || paused || (parked !== 'session' && parked !== 'legacy' && !siblingParked)

/** @always */
export const noPromptAfterStop = (before: { session: string; followUpSent: boolean; reply: string }) =>
  before.session !== 'stopped' || (followUpSent === before.followUpSent && (reply !== 'sent' || before.reply === 'sent'))

/** @always */
export const keepParkedQuestion = (before: { parked: string; answered: boolean }) =>
  (before.parked !== 'worker' && before.parked !== 'legacy_pause') ||
  parked === 'worker' || parked === 'legacy_pause' || session === 'stopped' || answered !== before.answered

/** @always */
export const independentReplyKeepsPause = (before: { paused: boolean; parked: string; answered: boolean }) =>
  !before.paused || before.parked !== 'worker' || before.answered === answered || paused

/** @always */
export const committedPauseDoesNotBurnRetries = (before: { turn: string; failures: number }) =>
  before.turn !== 'pause_committed' || failures <= before.failures

const terminalOrWaitingForUser = () => session !== 'active' || paused || parked !== 'none'

/** @eventually */
export const reachesTerminalOrUserInput = () => terminalOrWaitingForUser()

const deliveryJournaled = () => finalJournalSettled

/** @leadsTo deliveryJournaled */
export const postedDeliverySettles = () => turn === 'delivery_committed'

/** @leadsTo terminalOrWaitingForUser */
export const everyActiveRoundMakesProgress = () => !terminalOrWaitingForUser()
