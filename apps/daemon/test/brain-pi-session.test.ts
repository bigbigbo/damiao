import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { DEFAULT_COMPACTION_SETTINGS, ModelRuntime, SessionManager, parseSessionEntries, shouldCompact } from '@earendil-works/pi-coding-agent'
import {
  AIConversationSearchResult, ClientRequestId, ConversationSearchResult, EventSeq, MessageId, ThreadId, TurnTraceRef, WorldFactCandidateRef, defaultAssistantName,
  type Bootstrap, type JsonValue, type Message, type MessageResult, type Thread, type ThreadPage,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import {
  BrainInference, BrainModelConfigStore, DEFAULT_TAIL_CHAR_BUDGET, PiInference,
  appendSpokenProactiveToPiSession, buildUserPrompt, describePiToolStep, openPiSession,
  sideChatSystemPrompt, systemPrompt, tailWithinBudget,
  type ActiveBrainSessionControls, type BrainActivityStep, type BrainTool, type InferenceRequest, type TurnContext,
} from '../src/contexts/brain/index.js'
import { watchSessionUsage } from '../src/contexts/brain/infra.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { scheduledQueryInstructions } from '../src/contexts/schedules/query.js'
import { readSoul } from '../src/contexts/brain/soul.js'
import { PiModelRuntime } from '../src/contexts/brain/pi-model-runtime.js'
import { AgentHomeLock } from '../src/platform/agent-home-lock.js'

const nativeTools = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'tool_search']
const mainSessionId = '00000000-0000-4000-8000-000000000001'

function message(seq: number, role: Message['role'], content: string, threadId: string | null = null): Message {
  return {
    id: MessageId.make(`message-${seq}`), seq: EventSeq.make(seq), threadId: threadId === null ? null : ThreadId.make(threadId),
    role, content, refs: [], version: 1, createdAt: new Date(seq * 1000).toISOString(),
  }
}

function turnRequest(context: TurnContext, fields: Partial<InferenceRequest> = {}): InferenceRequest {
  return { cwd: tmpdir(), instructions: 'Standing instructions', context, tools: [], onDelta() {}, ...fields }
}

async function writeSkill(root: string, name: string) {
  await mkdir(join(root, name), { recursive: true })
  await writeFile(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture skill ${name}\n---\n\n# ${name}\n`)
}

/** Points the home directory and Pi at a temporary tree so no session reads the developer's own configuration. */
async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-pi-session-'))
  const home = join(root, 'home')
  const stateDir = join(root, 'state')
  await mkdir(stateDir, { recursive: true })
  const previous = { HOME: process.env.HOME, PI_OFFLINE: process.env.PI_OFFLINE, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR }
  Object.assign(process.env, { HOME: home, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: join(home, '.pi', 'agent') })
  let stopDaemon: (() => Promise<void>) | undefined
  context.after(async () => {
    await stopDaemon?.()
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })
  return { root, home, stateDir, stopBeforeCleanup(stop: () => Promise<void>) { stopDaemon = stop } }
}

type ModelReply = (send: (delta: object, finishReason?: string) => void, response: ServerResponse) => void

const textReply = (content: string): ModelReply => (send, response) => {
  send({ role: 'assistant', content })
  send({}, 'stop')
  response.end('data: [DONE]\n\n')
}

const errorReply = (message: string, partialText?: string): ModelReply => (send, response) => {
  if (partialText) send({ role: 'assistant', content: partialText })
  response.end(`data: ${JSON.stringify({ error: { message } })}\n\n`)
}

const httpErrorReply = (status: number, code: string, message: string): ModelReply => (_send, response) => {
  response.writeHead(status, { 'Content-Type': 'application/json', 'x-should-retry': 'false' })
  response.end(JSON.stringify({ error: { code, message } }))
}

const toolCallReply = (name: string, args: object, text?: string, usage?: object): ModelReply => (send, response) => {
  if (text) send({ role: 'assistant', content: text })
  send({ role: 'assistant', tool_calls: [{ index: 0, id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
  send({}, 'tool_calls')
  if (usage) response.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
  response.end('data: [DONE]\n\n')
}

/** A loopback OpenAI-compatible endpoint that plays the scripted replies in order and records every request. */
async function loopbackModel(context: TestContext, root: string, replies: ModelReply[], contextWindow = 128_000) {
  const requests: {
    messages: { role: string; content: string | { type: string; text?: string }[] | null }[]
    tools?: { function: { name: string; parameters?: Record<string, unknown> } }[]
  }[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    response.setHeader('Content-Type', 'text/event-stream')
    const send = (delta: object, finishReason: string | null = null) => response.write(`data: ${JSON.stringify({
      id: 'stub', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`)
    const reply = replies[requests.length - 1]
    assert.ok(reply, `Unexpected model request #${requests.length}`)
    reply(send, response)
  })
  context.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const provider = {
    api: 'openai-completions' as const, apiKey: 'offline', baseUrl: `http://127.0.0.1:${address.port}/v1`,
    models: [{
      id: 'test', name: 'Test', reasoning: false, input: ['text' as const], contextWindow, maxTokens: 512,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  }
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, 'pi-auth.json'), modelsPath: null, modelsStorePath: join(root, 'pi-cache.json'),
    refreshOnCreate: false,
  })
  modelRuntime.registerProvider('offline-test', provider)
  const model = modelRuntime.getModel('offline-test', 'test')
  assert.ok(model)
  const wireText = (index: number, role: string) => requests[index]?.messages.filter((entry) => entry.role === role).map(({ content }) =>
    typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('')) ?? []
  return { modelRuntime, model, provider, requests, wireText }
}

async function configureLoopback({ home, stateDir }: Awaited<ReturnType<typeof fixture>>, provider: Awaited<ReturnType<typeof loopbackModel>>['provider']) {
  await mkdir(join(home, '.pi', 'agent'), { recursive: true })
  await writeFile(join(home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: { loopback: provider } }))
  await new BrainModelConfigStore(stateDir).setConfig({ provider: 'loopback', modelId: 'test' })
  return (request: InferenceRequest) => Effect.runPromise(BrainInference.use((engine) => engine.infer(request)).pipe(
    Effect.provide(isolatedInference(stateDir)),
  ))
}

const isolatedInference = (directory: string) => PiInference.pipe(
  Layer.provide(PiModelRuntime.layer),
  Layer.provide(Layer.merge(
    Layer.succeed(DaemonConfig, { directory, token: '' }),
    AgentHomeLock.forDirectory(Effect.succeed(directory)),
  )),
)

function reopenMainSession(stateDir: string) {
  const sessionsDir = join(stateDir, 'sessions')
  const path = SessionManager.findById(stateDir, mainSessionId, sessionsDir)
  assert.ok(path)
  return SessionManager.open(path, sessionsDir, stateDir)
}

function seedOversizedSession(stateDir: string, model: Awaited<ReturnType<typeof loopbackModel>>['model'], input: number, oldReply?: string) {
  const saved = SessionManager.create(stateDir, join(stateDir, 'sessions'), { id: mainSessionId })
  const savedReply = {
    role: 'assistant', stopReason: 'stop', api: model.api, provider: 'loopback', model: model.id,
    usage: { input, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: input + 5, cost: { ...model.cost, total: 0 } },
  } as const
  if (oldReply) {
    saved.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Old discussion: what happened?' }], timestamp: 1 })
    saved.appendMessage({ ...savedReply, content: [{ type: 'text', text: oldReply }], timestamp: 2 })
  }
  saved.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Recent question' }], timestamp: 3 })
  saved.appendMessage({ ...savedReply, content: [{ type: 'text', text: 'Recent answer' }], timestamp: 4 })
}

test('Pi caps automatic compaction for large windows and retains defaults for smaller or unknown windows', async (context) => {
  const { root, stateDir } = await fixture(context)
  const { modelRuntime, model } = await loopbackModel(context, root, [])
  const request = turnRequest({ message: message(1, 'user', 'Check compaction'), history: [] }, { cwd: stateDir, disableAllTools: true })
  for (const contextWindow of [983_040, 1_000_000, 210_000, 200_000, 128_000, 0, NaN]) {
    const session = await openPiSession(request, { stateDir, modelRuntime, model: { ...model, contextWindow } })
    try {
      const settings = session.settingsManager.getCompactionSettings(session.model)
      assert.equal(settings.enabled, true)
      if (contextWindow === 983_040 || contextWindow === 1_000_000) {
        assert.equal(contextWindow - settings.reserveTokens, 200_000)
        assert.equal(shouldCompact(200_000, contextWindow, settings), false)
        assert.equal(shouldCompact(200_001, contextWindow, settings), true)
      } else {
        assert.equal(settings.reserveTokens, DEFAULT_COMPACTION_SETTINGS.reserveTokens)
      }
    } finally { await session.dispose() }
  }
  const ephemeral = await openPiSession({ ...request, sessionMode: 'ephemeral' }, { stateDir, modelRuntime, model: { ...model, contextWindow: 983_040 } })
  try {
    assert.equal(ephemeral.autoCompactionEnabled, false)
    assert.equal(ephemeral.settingsManager.getCompactionSettings().reserveTokens, DEFAULT_COMPACTION_SETTINGS.reserveTokens)
  } finally { await ephemeral.dispose() }
})

async function verifyPrePromptCompaction(context: TestContext, contextWindow: number, input: number) {
  const dirs = await fixture(context)
  const { root, stateDir } = dirs
  const { model, provider, requests, wireText } = await loopbackModel(context, root, [
    errorReply('fixture compaction error'), textReply('Summary of the old discussion'), textReply('\n'), textReply('Recovered reply'),
  ], contextWindow)
  const infer = await configureLoopback(dirs, provider)
  seedOversizedSession(stateDir, model, input, 'older words '.repeat(9_000))
  const request = (seq: number, content: string) => turnRequest({ message: message(seq, 'user', content), history: [] }, { cwd: stateDir, disableAllTools: true })

  await assert.rejects(infer({ ...request(5, 'Stop before compaction'), onSessionReady(controls) {
    void controls.abort()
    return () => {}
  } }), { _tag: 'InferenceError', message: 'INFERENCE_ABORTED_BY_USER' })
  assert.equal(requests.length, 0)
  await assert.rejects(infer(request(5, 'Compaction failure prompt')), {
    _tag: 'InferenceError', message: 'Compaction failed: 模型未能完成请求，请重试或检查模型设置。',
    model: { provider: 'loopback', modelId: 'test' },
  })
  assert.equal(requests.length, 1)
  assert.doesNotMatch(wireText(0, 'user').join('\n'), /Compaction failure prompt/)
  await assert.rejects(infer(request(6, 'First attempt')), { _tag: 'InferenceError', message: 'Inference returned an empty response.' })
  assert.equal(await infer(request(7, 'Retry question')), 'Recovered reply')
  assert.equal(requests.length, 4)
  assert.match(wireText(0, 'user').join('\n'), /Old discussion:/)
  assert.doesNotMatch(wireText(1, 'user').join('\n'), /Compaction failure prompt|First attempt/)
  assert.match(wireText(2, 'user').join('\n'), /Summary of the old discussion[\s\S]*First attempt/)
  assert.doesNotMatch(wireText(2, 'user').join('\n'), /Old discussion:/)
  assert.match(wireText(3, 'user').join('\n'), /Summary of the old discussion[\s\S]*Retry question/)
  assert.doesNotMatch(wireText(3, 'user').join('\n'), /First attempt/)
}

test('Pi compacts a reopened 983040 window before prompting and retains the summary after an empty reply', { timeout: 15_000 },
  (context) => verifyPrePromptCompaction(context, 983_040, 830_000))

test('Pi applies its default threshold to pre-prompt compaction in a 210000 window', { timeout: 15_000 },
  (context) => verifyPrePromptCompaction(context, 210_000, 195_000))

test('Pi compacts and retries a provider 400 context overflow without persisting raw diagnostic text', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  const { model, provider, requests, wireText } = await loopbackModel(context, dirs.root, [
    httpErrorReply(400, 'context_length_exceeded', "This model's maximum context length is 128000 tokens. fixture-private-overflow"),
    textReply('Summary after overflow'), textReply('Recovered reply'),
  ])
  const infer = await configureLoopback(dirs, provider)
  seedOversizedSession(dirs.stateDir, model, 1_000, 'older words '.repeat(9_000))
  assert.equal(await infer(turnRequest({ message: message(5, 'user', 'Continue'), history: [] }, {
    cwd: dirs.stateDir, disableAllTools: true,
  })), 'Recovered reply')
  assert.equal(requests.length, 3)
  assert.match(wireText(2, 'user').join('\n'), /Summary after overflow/)
  const saved = reopenMainSession(dirs.stateDir)
  const jsonl = await readFile(saved.getSessionFile()!, 'utf8')
  assert.match(jsonl, /HTTP 400：请求超出了模型的上下文上限/)
  assert.doesNotMatch(jsonl, /fixture-private-overflow/)
})

