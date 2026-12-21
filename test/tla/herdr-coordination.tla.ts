// One active session and one worker. Booleans abstract the queued event batch
// and its epoch fence; one follow-up prompt and one user-reply round are budgeted.
let session: 'active' | 'delivered' | 'stopped' = 'active'
let worker: 'working' | 'needs_input' | 'completed' | 'exited' = 'working'
let turn: 'idle' | 'inference' | 'prompt_ready' | 'prompt_sent' = 'idle'
let currentLease = false
let queued = false
let parked: 'none' | 'worker' | 'session' = 'none'
let paused = false
let failures = 0
let finalReports = 0
let followUpSent = false
let answered = false
let reply: 'none' | 'pending' | 'sent' = 'none'

// apps/daemon/src/contexts/brain/herdr-observer.ts:131-167.
/** @fair */
export function observeWorker(next: 'needs_input' | 'completed') {
  if (session !== 'active' || worker !== 'working') return
  worker = next
  queued = true
}

// apps/daemon/src/contexts/brain/herdr-observer.ts:117-121; herdr-session.ts:102-106.
// Pane loss is optional; observing it queues an exit without clearing a question.
export function paneExit() {
  if (session !== 'active' || worker === 'exited') return
  worker = 'exited'
  queued = true
}

// apps/daemon/src/contexts/brain/herdr-coordinator.ts:141-158,188-211:
// wake/backoff expires, then claim the session lease and snapshot pending events.
/** @fair */
export function claimTurn() {
  if (session !== 'active' || paused || !queued || turn !== 'idle') return
  turn = 'inference'
  currentLease = true
}

// apps/daemon/src/contexts/brain/herdr-coordinator.ts:54-62,441-474: the prompt tool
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

// apps/daemon/src/contexts/brain/herdr-coordinator.ts:512-529,288-318.
/** @fair */
export function askUser() {
  if (!currentLease || turn !== 'inference' || worker !== 'needs_input' || parked !== 'none') return
  parked = 'worker'
  finishTurn()
}

// apps/daemon/src/contexts/brain/herdr-coordinator.ts:319-341,77-87:
// an unsettled/failed turn keeps events queued; the fourth failure parks the session.
export function failTurn() {
  if (!currentLease || turn === 'idle') return
  failures += 1
  if (failures === 4) {
    paused = true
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

// apps/daemon/src/contexts/brain/herdr-coordinator.ts:566-643;
// herdr-session.ts:108-152. Reserve, fence gateway dispatch, then commit the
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
  answered = true
  parked = 'none'
  resume()
}

export function acknowledgeExited() {
  if (session !== 'active' || parked === 'none' || worker !== 'exited' || answered) return
  answered = true
  parked = 'none'
  resume()
}

/** @fair */
export function rejectReplyToClosedPane() {
  if (session === 'active' && reply === 'pending' && worker === 'exited') reply = 'none'
}

// apps/daemon/src/contexts/brain/herdr-observer.ts:131-165: a human can also
// answer at the terminal; observed completion is durable evidence of resolution.
export function answerInTerminal() {
  if (session !== 'active' || worker !== 'needs_input' || parked === 'none' || answered) return
  answered = true
  parked = 'none'
  reply = 'none'
  worker = 'completed'
  queued = true
}

export function continueSession() {
  if (!paused || answered) return
  answered = true
  resume()
}

function resume() {
  if (parked === 'session') parked = 'none'
  paused = false
  failures = 0
  currentLease = false
  reply = 'none'
  queued = true
}

// apps/daemon/src/contexts/brain/herdr-coordinator.ts:531-554: terminal roster
// recheck, final chat message and close are in the same store transaction.
/** @fair */
export function deliverFinal() {
  if (!currentLease || turn !== 'inference' || (worker !== 'completed' && worker !== 'exited') || parked !== 'none') return
  finalReports += 1
  session = 'delivered'
  finishTurn()
}

// apps/daemon/src/contexts/brain/herdr-dispatch.ts:527-541; herdr-session.ts:50-54.
export function stopSession() {
  if (session !== 'active') return
  session = 'stopped'
  paused = false
  failures = 0
  currentLease = false
}

/** @fair */
export function releaseStaleTurn() {
  if (!currentLease && turn !== 'idle') turn = 'idle'
}

/** @fair */
export function finishRefusedPrompt() {
  if ((turn === 'prompt_ready' || turn === 'prompt_sent') && worker === 'exited') turn = 'inference'
}

export const oneFinalReport = () =>
  finalReports <= 1 && (session === 'delivered') === (finalReports === 1) &&
  (session !== 'delivered' || parked === 'none')
export const breakerPauses = () => failures < 4 || (paused && turn === 'idle' && !currentLease)

/** @always */
export const noPromptAfterStop = (before: { session: string; followUpSent: boolean; reply: string }) =>
  before.session !== 'stopped' || (followUpSent === before.followUpSent && (reply !== 'sent' || before.reply === 'sent'))

/** @always */
export const keepParkedQuestion = (before: { parked: string; answered: boolean }) =>
  before.parked === 'none' || parked === before.parked || session === 'stopped' || answered !== before.answered

const terminalOrWaitingForUser = () => session !== 'active' || paused || parked !== 'none'

/** @eventually */
export const reachesTerminalOrUserInput = () => terminalOrWaitingForUser()

/** @leadsTo terminalOrWaitingForUser */
export const everyActiveRoundMakesProgress = () => !terminalOrWaitingForUser()
