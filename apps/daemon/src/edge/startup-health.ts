import { join } from 'node:path'
import { Effect } from 'effect'
import { PiModelRuntime } from '../contexts/brain/pi-model-runtime.js'
import { localPreview } from './local-address.js'
import { Pairing } from './pairing.js'

export function startupHealth(input: {
  readonly address: string
  readonly directory: string
  readonly name: string
  readonly terminal: boolean
}) {
  return Effect.gen(function* () {
    const models = yield* PiModelRuntime
    const pairing = yield* Pairing
    const status = yield* Effect.tryPromise(() => models.resolveModel()).pipe(Effect.orElseSucceed(() => undefined))
    const lines = [
      `${input.name} listening on ${input.address} (Agent Home: ${input.directory})`,
      status
        ? `Model: ${status.effectiveBrainModel.authStatus} (${status.configuredProviders}/${status.totalProviders} providers configured)`
        : 'Model: unavailable',
    ]
    if (input.terminal && status && !status.effectiveBrainModel.modelReady) {
      const code = yield* pairing.issue(true)
      if (code) return [...lines, `Local preview (one-time, 5 minutes): ${localPreview}/#pair=${code.pairCode}`]
    }
    lines.push(`Local preview: ${localPreview} (automatic pairing on loopback)`)
    if (!input.terminal) {
      lines.push(`Token file: ${join(input.directory, 'token')}`, 'Manual pairing (local terminal): pnpm --filter @damiao/daemon pair')
    }
    return lines
  })
}
