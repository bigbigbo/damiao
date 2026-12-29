import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProactiveState, type Message } from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import { makeTurnAssembler, summarizeHerdrFocusLabel } from '../src/contexts/brain/turn-assembly.js'
import { CapabilitySettings } from '../src/contexts/brain/capabilities.js'
import { Conversation } from '../src/contexts/conversation/domain.js'
import { OrchestrationPreferences } from '../src/contexts/brain/orchestration-prefs.js'
import type { HerdrOrchestrationService } from '../src/contexts/brain/herdr-dispatch.js'
import { ProactiveService } from '../src/contexts/proactive/service.js'
import { DaemonConfig } from '../src/platform/config.js'
import type { HerdrGateway } from '../src/platform/herdr-gateway.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'damiao-proactive-herdr-'))
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined
  t.after(async () => { await daemon?.stop(); await rm(home, { recursive: true, force: true }) })
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = home
  try {
    daemon = await startTestDaemon({ port: 0, herdrPollIntervalMs: 60_000 })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}/v1`
  async function api<T>(path: string, status = 200, method = 'GET', body?: object): Promise<T> {
    const response = await fetch(base + path, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5_000),
    })
    assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`)
    return response.json() as Promise<T>
  }
  return {
    runtime: daemon.runtime, api, home,
    state: async () => Schema.decodeUnknownSync(ProactiveState)(await api('/proactive/state')),
  }
}

async function turnHarness(app: Awaited<ReturnType<typeof fixture>>) {
  const [store, proactive, conversation, config] = await Promise.all([
    app.runtime.runPromise(SqliteStore), app.runtime.runPromise(ProactiveService),
    app.runtime.runPromise(Conversation), app.runtime.runPromise(DaemonConfig),
  ])
  const herdr = {
    supportsRuntime: false,
    probeStatus: async () => ({
      state: 'ready', binaryPath: '/fixture/herdr', checkedAt: new Date().toISOString(),
      version: '0.9.5', detail: '', integrationWarnings: [], installUrl: '',
    }),
    bootstrapSkill: async () => true,
  } as unknown as HerdrGateway['Service']
  const workerOrchestration = {
    tools: (scope: { onDispatched?: (event: { sessionId: string; goal: string }) => Promise<void> | void }) => [{
      name: 'herdr_dispatch', description: 'Fixture dispatch', parameters: Schema.Struct({}),
      async execute(input: unknown) {
        const { sessionId, goal } = input as { sessionId: string; goal: string }
        await scope.onDispatched?.({ sessionId, goal })
        return { status: 'active', sessionId }
      },
    }],
  } as unknown as HerdrOrchestrationService['Service']
  const assembleTurn = makeTurnAssembler({
    directory: config.directory, conversation, store, miniAppHost: undefined, proactive,
    schedules: undefined, assets: undefined, ambientContext: undefined, herdr, workerOrchestration,
    orchestration: new OrchestrationPreferences(config.directory),
    capabilities: new CapabilitySettings(config.directory, app.home, join(app.home, 'pi')),
    listEnabledConnectorTools: Effect.succeed([]), wakeHerdr: () => {},
  })
  async function postMessage(content: string): Promise<Message> {
    const { message } = await app.api<{ message: Message }>('/messages', 201, 'POST', {
      clientRequestId: randomUUID(), expectedVersion: 0, content,
    })
    return message
  }
  async function toolsFor(message: Message) {
    const assembled = await Effect.runPromise(assembleTurn(message, { isAccepting: () => true, refs: [], sideChatRefs: [] }))
    return (name: string) => {
      const tool = assembled.tools.find((item) => item.name === name)
      assert.ok(tool, name)
      return tool
    }
  }
  async function send(content: string) {
    const message = await postMessage(content)
    return { message, tools: await toolsFor(message) }
  }
  async function todoRecord(id: string) {
    return app.runtime.runPromise(store.read((db) => db.prepare<[string], { version: number; evidenceJson: string }>(
      'SELECT version, evidence_json AS evidenceJson FROM todos WHERE id = ?',
    ).get(id)!))
  }
  return { store, proactive, postMessage, toolsFor, send, todoRecord }
}

