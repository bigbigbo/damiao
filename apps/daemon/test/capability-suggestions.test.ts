import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  CapabilitySuggestionRef, OnboardingStatus, type Bootstrap, type MessagePage, type MessageResult, type OnboardingUpdatedSummary, type Thread,
} from '@damiao/contracts'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { BrainInference, BrainService, type InferenceRequest } from '../src/contexts/brain/domain.js'
import { toValidPiSessionId } from '../src/contexts/brain/pi-session.js'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SCHEMA_VERSION, SqliteStore } from '../src/platform/sqlite-store.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

const token = 'a'.repeat(64)
const payload = (category: CapabilitySuggestionRef['category']) =>
  ({ category, targetTab: category, reasonSummary: 'The current task needs this capability.' })
const suggestions = (page: MessagePage) => page.messages.flatMap(({ refs }) => refs.filter(Schema.is(CapabilitySuggestionRef)))
const findTool = (request: InferenceRequest) => request.tools.find(({ name }) => name === 'suggest_capability_setup')

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-capability-test-'))
  const config = Layer.succeed(DaemonConfig, { directory, home: directory, piAgentDir: join(directory, 'pi'), token })
  const daemons: Awaited<ReturnType<typeof startTestDaemon>>[] = []
  t.after(async () => {
    try { for (const daemon of daemons) await daemon.stop() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
  const originalFlag = process.env.DAMIAO_CAPABILITY_SUGGESTIONS
  delete process.env.DAMIAO_CAPABILITY_SUGGESTIONS
  t.after(() => {
    if (originalFlag === undefined) delete process.env.DAMIAO_CAPABILITY_SUGGESTIONS
    else process.env.DAMIAO_CAPABILITY_SUGGESTIONS = originalFlag
  })
  let serial = 0
  const command = () => ({ clientRequestId: `fixture-${++serial}`, expectedVersion: 0 })
  async function start(infer?: (request: InferenceRequest) => Promise<string>) {
    const daemon = await startTestDaemon({
      port: 0, config, connectors: { autoPoll: false }, clock: TestClock.layer(),
      ...(infer ? { inference: Layer.succeed(BrainInference, { infer: (request) => Effect.promise(() => infer(request)) }) } : {}),
    })
    daemons.push(daemon)
    const address = daemon.server.address()
    assert.ok(typeof address === 'object' && address)
    const api = async <A>(path: string, expected: number, body?: unknown, authorized = true): Promise<A> => {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', ...(authorized ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5000),
      })
      const result = await response.json()
      assert.equal(response.status, expected, JSON.stringify(result))
      return result as A
    }
    return {
      ...daemon, api,
      send: (path = '/messages') => api<MessageResult>(path, 201, { ...command(), content: 'Please finish this example task.' }),
      decline: (capability: CapabilitySuggestionRef['category']) =>
        api<OnboardingUpdatedSummary>('/onboarding/decline', 200, { capability }),
      async run(id: MessageResult['message']['id']) {
        const brain = await daemon.runtime.runPromise(Effect.serviceOption(BrainService))
        assert.equal(brain._tag, 'Some')
        return daemon.runtime.runPromise(brain.value.run(id))
      },
    }
  }
  return { directory, start, command }
}

test('onboarding status and bootstrap expose the same capability suggestions flag', async (t) => {
  const { start } = await fixture(t)
  const app = await start()
  const decodeStatus = Schema.decodeUnknownSync(OnboardingStatus, { onExcessProperty: 'error' })
  for (const enabled of [true, false]) {
    if (!enabled) process.env.DAMIAO_CAPABILITY_SUGGESTIONS = '0'
    const status = decodeStatus(await app.api('/onboarding/status', 200))
    const bootstrap = await app.api<Bootstrap>('/bootstrap', 200)
    assert.equal(status.capabilitySuggestionsEnabled, enabled)
    assert.equal(bootstrap.onboarding?.capabilitySuggestionsEnabled, status.capabilitySuggestionsEnabled)
  }
})

