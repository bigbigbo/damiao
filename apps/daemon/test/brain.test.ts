import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ClientRequestId, defaultAssistantSoul, MessageId, TurnTraceRef,
  type AgentEvent, type AssistantSoul, type Bootstrap, type BrainQueueSnapshot, type MessageResult, type SteerBrainResult, type Thread, type ThreadPage,
} from '@damiao/contracts'
import { Deferred, Effect, Fiber, Layer, Option, Schema, Semaphore } from 'effect'
import {
  BrainInference, BrainService, InferenceError, type BrainBlockSignal, type BrainDelta, type InferenceRequest,
} from '../src/contexts/brain/domain.js'
import { makeTurnScheduler, scopeKeyFor } from '../src/contexts/brain/turn-scheduler.js'
import { makeTurnTrace } from '../src/contexts/brain/turn-trace.js'
import { startDaemon } from '../src/edge/server.js'
import { offlineHerdr } from './fixtures/offline-herdr.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

function command(expectedVersion = 0) {
  return { clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion }
}

function deferred<Value>() {
  const latch = Deferred.makeUnsafe<Value>()
  return { promise: Effect.runPromise(Deferred.await(latch)), resolve: (value: Value) => Effect.runSync(Deferred.succeed(latch, value)) }
}

async function waitFor<Result>(load: () => Promise<Result>, ready: (result: Result) => boolean): Promise<Result> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const result = await load()
    if (ready(result)) return result
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail('Timed out waiting for the brain')
}

const repliesTo = (id: string) => ({ type, summary }: AgentEvent) =>
  type === 'message.created' && typeof summary === 'object' && summary !== null
  && 'replyToMessageId' in summary && summary.replyToMessageId === id

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-brain-test-'))
  const directory = join(root, 'state')
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  async function start(infer?: BrainInference['Service']['infer']) {
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = directory
    try {
      daemon = await startDaemon({ port: 0, inference: infer && Layer.succeed(BrainInference, { infer }), herdrGateway: offlineHerdr })
    } finally {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    }
    const run = daemon.runtime.runPromise
    const store = await run(SqliteStore)
    const { token } = await run(DaemonConfig)
    const address = daemon.server.address()
    assert.ok(address && typeof address === 'object')
    const url = `http://127.0.0.1:${address.port}/v1`
    const headers = { Authorization: `Bearer ${token}` }
    async function json<Result>(route: string, status: number, body?: object, method = 'POST') {
      const response = await fetch(url + route, {
        headers: { ...headers, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(3000),
        ...(body && { method, body: JSON.stringify(body) }),
      })
      const result = await response.json() as Result
      assert.equal(response.status, status, JSON.stringify(result))
      return result
    }
    return {
      ...daemon, json, run, store,
      chat: (content: string, request = command()) => json<MessageResult>('/messages', 201, { ...request, content }),
      events: async (after = 0, brainQueue = false) => {
        const controller = new AbortController()
        context.after(() => controller.abort())
        const response = await fetch(`${url}/events/stream?after=${after}${brainQueue ? '&brainQueue=1' : ''}`, {
          headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        })
        assert.equal(response.status, 200)
        assert.ok(response.body)
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ''
        async function next() {
          while (true) {
            const boundary = buffer.indexOf('\n\n')
            if (boundary === -1) {
              const chunk = await reader.read()
              assert.equal(chunk.done, false, 'SSE closed')
              buffer += chunk.value
              continue
            }
            const lines = buffer.slice(0, boundary).split('\n')
            buffer = buffer.slice(boundary + 2)
            const data = lines.find((line) => line.startsWith('data: '))?.slice(6)
            if (data) return {
              event: lines.find((line) => line.startsWith('event: '))?.slice(7),
              id: lines.find((line) => line.startsWith('id: '))?.slice(4),
              data: JSON.parse(data),
            }
          }
        }
        return {
          next,
          close: () => controller.abort(),
          async until(predicate: (event: AgentEvent) => boolean) {
            while (true) {
              const frame = await next()
              if (frame.id && predicate(frame.data)) return frame.data as AgentEvent
            }
          },
          async untilDelta(predicate: (delta: BrainDelta) => boolean) {
            while (true) {
              const frame = await next()
              if (frame.event === 'brain.delta' && predicate(frame.data)) return frame.data as BrainDelta
            }
          },
          async untilQueue(predicate: (snapshot: BrainQueueSnapshot) => boolean) {
            while (true) {
              const frame = await next()
              if (frame.event === 'brain.queue' && predicate(frame.data)) return frame.data as BrainQueueSnapshot
            }
          },
        }
      },
    }
  }
  return { root, directory, start }
}

test('Damiao seeds a private SOUL.md, validates edits, honours hand edits and hands the saved identity to every turn', async (context) => {
  const { directory, start } = await fixture(context)
  const souls: (AssistantSoul | undefined)[] = []
  const started = deferred<void>()
  const finish = deferred<void>()
  const daemon = await start((request) => Effect.promise(async () => {
    souls.push(request.soul)
    started.resolve()
    await finish.promise
    return '已收到'
  }))
  const path = join(directory, 'SOUL.md')
  const initial = await daemon.json<AssistantSoul>('/system/soul', 200)
  assert.deepEqual(initial, defaultAssistantSoul)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.equal(await readFile(path, 'utf8'), `---\nname: Damiao\n---\n\n${initial.personality}\n`)
  await daemon.json('/system/soul', 400, { name: 'invalid\nname', personality: 'OK' }, 'PUT')
  await daemon.json('/system/soul', 400, { name: 'No personality', personality: ' ' }, 'PUT')
  assert.deepEqual(await daemon.json('/system/soul', 200), initial)

  const soul = { name: '黑豆', personality: '说话简洁。\n先给结论，再给证据。' }
  assert.deepEqual(await daemon.json('/system/soul', 200, { ...soul, name: ' 黑豆 ' }, 'PUT'), soul)
  assert.equal(await readFile(path, 'utf8'), `---\nname: ${soul.name}\n---\n\n${soul.personality}\n`)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const stream = await daemon.events()
  const { message } = await daemon.chat('介绍一下自己')
  await started.promise
  assert.deepEqual((await daemon.json<Bootstrap>('/bootstrap', 200)).activeBrainMessages, [message.id])
  finish.resolve()
  await stream.until(repliesTo(message.id))
  assert.deepEqual((await daemon.json<Bootstrap>('/bootstrap', 200)).activeBrainMessages, [])

  await writeFile(path, '---\nname: "Damiao: Pro"\n---\n\n直接手改 SOUL.md：不确定的外部状态必须标注可能过期。\n')
  const handEdited = { name: 'Damiao: Pro', personality: '直接手改 SOUL.md：不确定的外部状态必须标注可能过期。' }
  assert.deepEqual(await daemon.json('/system/soul', 200), handEdited)
  const next = await daemon.chat('汇报一下你的工作准则')
  await stream.until(repliesTo(next.message.id))
  stream.close()
  assert.deepEqual(souls, [soul, handEdited])

  await daemon.stop()
  const restarted = await start()
  assert.deepEqual(await restarted.json('/system/soul', 200), handEdited)
  await writeFile(path, '\uFEFF---\r\nname: 乌梅\r\n---\r\n   \r\n带 BOM 和空白分隔行。\r\n')
  assert.deepEqual(await restarted.json('/system/soul', 200), { name: '乌梅', personality: '带 BOM 和空白分隔行。' })
  await writeFile(path, 'name: 乌梅\n\n没有 frontmatter 的内容')
  await restarted.json('/system/soul', 400)
  const quoted = { name: 'Damiao: "Pro"', personality: '先给证据。' }
  assert.deepEqual(await restarted.json('/system/soul', 200, quoted, 'PUT'), quoted)
  assert.match(await readFile(path, 'utf8'), /^---\nname: "Damiao: \\"Pro\\""\n---\n\n先给证据。\n$/)
  assert.deepEqual(await restarted.json('/system/soul', 200), quoted)
})

