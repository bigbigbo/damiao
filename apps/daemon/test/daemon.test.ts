import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  AgentEvent, Bootstrap, ClientRequestId, Decision, EventSeq, ImageAttachment, ThreadId, maxImageAttachmentBytes,
  type Command, type ConversationSearchResult, type CreateDecision, type LastSeen, type MessagePage, type MessageResult, type Thread, type ThreadPage,
} from '@damiao/contracts'
import { Effect, PubSub, Schema, Stream } from 'effect'
import { buildUserPrompt } from '../src/contexts/brain/infra.js'
import { checkThreadStatusChange, Conversation } from '../src/contexts/conversation/domain.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { EventPubSub } from '../src/platform/event-pubsub.js'
import { launchdPlist } from '../src/platform/launchd.js'
import { PluginHost } from '../src/platform/plugin-host.js'
import { SqliteStore, type Connection } from '../src/platform/sqlite-store.js'

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'damiao-test-'))
  const directory = join(root, 'state')
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  async function start() {
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = directory
    try {
      daemon = await startDaemon({ port: 0 })
    } finally {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    }
    const address = daemon.server.address()
    assert.ok(address && typeof address === 'object')
    assert.equal(address.address, '127.0.0.1')
    const url = `http://${address.address}:${address.port}/v1`
    const token = (await readFile(join(directory, 'token'), 'utf8')).trim()
    const headers = { Authorization: `Bearer ${token}` }
    async function json<Result>(route: string, status: number, body?: object) {
      const response = await fetch(`${url}${route}`, body ? {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      } : { headers, signal: AbortSignal.timeout(5000) })
      const result = await response.json() as Result
      assert.equal(response.status, status, JSON.stringify(result))
      return result
    }
    return {
      ...daemon, url, token, headers, json,
      run: daemon.runtime.runPromise,
      store: daemon.runtime.runSync(SqliteStore),
      plugins: daemon.runtime.runSync(PluginHost),
    }
  }
  return { directory, start }
}

function command(expectedVersion = 0): Command {
  return { clientRequestId: ClientRequestId.make(randomUUID()), expectedVersion }
}

const origin = EventSeq.make(0)

test('image attachments require auth, reject invalid uploads and send persisted paths in both conversations', async (context) => {
  const { directory, start } = await fixture(context)
  const { headers, json, url } = await start()
  const uploads = join(directory, 'uploads')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=', 'base64')
  function upload(bytes: Uint8Array<ArrayBufferLike>, mimeType: string, authenticated = true) {
    const form = new FormData()
    form.append('file', new Blob([Uint8Array.from(bytes)], { type: mimeType }), '../../unsafe name.png')
    return fetch(`${url}/attachments/images`, {
      method: 'POST', headers: authenticated ? headers : {}, body: form, signal: AbortSignal.timeout(5000),
    })
  }
  assert.equal((await upload(png, 'image/png', false)).status, 401)
  assert.equal((await upload(png, 'image/svg+xml')).status, 400)
  assert.equal((await upload(png, 'image/jpeg')).status, 400)
  assert.equal((await upload(Buffer.from('not an image'), 'image/png')).status, 400)
  assert.equal((await upload(new Uint8Array(), 'image/png')).status, 400)
  assert.equal((await upload(new Uint8Array(maxImageAttachmentBytes + 1), 'image/png')).status, 413)
  assert.equal((await upload(new Uint8Array(maxImageAttachmentBytes + 32 * 1024), 'image/png')).status, 413)
  await assert.rejects(stat(uploads), { code: 'ENOENT' })

  const response = await upload(png, 'image/png')
  assert.equal(response.status, 201)
  const attachment = Schema.decodeUnknownSync(ImageAttachment)(await response.json())
  assert.equal(attachment.size, png.length)
  assert.equal(attachment.mimeType, 'image/png')
  assert.match(attachment.filename, /^\d{8}-\d{6}-[a-f0-9]{12}\.png$/)
  assert.ok(isAbsolute(attachment.path))
  assert.equal(dirname(attachment.path), uploads)
  assert.deepEqual(await readdir(uploads), [attachment.filename])
  assert.deepEqual(await readFile(attachment.path), png)
  assert.equal((await stat(uploads)).mode & 0o777, 0o700)
  assert.equal((await stat(attachment.path)).mode & 0o777, 0o600)

  assert.equal((await json<MessageResult>('/messages', 201, { ...command(), content: attachment.path })).message.content, attachment.path)
  const side = await json<Thread>('/threads', 201, { ...command(), title: '图片旁聊' })
  const content = `请看图片\n${attachment.path}`
  const reply = await json<MessageResult>(`/threads/${side.id}/messages`, 201, { ...command(side.version), content })
  assert.equal(reply.message.content, content)
})

