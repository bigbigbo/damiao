// One foreground turn, two offer calls, one decline per category and one off switch.
// Safety only: no fairness assumption on user input, model calls or reply completion.
type Category = 'connectors' | 'sensors'
type Offer = Category | 'none'
let enabled = true
let connectorsDeclined = false
let sensorsDeclined = false
let phase: 'idle' | 'accepting' | 'finishing' | 'stopped' | 'saved' = 'idle'
let firstOffer: Offer = 'none'
let secondOffer: Offer = 'none'
let candidate: Offer = 'none'
let refs = 0
let invalidRef = false
let invalidHint = false

function declined(category: Category) {
  return category === 'connectors' ? connectorsDeclined : sensorsDeclined
}

// turn-assembly.ts mounts the tool only with the capability-gap.ts prompt.
// Both modeled categories have a gap (including a targeted disabled connector).
export function generate() {
  if (phase !== 'idle') return
  const suggestConnectors = enabled && !connectorsDeclined
  const suggestSensors = enabled && !sensorsDeclined
  invalidHint = (suggestConnectors && connectorsDeclined) || (suggestSensors && sensorsDeclined)
  phase = 'accepting'
}

// capability-suggestions.ts: initial admission, await live readiness, then recheck before claiming the slot.
export function beginOffer(call: 'first' | 'second', category: Category) {
  if (phase !== 'accepting' || !enabled || declined(category) || candidate !== 'none') return
  if (call === 'first' && firstOffer === 'none') firstOffer = category
  if (call === 'second' && secondOffer === 'none') secondOffer = category
}
export function acceptOffer(call: 'first' | 'second') {
  if (phase !== 'accepting' || !enabled || candidate !== 'none') return
  const offer = call === 'first' ? firstOffer : secondOffer
  if (offer !== 'none' && !declined(offer)) candidate = offer
}

// onboarding-store.ts and conversation/infra.ts use the same serialized write boundary.
export function decline(category: Category) {
  if (category === 'connectors') connectorsDeclined = true
  else sensorsDeclined = true
}
export function disableSuggestions() {
  enabled = false
}
export function inferenceFinished() {
  if (phase === 'accepting') phase = 'finishing'
}
export function stop() {
  if (phase === 'accepting' || phase === 'finishing') phase = 'stopped'
}
export function saveReply() {
  if (phase !== 'finishing') return
  if (candidate !== 'none' && enabled && !declined(candidate)) {
    refs += 1
    invalidRef = !enabled || declined(candidate)
  }
  phase = 'saved'
}

/** @invariant */
export const hintsAndWritesRespectDeclines = () => !invalidHint && !invalidRef
/** @invariant */
export const atMostOneRefForSuccessfulReply = () => refs <= 1 && (refs === 0 || phase === 'saved')
