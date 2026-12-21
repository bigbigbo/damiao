import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Effect } from 'effect'
import { buildHerdrExecEnv, findHerdrExecutable, makeHerdrGateway } from '../src/platform/herdr-gateway.js'
import { makeHerdrSocketClient } from '../src/platform/herdr-socket-client.js'

test('Herdr wire integration against an isolated server', {
  skip: process.env.DAMIAO_TEST_REAL_HERDR !== '1', timeout: 15_000,
}, async (t) => {
  const binary = await findHerdrExecutable()
  assert.ok(binary, 'Herdr must be installed for this check')
  const directory = await mkdtemp('/tmp/herdr-real-')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'h.sock')
  const codexHome = join(directory, 'codex')
  const env = buildHerdrExecEnv({
    PATH: process.env.PATH, HOME: directory, SHELL: '/bin/sh', HERDR_SOCKET_PATH: path, CODEX_HOME: codexHome,
    XDG_CONFIG_HOME: join(directory, 'config'), XDG_DATA_HOME: join(directory, 'data'),
    XDG_STATE_HOME: join(directory, 'state'), XDG_CACHE_HOME: join(directory, 'cache'), XDG_RUNTIME_DIR: directory,
  })
  const server = spawn(binary, ['server'], { cwd: directory, env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  server.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  const exited = new Promise<void>((resolve) => server.once('close', () => resolve()))
  let serverError: Error | undefined
  server.once('error', (error) => { serverError = error })
  const client = makeHerdrSocketClient(() => path)
  try {
    const gateway = makeHerdrGateway({ run: () => Effect.die('Read-only RPC should not fork') }, undefined, Date.now, client)
    let pong: Awaited<ReturnType<typeof gateway.ping>> | undefined
    for (let attempt = 0; attempt < 80 && server.exitCode === null && !serverError; attempt++) {
      pong = await gateway.ping(AbortSignal.timeout(250)).catch(() => undefined)
      if (pong) break
      await delay(25)
    }
    assert.ok(pong, `Isolated server failed to start\n${serverError ?? stderr}`)
    const status = JSON.parse(execFileSync(binary, ['status', '--json'], { env, encoding: 'utf8', timeout: 3_000 }))
    assert.equal(pong.version, status.client.version)
    assert.ok(pong.protocol >= 22)
    assert.equal(pong.protocol, status.server.protocol)
    assert.equal(status.server.socket, path)
    assert.equal(status.server.running, true)
    assert.equal(status.server.compatible, true)
    const raw = createConnection(path).setEncoding('utf8')
    let responses = ''
    raw.on('data', (chunk) => { responses += chunk })
    try {
      raw.write(['first', 'second'].map((id) => JSON.stringify({ id, method: 'ping', params: {} }) + '\n').join(''))
      await once(raw, 'end', { signal: AbortSignal.timeout(1000) })
      assert.deepEqual(responses.trim().split('\n').map((line) => JSON.parse(line).id), ['first'])
    } finally { raw.destroy() }
    const stream = gateway.subscribeToPanes!([], { onEvent() {}, onStale() {} })
    try {
      await stream.ready
      assert.deepEqual(await gateway.sessionSnapshot(), { workspaces: [], agents: [] })
      assert.deepEqual(await gateway.listAgents(), [])
      assert.deepEqual(await gateway.listWorkspaces(), [])
      await assert.rejects(gateway.listPanes('wZZ'), { code: 'workspace_not_found' })
      assert.ok((await gateway.listIntegrations()).length > 0)
      await assert.rejects(gateway.readVisiblePane('wZZ:pZZ'), { code: 'pane_not_found' })
      await assert.rejects(gateway.readAgentOutput('wZZ:pZZ'), { code: 'agent_not_found' })
      const rejected = gateway.subscribeToPanes!(['wZZ:pZZ'], { onEvent() {}, onStale() {} })
      try { await assert.rejects(rejected.ready, { code: 'pane_not_found' }) } finally { rejected.close() }
    } finally { stream.close() }
    await t.test('single-key skip in a real Codex startup menu', { skip: process.env.DAMIAO_TEST_REAL_CODEX !== '1' }, async () => {
      const project = join(directory, 'project')
      await mkdir(project)
      await mkdir(codexHome)
      const version = execFileSync('codex', ['--version'], { env, encoding: 'utf8', timeout: 3_000 }).trim()
      await writeFile(join(codexHome, 'config.toml'), `[projects."${project}"]\ntrust_level = "trusted"\n`)
      await writeFile(join(codexHome, 'version.json'), JSON.stringify({
        latest_version: '999.0.0', last_checked_at: new Date().toISOString(), dismissed_version: null,
      }))
      const created = JSON.parse(execFileSync(binary, ['workspace', 'create', '--cwd', project, '--no-focus'], {
        env, encoding: 'utf8', timeout: 3_000,
      }))
      const paneId = created.result.root_pane.pane_id as string
      const name = 'm2-menu'
      const startup = spawn(binary, ['agent', 'start', name, '--kind', 'codex', '--pane', paneId, '--timeout', '8000'], {
        env, stdio: 'ignore',
      })
      const startupClosed = once(startup, 'close')
      const screenWhen = async (predicate: (text: string) => boolean) => {
        for (let attempt = 0; attempt < 80; attempt++) {
          const screen = await gateway.readVisiblePane(paneId, 40)
          if (predicate(screen)) return screen
          await delay(35)
        }
        assert.fail('Timed out waiting for the expected Codex screen')
      }
      try {
        await screenWhen((screen) => /› 1\. Update now.*[\s\S]+2\. Skip/.test(screen))
        const agent = await gateway.getAgent(paneId)
        assert.equal(agent.name, name)
        assert.ok(agent.terminalId)
        await gateway.sendAgentKeys(name, ['2'])
        const after = await screenWhen((screen) => /Sign in with ChatGPT/i.test(screen))
        assert.doesNotMatch(after, /1\. Update now/)
        t.diagnostic(`${version}: real default Update now highlight; agent.send_keys ['2'] reached sign-in without a second key`)
      } finally {
        startup.kill('SIGTERM')
        await startupClosed
      }
    })
    t.diagnostic(`version=${pong.version} protocol=${pong.protocol}; single-response EOF, snapshot, lists, read errors and subscription ACK/rejection verified`)
  } finally {
    server.kill('SIGTERM')
    const watchdog = setTimeout(() => { server.kill('SIGKILL') }, 1500)
    try { await exited } finally { clearTimeout(watchdog) }
  }
})
