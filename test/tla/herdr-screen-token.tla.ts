// One worker, two attempts at the same confirmation, two screen hashes and
// stage 0 (unknown), 1 or 2. No fairness assumption for the safety checks.
type Phase = 'idle' | 'reading' | 'captured' | 'checking' | 'compared' | 'verified' | 'pending' | 'sent' | 'done'
let phase: Phase = 'idle'
let second = false
let stopped = false
let stage = 0
let screen = false
let observed = 0
let original = 0
let gate = false
let readStage = 0
let readScreen = false
let stale = false
let journal: 'empty' | 'pending' | 'sent' = 'empty'
let savedStage = 0
let savedScreen = false
let replay = false
let sends = 0

// herdr-gateway.ts:88-96,265-270. A new question need not advance the stage.
export function advance() {
  if (stage < 2) stage += 1
}

export function nextQuestion() {
  screen = true
}

// herdr-observer.ts:158-168. The ledger can lag a live observation.
export function observe() {
  observed = stage
}

// herdr-worker-io.ts:111-120. A failed reread leaves no registered token.
export function startRead() {
  if (stopped || phase !== 'idle') return
  gate = false
  readStage = stage
  phase = 'reading'
}

export function capture() {
  if (phase !== 'reading') return
  readScreen = screen
  phase = 'captured'
}

export function finishRead(failed: boolean) {
  if (phase !== 'captured') return
  gate = !failed && readStage === stage
  phase = 'idle'
}

// herdr-coordinator.ts:437-446. The caller may supply either hash, even without a read.
export function answer(token: boolean) {
  if (phase !== 'idle' || stopped || !gate || readStage !== stage || token !== readScreen) return
  original = observed
  phase = 'checking'
}

export function compareScreen() {
  if (phase !== 'checking' || readScreen !== screen) return
  phase = 'compared'
}

export function recheck() {
  if (phase !== 'compared' || stage !== readStage) return
  phase = 'verified'
}

const conflict = () => observed !== original && observed !== readStage

// herdr-coordinator.ts:447-482. One transaction checks prior intent and reserves input.
// Across batches, pending with unknown stage also blocks the first known observation.
export function reserve() {
  if (phase !== 'verified' || stopped || conflict()) return
  if (journal !== 'empty' && savedScreen === readScreen &&
    (savedStage === readStage || (journal === 'pending' && savedStage === 0))) return
  replay = savedScreen === readScreen && ((journal !== 'empty' && savedStage === readStage) ||
    (journal === 'pending' && savedStage === 0))
  savedStage = readStage
  savedScreen = readScreen
  journal = 'pending'
  phase = 'pending'
}

// herdr-worker-io.ts:32-39 and herdr-coordinator.ts:378-379,504-507.
// The gateway can drift after the last live check. Only observed conflicts are fenced.
export function dispatch() {
  if (phase !== 'pending' || stopped || conflict()) return
  stale = !gate || observed !== original && observed !== savedStage
  sends += 1
  phase = 'sent'
}

export function acknowledge() {
  if (phase !== 'sent') return
  journal = 'sent'
  phase = 'done'
}

// herdr-coordinator.ts:183-203,259-263. Restart may lose either side of the ACK.
// herdr-session.ts:107-120. Only a worker reply grants a new authorization boundary.
export function restart(workerReply: boolean) {
  if (second || stopped) return
  second = true
  phase = 'idle'
  gate = false
  if (workerReply) journal = 'empty'
}

export function stop() {
  stopped = true
}

export const noRepeatedReservation = () => !replay
export const onlyRegisteredCurrentEvidence = () => !stale

/** @always */
export const noSendAfterStop = (before: { stopped: boolean; sends: number }) =>
  !before.stopped || sends === before.sends
