import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { zstdDecompressSync } from 'node:zlib'
import { ClientRequestId, EventSeq, MessageId, ValidationError, type Bootstrap, type BrainModelConnectivityResult, type MessagePage, type OnboardingStatus } from '@damiao/contracts'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Deferred, Effect, Fiber, Layer, PubSub, Schedule } from 'effect'
import { TestClock } from 'effect/testing'
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { testModelConnectivity } from '../src/contexts/brain/connectivity-test.js'
import { BrainInference } from '../src/contexts/brain/domain.js'
import { captureModelHttpError, describeModelFailure, recordModelResult } from '../src/contexts/brain/model-request-errors.js'
import { makeModelTransport } from '../src/contexts/brain/model-transport.js'
import { OnboardingService } from '../src/contexts/brain/onboarding-service.js'
import {
  claimIcebreaker, commitIcebreaker, countOnboardingTurn, markRequestDispatched, readOnboardingState, recoverStaleIcebreakerOnBoot,
  syncPendingOnboardingMessages,
} from '../src/contexts/brain/onboarding-store.js'
import { PiInference } from '../src/contexts/brain/pi-inference.js'
import { makePiModelRuntime, PiModelRuntime } from '../src/contexts/brain/pi-model-runtime.js'
import { validateAndEscapeLiteralSecret, validatePromptText } from '../src/contexts/brain/secret-input-guard.js'
import { Conversation } from '../src/contexts/conversation/domain.js'
import { turnActionContext } from '../src/contexts/conversation/action-receipts.js'
import { ProactiveService } from '../src/contexts/proactive/service.js'
import { acquireAgentHomeLock } from '../src/platform/agent-home-lock.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

const provider = 'fixture-local'
const modelId = 'fixture-chat'
const model = {
  id: modelId, name: 'Fixture Chat', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 512,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}
const input = { provider, modelId }
const modelConfig = (baseUrl: string, apiKey?: string) => ({
  providers: { [provider]: { api: 'openai-completions', baseUrl, apiKey, models: [model] } },
})

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((done) => { resolve = done })
  return { promise, resolve }
}

async function localServer(context: TestContext, listener: RequestListener, host = '127.0.0.1') {
  const server = createServer(listener)
  server.listen(0, host)
  await once(server, 'listening')
  context.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return address.port
}

async function greetingFixture(context: TestContext, listener: RequestListener, clock?: Layer.Layer<never>, withForeground = false,
  selected?: { provider: string; modelId: string; credential: object; foreground?: boolean }) {
  const port = await localServer(context, listener)
  const directory = await mkdtemp(join(tmpdir(), 'damiao-icebreaker-'))
  const baseUrl = `http://127.0.0.1:${port}/v1`
  if (selected) await writeFile(join(directory, 'auth.json'), JSON.stringify({ [selected.provider]: selected.credential }))
  else await writeFile(join(directory, 'models.json'), JSON.stringify(modelConfig(baseUrl, 'fixture-key')))
  await writeFile(join(directory, 'settings.json'), JSON.stringify({
    defaultProvider: selected?.provider ?? provider, defaultModel: selected?.modelId ?? modelId, defaultThinkingLevel: 'medium',
  }))
  const token = 'b'.repeat(64)
  const daemon = await startTestDaemon({
    port: 0, config: Layer.succeed(DaemonConfig, { directory, token, home: directory, piAgentDir: directory }), ...(clock && { clock }),
    ...(selected?.foreground ? { inference: PiInference } : withForeground
      ? { inference: Layer.succeed(BrainInference, { infer: () => Effect.succeed('Fixture foreground reply') }) } : {}),
  })
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const api = (path: string, body?: unknown, signal?: AbortSignal) => fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    ...(signal && { signal }),
  })
  const status = async () => {
    const response = await api('/onboarding/status')
    assert.equal(response.status, 200)
    return await response.json() as OnboardingStatus
  }
  const start = (state: OnboardingStatus, retry = false) => api(`/onboarding/icebreaker/${retry ? 'retry' : 'start'}`, {
    expectedStateVersion: state.stateVersion, authorizedTarget: state.preview.authorizedTarget,
  })
  const store = await daemon.runtime.runPromise(SqliteStore)
  const onboarding = await daemon.runtime.runPromise(OnboardingService)
  const terminal = () => daemon.runtime.runPromise(
    onboarding.status.pipe(Effect.repeat({ until: (state) => state.status !== 'icebreaker_generating', schedule: Schedule.spaced('5 millis') }),
      Effect.timeout('5 seconds')),
  )
  return { directory, baseUrl, daemon, store, api, status, start, onboarding, terminal }
}

