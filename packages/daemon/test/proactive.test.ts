import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProactiveFeedPage, ProactiveState } from '@damiao/contracts'
import { Effect, Layer, Schema } from 'effect'
import { BrainInference, type BrainTool } from '../src/contexts/brain/domain.js'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { DaemonConfig } from '../src/platform/config.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

async function fixture(t: TestContext, options: Parameters<typeof startTestDaemon>[0] = {}, prepare?: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'damiao-proactive-'))
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined
  t.after(async () => { await daemon?.stop(); await rm(home, { recursive: true, force: true }) })
  await prepare?.(home)
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = home
  try { daemon = await startTestDaemon({ port: 0, ...options }) } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}/v1`
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  async function api<T = unknown>(path: string, status = 200, method = 'GET', body?: object): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5_000),
    })
    assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`)
    return response.json() as Promise<T>
  }
  return {
    home, api, runtime: daemon.runtime,
    store: daemon.runtime.runSync(SqliteStore),
    state: async () => Schema.decodeUnknownSync(ProactiveState)(await api('/proactive/state')),
    feeds: async (query = '') => Schema.decodeUnknownSync(ProactiveFeedPage)(await api(`/proactive/feeds${query}`)),
  }
}

async function eventually(predicate: () => boolean | Promise<boolean>) {
  for (let attempts = 0; attempts < 120; attempts++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail('Timed out waiting for fixture state')
}

test('manual state is single-write, versioned and projected without a visible message', async (t) => {
  const { api, state, home, store, runtime } = await fixture(t)
  const readFocus = () => readFile(join(home, 'memory', 'FOCUS.md'), 'utf8')
  await api('/proactive/todos', 201, 'POST', { title: 'Review PR 2386', completionCondition: 'review delivered' })
  await api('/proactive/todos', 201, 'POST', { title: 'Prepare release', reportRequired: true })
  const { todos } = await state()
  const review = todos.find(({ title }) => title === 'Review PR 2386')!
  const release = todos.find(({ title }) => title === 'Prepare release')!
  assert.equal(review.origin, 'explicit')
  assert.equal(review.completion, 'manual')
  assert.notEqual(review.subject, release.subject)
  await api('/proactive/focus', 200, 'PUT', { todoId: review.id })
  assert.match(await readFocus(), /## 正在办\n\nReview PR 2386/)
  const original = (await state()).focus
  await api('/proactive/focus', 200, 'PUT', { todoId: review.id })
  assert.deepEqual((await state()).focus, original)
  await api(`/proactive/todos/${review.id}`, 409, 'PATCH', { version: review.version + 1, state: 'done' })
  await api(`/proactive/todos/${release.id}`, 400, 'PATCH', { version: release.version, state: 'faded' })
  await api(`/proactive/todos/${review.id}`, 200, 'PATCH', { version: review.version, state: 'done' })
  assert.equal((await state()).focus, null)
  assert.match(await readFocus(), /## 已关闭[^\n]*\n\n- .*Review PR 2386：已完成/)
  const fact = await api<{ id: string; version: number; expiresAt: string }>('/proactive/facts', 200, 'POST', {
    factKey: 'release', summary: '发布时间提前', impact: 'global',
  })
  await api('/proactive/facts', 200, 'POST', { factKey: 'release', summary: '发布时间提前', impact: 'global' })
  assert.equal((await state()).facts[0]?.expiresAt, fact.expiresAt)
  await api(`/proactive/facts/${fact.id}`, 200, 'PATCH', { summary: '发布改期至明天' })
  assert.equal((await state()).facts[0]?.version, fact.version + 1)
  await api(`/proactive/facts/${fact.id}/dismiss`, 200, 'POST')
  assert.deepEqual((await state()).facts, [])
  assert.deepEqual(await runtime.runPromise(store.read((db) => [
    db.prepare('SELECT COUNT(*) FROM loops').pluck().get(),
    db.prepare('SELECT COUNT(*) FROM messages').pluck().get(),
    db.prepare("SELECT COUNT(*) FROM events WHERE type = 'message.created'").pluck().get(),
    db.prepare('SELECT COUNT(*) FROM deliveries').pluck().get(),
  ])), [0, 0, 0, 0])
})

test('Feed snapshots page through authorized recent text, including old baselines after focus changes', async (t) => {
  let asOf = Date.now() + 10_000
  const app = await fixture(t, { proactiveClock: () => new Date(asOf) })
  assert.deepEqual((await app.api<{ items: unknown[] }>('/sensors')).items, [])
  const { sensorRuntime } = await app.runtime.runPromise(AmbientContextService)
  let run = 0
  sensorRuntime.register({
    id: 'release-wire', name: 'Release Wire', description: 'fixture', mode: 'pull', connectorId: null, configSchema: [],
    async poll() {
      run += 1
      return {
        events: [{
          source: 'release-wire', objectId: `notice:${run}`, threadId: run === 1 ? 'yesterday' : 'today',
          sender: run === 1 ? 'CI Bot' : 'On Call',
          observedAt: new Date(asOf - (run === 1 ? 24 * 3_600_000 : 60_000)).toISOString(),
          observation: run === 1 ? '灰度只接受新签名' : '午前发布',
        }],
        nextCursor: { run }, baselineEstablished: true,
      }
    },
  })
  await app.api('/sensors/release-wire', 200, 'PATCH', { enabled: true })
  await app.api('/sensors/release-wire/run', 200, 'POST', {})
  await app.api('/sensors/release-wire/run', 200, 'POST', {})
  const current = await app.feeds('?limit=1')
  assert.equal(current.feeds[0]?.content, '午前发布')
  assert.equal(current.feeds[0]?.baseline, false)
  assert.ok(current.nextBefore)
  await app.api('/sensors/release-wire', 200, 'PATCH', { intervalSec: 120 })
  assert.deepEqual((await app.feeds()).feeds.map(({ content }) => content), ['午前发布', '灰度只接受新签名'])
  await app.api('/proactive/focus', 200, 'PUT', { label: '灰度环境' })
  const earlier = await app.feeds(`?before=${current.nextBefore}`)
  assert.equal(earlier.feeds[0]?.content, '灰度只接受新签名')
  assert.equal(earlier.feeds[0]?.baseline, true)
  await app.api('/proactive/preferences', 200, 'PUT', { excludedSources: ['sender:release-wire:ci%20bot'] })
  assert.deepEqual((await app.feeds()).feeds.map(({ content }) => content), ['午前发布'])
  await app.api('/proactive/preferences', 200, 'PUT', { excludedSources: ['release-wire:today'] })
  assert.deepEqual((await app.feeds()).feeds.map(({ content }) => content), ['灰度只接受新签名'])
  await app.api('/proactive/preferences', 200, 'PUT', { excludedSources: ['release-wire'] })
  assert.deepEqual((await app.feeds()).feeds, [])
  await app.api('/proactive/preferences', 200, 'PUT', { excludedSources: [] })
  asOf += 25 * 3_600_000
  assert.deepEqual((await app.feeds()).feeds.map(({ content }) => content), ['午前发布'])
  await app.api('/sensors/release-wire', 200, 'PATCH', { enabled: false })
  assert.deepEqual((await app.feeds()).feeds, [])
})

test('a completed review saves one ordinary reply and tools never produce capsules or follow-ups', async (t) => {
  let tools: readonly BrainTool[] = []
  const app = await fixture(t, {
    inference: Layer.succeed(BrainInference, {
      infer: (request) => Effect.promise(async () => {
        if (request.disableAllTools) return '{"promotions":[],"archives":[]}'
        tools = request.tools
        await tools.find(({ name }) => name === 'todo')!.execute({ action: 'add', title: 'Review PR 2386' })
        return '已交付 PR #2386 的 review。'
      }),
    }),
    memoryClock: { intervalMs: 20 },
  })
  const { message } = await app.api<{ message: { id: string } }>('/messages', 201, 'POST', {
    clientRequestId: 'regression-2386', expectedVersion: 0, content: '评审 PR #2386',
  })
  const replies = () => app.runtime.runPromise(app.store.read((db) =>
    db.prepare("SELECT content, refs_json AS refs FROM messages WHERE role = 'assistant'").all()))
  await eventually(async () => (await replies()).length > 0)
  await assert.rejects(() => tools.find(({ name }) => name === 'todo')!.execute({ action: 'add', title: 'late result' }))
  await app.api('/attention/touches/old/react', 410, 'POST', {})
  await app.api('/attention/touches/old/expose', 410, 'POST', {})
  assert.deepEqual(await replies(), [{
    content: '已交付 PR #2386 的 review。', refs: JSON.stringify([{ kind: 'reply_to', messageId: message.id }]),
  }])
  assert.deepEqual((await app.state()).todos.map(({ title }) => title), ['Review PR 2386'])
})

test('unprojected legacy markdown is preserved, imported once and never becomes the current Focus', async (t) => {
  const markdown = '# 目标与在跟的事\n\n## 目标\n\n- 发布安全\n\n## 在跟的事\n\n### [F-3] 核对发布步骤\n- 在等谁：用户\n\n## 已关闭\n'
  const app = await fixture(t, {}, async (home) => {
    await mkdir(join(home, 'memory'))
    await writeFile(join(home, 'memory', 'FOCUS.md'), markdown)
  })
  const state = await app.state()
  assert.equal(state.focus, null)
  assert.deepEqual(state.todos.map(({ legacyRef, title }) => [legacyRef, title]), [['F-3', '核对发布步骤']])
  assert.equal(await readFile(join(app.home, 'memory', 'FOCUS.md.before-proactive-v25'), 'utf8'), markdown)
  assert.match(await readFile(join(app.home, 'memory', 'GOALS.md'), 'utf8'), /发布安全/)
})
