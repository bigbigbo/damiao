import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { Bootstrap, type AgentEvent, type Decision } from '@damiao/contracts'
import { Effect, Layer, ManagedRuntime, Schema } from 'effect'
import { buildSandboxedSrcDoc, parseBridgeMessage, MINI_APP_BRIDGE_CHANNEL } from '../../web/src/services/mini-app-sandbox.js'
import { makeAmbientContextLayer } from '../src/contexts/connectors/index.js'
import { ConversationSqlite } from '../src/contexts/conversation/infra.js'
import {
  collectMiniAppBriefing, createPrRadarBundle, GithubReadPluginLayer, installValidatedMiniAppBundle,
  makeMiniAppLayer, MiniAppHost, prRadarBundleChecks, validateMiniAppBundle,
} from '../src/contexts/mini-app/index.js'
import { createGateway } from '../src/edge/gateway.js'
import { CommandError, CommandRunner, type CommandRequest } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { EventPubSub } from '../src/platform/event-pubsub.js'
import { PluginHost } from '../src/platform/plugin-host.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

const command = (expectedVersion = 0) => ({ clientRequestId: randomUUID(), expectedVersion })
const bootstrap = Schema.decodeUnknownSync(Bootstrap)

function pr(number: number, state: string, options: { review?: boolean; draft?: boolean } = {}) {
  return {
    number,
    title: `Update navigation ${number}`,
    url: `https://github.com/acme/frontend/pull/${number}`,
    updatedAt: '2026-11-21T01:00:00Z',
    isDraft: options.draft ?? false,
    reviewDecision: options.review ? 'REVIEW_REQUIRED' : 'APPROVED',
    reviewRequests: { nodes: options.review ? [
      { requestedReviewer: { login: 'alice' } }, { requestedReviewer: { combinedSlug: 'acme/web' } },
    ] : [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] },
  }
}

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'damiao-fixture-'))
  const cleanups: (() => Promise<void>)[] = []
  context.after(async () => {
    try {
      for (const stop of cleanups) await stop()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  const rows = new Map<string, ReturnType<typeof pr>[]>([
    ['acme/frontend', [pr(42, 'FAILURE', { review: true }), pr(43, 'PENDING', { draft: true })]],
    ['acme/mobile', [pr(51, 'SUCCESS')]],
  ])
  const reads: CommandRequest[] = []
  let failingRepo: string | undefined

  const runner = Layer.succeed(CommandRunner, {
    run(request) {
      reads.push(request)
      assert.equal(request.command, 'gh')
      assert.deepEqual(request.args.slice(0, 6), ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp'])
      assert.match(request.args[7]!, /^query=\s*query\b/)
      assert.match(request.args[7]!, /states: OPEN/)
      const repo = `${request.args[9]?.slice('owner='.length)}/${request.args[11]?.slice('repo='.length)}`
      if (repo === failingRepo) return Effect.fail(new CommandError({
        ...request, message: 'Unavailable', code: null, exitCode: 1, stdout: '', stderr: '',
      }))
      const page = (nodes: ReturnType<typeof pr>[]) => ({ data: { repository: { pullRequests: { nodes } } } })
      const repoRows = rows.get(repo) ?? []
      const pages = repoRows.length ? repoRows.map((row) => page([row])) : [page([])]
      return Effect.succeed({ stdout: JSON.stringify(pages), stderr: '' })
    },
  })
  async function start() {
    const storage = SqliteStore.withConfigLock.pipe(Layer.provideMerge(Layer.merge(
      DaemonConfig.layer, EventPubSub.layer,
    )))
    const base = Layer.merge(ConversationSqlite, PluginHost.layer).pipe(Layer.provideMerge(storage))
    const runtime = ManagedRuntime.make(Layer.mergeAll(
      makeMiniAppLayer({ autoRefresh: false }).pipe(Layer.provide(GithubReadPluginLayer)),
      makeAmbientContextLayer({ autoPoll: false }),
    ).pipe(Layer.provideMerge(runner), Layer.provideMerge(base)))
    let stopped = false
    const stop = async () => {
      if (stopped) return
      stopped = true
      await runtime.dispose()
    }
    cleanups.push(stop)
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = directory
    try {
      await runtime.runPromise(DaemonConfig)
    } finally {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    }
    const configuration = await runtime.runPromise(DaemonConfig)
    const host = await runtime.runPromise(MiniAppHost)
    const store = await runtime.runPromise(SqliteStore)
    const gateway = createGateway(runtime, configuration.token)

    async function fetch(path: string, method = 'GET', body?: unknown) {
      return gateway.fetch(new Request(`http://127.0.0.1/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${configuration.token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }))
    }
    async function request<Result = unknown>(path: string, status = 200, method = 'GET', body?: unknown) {
      const response = await fetch(path, method, body)
      const payload = await response.json() as Result
      assert.equal(response.status, status, JSON.stringify(payload))
      return payload
    }
    return {
      fetch, request, stop, host,
      collect: () => runtime.runPromise(collectMiniAppBriefing(host, store)),
      install: (version = 'v1') => runtime.runPromise(installValidatedMiniAppBundle(host, createPrRadarBundle(version), prRadarBundleChecks)),
    }
  }
  return { directory, rows, reads, start, failReads: (repo?: string) => { failingRepo = repo } }
}

async function openEvents(context: TestContext, response: Response) {
  assert.equal(response.status, 200)
  assert.ok(response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const close = () => reader.cancel()
  context.after(close)
  context.signal.addEventListener('abort', () => { void close() }, { once: true })
  let buffer = ''
  return {
    close,
    async until(predicate: (event: AgentEvent) => boolean) {
      for (;;) {
        const boundary = buffer.indexOf('\n\n')
        if (boundary < 0) {
          const chunk = await reader.read()
          assert.equal(chunk.done, false, 'SSE ended before the expected event')
          buffer += decoder.decode(chunk.value, { stream: true })
          continue
        }
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const lines = frame.split('\n')
        if (!lines.some((line) => line.startsWith('id: '))) continue
        const data = lines.find((line) => line.startsWith('data: '))
        if (!data) continue
        const event = JSON.parse(data.slice(6)) as AgentEvent
        if (predicate(event)) return event
      }
    },
  }
}

class Element {
  textContent = ''
  children: (Element | string)[] = []
  handlers = new Map<string, (event: { preventDefault(): void }) => unknown>()
  value = ''
  disabled = false
  addEventListener(name: string, handler: (event: { preventDefault(): void }) => unknown) { this.handlers.set(name, handler) }
  setAttribute() {}
  querySelector() { return this.children.find((child) => child instanceof Element) }
  replaceChildren(...children: Element[]) { this.children = children }
  append(...children: (Element | string)[]) { this.children.push(...children) }
  insertCell() { const cell = new Element(); this.append(cell); return cell }
  async fire(name: string) { await this.handlers.get(name)?.({ preventDefault() {} }) }
  get text(): string { return this.textContent + this.children.map((child) => typeof child === 'string' ? child : child.text).join(' ') }
}

async function mountPanel(html: string, gateway: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['start']>>, previewOnly = false) {
  const elements = new Map<string, Element>()
  const node = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)!
  }
  node('add').append(new Element())
  const nonce = 'fixture'
  const listeners = new Map<string, (event: { data: unknown }) => void>()
  const pending: Promise<void>[] = []
  const deliver = (data: object) => listeners.get('message')?.({ data: { ...data, channel: MINI_APP_BRIDGE_CHANNEL, nonce } })
  const window = {
    addEventListener: (name: string, listener: (event: { data: unknown }) => void) => listeners.set(name, listener),
    parent: {
      postMessage(data: unknown) {
        const parsed = parseBridgeMessage(data, nonce)
        assert.ok(parsed?.kind === 'rpc:request')
        const { method, path, body, requestId } = parsed
        pending.push((async () => {
          const reply = await gateway.fetch(`/apps/pr-radar/api${path}`, method, method === 'GET' ? undefined : body)
          deliver({ type: 'rpc:response', requestId, status: reply.status, ok: reply.ok, body: await reply.json() })
        })())
      },
    },
  }
  const scripts = buildSandboxedSrcDoc(html, nonce, { previewOnly }).matchAll(/<script>([\s\S]*?)<\/script>/g)
  const sandbox = { window, document: { getElementById: node, createElement: () => new Element() } }
  runInNewContext([...scripts].map((script) => script[1]).join('\n'), sandbox)
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0))
  }
  await settle()
  return {
    node,
    settle,
    async forward(event: AgentEvent) {
      assert.equal(event.type, 'app.updated')
      assert.equal(event.entityId, 'pr-radar')
      deliver({ type: 'host:app_updated', payload: event.summary })
      await settle()
    },
  }
}

async function approve(app: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['start']>>, id: string | null) {
  assert.ok(id)
  const decision = await app.request<Decision>(`/decisions/${id}`)
  assert.equal(decision.kind, 'app_enable')
  assert.equal(decision.status, 'pending')
  assert.deepEqual((decision.proposal as { permissions: string[] }).permissions, ['github.read'])
  return app.request(`/decisions/${id}/answer`, 200, 'POST', {
    ...command(decision.version), status: 'approved', answer: { enabled: true },
  })
}

test('isolated bundle checks reject invalid manifests, paths, UI and worker responses', { timeout: 10_000 }, async () => {
  const bundle = createPrRadarBundle()
  const edit = (path: string, content: string) => ({ ...bundle, files: { ...bundle.files, [path]: content } })
  const validate = (candidate: typeof bundle) => Effect.runPromise(validateMiniAppBundle(candidate, prRadarBundleChecks))
  await validate(bundle)
  await assert.rejects(validate(edit('manifest.json', '{}')), /manifest|Missing/i)
  await assert.rejects(validate(edit('manifest.json', bundle.files['manifest.json']!.replace('server/index.mjs', '../index.mjs'))), /relative path/)
  await assert.rejects(validate(edit('../outside', 'invalid')), /relative path/)
  await assert.rejects(validate(edit('ui/index.html', bundle.files['ui/index.html']!.replace('</head>', '<script src="https://example.com/a.js"></script></head>'))), /external scripts/)
  await assert.rejects(validate(edit('ui/index.html', bundle.files['ui/index.html']!.replace('</body>', '&#x1F600;</body>'))), /zero emoji/)
  await assert.rejects(validate(edit('ui/index.html', '<main>Missing bridge</main>')), /window.damiao/)
  await assert.rejects(validate(edit('server/index.mjs', 'export const noHandler = true')), /must export/)
  await assert.rejects(validate(edit('server/index.mjs', 'export default () => ({ status: 500, body: null })')), /Smoke check failed/)
  await assert.rejects(Effect.runPromise(validateMiniAppBundle(bundle, { requests: [] })), /every declared endpoint/)
})

test('approved preview and panel share state with other clients through the in-memory gateway and SSE', { timeout: 20_000 }, async (context) => {
  const setup = await fixture(context)
  const app = await setup.start()
  const installed = await app.install()
  assert.equal(installed.enabledVersion, null)
  assert.deepEqual(bootstrap(await app.request('/bootstrap')).enabledMiniApps, [])
  await app.request('/apps/pr-radar/api/summary', 404)
  const { html, csp } = await app.request<{ html: string; csp: string }>('/apps/pr-radar/preview/v1')
  assert.match(csp, /connect-src 'none'/)
  const preview = await mountPanel(html, app, true)
  assert.match(preview.node('summary').textContent, /预览数据/)
  assert.equal(preview.node('scan').disabled, true)
  assert.deepEqual(setup.reads, [])
  await approve(app, installed.decisionId)
  const boot = bootstrap(await app.request('/bootstrap'))
  assert.deepEqual(boot.enabledMiniApps.map(({ id, name }) => ({ id, name })), [{ id: 'pr-radar', name: 'PR 盯盘' }])
  const stream = await openEvents(context, await app.fetch(`/events/stream?after=${boot.cursorSeq}`))
  const live = await app.request<{ html: string }>('/apps/pr-radar/ui')
  const panel = await mountPanel(live.html, app)
  assert.match(panel.node('summary').text, /关注 0 个仓库/)

  panel.node('repo').value = 'Acme/frontend'
  await panel.node('add').fire('submit')
  assert.match(panel.node('watchlist').text, /acme\/frontend/)
  const updated = (path: string) => stream.until((event) =>
    event.type === 'app.updated' && (event.summary as { path?: string }).path === path)
  await updated('/watchlist')
  assert.deepEqual((await app.request<{ watchlist: string[] }>('/apps/pr-radar/api/summary')).watchlist, ['acme/frontend'])

  await app.request('/apps/pr-radar/api/watchlist', 200, 'PUT', { add: 'acme/mobile' })
  await panel.forward(await updated('/watchlist'))
  assert.match(panel.node('watchlist').text, /acme\/mobile/)
  await app.request('/apps/pr-radar/api/scan', 200, 'POST')
  await panel.forward(await updated('/scan'))
  assert.match(panel.node('watchlist').text, /acme\/mobile/)
  assert.match(panel.node('prs').text, /失败.*待审阅.*acme\/web.*alice/)
  assert.match(panel.node('prs').text, /待检查.*草稿/)
  assert.match(panel.node('prs').text, /通过/)
  assert.match(panel.node('summary').text, /3 个开放 PR，1 个 CI 失败，1 个待审阅/)

  const removeMobile = (panel.node('watchlist').children[1] as Element).querySelector()
  assert.ok(removeMobile)
  await removeMobile.fire('click')
  await panel.node('scan').fire('click')
  assert.doesNotMatch(panel.node('prs').text, /acme\/mobile/)
  assert.deepEqual(JSON.parse(await readFile(join(setup.directory, 'apps/pr-radar/data/radar.json'), 'utf8')).watchlist, ['acme/frontend'])
  await app.request('/apps/pr-radar/api/watchlist', 400, 'PUT', { add: '--help' })
  await app.request('/apps/pr-radar/api/merge', 404, 'POST', {})
  const upgrade = await app.install('v2')
  assert.equal(upgrade.enabledVersion, 'v1')
  await approve(app, upgrade.decisionId)
  assert.deepEqual((await app.request<{ watchlist: string[] }>('/apps/pr-radar/api/summary')).watchlist, ['acme/frontend'])
  await stream.close()
})

test('restart briefing publishes only new alert occurrences and feeds bootstrap', { timeout: 20_000 }, async (context) => {
  const setup = await fixture(context)
  const first = await setup.start()
  assert.equal(await first.collect(), null)
  await approve(first, (await first.install()).decisionId)
  await first.request('/apps/pr-radar/api/watchlist', 200, 'PUT', { repositories: ['acme/frontend'] })
  const getSummary = (app: typeof first) => app.request<{ fingerprint: string }>('/apps/pr-radar/api/summary')
  await first.request('/apps/pr-radar/api/scan', 200, 'POST')
  const { fingerprint } = await getSummary(first)
  const initial = await first.collect()
  assert.ok(initial)
  const seen = bootstrap(await first.request('/bootstrap')).lastSeen
  await first.request('/client-state/last-seen', 200, 'POST', { ...command(seen.version), seq: initial.seq })

  setup.rows.get('acme/frontend')!.push(pr(44, 'ERROR'), pr(45, 'SUCCESS', { review: true }))
  setup.failReads('acme/frontend')
  await first.request('/apps/pr-radar/api/scan', 502, 'POST')
  assert.equal((await getSummary(first)).fingerprint, fingerprint)
  setup.failReads()
  await first.request('/apps/pr-radar/api/scan', 200, 'POST')
  await first.stop()

  const reopened = await setup.start()
  const results = await Promise.all([reopened.collect(), reopened.collect()])
  assert.equal(results.filter(Boolean).length, 1)
  const boot = bootstrap(await reopened.request('/bootstrap'))
  const briefing = boot.brief.find(({ latest }) => latest.type === 'app.briefing')
  assert.equal(briefing?.count, 1)
  const summary = briefing?.latest.summary as { preview: string; ciFailures: number; pendingReviews: number }
  assert.equal(summary.ciFailures, 1)
  assert.equal(summary.pendingReviews, 1)
  assert.match(summary.preview, /acme\/frontend#44.*acme\/frontend#45/)
  assert.doesNotMatch(summary.preview, /#42/)
  assert.equal(await reopened.collect(), null)

  setup.rows.set('acme/frontend', [pr(44, 'SUCCESS')])
  await reopened.request('/apps/pr-radar/api/scan', 200, 'POST')
  assert.equal(await reopened.collect(), null)
  setup.rows.set('acme/frontend', [pr(44, 'FAILURE')])
  await reopened.request('/apps/pr-radar/api/scan', 200, 'POST')
  assert.ok(await reopened.collect(), 'a recovered PR may fail again')
})