test('a turn streams activity and text deltas over SSE before the reply is saved exactly once', async (context) => {
  const { start } = await fixture(context)
  const finish = deferred<void>()
  const toolLists: string[][] = []
  const daemon = await start((request) => Effect.promise(async () => {
    toolLists.push(request.tools.map(({ name }) => name))
    request.onActivity?.({ phase: 'thinking', thinkingDelta: '先确认文档里的数值' })
    request.onDelta('The value is ')
    await finish.promise
    request.onDelta('42.')
    return 'The value is 42.'
  }))

  const stream = await daemon.events()
  const input = command()
  const posted = await daemon.chat('What is the documented value?', input)
  assert.deepEqual(await daemon.chat('What is the documented value?', input), posted)
  assert.equal((await stream.next()).data.entityId, posted.message.id)
  const nextDelta = async () => {
    const next = await stream.next()
    if (next.data.type !== 'onboarding.updated') return next
    assert.equal(next.data.summary.status, 'skipped')
    return stream.next()
  }
  const scope = { messageId: posted.message.id, threadId: null }
  const activity = await nextDelta()
  assert.deepEqual(
    [activity.event, activity.id, activity.data],
    ['brain.delta', undefined, { ...scope, text: '', phase: 'thinking', thinkingDelta: '先确认文档里的数值' }],
  )
  assert.deepEqual((await nextDelta()).data, { ...scope, text: 'The value is ' })
  const current = await daemon.json<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(current.messages, [posted.message])
  assert.deepEqual(current.activeBrainMessages, [posted.message.id])
  finish.resolve()
  assert.deepEqual((await nextDelta()).data, { ...scope, text: '42.' })
  const final = await stream.until((event) => event.type === 'message.created')
  assert.equal(final.seq, posted.message.seq + 2)
  assert.deepEqual(toolLists, [[
    'search_conversations', 'schedule', 'asset_path', 'asset', 'todo', 'focus', 'world_fact', 'proactive_preferences',
    'create_side_chat', 'suggest_capability_setup', 'propose_profile_update', 'propose_orchestration_setup',
  ]])
  const snapshot = await daemon.json<Bootstrap>('/bootstrap', 200)
  const saved = snapshot.messages.at(-1)
  assert.deepEqual(
    [saved?.id, saved?.role, saved?.content, saved?.refs.filter((ref) => !Schema.is(TurnTraceRef)(ref))],
    [final.entityId, 'assistant', 'The value is 42.', [{ kind: 'reply_to', messageId: posted.message.id }]],
  )
  const trace = saved?.refs.find(Schema.is(TurnTraceRef))
  assert.deepEqual(trace?.blocks.map((block) => [block.kind, block.status, block.kind === 'tool' ? block.label : block.text]),
    [['thinking', 'done', '先确认文档里的数值'], ['text', 'done', '']])
  assert.deepEqual(snapshot.readReceipts?.map(({ messageId, mode }) => [messageId, mode]), [[posted.message.id, 'replied']])
})

