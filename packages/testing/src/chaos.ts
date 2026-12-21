import { Effect, Random } from 'effect'
import { inProcessOrigin } from './transport.js'

type Fault = { readonly kind: 'http'; readonly status: 503 | 429 | 409 }
  | { readonly kind: 'disconnect'; readonly afterBytes: number }

export type ChaosRule = Fault & {
  readonly method?: string
  readonly pathname?: string
  readonly probability?: number
  readonly times?: number
}

export type ChaosEvent = Fault & {
  readonly request: number
  readonly rule: number
  readonly method: string
  readonly pathname: string
}

function truncateSse(response: Response, body: ReadableStream<Uint8Array>, afterBytes: number, onDisconnect: () => void) {
  const reader = body.getReader()
  let remaining = afterBytes
  let active = true
  const release = () => {
    active = false
    reader.releaseLock()
  }
  const cancel = (reason: unknown) => {
    const cancelled = reader.cancel(reason)
    release()
    return cancelled
  }
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (!active) return
        if (done) {
          release()
          controller.close()
          return
        }
        if (value.byteLength < remaining) {
          remaining -= value.byteLength
          controller.enqueue(value)
          return
        }
        if (remaining > 0) controller.enqueue(value.subarray(0, remaining))
        onDisconnect()
        controller.close()
        void cancel('Injected SSE disconnect').catch(() => undefined)
      } catch (error) {
        if (!active) return
        release()
        controller.error(error)
      }
    },
    cancel,
  }, { highWaterMark: 0 }), { status: response.status, statusText: response.statusText, headers })
}

export function makeChaosFetch(baseFetch: typeof fetch, options: { readonly seed: number; readonly rules: readonly ChaosRule[] }) {
  const { seed, rules } = options
  if (!Number.isSafeInteger(seed)) throw new RangeError('Chaos seed must be a safe integer')
  const random = Effect.runSync(Random.Random.pipe(Random.withSeed(seed)))
  const draw = Random.next.pipe(Effect.provideService(Random.Random, random))
  const counts = rules.map((rule) => {
    if (rule.probability !== undefined && !(rule.probability >= 0 && rule.probability <= 1)) {
      throw new RangeError('Chaos probability must be between 0 and 1')
    }
    if (rule.times !== undefined && (!Number.isSafeInteger(rule.times) || rule.times < 0)) {
      throw new RangeError('Chaos times must be a non-negative integer')
    }
    if (rule.kind === 'disconnect' && (!Number.isSafeInteger(rule.afterBytes) || rule.afterBytes < 0)) {
      throw new RangeError('Chaos afterBytes must be a non-negative integer')
    }
    return rule.times ?? Infinity
  })
  const faults: ChaosEvent[] = []
  let requests = 0

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const { pathname } = new URL(input instanceof Request ? input.url : input, inProcessOrigin)
    const request = ++requests
    const signal = init?.signal === null ? undefined : init?.signal ?? (input instanceof Request ? input.signal : undefined)
    signal?.throwIfAborted()
    const index = rules.findIndex((rule, i) => counts[i]! > 0
      && (rule.method === undefined || method === rule.method.toUpperCase())
      && (rule.pathname === undefined || pathname === rule.pathname)
      && Effect.runSync(draw) < (rule.probability ?? 1))
    const rule = rules[index]
    if (!rule) return baseFetch(input, init)
    counts[index]!--
    const event = { request, rule: index, method, pathname }
    if (rule.kind === 'http') {
      faults.push({ ...event, kind: 'http', status: rule.status })
      return Response.json({ error: `Injected ${rule.status} (seed ${seed})` }, { status: rule.status })
    }
    const response = await baseFetch(input, init)
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      counts[index]!++
      return response
    }
    return truncateSse(response, response.body, rule.afterBytes, () => {
      faults.push({ ...event, kind: 'disconnect', afterBytes: rule.afterBytes })
    })
  }

  return {
    fetch,
    faults: faults as readonly ChaosEvent[],
    diagnostics: () => `Chaos seed=${seed}\n${faults.map((fault) => JSON.stringify(fault)).join('\n')}`,
  }
}
