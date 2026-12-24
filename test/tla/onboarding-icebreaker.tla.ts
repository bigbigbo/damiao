// Two tabs, two attempts, one auth resolution per attempt, one preemption and one crash.
// Dispatch checks and settlement are weakly fair; user clicks, refresh/drift and crash are optional.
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
let auth: 'unresolved' | 'unchanged' | 'owned_refresh' | 'external_edit' = 'unresolved'
let routeMatches = false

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
  auth = 'unresolved'
  routeMatches = false
  if (tab === 'a') registeredA = false
  else registeredB = false
}

export function resolveAuth(tab: Tab, credential: 'unchanged' | 'owned_refresh' | 'external_edit', sameRoute: boolean) {
  // pi-model-runtime.ts:trackStreamAuthRefresh and onboarding-icebreaker.ts:previewIcebreakerTarget.
  if (status !== 'generating' || owner !== tab || auth !== 'unresolved') return
  auth = credential
  routeMatches = sameRoute
}

export function externalEditAfterAuth(tab: Tab) {
  // An external write may replace even the freshly persisted credential before boundFetch.
  if (status !== 'generating' || owner !== tab || auth === 'unresolved' || dispatched) return
  auth = 'external_edit'
}

/** @fair */
export function markDispatched(tab: Tab) {
  // onboarding-service.ts:liveConfig compares the exact credential or same-stream refresh;
  // onboarding-icebreaker.ts:boundFetch checks the resulting target before the dispatch CAS.
  if (status !== 'generating' || owner !== tab || dispatched || preempted) return
  if ((auth !== 'unchanged' && auth !== 'owned_refresh') || !routeMatches) return
  dispatched = true
}

export function sendUpstream() {
  // onboarding-icebreaker.ts:boundFetch. The model overapproximates the same-tick gap.
  if (!dispatched || sent || status !== 'generating' || preempted) return
  sent = true
  badTargetSend = !routeMatches || (auth !== 'unchanged' && auth !== 'owned_refresh')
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
