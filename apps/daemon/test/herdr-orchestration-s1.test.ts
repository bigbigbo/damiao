import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { HerdrStatusSnapshot, type HerdrAvailabilityState, type LocalCliProbeItem, type OrchestrationPreferencesPayload } from '@damiao/contracts'
import { Deferred, Effect, Layer, Schema } from 'effect'
import { BrainInference, type InferenceRequest } from '../src/contexts/brain/domain.js'
import { makeOrchestrationDraftGenerator } from '../src/contexts/brain/orchestration-draft.js'
import { OrchestrationPreferences } from '../src/contexts/brain/orchestration-prefs.js'
import { makeCodingCliProbe, probeLocalClis } from '../src/contexts/connectors/cli-probes.js'
import { buildSystemPrompt } from '../src/contexts/brain/infra.js'
import { scaffoldAgentHomeLayout } from '../src/edge/agent-home.js'
import { startDaemon } from '../src/edge/server.js'
import { CommandError, CommandRunner, type CommandRequest } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { buildHerdrExecEnv, HERDR_TARGET_PATTERN, HerdrGateway, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

const installed = '/fixture/bin/herdr'
const oldIntegration = 'codex: outdated (v7 < v10) (/fixture/agent-state.sh)'
const reply = (stdout: string) => Effect.succeed({ stdout, stderr: '' })
const skill = '---\nname: herdr\ndescription: Control Herdr.\n---\n# Herdr\n'

function observedStatus(state: HerdrAvailabilityState, restart = false) {
  const running = state !== 'stopped'
  return JSON.stringify({
    client: { version: '0.9.5', protocol: 22, binary: installed, session: null },
    server: {
      status: running ? 'running' : 'not_running', running,
      version: running ? '0.9.5' : null, protocol: running ? 22 : null,
      compatible: running ? true : null, endpoint_compatible: running ? state !== 'incompatible' : null,
      restart_needed: restart, socket: '/fixture/herdr.sock',
    },
    update: { restart_needed: restart, server_binary_stale: false },
  })
}

test('probe matches real Herdr responses, caches ready for 30s, debounces failures, and recovers immediately', async () => {
  let raw: HerdrAvailabilityState = 'absent'
  let now = 0
  let syntaxError = false
  let integrationFailure = false
  let restart = false
  const calls: CommandRequest[] = []
  const runner: CommandRunner['Service'] = {
    run(request) {
      calls.push(request)
      if (request.args.join(' ') === 'status --json' && !syntaxError) return reply(observedStatus(raw, restart))
      if (request.args.join(' ') === 'integration status' && !integrationFailure) {
        return reply(`pi: not installed (/fixture/pi.ts)\n${oldIntegration}\n`)
      }
      return Effect.fail(new CommandError({
        ...request, message: 'Command failed', code: null, exitCode: 2, stdout: '',
        stderr: syntaxError ? "error: unexpected argument '--json' found" : '',
      }))
    },
  }
  const gateway = makeHerdrGateway(runner, async () => raw === 'absent' ? null : installed, () => now)
  assert.equal((await gateway.probeStatus()).state, 'absent')
  assert.equal(calls.length, 0)
  raw = 'stopped'
  assert.equal((await gateway.probeStatus()).state, 'stopped')
  raw = 'incompatible'
  assert.equal((await gateway.probeStatus()).state, 'incompatible')
  syntaxError = true
  assert.equal((await gateway.probeStatus()).state, 'incompatible')
  syntaxError = false
  raw = 'ready'
  const [status, concurrent] = await Promise.all([gateway.probeStatus(), gateway.probeStatus()])
  assert.deepEqual(status, concurrent)
  assert.equal(status.state, 'ready')
  assert.equal(status.version, '0.9.5')
  assert.equal(status.binaryPath, installed)
  assert.deepEqual(status.integrationWarnings, [oldIntegration])
  assert.equal(calls.filter(({ args }) => args[0] === 'integration').length, 1)
  now = 29_999
  raw = 'stopped'
  assert.equal(await gateway.probeStatus(), status)
  now++
  assert.equal(await gateway.probeStatus(), status, 'first failure keeps the last ready snapshot')
  assert.equal((await gateway.probeStatus()).state, 'stopped')
  raw = 'ready'
  integrationFailure = true
  restart = true
  const healthy = await gateway.probeStatus()
  assert.equal(healthy.state, 'ready')
  assert.match(healthy.detail, /重启/)
  assert.deepEqual(healthy.integrationWarnings, [])
  raw = 'stopped'
  assert.equal((await gateway.probeStatus(true)).state, 'stopped', 'manual refresh reports the first failure')
  assert.equal(calls.find(({ args }) => args[0] === 'status')?.timeoutMs, 3000)
  assert.equal(calls.find(({ args }) => args[0] === 'integration')?.timeoutMs, 2000)
})

test('real socket failures invalidate the ready cache and a manual refresh can join an in-flight automatic probe', async () => {
  let state: HerdrAvailabilityState = 'ready'
  let statusCalls = 0
  const gateway = makeHerdrGateway({ run(request) {
    if (request.args[0] === 'status') {
      statusCalls++
      return reply(observedStatus(state))
    }
    if (request.args[0] === 'integration') return reply('')
    return Effect.fail(new CommandError({
      ...request, message: 'Command failed', code: null, exitCode: 1, stdout: '',
      stderr: '{"error":{"code":"server_not_running","message":"no herdr server is running at /fixture/herdr.sock"}}',
    }))
  } }, async () => installed, () => 0)

  assert.equal((await gateway.probeStatus()).state, 'ready')
  state = 'stopped'
  await assert.rejects(Effect.runPromise(gateway.run(['agent', 'list'])))
  assert.equal((await gateway.probeStatus()).state, 'ready')
  assert.equal(statusCalls, 2, 'a tool connection error expires the TTL before the automatic debounce')
  state = 'ready'
  await gateway.probeStatus()
  state = 'stopped'
  await assert.rejects(Effect.runPromise(gateway.run(['agent', 'list'])))
  const automatic = gateway.probeStatus()
  const manual = gateway.probeStatus(true)
  assert.equal((await manual).state, 'stopped')
  assert.equal(await automatic, await manual)
  assert.equal(statusCalls, 4)
})

test('the connection CLI probe preserves the stopped and incompatible Herdr states', async () => {
  let state: HerdrAvailabilityState = 'stopped'
  const runner: CommandRunner['Service'] = { run: () => reply(observedStatus(state)) }
  const gateway = makeHerdrGateway(runner, async () => installed)
  for (const next of ['stopped', 'incompatible'] as const) {
    state = next
    const snapshot = await probeLocalClis(runner, async () => null, 'darwin', gateway)
    const herdr = snapshot.items.find(({ id }) => id === 'herdr')
    assert.equal(herdr?.status, next)
    assert.equal(herdr?.path, installed)
  }
})

test('bootstrap coalesces concurrent attempts and remembers invalid output and failed commands per binary', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-skill-bootstrap-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const calls: string[] = []
  const runner: CommandRunner['Service'] = { run(request) {
    calls.push(request.command)
    if (request.command === installed) return reply('usage: herdr')
    if (request.command.endsWith('/failed')) return Effect.fail(new CommandError({
      ...request, message: 'unsupported', code: null, exitCode: 2, stdout: '', stderr: '',
    }))
    return reply(skill)
  } }
  const gateway = makeHerdrGateway(runner)
  await Promise.all([gateway.bootstrapSkill(directory, installed), gateway.bootstrapSkill(directory, installed)])
  await gateway.bootstrapSkill(directory, installed)
  await gateway.bootstrapSkill(directory, '/fixture/bin/failed')
  await gateway.bootstrapSkill(directory, '/fixture/bin/failed')
  const path = join(directory, 'skills/herdr/SKILL.md')
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await gateway.bootstrapSkill(directory, '/fixture/bin/compatible')
  assert.equal(await readFile(path, 'utf8'), skill)
  assert.deepEqual(calls, [installed, '/fixture/bin/failed', '/fixture/bin/compatible'])
})

