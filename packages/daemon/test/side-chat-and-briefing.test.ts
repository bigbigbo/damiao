import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  Bootstrap, ClientRequestId, Thread, ThreadPage,
  type AgentEvent, type MessagePage, type MessageResult,
} from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { BrainInference, type TurnContext } from '../src/contexts/brain/domain.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

function command(expectedVersion = 0) {
  return { clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion }
}

async function fixture(context: TestContext, infer?: BrainInference['Service']['infer']) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-side-chat-'))
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = join(root, 'state')
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  try {
    daemon = await startDaemon({ port: 0, inference: infer && Layer.succeed(BrainInference, { infer }) })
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

  async function api<Result>(route: string, status: number, body?: object, method?: 'PATCH'): Promise<Result> {
    const response = await fetch(`${url}${route}`, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5_000),
    })
    const result = await response.json() as Result
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }

  async function waitForReply(userMessageId: string) {
    const deadline = Date.now() + 4_000
    while (Date.now() < deadline) {
      const replied = await run(store.read((db) => db.prepare<[string, string], { seq: number }>(`
        SELECT seq FROM events
        WHERE (type = 'message.created' AND summary_json ->> '$.replyToMessageId' = ?)
           OR (type = 'brain.failed' AND entity_id = ?)
        LIMIT 1
      `).get(userMessageId, userMessageId)))
      if (replied) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.fail(`Timed out waiting for the reply to ${userMessageId}`)
  }

  return { api, run, store, waitForReply }
}

test('side chats start standalone, take their title from the first user message and keep transcripts isolated', async (context) => {
  const mainTurns: TurnContext[] = []
  const sideTurns: TurnContext[] = []
  const { api, waitForReply } = await fixture(context, (request) => Effect.sync(() => {
    const isMain = request.context.message.threadId === null
    ;(isMain ? mainTurns : sideTurns).push(request.context)
    return `${isMain ? '主对话回复' : '旁聊回复'}：${request.context.message.content}`
  }))
  const say = async (route: string, version: number, content: string) => {
    const result = await api<MessageResult>(route, 201, { ...command(version), content })
    await waitForReply(result.message.id)
    return result
  }

  await say('/messages', 0, '主对话第一句：我们在讨论同步网关的重试退避曲线')

  const titled = await api<Thread>('/threads', 201, { ...command(), title: '周末读书笔记旁聊' })
  assert.deepEqual(Schema.decodeUnknownSync(Thread)(titled), titled)
  assert.deepEqual(
    [titled.title, titled.summary, titled.status, titled.version],
    ['周末读书笔记旁聊', null, 'open', 1],
  )
  const untitled = await api<Thread>('/threads', 201, command())
  assert.equal(untitled.title, null)
  const empty = await api<ThreadPage>(`/threads/${untitled.id}`, 200)
  assert.deepEqual([empty.messages, empty.nextBefore, empty.readReceipts], [[], null, []])

  const untitledRoute = `/threads/${untitled.id}/messages`
  const seeded = await api<MessageResult>(untitledRoute, 201, {
    ...command(untitled.version), role: 'assistant', content: '助手先发的一句不算标题',
  })
  assert.equal((await api<ThreadPage>(`/threads/${untitled.id}`, 200)).thread.title, null)
  const firstSide = await say(
    untitledRoute, seeded.threadVersion!,
    '\n## **探讨** [SQLite WAL](https://sqlite.org/wal.html) 在高并发读下的检查点策略\n顺便记录专属暗号 SIDECHAT_SECRET_TOKEN_404',
  )
  const populated = await api<ThreadPage>(`/threads/${untitled.id}`, 200)
  assert.equal(populated.thread.title, '探讨 SQLite WAL 在高并发读下的检查点策略')
  assert.deepEqual(populated.messages.map(({ role, threadId }) => [role, threadId]), [
    ['assistant', untitled.id], ['user', untitled.id], ['assistant', untitled.id],
  ])
  assert.deepEqual(populated.readReceipts?.map(({ messageId, mode }) => [messageId, mode]), [[firstSide.message.id, 'replied']])
  await say(untitledRoute, populated.thread.version, '第二句不会改写已有标题')
  assert.equal((await api<ThreadPage>(`/threads/${untitled.id}`, 200)).thread.title, populated.thread.title)

  const longTitle = await api<Thread>('/threads', 201, command())
  await say(`/threads/${longTitle.id}/messages`, longTitle.version, 'x'.repeat(60))
  assert.equal((await api<ThreadPage>(`/threads/${longTitle.id}`, 200)).thread.title, `${'x'.repeat(48)}...`)

  await say('/messages', 0, '主对话后续独有消息 MAIN_ONLY_TOPIC_707')
  await say(`/threads/${titled.id}/messages`, titled.version, '在旁聊里敲定：最大重试次数定为 3 次')
  assert.equal((await api<ThreadPage>(`/threads/${titled.id}`, 200)).thread.title, '周末读书笔记旁聊')
  assert.deepEqual((await api<Thread[]>('/threads', 200)).map(({ id }) => id), [titled.id, longTitle.id, untitled.id])

  const mainMessages = (await api<MessagePage>('/messages', 200)).messages
  assert.equal(mainMessages.length, 4)
  assert.ok(mainMessages.every(({ threadId }) => threadId === null))
  assert.doesNotMatch(JSON.stringify([mainMessages, mainTurns]), /SIDECHAT_SECRET_TOKEN_404|旁聊/)
  assert.deepEqual(mainTurns.at(-1)?.history.map(({ content }) => content), [
    '主对话第一句：我们在讨论同步网关的重试退避曲线',
    '主对话回复：主对话第一句：我们在讨论同步网关的重试退避曲线',
  ])
  assert.doesNotMatch(JSON.stringify(sideTurns), /MAIN_ONLY_TOPIC_707|重试退避曲线/)
  assert.deepEqual(sideTurns.at(-1)?.history, [])
  assert.equal(sideTurns.at(-1)?.threadSummary, null)
  assert.equal(sideTurns[1]?.history.length, 3)
})