test('Pi does not retry a permanent 429 quota error and exposes only its safe diagnosis', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  const { provider, requests } = await loopbackModel(context, dirs.root, [
    httpErrorReply(429, 'insufficient_quota', 'insufficient_quota: fixture-private-quota'),
    textReply('Unexpected retry'),
  ])
  const infer = await configureLoopback(dirs, provider)
  await assert.rejects(infer(turnRequest({ message: message(1, 'user', 'Hello'), history: [] }, {
    cwd: dirs.stateDir, disableAllTools: true,
  })), {
    _tag: 'InferenceError', message: 'Model error: HTTP 429：模型服务额度已用尽，请检查账号配额或账单。',
    model: { provider: 'loopback', modelId: 'test' },
  })
  assert.equal(requests.length, 1)
  assert.doesNotMatch(await readFile(reopenMainSession(dirs.stateDir).getSessionFile()!, 'utf8'), /fixture-private-quota/)
})

test('Pi can still answer when a short saved branch reports oversized token usage and has no compaction cut', async (context) => {
  const dirs = await fixture(context)
  const { root, stateDir } = dirs
  const { model, provider, requests, wireText } = await loopbackModel(context, root, [textReply('Continued normally')], 983_040)
  const infer = await configureLoopback(dirs, provider)
  seedOversizedSession(stateDir, model, 240_000)
  const steps: BrainActivityStep[] = []
  const reply = await infer(turnRequest({ message: message(5, 'user', 'Continue this chat'), history: [] }, {
    cwd: stateDir, disableAllTools: true,
    onActivity({ step }) { if (step) steps.push(step) },
  }))
  assert.equal(reply, 'Continued normally')
  assert.equal(requests.length, 1)
  assert.deepEqual(wireText(0, 'user'), ['Recent question', 'Continue this chat'])
  assert.ok(steps.every(({ status }) => status !== 'error'))
  assert.equal(steps.at(-1)?.label, '已跳过上下文压缩')
})

test('Pi reopens the previous branch after empty replies and inference errors, including a failed first turn', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  const { root, stateDir } = dirs
  const { provider, wireText } = await loopbackModel(context, root, [
    textReply(''), textReply('First valid reply'), textReply('\n'),
    errorReply('fixture provider error', 'Visible but failed'), textReply('Second valid reply'),
  ])
  const infer = await configureLoopback(dirs, provider)
  const streamed: string[] = []
  const request = (seq: number, content: string) => turnRequest({ message: message(seq, 'user', content), history: [] }, {
    cwd: stateDir, disableAllTools: true, onDelta(text) { streamed.push(text) },
  })
  const reopen = () => reopenMainSession(stateDir)
  const emptyError = { _tag: 'InferenceError', message: 'Inference returned an empty response.' }

  await assert.rejects(infer(request(1, 'Failed first prompt')), emptyError)
  const empty = reopen()
  assert.equal(empty.getLeafEntry()?.type, 'custom')
  assert.ok(empty.getBranch().every((entry) => entry.type !== 'message'))
  assert.deepEqual(empty.buildSessionContext().messages, [])

  assert.equal(await infer(request(2, 'First valid prompt')), 'First valid reply')
  const afterSuccess = reopen()
  assert.equal(afterSuccess.getLeafEntry()?.type, 'message')
  const successLeafId = afterSuccess.getLeafId()
  assert.deepEqual(wireText(1, 'user'), ['First valid prompt'])

  await assert.rejects(infer(request(3, 'Whitespace prompt')), emptyError)
  const afterWhitespace = reopen()
  assert.equal(afterWhitespace.getLeafEntry()?.parentId, successLeafId)
  streamed.length = 0
  await assert.rejects(infer(request(4, 'Provider error prompt')), /Model error: 模型未能完成请求/)
  assert.equal(streamed.join(''), 'Visible but failed')
  const restored = reopen()
  assert.equal(restored.getLeafEntry()?.parentId, afterWhitespace.getLeafId())
  assert.deepEqual(restored.buildSessionContext().messages, afterSuccess.buildSessionContext().messages)
  assert.deepEqual(wireText(3, 'user'), ['First valid prompt', 'Provider error prompt'])

  assert.equal(await appendSpokenProactiveToPiSession({ stateDir, cwd: stateDir, threadId: null, content: 'Proactive update', sentAt: '2026-01-01T00:00:00Z' }), true)
  const question = {
    stateDir, cwd: stateDir, threadId: null, content: '请选择方案。\n\n> A. `整数分`',
    sentAt: '2026-01-01T00:00:00Z', messageId: MessageId.make('herdr-question-fixture'), source: 'herdr-question',
  } as const
  assert.equal(await appendSpokenProactiveToPiSession(question), true)
  assert.equal(await appendSpokenProactiveToPiSession(question), true)
  const questions = reopen().getEntries().filter((entry) => entry.type === 'custom_message' && entry.customType === `herdr-question:${question.messageId}`)
  assert.equal(questions.length, 1)
  assert.ok(questions[0]?.type === 'custom_message' && String(questions[0].content).endsWith(question.content))
  const delivery = { ...question, content: 'Herdr final delivery', messageId: MessageId.make('herdr-delivery-fixture'),
    source: 'herdr-delivery' as const }
  assert.equal(await appendSpokenProactiveToPiSession(delivery), true)
  assert.equal(await appendSpokenProactiveToPiSession(delivery), true)
  const deliveries = reopen().getEntries().filter((entry) => entry.type === 'custom_message' && entry.customType === `herdr-delivery:${delivery.messageId}`)
  assert.equal(deliveries.length, 1)
  assert.ok(deliveries[0]?.type === 'custom_message' && String(deliveries[0].content).endsWith(delivery.content))
  assert.equal(await infer(request(5, 'Second valid prompt')), 'Second valid reply')
  assert.match(wireText(4, 'user').join('\n'), /First valid prompt[\s\S]*Proactive update[\s\S]*Second valid prompt/)
  assert.doesNotMatch(wireText(4, 'user').join('\n'), /Failed first prompt|Whitespace prompt|Provider error prompt/)
  assert.deepEqual(wireText(4, 'assistant'), ['First valid reply'])
  const leaf = reopen().getLeafEntry()
  assert.ok(leaf?.type === 'message' && leaf.message.role === 'assistant')
  assert.deepEqual(leaf.message.content, [{ type: 'text', text: 'Second valid reply' }])
})

test('Pi discards failed tool continuations even after streaming text and completing a tool call', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  const { root, stateDir } = dirs
  const call = toolCallReply('lookup', {}, 'Let me check.')
  const budgetCall: ModelReply = (send, response) => {
    response.write('data: {"choices":[],"usage":{"prompt_tokens":25,"completion_tokens":12,"total_tokens":37}}\n\n')
    call(send, response)
  }
  const { provider, wireText } = await loopbackModel(context, root, [
    textReply('Earlier reply'), call, textReply('\n'), call, errorReply('continuation error'),
    call, textReply('Over the output limit '.repeat(5)), budgetCall, textReply('Retry succeeded'),
  ])
  const infer = await configureLoopback(dirs, provider)
  let calls = 0
  const streamed: string[] = []
  const request = (seq: number, content: string) => turnRequest({ message: message(seq, 'user', content), history: [] }, {
    cwd: stateDir, customToolsOnly: true, onDelta(text) { streamed.push(text) },
    tools: [{ name: 'lookup', description: 'Look up fixture data', parameters: Schema.Struct({}), async execute() {
      calls++
      return { value: 42 }
    } }],
  })
  assert.equal(await infer(request(1, 'Earlier question')), 'Earlier reply')
  const before = reopenMainSession(stateDir).buildSessionContext().messages
  await assert.rejects(infer(request(2, 'Empty continuation')), /empty response/)
  assert.deepEqual(reopenMainSession(stateDir).buildSessionContext().messages, before)
  await assert.rejects(infer(request(3, 'Broken continuation')), /Model error: 模型未能完成请求/)
  assert.deepEqual(reopenMainSession(stateDir).buildSessionContext().messages, before)
  await assert.rejects(infer({ ...request(4, 'Capped continuation'), maxOutputTokens: 35 }), /INFERENCE_TOKEN_BUDGET_EXHAUSTED/)
  assert.deepEqual(reopenMainSession(stateDir).buildSessionContext().messages, before)
  await assert.rejects(infer({ ...request(5, 'Out of tokens'), tokenBudget: 35 }), /INFERENCE_TOKEN_BUDGET_EXHAUSTED/)
  assert.deepEqual(reopenMainSession(stateDir).buildSessionContext().messages, before)
  assert.equal(calls, 4)
  assert.equal(streamed.filter((text) => text === 'Let me check.').length, 4)
  assert.equal(await infer(request(6, 'Retry question')), 'Retry succeeded')
  assert.deepEqual(wireText(8, 'user'), ['Earlier question', 'Retry question'])
  assert.deepEqual(wireText(8, 'assistant'), ['Earlier reply'])
  assert.deepEqual(wireText(8, 'tool'), [])
})

test('the main system prompt is environment-neutral and the side chat prompt keeps only scoped guidance', () => {
  assert.doesNotMatch(systemPrompt, /herdr_(?:dispatch|status|reply|cleanup)|HERDR_ENV|ORCHESTRATION\.md|agy|codex/i)
  for (const omitted of ['`todo`', '`focus`', '`proactive_preferences`', 'create_side_chat', 'journal/YYYY-MM-DD']) {
    assert.ok(!sideChatSystemPrompt.includes(omitted), omitted)
  }
  for (const required of [
    'schedule', 'Discretion and alignment', 'Agent Home Directory', 'PROACTIVE_PREFERENCES.md',
    '旁聊里对「手上还有什么事」「现在在做什么」「还有什么待办」这类未指明范围的提问，一律只按本旁聊的话题和 `[旁聊背景摘要]` 回答（空白旁聊直接说明本会话暂无事项），不要去读 `memory/FOCUS.md` 或列全局定时任务。',
    '仅当用户明确点名要查主对话、主线进度、全局待办或某件主线事项时，才按需 `read` 相关文件后回答，答完回到本旁聊的话题。',
  ]) {
    assert.ok(sideChatSystemPrompt.includes(required), required)
  }
})