test('strict decline is monotone, broadcasts once per category and survives a restart with compacted conversation history',
  { timeout: 12000 }, async (t) => {
    const { directory, start } = await fixture(t)
    const initial = await start()
    const source = (await initial.send()).message
    await initial.api('/onboarding/decline', 401, { capability: 'sensors' }, false)
    await initial.api('/onboarding/decline', 400, { capability: 'sensors', unexpected: true })
    await initial.api('/onboarding/decline', 400, { capability: 'example' })
    const before = (await initial.api<Bootstrap>('/bootstrap', 200)).onboarding!
    const [first, second] = await Promise.all([initial.decline('sensors'), initial.decline('sensors')])
    assert.deepEqual(first, second)
    assert.equal(first.stateVersion, before.stateVersion + 1)
    const last = await initial.decline('herdr')
    assert.deepEqual(last.declinedCapabilities, ['herdr', 'sensors'])
    assert.equal(last.stateVersion, before.stateVersion + 2)
    const events = await initial.runtime.runPromise(SqliteStore.use((store) => store.read((db) =>
      db.prepare<[number], { summary_json: string }>(`SELECT summary_json FROM events
        WHERE type = 'onboarding.updated' AND version > ? ORDER BY seq`).all(before.stateVersion))))
    assert.deepEqual(events.map(({ summary_json }) => JSON.parse(summary_json)), [first, last])
    await initial.stop()

    const saved = SessionManager.create(directory, join(directory, 'sessions'), { id: toValidPiSessionId(null) })
    saved.appendMessage({ role: 'user', content: 'Earlier example.', timestamp: 1 })
    const kept = saved.appendMessage({ role: 'user', content: 'Latest example.', timestamp: 2 })
    saved.appendCompaction('A summary without any capability preferences.', kept, 1000)
    assert.ok(SessionManager.open(saved.getSessionFile()!).buildSessionContext().messages
      .some(({ role }) => role === 'compactionSummary'))
    const restarted = await start(async (request) => {
      assert.match(request.instructions ?? '', /未就绪类别：[^。\n]+。已拒绝类别：herdr、sensors。/u)
      assert.doesNotMatch(request.instructions ?? '', /未就绪类别：[^。\n]*(?:sensors|herdr)/u)
      assert.deepEqual(await findTool(request)!.execute(payload('sensors')), { status: 'suppressed_declined' })
      return 'An answer without a setup card.'
    })
    assert.deepEqual((await restarted.api<Bootstrap>('/bootstrap', 200)).onboarding?.declinedCapabilities, ['herdr', 'sensors'])
    await restarted.run(source.id)
    assert.deepEqual(suggestions(await restarted.api<MessagePage>('/messages', 200)), [])
    assert.equal(await restarted.runtime.runPromise(SqliteStore.use((store) =>
      store.read((db) => db.pragma('user_version', { simple: true })))), SCHEMA_VERSION)
  })

