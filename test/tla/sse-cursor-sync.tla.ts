// One durable log (no database replacement), one thread and three events.
// Events 1 and 3 create different main messages; event 2 is a side-chat message
// that advances thread.version without cancelling the active thread query.
let head = 0
let cursor = -1
let connection: 'needsToken' | 'bootstrap' | 'opening' | 'streaming' | 'reconnecting' | 'resync' | 'resyncBackoff' = 'bootstrap'
let fault: 'none' | 'disconnected' | 'expired' | 'resyncFailed' | 'reauthenticated' = 'none'
let bootstrap = -1
let threadFetch = -1
let timelineFetch = -1
let latestTimelineFetch = false
let detailVersion = 1
let detailInvalidated = false
let sidebarVersion = 1
let messages: number[] = []

const versionAt = (seq: number) => seq < 2 ? 1 : 2
const messagesAt = (seq: number) => seq === 0 ? [] : seq < 3 ? [1] : [1, 3]
const newer = (cached: number, incoming: number) => cached > incoming ? cached : incoming

function mergeMessagesThrough(seq: number) {
  // Snapshots are prefixes here; insert by ID, preserving chronological order.
  if (seq >= 1 && !messages.includes(1)) messages.push(1)
  if (seq >= 3 && !messages.includes(3)) messages.push(3)
}

// apps/daemon/src/platform/sqlite-store.ts:299-329,351-365: committed sequenced
// events, ordered replay after the cursor, followed by new events.
/** @fair */
export function emit() {
  if (head < 3) head += 1
}

// apps/web/src/machines/connectionMachine.ts:207-219,339-353; daemon
// apps/daemon/src/contexts/conversation/infra.ts:232-245: snapshot at read
// time, then an HTTP response may arrive after further commits or thread reads.
/** @fair */
export function readBootstrap() {
  if ((connection === 'bootstrap' || connection === 'resync') && bootstrap < 0) bootstrap = head
}

/** @fair */
export function applyBootstrap() {
  if (bootstrap < 0) return
  cursor = bootstrap
  messages = messagesAt(bootstrap)
  // apps/web/src/queries/sync.ts:95-99,184-221: replace list membership, preserving
  // a newer version of the same thread already committed by an HTTP fetch.
  sidebarVersion = newer(sidebarVersion, versionAt(bootstrap))
  // sync.ts:216-218 also invalidates the active detail query. Only retain
  // invalidations where the new cursor skips a thread version not yet cached.
  if (detailVersion < versionAt(bootstrap)) detailInvalidated = true
  bootstrap = -1
  connection = 'opening'
}

// apps/web/src/queries/hooks.ts:477-497: the active query refetches separately
// from bootstrap. The skipped version is the maximum in this bound, so the
// read and response cannot disagree about the version.
/** @fair */
export function refetchInvalidatedDetail() {
  if (!detailInvalidated || connection === 'needsToken') return
  detailVersion = newer(detailVersion, versionAt(head))
  detailInvalidated = false
}

// apps/web/src/machines/connectionMachine.ts:256-295: only an accepted stream can
// deliver frames. Replayed frames still reach the projector, but not a lower cursor.
/** @fair */
export function openStream() {
  if (connection === 'opening') connection = 'streaming'
}

// apps/daemon/src/edge/gateway.ts:89-97: the bounded retention scenario drops
// events 1 and 2 just before reconnect admission; domain rows remain readable.
export function expireCursor() {
  if (connection !== 'opening' || fault !== 'disconnected' || head !== 3 || cursor >= 2) return
  fault = 'expired'
  connection = 'resync'
}

function projectFrame(seq: number) {
  // apps/web/src/queries/sync.ts:438-491; threadProjection.ts:43-52.
  cursor = newer(cursor, seq)
  if (seq === 2) {
    detailVersion = newer(detailVersion, versionAt(seq))
    sidebarVersion = newer(sidebarVersion, versionAt(seq))
  }
  if (seq === 1 && !messages.includes(1) && timelineFetch < 0) timelineFetch = head
  if (seq === 3 && !messages.includes(3)) latestTimelineFetch = true
}

