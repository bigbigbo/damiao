import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { Effect } from 'effect'
import { CommandRunner } from '../src/platform/command-runner.js'
import { buildHerdrExecEnv, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { makeHerdrSocketClient, resolveHerdrSocketPath, type HerdrPaneEvent } from '../src/platform/herdr-socket-client.js'
import { startFakeHerdrServer, wireLine } from './fixtures/fake-herdr-server.js'

test('socket resolution uses the stripped CLI environment and the XDG config root', () => {
  const env = buildHerdrExecEnv({ HOME: '/test/home', PATH: '/bin', HERDR_SESSION: 'shared', HERDR_CONFIG_PATH: '/wrong/file' })
  assert.equal(env.HERDR_SESSION, undefined)
  assert.equal(resolveHerdrSocketPath(env), '/test/home/.config/herdr/herdr.sock')
  assert.equal(resolveHerdrSocketPath({ ...env, XDG_CONFIG_HOME: '/xdg' }), '/xdg/herdr/herdr.sock')
  assert.equal(resolveHerdrSocketPath({ ...env, XDG_CONFIG_HOME: '/xdg', HERDR_SOCKET_PATH: '/explicit.sock' }), '/explicit.sock')
})

test('a custom executable lookup with the live runner leaves socket transport opt-in', async () => {
  const runner = await Effect.runPromise(Effect.provide(CommandRunner, CommandRunner.live))
  const gateway = makeHerdrGateway(runner, async () => '/fixture/herdr')
  assert.equal(gateway.subscribeToPanes, undefined)
  await assert.rejects(gateway.ping(), { code: 'socket_unavailable' })
})

test('ordinary requests use one socket each and handle UTF-8, EOF, IDs, timeouts and cancellation', async (t) => {
  const late = new AbortController()
  const fake = await startFakeHerdrServer({ handle({ id, method }, socket) {
    if (method === 'fragmented') {
      const bytes = Buffer.from(wireLine({ id, result: { type: 'value', value: '窗格 🐈' } }))
      const split = bytes.indexOf(Buffer.from('🐈')) + 2
      socket.write(bytes.subarray(0, split))
      setTimeout(() => socket.end(bytes.subarray(split)), 5).unref()
      return true
    }
    if (method === 'eof') socket.end('{"truncated":')
    else if (method === 'wrong-id') socket.end(wireLine({ id: 'other', result: { type: 'pong' } }))
    else if (method === 'ambiguous') socket.end(wireLine({ id, result: { type: 'pong' }, error: { code: 'busy' } }))
    else if (method === 'invalid-json') socket.end('{bad}\n')
    else if (method === 'late') setTimeout(() => socket.end(wireLine({ id, result: { type: 'too_late' } })), 75).unref()
    else if (method === 'abort') late.abort()
    else return false
    return true
  } })
  t.after(() => fake.close())
  const client = makeHerdrSocketClient(() => fake.path)
  const values = await Promise.all([client.request('ping', {}), client.request('fragmented', {})])
  assert.equal(values[1]?.value, '窗格 🐈')
  assert.equal(fake.connections, 2)
  assert.notEqual(fake.requests[0]?.id, fake.requests[1]?.id)
  const visible = await client.request('pane.read', { pane_id: 'w1:p1', source: 'visible' })
  assert.equal((visible.read as { revision: number }).revision, 0)
  for (const [method, code] of [['eof', 'unexpected_eof'], ['wrong-id', 'invalid_response'],
    ['ambiguous', 'invalid_response'], ['invalid-json', 'invalid_response'], ['missing', 'unknown_method']] as const) {
    await assert.rejects(client.request(method, {}), { code })
  }
  await assert.rejects(client.request('late', {}, { timeoutMs: 15 }), { code: 'timeout' })
  await assert.rejects(client.request('abort', {}, { signal: late.signal }), { code: 'aborted' })
  const before = fake.connections
  await assert.rejects(client.request('ping', {}, { signal: AbortSignal.abort() }), { code: 'aborted' })
  assert.equal(fake.connections, before)

  const raw = createConnection(fake.path).setEncoding('utf8')
  let data = ''
  raw.on('data', (chunk) => { data += chunk })
  raw.write(wireLine({ id: 'first', method: 'ping', params: {} }) + wireLine({ id: 'second', method: 'ping', params: {} }))
  await once(raw, 'end')
  assert.equal(data.trim().split('\n').length, 1)
  assert.equal(JSON.parse(data).id, 'first')
})

test('an oversized unfinished frame is rejected before newline or EOF', async (t) => {
  const fake = await startFakeHerdrServer({ handle(_request, socket) {
    socket.write('{"result":"' + 'x'.repeat(16 * 1024 * 1024))
    return true
  } })
  t.after(() => fake.close())
  const client = makeHerdrSocketClient(() => fake.path)
  await assert.rejects(client.request('ping', {}), { code: 'invalid_response' })
  await eventually(() => fake.activeConnections === 0)
})

test('fixed subscriptions reject missing panes and decode ACK, coalesced frames, loss and EOF', async (t) => {
  let coalesce = false
  let hang = false
  const fake = await startFakeHerdrServer({ handle({ id, method }, socket) {
    if (method !== 'events.subscribe') return false
    if (hang) return true
    if (!coalesce) return false
    socket.end(wireLine({ id, result: { type: 'subscription_started' } })
      + wireLine({ event: 'pane_closed', data: { type: 'pane_closed', pane_id: 'w1:p1', workspace_id: 'w1' } })
      + wireLine({ event: 'pane.agent_status_changed', data: { pane_id: 'w1:p1', workspace_id: 'w1', agent_status: 'done' } })
      + wireLine({ id, error: { code: 'events_lost', message: 'overflow' } }))
    return true
  } })
  t.after(() => fake.close())
  const client = makeHerdrSocketClient(() => fake.path)
  const seen: HerdrPaneEvent[] = []
  const stale: string[] = []
  const handlers = { onEvent: (event: HerdrPaneEvent) => { seen.push(event) }, onStale: ({ code }: { code: string }) => { stale.push(code) } }
  const rejected = client.subscribe([{ type: 'pane.exited' }, { type: 'pane.agent_status_changed', pane_id: 'w1:p2' }], handlers)
  await assert.rejects(rejected.ready, { code: 'pane_not_found' })
  assert.equal(fake.activeSubscriptions, 0)
  assert.equal(stale.length, 0)

  coalesce = true
  const stream = client.subscribe([{ type: 'pane.closed' }, { type: 'pane.agent_status_changed', pane_id: 'w1:p1' }], handlers)
  await stream.ready
  assert.deepEqual(seen, [{ event: 'pane_closed', paneId: 'w1:p1' }, { event: 'pane.agent_status_changed', paneId: 'w1:p1' }])
  assert.deepEqual(stale, ['events_lost'])

  coalesce = false
  const ended = client.subscribe([{ type: 'pane.exited' }], handlers, { timeoutMs: 50 })
  await ended.ready
  await delay(75)
  assert.equal(fake.activeSubscriptions, 1, 'the ACK deadline is cleared for a healthy stream')
  fake.disconnect()
  await eventually(() => stale.includes('unexpected_eof'))
  const closed = client.subscribe([{ type: 'pane.exited' }], handlers)
  await closed.ready
  closed.close()
  await eventually(() => fake.activeConnections === 0)
  assert.deepEqual(stale, ['events_lost', 'unexpected_eof'])

  hang = true
  const pending = client.subscribe([{ type: 'pane.exited' }], handlers)
  await eventually(() => fake.activeConnections === 1)
  pending.close()
  await assert.rejects(pending.ready, { code: 'aborted' })
  await eventually(() => fake.activeConnections === 0)
  const timeout = client.subscribe([{ type: 'pane.exited' }], handlers, { timeoutMs: 20 })
  await assert.rejects(timeout.ready, { code: 'timeout' })
  await eventually(() => fake.activeConnections === 0)
})

async function eventually(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('Timed out waiting for the socket state')
}

test('gateway maps the hot path to the real wire shape and keeps CLI startup semantics', async (t) => {
  const agent = { pane_id: 'w1:p1', name: 'worker', agent: 'fixture', agent_status: 'working', workspace_id: 'w1', tab_id: 'w1:t1' }
  const pane = { pane_id: 'w1:p1', cwd: '/repo' }
  const workspaces = [{ workspace_id: 'w1', label: 'Repo' }]
  const responses: Record<string, object> = {
    'session.snapshot': { type: 'session_snapshot', snapshot: { agents: [agent], workspaces } },
    'agent.list': { type: 'agent_list', agents: [agent] },
    'agent.get': { type: 'agent_info', agent },
    'agent.prompt': { type: 'agent_prompted', agent },
    'agent.explain': { type: 'agent_explain', explain: { state: 'working' } },
    'agent.read': { type: 'pane_read', read: { text: 'worker output\n' } },
    'pane.get': { type: 'pane_info', pane },
    'pane.list': { type: 'pane_list', panes: [pane] },
    'workspace.list': { type: 'workspace_list', workspaces },
    'integration.list': { type: 'integration_list', integrations: [{ target: 'antigravity_cli', label: 'Fixture', command: 'fixture', available: true, state: 'outdated' }] },
    'integration.install': { type: 'integration_install', details: { messages: ['Updated'] } },
    ...Object.fromEntries(['agent.send_keys', 'pane.send_keys', 'pane.send_input', 'pane.send_text'].map((method) => [method, { type: 'ok' }])),
  }
  const fake = await startFakeHerdrServer({ handle({ id, method }, socket) {
    const result = responses[method]
    if (!result) return false
    socket.end(wireLine({ id, result }))
    return true
  } })
  t.after(() => fake.close())
  const calls: string[][] = []
  const gateway = makeHerdrGateway({ run({ args }) {
    calls.push([...args])
    const stdout = args[0] === 'status' ? JSON.stringify({ client: { version: '0.9.5' }, server: { running: true } }) : ''
    return Effect.succeed({ stdout, stderr: '' })
  } }, async () => '/fixture/herdr', Date.now, makeHerdrSocketClient(() => fake.path))
  assert.equal((await gateway.ping()).protocol, 22)
  assert.equal((await gateway.sessionSnapshot()).agents[0]?.tab_id, 'w1:t1')
  assert.equal((await gateway.listAgents())[0]?.paneId, 'w1:p1')
  assert.equal((await gateway.getAgent('worker')).status, 'working')
  assert.deepEqual(await gateway.explainAgent('worker'), { state: 'working' })
  assert.deepEqual(await gateway.listPanes('w1'), [{ paneId: 'w1:p1', cwd: '/repo' }])
  assert.deepEqual(await gateway.getPane('w1:p1'), { paneId: 'w1:p1', cwd: '/repo', terminalId: null, agentKind: null })
  assert.equal((await gateway.listWorkspaces())[0]?.label, 'Repo')
  assert.equal(await gateway.readPane('w1:p1', 120), '终端 🐱\n')
  assert.equal(await gateway.readVisiblePane('w1:p1'), '终端 🐱\n')
  assert.equal(await gateway.readAgentOutput('worker'), 'worker output\n')
  await gateway.sendAgentKeys('worker', ['ctrl+c'])
  await gateway.sendKeys('w1:p1', ['shift+tab'])
  await gateway.sendPaneInput('w1:p1', { text: '你好', keys: ['enter'] })
  await gateway.promptAgent({ target: 'worker', prompt: 'start', waitForStart: true })
  for (const empty of [{}, { text: '' }, { keys: [] }, { text: '', keys: [] }]) {
    await assert.rejects(gateway.sendPaneInput('w1:p1', empty), { code: 'invalid_input' })
  }
  await gateway.sendPaneText('w1:p1', 'hello')
  for (const key of ['--help', '+a', 'ctrl++c', 'ctrl+c;ls', 'shift+ tab', 'ctrl+c\n']) {
    await assert.rejects(gateway.sendKeys('w1:p1', [key]), { code: 'invalid_keys' })
  }
  assert.equal((await gateway.listIntegrations())[0]?.state, 'outdated')
  assert.deepEqual(await gateway.installIntegration('antigravity_cli'), { messages: ['Updated'] })
  const params = (method: string) => fake.requests.filter((request) => request.method === method).map((row) => row.params)
  assert.deepEqual(params('pane.read'), [{ pane_id: 'w1:p1', source: 'recent_unwrapped', lines: 120 }, { pane_id: 'w1:p1', source: 'visible', lines: 40 }])
  assert.deepEqual(params('agent.prompt'), [{ target: 'worker', text: 'start', wait: {
    until: ['working', 'done', 'blocked'], timeout_ms: 6000,
  } }])
  assert.deepEqual(params('pane.send_input'), [{ pane_id: 'w1:p1', text: '你好', keys: ['enter'] }])
  assert.deepEqual(params('integration.install'), [{ target: 'antigravity_cli' }])
  assert.deepEqual(calls, [])
  await gateway.startAgent({ name: 'worker', kind: 'fixture', paneId: 'w1:p1', args: ['--flag'] })
  assert.deepEqual(calls, [['agent', 'start', 'worker', '--kind', 'fixture', '--pane', 'w1:p1', '--timeout', '30000', '--', '--flag']])
  const beforeProbe = fake.requests.length
  assert.deepEqual((await gateway.probeStatus(true)).integrationWarnings, ['antigravity_cli: outdated'])
  assert.deepEqual(calls.slice(1), [['status', '--json']])
  assert.deepEqual(fake.requests.slice(beforeProbe).map(({ method }) => method), ['integration.list'])

  responses['agent.list'] = { type: 'agent_list' }
  await assert.rejects(gateway.listAgents(), { code: 'invalid_response' })
  await fake.close()
  await assert.rejects(gateway.listAgents(), { code: 'server_not_running' })
  await assert.rejects(gateway.sendKeys('w1:p1', ['enter']), { code: 'server_not_running' })
  assert.equal(calls.length, 2)
})

test('CLI fallback uses an activation-only wait and sends text before keys', async () => {
  const calls: { args: readonly string[]; timeoutMs?: number }[] = []
  const gateway = makeHerdrGateway({ run({ args, timeoutMs }) {
    calls.push({ args, timeoutMs })
    return Effect.succeed({ stdout: '', stderr: '' })
  } }, async () => '/fixture/herdr')
  await gateway.promptAgent({ target: 'worker', prompt: 'start', waitForStart: true })
  await gateway.promptAgent({ target: 'worker', prompt: 'continue' })
  await gateway.sendPaneInput('w1:p1', { text: '-a', keys: ['Enter'] })
  assert.deepEqual(calls, [
    { args: ['agent', 'prompt', 'worker', '--wait', '--until', 'working', '--until', 'done', '--until', 'blocked', '--timeout', '6000', 'start'], timeoutMs: 8000 },
    { args: ['agent', 'prompt', 'worker', 'continue'], timeoutMs: 10_000 },
    { args: ['pane', 'send-text', 'w1:p1', '--', '-a'], timeoutMs: 10_000 },
    { args: ['pane', 'send-keys', 'w1:p1', 'Enter'], timeoutMs: 10_000 },
  ])
})
