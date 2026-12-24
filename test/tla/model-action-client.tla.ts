// hooks/useModelAction.ts: target changes release the probe before its catch/finally runs.
// Two targets, at most one probe issued per target, no saves or transport timing.
type RequestId = 0 | 1 | 2
let target: 1 | 2 = 1
let owner: RequestId = 0
let result: RequestId = 0
let firstInFlight = false
let secondInFlight = false
let firstIssued = false
let secondIssued = false

export function startFirst() {
  if (target === 1 && !firstIssued) {
    firstIssued = true
    firstInFlight = true
    owner = 1
  }
}

export function changeTarget() {
  if (target === 1) {
    target = 2
    owner = 0
    result = 0
  }
}

export function startSecond() {
  if (target === 2 && !secondIssued && owner === 0) {
    secondIssued = true
    secondInFlight = true
    owner = 2
  }
}

/** @fair */
export function finishFirst() {
  if (firstInFlight) {
    firstInFlight = false
    if (target === 1) result = 1
    if (owner === 1) owner = 0
  }
}

/** @fair */
export function finishSecond() {
  if (secondInFlight) {
    secondInFlight = false
    result = 2
    if (owner === 2) owner = 0
  }
}

export const currentProbeKeepsOwnership = () =>
  owner === (target === 1 ? (firstInFlight ? 1 : 0) : (secondInFlight ? 2 : 0))
export const feedbackMatchesTarget = () => result === 0 || result === target
