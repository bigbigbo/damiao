import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { PiInference, prepareProactiveModel } from '../contexts/brain/infra.js'
import { defaultSoul, readSoul } from '../contexts/brain/soul.js'
import { stripHerdrCallerContext } from '../platform/herdr-gateway.js'
import { scaffoldAgentHomeLayout } from './agent-home.js'
import { defaultPort, hostname, startDaemon } from './server.js'

stripHerdrCallerContext(process.env)

const stateDir = resolve(process.env.DAMIAO_DIR || join(homedir(), '.damiao'))
await scaffoldAgentHomeLayout(stateDir)

const daemon = await startDaemon({
  inference: PiInference,
  connectors: { autoPoll: true },
  proactiveWorker: { prepareMain: prepareProactiveModel },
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
console.log(`${soul.name} listening on http://${hostname}:${defaultPort} (Agent Home: ${stateDir})`)
