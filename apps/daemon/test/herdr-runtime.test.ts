import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Effect, Layer, Schema } from 'effect'
import { HerdrStatusSnapshot } from '@damiao/contracts'
import { startTestDaemon } from './fixtures/start-daemon.js'
import { startFakeHerdrServer, wireLine } from './fixtures/fake-herdr-server.js'
import { CommandRunner } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { HerdrGateway, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { herdrReleaseAssets, makeHerdrRuntime } from '../src/platform/herdr-runtime.js'
import { readHerdrSettings, writeHerdrSettings } from '../src/platform/herdr-settings.js'
import { makeHerdrSocketClient } from '../src/platform/herdr-socket-client.js'

const bytes = Buffer.from('trusted release fixture')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const reply = (stdout: string) => Effect.succeed({ stdout, stderr: '' })

async function fixture(t: TestContext) {
  const directory = await mkdtemp('/tmp/herdr-runtime-')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const socket = join(directory, 'h.sock')
  const env = { PATH: join(directory, 'path'), HOME: directory, HERDR_SOCKET_PATH: socket, HERDR_PANE_ID: 'w9:pA', HERDR_ENV: '1' }
  const outer = makeHerdrRuntime(directory, { env: () => env })
  return { directory, socket, env, outer }
}

async function writeExecutable(path: string, content = 'fixture') {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, { mode: 0o755 })
}

