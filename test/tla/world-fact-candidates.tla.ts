// Two sequential reviews of one fact key, two client request IDs, versions 1 and
// 2, and one expiry boundary shared by both drafts. Safety only, no fairness.
type Slot = 1 | 2
type Version = 1 | 2
type Terminal = 'confirmed' | 'dismissed' | 'expired' | 'superseded'
type Status = 'absent' | 'pending' | Terminal
type Candidate = { message: boolean; status: Status; version: number; firstTerminal: 'absent' | Terminal }
type Action = 'confirm' | 'dismiss'
type Result = 'none' | 'ok' | 'not_pending' | 'expired' | 'version_conflict' | 'request_conflict'
type Receipt = { slot: Slot; action: Action; expected: Version; result: Result; status: Status }

const absent: Candidate = { message: false, status: 'absent', version: 0, firstTerminal: 'absent' }
const unused: Receipt = { slot: 1, action: 'confirm', expected: 1, result: 'none', status: 'absent' }
let first: Candidate = absent
let second: Candidate = absent
let requestA: Receipt = unused
let requestB: Receipt = unused
let round = 0
let staged = false
let expired = false
let full = false
let impact: 'none' | 'normal' | 'global' = 'none'
let promotedBy: 0 | Slot = 0
let overwroteGlobal = false
let badReplay = false

const read = (slot: Slot) => slot === 1 ? first : second
function write(slot: Slot, candidate: Candidate) {
  if (slot === 1) first = candidate
  else second = candidate
}

function resolve(slot: Slot, status: Terminal) {
  const candidate = read(slot)
  write(slot, { ...candidate, status, version: candidate.version + 1,
    firstTerminal: candidate.firstTerminal === 'absent' ? status : candidate.firstTerminal })
}
function expirePending() {
  if (first.status === 'pending') resolve(1, 'expired')
  if (second.status === 'pending') resolve(2, 'expired')
}

// tools.ts:proactiveFactProposalTool and worker.ts:evaluate only stage in memory.
export function WorkerStage() {
  if (round < 2) staged = true
}

// worker.ts:commit + delivery.ts:commitDelivery + fact-candidates.ts:insertPreparedCandidates.
// Preparation has no effects. The write commits either all of message/ref,
// candidate and supersession, or none (including rollback after insert failure).
export function WorkerCommitOrAbort(outcome: 'sent' | 'abort' | 'duplicate') {
  if (!staged || (outcome === 'duplicate' && !first.message)) return
  const slot = round === 0 ? 1 : 2
  staged = false
  round += 1
  if (outcome !== 'sent') return
  const message = outcome === 'sent'
  if (expired || impact === 'global') {
    write(slot, { ...absent, message })
    return
  }
  if (first.status === 'pending') resolve(1, 'superseded')
  write(slot, { ...absent, message, status: 'pending', version: 1 })
}

export function ClockTick() {
  expired = true
}

// worker.ts:maintain settles expiry separately from the wall-clock crossing.
export function ClockExpire() {
  if (expired) expirePending()
}

// facts.ts:upsertFact rejects a new slot when full but allows same-key updates.
export function BoardFull(value: boolean) {
  full = value
}
export function UserSetsGlobal() {
  impact = 'global'
  promotedBy = 0
}

function clientCommand(slot: Slot, reqId: 'a' | 'b', expected: Version, action: Action) {
  const candidate = read(slot)
  const saved = reqId === 'a' ? requestA : requestB
  // sqlite-store.ts:command checks the operation/arguments before reading live state.
  if (saved.result !== 'none') {
    const matching = saved.slot === slot && saved.expected === expected && saved.action === action
    const result = matching ? saved.result : 'request_conflict'
    const status = matching ? saved.status : 'absent'
    if (matching ? result !== saved.result || status !== saved.status : result !== 'request_conflict' || status !== 'absent') {
      badReplay = true
    }
    return
  }
  if (candidate.status === 'absent') return // Not found rolls back without a receipt.
  let result: Result = 'ok'
  // fact-candidates.ts:candidateForCommand: lazy expiry precedes status and version checks.
  if (expired && candidate.status === 'pending') {
    resolve(slot, 'expired')
    result = 'expired'
  } else if (candidate.status === 'expired') result = 'expired'
  else if (candidate.status !== 'pending') result = 'not_pending'
  else if (candidate.version !== expected) result = 'version_conflict'
  else if (action === 'confirm') {
    // Blockers throw and roll back without reserving the request ID.
    const wasGlobal = impact === 'global'
    if (wasGlobal || (full && impact === 'none')) return
    overwroteGlobal = overwroteGlobal || wasGlobal
    impact = 'normal'
    promotedBy = slot
    resolve(slot, 'confirmed')
  } else resolve(slot, 'dismissed')

  const receipt: Receipt = { slot, expected, action, result, status: read(slot).status }
  if (reqId === 'a') requestA = receipt
  else requestB = receipt
}

export function ClientConfirm(slot: Slot, reqId: 'a' | 'b', expected: Version) {
  clientCommand(slot, reqId, expected, 'confirm')
}
export function ClientDismiss(slot: Slot, reqId: 'a' | 'b', expected: Version) {
  clientCommand(slot, reqId, expected, 'dismiss')
}

const keepsTerminal = (candidate: Candidate) => candidate.firstTerminal === 'absent'
  || (candidate.status === candidate.firstTerminal && candidate.version === 2)

/** @invariant */
export const NoUnconfirmedFactInWorldFacts = () =>
  promotedBy === 0 || read(promotedBy).status === 'confirmed'
/** @invariant */
export const NoOrphanCandidateWithoutMessage = () =>
  (first.status === 'absent' || first.message) && (second.status === 'absent' || second.message)
/** @invariant */
export const TerminalStateIrreversible = () => keepsTerminal(first) && keepsTerminal(second)
/** @invariant */
export const IdempotentReplayConsistent = () => !badReplay
/** @invariant */
export const NeverGlobalFromCandidate = () => (promotedBy === 0 || impact === 'normal') && !overwroteGlobal