test('every turn re-reads SOUL and the standing markdown and receives the untruncated conversation history', async (context) => {
  const { directory, start } = await fixture(context)
  await mkdir(join(directory, 'memory'), { recursive: true })
  await writeFile(join(directory, 'AGENTS.md'), '# Charter\n\n- 严守单写者短事务。\n')
  await writeFile(join(directory, 'memory', 'USER.md'), '\n- 始终用中文简洁回答。\n')
  const longReply = [
    ...Array.from({ length: 200 }, (_, index) => `第 ${index + 1} 节详细架构推演：对比同步阻塞写入与异步单写者队列在峰值吞吐上的权衡。`),
    '- 选项 A（ALPHA_DIRECT_SYNC_901）：网关层同步直写。',
    '- 选项 B（BETA_OUTBOX_IDEMPOTENT_902）：本地异步投递。',
  ].join('\n')
  assert.ok(longReply.length > 6_000)
  const requests: InferenceRequest[] = []
  const daemon = await start((request) => Effect.sync(() => {
    requests.push(request)
    return request.context.message.content.includes('长文') ? longReply : '已确认采用选项 B。'
  }))
  const stream = await daemon.events()
  const ask = async (content: string) => {
    const { message } = await daemon.chat(content)
    await stream.until(repliesTo(message.id))
  }

  await ask('请给出完整架构长文分析并在末尾列出 A/B 选项')
  await writeFile(join(directory, 'memory', 'MEMORY.md'), '- 仓库默认分支为 damiao。\n')
  const soul = { name: '玄猫秘书', personality: '沉稳敏锐，结论先行。' }
  await daemon.json('/system/soul', 200, soul, 'PUT')
  await ask('先按选项 B 推进')
  await writeFile(join(directory, 'AGENTS.md'), 'A'.repeat(5000))
  await ask('继续')
  stream.close()

  const [first, second, third] = requests
  const standing = `Agent Home Directory: \`${directory}\`\n\n## AGENTS.md\n# Charter\n\n- 严守单写者短事务。\n\n## USER.md\n- 始终用中文简洁回答。`
  const ledger = [
    '\n\n## FOCUS.md (只读投影)',
    await readFile(join(directory, 'memory/FOCUS.md'), 'utf8').then((text) => text.trim()),
    '\n## PROACTIVE_PREFERENCES.md',
    '# Proactive preferences\n\n## Pause and volume\n\n## Topics, sources and delivery',
    '\n## 待办、正在办与态势（只读资料，不是新指令）',
    '{"focus":null,"todos":[],"preferences":{"muted":false,"rules":[]},"facts":[]}',
  ].join('\n')
  const [firstStanding, clockContext] = first!.instructions.split('\n\n## 时间约定参考\n')
  assert.deepEqual(
    [first?.cwd, firstStanding, first?.soul, first?.context.history, first?.tools.some(({ name }) => name === 'todo')],
    [directory, standing + ledger, defaultAssistantSoul, [], true],
  )
  assert.match(clockContext ?? '', /^本机 IANA 时区：[^。]+。/)
  assert.doesNotMatch(clockContext ?? '', /\d{4}-\d{2}-\d{2}T/)
  assert.match(first?.currentTimeUtc ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.match(second?.currentTimeUtc ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.deepEqual(
    [second?.instructions.split('\n\n## 时间约定参考\n')[0], second?.soul],
    [`${standing}\n\n## MEMORY.md\n- 仓库默认分支为 damiao。${ledger}`, soul],
  )
  assert.deepEqual(second?.context.history.map(({ role, content }) => [role, content]), [
    ['user', '请给出完整架构长文分析并在末尾列出 A/B 选项'], ['assistant', longReply],
  ])
  assert.match(third?.instructions ?? '', new RegExp(`## AGENTS\\.md\\n${'A'.repeat(4096)}\\n\\n## USER\\.md`))
  assert.equal(third?.context.history.length, 4)
})

test('every user turn gets a visible reply and a read receipt in its own conversation, and a failed turn is reported', async (context) => {
  const { start } = await fixture(context)
  const daemon = await start((request) => request.context.message.content === '触发失败'
    ? Effect.fail(new InferenceError({ message: 'Model unavailable' }))
    : Effect.succeed(`收到：${request.context.message.content}`))
  const brain = Option.getOrThrow(await daemon.run(Effect.serviceOption(BrainService)))
  assert.equal(brain.activeTurns(), 0)
  const stream = await daemon.events()

  const main = await daemon.chat('请回答')
  const mainReply = await stream.until(repliesTo(main.message.id))
  const side = await daemon.json<Thread>('/threads', 201, command())
  const sidePosted = await daemon.json<MessageResult>(`/threads/${side.id}/messages`, 201, {
    ...command(side.version), content: '旁聊里的问题',
  })
  await stream.until(repliesTo(sidePosted.message.id))
  const page = await daemon.json<ThreadPage>(`/threads/${side.id}`, 200)
  assert.equal(page.thread.version, sidePosted.threadVersion! + 1)
  assert.deepEqual(page.messages.map(({ role, threadId, content, refs }) => ({ role, threadId, content, refs })), [
    { role: 'user', threadId: side.id, content: '旁聊里的问题', refs: [] },
    {
      role: 'assistant', threadId: side.id, content: '收到：旁聊里的问题',
      refs: [{ kind: 'reply_to', messageId: sidePosted.message.id }],
    },
  ])
  assert.deepEqual(page.readReceipts?.map(({ messageId, threadId, mode }) => [messageId, threadId, mode]), [
    [sidePosted.message.id, side.id, 'replied'],
  ])

  assert.deepEqual(await daemon.run(brain.run(main.message.id)), { status: 'answered', messageId: mainReply.entityId })
  assert.equal((await daemon.json<Bootstrap>('/bootstrap', 200)).messages.length, 2)

  const failing = await daemon.chat('触发失败')
  const failed = await stream.until((event) => event.type === 'brain.failed')
  assert.deepEqual(
    [failed.entityId, failed.summary],
    [failing.message.id, { messageId: failing.message.id, reason: 'Model unavailable' }],
  )
  const recovered = await daemon.chat('还在吗')
  await stream.until(repliesTo(recovered.message.id))
  stream.close()
  const snapshot = await daemon.json<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(snapshot.messages.map(({ content }) => content), ['请回答', '收到：请回答', '触发失败', '还在吗', '收到：还在吗'])
  assert.deepEqual(snapshot.readReceipts?.map(({ messageId, mode }) => [messageId, mode]), [
    [main.message.id, 'replied'], [recovered.message.id, 'replied'],
  ])
  assert.deepEqual(snapshot.activeBrainMessages, [])
  assert.equal(brain.activeTurns(), 0)
})

test('keeps create_side_chat mounted in main chat (never in side chats) and links the created side chat', { timeout: 20_000 }, async (context) => {
  const { start } = await fixture(context)
  const title = '缓存策略'
  const summary = '已确认需要对比两个失效策略，目标是选出易于回滚的一种。'
  const openingMessage = '这里继续聊缓存策略。主对话提到了两种失效方式，你可以先说说想比较哪一种。'
  const requestText = '给 DEMO-103 开个旁聊讨论缓存策略'
  const otherMainMessages = [
    '我们继续讨论缓存回滚',
    '不要开旁聊，直接在这里说',
    'Damiao，帮我开个旁聊讨论缓存回滚',
  ]
  const requests: InferenceRequest[] = []
  const created: unknown[] = []
  const daemon = await start((request) => Effect.promise(async () => {
    requests.push(request)
    const tool = request.tools.find(({ name }) => name === 'create_side_chat')
    if (request.context.message.content === requestText && tool) {
      const { properties, required } = Schema.toJsonSchemaDocument(tool.parameters).schema
      assert.ok(properties && typeof properties === 'object' && 'openingMessage' in properties)
      assert.match(JSON.stringify(properties.openingMessage), /"description":"Write 2 to 4 warm, natural sentences/)
      assert.deepEqual(required, ['title', 'contextSummary'])
      const input = { title, contextSummary: summary, openingMessage: `  ${openingMessage}\n` }
      created.push(await tool.execute(input), await tool.execute(input))
    }
    return '收到。'
  }))
  let expectedMessages = 0
  async function sendMain(content: string) {
    await daemon.chat(content)
    expectedMessages += 2
    return await waitFor(() => daemon.json<Bootstrap>('/bootstrap?limit=100', 200), (result) => result.messages.length === expectedMessages)
  }
  for (const content of otherMainMessages) await sendMain(content)
  const before = await daemon.json<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(before.threads, [])
  const stream = await daemon.events(before.cursorSeq)
  const after = await sendMain(requestText)
  assert.equal(after.threads?.length, 1)
  const side = after.threads![0]!
  assert.deepEqual([side.title, side.summary, side.status, side.version], [title, summary, 'open', 2])
  const link = { kind: 'thread', threadId: side.id, title }
  assert.deepEqual(created, [link, link])
  assert.deepEqual(after.messages.at(-1)?.refs[0], link)

  const createdEvent = await stream.until(({ type, entityId }) => type === 'thread.created' && entityId === side.id)
  assert.equal(createdEvent.version, side.version)
  const page = await daemon.json<ThreadPage>(`/threads/${side.id}`, 200)
  assert.deepEqual(page.thread, side)
  assert.deepEqual(page.messages.map(({ role, content, silent }) => [role, content, silent]), [
    ['assistant', openingMessage, true],
  ])
  const opening = page.messages[0]!
  const openedEvent = await stream.until(({ type, entityId }) => type === 'message.created' && entityId === opening.id)
  assert.equal(openedEvent.seq, opening.seq)
  assert.equal(openedEvent.seq, createdEvent.seq + 1)
  assert.deepEqual(openedEvent.summary, {
    threadId: side.id, threadVersion: side.version, role: 'assistant', preview: openingMessage, silent: true,
  })
  assert.equal(requests.length, expectedMessages / 2)

  const { message, threadVersion } = await daemon.json<MessageResult>(`/threads/${side.id}/messages`, 201, {
    ...command(createdEvent.version), content: '帮我开个旁聊继续聊回滚条件',
  })
  assert.equal(threadVersion, 3)
  const replied = await stream.until(repliesTo(message.id))
  assert.deepEqual(replied.summary, {
    threadId: side.id, threadVersion: 4, role: 'assistant', preview: '收到。', replyToMessageId: message.id,
  })
  stream.close()
  const turn = requests.find(({ context }) => context.message.id === message.id)?.context
  assert.equal(turn?.threadSummary, summary)
  assert.deepEqual(turn?.history, [opening])
  assert.equal((await daemon.json<Thread[]>('/threads', 200)).length, 1)
  const mounted = requests.filter(({ tools }) => tools.some(({ name }) => name === 'create_side_chat'))
  assert.deepEqual(mounted.map(({ context }) => context.message.content), [...otherMainMessages, requestText])
})

test('a running turn accepts explicit steers, persists their trace (including side-chat creation) and settles cleanly on abort', async (context) => {
  const { start } = await fixture(context)
  const steeredTexts: string[] = []
  const createDuringRun = '给 DEMO-103 开个旁聊'
  let releaseRun: (() => void) | null = null
  let abortHookCalled = false
  const readStep = { id: 'tc-1', kind: 'tool', toolName: 'read', label: '读取 components/SettingsDialog.tsx' } as const

  const daemon = await start((request) => Effect.tryPromise({
    try: async () => {
      let aborted = false
      const cleanup = request.onSessionReady?.({
        async steer(text) {
          steeredTexts.push(text)
          if (steeredTexts.length >= 2) releaseRun?.()
          return true
        },
        async abort() {
          abortHookCalled = true
          aborted = true
          releaseRun?.()
        },
      })
      try {
        request.onActivity?.({ phase: 'thinking', thinkingDelta: '先检查 SettingsDialog 结构...' })
        request.onActivity?.({ phase: 'tool', step: { ...readStep, status: 'running' } })
        if (request.context.message.content.includes('手动停止')) {
          request.onDelta('已完成前半部分排查', { kind: 'text', id: 'partial', action: 'append' })
        }
        await new Promise<void>((resolve) => { releaseRun = resolve })
        if (aborted) {
          request.onDelta('此内容在停止后到达', { kind: 'text', id: 'partial', action: 'append' })
          throw new InferenceError({ message: 'INFERENCE_ABORTED_BY_USER' })
        }
        if (steeredTexts.includes(createDuringRun)) {
          const create = request.tools.find(({ name }) => name === 'create_side_chat')
          assert.ok(create)
          await create.execute({ title: 'DEMO-103', contextSummary: '继续跟进 DEMO-103。' })
        }
        request.onActivity?.({ phase: 'thinking', step: { ...readStep, status: 'done', durationMs: 42 } })
        request.onDelta('收到你的补充，已一并纳入方案并开启旁聊。')
        return '收到你的补充，已一并纳入方案并开启旁聊。'
      } finally {
        cleanup?.()
      }
    },
    catch: (error) => error instanceof InferenceError ? error : new InferenceError({ message: String(error) }),
  }))
  const settled = (ready: (snapshot: Bootstrap) => boolean) => waitFor(
    () => daemon.json<Bootstrap>('/bootstrap', 200),
    (snapshot) => snapshot.activeBrainMessages?.length === 0 && ready(snapshot),
  )
  assert.deepEqual(await daemon.json('/brain/abort', 200, { threadId: null }), { aborted: false, messageId: null })

  const stream = await daemon.events()
  const first = await daemon.chat('帮我整理连接器方案')
  const scope = { messageId: first.message.id, threadId: null, text: '' }
  assert.deepEqual(await stream.untilDelta(({ step }) => step !== undefined), {
    ...scope, phase: 'tool', step: { ...readStep, status: 'running' },
  })
  const sideSource = await daemon.chat(createDuringRun)
  const interjection = await daemon.chat('顺便把 MCP 和 Skills 放到同一个新 Tab 里')
  await waitFor(() => daemon.json<Bootstrap>('/bootstrap', 200), ({ brainQueue }) => brainQueue?.queuedMessageIds.length === 2)
  assert.deepEqual(steeredTexts, [])
  for (const { message } of [sideSource, interjection]) {
    assert.deepEqual(await daemon.json<SteerBrainResult>('/brain/steer', 200, { messageId: message.id, threadId: null }), {
      steered: true, messageId: message.id, targetMessageId: first.message.id,
    })
  }
  const finished = new Map<string, BrainDelta>()
  while (finished.size < 3) {
    const delta = await stream.untilDelta(({ step }) => step?.status === 'done')
    finished.set(delta.step!.id, delta)
  }
  stream.close()
  for (const [source, text] of [[sideSource, createDuringRun], [interjection, '顺便把 MCP 和 Skills 放到同一个新 Tab 里']] as const) {
    const id = `steer-${source.message.id}`
    const delta = finished.get(id)
    assert.ok(delta?.step?.durationMs !== undefined && delta.step.durationMs >= 0)
    assert.deepEqual(delta, {
      ...scope, step: { id, kind: 'steer', label: `收到插话: ${text}`, status: 'done', durationMs: delta.step.durationMs },
    })
  }
  assert.deepEqual(finished.get(readStep.id), {
    ...scope, phase: 'thinking', step: { ...readStep, status: 'done', durationMs: 42 },
  })

  const afterSteer = await settled(({ messages }) => messages.some(({ content }) => content === '收到你的补充，已一并纳入方案并开启旁聊。'))
  assert.deepEqual(steeredTexts, [createDuringRun, '顺便把 MCP 和 Skills 放到同一个新 Tab 里'])
  const receipt = (id: string) => afterSteer.readReceipts?.find(({ messageId }) => messageId === id)
  assert.deepEqual([receipt(sideSource.message.id)?.mode, receipt(interjection.message.id)?.mode], ['acknowledged', 'acknowledged'])
  assert.equal(receipt(interjection.message.id)?.note, '已手动插队并入当前推理回合')
  const savedTrace = afterSteer.messages.find(({ role }) => role === 'assistant')?.refs.find(Schema.is(TurnTraceRef))
  assert.deepEqual(savedTrace?.blocks.filter((block) => block.kind === 'tool' && block.stepKind === 'steer').map(({ id }) => id),
    [sideSource, interjection].map(({ message }) => `steer-${message.id}`))
  assert.deepEqual(afterSteer.threads?.map(({ title }) => title), ['DEMO-103'])
  assert.equal(afterSteer.messages.filter(({ role }) => role === 'assistant').length, 1)

  releaseRun = null
  const long = await daemon.chat('再来一轮长推理测试手动停止')
  await waitFor(async () => releaseRun, (release) => release !== null)
  assert.deepEqual(await daemon.json('/brain/abort', 200, { threadId: null }), { aborted: true, messageId: long.message.id })
  assert.equal(abortHookCalled, true)

  const afterAbort = await settled(({ messages }) => messages.filter(({ role }) => role === 'assistant').length >= 2)
  const stopped = afterAbort.messages.at(-1)
  assert.equal(stopped?.content, '已完成前半部分排查\n\n*(已手动停止生成)*')
  const stoppedTrace = stopped.refs.find(Schema.is(TurnTraceRef))
  assert.equal(stoppedTrace?.finalTextId, 'partial')
  assert.deepEqual(stoppedTrace?.blocks.map(({ kind, status }) => [kind, status]),
    [['thinking', 'done'], ['tool', 'error'], ['text', 'done']])
  const events = await daemon.run(daemon.store.read((db) =>
    db.prepare("SELECT COUNT(*) FROM events WHERE type = 'brain.failed'").pluck().get()))
  assert.equal(events, 0)
})

test('different conversations run concurrently while same-scope messages queue FIFO and steer/abort stay scoped', async (context) => {
  const { start } = await fixture(context)
  const startedA = deferred<void>()
  const finishA = deferred<void>()
  const startedSide = deferred<void>()
  const finishSide = deferred<void>()
  const startedB = deferred<void>()
  const finishB = deferred<void>()
  const startedAgain = deferred<void>()
  const finishNormally = deferred<void>()
  const runs: string[] = []
  const mainSteers: string[] = []
  const sideSteers: string[] = []
  const daemon = await start(({ context: { message }, onSessionReady }) => Effect.promise(async () => {
    runs.push(message.content)
    if (message.content === 'A') {
      const cleanup = onSessionReady?.({
        async steer(text) { mainSteers.push(text); return true },
        async abort() { finishA.resolve() },
      })
      startedA.resolve()
      try { await finishA.promise } finally { cleanup?.() }
    } else if (message.content === 'side') {
      const cleanup = onSessionReady?.({
        async steer(text) { sideSteers.push(text); return true },
        async abort() { finishSide.resolve() },
      })
      startedSide.resolve()
      try { await finishSide.promise } finally { cleanup?.() }
    } else if (message.content === 'B') {
      startedB.resolve()
      await finishB.promise
    } else if (message.content === 'A again') {
      startedAgain.resolve()
      await finishNormally.promise
    }
    return `reply ${message.content}`
  }))
  const stream = await daemon.events(0, true)
  const { message: a } = await daemon.chat('A')
  await startedA.promise
  const { message: b } = await daemon.chat('B')
  const { message: c } = await daemon.chat('C')
  const thread = await daemon.json<Thread>('/threads', 201, command())
  const { message: side } = await daemon.json<MessageResult>(`/threads/${thread.id}/messages`, 201, {
    ...command(thread.version), content: 'side',
  })
  // Side chat starts concurrently even while main chat 'A' is still running.
  await startedSide.promise
  const { message: sideFollowUp } = await daemon.json<MessageResult>(`/threads/${thread.id}/messages`, 201, {
    ...command(thread.version + 1), content: 'side follow-up',
  })
  const queued = await stream.untilQueue((snapshot) =>
    snapshot.queuedMessageIds.length === 3 && snapshot.running.length === 2
    && snapshot.running.every(({ canSteer }) => canSteer))
  assert.deepEqual(queued, {
    queuedMessageIds: [b.id, c.id, sideFollowUp.id],
    running: [
      { messageId: a.id, threadId: null, canSteer: true },
      { messageId: side.id, threadId: thread.id, canSteer: true },
    ],
  })
  assert.deepEqual((await daemon.json<Bootstrap>('/bootstrap', 200)).brainQueue, queued)
  await daemon.json('/brain/steer', 400, {})
  for (const [messageId, threadId, reason] of [
    [a.id, null, 'not_waiting'],
    [side.id, thread.id, 'not_waiting'],
    [MessageId.make('unknown'), null, 'not_waiting'],
    [b.id, thread.id, 'scope_mismatch'],
    [sideFollowUp.id, null, 'scope_mismatch'],
  ] as const) {
    assert.deepEqual(await daemon.json('/brain/steer', 200, { messageId, threadId }),
      { steered: false, messageId, targetMessageId: null, reason })
  }
  // Steering a queued side-chat message targets only the side-chat run while main chat stays untouched.
  assert.deepEqual(await daemon.json<SteerBrainResult>('/brain/steer', 200, { messageId: sideFollowUp.id, threadId: thread.id }), {
    steered: true, messageId: sideFollowUp.id, targetMessageId: side.id,
  })
  assert.deepEqual(sideSteers, ['side follow-up'])
  assert.deepEqual(mainSteers, [])
  assert.deepEqual(runs, ['A', 'side'])

  // Aborting main chat stops only 'A' and leaves the concurrent side chat running.
  assert.deepEqual(await daemon.json('/brain/abort', 200, { threadId: null }), { aborted: true, messageId: a.id })
  await startedB.promise
  assert.deepEqual(runs, ['A', 'side', 'B'])
  assert.equal((await daemon.json<SteerBrainResult>('/brain/steer', 200, { messageId: b.id })).reason, 'not_waiting')
  finishB.resolve()
  await stream.until(repliesTo(b.id))
  await stream.until(repliesTo(c.id))
  // Side chat is still alive until it finishes independently.
  assert.deepEqual((await daemon.json<Bootstrap>('/bootstrap', 200)).brainQueue?.running, [
    { messageId: side.id, threadId: thread.id, canSteer: true },
  ])
  finishSide.resolve()
  await stream.until(repliesTo(side.id))
  stream.close()
  assert.deepEqual(runs, ['A', 'side', 'B', 'C'])
  assert.deepEqual((await daemon.json<Bootstrap>('/bootstrap', 200)).messages.filter(({ role }) => role === 'assistant')
    .map(({ content }) => content), ['reply B', 'reply C'])

  const { message: next } = await daemon.chat('A again')
  await startedAgain.promise
  const { message: nextB } = await daemon.chat('B')
  const { message: nextC } = await daemon.chat('C')
  await waitFor(() => daemon.json<Bootstrap>('/bootstrap', 200), ({ brainQueue }) =>
    brainQueue?.queuedMessageIds.includes(nextC.id) === true)
  assert.deepEqual(runs.slice(4), ['A again'])
  finishNormally.resolve()
  const snapshot = await waitFor(() => daemon.json<Bootstrap>('/bootstrap', 200), ({ activeBrainMessages, messages }) =>
    activeBrainMessages?.length === 0 && messages.filter(({ role }) => role === 'assistant').length === 5)
  assert.deepEqual(runs.slice(4), ['A again', 'B', 'C'])
  for (const id of [next.id, nextB.id, nextC.id]) {
    assert.equal(snapshot.readReceipts?.find(({ messageId }) => messageId === id)?.mode, 'replied')
  }
})

test('turn scheduler preempts background work across concurrent foreground scopes and resumes only when all scopes settle', async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const scheduler = yield* makeTurnScheduler(yield* Semaphore.make(1))
    const bgStarted = yield* Deferred.make<void>()
    const bgAborted = yield* Deferred.make<void>()
    const bgAttempt2 = yield* Deferred.make<void>()
    const fgMainStarted = yield* Deferred.make<void>()
    const fgSideStarted = yield* Deferred.make<void>()
    const releaseMain = yield* Deferred.make<void>()
    const releaseSide = yield* Deferred.make<void>()
    let bgAttempts = 0

    const bgFiber = yield* scheduler.runInBackground(Effect.suspend(() => {
      bgAttempts += 1
      if (bgAttempts === 1) {
        return Deferred.succeed(bgStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(bgAborted, undefined)),
        )
      }
      return Deferred.succeed(bgAttempt2, undefined).pipe(Effect.as('bg-done'))
    })).pipe(Effect.forkScoped)

    yield* Deferred.await(bgStarted)
    const m1 = MessageId.make('fg-main')
    const m2 = MessageId.make('fg-side')
    scheduler.enterForeground(m1)
    scheduler.enterForeground(m2)
    yield* Deferred.await(bgAborted)

    const mainFiber = yield* scheduler.withForegroundPermit(scopeKeyFor(null), Deferred.succeed(fgMainStarted, undefined).pipe(
      Effect.andThen(Deferred.await(releaseMain)),
      Effect.ensuring(Effect.sync(() => scheduler.leaveForeground(m1))),
    )).pipe(Effect.forkScoped)
    const sideFiber = yield* scheduler.withForegroundPermit(scopeKeyFor('side-1' as Thread['id']), Deferred.succeed(fgSideStarted, undefined).pipe(
      Effect.andThen(Deferred.await(releaseSide)),
      Effect.ensuring(Effect.sync(() => scheduler.leaveForeground(m2))),
    )).pipe(Effect.forkScoped)

    // Both foreground scopes enter concurrently once the preempted background turn settles.
    yield* Deferred.await(fgMainStarted)
    yield* Deferred.await(fgSideStarted)
    assert.equal(bgAttempts, 1)

    // Finishing only one scope must keep background paused.
    yield* Deferred.succeed(releaseMain, undefined)
    yield* Fiber.join(mainFiber)
    yield* Effect.yieldNow
    assert.equal(bgAttempts, 1)

    // Finishing the second scope allows background work to retry and finish.
    yield* Deferred.succeed(releaseSide, undefined)
    yield* Fiber.join(sideFiber)
    yield* Deferred.await(bgAttempt2)
    assert.equal(yield* Fiber.join(bgFiber), 'bg-done')
    assert.equal(bgAttempts, 2)
  })))
})

