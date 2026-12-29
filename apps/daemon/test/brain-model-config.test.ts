import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Bootstrap, BrainModelSettings, EventSeq, MessageId } from '@damiao/contracts'
import { Layer, ManagedRuntime, Schema } from 'effect'
import { BrainModelConfigStore, openPiSession, type InferenceRequest } from '../src/contexts/brain/index.js'
import { makePiModelRuntime } from '../src/contexts/brain/pi-model-runtime.js'
import { makeAmbientContextLayer } from '../src/contexts/connectors/index.js'
import { ConversationSqlite } from '../src/contexts/conversation/infra.js'
import { makeMiniAppLayer } from '../src/contexts/mini-app/index.js'
import { createGateway } from '../src/edge/gateway.js'
import { DaemonConfig } from '../src/platform/config.js'
import { EventPubSub } from '../src/platform/event-pubsub.js'
import { PluginHost } from '../src/platform/plugin-host.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { acquireAgentHomeLock, AgentHomeLock } from '../src/platform/agent-home-lock.js'

const provider = 'fixture-local'
const models = [
  { id: 'reasoner', name: 'Reasoner', reasoning: true, contextWindow: 1_000_000 },
  { id: 'chat', name: 'Chat', reasoning: false, contextWindow: 200_000 },
]
const unset = { provider: null, modelId: null, thinkingLevel: null, updatedAt: null }

/** A state directory with its own Pi agent directory, so the developer's Pi settings never take part. */
async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-brain-model-'))
  const directory = join(root, 'state')
  const agentDir = join(root, 'pi')
  await mkdir(directory, { recursive: true })
  await mkdir(agentDir, { recursive: true })
  const previous = { HOME: process.env.HOME, PI_OFFLINE: process.env.PI_OFFLINE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR }
  Object.assign(process.env, { HOME: join(root, 'home'), PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir })
  context.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })
  const configStore = new BrainModelConfigStore(directory, {
    agentDir,
    async discoverModels(cwd) {
      assert.equal(cwd, directory)
      return models.map((model) => ({ ...model, provider }))
    },
  })
  const useGlobalDefault = () => writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: provider, defaultModel: 'reasoner', defaultThinkingLevel: 'low',
  }))
  return { root, directory, agentDir, configStore, useGlobalDefault }
}

