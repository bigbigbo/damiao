// Two session slots, two provider IDs and two prompt revisions per slot.
type Slot = 0 | 1
type Method = 'oauth' | 'api_key'
type State = 'idle' | 'starting' | 'awaiting_input' | 'awaiting_external' | 'verifying'
  | 'succeeded' | 'synced_with_warning' | 'failed' | 'cancelled' | 'expired'
type Stop = 'none' | 'cancelled' | 'expired'
type Result = 'pending' | 'success' | 'failure' | 'sync_error'
type Session = {
  provider: Slot; method: Method; state: State; lease: boolean; prompt: number
  lastAcceptedPrompt: number; stop: Stop; result: Result; terminals: number; warning: boolean
}
const idle: Session = {
  provider: 0, method: 'oauth', state: 'idle', lease: false, prompt: 0,
  lastAcceptedPrompt: 0, stop: 'none', result: 'pending', terminals: 0, warning: false,
}
let left: Session = idle
let right: Session = idle
const read = (slot: Slot) => slot === 0 ? left : right
function write(slot: Slot, value: Session) {
  if (slot === 0) left = value
  else right = value
}
const other = (slot: Slot) => slot === 0 ? right : left
const interacting = (session: Session) => session.lease && session.stop === 'none' && session.result === 'pending'

// provider-auth-sessions.ts: start serializes lookup and reservation. Reusing the
// a live same-method session or rejecting a stopping lease does not reserve a
// slot. A start observing expiry can request timeout before SDK settlement.
export function start(slot: Slot, provider: Slot, method: Method) {
  const peer = other(slot)
  if (read(slot).state !== 'idle' || (peer.lease &&
    (peer.provider === provider || (method === 'oauth' && peer.method === 'oauth')))) return
  write(slot, { ...idle, state: 'starting', provider, method, lease: true })
}

export function notifyExternal(slot: Slot) {
  const s = read(slot)
  if (interacting(s) && s.state !== 'awaiting_input') write(slot, { ...s, lastAcceptedPrompt: 0, state: 'awaiting_external' })
}

export function prompt(slot: Slot) {
  const s = read(slot)
  if (interacting(s) && s.state !== 'awaiting_input' && s.prompt < 2) {
    write(slot, { ...s, prompt: s.prompt + 1, lastAcceptedPrompt: 0, state: 'awaiting_input' })
  }
}

// The ID check, prompt consumption and transition are synchronous. If the
// provider's signal wins, a stale response cannot complete a later prompt.
export function respond(slot: Slot, revision: 1 | 2) {
  const s = read(slot)
  if (!interacting(s) || s.state !== 'awaiting_input' || s.prompt !== revision) return
  write(slot, { ...s, lastAcceptedPrompt: revision, state: 'verifying' })
}
export function promptSignal(slot: Slot) {
  const s = read(slot)
  if (interacting(s) && s.state === 'awaiting_input') write(slot, { ...s, state: 'awaiting_external' })
}

export function cancel(slot: Slot) {
  const s = read(slot)
  if (s.lease && s.stop === 'none') write(slot, { ...s, lastAcceptedPrompt: 0, stop: 'cancelled', state: 'verifying' })
}

// Eventually the hard deadline wins even if repeatedly extended; user input,
// an external callback or explicit cancellation is not assumed to arrive.
/** @fair */
export function timeout(slot: Slot) {
  const s = read(slot)
  if (s.lease && s.stop === 'none') write(slot, { ...s, lastAcceptedPrompt: 0, stop: 'expired', state: 'verifying' })
}

export function sdkReturns(slot: Slot, result: 'success' | 'failure' | 'sync_error') {
  const s = read(slot)
  if (s.lease && s.result === 'pending' && s.state !== 'awaiting_input') {
    write(slot, { ...s, lastAcceptedPrompt: 0, result, state: 'verifying' })
  }
}

// The SDK honors abort, then releases prompt listeners/callback sockets before
// settlement. A synchronization error after abort can still win this race.
/** @fair */
export function abortSettles(slot: Slot) {
  const s = read(slot)
  if (s.lease && s.stop !== 'none' && s.result === 'pending') write(slot, { ...s, result: 'failure' })
}

// Completion (including the post-login update) is separate from the SDK result.
/** @fair */
export function finish(slot: Slot) {
  const s = read(slot)
  if (!s.lease || s.result === 'pending') return
  const state = s.result === 'sync_error' ? (s.stop === 'none' ? 'synced_with_warning' : 'cancelled')
    : s.stop !== 'none' ? s.stop : s.result === 'success' ? 'succeeded' : 'failed'
  write(slot, { ...s, state, lease: false, terminals: s.terminals + 1,
    warning: s.result === 'sync_error' || (s.result === 'success' && s.stop !== 'none') })
}

export const singleOAuthLease = () => !left.lease || !right.lease || left.method !== 'oauth' || right.method !== 'oauth'
export const singleProviderLease = () => !left.lease || !right.lease || left.provider !== right.provider
const acceptedCurrentPrompt = (s: Session) => s.lastAcceptedPrompt === 0 || s.lastAcceptedPrompt === s.prompt
export const rejectsStaleResponse = () => acceptedCurrentPrompt(left) && acceptedCurrentPrompt(right)
const validTerminal = (s: Session) => s.terminals <= 1 && (s.terminals === 0 || !s.lease)
  && (s.terminals === 0 || s.result !== 'sync_error' ||
    (s.warning && s.state === (s.stop === 'none' ? 'synced_with_warning' : 'cancelled')))
export const settlesExactlyOnce = () => validTerminal(left) && validTerminal(right)

const releasedLeft = () => !left.lease && left.terminals === 1
const releasedRight = () => !right.lease && right.terminals === 1
/** @leadsTo releasedLeft */
export const leftEventuallyReleases = () => left.lease
/** @leadsTo releasedRight */
export const rightEventuallyReleases = () => right.lease