test('every supported production release asset pins a complete SHA-256 digest', () => {
  assert.deepEqual(Object.keys(herdrReleaseAssets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'])
  for (const { name, sha256 } of Object.values(herdrReleaseAssets)) assert.match(sha256, /^[0-9a-f]{64}$/, name)
  assert.equal(herdrReleaseAssets['win32-x64']?.sha256, 'd2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf')
})

test('resolution uses env, saved absolute path, PATH, then managed and preserves existing settings on partial PUT', async (t) => {
  const { directory, env, outer } = await fixture(t)
  const configured = join(directory, 'configured')
  const override = join(directory, 'override')
  const system = join(env.PATH, 'herdr')
  const managed = join(directory, 'bin/herdr')
  const locate = () => outer.withEndpoint(outer.resolveBinary)
  assert.equal(await locate(), null)
  await writeHerdrSettings(directory, { binaryPath: configured, autoStartServer: false })
  await writeHerdrSettings(directory, { socketMode: 'isolated' })
  assert.deepEqual(await readHerdrSettings(directory), { binaryPath: configured, socketMode: 'isolated', autoStartServer: false })
  await outer.withEndpoint(async ({ env: resolved }) => {
    assert.equal(resolved.HERDR_SOCKET_PATH, join(directory, 'herdr-runtime/config/herdr/herdr.sock'))
    assert.equal(resolved.HERDR_PANE_ID, undefined)
    assert.equal(resolved.HERDR_ENV, undefined)
  })
  await writeExecutable(managed)
  assert.deepEqual(await locate(), { path: managed, source: 'managed' })
  await writeExecutable(system)
  assert.deepEqual(await locate(), { path: system, source: 'system' })
  await writeExecutable(configured)
  assert.deepEqual(await locate(), { path: configured, source: 'custom' })
  await writeExecutable(override)
  const explicit = makeHerdrRuntime(directory, { env: () => ({ ...env, HERDR_BIN_PATH: override }) })
  assert.deepEqual(await explicit.withEndpoint(explicit.resolveBinary), { path: override, source: 'custom' })
})

test('legacy settings ignore the retired auto-confirm field without a warning', async (t) => {
  const { directory } = await fixture(t)
  const file = join(directory, 'herdr-settings.json')
  for (const value of [true, false]) {
    await writeFile(file, JSON.stringify({ autoConfirmPrompts: value, socketMode: 'shared' }))
    assert.deepEqual(await readHerdrSettings(directory), { binaryPath: null, socketMode: 'shared', autoStartServer: true })
  }
  await writeHerdrSettings(directory, { autoStartServer: false })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { binaryPath: null, socketMode: 'shared', autoStartServer: false })
})

test('managed download verifies fixed bytes before extraction, preserves the license and rolls back on failures', async (t) => {
  const { directory, env } = await fixture(t)
  let payload = bytes
  let offline = false
  let extracted = 0
  const runtime = makeHerdrRuntime(directory, { env: () => env, startupMs: 15,
    asset: { name: 'fixture.zip', sha256 },
    async download(url) {
      assert.match(url, /\/v0\.9\.5\/fixture\.zip$/)
      if (offline) throw new Error('network unavailable')
      return payload
    },
    async extract(archive, destination) {
      extracted++
      assert.deepEqual(await readFile(archive), bytes)
      await writeExecutable(join(destination, 'herdr'), 'new binary')
    },
    spawnServer: () => ({ detail: () => 'fixture startup failure' }),
  })
  const managed = join(directory, 'bin/herdr')
  await writeExecutable(managed, 'old binary')
  await assert.rejects(runtime.ensure(true, true), { code: 'startup_failed' })
  assert.equal(await readFile(managed, 'utf8'), 'new binary')
  assert.match(await readFile(join(directory, 'bin/herdr-license/LICENSE'), 'utf8'), /Apache License\s+Version 2\.0/)
  payload = Buffer.from('tampered')
  await assert.rejects(runtime.ensure(true, true), { code: 'checksum_mismatch' })
  assert.equal(extracted, 1)
  assert.equal(await readFile(managed, 'utf8'), 'new binary')
  offline = true
  await assert.rejects(runtime.ensure(true, true), { code: 'download_failed' })
  assert.equal(await readFile(managed, 'utf8'), 'new binary')
})

test('enabled operations start a missing shared server once, reuse it and respect disabled autostart', async (t) => {
  const { directory, socket, env } = await fixture(t)
  let downloads = 0
  let spawns = 0
  const server = createServer((connection) => connection.once('data', (buffer) => {
    const request = JSON.parse(String(buffer))
    assert.equal(request.method, 'ping')
    connection.end(wireLine({ id: request.id, result: { type: 'pong', version: '0.9.5', protocol: 22 } }))
  }))
  t.after(() => { if (server.listening) server.close() })
  const runtime = makeHerdrRuntime(directory, { env: () => env, asset: { name: 'fixture', sha256 },
    download: async () => { downloads++; return bytes },
    spawnServer(path, runEnv) {
      spawns++
      assert.equal(path, join(directory, 'bin/herdr'))
      assert.equal(runEnv.HERDR_PANE_ID, undefined)
      assert.equal(runEnv.HERDR_SOCKET_PATH, socket)
      server.listen(socket)
      return { detail: () => '' }
    },
  })
  await writeHerdrSettings(directory, { autoStartServer: false })
  await assert.rejects(runtime.ensure(), { code: 'server_not_running' })
  assert.equal(downloads, 0)
  await writeHerdrSettings(directory, { autoStartServer: true })
  await Promise.all([runtime.ensure(), runtime.ensure(), runtime.ensure()])
  await runtime.ensure(true)
  assert.equal(spawns, 1)
  assert.equal(downloads, 1)
})

test('explicit startup does not inherit a concurrent automatic refusal with autostart disabled', async (t) => {
  const { directory, socket, env } = await fixture(t)
  await writeHerdrSettings(directory, { autoStartServer: false })
  await writeExecutable(join(env.PATH, 'herdr'))
  let spawns = 0
  const server = createServer((connection) => connection.once('data', (buffer) => {
    const { id } = JSON.parse(String(buffer))
    connection.end(wireLine({ id, result: { type: 'pong', version: '0.9.5', protocol: 22 } }))
  }))
  t.after(() => { if (server.listening) server.close() })
  const runtime = makeHerdrRuntime(directory, { env: () => env, spawnServer() {
    spawns++
    server.listen(socket)
    return { detail: () => '' }
  } })
  await runtime.withEndpoint(async () => {
    const automatic = assert.rejects(runtime.ensure(false), { code: 'server_not_running', message: 'Herdr 自动启动已关闭。' })
    await Promise.all([automatic, runtime.ensure(true), runtime.ensure(true)])
  })
  assert.equal(spawns, 1)
  await runtime.ensure(false)
  assert.equal(spawns, 1)
})

for (const contentLength of [String(128 * 1024 * 1024 + 1), '1', undefined]) {
  test(`managed download rejects oversized releases (Content-Length: ${contentLength ?? 'missing'})`, async (t) => {
    const { directory, env } = await fixture(t)
    let reads = 0
    let cancelled = false
    const chunk = new Uint8Array(1024 * 1024)
    const managed = join(directory, 'bin/herdr')
    await writeExecutable(managed, 'old binary')
    const runtime = makeHerdrRuntime(directory, { env: () => env, asset: { name: 'fixture.zip', sha256 },
      fetchRelease: async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) { reads++; controller.enqueue(chunk) },
        cancel() { cancelled = true },
      }, { highWaterMark: 0 }), { headers: contentLength ? { 'Content-Length': contentLength } : {} }),
      extract: async () => assert.fail('oversized asset reached extraction'),
      spawnServer: () => assert.fail('oversized asset reached startup'),
    })
    await assert.rejects(runtime.ensure(true, true), { code: 'download_too_large' })
    assert.equal(reads, Number(contentLength) > 128 * 1024 * 1024 ? 0 : 129)
    assert.ok(cancelled)
    assert.equal(await readFile(managed, 'utf8'), 'old binary')
  })
}