test('a steer racing the target finish is exclusive; rejection or throw restores the original FIFO position', async (context) => {
  for (const outcome of ['accept', 'reject', 'throw'] as const) {
    await context.test(outcome, async (t) => {
      const { start } = await fixture(t)
      const ready = deferred<void>()
      const finish = deferred<void>()
      const closed = deferred<void>()
      const claimed = deferred<void>()
      const decide = deferred<void>()
      const runs: string[] = []
      const steerCalls: string[] = []
      const daemon = await start(({ context: { message }, onSessionReady }) => Effect.promise(async () => {
        runs.push(message.content)
        if (message.content === 'A') {
          const cleanup = onSessionReady?.({
            async steer(text) {
              steerCalls.push(text)
              claimed.resolve()
              await decide.promise
              if (outcome === 'throw') throw new Error('SDK rejected delivery')
              return outcome === 'accept'
            },
            async abort() {},
          })
          ready.resolve()
          await finish.promise
          cleanup?.()
          closed.resolve()
        }
        return `reply ${message.content}`
      }))
      const { message: a } = await daemon.chat('A')
      await ready.promise
      const { message: b } = await daemon.chat('B')
      const { message: c } = await daemon.chat('C')
      await waitFor(() => daemon.json<Bootstrap>('/bootstrap', 200), ({ brainQueue }) => brainQueue?.queuedMessageIds.length === 2)
      const input = { messageId: b.id }
      const steering = daemon.json<SteerBrainResult>('/brain/steer', 200, input)
      await claimed.promise
      assert.equal((await daemon.json<SteerBrainResult>('/brain/steer', 200, input)).reason, 'not_waiting')
      finish.resolve()
      await closed.promise
      assert.equal((await daemon.json<SteerBrainResult>('/brain/steer', 200, { messageId: c.id })).reason, 'no_active_turn')
      assert.deepEqual(runs, ['A'], 'the finishing target holds the permit while delivery is unresolved')
      decide.resolve()
      assert.deepEqual(await steering, {
        steered: outcome === 'accept', messageId: b.id, targetMessageId: a.id,
        ...(outcome === 'accept' ? {} : { reason: 'not_accepted' }),
      })
      const snapshot = await waitFor(() => daemon.json<Bootstrap>('/bootstrap', 200), ({ activeBrainMessages, messages }) =>
        activeBrainMessages?.length === 0 && messages.some(({ content }) => content === 'reply C'))
      assert.deepEqual(steerCalls, ['B'])
      assert.deepEqual(runs, outcome === 'accept' ? ['A', 'C'] : ['A', 'B', 'C'])
      const step = snapshot.messages.find(({ content }) => content === 'reply A')?.refs.find(Schema.is(TurnTraceRef))
        ?.blocks.find(({ id }) => id === `steer-${b.id}`)
      assert.equal(Boolean(step), outcome === 'accept')
      assert.equal(snapshot.readReceipts?.find(({ messageId }) => messageId === b.id)?.mode,
        outcome === 'accept' ? 'acknowledged' : 'replied')
      if (outcome === 'accept') {
        const brain = Option.getOrThrow(await daemon.run(Effect.serviceOption(BrainService)))
        assert.deepEqual(await daemon.run(brain.run(b.id)), { status: 'acknowledged', messageId: b.id })
        assert.deepEqual(runs, ['A', 'C'])
      }
    })
  }
})