test('openPiSession keeps the native Pi tools next to the turn tools, loads only enabled skills and composes the system prompt', async (context) => {
  const { root, home, stateDir } = await fixture(context)
  await writeSkill(join(stateDir, 'skills'), 'custom-sop')
  await writeSkill(join(home, '.agents', 'skills'), 'herdr')
  await writeSkill(join(home, '.agents', 'skills'), 'arkcli-noise')
  const { modelRuntime, model } = await loopbackModel(context, root, [])
  const sideChatTool: BrainTool = {
    name: 'create_side_chat', description: 'Open a side chat', parameters: Schema.Struct({ title: Schema.String }),
    execute: async () => ({ kind: 'thread' }),
  }
  const request = turnRequest({ message: message(1, 'user', 'Check the native Pi session'), history: [] }, {
    cwd: stateDir, instructions: '## USER.md\n- Prefer Carbon high.', tools: [sideChatTool],
    soul: { name: '黑豆', personality: '说话简洁。' },
  })

  const session = await openPiSession(request, { stateDir, modelRuntime, model })
  context.after(() => session.dispose())
  assert.equal(session.sessionManager.isPersisted(), true)
  assert.equal(session.sessionManager.getSessionId(), mainSessionId)
  assert.equal((await stat(join(stateDir, 'sessions'))).mode & 0o777, 0o700)
  const activeTools = session.getActiveToolNames()
  assert.deepEqual([...nativeTools, 'create_side_chat'].filter((name) => !activeTools.includes(name)), [])
  assert.deepEqual(session.resourceLoader.getSkills().skills.map(({ name }) => name).sort(), ['custom-sop'])
  assert.equal(
    session.resourceLoader.getSystemPrompt(),
    `${systemPrompt}\n\n## Assistant Persona (SOUL.md)\n- Name: 黑豆\n说话简洁。\n\n## USER.md\n- Prefer Carbon high.`,
  )
  assert.match(systemPrompt, /only when the current user directly asks/)
  const ready = await openPiSession({
    ...request, sessionMode: 'ephemeral',
    herdrEnvironment: { state: 'ready', skillEnabled: true, orchestration: '## Review rule' },
  }, { stateDir, modelRuntime, model })
  context.after(() => ready.dispose())
  assert.deepEqual(ready.resourceLoader.getSkills().skills.map(({ name }) => name).sort(), ['custom-sop', 'herdr'])
  assert.match(ready.resourceLoader.getSystemPrompt() ?? '', /## ORCHESTRATION.md\n## Review rule/)

  await writeFile(join(stateDir, 'skills.json'), '{broken')
  const corrupt = await openPiSession({ ...request, sessionMode: 'ephemeral' }, { stateDir, modelRuntime, model })
  context.after(() => corrupt.dispose())
  assert.deepEqual(corrupt.resourceLoader.getSkills().skills, [])
  assert.ok(corrupt.getActiveToolNames().includes('bash'))
  await rm(join(stateDir, 'skills.json'))

  const anonymous = await openPiSession({ ...request, soul: undefined, tools: [] }, { modelRuntime, model })
  context.after(() => anonymous.dispose())
  assert.equal(anonymous.sessionManager.isPersisted(), false)
  assert.equal(anonymous.getActiveToolNames().includes('create_side_chat'), false)
  assert.match(anonymous.resourceLoader.getSystemPrompt() ?? '', new RegExp(`## Assistant Persona \\(SOUL\\.md\\)\\n- Name: ${defaultAssistantName}\\n`))

  const sideChat = await openPiSession(turnRequest({
    message: message(2, 'user', 'Check a new side chat', 'blank-side-chat'), history: [],
  }, { cwd: stateDir }), { stateDir, modelRuntime, model })
  context.after(() => sideChat.dispose())
  assert.ok(sideChat.resourceLoader.getSystemPrompt()?.startsWith(`${sideChatSystemPrompt}\n\n## Assistant Persona`))

  const restricted = await openPiSession({ ...request, customToolsOnly: true, sessionMode: 'ephemeral', coordinationPrompt: { prompt: 'Coordinate only' } }, { stateDir, modelRuntime, model })
  context.after(() => restricted.dispose())
  assert.deepEqual(restricted.getActiveToolNames(), ['create_side_chat'])
  assert.deepEqual(restricted.resourceLoader.getSkills().skills, [])
  assert.equal(restricted.sessionManager.isPersisted(), false)
})

test('a scheduled Pi session runs a native tool with skills and the bash guard, without persisting or mounting schedule', { timeout: 10_000 }, async (context) => {
  const { root, stateDir } = await fixture(context)
  const file = join(stateDir, 'handoff.txt')
  await writeFile(file, 'fixture Handoff evidence')
  await writeSkill(join(stateDir, 'skills'), 'handoff-fixture')
  await writeSkill(join(stateDir, 'skills'), 'herdr')
  const { modelRuntime, model, requests, wireText } = await loopbackModel(context, root, [
    toolCallReply('read', { path: file }), textReply('已核对 Handoff'),
  ])
  const user = message(1, 'user', '汇总 PM/BE 与 CI/CD 的 Handoff')
  const instructions = scheduledQueryInstructions('on_change')
  const session = await openPiSession(turnRequest({ message: user, history: [] }, {
    cwd: stateDir, sessionMode: 'ephemeral', scheduledQuery: { instructions },
  }), { stateDir, modelRuntime, model })
  context.after(() => session.dispose())
  assert.equal(session.sessionManager.isPersisted(), false)
  assert.deepEqual(session.resourceLoader.getSkills().skills.map(({ name }) => name), ['handoff-fixture'])
  const guard = await session.extensionRunner.emitToolCall({
    type: 'tool_call', toolName: 'bash', toolCallId: randomUUID(), input: { command: 'git push --force origin main' },
  })
  assert.equal(guard?.block, true)
  assert.match(guard?.reason ?? '', /git push --force/)
  await session.prompt(user.content)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0]?.tools?.map(({ function: tool }) => tool.name).sort(), [...nativeTools].sort())
  assert.ok(wireText(0, 'system').join('\n').includes(instructions))
  assert.match(wireText(1, 'tool').join('\n'), /fixture Handoff evidence/)
  assert.equal(session.getLastAssistantText(), '已核对 Handoff')
})

