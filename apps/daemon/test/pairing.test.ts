import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { runPairCli } from '../src/edge/pair-cli.js'
import { makePairing } from '../src/edge/pairing.js'
import { startupHealth } from '../src/edge/startup-health.js'
import { DaemonConfig } from '../src/platform/config.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

test('pairing is atomic, loopback-only, rate limited and never cacheable on the actual HTTP listener', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-pair-test-'))
  const token = 'a'.repeat(64)
  const daemon = await startTestDaemon({
    port: 0, config: Layer.succeed(DaemonConfig, { directory, token, piAgentDir: directory }),
  })
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })
  const address = daemon.server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Promise<Response>((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = request(`${base}/v1/auth/pair${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), ...headers },
    }, async (response) => {
      try {
        let body = ''
        for await (const chunk of response) body += chunk
        resolve(new Response(body, {
          status: response.statusCode, headers: response.headers as Record<string, string>,
        }))
      } catch (error) { reject(error) }
    })
    req.on('error', reject)
    req.end(data)
  })
  assert.equal((await post('', {}, { Origin: 'https://other.invalid' })).status, 403)
  assert.equal((await post('', {})).status, 401)
  const issued = await post('', {}, { Authorization: `Bearer ${token}` })
  assert.equal(issued.status, 201)
  assert.equal(issued.headers.get('cache-control'), 'no-store')
  const { pairCode } = await issued.json() as { pairCode: string }
  assert.match(pairCode, /^[A-Za-z0-9_-]{43}$/)
  const forwardedHeaders: Record<string, string>[] = [
    { Origin: 'http://127.0.0.1:1234' }, { Host: 'external.invalid' }, { Forwarded: 'for=127.0.0.1' },
    { 'X-Forwarded-For': '127.0.0.1' }, { 'Sec-Fetch-Site': 'cross-site' },
  ]
  for (const headers of forwardedHeaders) {
    const denied = await post('/exchange', { code: pairCode }, headers)
    assert.equal(denied.status, 403, JSON.stringify(headers))
    assert.equal(denied.headers.get('cache-control'), 'no-store')
  }
  assert.equal((await post('/exchange', { code: pairCode }, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await post('/exchange', { code: pairCode, extra: true })).status, 400)
  const browser = { Host: `LOCALHOST:${address.port}`, Origin: `http://localhost:${address.port}`, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors' }
  const claims = await Promise.all([post('/exchange', { code: pairCode }, browser), post('/exchange', { code: pairCode }, browser)])
  assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 401])
  const paired = await claims.find(({ ok }) => ok)!.json() as { token: string; pairedAt: string }
  assert.equal(paired.token, token)
  assert.ok(Number.isFinite(Date.parse(paired.pairedAt)))

  const lines: string[] = []
  const report = (line: string) => lines.push(line)
  const cli = { directory, port: address.port, report }
  await writeFile(join(directory, 'token'), `${token}\n`, { mode: 0o600 })
  assert.equal(await runPairCli({ ...cli, terminal: false }), 1)
  assert.match(lines.at(-1)!, /local terminal/)
  assert.ok(lines.every((line) => !line.includes('#pair=') && !line.includes(token)))
  assert.equal(await runPairCli({ ...cli, terminal: true }), 0)
  const code = new URL(lines.at(-1)!).hash.slice('#pair='.length)
  assert.match(code, /^[A-Za-z0-9_-]{43}$/)
  assert.ok(lines.every((line) => !line.includes(token)))
  assert.equal((await post('/exchange', { code }, browser)).status, 200)

  for (let i = 0; i < 8; i++) assert.equal((await post('/exchange', { code: pairCode })).status, 401)
  assert.equal((await post('/exchange', { code: pairCode })).status, 429)
  assert.equal((await fetch(`${base}/v1/bootstrap`)).status, 401)
  assert.equal((await fetch(`${base}/v1/bootstrap`, { headers: { Authorization: `Bearer ${token}` } })).status, 200)

  const pipe = await daemon.runtime.runPromise(startupHealth({ address: base, directory, name: 'Damiao', terminal: false }))
  assert.ok(pipe.some((line) => line.includes('Model: unconfigured')))
  assert.ok(pipe.some((line) => line.includes(join(directory, 'token'))))
  assert.ok(pipe.some((line) => line.includes('pnpm --filter @damiao/daemon pair')))
  assert.ok(pipe.every((line) => !line.includes('#pair=') && !line.includes(token)))
  const tty = await daemon.runtime.runPromise(startupHealth({ address: base, directory, name: 'Damiao', terminal: true }))
  assert.match(tty.at(-1)!, /#pair=[A-Za-z0-9_-]{43}$/)
})

test('a full pool prunes an expired preview code without evicting the oldest live terminal code', async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const pairing = makePairing()
    const keep = (yield* pairing.issue(true))!.pairCode
    const expired = (yield* pairing.issue())!.pairCode
    yield* TestClock.adjust(1)
    for (let i = 0; i < 30; i++) yield* pairing.issue()
    yield* TestClock.adjust(59_999)
    const fresh = (yield* pairing.issue())!.pairCode
    assert.equal(yield* pairing.consume(expired), 'invalid')
    assert.equal(yield* pairing.consume(keep), 'accepted')
    assert.equal(yield* pairing.consume(fresh), 'accepted')
  }).pipe(Effect.provide(TestClock.layer())))
})

test('preview codes expire at 60 seconds and a fresh code can be issued after pool eviction', async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const pairing = makePairing()
    const first = (yield* pairing.issue())!.pairCode
    for (let i = 0; i < 32; i++) yield* pairing.issue()
    assert.equal(yield* pairing.consume(first), 'invalid')
    const expires = (yield* pairing.issue())!.pairCode
    yield* TestClock.adjust(60_000)
    assert.equal(yield* pairing.consume(expires), 'invalid')
    const live = (yield* pairing.issue())!.pairCode
    yield* TestClock.adjust(59_999)
    assert.equal(yield* pairing.consume(live), 'accepted')
  }).pipe(Effect.provide(TestClock.layer())))
})
