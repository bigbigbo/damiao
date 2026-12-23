// One initial feed, one optional later feed outside the first batch, and one optional
// preference change. External work eventually answers or times out; the store progresses.
let head = 1
let consumed = 0
let batch = 0
let preferences = 0
let snapshotPreferences = 0
let phase: 'idle' | 'screening' | 'ready' | 'main' = 'idle'
let answer: 'waiting' | 'noise' | 'pass' | 'failed' = 'waiting'
let stopped = false

export function arrive() {
  if (phase === 'screening' && head === 1) head = 2
}

export function editPreferences() {
  if (!stopped && phase === 'screening' && preferences === 0) preferences = 1
}

// worker.ts: readWakeBatch + beginRun, before starting the external request.
/** @fair */
export function startScreen() {
  if (stopped || phase !== 'idle' || consumed === head) return
  batch = head
  snapshotPreferences = preferences
  answer = 'waiting'
  phase = 'screening'
}

export function decisionArrives(verdict: 'noise' | 'pass') {
  if (!stopped && phase === 'screening') {
    answer = verdict
    phase = 'ready'
  }
}

/** @fair */
export function decisionTimesOut() {
  if (!stopped && phase === 'screening') {
    answer = 'failed'
    phase = 'ready'
  }
}

// worker.ts: withCurrentAuth rechecks the fence; only low scores consume.
// Starting the main ledger row after a pass or failure is in the same store write.
/** @fair */
export function commitScreen() {
  if (stopped || phase !== 'ready') return
  if (snapshotPreferences !== preferences) phase = 'idle'
  else if (answer === 'noise') {
    consumed = batch
    phase = 'idle'
  } else phase = 'main'
}

/** @fair */
export function commitMain() {
  if (!stopped && phase === 'main') {
    consumed = batch
    phase = 'idle'
  }
}

export function stop() {
  if (!stopped) {
    stopped = true
    phase = 'idle'
  }
}

export const boundedCursor = () => consumed <= head

/** @always */
export const justifiedConsumption = (before: {
  consumed: number; batch: number; answer: string; phase: string; stopped: boolean; preferences: number; snapshotPreferences: number
}) => consumed === before.consumed || (!before.stopped && consumed > before.consumed && consumed === before.batch
  && (before.phase === 'main' || (before.phase === 'ready' && before.answer === 'noise'
    && before.preferences === before.snapshotPreferences)))

/** @always */
export const onlyPassOrFailureStartsMain = (before: { phase: string; answer: string }) =>
  phase !== 'main' || before.phase === 'main' || (before.phase === 'ready' && (before.answer === 'pass' || before.answer === 'failed'))

const settledOrStopped = () => stopped || consumed === head

/** @leadsTo settledOrStopped */
export const pendingFeedEventuallySettles = () => !stopped && consumed < head