test('side chat creation persists one fallback for missing or blank opening text and keeps blank chats empty', async (context) => {
  const { api } = await fixture(context)
  const title = '缓存回滚'
  const contextSummary = '主对话已确认需要比较两种失效策略。'
  for (const openingMessage of [undefined, ' \n ']) {
    const input = { ...command(), title, contextSummary: ` ${contextSummary} `, openingMessage }
    const thread = await api<Thread>('/threads', 201, input)
    assert.deepEqual(thread, await api<Thread>('/threads', 201, input))
    const page = Schema.decodeUnknownSync(ThreadPage)(await api<ThreadPage>(`/threads/${thread.id}`, 200))
    assert.deepEqual(page.thread, thread)
    assert.equal(thread.version, 2)
    assert.equal(thread.summary, contextSummary)
    assert.equal(page.messages.length, 1)
    const [opening] = page.messages
    assert.ok(opening)
    assert.equal(opening.role, 'assistant')
    assert.equal(opening.silent, true)
    assert.ok(opening.content.includes(title))
    assert.ok(opening.content.includes(contextSummary))
  }

  const openingOnly = await api<Thread>('/threads', 201, { ...command(), openingMessage: ' 先一起看回滚窗口。 ' })
  const opened = await api<ThreadPage>(`/threads/${openingOnly.id}`, 200)
  assert.deepEqual([opened.thread.version, opened.thread.summary], [2, null])
  assert.deepEqual(opened.messages.map(({ role, content, silent }) => [role, content, silent]), [
    ['assistant', '先一起看回滚窗口。', true],
  ])

  const blank = await api<Thread>('/threads', 201, { ...command(), contextSummary: ' ', openingMessage: '\n' })
  const empty = await api<ThreadPage>(`/threads/${blank.id}`, 200)
  assert.deepEqual([empty.thread.version, empty.thread.summary, empty.messages], [1, null, []])
})