test('foreground tools enforce readiness, scope, target and a single slot; late opt-outs and stops never write a ref',
  { timeout: 12000 }, async (t) => {
    const { start, command } = await fixture(t)
    const seed = await start()
    const [accepted, optedOut, stopped, filled, switchedOff, off, partialGap, noGaps, allDeclined] =
      await Promise.all(Array.from({ length: 9 }, () => seed.send()))
    const thread = await seed.api<Thread>('/threads', 201, { ...command(), title: 'Example' })
    const side = await seed.api<MessageResult>(`/threads/${thread.id}/messages`, 201, {
      ...command(), expectedVersion: thread.version, content: 'A separate example task.',
    })
    await seed.stop()
    let scenario: (request: InferenceRequest) => Promise<string>
    const app = await start((request) => scenario(request))
    const { connectorRegistry } = await app.runtime.runPromise(AmbientContextService)
    for (const id of ['example-active', 'example-inactive']) {
      connectorRegistry.register({
        id, kind: 'local-plugin', name: id, description: 'Example connector.', configSchema: [],
        async probe() { return { status: 'ready', detail: 'Example status.' } },
        getTools: () => [],
      })
    }
    await connectorRegistry.updateConfig('example-active', { enabled: true })
    const targeted = { ...payload('connectors'), focusConnectorId: 'example-inactive' }
    scenario = async (request) => {
      const tool = findTool(request)!
      for (const [input, status] of [
        [{ ...payload('sensors'), targetTab: 'skills' }, 'invalid_target'],
        [{ ...payload('sensors'), focusConnectorId: 'example-inactive' }, 'invalid_target'],
        [payload('connectors'), 'not_a_gap'],
        [{ ...targeted, focusConnectorId: 'example-active' }, 'not_a_gap'],
        [{ ...targeted, focusConnectorId: 'example-unknown' }, 'not_a_gap'],
      ] as const) assert.deepEqual(await tool.execute(input), { status })
      const results = await Promise.all([tool.execute(targeted), tool.execute(targeted)])
      assert.deepEqual(results.map((r) => (r as { status: string }).status).sort(), ['accepted', 'already_suggested'])
      return 'A completed answer.'
    }
    assert.equal((await app.run(accepted.message.id)).status, 'answered')
    assert.deepEqual(suggestions(await app.api<MessagePage>('/messages', 200)), [{ kind: 'capability_suggestion', ...targeted }])

    scenario = async (request) => {
      const tool = findTool(request)!
      assert.deepEqual(await tool.execute(payload('sensors')), { status: 'accepted' })
      await app.decline('sensors')
      assert.deepEqual(await tool.execute(payload('sensors')), { status: 'suppressed_declined' })
      return 'A concurrent opt-out does not block this reply.'
    }
    assert.equal((await app.run(optedOut.message.id)).status, 'answered')

    scenario = async (request) => {
      const tool = findTool(request)!
      assert.deepEqual(await tool.execute(payload('herdr')), { status: 'accepted' })
      await app.api('/brain/abort', 200, { messageId: stopped.message.id })
      return 'A late reply to a stopped turn.'
    }
    assert.equal((await app.run(stopped.message.id)).status, 'acknowledged')

    scenario = async (request) => {
      assert.deepEqual(await findTool(request)!.execute(targeted), { status: 'accepted' })
      await connectorRegistry.updateConfig('example-inactive', { enabled: true })
      return 'The connector became ready during inference.'
    }
    assert.equal((await app.run(filled.message.id)).status, 'answered')

    scenario = async (request) => {
      assert.deepEqual(await findTool(request)!.execute(payload('herdr')), { status: 'accepted' })
      process.env.DAMIAO_CAPABILITY_SUGGESTIONS = '0'
      assert.deepEqual(await findTool(request)!.execute(payload('skills')), { status: 'disabled' })
      return 'The feature switched off during inference.'
    }
    assert.equal((await app.run(switchedOff.message.id)).status, 'answered')
    const rollback = await app.api<Bootstrap>('/bootstrap', 200)
    assert.equal(rollback.onboarding?.capabilitySuggestionsEnabled, false)
    assert.deepEqual((await app.decline('herdr')).declinedCapabilities, ['herdr', 'sensors'])
    const withoutSuggestion = async (request: InferenceRequest) => {
      assert.equal(findTool(request), undefined)
      assert.doesNotMatch(request.instructions ?? '', /按需能力引导/u)
      return 'Answer without suggestions.'
    }
    scenario = withoutSuggestion
    assert.equal((await app.run(off.message.id)).status, 'answered')
    delete process.env.DAMIAO_CAPABILITY_SUGGESTIONS
    assert.equal((await app.run(side.message.id)).status, 'answered')
    await app.decline('skills')
    await connectorRegistry.updateConfig('example-inactive', { enabled: false })
    scenario = async (request) => {
      assert.ok(findTool(request))
      assert.match(request.instructions ?? '', /未就绪类别：connectors。已拒绝类别：herdr、sensors、skills。/u)
      assert.match(request.instructions ?? '', /已拒绝的类别严禁在回复中提及/u)
      assert.match(request.instructions ?? '', /未启用连接器，并传入其 focusConnectorId/u)
      return 'Answer that respects the declined categories.'
    }
    assert.equal((await app.run(partialGap.message.id)).status, 'answered')
    scenario = withoutSuggestion
    await connectorRegistry.updateConfig('example-inactive', { enabled: true })
    assert.equal((await app.run(noGaps.message.id)).status, 'answered')
    await connectorRegistry.updateConfig('example-inactive', { enabled: false })
    await app.decline('connectors')
    assert.equal((await app.run(allDeclined.message.id)).status, 'answered')
    assert.deepEqual(suggestions(await app.api<MessagePage>('/messages', 200)), [{ kind: 'capability_suggestion', ...targeted }])
  })

test('an idle home does not produce suggestions or advance onboarding after 36 hours', async (t) => {
  const { start } = await fixture(t)
  const app = await start()
  const before = (await app.api<Bootstrap>('/bootstrap', 200)).onboarding
  await app.runtime.runPromise(TestClock.adjust('37 hours'))
  const after = await app.api<Bootstrap>('/bootstrap', 200)
  assert.equal(after.onboarding?.stateVersion, before?.stateVersion)
  assert.deepEqual(after.messages, [])
})