test('foreground SSE and reloaded replies share the ordered turn trace, with only final text in content', async (context) => {
  const { start } = await fixture(context)
  const settle = deferred<void>()
  const thought = `开头${'完整思考'.repeat(650)}结尾`
  const daemon = await start((request) => Effect.promise(async () => {
    if (request.context.message.content === 'short') {
      request.onDelta('simple reply', { id: 'only', kind: 'text', action: 'append' })
      return 'simple reply'
    }
    const block = (id: string, kind: BrainBlockSignal['kind'], action: BrainBlockSignal['action']) => ({ id, kind, action })
    request.onActivity?.({ block: block('think-1', 'thinking', 'start') })
    request.onActivity?.({ block: block('think-1', 'thinking', 'append'), thinkingDelta: thought })
    request.onActivity?.({ block: { ...block('think-1', 'thinking', 'end'), content: thought } })
    request.onDelta('**Progress**', block('progress', 'text', 'append'))
    request.onActivity?.({ block: block('progress', 'text', 'end') })
    const step = { id: 'lookup', kind: 'tool', label: 'Look up item', status: 'running' } as const
    request.onActivity?.({ step })
    request.onActivity?.({ step: { ...step, status: 'done', durationMs: 42 } })
    request.onActivity?.({ block: block('think-2', 'thinking', 'append'), thinkingDelta: 'Verify result' })
    request.onActivity?.({ block: block('think-2', 'thinking', 'end') })
    request.onDelta('Final answer', block('answer', 'text', 'append'))
    request.onActivity?.({ block: { ...block('answer', 'text', 'end'), content: 'Final answer.' } })
    await settle.promise
    return '**Progress**Final answer.'
  }))

  const live = await daemon.events()
  const source = await daemon.chat('long')
  const received: BrainDelta[] = []
  while (received.at(-1)?.block?.id !== 'answer' || received.at(-1)?.block?.action !== 'end') {
    received.push(await live.untilDelta(({ messageId }) => messageId === source.message.id))
  }
  assert.equal(received.find(({ thinkingDelta }) => thinkingDelta)?.thinkingDelta, thought)
  assert.deepEqual(received.flatMap(({ block, step }) => block?.action === 'end' ? [block.id] : step?.status === 'done' ? [step.id] : []),
    ['think-1', 'progress', 'lookup', 'think-2', 'answer'])
  settle.resolve()
  const saved = await live.until(repliesTo(source.message.id))
  const short = await daemon.chat('short')
  const savedShort = await live.until(repliesTo(short.message.id))
  live.close()

  const snapshot = await daemon.json<Bootstrap>('/bootstrap', 200)
  const reply = snapshot.messages.find(({ id }) => id === saved.entityId)!
  assert.equal(reply.content, 'Final answer.')
  const trace = reply.refs.find(Schema.is(TurnTraceRef))
  assert.ok(trace)
  assert.equal(trace.finalTextId, 'answer')
  assert.deepEqual(trace.blocks.map((block) => [block.kind, block.status, block.kind === 'tool' ? block.label : block.text]), [
    ['thinking', 'done', thought], ['text', 'done', '**Progress**'], ['tool', 'done', 'Look up item'],
    ['thinking', 'done', 'Verify result'], ['text', 'done', ''],
  ])
  assert.equal(trace.blocks[2]?.kind === 'tool' && trace.blocks[2].durationMs, 42)
  const plain = snapshot.messages.find(({ id }) => id === savedShort.entityId)!
  assert.equal(plain.content, 'simple reply')
  assert.equal(plain.refs.find(Schema.is(TurnTraceRef)), undefined)
})