function greetingSse(response: Parameters<RequestListener>[1], finish = 'stop') {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const [delta, finish_reason] of [[{ content: '你好，' }, null], [{ content: '我在桌边。' }, null], [{}, finish]]) {
    response.write(`data: ${JSON.stringify({ id: 'fixture', model: modelId, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
  }
  response.end('data: [DONE]\n\n')
}

test('real Pi built-in provider requests', async (suite) => {
  function builtinReply(api: 'chat' | 'codex', text: string) {
    const headers = { 'Content-Type': 'text/event-stream' }
    if (api === 'chat') {
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(`${chunk({ content: text }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`, { headers })
    }
    const item = { id: 'fixture-item', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
    return new Response([
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'fixture-response', status: 'completed', output: [item] } },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers })
  }

  const copilotProvider = 'github-copilot'
  const copilotModel = 'gemini-4-neon'
  const copilotBusiness = 'https://api.business.githubcopilot.com'
  const copilotAccess = (plan: string) => `fixture;proxy-ep=proxy.${plan}.githubcopilot.com;`
  const codexProvider = 'openai-codex'
  const codexModel = 'gpt-6.1-terra'
  const codexOrigin = 'https://chatgpt.com/backend-api'
  const accountId = 'fixture-account'
  const codexAccess = `fixture.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64')}.fixture`
  const deepseekKey = 'fixture-opaque-key-without-prefix'
  const noLocalRequest: RequestListener = (_request, response) => response.writeHead(500).end()

  function mockRemote(context: TestContext, respond: (request: Request) => Response | Promise<Response>) {
    const real = globalThis.fetch
    context.mock.method(globalThis, 'fetch', async (...[input, init]: Parameters<typeof fetch>) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      if (url.hostname === '127.0.0.1') return real(input, init)
      return respond(new Request(input, init))
    })
  }

  for (const moveCopilot of [false, true]) {
    await suite.test(`Copilot Business greeting ${moveCopilot ? 'requires fresh consent when OAuth moves the route' : 'survives its own OAuth refresh'}`, async (context) => {
      const urls: string[] = []
      const destination = moveCopilot ? 'https://api.enterprise.githubcopilot.com' : copilotBusiness
      mockRemote(context, (request) => {
        urls.push(request.url)
        if (request.url === 'https://api.github.com/copilot_internal/v2/token') {
          return Response.json({ token: copilotAccess(moveCopilot ? 'enterprise' : 'business'), expires_at: 4_000_000_000 })
        }
        if (request.url === `${destination}/models`) {
          return Response.json({ data: [{ id: copilotModel, model_picker_enabled: true }] })
        }
        assert.equal(request.url, `${destination}/chat/completions`)
        assert.ok(request.headers.get('authorization') === `Bearer ${copilotAccess(moveCopilot ? 'enterprise' : 'business')}`)
        assert.equal(request.redirect, 'error')
        return builtinReply('chat', 'Fixture greeting')
      })
      const fixture = await greetingFixture(context, noLocalRequest, undefined, false, {
        provider: copilotProvider, modelId: copilotModel,
        credential: { type: 'oauth', access: copilotAccess('business'), refresh: 'fixture-refresh', expires: 0, availableModelIds: [copilotModel] },
      })
      const initial = await fixture.status()
      assert.equal(initial.preview.authorizedTarget?.targetOriginAndPath, copilotBusiness)
      assert.deepEqual(urls, [])
      assert.equal((await fixture.start(initial)).status, 202)
      const result = await fixture.terminal()
      if (moveCopilot) {
        assert.equal(result.error?.code, 'target_changed')
        assert.equal(result.requestDispatchedAt, null)
        assert.deepEqual(urls, ['https://api.github.com/copilot_internal/v2/token', `${destination}/models`])
        assert.equal(result.preview.authorizedTarget?.targetOriginAndPath, destination)
        assert.equal((await fixture.start(result, true)).status, 202)
        assert.equal((await fixture.terminal()).status, 'icebreaker_sent')
      } else {
        assert.equal(result.status, 'icebreaker_sent')
        assert.ok(result.requestDispatchedAt)
        assert.deepEqual(urls, ['https://api.github.com/copilot_internal/v2/token', `${destination}/models`, `${destination}/chat/completions`])
      }
    })
  }

  await suite.test('Copilot preview cannot authorize a credential-derived host outside the official endpoints', async (context) => {
    mockRemote(context, () => assert.fail('Preview must not use the network'))
    const fixture = await greetingFixture(context, noLocalRequest, undefined, false, {
      provider: copilotProvider, modelId: copilotModel,
      credential: { type: 'oauth', access: 'fixture;proxy-ep=fixture.invalid;', refresh: 'fixture-refresh', expires: 0 },
    })
    assert.equal((await fixture.status()).preview.authorizedTarget, null)
  })

  for (const externalEdit of [false, true]) {
    await suite.test(`Codex greeting ${externalEdit ? 'blocks an external OAuth replacement after resolution' : 'binds the SSE path through token rotation'}`, async (context) => {
      const requests: string[] = []
      mockRemote(context, async (request) => {
        requests.push(request.url)
        if (request.url === 'https://auth.openai.com/oauth/token') {
          return Response.json({ access_token: codexAccess, refresh_token: 'fixture-rotated', expires_in: 3_600 })
        }
        assert.equal(request.url, `${codexOrigin}/codex/responses`)
        assert.ok(request.headers.get('authorization') === `Bearer ${codexAccess}`)
        assert.equal(request.headers.get('chatgpt-account-id'), accountId)
        const bytes = Buffer.from(await request.arrayBuffer())
        const body = JSON.parse((request.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString())
        assert.equal(body.model, codexModel)
        assert.equal(body.max_output_tokens, 220)
        assert.equal(body.tools, undefined)
        return builtinReply('codex', 'Fixture greeting')
      })
      const credential = { type: 'oauth', access: codexAccess, refresh: 'fixture-refresh', expires: 0, accountId }
      const fixture = await greetingFixture(context, noLocalRequest, undefined, false, {
        provider: codexProvider, modelId: codexModel, credential,
      })
      const initial = await fixture.status()
      assert.equal(initial.preview.authorizedTarget?.targetOriginAndPath, codexOrigin)
      assert.deepEqual(requests, [])
      if (externalEdit) {
        const runtime = await fixture.daemon.runtime.runPromise(PiModelRuntime).then((model) => model.getRuntime())
        const getAuth = runtime.getAuth.bind(runtime)
        runtime.getAuth = async (...[target, options]) => {
          const resolved = await (typeof target === 'string' ? getAuth(target, options) : getAuth(target, options))
          await writeFile(join(fixture.directory, 'auth.json'),
            JSON.stringify({ [codexProvider]: { ...credential, refresh: 'fixture-replacement' } }))
          return resolved
        }
      }
      assert.equal((await fixture.start(initial)).status, 202)
      const result = await fixture.terminal()
      assert.equal(result.status, externalEdit ? 'icebreaker_failed' : 'icebreaker_sent')
      if (externalEdit) {
        assert.equal(result.error?.code, 'target_changed')
        assert.equal(result.requestDispatchedAt, null)
      }
      assert.deepEqual(requests, ['https://auth.openai.com/oauth/token', ...(externalEdit ? [] : [`${codexOrigin}/codex/responses`])])
    })
  }
  await suite.test('DeepSeek Flash uses the built-in API and preserves an opaque key; upstream decides validity', async (context) => {
    const selected = { provider: 'deepseek', modelId: 'deepseek-flash' }
    let authorize = false
    let calls = 0
    mockRemote(context, async (request) => {
      assert.equal(request.url, 'https://api.deepseek.com/chat/completions')
      assert.ok(request.headers.get('authorization') === `Bearer ${deepseekKey}`)
      const body = await request.json() as { model: string; thinking: { type: string }; max_completion_tokens?: number; max_tokens?: number }
      assert.equal(body.model, selected.modelId)
      assert.equal(body.thinking.type, 'disabled')
      assert.equal(body.max_completion_tokens, undefined)
      assert.equal(body.max_tokens, calls++ === 2 ? 220 : 16)
      return authorize ? builtinReply('chat', 'OK') : new Response('Rejected', { status: 401 })
    })
    const fixture = await greetingFixture(context, noLocalRequest, undefined, false, {
      ...selected, credential: { type: 'api_key', key: deepseekKey },
    })
    const probe = async () => (await (await fixture.api('/system/brain-model/test', selected)).json()) as BrainModelConnectivityResult
    const invalid = await probe()
    assert.equal(invalid.errorCode, 'auth_invalid')
    assert.match(invalid.errorMessage ?? '', /API Key/)
    assert.ok(!JSON.stringify(invalid).includes(deepseekKey))
    authorize = true
    assert.equal((await probe()).replyPreview, 'OK')
    const status = await fixture.status()
    assert.equal(status.preview.authorizedTarget?.targetOriginAndPath, 'https://api.deepseek.com')
    assert.equal((await fixture.start(status)).status, 202)
    assert.equal((await fixture.terminal()).status, 'icebreaker_sent')
    assert.equal(calls, 3)
  })

  await suite.test('Copilot 400 diagnostics distinguish a bare rejection from a named parameter and persist the failed model', async (context) => {
    const echo = 'fixture-echo-must-not-persist'
    const selected = { provider: copilotProvider, modelId: copilotModel }
    const bodies: Record<string, unknown>[] = []
    let includeParameter = false
    let unavailable = false
    mockRemote(context, async (request) => {
      assert.equal(request.url, `${copilotBusiness}/chat/completions`)
      assert.ok(request.headers.get('authorization') === `Bearer ${copilotAccess('business')}`)
      bodies.push(await request.json() as Record<string, unknown>)
      if (unavailable) return Response.json({ error: { message: `401 ${echo}` } }, { status: 503 })
      return includeParameter
        ? Response.json({ error: { param: 'reasoning_effort', message: echo } }, { status: 400 })
        : new Response('400 Bad Request\n', { status: 400 })
    })
    const fixture = await greetingFixture(context, noLocalRequest, undefined, false, {
      ...selected, foreground: true,
      credential: { type: 'oauth', access: copilotAccess('business'), refresh: 'fixture-refresh', expires: 4_000_000_000_000 },
    })
    const probe = (await (await fixture.api('/system/brain-model/test', selected)).json()) as BrainModelConnectivityResult
    assert.equal(probe.errorCode, 'request_rejected')
    assert.match(probe.errorMessage ?? '', /HTTP 400.*未返回/)
    const status = await fixture.status()
    assert.equal((await fixture.start(status)).status, 202)
    const failed = await fixture.terminal()
    assert.equal(failed.error?.code, 'model_error')
    assert.match(failed.error?.message ?? '', /github-copilot \/ gemini-4-neon：HTTP 400.*未返回/)
    assert.ok(failed.requestDispatchedAt)

    includeParameter = true
    assert.equal((await fixture.api('/messages', {
      content: 'hi', clientRequestId: ClientRequestId.make('fixture-model-rejection'), expectedVersion: 0,
    })).status, 201)
    const event = await fixture.daemon.runtime.runPromise(fixture.store.eventsAfter(EventSeq.make(0)).pipe(
      Effect.map((events) => events.find(({ type }) => type === 'brain.failed')),
      Effect.repeat({ until: Boolean, schedule: Schedule.spaced('5 millis') }), Effect.timeout('5 seconds'),
    ))
    assert.deepEqual(event?.summary, {
      messageId: event?.entityId, model: selected, reason: 'Model error: HTTP 400：模型拒绝了推理强度参数，可尝试关闭推理或换用其他模型。',
    })
    assert.deepEqual(bodies.map((body) => [body.reasoning_effort, typeof body.max_completion_tokens, Array.isArray(body.tools)]), [
      [undefined, 'number', false], [undefined, 'number', false], ['medium', 'number', true],
    ])
    unavailable = true
    const outage = (await (await fixture.api('/system/brain-model/test', selected)).json()) as BrainModelConnectivityResult
    assert.equal(outage.errorCode, 'model_error')
    assert.match(outage.errorMessage ?? '', /HTTP 503/)
    assert.doesNotMatch(outage.errorMessage ?? '', /401|fixture-echo/)
  })
})

test('a 200 retry followed by a stream error never reuses an earlier 429 or 500', async () => {
  const endpoint = 'https://fixture.invalid'
  for (const status of [429, 500]) {
    for (const overlapping of [false, true]) {
      const first = deferred<Response>()
      const http = captureModelHttpError(async (input) => input === endpoint
        ? first.promise : new Response('data: fixture stream error\n\n'))
      const previous = http.fetch(endpoint)
      if (!overlapping) {
        first.resolve(new Response(null, { status }))
        await previous
        assert.equal(http.failure()?.status, status)
      }
      const retry = await http.fetch(`${endpoint}/retry`)
      assert.equal(retry.status, 200)
      if (overlapping) {
        first.resolve(new Response(null, { status }))
        await previous
      }
      const message = {
        role: 'assistant', content: [], api: 'openai-completions', provider, model: modelId,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
        stopReason: 'error', errorMessage: await retry.text(), timestamp: 0,
      } as const satisfies Parameters<typeof recordModelResult>[0]
      recordModelResult(message, http.failure())
      assert.equal(await describeModelFailure(message), '模型未能完成请求，请重试或检查模型设置。')
    }
  }
})

test('explicit authorization streams one greeting through real Pi and commits one anchored message without deliveries', async (context) => {
  const requests: Array<Record<string, unknown>> = []
  const fixture = await greetingFixture(context, async (request, response) => {
    assert.equal(request.url, '/v1/chat/completions')
    let raw = ''
    for await (const chunk of request) raw += chunk
    requests.push(JSON.parse(raw))
    greetingSse(response)
  }, undefined, true)
  await writeFile(join(fixture.directory, 'SOUL.md'), '# 小猫\n\nfixture-persona-private-body')
  const state = await fixture.status()
  assert.equal(state.status, 'pending')
  assert.equal(state.preview.fetchBindable, true)
  const bootstrap = await (await fixture.api('/bootstrap')).json() as Bootstrap
  assert.ok(bootstrap.onboarding)
  assert.deepEqual(bootstrap.brainQueue, { queuedMessageIds: [], running: null })
  assert.deepEqual(bootstrap.onboarding.preview, state.preview)
  const candidate = await fixture.api(`/onboarding/icebreaker/preview?provider=${provider}&modelId=${modelId}`)
  assert.deepEqual(await candidate.json(), state.preview)
  assert.equal(requests.length, 0)
  const invalid = await fixture.api('/onboarding/icebreaker/start', {
    expectedStateVersion: state.stateVersion, authorizedTarget: { ...state.preview.authorizedTarget, extra: 'not permitted' },
  })
  assert.equal(invalid.status, 400)
  const stream = await fixture.api(`/events/stream?after=${bootstrap.cursorSeq}&brainQueue=1`, undefined, AbortSignal.timeout(5000))
  assert.equal(stream.status, 200)
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  context.after(() => reader.cancel().catch(() => {}))
  let sse = ''
  const readUntil = async (predicate: (text: string) => boolean) => {
    while (!predicate(sse)) {
      const next = await reader.read()
      assert.equal(next.done, false)
      sse += next.value
    }
  }
  await readUntil((text) => text.includes('event: brain.queue\n'))
  const { sent, deltas } = await fixture.daemon.runtime.runPromise(Effect.scoped(Effect.gen(function* () {
    const subscription = yield* PubSub.subscribe(fixture.onboarding.deltas)
    const contenders = yield* Effect.promise(() => Promise.all([fixture.start(state), fixture.start(state)]))
    assert.deepEqual(contenders.map(({ status }) => status).sort(), [202, 409])
    const sent = yield* Effect.promise(fixture.terminal)
    const deltas = yield* PubSub.takeUpTo(subscription, 10)
    return { sent, deltas }
  })))
  assert.equal(sent.status, 'icebreaker_sent')
  assert.equal(requests.length, 1)
  assert.equal(deltas.map(({ text }) => text).join(''), '你好，我在桌边。')
  assert.ok(deltas.every(({ messageId, purpose, onboardingStateVersion }) =>
    messageId === sent.claimId && purpose === 'onboarding_icebreaker' && onboardingStateVersion === state.stateVersion + 1))
  await readUntil((text) => text.includes('"purpose":"onboarding_icebreaker"') && text.includes('"type":"message.created"'))
  assert.match(sse, /event: brain\.delta\n/)
  await reader.cancel()
  const body = requests[0]!
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens ?? body.max_completion_tokens, state.preview.effectiveMaxTokens)
  assert.ok(!JSON.stringify(body).includes('fixture-persona-private-body'))
  const messages = body.messages as { role: string; content: string }[]
  assert.equal(messages.length, 2)
  const disclosed = state.preview.authorizedTarget!.disclosedPayload
  assert.deepEqual(JSON.parse(messages[1]!.content), disclosed)
  assert.equal(disclosed.modelLabel, '当前已连接模型')
  const page = await (await fixture.api(`/messages?aroundSeq=${sent.messageSeq}`)).json() as MessagePage
  const message = page.messages.find((entry) => entry.id === sent.claimId)
  assert.ok(message)
  assert.equal(message.content, '你好，我在桌边。')
  assert.deepEqual(message.refs.map((ref) => (ref as { kind: string }).kind), ['onboarding_radar', 'onboarding_branches'])
  const events = await fixture.daemon.runtime.runPromise(fixture.store.eventsAfter(EventSeq.make(0)))
  assert.equal(events.find((event) => event.type === 'message.created' && event.entityId === sent.claimId)?.seq, sent.messageSeq)
  const synced: string[] = []
  const sync = syncPendingOnboardingMessages(fixture.store, async ({ id }) => { synced.push(id); return true })
  await fixture.daemon.runtime.runPromise(sync)
  await fixture.daemon.runtime.runPromise(sync)
  assert.deepEqual(synced, [sent.claimId])
  assert.equal(await fixture.daemon.runtime.runPromise(fixture.store.read((db) =>
    db.prepare('SELECT COUNT(*) AS n FROM deliveries').pluck().get())), 0)
})

test('greeting blocks credential rotation and auth URL drift before dispatch, rejects redirects and non-stop output', async (context) => {
  let incorrect = 0
  const other = await localServer(context, (_request, response) => { incorrect++; response.end() })
  let desired = 0
  let redirect: number | null = 301
  const fixture = await greetingFixture(context, (_request, response) => {
    desired++
    if (redirect !== null) response.writeHead(redirect, { Location: `http://127.0.0.1:${other}/v1/chat/completions` }).end()
    else greetingSse(response, 'length')
  })
  const initial = await fixture.status()
  const runtime = await fixture.daemon.runtime.runPromise(PiModelRuntime).then((model) => model.getRuntime())
  const getAuth = runtime.getAuth.bind(runtime)
  let change = true
  runtime.getAuth = async (...args) => {
    const [target, options] = args
    const resolved = await (typeof target === 'string' ? getAuth(target, options) : getAuth(target, options))
    if (!resolved || !change || typeof args[0] === 'string') return resolved
    await writeFile(join(fixture.directory, 'models.json'), JSON.stringify(modelConfig(fixture.baseUrl, 'replacement-key')))
    return resolved
  }
  assert.equal((await fixture.start(initial)).status, 202)
  let state = await fixture.terminal()
  assert.equal(state.error?.code, 'target_changed')
  assert.equal(state.requestDispatchedAt, null)
  assert.notEqual(state.preview.authorizedTarget?.modelConfigRevision, initial.preview.authorizedTarget?.modelConfigRevision)
  assert.equal(desired, 0)
  change = false
  runtime.getAuth = async (...args) => {
    const [target, options] = args
    const resolved = await (typeof target === 'string' ? getAuth(target, options) : getAuth(target, options))
    return resolved && { ...resolved, auth: { ...resolved.auth, baseUrl: `http://127.0.0.1:${other}/v1` } }
  }
  assert.equal((await fixture.start(state, true)).status, 202)
  state = await fixture.terminal()
  assert.equal(state.error?.code, 'target_changed')
  assert.equal(state.requestDispatchedAt, null)
  assert.equal(incorrect, 0)
  runtime.getAuth = getAuth
  for (redirect of [301, 302, 307, 308, null]) {
    assert.equal((await fixture.start(state, true)).status, 202)
    state = await fixture.terminal()
    assert.equal(state.status, 'icebreaker_failed')
    assert.equal(state.messageSeq, null)
    if (redirect === null) assert.equal(state.error?.code, 'truncated')
    assert.equal(incorrect, 0)
  }
  assert.equal(desired, 5)
  assert.equal((await fixture.daemon.runtime.runPromise(fixture.store.read(readOnboardingState))).icebreaker_message_id, null)
})

test('a main user write preempts the exact owner before any request can dispatch', async (context) => {
  let requests = 0
  const fixture = await greetingFixture(context, (_request, response) => { requests++; greetingSse(response) })
  const state = await fixture.status()
  const runtime = await fixture.daemon.runtime.runPromise(PiModelRuntime).then((model) => model.getRuntime())
  const getAuth = runtime.getAuth.bind(runtime)
  const entering = deferred<AbortSignal>()
  const blocked = deferred<void>()
  runtime.getAuth = async (...args) => {
    entering.resolve(args[1]?.signal!)
    await blocked.promise
    const [target, options] = args
    return typeof target === 'string' ? getAuth(target, options) : getAuth(target, options)
  }
  try {
    assert.equal((await fixture.start(state)).status, 202)
    const signal = await entering.promise
    const claimed = await fixture.daemon.runtime.runPromise(fixture.store.read(readOnboardingState))
    assert.ok(claimed.icebreaker_claim_id && claimed.icebreaker_owner_id && claimed.icebreaker_model_version && claimed.icebreaker_deadline_at)
    const lease = { claimId: claimed.icebreaker_claim_id, ownerId: claimed.icebreaker_owner_id,
      revision: claimed.icebreaker_model_version, deadline: claimed.icebreaker_deadline_at }
    const conversation = await fixture.daemon.runtime.runPromise(Conversation)
    await fixture.daemon.runtime.runPromise(conversation.postMessage({
      content: 'fixture question', clientRequestId: ClientRequestId.make('icebreaker-preempt'), expectedVersion: 0,
    }))
    assert.equal(signal.aborted, true)
    const preempted = await fixture.status()
    assert.equal(preempted.status, 'skipped')
    await fixture.daemon.runtime.runPromise(fixture.store.write((tx) => commitIcebreaker(tx, lease, 'late greeting', [])))
    assert.deepEqual(await fixture.status(), preempted)
  } finally {
    blocked.resolve()
    runtime.getAuth = getAuth
  }
  assert.equal(requests, 0)
})

test('a successful-looking Pi result without dispatch does not commit or report a timeout', async (context) => {
  let requests = 0
  const fixture = await greetingFixture(context, (_request, response) => { requests++; greetingSse(response) })
  const ready = await fixture.status()
  const runtime = await fixture.daemon.runtime.runPromise(PiModelRuntime).then((model) => model.getRuntime())
  context.mock.method(runtime, 'streamSimple', (...[selected, request]: Parameters<ModelRuntime['streamSimple']>) => {
    const stream = createAssistantMessageEventStream()
    stream.end({
      role: 'assistant', api: selected.api, provider: selected.provider, model: selected.id, stopReason: 'stop',
      content: [{ type: 'text', text: 'fixture greeting without transport' }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: request.messages[0]!.timestamp,
    })
    return stream
  })
  assert.equal((await fixture.start(ready)).status, 202)
  const failed = await fixture.terminal()
  assert.equal(failed.status, 'icebreaker_failed')
  assert.equal(failed.error?.code, 'model_error')
  assert.equal(failed.requestDispatchedAt, null)
  assert.equal(failed.messageId, null)
  assert.equal(requests, 0)
  assert.deepEqual((await (await fixture.api('/messages')).json() as MessagePage).messages, [])
})

test('first-text timeout publishes failure and releases the lease while credential cleanup is still blocked', async (context) => {
  const started = deferred<void>()
  const fixture = await greetingFixture(context, (_request, _response) => started.resolve(), TestClock.layer())
  const run = fixture.daemon.runtime.runPromise
  const runtime = await run(PiModelRuntime).then((model) => model.getRuntime())
  const settle = runtime.settleCredentialWrites.bind(runtime)
  const cleanupStarted = deferred<void>()
  const cleanup = deferred<void>()
  runtime.settleCredentialWrites = () => { cleanupStarted.resolve(); return cleanup.promise }
  try {
    const state = await fixture.status()
    assert.equal((await fixture.start(state)).status, 202)
    await started.promise
    await run(TestClock.adjust(9999))
    assert.equal((await fixture.status()).status, 'icebreaker_generating')
    await run(TestClock.adjust(1))
    await cleanupStarted.promise
    assert.equal((await fixture.status()).error?.code, 'timeout')
    assert.equal(fixture.store.icebreakerOwners.size, 0)
    await run(TestClock.adjust(5000))
  } finally {
    cleanup.resolve()
    runtime.settleCredentialWrites = settle
  }
})

test('a final CAS miss rolls back the message and its event, and recovery never resumes a dispatched attempt', async (context) => {
  let requests = 0
  const fixture = await greetingFixture(context, (_request, response) => { requests++; greetingSse(response) })
  const run = fixture.daemon.runtime.runPromise
  const lease = { ownerId: 'owner', claimId: MessageId.make('claim'), revision: 'revision', deadline: '2099-01-01T00:00:00.000Z' }
  const state = await fixture.status()
  await run(fixture.store.write((tx) => {
    claimIcebreaker(tx, lease, state.stateVersion, false)
    assert.equal(markRequestDispatched(tx, lease), true)
    tx.db.exec(`CREATE TRIGGER force_final_cas_miss BEFORE UPDATE ON onboarding_state
      WHEN NEW.status = 'icebreaker_sent' BEGIN SELECT RAISE(IGNORE); END`)
  }))
  const after = await run(fixture.store.eventBounds)
  await assert.rejects(run(fixture.store.write((tx) => commitIcebreaker(tx, lease, 'fixture greeting', []))))
  assert.deepEqual(await run(fixture.store.eventBounds), after)
  assert.equal(await run(fixture.store.read((db) => db.prepare("SELECT id FROM messages WHERE id = 'claim'").get())), undefined)
  await run(fixture.store.write(recoverStaleIcebreakerOnBoot))
  const failed = await fixture.status()
  assert.equal(failed.error?.code, 'interrupted')
  assert.equal(requests, 0)
  await run(fixture.store.write((tx) => claimIcebreaker(tx, { ...lease, ownerId: 'second-owner' }, failed.stateVersion, true)))
  await run(fixture.store.write(recoverStaleIcebreakerOnBoot))
  assert.equal((await fixture.status()).status, 'pending')
  assert.equal(requests, 0)
})

test('only distinct successful turn origins count to five', async (context) => {
  const fixture = await greetingFixture(context, (_request, response) => greetingSse(response))
  const initial = await fixture.status()
  const skipped = await fixture.api('/onboarding/icebreaker/skip', { expectedStateVersion: initial.stateVersion, claimId: null })
  assert.equal(skipped.status, 200)
  const run = fixture.daemon.runtime.runPromise
  for (const n of [1, 2, 2, 3, 4]) {
    await run(fixture.store.write((tx) => countOnboardingTurn(tx, MessageId.make(`fixture-${n}`))))
  }
  assert.equal((await fixture.status()).mainTurnCount, 4)
  await run(fixture.store.write((tx) => countOnboardingTurn(tx, MessageId.make('fixture-5'))))
  assert.equal((await fixture.status()).status, 'completed')
})

test('tool receipts are atomically deduplicated and visible on the origin page without an assistant reply', async (context) => {
  const fixture = await greetingFixture(context, (_request, response) => greetingSse(response))
  const run = fixture.daemon.runtime.runPromise
  const conversation = await run(Conversation)
  const proactive = await run(ProactiveService)
  const { message } = await run(conversation.postMessage({
    content: 'fixture note', clientRequestId: ClientRequestId.make('note'), expectedVersion: 0,
  }))
  const input = { title: 'fixture todo' }
  const provenance = turnActionContext(message.id, 'todo_created', input)
  const [first, second] = await Promise.all([
    run(proactive.createTodo(input, 'fixture', provenance)), run(proactive.createTodo(input, 'fixture', provenance)),
  ])
  assert.equal(first.id, second.id)
  const page = await run(conversation.messages({}))
  assert.equal(page.actionReceipts?.length, 1)
  assert.equal(page.actionReceipts[0]?.entityId, first.id)
  assert.equal(page.actionReceipts[0]?.originMessageId, message.id)
  assert.equal((await run(conversation.bootstrap({}))).actionReceipts?.[0]?.id, page.actionReceipts[0]?.id)
  await assert.rejects(run(proactive.createTodo({ title: 'invalid origin' }, 'fixture', {
    ...provenance, originMessageId: MessageId.make('missing'),
  })))
  const events = await run(fixture.store.eventsAfter(EventSeq.make(0)))
  assert.equal(events.filter(({ type }) => type === 'action.receipt_created').length, 1)
  const projection = await run(proactive.state())
  assert.deepEqual(projection.todos.map(({ id }) => id), [first.id])
})

test('literal secret guards reject commands and control characters and round trip 11 cases with real Pi auth', async () => {
  for (const raw of ['', ' ', '!printf denied', '  !printf denied ', '\nkey', 'key\r', 'key\0x', 'key\t', 'key\x7f', 'key\u0085']) {
    assert.throws(() => validateAndEscapeLiteralSecret(raw), ValidationError)
  }
  const directory = await mkdtemp(join(tmpdir(), 'damiao-secrets-'))
  await writeFile(join(directory, 'models.json'), JSON.stringify(modelConfig('http://127.0.0.1:8080/v1')))
  const lock = acquireAgentHomeLock(directory)
  const singleton = await makePiModelRuntime({ directory, piAgentDir: directory }, lock)
  try {
    const runtime = await singleton.getRuntime()
    const cases = ['key', '  key  ', '$', '$$', '$$$', '$HOME', '${HOME}', 'mid$end', '$!hello', 'a$', 'a$$${HOME}$_']
    for (const raw of cases) {
      await singleton.storeApiKey(provider, raw)
      const disk = JSON.parse(await readFile(join(directory, 'auth.json'), 'utf8'))
      assert.deepEqual(disk[provider], { type: 'api_key', key: raw.trim().split('$').join('$$') })
      assert.equal((await runtime.getAuth(provider))?.auth.apiKey, raw.trim())
      runtime.registerProvider('fixture-template', {
        ...modelConfig('http://127.0.0.1:8080/v1', validateAndEscapeLiteralSecret(raw)).providers[provider],
        api: 'openai-completions', models: [{ ...model, input: ['text'] }],
      })
      assert.equal((await runtime.getAuth('fixture-template'))?.auth.apiKey, raw.trim())
    }
    runtime.unregisterProvider('fixture-template')
    const settings = { defaultProvider: provider, defaultModel: modelId }
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.authStatus, 'unconfigured')
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.hasAnyConfiguredProvider, true)
    await writeFile(join(directory, 'settings.json'), JSON.stringify(settings))
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.modelReady, true)
    await singleton.configStore.setConfig({ provider, modelId: 'missing' })
    assert.equal((await singleton.resolveModel()).effectiveBrainModel.authStatus, 'model_missing')
    await singleton.configStore.setConfig(input)
    await writeFile(join(directory, 'models.json'), JSON.stringify(modelConfig('http://127.0.0.1:8080/v1')))
    await writeFile(join(directory, 'auth.json'), '{}')
    const missing = (await singleton.resolveModel()).effectiveBrainModel
    assert.equal(missing.authStatus, 'auth_missing')
    assert.equal(missing.modelReady, false)
    assert.equal(missing.hasAnyConfiguredProvider, false)
    assert.strictEqual(await singleton.getRuntime(), runtime)
    const path = join(directory, 'device-id')
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await readFile(path, 'utf8')).trim(), singleton.deviceId)
    const reopened = await makePiModelRuntime({ directory, piAgentDir: directory }, lock)
    try { assert.equal(reopened.deviceId, singleton.deviceId) } finally { await reopened.close() }
  } finally { await singleton.close(); lock.release(); await rm(directory, { recursive: true, force: true }) }
})

