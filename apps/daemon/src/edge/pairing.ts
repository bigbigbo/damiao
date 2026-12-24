import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { HttpBindings } from '@hono/node-server'
import {
  isForwardingHeader, isLoopbackHostHeader, isLoopbackPeer, PairExchangeInput, PairInput,
} from '@damiao/contracts'
import { Clock, Context, Effect, Layer, Schema } from 'effect'
import type { Context as HttpContext, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

const ttl = 60_000
const capacity = 32
const digest = (code: string) => createHash('sha256').update(code).digest()

export function makePairing() {
  const pending = new Map<Buffer, number>()
  let issueTimes: number[] = []
  let failures: number[] = []
  const prune = (now: number) => {
    for (const [hash, expiresAt] of pending) if (now >= expiresAt) pending.delete(hash)
  }
  return {
    issue: (terminal = false) => Clock.currentTimeMillis.pipe(Effect.map((now) => {
      issueTimes = issueTimes.filter((t) => now - t < ttl)
      if (!terminal && issueTimes.length >= capacity * 2) return undefined
      if (!terminal) issueTimes.push(now)
      prune(now)
      if (pending.size >= capacity) pending.delete(pending.keys().next().value!)
      const pairCode = randomBytes(32).toString('base64url')
      pending.set(digest(pairCode), now + (terminal ? 5 * ttl : ttl))
      return { pairCode }
    })),
    consume: (pairCode: string | undefined) => Clock.currentTimeMillis.pipe(Effect.map((now) => {
      failures = failures.filter((t) => now - t < ttl)
      if (failures.length >= 10) return 'limited' as const
      prune(now)
      if (pairCode) {
        const hash = digest(pairCode)
        for (const stored of pending.keys()) {
          if (timingSafeEqual(hash, stored)) {
            pending.delete(stored)
            return 'accepted' as const
          }
        }
      }
      failures.push(now)
      return 'invalid' as const
    })),
  }
}

export class Pairing extends Context.Service<Pairing, ReturnType<typeof makePairing>>()('@damiao/daemon/Pairing') {
  static readonly layer = Layer.effect(this, Effect.sync(makePairing))
}

export function isLoopbackRequest(context: HttpContext): boolean {
  const env = context.env as Partial<HttpBindings> | undefined
  const host = context.req.header('host')
  const origin = context.req.header('origin')
  const site = context.req.header('sec-fetch-site')
  return Boolean(host && isLoopbackHostHeader(host) && isLoopbackPeer(env?.incoming?.socket.remoteAddress)
    && !Object.keys(context.req.header()).some(isForwardingHeader)
    && (!origin || origin.toLowerCase() === `http://${host.toLowerCase()}`)
    && (!site || site === 'same-origin' || site === 'none'))
}

export function matchesHostToken(authorization: string | undefined, token: Buffer): boolean {
  const bearer = authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1]
  return Boolean(bearer && token.length === bearer.length && timingSafeEqual(Buffer.from(bearer), token))
}

const decodeIssue = Schema.decodeUnknownOption(PairInput, { onExcessProperty: 'error' })
const decodeExchange = Schema.decodeUnknownOption(PairExchangeInput, { onExcessProperty: 'error' })

export function mountPairing(
  app: Hono,
  token: string,
  pairing: Pairing['Service'],
  run: <A>(effect: Effect.Effect<A>) => Promise<A>,
  isLocal = isLoopbackRequest,
) {
  const paths = ['/auth/pair', '/auth/pair/exchange']
  const tokenBytes = Buffer.from(token)
  app.on('POST', paths, async (context, next) => {
    context.header('Cache-Control', 'no-store')
    if (!/^application\/json(?:\s*;|$)/i.test(context.req.header('content-type') ?? '')) {
      return context.json({ error: 'Expected application/json' }, 415)
    }
    if (!isLocal(context)) return context.json({ error: 'Local requests only' }, 403)
    return next()
  })
  app.on('POST', paths, bodyLimit({ maxSize: 1024 }))
  app.post('/auth/pair', async (context) => {
    // Issuance is for the local preview server, not browser JavaScript.
    if (context.req.header('origin') || context.req.header('sec-fetch-mode')) return context.json({ error: 'Local server only' }, 403)
    if (!matchesHostToken(context.req.header('authorization'), tokenBytes)) {
      context.header('WWW-Authenticate', 'Bearer')
      return context.json({ error: 'Unauthorized' }, 401)
    }
    if (decodeIssue(await context.req.json().catch(() => undefined))._tag === 'None') {
      return context.json({ error: 'Invalid pairing request' }, 400)
    }
    const result = await run(pairing.issue())
    return result ? context.json(result, 201) : context.json({ error: 'Too many pairing requests' }, 429)
  })
  app.post('/auth/pair/exchange', async (context) => {
    const input = decodeExchange(await context.req.json().catch(() => undefined))
    const result = await run(pairing.consume(input._tag === 'Some' ? input.value.code : undefined))
    if (result === 'limited') return context.json({ error: 'Too many pairing attempts' }, 429)
    if (input._tag === 'None') return context.json({ error: 'Invalid pairing request' }, 400)
    if (result !== 'accepted') return context.json({ error: 'Pairing code expired or already used' }, 401)
    const pairedAt = new Date(await run(Clock.currentTimeMillis)).toISOString()
    return context.json({ token, pairedAt })
  })
}