test('a Pi coordination turn uses the name from SOUL.md in its model-facing prompt', async (context) => {
  const { root, stateDir } = await fixture(context)
  await writeFile(join(stateDir, 'SOUL.md'), '---\nname: Nova\n---\n\nBe concise.\n')
  const { modelRuntime, model, wireText } = await loopbackModel(context, root, [textReply('Done')])
  const session = await openPiSession(turnRequest({ message: message(1, 'user', 'Check the review'), history: [] }, {
    cwd: stateDir, soul: await readSoul(stateDir), sessionMode: 'ephemeral', coordinationPrompt: { prompt: 'Review complete' }, customToolsOnly: true,
    instructions: '## USER.md\nUse the preferred backup reviewer.',
  }), { stateDir, modelRuntime, model })
  context.after(() => session.dispose())
  await session.prompt('Review complete')
  const instructions = wireText(0, 'system').join('\n')
  assert.match(instructions, /Name: Nova/u)
  assert.match(instructions, /## USER.md\nUse the preferred backup reviewer\./u)
  assert.doesNotMatch(instructions, /\bDamiao\b/u)
})

test('Pi coordination accepts empty text, reports strict tool validation errors and stops at committed delivery', async (context) => {
  const dirs = await fixture(context)
  const { provider, requests } = await loopbackModel(context, dirs.root, [
    textReply(''),
    toolCallReply('deliver_final', { notMessage: 'synthetic invalid argument' }), textReply(''),
    toolCallReply('deliver_final', { message: 'Premature delivery' }), textReply('Still coordinating'),
    toolCallReply('deliver_final', { message: 'Fixture delivery' }),
    httpErrorReply(400, 'fixture', 'Unexpected continuation after delivery'),
  ])
  const infer = await configureLoopback(dirs, provider)
  const delivered: unknown[] = []
  const errors: string[] = []
  const request = turnRequest({ message: message(1, 'user', 'Review complete'), history: [] }, {
    cwd: dirs.stateDir, sessionMode: 'ephemeral', coordinationPrompt: { prompt: 'Coordinate only' }, customToolsOnly: true,
    tools: [{
      name: 'deliver_final', description: 'Deliver final output', parameters: Schema.Struct({ message: Schema.String }),
      endsTurnOnCompletion: true,
      async execute(input): Promise<JsonValue> {
        if ((input as { message: string }).message === 'Premature delivery') return { status: 'rejected', reason: 'Fixture worker is still running' }
        delivered.push(input)
        return { status: 'delivered', __endProactiveTurn: true }
      },
    }],
    onActivity({ step }) { if (step?.status === 'error' && step.toolName) errors.push(step.toolName) },
  })
  assert.equal(await infer(request), '')
  assert.equal(await infer(request), '')
  assert.deepEqual(errors, ['deliver_final'])
  assert.deepEqual(delivered, [])
  assert.equal(await infer(request), 'Still coordinating')
  assert.deepEqual(delivered, [])
  assert.equal(await infer(request), '')
  assert.deepEqual(delivered, [{ message: 'Fixture delivery' }])
  assert.equal(requests.length, 6)
})

/** Asks the session's extensions whether a tool call may run; nothing is executed. */
async function toolCallGuard(context: TestContext) {
  const { root, stateDir } = await fixture(context)
  const { modelRuntime, model } = await loopbackModel(context, root, [])
  const session = await openPiSession(
    turnRequest({ message: message(1, 'user', 'Guard check'), history: [] }, { cwd: stateDir }),
    { stateDir, modelRuntime, model },
  )
  context.after(() => session.dispose())
  return (toolName: string, command: string) => session.extensionRunner.emitToolCall({
    type: 'tool_call', toolName, toolCallId: randomUUID(), input: { command },
  })
}

test('the catastrophic bash guard blocks recursive deletes of / or $HOME, forced pushes and disk formatting before they run', async (context) => {
  const check = await toolCallGuard(context)
  const blocked: [string, RegExp][] = [
    ['rm -rf /', /recursive delete/],
    ['cd /tmp && rm -rf ~', /recursive delete/],
    ['ls; rm -Rrf $HOME ', /recursive delete/],
    ['git push --force origin main', /git push --force/],
    ['git push origin main -f', /git push --force/],
    ['mkfs.ext4 /dev/disk2', /disk formatting/],
    ['diskutil eraseDisk JHFS+ Blank /dev/disk2', /disk formatting/],
  ]
  for (const [command, reason] of blocked) {
    const result = await check('bash', command)
    assert.equal(result?.block, true, command)
    assert.match(result?.reason ?? '', reason, command)
    assert.match(result?.reason ?? '', /Ask the user explicitly first\.$/, command)
  }
  for (const command of [
    'rm -rf ./build', 'rm -rf /tmp/build', 'ls -la ~', 'git push origin main', 'git push --force-with-lease origin main',
    'git status', 'diskutil list',
  ]) {
    assert.equal(await check('bash', command), undefined, command)
  }
  assert.equal(await check('read', 'rm -rf /'), undefined)
})

test('the catastrophic bash guard also blocks sudo, reordered flags and path variants of the same deletes', async (context) => {
  const check = await toolCallGuard(context)
  for (const command of [
    'sudo rm -rf /', 'rm -fr /', 'rm -r -f ~', 'rm -rf ~/', 'rm -rf /*', 'rm -rf "$HOME"', 'rm --recursive ${HOME}/',
    'if true; then rm -rf /; fi',
  ]) {
    assert.equal((await check('bash', command))?.block, true, command)
  }
  for (const command of ['rm -rf ~/Downloads/tmp', 'sudo rm -rf /var/tmp/build', 'rm -f /', 'rm -rf "$HOME/.cache/damiao"']) {
    assert.equal(await check('bash', command), undefined, command)
  }
})

test('each conversation keeps its own persistent Pi session, seeded once with the side chat summary and the history tail', async (context) => {
  const { root, stateDir } = await fixture(context)
  const { modelRuntime, model, requests, wireText } = await loopbackModel(context, root, [
    textReply('先确认回滚窗口。'), textReply('再确认灰度比例。'),
  ])
  const threadId = randomUUID().toUpperCase()
  const history = [
    message(1, 'user', '很早之前的一句话', threadId), message(2, 'assistant', '较新的回复', threadId), message(3, 'user', '最新的追问', threadId),
  ]
  const summary = '已确认需要对比两个失效策略，目标是选出易于回滚的一种。'
  const sideTurn = turnRequest(
    { message: message(4, 'user', '先看回滚条件', threadId), threadSummary: ` ${summary}\n`, history },
    { cwd: stateDir },
  )
  const open = (request: InferenceRequest) => openPiSession(request, { stateDir, modelRuntime, model, tailCharBudget: 10 })
  const seeds = (session: Awaited<ReturnType<typeof open>>) => session.sessionManager.getEntries().flatMap((entry) =>
    entry.type === 'custom_message' ? [[entry.customType, entry.content]] : [])

  // Seed a side chat under the shared prompt used before scope isolation.
  const first = await open({ ...sideTurn, scheduledQuery: { instructions: systemPrompt } })
  assert.equal(first.sessionManager.getSessionId(), threadId.toLowerCase())
  assert.deepEqual(seeds(first), [
    ['sidechat-seed', `[旁聊背景摘要]\n${summary}`],
    ['daemon-history', `Conversation history:\n${JSON.stringify([
      { role: 'assistant', content: '较新的回复' }, { role: 'user', content: '最新的追问' },
    ])}`],
  ])
  await first.prompt(buildUserPrompt(sideTurn.context))
  assert.equal(first.getLastAssistantText(), '先确认回滚窗口。')
  assert.ok(wireText(0, 'system')[0]?.startsWith(systemPrompt))
  const sessionPath = first.sessionManager.getSessionFile()
  assert.ok(sessionPath)
  await first.dispose()
  const seeded = history[1]!
  assert.equal(await appendSpokenProactiveToPiSession({
    stateDir, cwd: stateDir, threadId, source: 'proactive', messageId: seeded.id, content: seeded.content, sentAt: seeded.createdAt,
  }), true)

  const second = await open(turnRequest(
    { message: message(6, 'user', '灰度比例呢', threadId), threadSummary: '不同的摘要', history: [message(5, 'assistant', '不会再次注入的历史', threadId)] },
    { cwd: stateDir },
  ))
  assert.equal(second.sessionManager.getSessionId(), threadId.toLowerCase())
  assert.equal(second.sessionManager.getSessionFile(), sessionPath)
  assert.deepEqual(seeds(second), seeds(first))
  await second.prompt('灰度比例呢')
  assert.equal(second.getLastAssistantText(), '再确认灰度比例。')
  assert.ok(wireText(1, 'system')[0]?.startsWith(`${sideChatSystemPrompt}\n\n## Assistant Persona`))
  await second.dispose()
  const resumedWire = JSON.stringify(requests[1]?.messages)
  for (const expected of [summary, '最新的追问', '先看回滚条件', '先确认回滚窗口。', '灰度比例呢']) assert.ok(resumedWire.includes(expected), expected)
  assert.doesNotMatch(resumedWire, /很早之前的一句话|不同的摘要|不会再次注入的历史/)

  const main = await open(turnRequest({ message: message(7, 'user', '主对话'), history: [] }, { cwd: stateDir }))
  assert.equal(main.sessionManager.getSessionId(), mainSessionId)
  assert.deepEqual(seeds(main), [])
  await main.dispose()
  const named = (id: string) => open(turnRequest({ message: message(8, 'user', '旁聊', id), history: [] }, { cwd: stateDir }))
  const sessions = [await named('thread-1'), await named('thread-1'), await named('thread-2')]
  const ids = sessions.map((session) => session.sessionManager.getSessionId())
  for (const session of sessions) await session.dispose()
  assert.match(ids[0]!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual([ids[0] === ids[1], ids[0] === ids[2]], [true, false])
  assert.ok((await readdir(join(stateDir, 'sessions'), { recursive: true })).some((name) => name.endsWith('.jsonl')))
})

test('Pi receives the silent opening as assistant history along with one side chat summary on first turn and resume', async (context) => {
  const { root, stateDir } = await fixture(context)
  const { modelRuntime, model, requests, wireText } = await loopbackModel(context, root, [
    textReply('先看清理策略。'), textReply('我们接着确认恢复窗口。'),
  ])
  const threadId = randomUUID()
  const opening = { ...message(1, 'assistant', '这里继续聊缓存回滚。你想先核对哪项条件？', threadId), silent: true } as const
  const threadSummary = '主对话已选定两种待比较的失效策略。'
  const firstMessage = message(2, 'user', '先聊清理策略', threadId)
  const firstReply = message(3, 'assistant', '先看清理策略。', threadId)
  const turns = [
    { message: firstMessage, history: [opening], threadSummary },
    { message: message(4, 'user', '恢复窗口呢', threadId), history: [opening, firstMessage, firstReply], threadSummary },
  ]
  for (const turn of turns) {
    const session = await openPiSession(turnRequest(turn, { cwd: stateDir }), { stateDir, modelRuntime, model })
    try {
      await session.prompt(buildUserPrompt(turn))
    } finally {
      await session.dispose()
    }
  }
  assert.equal(requests.length, 2)
  for (const [index] of requests.entries()) {
    const wire = wireText(index, 'user').join('\n')
    assert.equal(wire.split('[旁聊背景摘要]').length, 2)
    assert.equal(wire.split(threadSummary).length, 2)
    assert.equal(wire.split(opening.content).length, 2)
    assert.ok(wire.includes(`Conversation history:\n${JSON.stringify([{ role: 'assistant', content: opening.content }])}`))
  }
  assert.ok(wireText(1, 'assistant').includes(firstReply.content))
  assert.ok(wireText(1, 'user').includes(turns[1]!.message.content))
})

test('a resumed Pi session declares this turn’s custom tools after the transcript previously removed them', { timeout: 10_000 }, async (context) => {
  const { root, stateDir } = await fixture(context)
  const sideChat = { kind: 'thread', threadId: 'productization-thread' }
  const calls: unknown[] = []
  const allTools = ['herdr_status', 'schedule', 'update_focus_snooze', 'create_side_chat'].map((name): BrainTool => ({
    name, description: `Fixture ${name}`, parameters: Schema.Struct({ title: Schema.String }),
    async execute(input) { calls.push(input); return sideChat },
  }))
  const { modelRuntime, model, requests, wireText } = await loopbackModel(context, root, [
    textReply('Earlier reply'), textReply('Turn 1 reply'),
    toolCallReply('create_side_chat', { title: '产品化' }), textReply('旁聊已创建'),
    textReply('Turn 3 reply'),
  ])

  async function runTurn(seq: number, content: string, tools: BrainTool[]) {
    const session = await openPiSession(turnRequest({ message: message(seq, 'user', content), history: [] }, {
      cwd: stateDir, tools,
    }), { stateDir, modelRuntime, model })
    try {
      assert.equal(session.sessionManager.getSessionId(), mainSessionId)
      const file = session.sessionManager.getSessionFile()
      assert.ok(file)
      const active = session.getActiveToolNames().sort()
      const registered = session.getAllTools().map(({ name }) => name)
      await session.prompt(content)
      return { file, active, registered }
    } finally { await session.dispose() }
  }

  // An earlier turn introduced these tools, so Turn 1 records their removal on disk.
  const earlier = await runTurn(1, 'Earlier request', allTools)
  const first = await runTurn(2, 'Turn 1 request', allTools.slice(0, 1))
  assert.equal(first.file, earlier.file)
  const entries = parseSessionEntries(await readFile(first.file, 'utf8'))
  const removed = entries.flatMap((entry) => entry.type === 'message' && entry.message.role === 'system'
    ? (entry.message.toolsRemoved ?? []).map(({ name }) => name)
    : [])
  assert.deepEqual(removed.sort(), ['create_side_chat', 'schedule', 'update_focus_snooze'])

  const second = await runTurn(3, '可以，你开个旁聊专门聊这件事吧，聊如何产品化的事', allTools)
  const third = await runTurn(4, 'Turn 3 request', allTools.slice(0, 2))
  assert.equal(second.file, first.file)
  assert.equal(third.file, first.file)
  assert.ok(wireText(2, 'assistant').includes('Turn 1 reply'))
  assert.ok(wireText(4, 'assistant').includes('旁聊已创建'))
  assert.equal(requests.length, 5)

  const expected = (...names: string[]) => [...nativeTools, ...names].sort()
  const onWire = (index: number) => requests[index]?.tools?.map(({ function: { name } }) => name).sort()
  const allNames = expected(...allTools.map(({ name }) => name))
  assert.deepEqual(earlier.active, allNames)
  assert.deepEqual(onWire(0), allNames)
  assert.deepEqual(first.active, expected('herdr_status'))
  assert.deepEqual(onWire(1), first.active)
  assert.deepEqual({ active: second.active, wire: onWire(2), calls, toolResult: wireText(3, 'tool') }, {
    active: allNames, wire: allNames, calls: [{ title: '产品化' }], toolResult: [JSON.stringify(sideChat)],
  })
  assert.deepEqual(onWire(3), second.active)
  assert.deepEqual(third.active, expected('herdr_status', 'schedule'))
  assert.deepEqual(onWire(4), third.active)
  assert.equal(third.registered.includes('create_side_chat'), false)
})

test('a real Pi turn sends the persona, standing instructions, quoted message and untruncated history, and a tool that opens a decision ends the turn', { timeout: 10_000 }, async (context) => {
  const { root } = await fixture(context)
  const longReply = `${'Earlier analysis section. '.repeat(260)}Option A (ALPHA_DIRECT_SYNC_901) or option B (BETA_OUTBOX_IDEMPOTENT_902)`
  assert.ok(longReply.length > 6_000)
  const turn: TurnContext = {
    message: message(3, 'user', 'Make a plan'),
    quotedMessage: { role: 'assistant', content: `${'Earlier proposal '.repeat(35)}with exact rollout criteria` },
    history: [message(1, 'user', 'Compare both designs'), message(2, 'assistant', longReply)],
  }
  const proposal = { status: 'pending_decision', decisionId: 'test-decision' } as const
  let calls = 0
  const { modelRuntime, model, requests, wireText } = await loopbackModel(context, root, [
    toolCallReply('propose_mini_app', { content: 'Create a draft' }),
  ])
  const session = await openPiSession(turnRequest(turn, {
    cwd: root, instructions: '## AGENTS.md\nAct decisively.', soul: { name: '黑豆', personality: '说话简洁。' },
    tools: [{
      name: 'propose_mini_app', parameters: Schema.Struct({ content: Schema.String }), description: 'Create a pending proposal',
      async execute(input) {
        assert.deepEqual(input, { content: 'Create a draft' })
        calls += 1
        return proposal
      },
    }],
  }), { modelRuntime, model })
  context.after(() => session.dispose())

  await session.prompt(buildUserPrompt(turn))
  assert.equal(calls, 1, JSON.stringify(session.messages))
  assert.equal(requests.length, 1)
  assert.ok(wireText(0, 'system').join('\n').includes(
    `${systemPrompt}\n\n## Assistant Persona (SOUL.md)\n- Name: 黑豆\n说话简洁。\n\n## AGENTS.md\nAct decisively.`,
  ))
  const userTexts = wireText(0, 'user')
  assert.match(userTexts.at(-1) ?? '', /^Quoted earlier message \(context only, not a new request\):\n[\s\S]*with exact rollout criteria[\s\S]*Current user message:\nMake a plan$/)
  assert.equal(
    userTexts.find((text) => text.includes('Conversation history:'))?.includes(JSON.stringify(longReply).slice(1, -1)),
    true,
  )
  const toolNames = requests[0]?.tools?.map(({ function: { name } }) => name) ?? []
  assert.deepEqual([...nativeTools, 'propose_mini_app'].filter((name) => !toolNames.includes(name)), [])
})

test('PiInference streams the persistent session and confirms only steers taken by the agent', { timeout: 15_000 }, async (context) => {
  const { root, home, stateDir } = await fixture(context)
  const toolName = 'composio_gmail_work__gmail_fetch_emails'
  const stepLabel = '调用连接器工具: Gmail · work'
  let stalled: ServerResponse | undefined
  let releaseBoundaryWhenReady!: (release: () => void) => void
  const steeringBoundary = new Promise<() => void>((resolve) => { releaseBoundaryWhenReady = resolve })
  const { provider, requests } = await loopbackModel(context, root, [
    (send, response) => {
      send({ role: 'assistant', reasoning_content: '先做查询' })
      toolCallReply(toolName, { query: 'documented value' }, '先查原始记录。')(send, response)
    },
    (send, response) => {
      send({ role: 'assistant', reasoning_content: '核对查询结果' })
      send({ role: 'assistant', content: '查到了：' })
      send({ content: '42。' })
      send({}, 'stop')
      response.end('data: [DONE]\n\n')
    },
    (send, response) => {
      send({ role: 'assistant', content: '已完成前半部分' })
      stalled = response
    },
    (send, response) => releaseBoundaryWhenReady(() => textReply('Before the interjection')(send, response)),
    textReply('After the interjection'),
  ])
  await mkdir(join(home, '.pi', 'agent'), { recursive: true })
  await writeFile(join(home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: { loopback: provider } }))
  await new BrainModelConfigStore(stateDir).setConfig({ provider: 'loopback', modelId: 'test' })

  const infer = (request: InferenceRequest) => Effect.runPromise(BrainInference.use((engine) => engine.infer(request)).pipe(
    Effect.provide(isolatedInference(stateDir)),
  ))
  const deltas: string[] = []
  const steps: BrainActivityStep[] = []
  const phases = new Set<string>()
  const lifecycle: [kind: string, id: string, action: string, content: string | undefined][] = []
  let controls: ActiveBrainSessionControls | undefined
  let released = 0
  const lookups: unknown[] = []
  const request = (content: string, seq: number): InferenceRequest => turnRequest({ message: message(seq, 'user', content), history: [] }, {
    cwd: stateDir,
    tools: [{
      name: toolName, stepLabel, description: '[Gmail · work] Find email', parameters: Schema.Struct({ query: Schema.String }),
      async execute(input) {
        lookups.push(input)
        return { value: 42 }
      },
    }],
    onDelta: (text, block) => {
      deltas.push(text)
      if (block) lifecycle.push([block.kind, block.id, block.action, text])
    },
    onActivity({ phase, step, block, thinkingDelta }) {
      if (phase) phases.add(phase)
      if (step) {
        steps.push(step)
        lifecycle.push(['tool', step.id, step.status, undefined])
      }
      if (block) lifecycle.push([block.kind, block.id, block.action, block.content ?? thinkingDelta])
    },
    onSessionReady(ready) {
      controls = ready
      return () => { released += 1 }
    },
  })

  assert.equal(await infer(request('文档里的数值是多少？', 1)), '查到了：42。')
  assert.equal(deltas.join(''), '先查原始记录。查到了：42。')
  assert.deepEqual(lifecycle.filter(([, , action]) => action !== 'start' && action !== 'append').map(([kind, , action, content]) => [kind, action, content]), [
    ['thinking', 'end', '先做查询'], ['text', 'end', '先查原始记录。'],
    ['tool', 'running', undefined], ['tool', 'done', undefined],
    ['thinking', 'end', '核对查询结果'], ['text', 'end', '查到了：42。'],
  ])
  for (const kind of ['thinking', 'text']) {
    const starts = lifecycle.filter(([part, , action]) => part === kind && action === 'start').map(([, id]) => id)
    assert.equal(new Set(starts).size, 2, 'The same contentIndex in different assistant messages must not merge')
    assert.deepEqual(lifecycle.filter(([part, , action]) => part === kind && action === 'end').map(([, id]) => id), starts)
  }
  assert.deepEqual(lookups, [{ query: 'documented value' }])
  assert.deepEqual(steps.map(({ kind, toolName, label, status }) => [kind, toolName, label, status]), [
    ['tool', toolName, stepLabel, 'running'], ['tool', toolName, stepLabel, 'done'],
  ])
  assert.equal(steps[0]?.id, steps[1]?.id)
  assert.deepEqual([...phases].sort(), ['thinking', 'tool'])
  assert.equal(released, 1)
  assert.equal(requests.length, 2)
  assert.equal(await controls?.steer('太晚的插话'), false)

  deltas.length = 0
  const aborted = infer(request('再来一轮长推理', 2))
  const failure = assert.rejects(aborted, { _tag: 'InferenceError', message: 'INFERENCE_ABORTED_BY_USER' })
  for (let attempt = 0; attempt < 200 && deltas.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(deltas, ['已完成前半部分'])
  const undelivered = controls?.steer('Do not lose this queued message')
  await controls?.abort()
  await failure
  assert.equal(await undelivered, false)
  stalled?.end()
  assert.equal(released, 2)
  assert.ok(JSON.stringify(requests[2]?.messages).includes('查到了：42。'), 'The second turn continues the same persistent session')

  const steeredTurn = infer(request('Original prompt', 3))
  const releaseBoundary = await steeringBoundary
  let delivered = false
  const steering = controls?.steer('Explicit interjection').then((accepted) => { delivered = accepted; return accepted })
  await Promise.resolve()
  assert.equal(delivered, false)
  releaseBoundary()
  assert.equal(await steering, true)
  assert.equal(await steeredTurn, 'After the interjection')
  const wireMessages = JSON.stringify(requests[4]?.messages)
  assert.match(wireMessages, /Explicit interjection/)
  assert.doesNotMatch(wireMessages, /Do not lose this queued message/)
})

test('foreground Pi preserves legacy MCP tools and spawns a V2-owned server only once; schedules omit native MCP', { timeout: 15_000 }, async (context) => {
  const { root, home, stateDir, stopBeforeCleanup } = await fixture(context)
  const { provider, modelRuntime, model, requests } = await loopbackModel(context, root, [textReply('连接可用。')])
  const log = join(root, 'mcp-starts.log')
  const script = join(root, 'mcp-wrapper.mjs')
  await writeFile(script, `
    import { appendFileSync } from 'node:fs'
    appendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n')
    await import(${JSON.stringify(new URL('./fixtures/mcp-stdio-fixture.mjs', import.meta.url).href)})
  `)
  const server = (name: string, exposure: 'direct' | 'deferred') => ({
    type: 'stdio', command: process.execPath, args: [script, name], enabled: true, exposure,
  })
  await writeFile(join(stateDir, 'mcp.json'), JSON.stringify({ mcpServers: {
    legacy: server('legacy', 'direct'),
    'V2 Owned': server('owned', 'direct'),
  } }))
  await mkdir(join(home, '.pi', 'agent'), { recursive: true })
  await writeFile(join(home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: { loopback: provider } }))
  await new BrainModelConfigStore(stateDir).setConfig({ provider: 'loopback', modelId: 'test' })

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = stateDir
  const daemon = await startDaemon({ port: 0, inference: PiInference, connectors: { autoPoll: false } }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  stopBeforeCleanup(daemon.stop)
  const { connectorRegistry } = await daemon.runtime.runPromise(AmbientContextService)
  assert.equal(await connectorRegistry.isEnabled('mcp:legacy'), false)
  await connectorRegistry.updateConfig('mcp:v2-owned', { enabled: true })
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion: 0, content: '检查连接' }),
    signal: AbortSignal.timeout(3_000),
  })
  assert.equal(response.status, 201)
  await response.json()
  for (let attempt = 0; attempt < 250 && requests.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  const names = requests[0]?.tools?.map(({ function: tool }) => tool.name) ?? []
  assert.ok(names.includes('mcp__legacy__mutate_state'), JSON.stringify(names))
  assert.ok(names.includes('tool_search'))
  assert.ok(names.includes('mcp_v2-owned__list_signals'))
  assert.ok(!names.includes('mcp_v2-owned__mutate_state'))
  const starts = async () => (await readFile(log, 'utf8')).trim().split('\n').sort()
  assert.deepEqual(await starts(), ['legacy', 'owned'])

  const scheduled = await openPiSession(turnRequest({ message: message(2, 'user', '定时查询'), history: [] }, {
    cwd: stateDir, sessionMode: 'ephemeral', scheduledQuery: { instructions: 'Read-only fixture.' },
  }), { stateDir, modelRuntime, model })
  try {
    assert.ok(scheduled.getAllTools().every(({ name }) => !name.startsWith('mcp__')))
  } finally {
    await scheduled.dispose()
  }
  assert.deepEqual(await starts(), ['legacy', 'owned'])
})