test('coding CLI lookup finds user binaries with launchd PATH and shares cache until expiry or manual refresh', async (context) => {
  const home = await mkdtemp(join(tmpdir(), 'damiao-launchd-path-'))
  const before = { HOME: process.env.HOME, PATH: process.env.PATH }
  context.after(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  })
  const bin = join(home, '.local/bin')
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'codex'), '', { mode: 0o700 })
  Object.assign(process.env, { HOME: home, PATH: '/usr/bin' })
  let now = 0
  let versionCalls = 0
  const cached = makeCodingCliProbe({ run(request) {
    if (request.command === join(bin, 'codex')) {
      assert.deepEqual(request.args, ['--version'])
      assert.ok(request.env?.PATH?.split(delimiter).includes(bin))
      return reply(`codex ${++versionCalls}`)
    }
    return reply('fixture')
  } }, () => now)
  const [first, concurrent] = await Promise.all([cached.probe(), cached.probe()])
  assert.equal(first, concurrent)
  assert.equal(first.find(({ id }) => id === 'codex')?.status, 'ready')
  assert.equal(first.find(({ id }) => id === 'codex')?.path, join(bin, 'codex'))
  now += 5 * 60_000 - 1
  assert.equal(await cached.probe(), first)
  assert.equal(versionCalls, 1)
  now++
  await cached.probe()
  assert.equal(versionCalls, 2)
  await cached.probe(true)
  assert.equal(versionCalls, 3)
})