test('Pi sessions read the latest saved model, fall back to the global Pi default and disable unsupported thinking', async (context) => {
  const { directory, agentDir, configStore, useGlobalDefault } = await fixture(context)
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'), modelsPath: null,
    modelsStorePath: join(agentDir, 'catalog.json'), refreshOnCreate: false,
  })
  modelRuntime.registerProvider(provider, {
    api: 'openai-completions', apiKey: 'test', baseUrl: 'https://model.invalid/v1',
    models: models.map((model) => ({
      ...model, input: ['text'], contextWindow: 8192, maxTokens: 512,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
  })
  assert.deepEqual(await configStore.getConfig(), unset)
  assert.equal((await configStore.getEffectiveModel()).source, 'none')
  await useGlobalDefault()
  await mkdir(join(directory, '.pi'))
  await writeFile(join(directory, '.pi', 'settings.json'), JSON.stringify({ defaultModel: 'chat' }))
  const available = await configStore.listDiscoveredModels()
  assert.deepEqual(
    available.map(({ id, reasoning, contextWindow }) => [id, reasoning, contextWindow]),
    [['reasoner', true, 1_000_000], ['chat', false, 200_000]],
  )
  assert.ok(available.every(({ strengths, recommendedFor }) => strengths.length > 0 && recommendedFor.length > 0))
  assert.notEqual(available[0]?.recommendedFor, available[1]?.recommendedFor)

  const sanitizedStore = new BrainModelConfigStore(directory, { agentDir })
  const sanitized = await sanitizedStore.listDiscoveredModels(directory, [
    { provider, id: 'valid', name: 'Valid', reasoning: true, contextWindow: 128_000 },
    { provider, id: 'min', name: 'Min', reasoning: false, contextWindow: 1 },
    { provider, id: 'max', name: 'Max', reasoning: false, contextWindow: 100_000_000 },
    { provider, id: 'missing', name: 'Missing', reasoning: false },
    { provider, id: 'null-ctx', name: 'NullCtx', reasoning: false, contextWindow: null },
    { provider, id: 'zero', name: 'Zero', reasoning: false, contextWindow: 0 },
    { provider, id: 'negative', name: 'Negative', reasoning: false, contextWindow: -4096 },
    { provider, id: 'float', name: 'Float', reasoning: false, contextWindow: 128_000.5 },
    { provider, id: 'huge', name: 'Huge', reasoning: false, contextWindow: 100_000_001 },
    { provider, id: 'nan', name: 'NaN', reasoning: false, contextWindow: Number.NaN },
    { provider, id: 'infinite', name: 'Infinite', reasoning: false, contextWindow: Infinity },
  ])
  assert.deepEqual(
    sanitized.map(({ id, contextWindow }) => [id, contextWindow]),
    [
      ['valid', 128_000],
      ['min', 1],
      ['max', 100_000_000],
      ['missing', null],
      ['null-ctx', null],
      ['zero', null],
      ['negative', null],
      ['float', null],
      ['huge', null],
      ['nan', null],
      ['infinite', null],
    ],
  )

  const request: InferenceRequest = {
    cwd: directory, instructions: 'Model switch', tools: [], onDelta() {},
    context: {
      history: [],
      message: {
        id: MessageId.make('model-switch'), seq: EventSeq.make(1), threadId: null, role: 'user',
        content: 'Model switch', refs: [], version: 1, createdAt: new Date().toISOString(),
      },
    },
  }
  const sessionModel = async () => {
    const session = await openPiSession(request, { modelRuntime, configStore })
    try {
      return [session.model?.id, session.thinkingLevel]
    } finally {
      await session.dispose()
    }
  }
  const globalDefault = { provider, modelId: 'reasoner', thinkingLevel: 'low', source: 'pi_global_default' }
  assert.deepEqual(await configStore.getEffectiveModel(), globalDefault)
  assert.deepEqual(await sessionModel(), ['reasoner', 'low'])
  const configured = await configStore.setConfig({ provider, modelId: 'reasoner', thinkingLevel: 'high' })
  assert.ok(configured.updatedAt)
  assert.deepEqual(await new BrainModelConfigStore(directory).getConfig(), configured)
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'brain-config.json'), 'utf8')), configured)
  assert.deepEqual(await sessionModel(), ['reasoner', 'high'])
  await configStore.setConfig({ provider, modelId: 'chat', thinkingLevel: 'high' })
  assert.deepEqual(await configStore.getEffectiveModel(), { provider, modelId: 'chat', thinkingLevel: 'high', source: 'configured' })
  assert.deepEqual(await sessionModel(), ['chat', 'off'])
  await configStore.setConfig({ provider, modelId: 'missing' })
  await assert.rejects(sessionModel(), /Configured Pi model fixture-local\/missing was not found/)
  await configStore.setConfig({ provider: null, modelId: null })
  assert.deepEqual(await configStore.getEffectiveModel(), globalDefault)
  assert.deepEqual(await sessionModel(), ['reasoner', 'low'])
})

