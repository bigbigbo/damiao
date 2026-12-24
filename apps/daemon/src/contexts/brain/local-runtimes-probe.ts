import { Clock, Context, Effect, Layer } from 'effect'
import type { LocalRuntimesProbeSnapshot } from '@damiao/contracts'
import { buildConnector, Client } from 'undici'

type Candidate = LocalRuntimesProbeSnapshot['candidates'][number]
type Target = { runtime: Candidate['runtime']; origin: string }

const targets: Target[] = ['[::1]', '127.0.0.1'].flatMap((host) => [
  { runtime: 'ollama', origin: `http://${host}:11434` },
  { runtime: 'vllm', origin: `http://${host}:8000` },
])
const responseBudget = 256 * 1024
const connect = buildConnector({})

function openClient(origin: string) {
  return new Client(origin, {
    connect(options, callback) {
      connect(options, (error, socket) => {
        if (error || !socket) return callback(error ?? new Error('Loopback connection failed'), null)
        const peer = 'remoteAddress' in socket ? socket.remoteAddress : undefined
        if (peer !== '127.0.0.1' && peer !== '::1') {
          socket.destroy()
          return callback(new Error('Refusing non-loopback probe peer'), null)
        }
        callback(null, socket)
      })
    },
  })
}

function candidateModels(runtime: Candidate['runtime'], payload: unknown) {
  const field = runtime === 'ollama' ? 'models' : 'data'
  const values = (payload as Record<string, unknown> | null)?.[field]
  if (!Array.isArray(values)) return undefined
  const ids = new Set<string>()
  for (const value of values) {
    const id = runtime === 'ollama' ? value?.model ?? value?.name : value?.id
    // Omit untrusted metadata, paths, URLs and characters that could escape UI text.
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,199}(?![\s\S])/i.test(id)
      || id.includes('..') || id.includes('://') || /^[a-z]:\//i.test(id)) continue
    ids.add(id)
    if (ids.size === 100) break
  }
  return Array.from(ids, (id) => ({ id }))
}

export function probeLocalRuntimes(endpoints: readonly Target[] = targets): Effect.Effect<LocalRuntimesProbeSnapshot> {
  return Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    const candidates: (Candidate | undefined)[] = []
    const work = Effect.forEach(endpoints, ({ runtime, origin }, index) => Effect.scoped(Effect.gen(function* () {
      const url = new URL(origin)
      if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')) return
      const client = yield* Effect.acquireRelease(Effect.sync(() => openClient(url.origin)), (client) =>
        Effect.promise(() => client.destroy().catch(() => undefined)))
      const result = yield* Effect.tryPromise(async (signal): Promise<Candidate | undefined> => {
        let remaining = responseBudget
        const { statusCode, headers, body } = await client.request({
          path: runtime === 'ollama' ? '/api/tags' : '/v1/models', method: 'GET', signal,
        })
        body.on('error', () => {}) // Also handle aborts before the body iterator attaches.
        try {
          // A separate Client never follows redirects, including on global proxy configurations.
          if (statusCode < 200 || statusCode >= 300 || Number(headers['content-length']) > remaining) return undefined
          const chunks: Buffer[] = []
          for await (const chunk of body) {
            if (chunk.length > remaining) return undefined
            remaining -= chunk.length
            chunks.push(chunk)
          }
          const models = candidateModels(runtime, JSON.parse(Buffer.concat(chunks).toString('utf8')))
          if (models) return { runtime, models, api: 'openai-completions', authMode: 'none', baseUrl: `${url.origin}/v1` }
        } finally { body.destroy() }
      }).pipe(Effect.orElseSucceed(() => undefined))
      candidates[index] = result
    })), { concurrency: 'unbounded', discard: true })
    yield* work.pipe(Effect.timeoutOption('800 millis'))
    return { checkedAt: new Date(start).toISOString(), candidates: candidates.filter((candidate) => candidate !== undefined) }
  })
}

export class LocalRuntimesProbe extends Context.Service<LocalRuntimesProbe, {
  probe: Effect.Effect<LocalRuntimesProbeSnapshot>
}>()('@damiao/daemon/LocalRuntimesProbe') {
  static readonly layer = Layer.succeed(this, { probe: probeLocalRuntimes() })
}
