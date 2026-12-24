// A owns the foreground permit; B and C have registered in FIFO order.
// One request per waiter, including requests from the wrong conversation.
type State = 'waiting' | 'steering' | 'steered' | 'started' | 'replied'
let b: State = 'waiting'
let c: State = 'waiting'
let triedB = false
let triedC = false
let acknowledgedB = false
let acknowledgedC = false
let removedB = false
let removedC = false
let a: 'open' | 'closing' | 'finished' = 'open'
let stopped = false
let proposalClosing = false
let proposalCommitted = false
let permit: 'A' | 'B' | 'C' | 'idle' = 'A'

// turn-runtime.ts: steerTurn revalidates the scope and waiting state before
// invoking the SDK. It doesn't unregister a claim until the outcome is known.
export function claim(id: 'B' | 'C', sameScope: boolean) {
  if (!sameScope || a !== 'open' || stopped || permit !== 'A') return
  if (id === 'B' && !triedB && b === 'waiting') {
    triedB = true
    b = 'steering'
  }
  if (id === 'C' && !triedC && c === 'waiting') {
    triedC = true
    c = 'steering'
  }
}

// pi-inference.ts: the Agent's message_start, not SDK enqueue, confirms delivery.
// A confirmation can still settle the claim after the target begins closing.
export function sdkAccept(id: 'B' | 'C') {
  if (proposalClosing) return
  if (id === 'B' && b === 'steering') b = 'steered'
  if (id === 'C' && c === 'steering') c = 'steered'
}

// A false result or rejection rolls back without moving the semaphore waiter.
/** @fair */
export function sdkRejectB() {
  if (b === 'steering') b = 'waiting'
}

/** @fair */
export function sdkRejectC() {
  if (c === 'steering') c = 'waiting'
}

// Acknowledge and then wake the queued fiber. The active target may finish
// after acknowledgement but before the canceled waiter leaves foreground.
/** @fair */
export function acknowledge() {
  if (b === 'steered') acknowledgedB = true
  if (c === 'steered') acknowledgedC = true
}

/** @fair */
export function wakeWaiters() {
  if (acknowledgedB) removedB = true
  if (acknowledgedC) removedC = true
}

export function abort() {
  if (a !== 'finished') stopped = true
}

// turn-runtime.ts: commitProposal closes admission and pi-inference.ts
// declines undelivered steers. Already consumed steers still need an ACK.
export function beginProposal() {
  if (a !== 'open' || stopped) return
  a = 'closing'
  proposalClosing = true
}

/** @fair */
export function beginFinish() {
  if (a === 'open') a = 'closing'
}

// turn-runtime.ts: closeSteering drains each in-flight outcome before A
// saves its trace and lets turn-scheduler.ts release the foreground permit.
/** @fair */
export function finishA() {
  if (a !== 'closing' || b === 'steering' || c === 'steering'
    || (b === 'steered' && !acknowledgedB) || (c === 'steered' && !acknowledgedC)) return
  if (proposalClosing && !stopped) proposalCommitted = true
  a = 'finished'
  permit = 'idle'
}

// The oldest registered waiter's permit can race its cancellation.
/** @fair */
export function takePermit() {
  if (permit !== 'idle') return
  if (!removedB && (b === 'waiting' || b === 'steered')) permit = 'B'
  else if (!removedC && (c === 'waiting' || c === 'steered')) permit = 'C'
}

// turn-runtime.ts: acquiring a permit alone does not grant an independent turn.
/** @fair */
export function checkClaim() {
  if (permit === 'B') {
    if (b === 'waiting') b = 'started'
    else if (b === 'steered') permit = 'idle'
  } else if (permit === 'C') {
    if (c === 'waiting') c = 'started'
    else if (c === 'steered') permit = 'idle'
  }
}

/** @fair */
export function reply() {
  if (permit === 'B' && b === 'started') {
    b = 'replied'
    removedB = true
    permit = 'idle'
  }
  if (permit === 'C' && c === 'started') {
    c = 'replied'
    removedC = true
    permit = 'idle'
  }
}

export const fifo = () => (c !== 'started' && c !== 'replied') || b === 'replied' || acknowledgedB
export const noDualDelivery = () =>
  (!acknowledgedB || b === 'steered') && (!acknowledgedC || c === 'steered')
export const proposalWaitsForDrain = () => !proposalCommitted || (a === 'finished' && !stopped
  && b !== 'steering' && c !== 'steering' && (b !== 'steered' || acknowledgedB) && (c !== 'steered' || acknowledgedC))

/** @always */
export const acceptedCannotStart = (before: { b: State; c: State }) =>
  (before.b !== 'steered' || b === 'steered') && (before.c !== 'steered' || c === 'steered')

/** @always */
export const noNewClaimsAfterClose = (before: { a: string; stopped: boolean; triedB: boolean; triedC: boolean }) =>
  (before.a === 'open' && !before.stopped) || (triedB === before.triedB && triedC === before.triedC)

/** @eventually */
export const bothWaitersLeaveForeground = () => removedB && removedC
