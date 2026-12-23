// One stale window, one contender, one prepared old write and one Mini-App
// worker request. The daemon may pause between actions, independently of
// its worker. One pair code, two checked requests and one expiry.
let owner = 1
let stale = false
let oldPrepared = false
let fenced: 'none' | 'database' | 'worker' = 'none'
let oldStopped = false
let oldCommitted = false
let invalidCommit = false
let worker: 'idle' | 'running' | 'queued' | 'done' = 'idle'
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
// syscall, worker-storage rename or SqliteStore.write's database commit,
// even if the owner pauses.
export function acquireSuccessor() {
  if (stale && fenced === 'none') owner = 2
}
/** @fair */
export function enterCommit() {
  if (!oldPrepared || oldStopped || fenced !== 'none' || oldCommitted) return
  if (owner === 1) fenced = 'database'
  else oldStopped = true
}
/** @fair */
export function commitOldWrite() {
  if (fenced !== 'database') return
  invalidCommit = owner !== 1 || oldStopped
  oldCommitted = true
  fenced = 'none'
}

// worker-runtime.ts: fenced mkdir/spawn, owner/closed checks on send, and
// read-only worker-runner.mjs storage IPC. Queuing isn't an on-disk write.
export function admitWorker() {
  if (owner === 1 && !oldStopped && worker === 'idle' && fenced === 'none') worker = 'running'
}
export function queueStorage() {
  if (worker === 'running' && !oldStopped) worker = 'queued'
}
/** @fair */
export function enterStorageCommit() {
  if (worker !== 'queued' || oldStopped || fenced !== 'none') return
  if (owner === 1) fenced = 'worker'
  else oldStopped = true
}
/** @fair */
export function commitWorkerWrite() {
  if (fenced !== 'worker') return
  invalidCommit = owner !== 1 || oldStopped
  worker = 'done'
  fenced = 'none'
}
/** @fair */
export function onCompromised() {
  if (owner === 2) oldStopped = true
}
export function shutdown() {
  if (fenced === 'none') oldStopped = true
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