test('closes side chats idempotently, hides them from the open list and keeps their history', async (context) => {
  const { start } = await fixture(context)
  const { json, plugins, run } = await start()
  const side = await json<Thread>('/threads', 201, { ...command(), title: 'Side chat' })
  assert.deepEqual(await json('/threads', 200), [side])
  const posted = await json<MessageResult>(`/threads/${side.id}/messages`, 201, { ...command(side.version), content: 'Kept' })
  const cursor = (await json<Bootstrap>('/bootstrap', 200)).cursorSeq
  const route = `/threads/${side.id}/close`
  await json(route, 409, command(side.version))
  const close = command(posted.threadVersion!)
  const closed = await json<Thread>(route, 200, close)
  assert.deepEqual(await json(route, 200, close), closed)
  const [event] = await run(plugins.subscribe(cursor).pipe(Stream.take(1), Stream.runCollect))
  assert.deepEqual([event?.type, event?.entityId, event?.version], ['thread.closed', side.id, closed.version])
  assert.deepEqual(await json('/threads', 200), [])
  assert.deepEqual((await json<Bootstrap>('/bootstrap', 200)).threads, [])
  const page = await json<ThreadPage>(`/threads/${side.id}`, 200)
  assert.equal(page.thread.status, 'closed')
  assert.deepEqual(page.messages, [posted.message])
  await json(`/threads/${side.id}/messages`, 409, { ...command(closed.version), content: 'Rejected' })
  await json(route, 409, command(closed.version))
})

test('only a still-closed thread at the expected version can be reopened', () => {
  const closed: Thread = {
    id: ThreadId.make('closed-thread'), title: null, summary: null, status: 'closed',
    version: 3, updatedAt: '2026-12-01T00:00:00.000Z',
  }
  assert.throws(() => checkThreadStatusChange(closed, 2, 'open'), {
    _tag: 'ConflictError', message: 'Expected version 2, current version is 3',
  })
  assert.throws(() => checkThreadStatusChange({ ...closed, status: 'open' }, 3, 'open'), {
    _tag: 'ConflictError', message: 'Thread is already open',
  })
  assert.doesNotThrow(() => checkThreadStatusChange(closed, 3, 'open'))
})