test('summarizeHerdrFocusLabel keeps short goals and cleanly trims verbose Herdr goals', () => {
  assert.equal(summarizeHerdrFocusLabel('修复 BLUE-10592 购物车顶部提示'), '修复 BLUE-10592 购物车顶部提示')

  const verbose = '修复 BLUE-10592：彻底移除 PR #2376 引入的 placement="above-footer" 底部遮挡问题，将 OfferAppliedAlert 在 Autoship 与 OTP 两个 Cart Drawer 中改为顶部真正固定悬浮（滚动全程可见、不遮挡 Header 和底部 ADD A PROMO），并通过完整单测；开发完成后由独立 Reviewer 交叉评审。'
  const summarized = summarizeHerdrFocusLabel(verbose)
  assert.equal(summarized, '修复 BLUE-10592：彻底移除 PR #2376 引入的 placement="above-footer" 底部遮挡问题')
  assert.ok(summarized.length <= 72)

  const sentence = '完成 Proactive vNext 合并与推送。随后清理隔离 worktree 并重启 Damiao 服务，确认新数据库升级到 v25 且 gemini-decision-2 正常运行。'
  assert.equal(summarizeHerdrFocusLabel(sentence), '完成 Proactive vNext 合并与推送')
})

test('main herdr_dispatch creates or reuses an open todo, preserves old tasks and binds focus', async (t) => {
  const app = await fixture(t)
  const h = await turnHarness(app)

  const goalA = '修复发布前检查：核对全部阻塞项，补充验证记录并交给独立复核。'
  const messageA = await h.postMessage('开始任务 A')
  const toolsA = await h.toolsFor(messageA)
  await toolsA('herdr_dispatch').execute({ sessionId: 'hs_task_a', goal: goalA })
  const stateA = await app.state()
  assert.equal(stateA.todos.length, 1)
  const todoA = stateA.todos[0]!
  assert.equal(todoA.title, summarizeHerdrFocusLabel(goalA))
  assert.equal(todoA.owner, 'assistant')
  assert.equal(todoA.originMessageId, messageA.id)
  assert.equal(stateA.focus?.todoId, todoA.id)
  assert.equal(stateA.focus?.label, todoA.title)
  const evidenceA = await app.runtime.runPromise(h.store.read((db) =>
    db.prepare('SELECT evidence_json FROM todos WHERE id = ?').pluck().get(todoA.id) as string))
  assert.deepEqual(JSON.parse(evidenceA), { herdrSessionId: 'hs_task_a', sourceRef: `message:${messageA.id}` })

  const messageA2 = await h.postMessage('继续跟进任务 A')
  const toolsA2 = await h.toolsFor(messageA2)
  const goalA2 = '修复发布前检查：补充回归验证并整理复核结论。'
  await toolsA2('herdr_dispatch').execute({ sessionId: 'hs_task_a', goal: goalA2 })
  const stateA2 = await app.state()
  assert.equal(stateA2.todos.filter(({ state }) => state === 'open').length, 1)
  assert.equal(stateA2.todos[0]?.id, todoA.id)
  assert.equal(stateA2.todos[0]?.originMessageId, messageA.id)
  assert.equal(stateA2.focus?.todoId, todoA.id)
  assert.equal(stateA2.focus?.label, summarizeHerdrFocusLabel(goalA2))

  const goalB = '整理发布说明文档：列出变更摘要与回滚步骤。'
  const messageB = await h.postMessage('切到任务 B')
  const toolsB = await h.toolsFor(messageB)
  await toolsB('herdr_dispatch').execute({ sessionId: 'hs_task_b', goal: goalB })
  const stateB = await app.state()
  assert.equal(stateB.todos.filter(({ state }) => state === 'open').length, 2)
  const todoB = stateB.todos.find(({ originMessageId }) => originMessageId === messageB.id)
  assert.ok(todoB)
  assert.equal(todoB.title, summarizeHerdrFocusLabel(goalB))
  assert.equal(stateB.todos.find(({ id }) => id === todoA.id)?.state, 'open')
  assert.equal(stateB.focus?.todoId, todoB.id)
  assert.equal(stateB.focus?.label, summarizeHerdrFocusLabel(goalB))

  const messageC = await h.postMessage('先记待办再派发任务 C')
  const toolsC = await h.toolsFor(messageC)
  const createdC = await toolsC('todo').execute({ action: 'add', title: '手动记录的任务 C' }) as { id: string }
  await toolsC('herdr_dispatch').execute({ sessionId: 'hs_task_c', goal: '推进任务 C 的发布准备。' })
  const stateC = await app.state()
  assert.equal(stateC.todos.filter(({ state }) => state === 'open').length, 3)
  assert.equal(stateC.todos.filter(({ originMessageId }) => originMessageId === messageC.id).length, 1)
  assert.equal(stateC.todos.find(({ id }) => id === createdC.id)?.state, 'open')
  assert.equal(stateC.focus?.todoId, createdC.id)

  const messageD = await h.postMessage('手动设焦点再派发任务 D')
  const toolsD = await h.toolsFor(messageD)
  await toolsD('focus').execute({ action: 'set', label: '手动指定的正在办' })
  await toolsD('herdr_dispatch').execute({ sessionId: 'hs_task_d', goal: '推进任务 D 的发布准备。' })
  const stateD = await app.state()
  assert.equal(stateD.focus?.label, '手动指定的正在办')
  assert.equal(stateD.todos.filter(({ state }) => state === 'open').length, 4)
  assert.ok(stateD.todos.some(({ originMessageId, state }) => originMessageId === messageD.id && state === 'open'))
})

