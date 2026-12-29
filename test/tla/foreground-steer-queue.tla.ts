// Scope 1 (__main__): A owns scope 1's permit; B and C have registered in FIFO order.
// Scope 2 (side chat): D has registered on its own independent scope permit and runs concurrently with Scope 1.
// One steer request per waiter, including requests carrying the wrong scope.
type State = 'waiting' | 'steering' | 'steered' | 'started' | 'replied'
type PeerState = 'waiting' | 'started' | 'replied'
let b: State = 'waiting'
let c: State = 'waiting'
let d: PeerState = 'waiting'
let triedB = false
let triedC = false
let triedCrossD = false
let crossSteerAccepted = false
let acknowledgedB = false
let acknowledgedC = false
let removedB = false
let removedC = false
let a: 'open' | 'closing' | 'finished' = 'open'
let stopped = false
let proposalClosing = false
let proposalCommitted = false
let permit1: 'A' | 'B' | 'C' | 'idle' = 'A'
let permit2: 'D' | 'idle' = 'idle'
let dRanWhileAOpen = false

// turn-runtime.ts: steerTurn looks up activeScopeRuns.get(scopeKeyFor(message.threadId))
// and revalidates scope + waiting state before invoking the SDK.
export function claim(id: 'B' | 'C', sameScope: boolean) {
  if (!sameScope || a !== 'open' || stopped || permit1 !== 'A') return
  if (id === 'B' && !triedB && b === 'waiting') {
    triedB = true
    b = 'steering'
  }
  if (id === 'C' && !triedC && c === 'waiting') {
    triedC = true
    c = 'steering'
  }
}

// turn-runtime.ts: steering a scope-2 message against scope 1 must be declined
// (scope_mismatch / no_active_turn in scope 2), never targeting scope 1's active run.
export function attemptCrossScopeSteer(callerPassesScope1: boolean) {
  if (triedCrossD || d !== 'waiting') return
  triedCrossD = true
  const scopeMatches = !callerPassesScope1
  const scope2Running = permit2 === 'D'
  if (scopeMatches && scope2Running) crossSteerAccepted = true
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

// turn-runtime.ts: abortTurn({ threadId }) targets only the requested scope.
export function abortScope1() {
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
// saves its trace and lets turn-scheduler.ts release scope 1's permit.
/** @fair */
export function finishA() {
  if (a !== 'closing' || b === 'steering' || c === 'steering'
    || (b === 'steered' && !acknowledgedB) || (c === 'steered' && !acknowledgedC)) return
  if (proposalClosing && !stopped) proposalCommitted = true
  a = 'finished'
  permit1 = 'idle'
}

// The oldest registered waiter's permit in scope 1 can race its cancellation.
/** @fair */
export function takePermit1() {
  if (permit1 !== 'idle') return
  if (!removedB && (b === 'waiting' || b === 'steered')) permit1 = 'B'
  else if (!removedC && (c === 'waiting' || c === 'steered')) permit1 = 'C'
}

// turn-scheduler.ts: scope 2 acquires its own independent permit without waiting for scope 1.
/** @fair */
export function startScope2() {
  if (permit2 !== 'idle' || d !== 'waiting') return
  permit2 = 'D'
  d = 'started'
  if (a === 'open') dRanWhileAOpen = true
}

/** @fair */
export function finishScope2() {
  if (permit2 !== 'D' || d !== 'started') return
  d = 'replied'
  permit2 = 'idle'
}

// turn-runtime.ts: acquiring a permit alone does not grant an independent turn.
/** @fair */
export function checkClaim() {
  if (permit1 === 'B') {
    if (b === 'waiting') b = 'started'
    else if (b === 'steered') permit1 = 'idle'
  } else if (permit1 === 'C') {
    if (c === 'waiting') c = 'started'
    else if (c === 'steered') permit1 = 'idle'
  }
}

/** @fair */
export function reply() {
  if (permit1 === 'B' && b === 'started') {
    b = 'replied'
    removedB = true
    permit1 = 'idle'
  }
  if (permit1 === 'C' && c === 'started') {
    c = 'replied'
    removedC = true
    permit1 = 'idle'
  }
}

export const fifo = () => (c !== 'started' && c !== 'replied') || b === 'replied' || acknowledgedB
export const noDualDelivery = () =>
  (!acknowledgedB || b === 'steered') && (!acknowledgedC || c === 'steered')
export const proposalWaitsForDrain = () => !proposalCommitted || (a === 'finished' && !stopped
  && b !== 'steering' && c !== 'steering' && (b !== 'steered' || acknowledgedB) && (c !== 'steered' || acknowledgedC))
export const noCrossScopeSteer = () => !crossSteerAccepted
export const scope2MatchesPermit = () => (d === 'started') === (permit2 === 'D')

/** @always */
export const acceptedCannotStart = (before: { b: State; c: State }) =>
  (before.b !== 'steered' || b === 'steered') && (before.c !== 'steered' || c === 'steered')

/** @always */
export const noNewClaimsAfterClose = (before: { a: string; stopped: boolean; triedB: boolean; triedC: boolean }) =>
  (before.a === 'open' && !before.stopped) || (triedB === before.triedB && triedC === before.triedC)

/** @always */
export const scope1AbortPreservesScope2 = (before: { d: PeerState; permit2: string; stopped: boolean }) =>
  before.stopped || !stopped || (d === before.d && permit2 === before.permit2)

/** @eventually */
export const allScopesLeaveForeground = () => removedB && removedC && d === 'replied' && (dRanWhileAOpen || a !== 'open')