test('renaming a side chat only retitles it, stays idempotent and leaves the thread id, transcript and Pi session alone', async (context) => {
  const turns: TurnContext[] = []
  const { api, run, store, waitForReply } = await fixture(context, (request) => Effect.sync(() => {
    turns.push(request.context)
    return '收到'
  }))
  const thread = await api<Thread>('/threads', 201, { ...command(), title: '初始标题' })
  const opening = await api<MessageResult>(`/threads/${thread.id}/messages`, 201, {
    ...command(thread.version), content: '旁聊第一句 RENAME_TOPIC_1',
  })
  await waitForReply(opening.message.id)
  const before = await api<ThreadPage>(`/threads/${thread.id}`, 200)

  // A stale expectedVersion must never block a retitle, and the stored title is trimmed.
  const rename = { ...command(0), title: '  重命名后的旁聊标题  ' }
  const renamed = await api<Thread>(`/threads/${thread.id}`, 200, rename, 'PATCH')
  assert.deepEqual(Schema.decodeUnknownSync(Thread)(renamed), renamed)
  assert.deepEqual(
    [renamed.id, renamed.title, renamed.summary, renamed.status, renamed.version, renamed.updatedAt],
    [thread.id, '重命名后的旁聊标题', before.thread.summary, 'open', before.thread.version + 1, before.thread.updatedAt],
  )
  // Replaying the same clientRequestId with equivalent trimmed title returns the cached result; a different title conflicts.
  assert.deepEqual(await api<Thread>(`/threads/${thread.id}`, 200, { ...rename, title: '重命名后的旁聊标题' }, 'PATCH'), renamed)
  await api(`/threads/${thread.id}`, 409, { ...rename, title: '不同的冲突标题' }, 'PATCH')
  assert.deepEqual(await api<Thread>(`/threads/${thread.id}`, 200, { ...command(), title: '重命名后的旁聊标题' }, 'PATCH'), renamed)

  const updates = await run(store.read((db) => db.prepare(`
    SELECT entity_id AS entityId, version, summary_json AS summary FROM events WHERE type = 'thread.updated'
  `).all()))
  assert.deepEqual(updates, [{
    entityId: thread.id, version: renamed.version, summary: JSON.stringify({ threadId: thread.id, title: renamed.title }),
  }])

  const after = await api<ThreadPage>(`/threads/${thread.id}`, 200)
  assert.deepEqual(after.messages, before.messages)
  assert.deepEqual((await api<Thread[]>('/threads', 200)).map(({ id, title }) => [id, title]), [[thread.id, renamed.title]])

  // The Pi session is keyed by thread id, so the next turn still carries the pre-rename history.
  const continued = await api<MessageResult>(`/threads/${thread.id}/messages`, 201, {
    ...command(after.thread.version), content: '改名之后继续聊 RENAME_TOPIC_2',
  })
  await waitForReply(continued.message.id)
  assert.equal(continued.message.threadId, thread.id)
  assert.deepEqual(turns.at(-1)?.history.map(({ content }) => content), ['旁聊第一句 RENAME_TOPIC_1', '收到'])

  const blank = await api<{ error: string }>(`/threads/${thread.id}`, 400, { ...command(), title: '   ' }, 'PATCH')
  assert.match(blank.error, /title/i)
  await api(`/threads/${thread.id}`, 400, { ...command(), title: '\u200B' }, 'PATCH')
  await api(`/threads/${thread.id}`, 400, { ...command(), title: 'x'.repeat(121) }, 'PATCH')
  await api(`/threads/${thread.id}`, 400, { ...command(), title: '换行\n不允许' }, 'PATCH')
  // Surrounding spaces do not count toward the 120-character trimmed title limit.
  const paddedMax = await api<Thread>(`/threads/${thread.id}`, 200, { ...command(), title: `  ${'a'.repeat(120)}  ` }, 'PATCH')
  assert.equal(paddedMax.title, 'a'.repeat(120))
  await api<Thread>(`/threads/${thread.id}`, 200, { ...command(), title: renamed.title! }, 'PATCH')
  await api('/threads/missing-thread', 404, { ...command(), title: '不存在的旁聊' }, 'PATCH')

  const live = await api<ThreadPage>(`/threads/${thread.id}`, 200)
  await api<Thread>(`/threads/${thread.id}/close`, 200, command(live.thread.version))
  const closed = await api<{ error: string }>(`/threads/${thread.id}`, 409, { ...command(), title: '关闭后不可改名' }, 'PATCH')
  assert.match(closed.error, /closed/i)
  assert.equal((await api<ThreadPage>(`/threads/${thread.id}`, 200)).thread.title, renamed.title)
})

