// One once schedule, one automatic slot and at most one explicit run-now request.
// Manual runs have their own IDs and do not consume the automatic slot.
let kind!: 'reminder' | 'readonly_query'
let status: 'active' | 'paused' | 'cancelled' | 'completed' | 'needs_attention' = 'active'
let service: 'running' | 'stopping' | 'drained' = 'running'
let scanning = false
let due = false
let autoClaimed = false
let manualClaimed = false
let autoDeliveries = 0
let manualDeliveries = 0
let flight: 'idle' | 'auto' | 'manual' = 'idle'
let rowRunning = false
let outcome: 'waiting' | 'report' | 'no_change' | 'failed' = 'waiting'

/** @fair */
export function reachDueTime() {
  due = true
}

// apps/daemon/src/contexts/schedules/infra.ts:254-286,422-442: the due probe is
// advisory; the transaction rechecks status, the slot and the running row.
/** @fair */
export function probeDueSlot() {
  if (service === 'running' && status === 'active' && due && !autoClaimed && flight === 'idle') scanning = true
}

/** @fair */
export function commitScan() {
  if (!scanning) return
  scanning = false
  if (service === 'running' && status === 'active' && !autoClaimed && flight === 'idle') {
    autoClaimed = true
    if (kind === 'reminder') {
      status = 'completed'
      autoDeliveries += 1
    } else {
      rowRunning = true
      flight = 'auto'
    }
  }
}

// apps/daemon/src/contexts/schedules/infra.ts:210-244: paused/attention rows
// accept an explicit run-now; the stop signal fences both kinds inside the transaction.
export function runNow() {
  if (service !== 'running' || status === 'cancelled' || status === 'completed' || manualClaimed || flight !== 'idle') return
  manualClaimed = true
  if (kind === 'reminder') {
    manualDeliveries += 1
  } else {
    rowRunning = true
    flight = 'manual'
  }
}

// apps/daemon/src/contexts/schedules/infra.ts:182-207: cancel invalidates the
// persisted running row; pause/resume reject a running row. Resume skips past slots.
export function pause() {
  if (status === 'active' && !rowRunning) status = 'paused'
}

export function resume() {
  if (status === 'paused' && !due && !rowRunning) status = 'active'
}

export function cancel() {
  if (status !== 'active' && status !== 'paused' && status !== 'needs_attention') return
  status = 'cancelled'
  rowRunning = false
}

// apps/daemon/src/contexts/schedules/infra.ts:339-378: the bridge result and its
// SQLite settlement are separate; an already computed result can race stop/cancel.
export function bridgeReturns(result: 'report' | 'no_change' | 'failed') {
  if (service !== 'running' || flight === 'idle' || outcome !== 'waiting') return
  outcome = result
}

// Assumes the bridge eventually responds to its timeout/shutdown signal.
/** @fair */
export function abortOrTimeout() {
  if (flight !== 'idle' && outcome === 'waiting') outcome = 'failed'
}

// apps/daemon/src/contexts/schedules/infra.ts:295-336,378-382: a terminal automatic
// failure posts a notice; a manual failure records the error without a delivery.
/** @fair */
export function settle() {
  if (flight === 'idle' || outcome === 'waiting') return
  if (rowRunning && flight === 'manual') {
    if (outcome !== 'failed') manualDeliveries += 1
  }
  if (rowRunning && flight === 'auto' && status === 'active') {
    if (outcome !== 'no_change') autoDeliveries += 1
    status = outcome === 'failed' ? 'needs_attention' : 'completed'
  }
  rowRunning = false
  flight = 'idle'
  outcome = 'waiting'
}

// apps/daemon/src/contexts/schedules/infra.ts:457-466: abort first, then join
// scan/query/sync. Reply sync copies an existing delivery, not a second delivery.
export function stop() {
  if (service === 'running') service = 'stopping'
}

/** @fair */
export function finishStop() {
  if (service === 'stopping' && !scanning && flight === 'idle') service = 'drained'
}

export const onceAutomaticDelivery = () => autoDeliveries <= 1
export const drainedHasNoWork = () => service !== 'drained' || (!scanning && !rowRunning && flight === 'idle')

/** @always */
export const noOverlappingStarts = (before: { autoClaimed: boolean; manualClaimed: boolean; flight: string }) =>
  before.flight === 'idle' || (autoClaimed === before.autoClaimed && manualClaimed === before.manualClaimed)

/** @always */
export const noInactiveAutomaticWork = (before: { status: string; autoClaimed: boolean; autoDeliveries: number }) =>
  before.status === 'active' || (autoClaimed === before.autoClaimed && autoDeliveries === before.autoDeliveries)

/** @always */
export const noCancelledManualWork = (before: { status: string; manualClaimed: boolean; manualDeliveries: number }) =>
  before.status !== 'cancelled' || (manualClaimed === before.manualClaimed && manualDeliveries === before.manualDeliveries)

/** @always */
export const noPostStopStarts = (before: { service: string; autoClaimed: boolean; manualClaimed: boolean }) =>
  before.service === 'running' || (autoClaimed === before.autoClaimed && manualClaimed === before.manualClaimed)

const dueActive = () => due && status === 'active' && service === 'running'
const settledOrWithdrawn = () => !dueActive() || (autoClaimed && flight !== 'auto')

/** @eventually */
export const dueSlotSettles = () => due && settledOrWithdrawn()

/** @leadsTo settledOrWithdrawn */
export const everyActiveDueSlot = () => dueActive()

const drained = () => service === 'drained'

/** @leadsTo drained */
export const stoppingEventuallyDrains = () => service === 'stopping'