test('main herdr_dispatch reuses a focus-linked open todo and binds its session', async (t) => {
  const app = await fixture(t)
  const h = await turnHarness(app)
  const seeded = await app.runtime.runPromise(h.proactive.createTodo({ title: '复用旧待办', owner: 'user' }, 'desk:todo'))
  const { tools } = await h.send('按提示词复用旧待办')
  await tools('focus').execute({ action: 'set', todoId: seeded.id })
  await tools('herdr_dispatch').execute({ sessionId: 'hs_reuse', goal: '推进复用旧待办的发布检查。' })
  const state = await app.state()
  assert.equal(state.todos.length, 1)
  assert.equal(state.todos[0]?.id, seeded.id)
  assert.equal(state.focus?.todoId, seeded.id)
  const record = await h.todoRecord(seeded.id)
  assert.equal(record.version, seeded.version + 1)
  assert.equal(JSON.parse(record.evidenceJson).herdrSessionId, 'hs_reuse')
  assert.equal(JSON.parse(record.evidenceJson).sourceRef, 'desk:todo')

  const next = await h.send('继续推进复用旧待办')
  await next.tools('herdr_dispatch').execute({ sessionId: 'hs_reuse', goal: '继续推进复用旧待办。' })
  const afterNext = await app.state()
  assert.equal(afterNext.todos.filter(({ state }) => state === 'open').length, 1)
  assert.equal(afterNext.todos[0]?.id, seeded.id)
  assert.equal(afterNext.focus?.todoId, seeded.id)
})

test('closing another todo in the same turn keeps the pending dispatch todo', async (t) => {
  const app = await fixture(t)
  const h = await turnHarness(app)
  const oldDone = await app.runtime.runPromise(h.proactive.createTodo({ title: '旧待办完成' }, 'desk:todo'))
  const oldFade = await app.runtime.runPromise(h.proactive.createTodo({ title: '旧待办搁置' }, 'desk:todo'))
  const { tools } = await h.send('新建待办并收掉旧待办后派工')
  const created = await tools('todo').execute({ action: 'add', title: '本轮新建待办' }) as { id: string }
  await tools('todo').execute({
    action: 'done', id: oldDone.id, version: oldDone.version, reviewNote: '旧任务已完成。',
  })
  await tools('todo').execute({
    action: 'fade', id: oldFade.id, version: oldFade.version, reviewNote: '旧任务已搁置。',
  })
  await tools('herdr_dispatch').execute({ sessionId: 'hs_slot', goal: '推进本轮新建待办。' })
  const state = await app.state()
  const open = state.todos.filter(({ state }) => state === 'open')
  assert.equal(open.length, 1)
  assert.equal(open[0]?.id, created.id)
  assert.equal(state.focus?.todoId, created.id)
  assert.equal(state.todos.find(({ id }) => id === oldDone.id)?.state, 'done')
  assert.equal(state.todos.find(({ id }) => id === oldFade.id)?.state, 'faded')
  const record = await h.todoRecord(created.id)
  assert.equal(record.version, 2)
  assert.equal(JSON.parse(record.evidenceJson).herdrSessionId, 'hs_slot')
})

test('a manual todo bound to a herdr session is reused on the next turn', async (t) => {
  const app = await fixture(t)
  const h = await turnHarness(app)
  const first = await h.send('手动建待办后派发')
  const created = await first.tools('todo').execute({ action: 'add', title: '手动待办 C' }) as { id: string }
  await first.tools('herdr_dispatch').execute({ sessionId: 'hs_c_continue', goal: '推进手动待办 C 的发布准备。' })
  const state1 = await app.state()
  assert.equal(state1.todos.filter(({ state }) => state === 'open').length, 1)
  assert.equal(state1.todos[0]?.id, created.id)
  const record1 = await h.todoRecord(created.id)
  assert.equal(record1.version, 2)
  assert.equal(JSON.parse(record1.evidenceJson).herdrSessionId, 'hs_c_continue')

  const second = await h.send('下一轮继续派发同一 session')
  await second.tools('herdr_dispatch').execute({ sessionId: 'hs_c_continue', goal: '继续推进手动待办 C。' })
  const state2 = await app.state()
  assert.equal(state2.todos.filter(({ state }) => state === 'open').length, 1)
  assert.equal(state2.todos[0]?.id, created.id)
  assert.equal(state2.todos[0]?.originMessageId, first.message.id)
  assert.equal(state2.focus?.todoId, created.id)
  const record2 = await h.todoRecord(created.id)
  assert.equal(record2.version, 2)
})