test('GET /v1/system/brain-model lists models with the saved and effective choice, and PUT saves it and emits brain.model_updated', async (context) => {
  const { directory, agentDir, useGlobalDefault } = await fixture(context)
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    [provider]: { api: 'openai-completions', apiKey: 'fixture-value', baseUrl: 'http://127.0.0.1:8000/v1', models },
    'fixture-unauthenticated': { api: 'openai-completions', baseUrl: 'https://model.invalid/v1', models },
  } }))
  const fence = acquireAgentHomeLock(directory)
  const pi = await makePiModelRuntime({ directory, piAgentDir: agentDir }, fence)
  const storage = SqliteStore.layer.pipe(Layer.provideMerge(Layer.mergeAll(
    Layer.succeed(DaemonConfig, { directory, token: 'a'.repeat(64) }), EventPubSub.layer, Layer.succeed(AgentHomeLock, fence),
  )))
  const base = Layer.merge(ConversationSqlite, PluginHost.layer).pipe(Layer.provideMerge(storage))
  const runtime = ManagedRuntime.make(Layer.mergeAll(
    makeMiniAppLayer({ autoRefresh: false }), makeAmbientContextLayer({ autoPoll: false }),
  ).pipe(Layer.provideMerge(base)))
  context.after(async () => { await runtime.dispose(); await pi.close(); fence.release() })
  const gateway = createGateway(runtime, 'a'.repeat(64), undefined, { directory, models: pi, lock: fence })
  async function request<Result>(path: string, status: number, body?: object) {
    const response = await gateway.fetch(new Request(`http://127.0.0.1/v1${path}`, {
      headers: { Authorization: `Bearer ${'a'.repeat(64)}`, 'Content-Type': 'application/json' },
      ...(body && { method: 'PUT', body: JSON.stringify(body) }),
    }))
    const payload = await response.json() as Result
    assert.equal(response.status, status, JSON.stringify(payload))
    return payload
  }
  const ready = { authStatus: 'ready', hasAnyConfiguredProvider: true, modelReady: true }
  const none = { provider: null, modelId: null, thinkingLevel: null, source: 'none',
    ...ready, authStatus: 'unconfigured', modelReady: false }

  const initial = await request<BrainModelSettings>('/system/brain-model', 200)
  assert.deepEqual(Schema.decodeUnknownSync(BrainModelSettings)(initial), initial)
  assert.deepEqual(
    initial.models.map(({ provider: owner, id, reasoning, contextWindow }) => [owner, id, reasoning, contextWindow]),
    [[provider, 'reasoner', true, 1_000_000], [provider, 'chat', false, 200_000]],
  )
  assert.deepEqual([initial.brainConfig, initial.effectiveBrainModel], [unset, none])
  assert.deepEqual(Schema.decodeUnknownSync(Bootstrap)(await request('/bootstrap', 200)).effectiveBrainModel, none)

  await request('/system/brain-model', 400, { provider, modelId: 'chat', thinkingLevel: 'extreme' })
  await request('/system/brain-model', 400, { provider })
  assert.equal((await request<{ code: string }>('/system/brain-model', 422, { provider, modelId: 'missing' })).code, 'model_not_found')
  assert.equal((await request<{ code: string }>('/system/brain-model', 422, {
    provider: 'fixture-unauthenticated', modelId: 'chat',
  })).code, 'auth_missing')
  assert.deepEqual(await pi.configStore.getConfig(), unset)
  const cursor = (await runtime.runPromise(SqliteStore.use((store) => store.eventBounds))).maxSeq
  const configured = { provider, modelId: 'chat', thinkingLevel: 'low', source: 'configured', ...ready }
  const saved = await request<Omit<BrainModelSettings, 'models'>>('/system/brain-model', 200, {
    provider, modelId: 'chat', thinkingLevel: 'low',
  })
  assert.ok(saved.brainConfig.updatedAt)
  assert.deepEqual(saved, {
    brainConfig: { provider, modelId: 'chat', thinkingLevel: 'low', updatedAt: saved.brainConfig.updatedAt },
    effectiveBrainModel: configured,
  })
  const events = await runtime.runPromise(SqliteStore.use((store) => store.eventsAfter(cursor)))
  assert.deepEqual(events.map(({ type, entityId }) => [type, entityId]), [
    ['brain.model_updated', 'brain-model'], ['onboarding.updated', 'onboarding'],
  ])
  assert.deepEqual(events[0]?.summary, saved)
  assert.equal((events[1]?.summary as Bootstrap['onboarding'])?.railSteps.brainConnected, true)
  const current = await request<BrainModelSettings>('/system/brain-model', 200)
  assert.deepEqual([current.brainConfig, current.effectiveBrainModel], [saved.brainConfig, configured])
  assert.deepEqual((await request<Bootstrap>('/bootstrap', 200)).effectiveBrainModel, configured)

  await useGlobalDefault()
  const cleared = await request<Omit<BrainModelSettings, 'models'>>('/system/brain-model', 200, { provider: null, modelId: null })
  assert.deepEqual(
    [cleared.brainConfig.provider, cleared.brainConfig.thinkingLevel, cleared.effectiveBrainModel],
    [null, null, { provider, modelId: 'reasoner', thinkingLevel: 'low', source: 'pi_global_default', ...ready }],
  )
})
