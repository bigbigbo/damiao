// One foreground turn with an already-visible draft, one queued tail delta
// and one possible failed reply read. No database replacement or resync.
let turn: 'streaming' | 'stopping' | 'saved' = 'streaming'
let stoppedPrefix = 0
let proposalTool: 'notStarted' | 'running' | 'committed' | 'sdkEnded' = 'notStarted'
let savedProposalTool: 'none' | 'done' | 'error' = 'none'
let durableFrame = false
let draft = true
let draftText = 1
let savedText = 0
let tailPublished = false
let tailDelivered = false
let fetch: 'idle' | 'pending' | 'failed' | 'cached' = 'idle'
let failedRead = false

// turn-runtime.ts: publish records a block before sending to PubSub.
export function publishTail() {
  if (turn === 'streaming') tailPublished = true
}

// turn-runtime.ts: abortTurn freezes publication; an already published
// delta can still be queued in gateway.ts's merge of durable and live frames.
export function abortTurn() {
  if (turn !== 'streaming') return
  turn = 'stopping'
  stoppedPrefix = tailPublished ? 2 : 1
}

export function startProposalTool() {
  if (turn === 'streaming' && proposalTool === 'notStarted') proposalTool = 'running'
}

// mini-app/proposal-tool.ts: execute commits through turn-runtime.ts's
// proposeDecision before the SDK emits tool_execution_end.
export function commitProposal() {
  if (turn !== 'streaming' || proposalTool !== 'running') return
  proposalTool = 'committed'
  savedProposalTool = 'done'
  savedText = tailPublished ? 2 : 1
  turn = 'saved'
}

export function deliverProposalToolEnd() {
  if (proposalTool === 'committed') proposalTool = 'sdkEnded'
}

// turn-trace.ts: finish closes and saves the observed prefix.
/** @fair */
export function commitReply() {
  if (turn === 'saved') return
  savedText = tailPublished ? 2 : 1
  if (proposalTool === 'running') savedProposalTool = 'error'
  turn = 'saved'
}

// sync.ts: applySseEvent marks the source settled, but keeps its draft while
// the HTTP reply read is pending.
/** @fair */
export function receiveReplyEvent() {
  if (turn !== 'saved' || durableFrame) return
  durableFrame = true
  fetch = 'pending'
}

// sync.ts: applyBrainDelta drops queued tail frames after durable completion.
export function receiveTailDelta() {
  if (!tailPublished || tailDelivered) return
  tailDelivered = true
  if (!durableFrame) draftText = 2
}

export function failReplyRead() {
  if (fetch !== 'pending' || failedRead) return
  fetch = 'failed'
  failedRead = true
}

// sync.ts: applySseEvent invalidates the page to retry a failed reply read.
/** @fair */
export function retryReplyRead() {
  if (fetch === 'failed') fetch = 'pending'
}

// sync.ts: mergeLatestTimelinePage/mergeLatestThreadPage; the view can observe
// this cache update before clearDeliveredDrafts runs.
/** @fair */
export function cacheReply() {
  if (fetch === 'pending') fetch = 'cached'
}

/** @fair */
export function clearDeliveredDraft() {
  if (fetch === 'cached') draft = false
}

// activityProjection.ts: draftsWithoutReplies prefers the durable row even if
// both entries still exist in the cache.
const visibleDraft = () => draft && fetch !== 'cached'
const visibleReply = () => fetch === 'cached'
export const alwaysOneVisibleRow = () => visibleDraft() !== visibleReply()
export const abortKeepsOnlyPublishedPrefix = () => !stoppedPrefix || turn !== 'saved' || savedText === stoppedPrefix
export const committedProposalIsNotFailure = () =>
  (proposalTool !== 'committed' && proposalTool !== 'sdkEnded') || savedProposalTool === 'done'

/** @always */
export const noLateDeltaAfterReplyEvent = (before: { durableFrame: boolean; draftText: number }) =>
  !before.durableFrame || draftText === before.draftText

/** @always */
export const settledDraftIsNotRecreated = (before: { draft: boolean }) => before.draft || !draft

/** @eventually */
export const replyReplacesDraft = () => visibleReply() && !draft
