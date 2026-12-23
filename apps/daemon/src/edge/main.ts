import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { PiInference } from '../contexts/brain/infra.js'
import { defaultSoul, readSoul } from '../contexts/brain/soul.js'
import { stripHerdrCallerContext } from '../platform/herdr-gateway.js'
import { defaultPort, hostname, startDaemon } from './server.js'
import { startupHealth } from './startup-health.js'

stripHerdrCallerContext(process.env)

const stateDir = resolve(process.env.DAMIAO_DIR || join(homedir(), '.damiao'))
const daemon = await startDaemon({
  inference: PiInference,
  connectors: { autoPoll: true },
  proactiveWorker: {},
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void daemon.stop().catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
  })
}

const soul = await readSoul(stateDir).catch(() => defaultSoul)
const lines = await daemon.runtime.runPromise(startupHealth({
  directory: stateDir, name: soul.name, address: `http://${hostname}:${defaultPort}`, terminal: process.stdout.isTTY === true,
}))
for (const line of lines) console.log(line)