test('consecutive dispatches for different sessions consume the todo slot once', async (t) => {
  const app = await fixture(t)
  const h = await turnHarness(app)
  const { message, tools } = await h.send('同轮连续派发两个任务')
  const created = await tools('todo').execute({ action: 'add', title: '第一个 session 的待办' }) as { id: string }
  const goal1 = '推进第一个派发任务。'
  const goal2 = '推进第二个派发任务。'
  await tools('herdr_dispatch').execute({ sessionId: 'hs_first', goal: goal1 })
  await tools('herdr_dispatch').execute({ sessionId: 'hs_second', goal: goal2 })
  const state = await app.state()
  const open = state.todos.filter(({ state }) => state === 'open')
  assert.equal(open.length, 2)
  const first = open.find(({ id }) => id === created.id)
  const second = open.find(({ id }) => id !== created.id)
  assert.ok(first)
  assert.ok(second)
  assert.equal(second.title, summarizeHerdrFocusLabel(goal2))
  assert.equal(second.originMessageId, message.id)
  assert.equal(state.focus?.todoId, second.id)
  assert.equal(state.focus?.label, summarizeHerdrFocusLabel(goal2))
  assert.equal(JSON.parse((await h.todoRecord(first.id)).evidenceJson).herdrSessionId, 'hs_first')
  assert.equal(JSON.parse((await h.todoRecord(second.id)).evidenceJson).herdrSessionId, 'hs_second')
})

test('main herdr_dispatch does not overwrite another session binding', async (t) => {
  const app = await fixture(t)
  const h = await turnHarness(app)
  const first = await h.send('先派发原 session')
  const bound = await first.tools('herdr_dispatch').execute({ sessionId: 'hs_bound', goal: '原 session 的任务。' })
  assert.equal((bound as { status: string }).status, 'active')
  const state1 = await app.state()
  const boundTodo = state1.todos[0]!

  const second = await h.send('把已绑定待办尝试派给新 session')
  await second.tools('focus').execute({ action: 'set', todoId: boundTodo.id })
  await second.tools('herdr_dispatch').execute({ sessionId: 'hs_new', goal: '新 session 的任务。' })
  const state2 = await app.state()
  assert.equal(state2.todos.filter(({ state }) => state === 'open').length, 2)
  assert.equal(JSON.parse((await h.todoRecord(boundTodo.id)).evidenceJson).herdrSessionId, 'hs_bound')
  const created = state2.todos.find(({ id }) => id !== boundTodo.id)
  assert.ok(created)
  assert.equal(JSON.parse((await h.todoRecord(created.id)).evidenceJson).herdrSessionId, 'hs_new')
})

test('todo originMessageId projects only message sourceRefs without a schema change', async (t) => {
  const app = await fixture(t)
  const proactive = await app.runtime.runPromise(ProactiveService)
  const store = await app.runtime.runPromise(SqliteStore)
  const run = <A>(effect: Effect.Effect<A, unknown>) => app.runtime.runPromise(effect)
  const messageTodo = await run(proactive.createTodo({ title: '来自消息' }, 'message:origin-fixture'))
  const spacedTodo = await run(proactive.createTodo({ title: '带空白来源' }, 'message:  origin-spaced  '))
  const nonTextTodo = await run(proactive.createTodo({ title: '非文本来源' }, 'desk:todo'))
  await app.runtime.runPromise(store.write(({ db }) => db.prepare('UPDATE todos SET evidence_json = ? WHERE id = ?')
    .run(JSON.stringify({ sourceRef: ['message:array'] }), nonTextTodo.id)))
  await run(proactive.createTodo({ title: '来自桌面' }, 'desk:todo'))
  await run(proactive.createTodo({ title: '来自会话' }, 'herdr:hs_fixture'))
  await run(proactive.createTodo({ title: '空消息来源' }, 'message:'))
  await run(proactive.createTodo({ title: '其他来源' }, 'feed:fixture'))
  const state = await app.state()
  const byTitle = new Map(state.todos.map((todo) => [todo.title, todo]))
  assert.equal(messageTodo.originMessageId, 'origin-fixture')
  assert.equal(spacedTodo.originMessageId, 'origin-spaced')
  assert.equal(byTitle.get('来自消息')?.originMessageId, 'origin-fixture')
  assert.equal(byTitle.get('带空白来源')?.originMessageId, 'origin-spaced')
  for (const title of ['来自桌面', '来自会话', '空消息来源', '其他来源', '非文本来源']) {
    assert.equal(Object.hasOwn(byTitle.get(title)!, 'originMessageId'), false, title)
  }
  const updated = await run(proactive.updateTodo(messageTodo.id, {
    version: messageTodo.version, state: 'done', reviewNote: '已核对。',
  }))
  assert.equal(updated.originMessageId, 'origin-fixture')
})
