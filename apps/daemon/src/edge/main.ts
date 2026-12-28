import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { PiInference } from '../contexts/brain/infra.js'
import { defaultSoul, readSoul } from '../contexts/brain/soul.js'
import { stripHerdrCallerContext } from '../platform/herdr-gateway.js'
import { Pairing } from './pairing.js'
import { defaultPort, hostname, startDaemon } from './server.js'
import { startupHealth } from './startup-health.js'

stripHerdrCallerContext(process.env)

const stateDir = resolve(process.env.DAMIAO_DIR || join(homedir(), '.damiao'))
const webRoot = process.env.DAMIAO_WEB_ROOT
if (webRoot) {
  if (!process.send) throw new Error('Desktop mode requires a parent IPC channel')
  // Tools launched by the agent must not inherit Electron's Node compatibility mode.
  delete process.env.DAMIAO_WEB_ROOT
  delete process.env.ELECTRON_RUN_AS_NODE
}

const daemon = await startDaemon({
  inference: PiInference,
  connectors: { autoPoll: true },
  proactiveWorker: {},
  ...(webRoot && { webRoot: resolve(webRoot), port: 0 }),
})

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  void daemon.stop().catch((error) => {
    console.error(error)
    process.exitCode = 1
  }).finally(() => {
    if (webRoot && process.connected) process.disconnect()
  })
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, shutdown)

if (webRoot) {
  process.once('disconnect', shutdown)
  const address = daemon.server.address()
  if (!address || typeof address === 'string') throw new Error('Desktop listener unavailable')
  // Only the parent receives the short-lived code. Never include it in served HTML or stdout.
  const pair = await daemon.runtime.runPromise(Pairing.use((pairing) => pairing.issue()))
  if (!pair || !process.connected) shutdown()
  else process.send!({ type: 'ready', origin: `http://${hostname}:${address.port}`, pairCode: pair.pairCode }, (error) => {
    if (error) shutdown()
  })
} else {
  const soul = await readSoul(stateDir).catch(() => defaultSoul)
  const lines = await daemon.runtime.runPromise(startupHealth({
    directory: stateDir, name: soul.name, address: `http://${hostname}:${defaultPort}`, terminal: process.stdout.isTTY === true,
  }))
  for (const line of lines) console.log(line)
}