test('reopen validates requests, publishes one SSE event and restores the same thread to open lists and search', async (context) => {
  const { start } = await fixture(context)
  const { headers, json, url } = await start()
  await json(`/threads/${randomUUID()}/reopen`, 404, command())
  const thread = await json<Thread>('/threads', 201, {
    ...command(), title: 'Release notes', contextSummary: 'Release context', openingMessage: 'Original release transcript',
  })
  const path = `/threads/${thread.id}`
  const close = command(thread.version)
  const closed = await json<Thread>(`${path}/close`, 200, close)
  const original = await json<ThreadPage>(path, 200)
  const search = () => json<ConversationSearchResult>('/conversations/search', 200, { query: 'release' })
  assert.deepEqual((await search()).hits.map(({ status, kind }) => [status, kind]).sort(), [
    ['closed', 'message'], ['closed', 'thread'],
  ])
  assert.deepEqual(await json('/threads?status=closed', 200), [closed])
  const before = (await json<Bootstrap>('/bootstrap', 200)).cursorSeq
  await json(`${path}/reopen`, 400, { clientRequestId: randomUUID() })
  await json(`${path}/reopen`, 409, command(thread.version))
  await json(`${path}/reopen`, 409, { ...close, expectedVersion: closed.version })

  const controller = new AbortController()
  context.after(() => controller.abort())
  const response = await fetch(`${url}/events/stream?after=${before}`, {
    headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
  })
  assert.equal(response.status, 200)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  const input = command(closed.version)
  const reopened = await json<Thread>(`${path}/reopen`, 200, input)
  let data: string | undefined
  let buffer = ''
  try {
    while (!data) {
      const { done, value } = await reader.read()
      assert.equal(done, false)
      buffer += value
      data = /^data: (.+)\r?\n/m.exec(buffer)?.[1]
    }
  } finally {
    await reader.cancel()
  }
  const event = Schema.decodeUnknownSync(AgentEvent)(JSON.parse(data))
  assert.deepEqual(event, {
    seq: before + 1, type: 'thread.reopened', entityId: thread.id,
    version: closed.version + 1, createdAt: reopened.updatedAt, summary: {},
  })
  assert.deepEqual(reopened, { ...closed, status: 'open', version: closed.version + 1, updatedAt: event.createdAt })
  assert.deepEqual(await json(`${path}/reopen`, 200, input), reopened)
  await json(`${path}/reopen`, 409, command(reopened.version))
  assert.deepEqual(await json('/threads?status=open', 200), [reopened])
  assert.deepEqual(await json('/threads?status=closed', 200), [])
  assert.deepEqual(await json(path, 200), { ...original, thread: reopened })
  const boot = await json<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(boot.threads, [reopened])
  assert.equal(boot.cursorSeq, event.seq)

  const rename = await fetch(url + path, {
    method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...command(), title: 'Release decisions' }),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(rename.status, 200)
  await rename.json()
  assert.deepEqual((await search()).hits.map(({ kind, title, status }) => [kind, title, status]).sort(), [
    ['message', 'Release decisions', 'open'], ['thread', 'Release decisions', 'open'],
  ])
})

test('validates and normalizes quotes in both streams and uses the full original with excerpt fallback', async (context) => {
  const { start } = await fixture(context)
  const { json, run, store } = await start()
  const original = `${'完整消息内容 '.repeat(90)}\n结尾细节不在摘录里`
  const { message: first } = await json<MessageResult>('/messages', 201, { ...command(), role: 'assistant', content: original })
  const candidate = { kind: 'quote', messageId: first.id, role: 'user', excerpt: 'Untrusted client excerpt' }
  const { message: reply } = await json<MessageResult>('/messages', 201, {
    ...command(), content: '继续上面的方案', refs: [candidate],
  })
  const savedQuote = reply.refs[0] as { role: string; excerpt: string }
  assert.equal(savedQuote.role, 'assistant')
  assert.match(savedQuote.excerpt, /^完整消息内容/)
  assert.doesNotMatch(savedQuote.excerpt, /结尾细节/)
  assert.equal(reply.refs.length, 1)
  const brainContext = () => run(Conversation.use((service) => service.brainContext(reply.id)))
  const turn = await brainContext()
  assert.deepEqual(turn.quotedMessage, { role: 'assistant', content: original })
  assert.match(buildUserPrompt(turn), /结尾细节不在摘录里[\s\S]*Current user message:\n继续上面的方案$/)
  assert.equal(turn.message.content, '继续上面的方案')
  await json('/messages', 400, { ...command(), content: 'Invalid', refs: [candidate, candidate] })
  await json('/messages', 400, { ...command(), content: 'Invalid', refs: [{ ...candidate, role: 'system' }] })
  await json('/messages', 400, { ...command(), content: 'Invalid', refs: [{ ...candidate, decisionId: 'fixture-decision' }] })
  await json('/messages', 400, { ...command(), content: 'Invalid', refs: [{ kind: 'profile_update', decisionId: 'fixture-decision' }] })
  const side = await json<Thread>('/threads', 201, command())
  const route = `/threads/${side.id}/messages`
  await json(route, 400, { ...command(side.version), content: 'Cross-stream', refs: [candidate] })
  await json(route, 400, { ...command(side.version), content: 'Invalid ref', refs: [{ ...candidate, decisionId: 'fixture-decision' }] })
  const posted = await json<MessageResult>(route, 201, { ...command(side.version), content: '原旁聊消息' })
  const sideReply = await json<MessageResult>(route, 201, {
    ...command(posted.threadVersion!), content: '旁聊引用', refs: [{ ...candidate, messageId: posted.message.id }],
  })
  assert.deepEqual(sideReply.message.refs, [{ kind: 'quote', messageId: posted.message.id, role: 'user', excerpt: '原旁聊消息' }])
  await run(store.write(({ db }) => db.prepare('DELETE FROM messages WHERE id = ?').run(first.id)))
  assert.deepEqual((await brainContext()).quotedMessage, { role: 'assistant', content: savedQuote.excerpt })
})

