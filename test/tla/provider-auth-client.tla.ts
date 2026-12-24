// One session ID, three server revisions, one stale read in flight.
type Revision = 0 | 1 | 2 | 3
let server: Revision = 1
let cached: Revision = 0
let inFlight: Revision = 0
let highestAccepted: Revision = 0
let active = false
let unavailable = false
let refreshes = 0

// tea/providerAuth.ts: applyAuthSnapshot. Discovery, polling and mutation
// responses share one cache update in queries/providerAuth.ts: a terminal
// snapshot starts the refresh before publishing, without yielding in between.
function accept(revision: Revision) {
  if (!unavailable && cached !== 3 && revision > cached) {
    cached = revision
    active = revision !== 3
    if (revision > highestAccepted) highestAccepted = revision
    if (revision === 3) refreshes++
  }
}

export function discover() {
  if (server > 0) accept(server)
}

export function beginPoll() {
  if (active && inFlight === 0 && server > 0) inFlight = server
}

/** @fair */
export function completePoll() {
  if (inFlight > 0) {
    accept(inFlight)
    inFlight = 0
  }
}

export function respond() {
  if (server === 1) {
    server = 2
    accept(2)
  }
}

/** @fair */
export function settleServer() {
  if (server === 1 || server === 2) server = 3
}

export function cancel() {
  if (server > 0) {
    server = 3
    accept(3)
  }
}

export function forgetOnServer() {
  if (server === 3) server = 0
}

// queries/providerAuth.ts: an active session missing on GET leaves a tombstone.
export function observeMissing() {
  if (server !== 0 || !active) return
  active = false
  unavailable = true
  refreshes++
}

export const monotoneSessionRevision = () => cached === highestAccepted
export const pollRequiresLiveSession = () => active === (cached > 0 && cached < 3 && !unavailable)
export const refreshExactlyOnce = () => refreshes === (cached === 3 || unavailable ? 1 : 0)
