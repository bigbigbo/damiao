// command-runner.ts: spawnEffect registers both pipes and stop() in one JS turn.
// One successful spawn, one descendant that may inherit pipes, and one positive deadline.
type Result = 'pending' | 'closed' | 'overflow' | 'timeout' | 'aborted'
let result: Result = 'pending'
let leaderExited = false
let pipesClosed = false
let stopAttempts: 0 | 1 | 2 = 0
let deadlineArmed = true

export function exitLeader() {
  if (!leaderExited) leaderExited = true
}

export function closePipes() {
  if (leaderExited && !pipesClosed) pipesClosed = true
}

/** @fair */
export function settleClose() {
  if (pipesClosed && result === 'pending') {
    result = 'closed'
    deadlineArmed = false
  }
}

// collect() claims settlement and calls stop() before resuming maxBuffer failure.
export function overflow() {
  if (!pipesClosed && result === 'pending') {
    result = 'overflow'
    stopAttempts = stopAttempts === 0 ? 1 : 2
    deadlineArmed = false
  }
}

// timeoutOrElse interrupts the callback and runs its stop() finalizer before returning.
/** @fair */
export function timeout() {
  if (deadlineArmed && result === 'pending') {
    result = 'timeout'
    stopAttempts = stopAttempts === 0 ? 1 : 2
    deadlineArmed = false
  }
}

export function abort() {
  if (result === 'pending') {
    result = 'aborted'
    stopAttempts = stopAttempts === 0 ? 1 : 2
    deadlineArmed = false
  }
}

export const normalSettlementWaitsForStdio = () => result !== 'closed' || (leaderExited && pipesClosed)
export const forcedSettlementStopsGroupOnce = () =>
  stopAttempts === (result === 'overflow' || result === 'timeout' || result === 'aborted' ? 1 : 0)
export const settledCommandDropsDeadline = () => deadlineArmed === (result === 'pending')

/** @eventually */
export const commandSettles = () => result !== 'pending'