test('loopback daemon initializes private state, persists credentials and rejects unauthenticated REST and SSE', async (context) => {
  const { directory, start } = await fixture(context)
  const daemon = await start()
  assert.equal((await stat(join(directory, 'token'))).mode & 0o777, 0o600)
  assert.match(daemon.token, /^[a-f0-9]{64}$/)

  for (const route of ['/bootstrap', '/events/stream?after=0']) {
    for (const headers of [new Headers(), new Headers({ Authorization: `Bearer ${'0'.repeat(64)}` })]) {
      const response = await fetch(`${daemon.url}${route}`, { headers, signal: AbortSignal.timeout(5000) })
      assert.equal(response.status, 401)
      assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer')
      assert.deepEqual(await response.json(), { error: 'Unauthorized' })
    }
  }

  await daemon.stop()
  const restarted = await start()
  assert.equal(restarted.token, daemon.token)
  assert.equal((await restarted.json<Bootstrap>('/bootstrap', 200)).cursorSeq, 0)
})

test('core tables use WAL and foreign keys, and store transactions publish only committed events', async (context) => {
  const { start } = await fixture(context)
  const { store, plugins, run } = await start()
  await run(store.read((db) => {
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
    const tables = db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map(({ name }) => name)
    assert.deepEqual(tables, [
      'ambient_fragments', 'ambient_fragments_fts', 'ambient_fragments_fts_config',
      'ambient_fragments_fts_data', 'ambient_fragments_fts_docsize', 'ambient_fragments_fts_idx',
      'background_token_usage', 'client_requests', 'client_state', 'decision_execution_requests', 'decision_executions',
      'decision_runs', 'decisions', 'deliveries', 'events', 'evidence',
      'focus', 'habits', 'herdr_events', 'herdr_sessions', 'herdr_workers',
      'legacy_focus_reminders', 'loop_continuations', 'loop_objects', 'loops', 'messages', 'messages_fts',
      'messages_fts_config', 'messages_fts_data', 'messages_fts_docsize', 'messages_fts_idx', 'onboarding_state',
      'proactive_activity_days', 'proactive_checkpoint', 'proactive_decision_logs', 'proactive_deferred',
      'proactive_facts', 'proactive_notifications', 'proactive_preferences', 'proactive_presence',
      'proactive_rechecks', 'proactive_token_usage', 'schedule_runs', 'schedules', 'threads', 'threads_fts',
      'threads_fts_config', 'threads_fts_content', 'threads_fts_data', 'threads_fts_docsize', 'threads_fts_idx', 'todos', 'touches',
      'turn_action_receipts', 'world_fact_candidates', 'world_facts',
    ])
  }))
  const capability = () => 'value'
  await run(plugins.register('test.read', capability))
  assert.equal(await run(plugins.get('test.read')), capability)
  await assert.rejects(run(plugins.register('test.read', capability)), { _tag: 'ConflictError' })
  const event = { type: 'test.changed', entityId: 'test', version: 1, summary: null }
  await run(Effect.scoped(Effect.gen(function* () {
    const changes = yield* PubSub.subscribe(yield* EventPubSub)
    yield* Effect.promise(() => assert.rejects(run(store.write(({ db, appendEvent }) => {
      appendEvent(event)
      db.prepare(`
        INSERT INTO decisions (id, thread_id, kind, proposal_json, created_at)
        VALUES ('bad', 'missing', 'app_enable', '{}', 'now')
      `).run()
    })), /FOREIGN KEY/))
    assert.deepEqual(yield* PubSub.takeUpTo(changes, 1), [])
    yield* Effect.promise(() => assert.rejects(run(store.write(async ({ appendEvent }) => {
      appendEvent(event)
    })), /promise/i))
    assert.deepEqual(yield* store.eventsAfter(origin), [])
    assert.deepEqual(yield* PubSub.takeUpTo(changes, 1), [])

    const saved = yield* plugins.broadcast(event)
    assert.equal((yield* PubSub.takeUpTo(changes, 1)).length, 1)
    assert.deepEqual(yield* plugins.subscribe(origin).pipe(Stream.take(1), Stream.runCollect), [saved])
  })))
})