test('the away briefing surfaces only Mini-App and proactive gate outcomes and never leaks internal events', async (context) => {
  const { api, run, store } = await fixture(context)
  const thread = await api<Thread>('/threads', 201, { ...command(), title: '移动端推送证书更新' })
  const before = await api<Bootstrap>('/bootstrap', 200)
  await api('/client-state/last-seen', 200, { ...command(before.lastSeen.version), seq: before.cursorSeq })

  const emit = (events: readonly Pick<AgentEvent, 'type' | 'entityId' | 'summary'>[]) =>
    run(store.write(({ appendEvent }) => events.map((event) => appendEvent({ ...event, version: 1 }))))
  const internalTypes = [
    'action.queued', 'worker.reported', 'commitment.completed', 'commitment.blocked', 'commitment.landed',
    'waiting_trust', 'reflection.proposed', 'memory.document_updated', 'brain.model_updated', 'brain.failed',
    'proactive.briefing', 'proactive.preferences_updated', 'proactive.topic_ignored',
    'proactive.candidate_downgraded', 'connectors.synced',
    'app.updated', 'decision.created', 'thread.updated', 'thread.closed',
  ]
  await emit(internalTypes.map((type) => ({
    type, entityId: 'internal-1', summary: { headline: '内部事件', summary: '不应出现在简报', threadId: thread.id },
  })))
  await api<MessageResult>('/messages', 201, { ...command(), content: '普通消息不应出现在简报' })
  assert.deepEqual((await api<Bootstrap>('/bootstrap', 200)).brief, [])

  const [, radarAlert, bareAlert, , shelvedAgain, otherShelved] = await emit([
    { type: 'app.briefing', entityId: 'pr-radar', summary: { preview: 'PR 盯盘发现 CI 失败 1 个：acme/pay#188', ciFailures: 1 } },
    { type: 'app.alert', entityId: 'pr-radar', summary: { title: `${'巡检告警 '.repeat(40)}结尾` } },
    { type: 'app.alert', entityId: 'deploy-watch', summary: { appId: 'deploy-watch-v2' } },
    {
      type: 'proactive.shelved', entityId: 'release-window',
      summary: { focusId: 'release-window', headline: '发版窗口确认截止', summary: '第一次搁置', threadId: thread.id },
    },
    {
      type: 'proactive.shelved', entityId: 'release-window',
      summary: { focusId: 'release-window', headline: '发版窗口确认截止', summary: '夜间发版确认窗口已搁置至在跟的事', threadId: thread.id },
    },
    { type: 'proactive.shelved', entityId: 'focus-bare', summary: {} },
  ])

  const snapshot = Schema.decodeUnknownSync(Bootstrap)(await api<Bootstrap>('/bootstrap', 200))
  assert.doesNotMatch(JSON.stringify(snapshot.brief), new RegExp(internalTypes.map((type) => type.replace('.', '\\.')).join('|')))
  assert.deepEqual(snapshot.brief.map(({ latest, ...item }) => ({ ...item, seq: latest.seq })), [
    {
      seq: otherShelved!.seq, count: 1, category: 'proactive_shelved',
      headline: '搁置进展', summaryText: '有不急于打断的新进展，已整理至在跟的事', threadId: null, appId: null,
    },
    {
      seq: shelvedAgain!.seq, count: 2, category: 'proactive_shelved',
      headline: '发版窗口确认截止', summaryText: '夜间发版确认窗口已搁置至在跟的事', threadId: thread.id, appId: null,
    },
    {
      seq: bareAlert!.seq, count: 1, category: 'mini_app',
      headline: '小应用巡检异常', summaryText: '应用 deploy-watch 检测到新的巡检异常', threadId: null, appId: 'deploy-watch-v2',
    },
    {
      seq: radarAlert!.seq, count: 2, category: 'mini_app',
      headline: '小应用巡检异常', summaryText: `${'巡检告警 '.repeat(28)}…`, threadId: null, appId: 'pr-radar',
    },
  ])

  await api('/client-state/last-seen', 200, { ...command(snapshot.lastSeen.version), seq: snapshot.cursorSeq })
  assert.deepEqual((await api<Bootstrap>('/bootstrap', 200)).brief, [])
})

