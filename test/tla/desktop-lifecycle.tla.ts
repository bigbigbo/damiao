// One Electron parent, one fork, one queued IPC ready message and one window.
// The CLI is a different process and is never sent shutdown signals.
let daemon: 'starting' | 'listening' | 'exited' = 'starting'
let ready: 'absent' | 'queued' | 'consumed' = 'absent'
let windowState: 'none' | 'visible' | 'hidden' = 'none'
let quitting = false
let parentExited = false

// edge/main.ts: startDaemon resolves only after listen; pair issuance can
// race with the parent closing IPC. No code reaches a second renderer.
export function listen() {
  if (daemon === 'starting') daemon = 'listening'
}
export function sendReady() {
  if (daemon === 'listening' && !quitting && ready === 'absent') ready = 'queued'
}
// desktop/src/main.ts: once('message') ignores queued startup during quit.
export function receiveReady() {
  if (ready !== 'queued' || daemon === 'exited') return
  ready = 'consumed'
  if (!quitting) windowState = 'visible'
}
export function closeWindow() {
  if (windowState === 'visible') windowState = 'hidden'
}
export function activate() {
  if (windowState === 'hidden') windowState = 'visible'
}
// before-quit closes the window and disconnects. Both graceful disposal
// and the bounded kill fallback make the owned child eventually exit.
export function beginQuit() {
  quitting = true
  windowState = 'none'
}
/** @fair */
export function stopChild() {
  if (quitting) daemon = 'exited'
}
// Child exit without a user quit destroys the window and asks the app to quit.
export function unexpectedExit() {
  daemon = 'exited'
  windowState = 'none'
  quitting = true
}
/** @fair */
export function finishQuit() {
  if (quitting && daemon === 'exited') parentExited = true
}

/** @invariant */
export const windowRequiresLiveDaemon = () => windowState === 'none'
  || (ready === 'consumed' && daemon === 'listening' && !quitting)
/** @invariant */
export const noOrphan = () => !parentExited || daemon === 'exited'
const finished = () => parentExited
/** @leadsTo finished */
export const quitSettles = () => quitting