/** @fair */
export function receiveNext() {
  if (connection === 'streaming' && cursor < head) projectFrame(cursor + 1)
}

export function replay(seq: 1 | 2 | 3) {
  if (connection === 'streaming' && seq <= cursor) projectFrame(seq)
}

// apps/web/src/queries/sync.ts:443-452; conversationProjection.ts:9-28,68-85.
/** @fair */
export function applyTimelineFetch() {
  if (timelineFetch < 0) return
  mergeMessagesThrough(timelineFetch)
  timelineFetch = -1
}

/** @fair */
export function applyLatestTimelineFetch() {
  if (!latestTimelineFetch) return
  mergeMessagesThrough(3)
  latestTimelineFetch = false
}

// apps/web/src/queries/sync.ts:278-288,482-492; conversationProjection.ts:87-93.
export function readThread() {
  // Fresh version-2 responses are equivalent to the SSE version-2 projection
  // for this race. Keep the outstanding read that can be overtaken by event 2.
  if (connection === 'streaming' && head < 2 && threadFetch < 0) threadFetch = versionAt(head)
}

/** @fair */
export function mergeThread() {
  if (threadFetch < 0) return
  detailVersion = newer(detailVersion, threadFetch)
  threadFetch = -1
}

// apps/web/src/queries/hooks.ts:477-497,535-546: TanStack Query commits its
// own refetches separately from the SSE-triggered latest-page merge above.
export function commitThreadRefetch(target: 'detail' | 'sidebar') {
  if (threadFetch < 0) return
  if (target === 'detail') detailVersion = newer(detailVersion, threadFetch)
  else sidebarVersion = newer(sidebarVersion, threadFetch)
  threadFetch = -1
}

export function disconnect() {
  if (connection !== 'streaming' || fault !== 'none') return
  fault = 'disconnected'
  connection = 'reconnecting'
}

// apps/web/src/machines/connectionMachine.ts:305-322,355-374.
export function failResync() {
  if (connection !== 'resync' || fault !== 'expired') return
  fault = 'resyncFailed'
  bootstrap = -1
  connection = 'resyncBackoff'
}

/** @fair */
export function retry() {
  if (connection === 'reconnecting') connection = 'opening'
  if (connection === 'resyncBackoff') connection = 'resync'
}

// apps/web/src/machines/connectionMachine.ts:221-233,278-287,355-366: a 401
// exits the invoked actor and drops its cursor. Historical resync count is telemetry.
export function unauthorized() {
  if (fault === 'reauthenticated' || connection === 'needsToken' || connection === 'reconnecting' || connection === 'resyncBackoff') return
  connection = 'needsToken'
  cursor = -1
  bootstrap = -1
}

// Conditional on the user providing a valid token after the bounded 401.
/** @fair */
export function submitToken() {
  if (connection !== 'needsToken') return
  fault = 'reauthenticated'
  connection = 'bootstrap'
}

export const unauthorizedIsDisconnected = () =>
  connection !== 'needsToken' || (cursor === -1 && bootstrap === -1)
export const uniqueTimeline = () =>
  messages.length <= 1 || (messages.length === 2 && messages[0] !== messages[1])
export const acceptedMessagesAreProjectedOrPending = () =>
  (cursor < 1 || messages.includes(1) || timelineFetch >= 1 || latestTimelineFetch) &&
  (cursor < 3 || messages.includes(3) || latestTimelineFetch)

/** @always */
export const monotoneCursor = (before: { cursor: number }) => connection === 'needsToken' || cursor >= before.cursor

/** @always */
export const monotoneThreadVersion = (before: { detailVersion: number; sidebarVersion: number }) =>
  detailVersion >= before.detailVersion && sidebarVersion >= before.sidebarVersion

const caughtUp = () => connection === 'streaming' && cursor === head && messages.length === messagesAt(head).length &&
  sidebarVersion === versionAt(head) && detailVersion === versionAt(head)

/** @eventually */
export const catchesUpAfterRecovery = () => head === 3 && caughtUp()

/** @leadsTo caughtUp */
export const persistedHeadEventuallyProjects = () => head === 3