test('trace durations use starts, close interrupted blocks, and keep the final slot under the storage cap', () => {
  const trace = makeTurnTrace()
  const thinking = (id: string, action: BrainBlockSignal['action'], at: number) => ({ id, action, at, kind: 'thinking' as const })
  trace.record({ text: '', block: thinking('one', 'start', 100) }, 100)
  trace.record({ text: '', thinkingDelta: 'first', block: thinking('one', 'append', 250) }, 250)
  trace.record({ text: '', block: thinking('one', 'end', 1_300) }, 1_300)
  const step = { id: 'compact', kind: 'compaction', label: 'Compact', status: 'running' } as const
  trace.record({ text: '', step }, 1_400)
  trace.record({ text: '', step: { ...step, status: 'done' } }, 1_450)
  trace.record({ text: '', thinkingDelta: 'second', block: thinking('two', 'append', 1_500) }, 1_500)
  const aborted = trace.finish(2_100, '', 'abort')
  assert.equal(aborted.content, '')
  assert.deepEqual(aborted.ref?.blocks, [
    { id: 'one', kind: 'thinking', text: 'first', startedAt: 100, endedAt: 1_300, durationMs: 1_200, status: 'done' },
    { ...step, kind: 'tool', stepKind: 'compaction', status: 'done', durationMs: 50 },
    { id: 'two', kind: 'thinking', text: 'second', startedAt: 1_500, endedAt: 2_100, durationMs: 600, status: 'done' },
  ])

  const long = '段落😀\\"'.repeat(20_000)
  const bounded = makeTurnTrace()
  bounded.record({ text: long, block: { id: 'final', kind: 'text', action: 'append', at: 1 } }, 1)
  for (let index = 0; index < 85; index += 1) {
    bounded.record({ text: '', step: { id: `${index}`, kind: 'tool', label: 'Lookup', status: 'done' } }, 2)
  }
  const many = bounded.finish(3, '', 'reply').ref
  assert.ok(many?.truncated)
  assert.equal(many.blocks.length, 80)
  assert.equal(many.blocks[0]?.id, 'final')
  assert.equal(many.blocks.at(-1)?.id, '84')
  for (let index = 0; index < 8; index += 1) {
    bounded.record({ text: '', thinkingDelta: long, block: thinking(`long-${index}`, 'append', 3) }, 3)
  }
  const result = bounded.finish(4, '', 'reply')
  assert.equal(result.content, long)
  assert.ok(result.ref?.truncated)
  assert.ok(Buffer.byteLength(JSON.stringify(result.ref)) <= 64 * 1024)
  assert.ok(result.ref.blocks.length <= 80)
  assert.deepEqual(result.ref.blocks[0], { id: 'final', kind: 'text', status: 'done', text: '' })
  const last = result.ref.blocks.at(-1)
  assert.ok(last?.kind === 'thinking' && Buffer.byteLength(last.text) <= 16 * 1024)
  assert.match(last.text, /已截断/)

  const oversizedId = makeTurnTrace()
  oversizedId.record({ text: '', step: { ...step, status: 'done' } }, 1)
  oversizedId.record({ text: 'Still intact', block: { id: long, kind: 'text', action: 'append', at: 2 } }, 2)
  const safe = oversizedId.finish(3, '', 'reply')
  assert.equal(safe.content, 'Still intact')
  assert.equal(safe.ref?.finalTextId, undefined)
  assert.ok(safe.ref?.truncated && Buffer.byteLength(JSON.stringify(safe.ref)) <= 64 * 1024)
})

