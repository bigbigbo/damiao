import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ClientRequestId, defaultAssistantSoul,
  type AgentEvent, type AssistantSoul, type Bootstrap, type MessageResult, type Thread, type ThreadPage,
} from '@damiao/contracts'
import { Deferred, Effect, Layer, Option, Schema } from 'effect'
import {
  BrainInference, BrainService, InferenceError, type BrainDelta, type InferenceRequest,
} from '../src/contexts/brain/domain.js'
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
      events: async (after = 0) => {
        const controller = new AbortController()
        context.after(() => controller.abort())
        const response = await fetch(`${url}/events/stream?after=${after}`, {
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
    [saved?.id, saved?.role, saved?.content, saved?.refs],
    [final.entityId, 'assistant', 'The value is 42.', [{ kind: 'reply_to', messageId: posted.message.id }]],
  )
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
  assert.match(clockContext ?? '', /^当前 UTC：\d{4}-\d{2}-\d{2}T[^。]+Z。本机 IANA 时区：[^。]+。/)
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

test('a running turn streams tool activity, takes a mid-run interjection as a steer (including side-chat creation) and settles cleanly on /v1/brain/abort', async (context) => {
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
        if (request.context.message.content.includes('手动停止')) request.onDelta('已完成前半部分排查')
        await new Promise<void>((resolve) => { releaseRun = resolve })
        if (aborted) throw new InferenceError({ message: 'INFERENCE_ABORTED_BY_USER' })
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
  const finished = new Map<string, BrainDelta>()
  while (finished.size < 3) {
    const delta = await stream.untilDelta(({ step }) => step?.status === 'done')
    finished.set(delta.step!.id, delta)
  }
  stream.close()
  assert.deepEqual(finished.get(`steer-${sideSource.message.id}`), {
    ...scope,
    step: { id: `steer-${sideSource.message.id}`, kind: 'steer', label: `收到插话: ${createDuringRun}`, status: 'done' },
  })
  assert.deepEqual(finished.get(`steer-${interjection.message.id}`), {
    ...scope,
    step: { id: `steer-${interjection.message.id}`, kind: 'steer', label: '收到插话: 顺便把 MCP 和 Skills 放到同一个新 Tab 里', status: 'done' },
  })
  assert.deepEqual(finished.get(readStep.id), {
    ...scope, phase: 'thinking', step: { ...readStep, status: 'done', durationMs: 42 },
  })

  const afterSteer = await settled(({ messages }) => messages.some(({ content }) => content === '收到你的补充，已一并纳入方案并开启旁聊。'))
  assert.deepEqual(steeredTexts, [createDuringRun, '顺便把 MCP 和 Skills 放到同一个新 Tab 里'])
  const receipt = (id: string) => afterSteer.readReceipts?.find(({ messageId }) => messageId === id)
  assert.deepEqual([receipt(sideSource.message.id)?.mode, receipt(interjection.message.id)?.mode], ['acknowledged', 'acknowledged'])
  assert.match(receipt(interjection.message.id)?.note ?? '', /实时插话/)
  assert.deepEqual(afterSteer.threads?.map(({ title }) => title), ['DEMO-103'])
  assert.equal(afterSteer.messages.filter(({ role }) => role === 'assistant').length, 1)

  releaseRun = null
  const long = await daemon.chat('再来一轮长推理测试手动停止')
  await waitFor(async () => releaseRun, (release) => release !== null)
  assert.deepEqual(await daemon.json('/brain/abort', 200, { threadId: null }), { aborted: true, messageId: long.message.id })
  assert.equal(abortHookCalled, true)

  const afterAbort = await settled(({ messages }) => messages.filter(({ role }) => role === 'assistant').length >= 2)
  assert.equal(afterAbort.messages.at(-1)?.content, '已完成前半部分排查\n\n*(已手动停止生成)*')
  const events = await daemon.run(daemon.store.read((db) =>
    db.prepare("SELECT COUNT(*) FROM events WHERE type = 'brain.failed'").pluck().get()))
  assert.equal(events, 0)
})