test('prompt text preserves literal text and permits empty input only when requested', () => {
  assert.equal(validatePromptText('  ', true), '')
  assert.equal(validatePromptText('', true), '')
  assert.equal(validatePromptText('  示例 $VAR!  ', false), '示例 $VAR!')
  for (const raw of [' !literal', '\ntext', 'text\r', 'text\t', 'text\x00', 'text\x7f', 'text\u2028']) {
    assert.throws(() => validatePromptText(raw, true), ValidationError)
  }
  assert.throws(() => validatePromptText('  ', false), ValidationError)
})

test('all loopback hosts and real Pi connectivity bypass environment proxies', async (context) => {
  const requests: { body: unknown; auth?: string }[] = []
  const backend4 = await localServer(context, (_req, res) => res.end('local-v4'))
  const backend = await localServer(context, async (req, res) => {
    if (req.url === '/probe') { res.end('local'); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ body: JSON.parse(raw), auth: req.headers.authorization })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [[{ content: 'OK' }, null], [{}, 'stop']] as const) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', model: modelId, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  }, '::1')
  let proxied = 0
  const proxy = createServer((_request, response) => {
    proxied++
    response.writeHead(502).end()
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  context.after(() => proxy.close())
  const address = proxy.address()
  assert.ok(address && typeof address !== 'string')
  const previous = getGlobalDispatcher()
  const variables = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
  const env = new Map(variables.map((key) => [key, process.env[key]]))
  const proxyUrl = `http://127.0.0.1:${address.port}`
  for (const key of variables) process.env[key] = proxyUrl
  const forcedProxy = new EnvHttpProxyAgent({ noProxy: '' })
  setGlobalDispatcher(forcedProxy)
  context.after(async () => {
    setGlobalDispatcher(previous)
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await forcedProxy.destroy()
  })

  // Verify the fixture would proxy an ordinary fetch, not just echo a local bypass.
  const control = await fetch(`http://127.0.0.1:${backend4}/probe`, { signal: AbortSignal.timeout(2000) })
  await control.text()
  assert.equal(control.status, 502)
  assert.equal(proxied, 1)
  proxied = 0

  const transport = makeModelTransport(new AbortController().signal)
  try {
    assert.equal(await (await transport.fetch(`http://127.0.0.1:${backend4}/probe`)).text(), 'local-v4')
    for (const host of ['[::1]', 'localhost']) {
      assert.equal(await (await transport.fetch(`http://${host}:${backend}/probe`)).text(), 'local')
    }
  } finally { await transport.close() }

  const directory = await mkdtemp(join(tmpdir(), 'damiao-probe-'))
  await writeFile(join(directory, 'models.json'), JSON.stringify(modelConfig(`http://[::1]:${backend}/v1`, 'fixture-key')))
  const token = 'b'.repeat(64)
  const daemon = await startTestDaemon({
    port: 0, config: Layer.succeed(DaemonConfig, { directory, token, piAgentDir: directory }),
  })
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })
  const gateway = daemon.server.address()
  assert.ok(gateway && typeof gateway !== 'string')
  const response = await makeModelTransport(new AbortController().signal)
  try {
    const post = () => response.fetch(`http://127.0.0.1:${gateway.port}/v1/system/brain-model/test`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const result = await post()
    assert.equal(result.status, 200)
    assert.equal((await result.json() as { ok: boolean }).ok, true)
  } finally { await response.close() }
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.auth, 'Bearer fixture-key')
  const body = requests[0]!.body as Record<string, unknown>
  assert.equal(body.max_tokens ?? body.max_completion_tokens, 16)

  const singleton = await daemon.runtime.runPromise(PiModelRuntime)
  const runtime = await singleton.getRuntime()
  const physical = runtime.getPhysicalModel(provider, modelId)!
  let guardCalls = 0
  const result = await runtime.completeSimple(physical, {
    messages: [{ role: 'user', content: 'ping', timestamp: 0 }],
  }, {
    maxTokens: 16, maxRetries: 0,
    fetch: (url, init) => { guardCalls++; return singleton.fetch(url, init) },
  })
  assert.equal(result.stopReason, 'stop')
  assert.equal(guardCalls, 1)
  await singleton.configStore.setConfig(input)
  const onboarding = await daemon.runtime.runPromise(OnboardingService)
  const consent = await daemon.runtime.runPromise(onboarding.status)
  assert.ok(consent.preview.authorizedTarget)
  await daemon.runtime.runPromise(onboarding.start({
    expectedStateVersion: consent.stateVersion, authorizedTarget: consent.preview.authorizedTarget,
  }, false))
  const settled = await daemon.runtime.runPromise(onboarding.status.pipe(
    Effect.repeat({ until: (state) => state.status !== 'icebreaker_generating', schedule: Schedule.spaced('5 millis') }),
    Effect.timeout('5 seconds'),
  ))
  assert.equal(settled.status, 'icebreaker_sent')
  assert.equal(requests.length, 3)
  assert.equal(proxied, 0)
})