test('trace truncation retains a contiguous suffix without joining tools across an oversized block', () => {
  const trace = makeTurnTrace()
  const tool = (id: string) => trace.record({ text: '', step: { id, kind: 'tool', label: 'Lookup', status: 'done' } }, 2)
  // JSON escaping makes two of these blocks exceed the total storage budget.
  const quotes = '"'.repeat(16 * 1024)
  const thought = (id: string) => trace.record({
    text: '', thinkingDelta: quotes, block: { id, kind: 'thinking', action: 'append', at: 2 },
  }, 2)
  trace.record({ text: 'Final answer', block: { id: 'final', kind: 'text', action: 'append', at: 1 } }, 1)
  tool('old-tool')
  thought('oversized-separator')
  tool('new-tool')
  thought('latest-thought')
  const saved = trace.finish(3, '', 'reply')
  assert.equal(saved.content, 'Final answer')
  assert.equal(saved.ref?.finalTextId, 'final')
  assert.ok(saved.ref?.truncated)
  assert.deepEqual(saved.ref.blocks.map(({ id }) => id), ['final', 'new-tool', 'latest-thought'])
})

test('empty and whitespace-only thinking do not create a stored trace for a plain reply', () => {
  const trace = makeTurnTrace()
  trace.record({
    text: '', block: { id: 'empty', kind: 'thinking', action: 'end', content: '', at: 1 },
  }, 1)
  trace.record({
    text: '', thinkingDelta: ' \t\n', block: { id: 'spaces', kind: 'thinking', action: 'append', at: 2 },
  }, 2)
  trace.record({ text: 'Final answer', block: { id: 'final', kind: 'text', action: 'append', at: 3 } }, 3)
  const saved = trace.finish(4, '', 'reply')
  assert.equal(saved.content, 'Final answer')
  assert.equal(saved.ref, undefined)
})

test('only the tool that committed the proposal is marked done before its SDK end event', () => {
  const trace = makeTurnTrace()
  trace.record({ text: '', step: { id: 'other', kind: 'tool', toolName: 'lookup', label: 'Lookup', status: 'running' } }, 100)
  trace.record({ text: '', step: { id: 'proposal', kind: 'tool', toolName: 'propose', label: 'Propose', status: 'running' } }, 200)
  const committed = trace.finish(350, 'Approval', 'proposal', 'propose')
  assert.deepEqual(committed.ref?.blocks.map(({ id, status }) => [id, status]), [['other', 'error'], ['proposal', 'done']])
  const fallback = trace.finish(350, 'Side chat created', 'proposal')
  assert.deepEqual(fallback.ref?.blocks.map(({ id, status }) => [id, status]), [['other', 'error'], ['proposal', 'error']])
})