test('command environment strips caller context, preserves the socket, and target validation handles base-62 IDs', () => {
  const original = {
    HERDR_ENV: '1', HERDR_PANE_ID: 'wV:pG', HERDR_TAB_ID: 'wV:tE', HERDR_WORKSPACE_ID: 'wV',
    HERDR_SOCKET_PATH: '/custom/herdr.sock', PATH: ['/usr/bin', '', '.', '/usr/bin'].join(delimiter),
  }
  const env = buildHerdrExecEnv(original)
  assert.equal(original.HERDR_PANE_ID, 'wV:pG')
  assert.equal(env.HERDR_SOCKET_PATH, original.HERDR_SOCKET_PATH)
  for (const key of ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID']) assert.ok(!(key in env), key)
  assert.deepEqual(env.PATH?.split(delimiter), [
    '/usr/bin', join(homedir(), '.local/bin'), join(homedir(), '.npm-global/bin'), join(homedir(), '.bun/bin'),
    '/opt/homebrew/bin', '/usr/local/bin',
  ])
  for (const id of ['wV:pG', 'w4:pQ', 'w6F:p1', 'worker_2']) assert.match(id, HERDR_TARGET_PATTERN)
  for (const id of ['Worker', 'wV:t1', 'w6F:p1;close', '--help', 'agent\n']) assert.doesNotMatch(id, HERDR_TARGET_PATTERN)
})

test('both front chat scopes assemble state-appropriate prompts and the new-user scaffold has no orchestration defaults', async (context) => {
  for (const scope of ['main', 'side_chat'] as const) {
    const orchestration = 'Use an independent reviewer.'
    const base = buildSystemPrompt(scope)
    assert.doesNotMatch(base, /herdr_(?:dispatch|status|reply|cleanup)|ORCHESTRATION\.md|HERDR_ENV/i)
    for (const state of ['ready', 'absent', 'stopped', 'incompatible'] as const) {
      const prompt = buildSystemPrompt(scope, { state, skillEnabled: true, orchestration })
      assert.doesNotMatch(prompt, /\bagy\b|\bcodex\b/)
      if (state === 'ready') {
        assert.match(prompt, /HERDR_ENV=1/)
        assert.match(prompt, /--no-focus/)
        assert.match(prompt, /herdr_status/)
        assert.match(prompt, /只问一次/)
        assert.match(prompt, new RegExp(`## ORCHESTRATION.md\n${orchestration}`))
      } else {
        assert.doesNotMatch(prompt, /herdr_status|ORCHESTRATION\.md/)
        if (state === 'absent') assert.equal(prompt, base)
        else assert.match(prompt, state === 'stopped' ? /前台派工时会尝试启动 Herdr/ : /客户端与服务端版本/)
      }
      assert.equal(buildSystemPrompt(scope, { state, skillEnabled: false, orchestration }), base)
    }
  }
  const directory = await mkdtemp(join(tmpdir(), 'damiao-scaffold-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  await scaffoldAgentHomeLayout(directory)
  assert.doesNotMatch(await readFile(join(directory, 'AGENTS.md'), 'utf8'), /herdr|yolo|agy|codex/i)
})

async function apiFixture(context: TestContext, holdForeground?: Deferred.Deferred<void>) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-herdr-api-'))
  const directory = join(root, 'agent')
  const bin = join(root, 'bin')
  await mkdir(bin)
  await mkdir(join(directory, 'memory'), { recursive: true })
  await writeFile(join(bin, 'codex'), '', { mode: 0o700 })
  await writeFile(join(directory, 'memory/USER.md'), '# Preferred review flow')
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH, DAMIAO_DIR: process.env.DAMIAO_DIR }
  Object.assign(process.env, { HOME: root, PATH: bin, DAMIAO_DIR: directory })

  let state: HerdrAvailabilityState = 'ready'
  let draft = '```markdown\n## 分工习惯\n交给独立代理复审。\n```'
  const requests: InferenceRequest[] = []
  const calls: CommandRequest[] = []
  const commands: CommandRunner['Service'] = {
    run(request) {
      calls.push(request)
      if (request.command === join(bin, 'codex')) return reply('codex-cli 1.0')
      if (request.args[0] === 'status') return reply(observedStatus(state))
      if (request.args[0] === 'integration') return reply(oldIntegration)
      if (request.args[0] === '--skill') return reply(skill)
      if (request.args[0] === '--version') return reply('fixture')
      assert.fail(request.args.join(' '))
    },
  }
  const gateway = makeHerdrGateway(commands, async () => state === 'absent' ? null : installed)
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try { await daemon?.stop() } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(root, { recursive: true, force: true })
    }
  })
  daemon = await startDaemon({
    port: 0,
    commandRunner: Layer.succeed(CommandRunner, commands),
    herdrGateway: Layer.succeed(HerdrGateway, gateway),
    herdrPollIntervalMs: 60_000,
    inference: Layer.succeed(BrainInference, { infer: (request) => {
      requests.push(request)
      if (request.disableAllTools) return Effect.succeed(draft)
      return holdForeground ? Deferred.await(holdForeground).pipe(Effect.as('Done.')) : Effect.succeed('Done.')
    } }),
  })
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  async function json<T>(path: string, status: number | readonly number[], method = 'GET', body?: object): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${(address as { port: number }).port}/v1${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3000),
    })
    const data = await response.json()
    assert.ok((typeof status === 'number' ? [status] : status).includes(response.status), JSON.stringify(data))
    return data as T
  }
  return { json, directory, requests, calls, daemon, gateway, setState(next: HerdrAvailabilityState) { state = next }, setDraft(next: string) { draft = next } }
}