test('bootstrap returns a consistent timeline and brief, and acknowledging it keeps pending decisions', async (context) => {
  const { start } = await fixture(context)
  const { json, plugins, run } = await start()
  const first = await json<MessageResult>('/messages', 201, { ...command(), content: 'First' })
  const note = {
    ...command(), role: 'assistant', content: 'Status note',
  }
  const [created, retried] = await Promise.all([
    json<MessageResult>('/messages', 201, note),
    json<MessageResult>('/messages', 201, note),
  ])
  assert.deepEqual(retried, created)
  await json('/messages', 409, { ...note, content: 'Changed request' })
  await json('/messages', 409, { ...note, extra: true })
  await json('/messages', 409, { ...command(1), content: 'Invalid initial version' })
  await json('/messages', 400, { clientRequestId: 'missing-version', content: 'Invalid command' })
  await json('/messages?limit=101', 400)
  await json('/messages?before=1e2', 400)
  await json('/threads/missing', 404)
  await json('/threads', 409, command(1))
  await json('/threads', 400, { ...command(), title: ' ' })
  const thread = await json<Thread>('/threads', 201, { ...command(), title: 'Review plan' })
  const reply = { ...command(thread.version), content: 'Looks good' }
  const result = await json<MessageResult>(`/threads/${thread.id}/messages`, 201, reply)
  assert.equal(result.threadVersion, 2)
  assert.equal(result.message.threadId, thread.id)
  assert.deepEqual(await json(`/threads/${thread.id}/messages`, 201, reply), result)
  await json(`/threads/${thread.id}/messages`, 409, { ...command(thread.version), content: 'Stale copy' })
  const threadView = await json<ThreadPage>(`/threads/${thread.id}`, 200)
  assert.equal(threadView.thread.version, 2)
  assert.deepEqual(threadView.messages, [result.message])
  const propose = (input: CreateDecision) => run(Conversation.use((service) => service.propose(input)))
  const decision = await propose({
    ...command(), kind: 'app_enable', proposal: { appId: 'todo', version: 'v1' }, threadId: thread.id,
  })
  const otherDecision = await propose({ ...command(), kind: 'external_write', proposal: { target: 'github:acme/web#1' } })
  for (const type of ['action.queued', 'commitment.completed', 'brain.model_updated']) {
    await run(plugins.broadcast({ type, entityId: 'internal-1', version: 1, summary: { summary: 'Internal only' } }))
  }
  const alert = await run(plugins.broadcast({
    type: 'app.alert',
    entityId: 'pr-radar',
    version: 1,
    summary: { preview: 'PR 盯盘发现 CI 失败 1 个' },
  }))

  const snapshot = await json<Bootstrap>('/bootstrap?limit=1', 200)
  assert.deepEqual(Schema.decodeUnknownSync(Bootstrap)(snapshot), snapshot)
  assert.equal(snapshot.cursorSeq, alert.seq)
  assert.deepEqual(snapshot.lastSeen, { userLastSeenSeq: 0, version: 0 })
  assert.deepEqual(snapshot.messages, [created.message])
  assert.deepEqual(snapshot.threads, [threadView.thread])
  assert.deepEqual(snapshot.enabledMiniApps, [])
  assert.deepEqual(snapshot.brief.map(({ count, latest, category, appId }) => [latest.type, count, latest.seq, category, appId]), [
    ['app.alert', 1, alert.seq, 'mini_app', 'pr-radar'],
  ])
  assert.deepEqual(new Set(snapshot.pendingDecisions.map(({ id }) => id)), new Set([decision.id, otherDecision.id]))
  assert.deepEqual(await json('/bootstrap?limit=1', 200), snapshot)
  const previous = await json<MessagePage>(`/messages?before=${snapshot.nextBefore}&limit=1`, 200)
  assert.deepEqual(previous, { messages: [first.message], nextBefore: null, readReceipts: [] })

  await json<MessageResult>('/messages', 201, { ...command(), content: 'Came in after rendering' })
  const laterBriefEvent = await run(plugins.broadcast({
    type: 'app.briefing',
    entityId: 'pr-radar',
    version: 1,
    summary: { preview: 'PR 盯盘新增待审阅 1 个' },
  }))
  const seen = { ...command(snapshot.lastSeen.version), seq: snapshot.cursorSeq }
  assert.deepEqual(await json<LastSeen>('/client-state/last-seen', 200, seen), {
    userLastSeenSeq: snapshot.cursorSeq, version: 1,
  })
  const remaining = await json<Bootstrap>('/bootstrap', 200)
  assert.deepEqual(remaining.brief.map(({ latest }) => latest.seq), [laterBriefEvent.seq])
  await json('/client-state/last-seen', 409, { ...command(0), seq: remaining.cursorSeq })
  await json('/client-state/last-seen', 409, { ...command(1), seq: remaining.cursorSeq + 1 })
  await json('/client-state/last-seen', 409, { ...command(1), seq: 0 })
  const lastAck = { ...command(remaining.lastSeen.version), seq: remaining.cursorSeq }
  assert.deepEqual(await json('/client-state/last-seen', 200, lastAck), await json('/client-state/last-seen', 200, lastAck))
  const final = await json<Bootstrap>('/bootstrap', 200)
  assert.equal(final.cursorSeq, remaining.cursorSeq)
  assert.deepEqual(final.brief, [])
  assert.deepEqual(final.pendingDecisions, snapshot.pendingDecisions)
})