type Probe = Pick<ModelRuntime, 'getPhysicalModel' | 'checkAuth' | 'completeSimple' | 'settleCredentialWrites'>
test('connectivity classifies stop reasons and never returns provider error text', async () => {
  let settled = 0
  const probe = (content: unknown[], stopReason: string, errorMessage?: string) => ({
    getPhysicalModel: () => model,
    checkAuth: async () => ({}),
    completeSimple: async () => ({ stopReason, content, errorMessage }),
    settleCredentialWrites: async () => { settled++ },
  }) as unknown as Probe
  for (const [fixture, expected] of [
    [probe([{ type: 'text', text: 'OK' }], 'error', '401 fixture-private-key'), 'auth_invalid'],
    [probe([{ type: 'text', text: 'OK' }], 'aborted'), 'timeout'],
    [probe([{ type: 'text', text: ' ' }], 'stop'), 'model_error'],
    [probe([], 'error', '429 fixture-private-key'), 'rate_limited'],
    [probe([], 'error', 'ECONNREFUSED fixture-private-key'), 'network'],
  ] as const) {
    const result = await Effect.runPromise(testModelConnectivity(async () => fixture, input))
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.errorCode, expected)
    assert.ok(!JSON.stringify(result).includes('fixture-private-key'))
  }
  assert.equal(settled, 5)
})

test('connectivity timeout aborts Pi and settles credential writes at 15 virtual seconds', async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal>()
    const settled = yield* Deferred.make<void>()
    const fixture = {
      getPhysicalModel: () => model,
      checkAuth: async () => ({}),
      completeSimple: (...[_model, _context, options]: Parameters<Probe['completeSimple']>) => new Promise((_resolve, reject) => {
        const signal = options!.signal!
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        Effect.runSync(Deferred.succeed(started, signal))
      }),
      settleCredentialWrites: async () => { Effect.runSync(Deferred.succeed(settled, undefined)) },
    } as unknown as Probe
    const fiber = yield* testModelConnectivity(async () => fixture, input).pipe(Effect.forkScoped)
    const signal = yield* Deferred.await(started)
    yield* TestClock.adjust(14_999)
    assert.equal(signal.aborted, false)
    yield* TestClock.adjust(1)
    const result = yield* Fiber.join(fiber)
    assert.equal(signal.aborted, true)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.errorCode, 'timeout')
    yield* Deferred.await(settled)
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())))
})