test('listing threads supports status=open|closed, rejects invalid status, and preserves read-only history for archived side chats', async (context) => {
  const { api, waitForReply } = await fixture(context, (request) => Effect.sync(() => `旁聊回复：${request.context.message.content}`))

  const threadA = await api<Thread>('/threads', 201, { ...command(), title: '第一条旁聊' })
  const threadB = await api<Thread>('/threads', 201, { ...command(), title: '第二条旁聊' })

  const msg1 = await api<MessageResult>(`/threads/${threadA.id}/messages`, 201, {
    ...command(threadA.version), content: '归档前的第一条问题',
  })
  await waitForReply(msg1.message.id)
  const pageAfterFirst = await api<ThreadPage>(`/threads/${threadA.id}`, 200)
  const msg2 = await api<MessageResult>(`/threads/${threadA.id}/messages`, 201, {
    ...command(pageAfterFirst.thread.version), content: '归档前的第二条问题',
  })
  await waitForReply(msg2.message.id)

  assert.deepEqual((await api<Thread[]>('/threads', 200)).map(({ id }) => id), [threadA.id, threadB.id])
  assert.deepEqual((await api<Thread[]>('/threads?status=open', 200)).map(({ id }) => id), [threadA.id, threadB.id])
  assert.deepEqual(await api<Thread[]>('/threads?status=closed', 200), [])

  await api<{ error: string }>('/threads?status=archived', 400)
  await api<{ error: string }>('/threads?status=invalid', 400)
  await api<{ error: string }>('/threads?status=', 400)

  const latestA = await api<ThreadPage>(`/threads/${threadA.id}`, 200)
  const closedA = await api<Thread>(`/threads/${threadA.id}/close`, 200, command(latestA.thread.version))
  assert.equal(closedA.status, 'closed')
  assert.deepEqual((await api<Thread[]>('/threads', 200)).map(({ id }) => id), [threadB.id])
  assert.deepEqual((await api<Thread[]>('/threads?status=open', 200)).map(({ id }) => id), [threadB.id])
  const archivedOne = await api<Thread[]>('/threads?status=closed', 200)
  assert.deepEqual(archivedOne.map(({ id, status }) => [id, status]), [[threadA.id, 'closed']])
  assert.deepEqual(Schema.decodeUnknownSync(Thread)(archivedOne[0]), archivedOne[0])

  await new Promise((resolve) => setTimeout(resolve, 10))
  const closedB = await api<Thread>(`/threads/${threadB.id}/close`, 200, command(threadB.version))
  assert.equal(closedB.status, 'closed')
  assert.deepEqual(await api<Thread[]>('/threads', 200), [])
  assert.deepEqual((await api<Bootstrap>('/bootstrap', 200)).threads, [])
  const archivedAll = await api<Thread[]>('/threads?status=closed', 200)
  assert.deepEqual(archivedAll.map(({ id }) => id), [threadB.id, threadA.id])

  // Archived thread history remains readable and paginated, while writes are rejected with 409.
  const latestPage = Schema.decodeUnknownSync(ThreadPage)(await api<ThreadPage>(`/threads/${threadA.id}?limit=2`, 200))
  assert.equal(latestPage.thread.status, 'closed')
  assert.equal(latestPage.messages.length, 2)
  assert.ok(latestPage.nextBefore !== null)
  const olderPage = Schema.decodeUnknownSync(ThreadPage)(await api<ThreadPage>(`/threads/${threadA.id}?limit=2&before=${latestPage.nextBefore}`, 200))
  assert.equal(olderPage.messages.length, 2)
  assert.equal(olderPage.nextBefore, null)
  assert.deepEqual([...olderPage.messages, ...latestPage.messages].map(({ content }) => content), [
    '归档前的第一条问题',
    '旁聊回复：归档前的第一条问题',
    '归档前的第二条问题',
    '旁聊回复：归档前的第二条问题',
  ])

  await api<{ error: string }>(`/threads/${threadA.id}/messages`, 409, {
    ...command(closedA.version), content: '归档后不可发送消息',
  })
  await api<{ error: string }>(`/threads/${threadA.id}`, 409, {
    ...command(), title: '归档后不可改名',
  }, 'PATCH')
})