test('decision answers serialize concurrent approvals, persist retries and refuse to approve an expired decision', async (context) => {
  const { start } = await fixture(context)
  const { store, run, json, stop, url, headers } = await start()
  const input = {
    ...command(), kind: 'external_write' as const, proposal: { title: 'Post comment', target: 'github:acme/web#1' },
  }
  const decision = await run(Conversation.use((service) => service.propose(input)))
  assert.deepEqual(Schema.decodeUnknownSync(Decision)(decision), decision)
  assert.deepEqual(await json('/decisions', 200), [decision])
  const answerRoute = `/decisions/${decision.id}/answer`
  await json(answerRoute, 400, { ...command(decision.version), status: 'superseded' })
  const answers = [
    { ...command(decision.version), status: 'approved', answer: 'A' },
    { ...command(decision.version), status: 'approved', answer: 'B' },
  ]
  const outcomes = await Promise.all(answers.map(async (body) => {
    const response = await fetch(url + answerRoute, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, result: await response.json(), body }
  }))
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [200, 409])
  const approved = outcomes.find(({ status }) => status === 200)!
  const answered = Schema.decodeUnknownSync(Decision)(approved.result)
  assert.equal(answered.version, 2)
  assert.equal(answered.status, 'approved')
  assert.equal(answered.answer, approved.body.answer)
  assert.deepEqual(await json(answerRoute, 200, approved.body), answered)
  await json(answerRoute, 409, { ...command(2), status: 'approved' })
  assert.deepEqual(await json('/decisions', 200), [])
  assert.deepEqual(await json(`/decisions/${decision.id}`, 200), approved.result)
  await json('/decisions/missing', 404)
  assert.deepEqual((await run(store.eventsAfter(origin))).map(({ type }) => type), ['decision.created', 'decision.answered'])

  const expired = await run(Conversation.use((service) => service.propose({
    ...command(), kind: 'app_enable', proposal: {}, expiresAt: '2000-01-01T00:00:00Z',
  })))
  await json(`/decisions/${expired.id}/answer`, 409, { ...command(expired.version), status: 'approved' })
  assert.equal((await json<Decision>(`/decisions/${expired.id}`, 200)).status, 'pending')
  assert.equal((await json<Decision>(`/decisions/${expired.id}/answer`, 200, {
    ...command(expired.version), status: 'rejected', answer: 'Outdated',
  })).status, 'rejected')

  await stop()
  const restarted = await start()
  assert.deepEqual(await restarted.json(answerRoute, 200, approved.body), approved.result)
  assert.deepEqual(await restarted.run(Conversation.use((service) => service.propose({
    ...input, proposal: { target: 'github:acme/web#1', title: 'Post comment' },
  }))), decision)
  assert.equal((await restarted.run(restarted.store.eventsAfter(origin))).length, 4)
})

