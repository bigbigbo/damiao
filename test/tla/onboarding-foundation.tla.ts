// One stale window, one contender and at most one prepared old write. The
// owner may pause between any actions; filesystem and SQLite transactions
// obey their kernel locks. One pair code, two checked requests and one expiry.
let owner = 1
let stale = false
let oldPrepared = false
let oldFenced = false
let oldStopped = false
let oldCommitted = false
let invalidCommit = false
let code: 'fresh' | 'spent' | 'expired' = 'fresh'
let checkedA = false
let checkedB = false
let grants = 0

// agent-home-lock.ts: proper-lockfile considers heartbeat age separately from
// loss of ownership. A queued file write can exist before or after this point.
export function expireLease() { stale = true }
export function prepareOldWrite() {
  if (!oldStopped && !oldCommitted) oldPrepared = true
}

// agent-home-lock.ts: acquireAgentHomeLock and commit serialize on the
// sidecar. The owner check remains valid through the critical filesystem
// syscall or SqliteStore.write's database commit, even if the owner pauses.
export function acquireSuccessor() {
  if (stale && !oldFenced) owner = 2
}
/** @fair */
export function enterCommit() {
  if (!oldPrepared || oldStopped || oldFenced || oldCommitted) return
  if (owner === 1) oldFenced = true
  else oldStopped = true
}
/** @fair */
export function commitOldWrite() {
  if (!oldFenced) return
  invalidCommit = owner !== 1 || oldStopped
  oldCommitted = true
  oldFenced = false
}
/** @fair */
export function onCompromised() {
  if (owner === 2) oldStopped = true
}

// pairing.ts: origin/body validation can interleave; expiration and
// digest comparison with deletion occur in the synchronous Clock callback.
export function validateRequest(request: 'a' | 'b') {
  if (request === 'a') checkedA = true
  else checkedB = true
}
export function expireCode() {
  if (code === 'fresh') code = 'expired'
}
export function exchange(request: 'a' | 'b') {
  if (code !== 'fresh' || (request === 'a' ? !checkedA : !checkedB)) return
  code = 'spent'
  grants += 1
}

/** @invariant */
export const noStaleCommit = () => !invalidCommit
/** @invariant */
export const onlyOneGrant = () => grants <= 1
const stopped = () => oldStopped
/** @leadsTo stopped */
export const takeoverStopsOldOwner = () => owner === 2