test('runtime GET stays read-only, authenticated ensure starts, and hook install uses wire target and refreshes', async (t) => {
  const { directory, env } = await fixture(t)
  let state = 'outdated'
  let ensures = 0
  const fake = await startFakeHerdrServer({ handle({ id, method, params }, socket) {
    if (method === 'integration.list') {
      socket.end(wireLine({ id, result: { type: 'integration_list', integrations: [
        { target: 'antigravity_cli', label: 'Antigravity', command: 'agy', available: true, state },
        { target: 'claude', label: 'Claude', command: 'claude', available: false, state: 'not_installed' },
      ] } }))
      return true
    }
    if (method === 'integration.install') {
      assert.deepEqual(params, { target: 'antigravity_cli' })
      state = 'current'
      socket.end(wireLine({ id, result: { type: 'integration_install', details: { messages: [] } } }))
      return true
    }
  } })
  t.after(() => fake.close())
  const binary = join(directory, 'custom')
  await writeExecutable(binary)
  const runtime = makeHerdrRuntime(directory, { env: () => ({ ...env, HERDR_BIN_PATH: binary, HERDR_SOCKET_PATH: fake.path }),
    download: () => Promise.reject(new Error('GET must not download')), spawnServer: () => assert.fail('running server must not be restarted'),
  })
  const commands: CommandRunner['Service'] = { run: ({ args }) => reply(args[0] === 'status'
    ? JSON.stringify({ client: { version: '0.9.5' }, server: { running: true, version: '0.9.5', protocol: 22 } }) : '') }
  const gateway = makeHerdrGateway(commands, undefined, Date.now, makeHerdrSocketClient(() => fake.path), runtime)
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  const daemon = await startTestDaemon({ port: 0, commandRunner: Layer.succeed(CommandRunner, commands),
    herdrGateway: Layer.succeed(HerdrGateway, { ...gateway, ensureRuntime: async (...args) => { ensures++; await gateway.ensureRuntime(...args) } }),
  }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  t.after(daemon.stop)
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const base = `http://127.0.0.1:${(daemon.server.address() as { port: number }).port}/v1/v2/herdr`
  async function request(path: string, expected: number, body?: unknown, auth = true) {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${token}` } : {}) } })
    const data = await response.json()
    assert.equal(response.status, expected, JSON.stringify(data))
    return data
  }
  for (const [method, path] of [['GET', '/ops'], ['POST', '/workers/retired/cleanup'], ['PUT', '/auto-confirm']]) {
    const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}` } })
    assert.equal(response.status, 404, `${method} ${path}`)
  }
  const status = Schema.decodeUnknownSync(HerdrStatusSnapshot)(await request('/status', 200))
  assert.equal(status.runtime?.source, 'custom')
  assert.equal(status.runtime?.protocol, 22)
  assert.equal(ensures, 0)
  await request('/runtime/ensure', 401, {}, false)
  await request('/integrations/install', 401, { target: 'antigravity_cli' }, false)
  await request('/runtime/ensure', 400, { installManaged: 'yes' })
  await request('/runtime/ensure', 400, { extra: true })
  await request('/runtime/ensure', 200, {})
  assert.equal(ensures, 1)
  await request('/integrations/install', 400, { target: 'antigravity_cli', extra: true })
  await request('/integrations/install', 400, { target: 'claude' })
  const hooked = Schema.decodeUnknownSync(HerdrStatusSnapshot)(await request('/integrations/install', 200, { target: 'antigravity_cli' }))
  assert.equal(hooked.runtime?.integrations[0]?.state, 'current')
  assert.equal(fake.requests.filter(({ method }) => method === 'integration.install').length, 1)
})