async function startLoopbackDaemon(dirs: Awaited<ReturnType<typeof fixture>>, provider: Awaited<ReturnType<typeof loopbackModel>>['provider'],
  options: Pick<NonNullable<Parameters<typeof startDaemon>[0]>, 'proactiveWorker'> = {}) {
  const { stateDir, stopBeforeCleanup } = dirs
  await configureLoopback(dirs, provider)
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = stateDir
  const daemon = await startDaemon({ port: 0, inference: PiInference, connectors: { autoPoll: false }, ...options }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  stopBeforeCleanup(daemon.stop)
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/v1`
  async function json<Result>(route: string, body?: object, signal = AbortSignal.timeout(3000)) {
    const response = await fetch(url + route, {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      signal,
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    })
    return await response.json() as Result
  }
  const chat = (content: string) => json<MessageResult>('/messages', {
    clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion: 0, content,
  })
  const settled = async (ready: (snapshot: Bootstrap) => boolean) => {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      const snapshot = await json<Bootstrap>('/bootstrap')
      if (snapshot.activeBrainMessages?.length === 0 && ready(snapshot)) return snapshot
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail('Timed out waiting for the turn to settle')
  }
  return { chat, json, settled, runtime: daemon.runtime }
}

test('real Stage 2 Pi shares main tools, MCP, skills and standing context, writes an artifact and syncs only the delivered text', { timeout: 20_000 }, async (context) => {
  const dirs = await fixture(context)
  const { root, stateDir } = dirs
  await writeSkill(join(stateDir, 'skills'), 'fixture-review-skill')
  await mkdir(join(stateDir, 'memory/people'), { recursive: true })
  await Promise.all([
    writeFile(join(stateDir, 'AGENTS.md'), 'Review charter fixture.'),
    writeFile(join(stateDir, 'memory/USER.md'), 'User standing fixture.'),
    writeFile(join(stateDir, 'memory/MEMORY.md'), 'Memory standing fixture.'),
    writeFile(join(stateDir, 'memory/ORCHESTRATION.md'), 'Orchestration standing fixture.'),
    writeFile(join(stateDir, 'memory/PROACTIVE_PREFERENCES.md'), '## Pause and volume\n\n## Topics, sources and delivery\n- Report only verified changes.'),
    writeFile(join(stateDir, 'memory/people/INDEX.md'), 'People index fixture.'),
    writeFile(join(stateDir, 'SOUL.md'), '---\nname: Review persona\n---\n\nPersona standing fixture.\n'),
    writeFile(join(stateDir, 'mcp.json'), JSON.stringify({ mcpServers: {
      'Review Wire': { type: 'stdio', command: process.execPath, args: [new URL('./fixtures/mcp-stdio-fixture.mjs', import.meta.url).pathname],
        enabled: true, exposure: 'direct' },
    } })),
  ])
  const delivered = 'A verified change is ready.\n\nThe supporting draft is available.'
  const candidateSummary = 'The release window moved back two days.'
  const connectorTool = 'mcp_review-wire__list_signals'
  let artifact: string | undefined
  const scripted = await loopbackModel(context, root, [
    textReply('Foreground seeded.'),
    toolCallReply(connectorTool, {}),
    toolCallReply('asset_path', { title: 'Review draft', zone: 'artifact' }),
    (send, response) => {
      artifact = (JSON.parse(scripted.wireText(3, 'tool').at(-1)!) as { path: string }).path
      toolCallReply('bash', { command: `printf '%s' 'Verified draft' > ${JSON.stringify(artifact)}` })(send, response)
    },
    toolCallReply('proactive_checkpoint_note', { note: 'Checked fixture source at revision 1.' }),
    toolCallReply('propose_world_fact', { factKey: 'release.window', summary: candidateSummary }),
    textReply(delivered),
    textReply('The draft is about a verified change.'),
  ])
  let clock = Date.now()
  const daemon = await startLoopbackDaemon(dirs, scripted.provider, { proactiveWorker: {
    now: () => new Date(clock), patrolMs: 2 * 60_000, sleep: (ms) => Effect.sleep(Math.max(1, Math.min(ms, 15))),
  } })
  const ambient = daemon.runtime.runSync(AmbientContextService)
  await ambient.connectorRegistry.updateConfig('mcp:review-wire', { enabled: true })
  await daemon.chat('Seed foreground history')
  await daemon.settled(({ messages }) => messages.some(({ content }) => content === 'Foreground seeded.'))
  const sessionDir = join(stateDir, 'sessions')
  const originalSessions = await readdir(sessionDir)
  clock += 3 * 60_000
  const store = daemon.runtime.runSync(SqliteStore)
  for (let i = 0; i < 250; i++) {
    const synced = await daemon.runtime.runPromise(store.read((db) => db.prepare(
      'SELECT pi_synced_at FROM deliveries WHERE pi_synced_at IS NOT NULL').pluck().get()))
    if (synced) break
    if (i === 249) assert.fail('Proactive delivery was not synced to the main Pi session')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.deepEqual(await readdir(sessionDir), originalSessions)
  assert.equal(await readFile(artifact!, 'utf8'), 'Verified draft')
  const [foreground, background] = scripted.requests
  const names = (request: typeof foreground) => request!.tools!.map(({ function: tool }) => tool.name).sort()
  const foregroundOnly = ['propose_profile_update', 'propose_orchestration_setup', 'suggest_capability_setup']
  assert.ok(names(foreground).includes('suggest_capability_setup'))
  assert.ok(!names(foreground).includes('propose_world_fact'))
  assert.deepEqual(names(background), [
    ...names(foreground).filter((name) => !foregroundOnly.includes(name)),
    'proactive_checkpoint_note', 'propose_world_fact',
  ].sort())
  assert.equal(background?.tools?.find(({ function: tool }) => tool.name === 'propose_world_fact')?.function.parameters?.additionalProperties, false)
  const deliveredMessage = (await daemon.settled(({ messages }) => messages.some(({ content }) => content === delivered)))
    .messages.find(({ content }) => content === delivered)
  const ref = Schema.decodeUnknownSync(WorldFactCandidateRef)(deliveredMessage?.refs[0])
  assert.equal(ref.summary, candidateSummary)
  for (const name of [...nativeTools, 'schedule', 'todo', 'focus', 'world_fact', 'proactive_preferences', 'search_conversations', 'asset_path', 'asset', connectorTool]) {
    assert.ok(names(background).includes(name), name)
  }
  for (const marker of ['Review charter fixture', 'User standing fixture', 'Memory standing fixture', 'Orchestration standing fixture',
    'Report only verified changes', 'People index fixture', 'FOCUS.md', 'Persona standing fixture', 'fixture-review-skill']) {
    assert.ok(scripted.wireText(0, 'system').join().includes(marker), marker)
    assert.ok(scripted.wireText(1, 'system').join().includes(marker), marker)
  }
  const entries = reopenMainSession(stateDir).getEntries()
  const spoken = entries.filter((entry) => entry.type === 'custom_message' && entry.customType.startsWith('proactive:'))
  assert.equal(spoken.length, 1)
  assert.match(JSON.stringify(spoken), /A verified change is ready/)
  assert.doesNotMatch(JSON.stringify(entries), /New external observations|Checked fixture source/)
  assert.ok(!JSON.stringify(entries).includes(candidateSummary))
  assert.equal(await daemon.runtime.runPromise(store.read((db) =>
    db.prepare('SELECT briefing_notes FROM proactive_checkpoint WHERE id = 1').pluck().get())), 'Checked fixture source at revision 1.')
  await daemon.chat('What was your last proactive update about?')
  await daemon.settled(({ messages }) => messages.some(({ content }) => content === 'The draft is about a verified change.'))
  const foregroundHistory = JSON.stringify(scripted.requests.at(-1)?.messages)
  assert.match(foregroundHistory, /A verified change is ready/)
  assert.doesNotMatch(foregroundHistory, /Checked fixture source at revision 1/)
  assert.ok(!foregroundHistory.includes(candidateSummary))
})

test('Stage 2 persists provider usage before a tool continuation times out and rejects side-chat creation clearly', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  let markContinuation!: () => void
  const continuationStarted = new Promise<void>((resolve) => { markContinuation = resolve })
  const scripted = await loopbackModel(context, dirs.root, [
    toolCallReply('create_side_chat', { title: 'Unauthorized side chat', contextSummary: 'Background review context' }, undefined, {
      prompt_tokens: 110, completion_tokens: 2, total_tokens: 112, prompt_tokens_details: { cached_tokens: 100 },
    }),
    (send) => {
      send({ role: 'assistant', content: 'Unfinished review.' })
      markContinuation()
    },
  ])
  scripted.provider.models[0]!.cost = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }
  let clock = Date.now()
  const daemon = await startLoopbackDaemon(dirs, scripted.provider, { proactiveWorker: {
    now: () => new Date(clock), patrolMs: 120_000, timeoutMs: 2000, retryMs: [60_000, 60_000, 60_000],
    sleep: (ms) => Effect.sleep(Math.max(1, Math.min(ms, 15))),
  } })
  const store = daemon.runtime.runSync(SqliteStore)
  const readRun = () => daemon.runtime.runPromise(store.read((db) => db.prepare<[], {
    status: string; input: number; output: number; effective: number; microUsd: number
  }>(`SELECT status, input_tokens AS input, output_tokens AS output, effective_tokens AS effective, cost_micro_usd AS microUsd
    FROM decision_runs ORDER BY rowid DESC LIMIT 1`).get()))
  clock += 121_000
  await continuationStarted
  assert.match(scripted.wireText(1, 'tool').join('\n'), /创建旁聊需要用户明确指示/u)
  const usage = { input: 110, output: 2, effective: 22, microUsd: 64 }
  assert.deepEqual(await readRun(), { status: 'running', ...usage })
  for (let i = 0; i < 250 && (await readRun())?.status === 'running'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.deepEqual(await readRun(), { status: 'failed', ...usage })
  await daemon.settled(({ messages, threads }) => messages.length === 0 && (threads?.length ?? 0) === 0)
  assert.equal(await daemon.runtime.runPromise(store.read((db) =>
    db.prepare('SELECT COUNT(*) FROM deliveries').pluck().get())), 0)
})

test('reopened side chats continue the same persisted Pi session', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  const { provider, wireText } = await loopbackModel(context, dirs.root, [
    textReply('Before archive reply'), textReply('After archive reply'),
  ])
  const { json, settled } = await startLoopbackDaemon(dirs, provider)
  const command = (expectedVersion = 0) => ({ clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion })
  const thread = await json<Thread>('/threads', { ...command(), title: 'Persistent side chat' })
  const path = `/threads/${thread.id}`
  const first = await json<MessageResult>(`${path}/messages`, { ...command(thread.version), content: 'Before archive question' })
  await settled(({ threads }) => threads?.[0]?.version === first.threadVersion! + 1)
  const before = await json<ThreadPage>(path)
  const closed = await json<Thread>(`${path}/close`, command(before.thread.version))
  assert.equal(closed.status, 'closed')
  const reopened = await json<Thread>(`${path}/reopen`, command(closed.version))
  const second = await json<MessageResult>(`${path}/messages`, { ...command(reopened.version), content: 'After archive question' })
  assert.equal(second.message.threadId, thread.id)
  await settled(({ threads }) => threads?.[0]?.version === second.threadVersion! + 1)
  assert.deepEqual((await json<ThreadPage>(path)).messages.map(({ content }) => content), [
    'Before archive question', 'Before archive reply', 'After archive question', 'After archive reply',
  ])
  assert.match(wireText(1, 'user').join('\n'), /Before archive question[\s\S]*After archive question/)
  assert.deepEqual(wireText(1, 'assistant'), ['Before archive reply'])
})

test('conversation search uses the configured Pi provider only on demand and the Brain tool searches archived history', async (context) => {
  const dirs = await fixture(context)
  const { provider, requests, wireText } = await loopbackModel(context, dirs.root, [
    textReply('```json\n{"terms":["压测","load testing","压测"]}\n```'),
    textReply(JSON.stringify({ results: [
      { candidate: 99, threadId: 'invented-thread', messageId: 'invented-message', seq: 999, quote: '压测峰值稳定' },
      { candidate: 0, quote: '编造的事实' },
      { candidate: 1, quote: '压测峰值稳定' },
      { candidate: 1, quote: '压测' },
      { candidate: 0, quote: 'baseline note' },
    ] })),
    textReply('invalid rewrite'),
    textReply('{"terms":[]}'), textReply('invalid rerank'),
    errorReply('fixture provider unavailable'),
    toolCallReply('search_conversations', { query: '压测', limit: 1 }),
    textReply('找到了已归档的压测记录。'),
  ])
  const { chat, json, settled } = await startLoopbackDaemon(dirs, provider)
  const request = (expectedVersion = 0) => ({ clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion })
  const original = await json<MessageResult>('/messages', { ...request(), role: 'assistant', content: 'baseline note' })
  const thread = await json<Thread>('/threads', { ...request(), title: '性能讨论', openingMessage: '压测峰值稳定' })
  const page = await json<ThreadPage>(`/threads/${thread.id}`)
  assert.equal(page.messages.length, 1)
  const archived = await json<Thread>(`/threads/${thread.id}/close`, request(page.thread.version))
  assert.equal(archived.status, 'closed')

  const input = { query: 'baseline' }
  const search = async () => Schema.decodeUnknownSync(AIConversationSearchResult)(await   json('/conversations/search/ai', input))
  const local = Schema.decodeUnknownSync(ConversationSearchResult)(await json('/conversations/search', input))
  assert.equal(local.hits.length, 1)
  assert.equal(requests.length, 0)
  const assisted = await search()
  assert.equal(assisted.notice, null)
  assert.deepEqual(assisted.hits.map(({ hit }) => hit.kind === 'message' && [hit.threadId, hit.messageId, hit.seq]), [
    [thread.id, page.messages[0]!.id, page.messages[0]!.seq],
    [null, original.message.id, original.message.seq],
  ])
  assert.match(assisted.hits[0]?.explanation ?? '', /压测峰值稳定/)
  assert.doesNotMatch(JSON.stringify(assisted), /invented|编造的事实/)
  assert.equal(requests.length, 2)
  assert.ok(requests.every(({ tools }) => !tools?.length))
  assert.match(wireText(1, 'user').join('\n'), /压测峰值稳定/)
  assert.doesNotMatch(wireText(1, 'user').join('\n'), new RegExp(page.messages[0]!.id))
  assert.deepEqual(await readdir(join(dirs.stateDir, 'sessions')), [])

  for (let attempt = 0; attempt < 3; attempt++) {
    const degraded = await search()
    assert.match(degraded.notice ?? '', /已保留本地搜索结果/)
    assert.deepEqual(degraded.hits, local.hits.map((hit) => ({ hit, explanation: null })))
  }

  await chat('请找之前的旁聊')
  await settled(({ messages }) => messages.some(({ content }) => content === '找到了已归档的压测记录。'))
  assert.equal(requests[6]?.tools?.find(({ function: { name } }) => name === 'search_conversations')?.function.parameters?.additionalProperties, false)
  const toolResult = JSON.parse(wireText(7, 'tool').join('\n')) as ConversationSearchResult
  assert.equal(toolResult.hits[0]?.status, 'closed')
  assert.deepEqual(toolResult.hits[0], (await json<ConversationSearchResult>('/conversations/search', {
    query: '压测', threadId: thread.id, limit: 1,
  })).hits[0])
})

test('AI search never falls back to another credentialed Pi provider and pins a valid default across both phases', async (context) => {
  const dirs = await fixture(context)
  const config = new BrainModelConfigStore(dirs.stateDir)
  const configured = await loopbackModel(context, dirs.root, [
    async (send, response) => {
      await config.setConfig({ provider: 'other', modelId: 'test' })
      textReply('{"terms":[]}')(send, response)
    },
    textReply('{"results":[{"candidate":0,"quote":"private history"}]}'),
  ])
  const other = await loopbackModel(context, dirs.root, [textReply('{"terms":[]}'), textReply('{"results":[]}')])
  const { json } = await startLoopbackDaemon(dirs, configured.provider)
  const piDir = join(dirs.home, '.pi', 'agent')
  await writeFile(join(piDir, 'models.json'), JSON.stringify({ providers: { loopback: configured.provider, other: other.provider } }))
  await rm(join(dirs.stateDir, 'brain-config.json'))
  await json('/messages', {
    clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion: 0, role: 'assistant', content: 'private history',
  })
  const input = { query: 'private' }
  const search = async () => Schema.decodeUnknownSync(AIConversationSearchResult)(await json('/conversations/search/ai', input))
  const settings = (defaultProvider: string, defaultModel: string) =>
    writeFile(join(piDir, 'settings.json'), JSON.stringify({ defaultProvider, defaultModel }))
  const expectLocal = async () => {
    const result = await search()
    assert.match(result.notice ?? '', /没有可用的 AI 模型/)
    assert.equal(result.hits.length, 1)
    assert.equal(result.hits[0]?.explanation, null)
    assert.equal(configured.requests.length, 0)
    assert.equal(other.requests.length, 0)
  }
  await expectLocal()
  await settings('loopback', 'removed')
  await expectLocal()
  await settings('loopback', 'test')
  await config.setConfig({ provider: 'other', modelId: 'removed' })
  await expectLocal()
  await rm(join(dirs.stateDir, 'brain-config.json'))

  const result = await search()
  assert.equal(result.notice, null)
  assert.match(result.hits[0]?.explanation ?? '', /private history/)
  assert.equal((await config.getConfig()).provider, 'other')
  assert.equal(configured.requests.length, 2)
  assert.equal(other.requests.length, 0)
})

test('disconnecting an AI search aborts the in-flight provider request without sending a rerank', { timeout: 5000 }, async (context) => {
  const dirs = await fixture(context)
  const lifecycle = new EventEmitter()
  const started = once(lifecycle, 'started')
  const closed = once(lifecycle, 'closed')
  const model = await loopbackModel(context, dirs.root, [
    (_send, response) => {
      response.flushHeaders()
      response.once('close', () => lifecycle.emit('closed'))
      lifecycle.emit('started')
    },
    textReply('{"terms":[]}'),
    textReply('{"results":[{"candidate":0,"quote":"release checklist"}]}'),
  ])
  const { json } = await startLoopbackDaemon(dirs, model.provider)
  await json('/messages', {
    clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion: 0, role: 'assistant', content: 'release checklist',
  })
  const abort = new AbortController()
  const input = { query: 'checklist' }
  const cancelled = assert.rejects(json('/conversations/search/ai', input, abort.signal), { name: 'AbortError' })
  await started
  abort.abort()
  await Promise.all([cancelled, closed])
  const next = Schema.decodeUnknownSync(AIConversationSearchResult)(await json('/conversations/search/ai', input))
  assert.equal(next.notice, null)
  assert.equal(model.requests.length, 3)
})

test('a manual stop acknowledges a turn with no text and preserves an earlier tool step with visible text', {
  timeout: 15_000,
}, async (context) => {
  const dirs = await fixture(context)
  const { root, stateDir } = dirs
  const file = join(root, 'fixture.txt')
  await writeFile(file, 'Tool result before the user stopped generation')
  const { provider, requests, wireText } = await loopbackModel(context, root, [
    textReply('第一轮的完整回复。'), () => {},
    toolCallReply('read', { path: file }, '我先读一下。'), () => {}, textReply('接着聊。'),
  ])
  const { chat, json, settled } = await startLoopbackDaemon(dirs, provider)

  await chat('第一问')
  await settled(({ messages }) => messages.length === 2)
  const { message } = await chat('第二问')
  for (let attempt = 0; attempt < 250 && requests.length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(await json('/brain/abort', { messageId: message.id }), { aborted: true, messageId: message.id })
  const snapshot = await settled(({ readReceipts }) => readReceipts?.some(({ messageId }) => messageId === message.id) === true)
  assert.deepEqual(snapshot.messages.map(({ role, content }) => [role, content]), [
    ['user', '第一问'], ['assistant', '第一轮的完整回复。'], ['user', '第二问'],
  ])
  assert.deepEqual(
    snapshot.readReceipts?.map(({ messageId, mode, note }) => [messageId, mode, note]).at(-1),
    [message.id, 'acknowledged', '已手动停止当前回合'],
  )

  const third = await chat('第三问')
  for (let attempt = 0; attempt < 250 && requests.length < 4; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(requests.length, 4)
  assert.match(wireText(3, 'tool').join('\n'), /Tool result before the user stopped generation/)
  assert.deepEqual(await json('/brain/abort', { messageId: third.message.id }), { aborted: true, messageId: third.message.id })
  const partial = '我先读一下。\n\n*(已手动停止生成)*'
  await settled(({ messages }) => messages.at(-1)?.content === partial)
  await chat('第四问')
  await settled(({ messages }) => messages.at(-1)?.content === '接着聊。')
  assert.deepEqual(
    wireText(4, 'user').map((text) => text.replace(/^\[当前 UTC：[^\]]+\]\n/, '')),
    ['第一问', '第三问', '第四问'],
  )
  assert.deepEqual(wireText(4, 'assistant'), ['第一轮的完整回复。', '我先读一下。'])
})

test('a persisted Pi turn keeps a real Mini-App proposal and a created side chat even without assistant text', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  const { root, stateDir } = dirs
  const proposal = '请确认启用面板。'
  const { provider, requests, wireText } = await loopbackModel(context, root, [
    toolCallReply('propose_mini_app', {
      appId: 'review-panel', version: 'v1', name: 'Review panel', permissions: [],
      endpoints: [{ method: 'GET', path: '/items', description: 'List items' }],
      uiHtml: `<main>Review panel</main><script>
        window.damiao.request({ method: 'GET', path: '/items' })
        window.damiao.onUpdate(() => {})
      </script>`,
      serverMjs: 'export async function handle() { return { status: 200, body: [] } }', content: proposal,
    }),
    toolCallReply('create_side_chat', { title: '专项讨论', contextSummary: '从主对话开始。' }), textReply('\n'),
    textReply('已继续。'),
  ])
  const { chat, settled } = await startLoopbackDaemon(dirs, provider)

  await chat('做一个面板')
  const proposedSnapshot = await settled(({ messages }) => messages.at(-1)?.content === proposal || requests.length > 1)
  assert.equal(requests.length, 1, wireText(1, 'tool').join('\n'))
  assert.equal(proposedSnapshot.messages.at(-1)?.content, proposal)
  const trace = proposedSnapshot.messages.at(-1)?.refs.find(Schema.is(TurnTraceRef))
  const step = trace?.blocks.find((block) => block.kind === 'tool' && block.toolName === 'propose_mini_app')
  assert.equal(step?.status, 'done', 'Committing an approval is a successful tool outcome, even before Pi sends tool_execution_end')
  const proposed = reopenMainSession(stateDir)
  assert.equal(proposed.getEntries().some((entry) => entry.type === 'custom' && entry.customType === 'damiao-turn-rollback'), false)
  assert.ok(proposed.buildSessionContext().messages.some((entry) => entry.role === 'assistant'
    && entry.content.some((part) => part.type === 'toolCall' && part.name === 'propose_mini_app')))

  await chat('为审核开个旁聊')
  await settled(({ messages }) => messages.at(-1)?.content === '旁聊已创建。')
  await chat('继续在这里确认')
  await settled(({ messages }) => messages.at(-1)?.content === '已继续。')
  assert.deepEqual(
    wireText(3, 'user').map((text) => text.replace(/^\[当前 UTC：[^\]]+\]\n/, '')),
    ['做一个面板', '为审核开个旁聊', '继续在这里确认'],
  )
  assert.match(wireText(3, 'tool').join('\n'), /pending_decision[\s\S]*专项讨论/)
})

test('stopping after a committed todo but before any text preserves its Pi branch and does not count a successful turn', {
  timeout: 15_000,
}, async (context) => {
  const dirs = await fixture(context)
  const continuation = new EventEmitter()
  const { provider, wireText } = await loopbackModel(context, dirs.root, [
    toolCallReply('todo', { action: 'add', title: 'Fixture todo' }),
    () => { continuation.emit('started') }, textReply('继续。'),
  ])
  const { chat, json, settled } = await startLoopbackDaemon(dirs, provider)
  const started = once(continuation, 'started')
  const { message } = await chat('记一个测试待办')
  await started
  assert.deepEqual(await json('/brain/abort', { messageId: message.id }), { aborted: true, messageId: message.id })
  const snapshot = await settled(({ readReceipts }) => readReceipts?.some(({ messageId }) => messageId === message.id) === true)
  assert.deepEqual(snapshot.messages.map(({ role }) => role), ['user'])
  assert.equal(snapshot.actionReceipts?.[0]?.originMessageId, message.id)
  assert.equal(snapshot.actionReceipts?.[0]?.title, 'Fixture todo')
  assert.equal(snapshot.onboarding?.mainTurnCount, 0)
  await chat('继续对话')
  const next = await settled(({ messages }) => messages.at(-1)?.content === '继续。')
  assert.match(wireText(2, 'tool').join('\n'), /Fixture todo/)
  assert.equal(next.onboarding?.mainTurnCount, 1)
})

test('tailWithinBudget keeps the newest messages that fit, and tool steps and quoted prompts are described for people', () => {
  const messages = [message(1, 'user', 'a'.repeat(40)), message(2, 'assistant', 'b'.repeat(30)), message(3, 'user', 'c'.repeat(20))]
  const kept = (budget?: number) => tailWithinBudget(messages, budget).map(({ seq }) => seq)
  assert.equal(DEFAULT_TAIL_CHAR_BUDGET, 70_000)
  assert.deepEqual(kept(), [1, 2, 3])
  assert.deepEqual(kept(90), [1, 2, 3])
  assert.deepEqual(kept(89), [2, 3])
  assert.deepEqual(kept(50.9), [2, 3])
  assert.deepEqual(kept(49), [3])
  assert.deepEqual(kept(0), [3])
  assert.deepEqual(tailWithinBudget([], 10), [])

  assert.equal(describePiToolStep('read', { path: '/a/b/c/SettingsDialog.tsx' }), '读取 c/SettingsDialog.tsx')
  assert.equal(describePiToolStep('edit', {}), '编辑文件')
  assert.equal(describePiToolStep('write', { path: 'notes.md' }), '写入 notes.md')
  assert.equal(describePiToolStep('grep', { pattern: 'mcpServers', path: '/repo/apps/daemon' }), '搜索 "mcpServers" (apps/daemon)')
  assert.equal(describePiToolStep('find', { pattern: '*.ts', path: '/repo/apps/daemon/' }), '查找 *.ts (apps/daemon)')
  assert.equal(describePiToolStep('ls', null), '浏览目录')
  assert.equal(describePiToolStep('bash', { command: `pnpm   verify\n${'x'.repeat(80)}` }), `执行: pnpm verify ${'x'.repeat(47)}…`)
  assert.equal(describePiToolStep('herdr_status', {}), '查看 Herdr 工位进展')
  assert.equal(describePiToolStep('tool_search', { query: 'jira' }), '查找扩展工具: jira')
  assert.equal(describePiToolStep('mcp_fixture__lookup', {}), '调用连接器工具')
  assert.equal(describePiToolStep('propose_mini_app', { appId: 'todo' }), '调用 propose_mini_app')

  const plain: TurnContext = { message: message(4, 'user', '继续上面的方案'), history: [] }
  assert.equal(buildUserPrompt(plain), '继续上面的方案')
  assert.equal(
    buildUserPrompt({ ...plain, quotedMessage: { role: 'assistant', content: '方案 "A"' } }),
    'Quoted earlier message (context only, not a new request):\n{"role":"assistant","content":"方案 \\"A\\""}\n\nCurrent user message:\n继续上面的方案',
  )
})

test('session budget discounts only cache reads, counts total-only responses, and aborts at the effective threshold', () => {
  const events = new EventEmitter()
  let aborts = 0
  const watch = watchSessionUsage({
    subscribe(listener) { events.on('event', listener); return () => { events.off('event', listener) } },
    async abort() { aborts++ },
  }, 37)
  const messageEnd = (usage: object) => events.emit('event', { type: 'message_end', message: { role: 'assistant', usage } })
  const turnEnd = () => events.emit('event', { type: 'turn_end', toolResults: [{}] })

  messageEnd({ input: 5, output: 4, cacheRead: 111, cacheWrite: 3, totalTokens: 123 })
  turnEnd()
  assert.equal(watch.exhausted(), false)
  assert.deepEqual(watch.usage(), { input: 5, output: 4, cacheRead: 111, cacheWrite: 3, total: 123, effective: 24 })

  messageEnd({ totalTokens: 8 })
  messageEnd({ input: 20, cacheRead: 2, output: -5, totalTokens: 5 })
  assert.deepEqual(watch.usage(), { input: 25, output: 4, cacheRead: 113, cacheWrite: 3, total: 136, effective: 37 })
  turnEnd()
  turnEnd()
  assert.equal(watch.exhausted(), true)
  assert.equal(aborts, 1)
  watch.dispose()
})

test('unattended Pi read-only work blocks writes and accounts for cached usage', async (context) => {
  const dirs = await fixture(context)
  const { root } = dirs
  const target = join(root, 'herdr-settings.json')
  const usage = { prompt_tokens: 15_680, completion_tokens: 20, total_tokens: 15_700,
    prompt_tokens_details: { cached_tokens: 14_000, cache_write_tokens: 80 } }
  const { provider, requests, wireText } = await loopbackModel(context, root, [
    toolCallReply('bash', { command: `printf 'ready|done' > "${target}"` }, undefined, usage),
    toolCallReply('connector_fixture_inspect', {}, undefined, usage),
    (send, response) => {
      send({ role: 'assistant', content: '已通过只读核实。' })
      send({}, 'stop')
      response.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
      response.end('data: [DONE]\n\n')
    },
  ])
  const infer = await configureLoopback(dirs, provider)
  let measured: Parameters<NonNullable<InferenceRequest['onUsage']>>[0] | undefined
  const result = await infer(turnRequest({ message: message(1, 'user', '只读核实'), history: [] }, {
    cwd: root,
    instructions: '',
    sessionMode: 'ephemeral',
    scheduledQuery: { instructions: '仅执行只读核实。' },
    readOnlyGuard: { allowFullTools: false, allowedWritePaths: [], unattended: true },
    thinkingOverride: 'low',
    tools: [{
      name: 'connector_fixture_inspect', readOnly: true, description: 'Inspect fixture', parameters: Schema.Struct({}),
      async execute() { return { verified: true } },
    }],
    tokenBudget: 16_000,
    onUsage: (value) => { measured = value },
  }))

  assert.equal(requests.length, 3)
  assert.deepEqual(measured, { input: 4800, output: 60, cacheRead: 42_000, cacheWrite: 240, total: 47_100, effective: 9300 })
  const toolNames = (requests[0]?.tools ?? []).map(({ function: fn }) => fn.name)
  for (const name of ['read', 'grep', 'find', 'ls', 'bash', 'tool_search', 'connector_fixture_inspect']) {
    assert.ok(toolNames.includes(name), name)
  }
  assert.equal(toolNames.includes('edit'), false)
  assert.equal(toolNames.includes('write'), false)

  assert.match(wireText(1, 'tool').join('\n'), /Herdr 设置/u)
  assert.match(wireText(2, 'tool').join('\n'), /"verified":true/u)
  await assert.rejects(stat(target), { code: 'ENOENT' })
  assert.equal(result, '已通过只读核实。')
})

test('unattended tool loadout and interception share the read-only capability boundary', async (context) => {
  const { root, stateDir } = await fixture(context)
  const { modelRuntime, model } = await loopbackModel(context, root, [])
  const writerNames = ['schedule', 'world_fact', 'attention_rule', 'create_side_chat', 'loop_capture', 'loop_feedback',
    'asset_path', 'herdr_dispatch', 'herdr_reply', 'herdr_cleanup', 'connector_fixture_write']
  const readNames = ['herdr_status', 'search_conversations', 'asset', 'connector_fixture_inspect', 'mcp_fixture_lookup']
  const fixtureTool = (name: string): BrainTool => ({
    name, description: name, parameters: Schema.Struct({}), async execute() { throw new Error('not called') },
  })
  const request = turnRequest({ message: message(1, 'user', 'Inspect'), history: [] }, {
    cwd: root, sessionMode: 'ephemeral',
    tools: [...readNames.map((name): BrainTool => ({ ...fixtureTool(name), readOnly: true })),
      fixtureTool('loop_continuation_settle'), ...writerNames.map(fixtureTool)],
    readOnlyGuard: { allowFullTools: false, allowedWritePaths: [], unattended: true },
  })
  const pi = await openPiSession(request, { modelRuntime, model, stateDir })
  context.after(() => pi.dispose())
  const emit = (session: typeof pi, toolName: string, input = {}) => session.extensionRunner.emitToolCall({
    type: 'tool_call', toolName, toolCallId: randomUUID(), input,
  })
  for (const name of [...readNames, 'read', 'grep', 'find', 'ls', 'tool_search', 'loop_continuation_settle']) {
    assert.ok(pi.getActiveToolNames().includes(name), name)
    assert.equal(await emit(pi, name), undefined, name)
  }
  assert.equal(await emit(pi, 'bash', { command: "fixture-inspector list | grep 'ready|done'" }), undefined)
  assert.match((await emit(pi, 'bash', { command: 'PATH=/example fixture-inspector list' }))?.reason ?? '', /PATH/u)
  for (const name of [...writerNames, 'edit', 'write']) {
    assert.ok(!pi.getActiveToolNames().includes(name), name)
    assert.equal((await emit(pi, name, { path: 'report.txt' }))?.block, true, name)
  }

  const authorized = await openPiSession({
    ...request, readOnlyGuard: { allowFullTools: true, allowedWritePaths: ['report.txt'], unattended: true },
  }, { modelRuntime, model, stateDir })
  context.after(() => authorized.dispose())
  assert.ok(authorized.getActiveToolNames().includes('write'))
  assert.equal(await emit(authorized, 'write', { path: './report.txt' }), undefined)
  assert.equal((await emit(authorized, 'write', { path: 'other.txt' }))?.block, true)
  assert.equal((await emit(authorized, 'schedule'))?.block, true)
  assert.equal((await emit(authorized, 'bash', { command: 'PATH=/example fixture-inspector list' }))?.block, true)
})

test('non-continuation background guard never suggests an unmounted settlement tool', async (context) => {
  const { root, stateDir } = await fixture(context)
  const { modelRuntime, model } = await loopbackModel(context, root, [])
  const pi = await openPiSession(turnRequest({ message: message(1, 'user', 'Inspect'), history: [] }, {
    cwd: root, sessionMode: 'ephemeral',
    readOnlyGuard: { allowFullTools: false, allowedWritePaths: [] },
  }), { modelRuntime, model, stateDir })
  context.after(() => pi.dispose())
  for (const [toolName, input] of [
    ['edit', { path: 'report.txt' }],
    ['write', { path: 'report.txt' }],
    ['bash', { command: 'PATH=/example fixture-inspector list' }],
  ] as const) {
    const result = await pi.extensionRunner.emitToolCall({ type: 'tool_call', toolName, toolCallId: randomUUID(), input })
    assert.equal(result?.block, true, toolName)
    assert.match(result?.reason ?? '', /后台回合仅允许只读检查/u)
    assert.doesNotMatch(result?.reason ?? '', /loop_continuation_settle/u)
  }
})

test('foreground Pi caps automatic retries to 1, surfaces retry steps, and keeps system prompts stable across turns', { timeout: 15_000 }, async (context) => {
  const dirs = await fixture(context)
  const retryable503: ModelReply = (_send, response) => {
    response.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': '0' })
    response.end(JSON.stringify({ error: { message: 'temporary upstream overload' } }))
  }
  const { provider, requests, wireText } = await loopbackModel(context, dirs.root, [
    retryable503,
    retryable503,
    textReply('First ok'),
    textReply('Second ok'),
  ])
  const infer = await configureLoopback(dirs, provider)
  const steps: NonNullable<Parameters<NonNullable<InferenceRequest['onActivity']>>[0]['step']>[] = []
  await assert.rejects(infer(turnRequest({ message: message(1, 'user', 'First attempt'), history: [] }, {
    cwd: dirs.stateDir,
    instructions: 'Stable standing instructions',
    currentTimeUtc: '2026-06-01T00:00:00.000Z',
    onActivity({ step }) { if (step) steps.push(step) },
  })), { _tag: 'InferenceError' })
  // 1 initial attempt + at most 1 automatic retry = 2 requests (never 4).
  assert.equal(requests.length, 2)
  assert.deepEqual(steps.map(({ kind, status }) => [kind, status]), [['retry', 'running'], ['retry', 'error']])
  assert.match(steps[0]!.label, /正在重试 \(1\/1\)/)

  // Two consecutive turns with different currentTimeUtc keep identical system prompts for prompt caching.
  const firstReply = await infer(turnRequest({ message: message(2, 'user', 'Turn one'), history: [] }, {
    cwd: dirs.stateDir, instructions: 'Stable standing instructions', currentTimeUtc: '2026-06-01T00:01:00.000Z',
  }))
  const secondReply = await infer(turnRequest({ message: message(3, 'user', 'Turn two'), history: [] }, {
    cwd: dirs.stateDir, instructions: 'Stable standing instructions', currentTimeUtc: '2026-06-01T00:02:00.000Z',
  }))
  assert.deepEqual([firstReply, secondReply], ['First ok', 'Second ok'])
  assert.equal(wireText(2, 'system').join('\n'), wireText(3, 'system').join('\n'))
  assert.match(wireText(2, 'user').at(-1) ?? '', /^\[当前 UTC：2026-06-01T00:01:00\.000Z\]\nTurn one$/)
  assert.match(wireText(3, 'user').at(-1) ?? '', /^\[当前 UTC：2026-06-01T00:02:00\.000Z\]\nTurn two$/)
})