const prefix = '/v2/herdr'
const orchestrationRoute = `${prefix}/orchestration`

test('authenticated settings bootstrap the skill, share its toggle, save atomically, and generate an isolated draft', async (context) => {
  const { json, directory, requests, calls, setDraft } = await apiFixture(context)
  const status = await json<HerdrStatusSnapshot>(`${prefix}/status`, 200)
  assert.equal(status.state, 'ready')
  assert.equal(status.skillEnabled, true)
  assert.deepEqual(status.integrationWarnings, [oldIntegration])
  assert.ok(status.detectedCodingClis.some(({ command, status, authState }) =>
    command === 'codex' && status === 'ready' && authState === 'unknown'))
  assert.ok(status.detectedCodingClis.some(({ command }) => command === 'claude'))
  assert.throws(() => Schema.decodeUnknownSync(HerdrStatusSnapshot)({ ...status, checkedAt: 'invalid' }))
  assert.equal(await readFile(join(directory, 'skills/herdr/SKILL.md'), 'utf8'), skill)
  await json(`${prefix}/enabled`, 200, 'PUT', { enabled: false })
  const skills = await json<{ skills: { name: string; enabled: boolean }[] }>('/capabilities', 200)
  assert.equal(skills.skills.find(({ name }) => name === 'herdr')?.enabled, false)
  await json('/capabilities', 200, 'POST', { action: 'skill', name: 'herdr', enabled: true })
  assert.equal((await json<HerdrStatusSnapshot>(`${prefix}/status?refresh=1`, 200)).skillEnabled, true)
  assert.equal(calls.filter(({ args }) => args[0] === '--skill').length, 1)
  const codexCalls = () => calls.filter(({ command, args }) => command.endsWith('/codex') && args[0] === '--version').length
  assert.equal(codexCalls(), 2, 'manual refresh re-runs CLI version probes')
  await json(`${prefix}/status`, 200)
  assert.equal(codexCalls(), 2, 'ordinary status uses the CLI cache')

  const initial = await json<OrchestrationPreferencesPayload>(orchestrationRoute, 200)
  assert.equal(initial.fallbackSource, 'user_md')
  assert.equal(initial.exists, false)
  assert.equal(initial.maxChars, 4096)
  const generated = await json<{ draft: string }>(`${orchestrationRoute}/generate`, 200, 'POST', { prompt: '' })
  assert.equal(generated.draft, '## 分工习惯\n交给独立代理复审。')
  assert.deepEqual(await json(orchestrationRoute, 200), initial)
  await assert.rejects(readFile(initial.path), { code: 'ENOENT' })
  assert.equal(codexCalls(), 2, 'draft generation shares the status cache')
  const inference = requests.at(-1)!
  assert.equal(inference.sessionMode, 'ephemeral')
  assert.equal(inference.disableAllTools, true)
  assert.equal(inference.thinkingOverride, 'off')
  assert.deepEqual(inference.tools, [])
  assert.deepEqual(inference.context.history, [])
  assert.match(inference.instructions, /不能|不要编造/)
  assert.match(inference.context.message.content, /"name":"codex","status":"ready","authState":"unknown"/)

  const preferences = await json<OrchestrationPreferencesPayload>(orchestrationRoute, 200, 'PUT', {
    content: generated.draft, expectedRevision: initial.revision,
  })
  assert.ok(preferences.exists)
  assert.equal(preferences.fallbackSource, null)
  const allowedStatuses = [200, 409]
  const concurrent = await Promise.all([
    json<{ content?: string; error?: string }>(orchestrationRoute, allowedStatuses, 'PUT', { content: '# Next A', expectedRevision: preferences.revision }),
    json<{ content?: string; error?: string }>(orchestrationRoute, allowedStatuses, 'PUT', { content: '# Next B', expectedRevision: preferences.revision }),
  ])
  assert.equal(concurrent.filter(({ error }) => error).length, 1)
  const saved = concurrent.find(({ content }) => content)?.content
  assert.match(saved ?? '', /^# Next [AB]$/)
  await json(orchestrationRoute, 409, 'PUT', { content: '# Stale', expectedRevision: initial.revision })
  await json(orchestrationRoute, 400, 'PUT', { content: 'a'.repeat(4097), expectedRevision: preferences.revision })
  assert.equal(await readFile(initial.path, 'utf8'), saved)

  setDraft('Start the CLI with --dangerously-skip-permissions')
  await json(`${orchestrationRoute}/generate`, 503, 'POST', { prompt: 'Add a reviewer' })
  assert.equal(JSON.parse(requests.at(-1)!.context.message.content).currentMarkdown, saved)
  assert.equal(await readFile(initial.path, 'utf8'), saved)

  const longValidDraft = 'a'.repeat(2500)
  setDraft(longValidDraft)
  const longGenerated = await json<{ draft: string }>(`${orchestrationRoute}/generate`, 200, 'POST', { prompt: 'Expand rules' })
  assert.equal(longGenerated.draft, longValidDraft)
  assert.match(requests.at(-1)!.instructions, /4096/)

  setDraft('a'.repeat(4097))
  const tooLong = await json<{ error: string }>(`${orchestrationRoute}/generate`, 503, 'POST', { prompt: 'Too long' })
  assert.match(tooLong.error, /4096/)
})

test('draft inference starts while chat holds the provider permit and sees the unsaved editor text', async (context) => {
  const hold = Deferred.makeUnsafe<void>()
  const { json, requests, directory, daemon } = await apiFixture(context, hold)
  const path = join(directory, 'memory/ORCHESTRATION.md')
  await writeFile(path, '# Saved preferences')
  try {
    await json('/messages', 201, 'POST', { clientRequestId: randomUUID(), expectedVersion: 0, content: 'Foreground hold' })
    for (let attempt = 0; !requests.some(({ disableAllTools }) => !disableAllTools) && attempt < 200; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(requests[0]?.context.message.content, 'Foreground hold')
    const draft = await json<{ draft: string }>(`${orchestrationRoute}/generate`, 200, 'POST', {
      prompt: 'Add QA', currentMarkdown: '# Unsaved preferences',
    })
    assert.match(draft.draft, /分工习惯/)
    assert.equal(JSON.parse(requests.at(-1)!.context.message.content).currentMarkdown, '# Unsaved preferences')
    assert.equal(await readFile(path, 'utf8'), '# Saved preferences')
    assert.equal(requests.length, 2)
  } finally {
    await daemon.runtime.runPromise(Deferred.succeed(hold, undefined))
  }
})

test('draft inference receives every CLI status verbatim, with authentication only when reported', async () => {
  const evidence = [
    { status: 'ready', authState: 'unknown' },
    { status: 'needs_login' },
    { status: 'missing', authState: 'not_applicable' },
    { status: 'error', authState: 'unknown' },
    { status: 'stopped' },
    { status: 'incompatible' },
  ] satisfies Pick<LocalCliProbeItem, 'status' | 'authState'>[]
  const clis = evidence.map((state, i): LocalCliProbeItem => ({
    ...state, id: `example-${i}`, name: `Example ${i}`, command: `fixture-${i}`, path: null,
    version: null, installUrl: null, detail: '', authHint: 'fixture login hint',
  }))
  const generate = makeOrchestrationDraftGenerator({
    config: { directory: '/fixture', token: 'fixture' },
    codingClis: { probe: async () => clis },
    orchestration: new OrchestrationPreferences('/fixture'),
    engine: { infer(request) {
      assert.deepEqual(JSON.parse(request.context.message.content).localClis,
        evidence.map((state, i) => ({ name: `fixture-${i}`, ...state })))
      return Effect.succeed('# Draft')
    } },
  })
  assert.deepEqual(await Effect.runPromise(generate({ prompt: 'Draft a plan', currentMarkdown: '' })), { draft: '# Draft' })
})

test('settings preserve oversized disk content and skip empty USER fallback', async (context) => {
  const { json, directory } = await apiFixture(context)
  await writeFile(join(directory, 'memory/USER.md'), '  \n   ')
  const empty = await json<OrchestrationPreferencesPayload>(orchestrationRoute, 200)
  assert.equal(empty.fallbackSource, null)
  const oversized = 'a'.repeat(4096) + 'keep the tail'
  await writeFile(empty.path, oversized)
  const snapshot = await json<OrchestrationPreferencesPayload>(orchestrationRoute, 200)
  assert.equal(snapshot.content, oversized)
  assert.equal(snapshot.exists, true)
  await json(orchestrationRoute, 400, 'PUT', { content: oversized, expectedRevision: snapshot.revision })
  assert.equal(await readFile(empty.path, 'utf8'), oversized)
  const reduced = await json<OrchestrationPreferencesPayload>(orchestrationRoute, 200, 'PUT', {
    content: 'keep the tail', expectedRevision: snapshot.revision,
  })
  assert.equal(reduced.content, 'keep the tail')
})

test('actual foreground turns receive Herdr tools only when permitted, with management available for unresolved watches', async (context) => {
  const { json, requests, directory, daemon, setState, gateway } = await apiFixture(context)
  const store = await daemon.runtime.runPromise(SqliteStore)
  const toolNames = (request: InferenceRequest) => request.tools.map(({ name }) => name).filter((name) => name.includes('herdr')).sort()
  async function send(content: string, thread?: { id: string; version: number }) {
    const route = thread ? `/threads/${thread.id}/messages` : '/messages'
    const { message } = await json<{ message: { id: string } }>(route, 201, 'POST', {
      clientRequestId: randomUUID(), expectedVersion: thread?.version ?? 0, content,
    })
    for (let attempt = 0; attempt < 200; attempt++) {
      const request = requests.find(({ context }) => context.message.id === message.id)
      if (request) return { message, request }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return assert.fail('Timed out waiting for foreground inference')
  }
  await writeFile(join(directory, 'memory/ORCHESTRATION.md'), '# Team preferences')
  const ready = await send('Ready')
  assert.deepEqual(toolNames(ready.request), ['herdr_cleanup', 'herdr_dispatch', 'herdr_reply', 'herdr_status'])
  assert.equal(ready.request.instructions.match(/## ORCHESTRATION\.md\n# Team preferences/g)?.length, 1)
  assert.equal(ready.request.herdrEnvironment?.orchestration, undefined)
  const thread = await json<{ id: string; version: number }>('/threads', 201, 'POST', {
    clientRequestId: randomUUID(), expectedVersion: 0, title: '工位排障',
  })
  const side = await send('检查当前旁聊工位', thread)
  assert.equal(side.request.context.message.threadId, thread.id)
  assert.ok(toolNames(side.request).includes('herdr_reply'))

  setState('stopped')
  await gateway.probeStatus(true)
  assert.deepEqual(toolNames((await send('Stopped with no watch')).request), [])
  await daemon.runtime.runPromise(store.write(({ db }) => {
    db.prepare(`INSERT INTO herdr_sessions
      (id, origin_message_id, goal, needs_attention, status, created_at, updated_at)
      VALUES ('watch-attention', ?, 'Review', 1, 'active', ?, ?)`)
      .run(ready.message.id, new Date().toISOString(), new Date().toISOString())
  }))
  const withAttention = await send('Stopped with unresolved watch')
  assert.deepEqual(toolNames(withAttention.request), ['herdr_cleanup', 'herdr_reply', 'herdr_status'])
  const cancel = withAttention.request.tools.find(({ name }) => name === 'herdr_cleanup')!
  assert.deepEqual(await cancel.execute({ mode: 'stop', sessionId: 'watch-attention' }), { status: 'stopped', sessionId: 'watch-attention' })
  assert.deepEqual(toolNames((await send('Stopped after cancellation')).request), [])
  setState('ready')
  await json(`${prefix}/enabled`, 200, 'PUT', { enabled: false })
  const disabled = await send('Disabled')
  assert.deepEqual(toolNames(disabled.request), [])
  assert.equal(disabled.request.herdrEnvironment?.skillEnabled, false)
  assert.equal(disabled.request.herdrEnvironment?.orchestration, undefined)

  await json(`${prefix}/enabled`, 200, 'PUT', { enabled: true })
  const path = join(directory, 'memory/ORCHESTRATION.md')
  await rm(path)
  await mkdir(path)
  const unreadable = await send('Unreadable orchestration file')
  assert.doesNotMatch(unreadable.request.instructions, /## ORCHESTRATION\.md\n/)
  assert.ok(toolNames(unreadable.request).includes('herdr_status'))
  await writeFile(join(directory, 'skills.json'), '{broken')
  const corrupted = await send('Unreadable skill settings')
  assert.equal(corrupted.request.herdrEnvironment?.state, 'ready')
  assert.equal(corrupted.request.herdrEnvironment?.skillEnabled, false)
  assert.deepEqual(toolNames(corrupted.request), [])
})
