// Two tabs, two attempts, one preemption and one crash. No user click is fair.
// Dispatch checks, terminal response/timeout and a blocked-send exit are weakly fair.
type Tab = 'a' | 'b'
let registeredA = false
let registeredB = false
let status: 'pending' | 'generating' | 'failed' | 'sent' | 'skipped' = 'pending'
let owner: 'none' | Tab = 'none'
let attempt = 0
let dispatched = false
let sent = false
let preempted = false
let crashed = false
let persisted = 0
let messages = 0
let badTargetSend = false
let badPreemptedSend = false
let staleMutation = false

// onboarding-service.ts:start registers the controller before onboarding-store.ts:claimIcebreaker.
export function registerHandle(tab: Tab) {
  if (tab === 'a') registeredA = true
  else registeredB = true
}

export function claimLease(tab: Tab) {
  if (!(tab === 'a' ? registeredA : registeredB) || attempt >= 2 || preempted) return
  if (status !== 'pending' && status !== 'failed') return
  attempt += 1
  owner = tab
  status = 'generating'
  dispatched = false
  sent = false
  if (tab === 'a') registeredA = false
  else registeredB = false
}

/** @fair */
export function markDispatched(tab: Tab) {
  // onboarding-store.ts:markRequestDispatched CAS, immediately before starting the transport.
  if (status !== 'generating' || owner !== tab || dispatched || preempted) return
  dispatched = true
}

export function sendUpstream(targetMatches: boolean) {
  // onboarding-icebreaker.ts:boundFetch. The model overapproximates the same-tick gap.
  if (!dispatched || sent || status !== 'generating' || preempted || !targetMatches) return
  sent = true
  badTargetSend = !targetMatches
  badPreemptedSend = preempted
}

export function mainMessageOrSkipPreempt() {
  // conversation/infra.ts:persistMessage and onboarding-store.ts:skipIcebreaker.
  if (preempted || status === 'sent') return
  preempted = true
  status = 'skipped'
  owner = 'none'
}

/** @fair */
export function commitOrFail(tab: Tab, outcome: 'success' | 'timeout' | 'conflict') {
  // onboarding-store.ts:commitIcebreaker/failIcebreaker: check, insert, CAS or rollback.
  if (status !== 'generating' || owner !== tab) return
  if (outcome === 'timeout' || (outcome === 'success' && !dispatched)) status = 'failed'
  else {
    if (!sent) return
    if (outcome === 'conflict') {
      status = 'failed'
      // Both inserts roll back.
    } else {
      messages += 1
      persisted += 1
      status = 'sent'
    }
  }
  owner = 'none'
}

export function lateStaleCallback(tab: Tab, generation: 1 | 2) {
  // Only a previously issued attempt can deliver a stale callback on the current tab.
  if (generation >= attempt || owner !== tab || status !== 'generating') return
  if (generation !== attempt) return
  staleMutation = true
}

export function crashAndBootRecover(holdsDaemonLock: boolean) {
  // onboarding-store.ts:recoverStaleIcebreakerOnBoot under AgentHomeLock.
  if (!holdsDaemonLock || crashed || status !== 'generating') return
  crashed = true
  owner = 'none'
  status = dispatched ? 'failed' : 'pending'
}

/** @invariant */
export const zeroSendWithoutTargetMatch = () => !badTargetSend
/** @invariant */
export const zeroSendAfterPreDispatchSkip = () => !badPreemptedSend
/** @invariant */
export const atMostOnePersistedIcebreaker = () => persisted <= 1
/** @invariant */
export const noOrphanMessageOnCasMiss = () => messages === persisted
/** @invariant */
export const staleOwnerZeroMutation = () => !staleMutation
/** @eventually */
export const settledState = () => status !== 'generating'
/** @leadsTo settledState */
export const acquiredLeaseSettles = () => status === 'generating'