async function connectEvents(context: TestContext, url: string, headers: Record<string, string>) {
  const controller = new AbortController()
  const close = () => controller.abort()
  context.after(close)
  const response = await fetch(url, { headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Content-Type') ?? '', /text\/event-stream/)
  assert.ok(response.body)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''

  async function next() {
    while (true) {
      const boundary = buffer.indexOf('\n\n')
      if (boundary === -1) {
        const chunk = await reader.read()
        assert.equal(chunk.done, false, 'The SSE connection closed before the next event')
        buffer += chunk.value
        continue
      }
      const frame = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      if (frame.startsWith(':')) continue
      const lines = frame.split('\n')
      const id = lines.find((line) => line.startsWith('id: '))?.slice(4)
      const data = lines.find((line) => line.startsWith('data: '))?.slice(6)
      assert.ok(id && data)
      const event = Schema.decodeUnknownSync(AgentEvent)(JSON.parse(data))
      assert.equal(Number(id), event.seq)
      return event
    }
  }
  return { next, close }
}

test('SSE catches up across reconnect and daemon restart, then switches to live events in sequence', async (context) => {
  const { start } = await fixture(context)
  const daemon = await start()
  const initial = await daemon.json<Bootstrap>('/bootstrap', 200)
  const streamPath = `${daemon.url}/events/stream`
  const initialStream = await connectEvents(context, `${streamPath}?after=${initial.cursorSeq}`, daemon.headers)
  const first = await daemon.json<MessageResult>('/messages', 201, { ...command(), content: 'Live' })
  assert.equal((await initialStream.next()).seq, first.message.seq)
  initialStream.close()
  const missed = await daemon.run(daemon.store.write(({ appendEvent }) => Array.from({ length: 105 }, () =>
    appendEvent({ type: 'test.missed', entityId: 'test', version: 1, summary: null }))))
  await daemon.stop()

  const restarted = await start()
  const url = `${restarted.url}/events/stream?after=${first.message.seq}`
  const replay = await connectEvents(context, url, restarted.headers)
  const skipped = await replay.next()
  assert.equal(skipped.type, 'onboarding.updated')
  assert.equal(skipped.seq, first.message.seq + 1)
  assert.deepEqual(await replay.next(), missed[0])
  const duringReplay = await restarted.run(restarted.plugins.broadcast({
    type: 'test.duringReplay', entityId: 'test', version: 1, summary: null,
  }))
  for (const event of missed.slice(1)) assert.deepEqual(await replay.next(), event)
  assert.deepEqual(await replay.next(), duringReplay)
  const live = await restarted.run(restarted.plugins.broadcast({ type: 'test.live', entityId: 'test', version: 1, summary: null }))
  assert.deepEqual(await replay.next(), live)
  replay.close()

  const resumed = await connectEvents(context, url, {
    ...restarted.headers, 'Last-Event-ID': String(live.seq),
  })
  const afterResume = await restarted.json<MessageResult>('/messages', 201, { ...command(), content: 'Resumed' })
  assert.equal((await resumed.next()).seq, afterResume.message.seq)
  resumed.close()
})

test('SSE rejects cursors outside retained history before opening a stream', async (context) => {
  const { start } = await fixture(context)
  const { store, plugins, headers, json, url, run } = await start()
  const route = '/events/stream'
  const beyondEmptyHistory = await json<{ error: string }>(`${route}?after=1`, 409)
  assert.match(beyondEmptyHistory.error, /\/v1\/bootstrap/)

  const event = { type: 'test.retained', entityId: 'test', version: 1, summary: null }
  const trimmed = await run(plugins.broadcast(event))
  await run(plugins.broadcast(event))
  const retained = await run(plugins.broadcast(event))
  await run(store.write(({ db }) => db.prepare('DELETE FROM events WHERE seq < ?').run(retained.seq)))

  for (const stale of [0, trimmed.seq]) {
    const tooOld = await json<{ error: string }>(`${route}?after=${stale}`, 409)
    assert.match(tooOld.error, /\/v1\/bootstrap/)
  }
  const tooNew = await json<{ error: string }>(`${route}?after=${retained.seq + 1}`, 409)
  assert.match(tooNew.error, /\/v1\/bootstrap/)

  const replayRetained = await connectEvents(context, `${url}${route}?after=${retained.seq - 1}`, headers)
  assert.deepEqual(await replayRetained.next(), retained)
  replayRetained.close()

  const liveFromHead = await connectEvents(context, `${url}${route}`, headers)
  const nextLive = await run(plugins.broadcast(event))
  assert.deepEqual(await liveFromHead.next(), nextLive)
  liveFromHead.close()
})

test('stopping the managed daemon closes an active SSE connection and its SQLite connection', async (context) => {
  const { start } = await fixture(context)
  const daemon = await start()
  const db: Connection = await daemon.run(daemon.store.read((connection) => connection))
  const response = await fetch(`${daemon.url}/events/stream`, { headers: daemon.headers, signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200)
  assert.ok(response.body)
  const reader = response.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), ': connected\n\n')
  const pendingRead = reader.read()
  const closed = pendingRead.then(({ done }) => done, () => true)
  const started = performance.now()
  await Promise.all([daemon.stop(), daemon.stop()])
  const elapsed = performance.now() - started
  assert.ok(elapsed < 1000, `Shutdown took ${elapsed.toFixed(1)} ms`)
  assert.equal(await closed, true)
  assert.equal(daemon.server.listening, false)
  assert.equal(db.open, false)
  context.diagnostic(`Managed shutdown with active SSE took ${elapsed.toFixed(1)} ms`)
})

test('launchd plist describes an absolute executable and escapes project and state paths', () => {
  const plist = launchdPlist('/project & source', '/usr/local/bin/node', '/state <test>')
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>/)
  assert.match(plist, /<string>\/project &amp; source\/src\/edge\/main\.ts<\/string>/)
  assert.match(plist, /<key>DAMIAO_DIR<\/key>\s*<string>\/state &lt;test&gt;<\/string>/)
})
