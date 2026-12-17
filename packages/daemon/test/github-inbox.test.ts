import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fsPromises, { mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DecisionId, MiniAppId, ValidationError, type Decision } from '@damiao/contracts'
import { Effect, Layer, ManagedRuntime } from 'effect'
import {
  buildMiniAppBundle,
  GITHUB_INBOX_APP_ID,
  githubInboxBundle,
  GithubReadPluginLayer,
  makeMiniAppLayer,
  MiniAppError,
  MiniAppHost,
  proposeMiniAppTool,
  readGithubPullRequests,
} from '../src/contexts/mini-app/index.js'
import {
  connectorsConfigLockPendingCount,
  withConnectorsConfigLock,
} from '../src/contexts/connectors/config.js'
import { readSensorConfigFile } from '../src/contexts/connectors/sensor-runtime.js'
import { Conversation } from '../src/contexts/conversation/domain.js'
import { startTestDaemon as startDaemon } from './fixtures/start-daemon.js'
import { CommandError, CommandRunner, type CommandRequest } from '../src/platform/command-runner.js'
import { DaemonConfig } from '../src/platform/config.js'
import { EventPubSub } from '../src/platform/event-pubsub.js'
import { PluginHost } from '../src/platform/plugin-host.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'

const timestamp = (minute: number) => new Date(Date.UTC(2026, 10, 26, 0, minute)).toISOString()
const comment = (id: string, login: string, minute: number, bodyText = id, body?: string) => ({
  id,
  author: { login },
  ...(body !== undefined ? { body } : {}),
  bodyText,
  createdAt: timestamp(minute),
  updatedAt: timestamp(minute + 20),
  url: `https://github.com/acme/web/pull/1#${id}`,
})
const pr = (number: number, options: { author?: string; replies?: readonly ReturnType<typeof comment>[]; pending?: boolean } = {}) => ({
  number, title: `Fixture ${number}`, url: `https://github.com/acme/web/pull/${number}`, updatedAt: timestamp(number), isDraft: false,
  reviewDecision: null, author: { login: options.author ?? 'damiao' },
  reviewRequests: { nodes: [{ requestedReviewer: { login: 'Damiao' } }, { requestedReviewer: { combinedSlug: 'acme/web' } }] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  comments: { totalCount: options.replies?.length ?? 0, nodes: options.replies ?? [] },
  reviewThreads: { nodes: options.pending ? [{ isResolved: false, comments: { nodes: [] } }] : [] },
})
const page = (rows: readonly unknown[], viewer = 'damiao') => ({ data: { viewer: { login: viewer }, repository: { pullRequests: { nodes: rows } } } })

function fixtureRunner() {
  const outputs = new Map<string, unknown>()
  const calls: CommandRequest[] = []
  const runner: CommandRunner['Service'] = {
    run(request) {
      assert.equal(request.command, 'gh')
      calls.push(request)
      assert.deepEqual(request.args.slice(0, 6), ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp'])
      assert.equal(request.timeoutMs, 12_000)
      const repo = `${request.args[9]?.slice(6)}/${request.args[11]?.slice(5)}`
      if (outputs.has(repo)) return Effect.succeed({ stdout: JSON.stringify(outputs.get(repo)), stderr: '' })
      return Effect.fail(new CommandError({ ...request, message: 'private error text', code: null, exitCode: 1, stdout: '', stderr: '' }))
    },
  }
  return { runner, outputs, calls }
}

test('one paginated PR read preserves legacy fields and normalizes substantive replies across sources', async () => {
  const { runner, outputs, calls } = fixtureRunner()
  const markdownBody = '> 引用原话\n\n```ts\nconst x = 1   \n  return x\n```\n\n' + 'y'.repeat(1300)
  const strippedBodyText = '引用原话 const x = 1 return x ' + 'y'.repeat(320)
  const midFenceBody = '前文说明\n\n```ts\n' + 'const line = 1\n'.repeat(120) + '```'
  const boundaryOpenFenceBody = 'a'.repeat(1194) + '\n```js\nconst hidden = 1\n```'
  const exactCloseFenceOverflow = '```js\n' + 'x'.repeat(1189) + '\n```\nmore prose'
  const exactCloseFenceFit = '```js\n' + 'x'.repeat(1188) + '\n```\nmore prose'
  const nestedFourFence = '````md\n```js\nconst nested = 1   \n```\n````'
  const nestedFourFenceTruncated = '````md\n```js\n' + 'z'.repeat(1200) + '\n```\n````'
  const closeWithProse = '```js\nconst a = 1\n``` not a close\nconst b = 2   \n```'
  const fourSpaceIndentClose = '```js\n    ```\nstill code   \n```'
  const unclosedTrailingSpaces = '```js\nconst keep = 1  '
  const emojiPseudoClose = '```js\nfirst\n```' + String.fromCodePoint(0x1f512) + '\n  still code  \n```\nAfter'
  const row = pr(1, {
    replies: [
      comment('self', 'DAMIAO', 13),
      comment('invisible', 'alice', 12, '', '<!-- invisible -->'),
      comment('discussion', 'alice', 7, 'x'.repeat(320)),
      comment('long', 'carol', 6, strippedBodyText, markdownBody),
      comment('midfence', 'dave', 5, '前文说明 const line = 1', midFenceBody),
      comment('boundary', 'eve', 4, 'a'.repeat(100), boundaryOpenFenceBody),
      comment('close-overflow', 'frank', 3, 'x'.repeat(100), exactCloseFenceOverflow),
      comment('close-fit', 'grace', 2, 'x'.repeat(100), exactCloseFenceFit),
      comment('nested4', 'heidi', 1, 'const nested = 1', nestedFourFence),
      comment('nested4-trunc', 'ivan', 0, 'nested truncated', nestedFourFenceTruncated),
      comment('close-prose', 'judy', -1, 'const a = 1 const b = 2', closeWithProse),
      comment('indent4', 'kate', -2, 'still code', fourSpaceIndentClose),
      comment('unclosed-ws', 'leo', -3, 'const keep = 1', unclosedTrailingSpaces),
      comment('emoji-close', 'mia', -4, 'first still code After', emojiPseudoClose),
    ],
  })
  outputs.set('acme/web', [page([{
    ...row, totalCommentsCount: 27, headRefName: 'feat/inbox-v2', baseRefName: 'main',
    reviews: { nodes: [
      { ...comment('pending', 'alice', 20, ''), state: 'PENDING', submittedAt: null },
      { ...comment('approval', 'alice', 8, ''), state: 'APPROVED', submittedAt: timestamp(8) },
    ] },
    reviewThreads: { pageInfo: { hasPreviousPage: true }, nodes: [
      { isResolved: false, path: 'packages/web/src/App.tsx', comments: { nodes: [comment('inline', 'bob', 10), comment('older', 'bob', 1)] } },
      { isResolved: true, path: 'packages/daemon/src/index.ts', comments: { nodes: [comment('fixed', 'bob', 2)] } },
    ] },
  }, null]), page([row, { ...row, number: 2, author: undefined, totalCommentsCount: undefined, comments: undefined, reviewThreads: undefined, reviewRequests: null }])])
  const [first, legacy] = await Effect.runPromise(readGithubPullRequests(runner, 'acme/web'))
  assert.equal(calls.length, 1)
  assert.match(calls[0]!.args[7]!, /viewer \{ login \}/)
  assert.match(calls[0]!.args[7]!, /\bbody bodyText\b/)
  assert.equal(first?.number, 1)
  assert.equal(first?.title, row.title)
  assert.equal(first?.url, row.url)
  assert.equal(first?.updatedAt, row.updatedAt)
  assert.equal(first?.isDraft, false)
  assert.equal(first?.reviewDecision, null)
  assert.equal(first?.headRefName, 'feat/inbox-v2')
  assert.equal(first?.baseRefName, 'main')
  assert.equal(first?.ci, 'passing')
  assert.deepEqual(first?.reviewers, ['Damiao', 'acme/web'])
  assert.equal(first?.author, 'damiao')
  assert.equal(first?.viewerLogin, 'damiao')
  assert.equal(first?.commentCount, 27)
  assert.equal(first?.unresolvedThreadCount, 1)
  assert.equal(first?.hasOlderReviewThreads, true)
  assert.equal(first?.hasMoreReplies, false)
  // R2.4: <!-- invisible --> with empty bodyText MUST NOT enter latestReply or recentReplies
  assert.equal(first?.latestReply?.id, 'inline')
  assert.equal(first?.latestReply?.kind, 'review_comment')
  assert.deepEqual(first?.recentReplies.map(({ id }) => id), ['self', 'inline', 'approval', 'discussion', 'long'])
  assert.equal(first?.recentReplies.some(({ id }) => id === 'invisible'), false)
  assert.equal(first?.recentReplies[0]?.isFromViewer, true)
  assert.equal(first?.recentReplies[2]?.state, 'APPROVED')
  assert.equal(first?.recentReplies[3]?.body, 'x'.repeat(280) + '…')
  // Compact recentReplies uses stripped bodyText while full replies preserves raw Markdown body & code trailing spaces
  assert.equal(first?.recentReplies[4]?.body.includes('```'), false)
  assert.deepEqual(
    first?.replies.map(({ id }) => id),
    ['self', 'invisible', 'inline', 'approval', 'discussion', 'long', 'midfence', 'boundary', 'close-overflow', 'close-fit', 'fixed', 'nested4', 'older', 'nested4-trunc', 'close-prose', 'indent4', 'unclosed-ws', 'emoji-close'],
  )
  const inlineFull = first?.replies.find(({ id }) => id === 'inline')
  assert.equal(inlineFull?.path, 'packages/web/src/App.tsx')
  assert.equal(inlineFull?.isResolved, false)
  const fixedFull = first?.replies.find(({ id }) => id === 'fixed')
  assert.equal(fixedFull?.path, 'packages/daemon/src/index.ts')
  assert.equal(fixedFull?.isResolved, true)
  const longFull = first?.replies.find(({ id }) => id === 'long')
  assert.ok(longFull?.body.startsWith('> 引用原话\n\n```ts\nconst x = 1   \n  return x\n```\n\n'))
  assert.equal([...longFull!.body].length, 1200)
  assert.ok(longFull!.body.endsWith('…'))
  assert.equal(longFull?.bodyTruncated, true)
  // Truncating inside a fenced code block closes the fence and stays <= 1200 code points
  const midFenceFull = first?.replies.find(({ id }) => id === 'midfence')
  assert.ok([...midFenceFull!.body].length <= 1200)
  assert.equal(midFenceFull?.bodyTruncated, true)
  assert.equal((midFenceFull!.body.match(/```/g) ?? []).length % 2, 0)
  // R2.4 boundary: 1194 prose chars + \n```js\n... backs up cleanly before the fence and NEVER emits a bogus code block
  const boundaryFull = first?.replies.find(({ id }) => id === 'boundary')
  assert.ok([...boundaryFull!.body].length <= 1200)
  assert.equal(boundaryFull?.bodyTruncated, true)
  assert.equal(boundaryFull?.body.includes('```'), false)
  assert.equal(boundaryFull?.body, 'a'.repeat(1194) + '…')
  // R3.2: exact close-fence overflow NEVER appends `…` on the closing fence line
  const closeOverflow = first?.replies.find(({ id }) => id === 'close-overflow')
  assert.equal(closeOverflow?.bodyTruncated, true)
  assert.ok([...closeOverflow!.body].length <= 1200)
  assert.equal(closeOverflow?.body.includes('```…'), false)
  assert.equal(closeOverflow?.body, '```js\n' + 'x'.repeat(1188) + '\n```\n…')
  // R3.2: closing fence ending at 1198 fits standalone `\n…` cleanly in 1200 chars
  const closeFit = first?.replies.find(({ id }) => id === 'close-fit')
  assert.equal(closeFit?.bodyTruncated, true)
  assert.equal([...closeFit!.body].length, 1200)
  assert.equal(closeFit?.body, '```js\n' + 'x'.repeat(1188) + '\n```\n…')
  // R3.2: 4-backtick fence preserves inner 3-backtick fence and trailing spaces inside code
  const nested4 = first?.replies.find(({ id }) => id === 'nested4')
  assert.equal(nested4?.body, nestedFourFence)
  assert.equal(nested4?.bodyTruncated, undefined)
  // R3.2: 4-backtick truncated fence closes with matching 4 backticks + standalone `\n…`
  const nested4Trunc = first?.replies.find(({ id }) => id === 'nested4-trunc')
  assert.equal(nested4Trunc?.bodyTruncated, true)
  assert.ok([...nested4Trunc!.body].length <= 1200)
  assert.ok(nested4Trunc!.body.endsWith('\n````\n…'))
  // R3.2: line with non-whitespace text after ``` does NOT close the fence and keeps trailing spaces inside code
  const closeProseFull = first?.replies.find(({ id }) => id === 'close-prose')
  assert.equal(closeProseFull?.body, closeWithProse)
  // R4.4: 4-space indented ``` stays inside code block, unclosed trailing spaces preserved, and emoji pseudo-close kept intact
  assert.equal(first?.replies.find(({ id }) => id === 'indent4')?.body, fourSpaceIndentClose)
  assert.equal(first?.replies.find(({ id }) => id === 'unclosed-ws')?.body, unclosedTrailingSpaces)
  assert.equal(first?.replies.find(({ id }) => id === 'emoji-close')?.body, emojiPseudoClose)
  assert.equal(legacy?.number, 2)
  assert.equal(legacy?.commentCount, 0)
  assert.equal(legacy?.latestReply, null)
  assert.deepEqual(legacy?.replies, [])
})

test('github.read keeps the single-repo array and isolates failed repos when reading Agent Home', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-plugin-'))
  const { runner, outputs, calls } = fixtureRunner()
  await mkdir(join(directory, 'connectors'))
  await writeFile(join(directory, 'connectors/config.json'), JSON.stringify({ github: { repositories: ['Acme/Web', 'acme/web', 'acme/private'] } }))
  outputs.set('acme/web', [page([])])
  const storage = SqliteStore.layer.pipe(Layer.provideMerge(Layer.merge(
    Layer.succeed(DaemonConfig, { directory, token: '' }), EventPubSub.layer,
  )))
  const runtime = ManagedRuntime.make(GithubReadPluginLayer.pipe(
    Layer.provide(Layer.succeed(CommandRunner, runner)), Layer.provideMerge(PluginHost.layer), Layer.provideMerge(storage),
  ))
  context.after(async () => { await runtime.dispose(); await rm(directory, { recursive: true, force: true }) })
  const read = await runtime.runPromise(PluginHost.use((host) => host.get('github.read'))) as (input?: unknown) => Promise<unknown>
  assert.deepEqual(await read({ repo: 'acme/web' }), [])
  const expected = { viewerLogin: 'damiao', repositories: ['acme/web', 'acme/private'], prs: [], errors: [
    { repo: 'acme/private', message: '无法读取 acme/private 的 PR，请检查 gh 登录和仓库权限。' },
  ] }
  assert.deepEqual(await read(), expected)
  assert.deepEqual(await read({ repos: [] }), expected)
  assert.deepEqual(await read({ repos: ['acme/web'] }), { viewerLogin: 'damiao', repositories: ['acme/web'], prs: [], errors: [] })
  // R2.2: configOnly reads normalized repositories without invoking gh
  const callsBeforeConfigOnly = calls.length
  assert.deepEqual(await read({ configOnly: true }), { repositories: ['acme/web', 'acme/private'] })
  assert.equal(calls.length, callsBeforeConfigOnly)
  await assert.rejects(read({ repo: '--help' }), /owner\/repo/)
  await assert.rejects(read({ repo: 'acme/private' }), /无法读取 acme\/private/)
  outputs.set('acme/web', [{ ...page([]), errors: [{ message: 'partial' }] }])
  await assert.rejects(read({ repo: 'acme/web' }), /无法读取 acme\/web/)
  assert.equal(calls.length, 8)
})

type Snapshot = {
  viewerLogin: string | null
  syncedAt: string | null
  counts: Record<string, number>
  watchedClosed?: string[]
  prs: { key: string; replyAt: string | null; seenAt?: string | null; unread: boolean; pending: boolean; watched?: boolean; stale: boolean }[]
}

test('installed inbox handles unread, watchlist persistence, mark-read race, partial refresh and restart', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-daemon-'))
  const { runner, outputs } = fixtureRunner()
  const boot = async () => {
    const previous = process.env.DAMIAO_DIR
    process.env.DAMIAO_DIR = directory
    try {
      return await startDaemon({ port: 0, commandRunner: Layer.succeed(CommandRunner, runner),
        connectors: { autoPoll: false } })
    } finally {
      if (previous === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previous
    }
  }
  let daemon = await boot()
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })
  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const api = async <Type = Snapshot>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const payload = await response.text()
    assert.equal(response.status, status, payload)
    return JSON.parse(payload) as Type
  }
  const app = `/apps/${GITHUB_INBOX_APP_ID}`
  const read = (viewerLogin: string | null, items: Snapshot['prs']) => api(app + '/api/read', { viewerLogin, items })
  const watch = (body: Record<string, unknown>, status = 200) => api(app + '/api/watch', body, 'POST', status)
  const sync = () => api(app + '/api/sync', {})
  // B1: Generic /apps/install cannot overwrite or impersonate reserved built-in github-inbox
  await api('/apps/install', {
    appId: GITHUB_INBOX_APP_ID,
    version: 'v99',
    manifest: {
      id: GITHUB_INBOX_APP_ID,
      name: 'Fake Inbox',
      permissions: [],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'GET', path: '/inbox', description: 'fake' }],
    },
    files: {
      'ui/index.html': '<!doctype html><html><body>fake</body></html>',
      'server/index.mjs': 'export default async function() { return {} }',
    },
  }, 'POST', 403)

  await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
  const { decisionId } = await api<{ decisionId: string }>('/apps/install/github-inbox', {}, 'POST', 201)
  await api(app + '/ui', undefined, 'GET', 404)
  // Preview NEVER receives trustedBuiltinPopups
  const previewUi = await api<{ trustedBuiltinPopups?: boolean }>(app + '/preview/v2.2')
  assert.equal(previewUi.trustedBuiltinPopups, false)
  const { version } = await api<{ version: number }>(`/decisions/${decisionId}`)
  await api(`/decisions/${decisionId}/answer`, { clientRequestId: randomUUID(), expectedVersion: version, status: 'approved' })
  await api('/apps/install/github-inbox', {}, 'POST', 409)
  // Verified built-in live UI receives trustedBuiltinPopups: true
  const liveUi = await api<{ trustedBuiltinPopups?: boolean }>(app + '/ui')
  assert.equal(liveUi.trustedBuiltinPopups, true)

  // Non-blocking: propose_mini_app rejects reserved github-inbox immediately before smoke validation
  const hostService = await daemon.runtime.runPromise(MiniAppHost)
  let gateCalled = false
  const tool = proposeMiniAppTool(hostService, {
    recordRef() {},
    async proposeDecision() { gateCalled = true; throw new Error('should not propose') },
  })
  await assert.rejects(
    tool.execute({
      appId: GITHUB_INBOX_APP_ID,
      version: 'v99',
      name: 'Fake',
      permissions: [],
      endpoints: [{ method: 'GET', path: '/inbox', description: 'fake' }],
      uiHtml: '<html></html>',
      serverMjs: 'export default () => ({})',
      content: 'fake',
    }),
    /reserved/i,
  )
  assert.equal(gateCalled, false)

  outputs.set('acme/web', [page([
    pr(4, { author: 'alice', replies: [comment('self', 'DAMIAO', 9)] }),
    pr(2, { pending: true }), pr(1, { replies: [comment('external', 'alice', 1)] }),
  ])])
  outputs.set('acme/mobile', [page([
    { ...pr(9, { author: 'bob' }), url: 'https://github.com/acme/mobile/pull/9' },
  ])])
  const first = await sync()
  assert.deepEqual(first.counts, { unread: 1, watched: 0, watchedUnread: 0, mine: 2, review: 4, all: 4 })
  assert.deepEqual(first.prs.map(({ key, unread, pending }) => [key, unread, pending]), [
    ['acme/web#1', true, false], ['acme/mobile#9', false, false], ['acme/web#4', false, false], ['acme/web#2', false, true],
  ])

  // Watchlist validation: invalid key, non-boolean watched, non-visible PR, and mixed pruneClosed/key shapes all return 400
  await watch({ viewerLogin: 'damiao', key: 'invalid-key', watched: true }, 400)
  await watch({ viewerLogin: 'damiao', key: 'acme/web#1', watched: 'yes' }, 400)
  await watch({ viewerLogin: 'damiao', key: 'acme/web#999', watched: true }, 400)
  await watch({ viewerLogin: 'damiao', pruneClosed: false }, 400)
  await watch({ viewerLogin: 'damiao', pruneClosed: true, key: 'acme/web#1' }, 400)
  await watch({ viewerLogin: 'damiao', pruneClosed: true, watched: false }, 400)

  const watchedOne = await watch({ viewerLogin: 'damiao', key: 'acme/web#1', watched: true })
  assert.equal(watchedOne.counts.watched, 1)
  assert.equal(watchedOne.counts.watchedUnread, 1)
  assert.equal(watchedOne.prs.find((item) => item.key === 'acme/web#1')?.watched, true)
  await watch({ viewerLogin: 'damiao', key: 'acme/web#4', watched: true })
  const watchedThree = await watch({ viewerLogin: 'damiao', key: 'acme/mobile#9', watched: true })
  assert.equal(watchedThree.counts.watched, 3)
  assert.equal(watchedThree.counts.watchedUnread, 1)

  const one = first.prs[0]!
  const afterRead = await read(first.viewerLogin, [one])
  assert.equal(afterRead.counts.unread, 0)
  assert.equal(afterRead.counts.watchedUnread, 0)
  assert.ok(afterRead.prs.find((item) => item.key === 'acme/web#1')?.seenAt)
  await read(first.viewerLogin, first.prs.filter(({ pending }) => pending))
  assert.equal((await sync()).counts.unread, 0)

  // B2 case 1: partial repo failure (acme/mobile fails) -> must NOT mark acme/mobile#9 closed or prune it
  outputs.set('acme/web', [page([pr(1, { replies: [comment('external', 'alice', 1), comment('new', 'alice', 3), comment('self', 'damiao', 5)] })])])
  outputs.delete('acme/mobile')
  const partialFail = await sync()
  // acme/web#4 genuinely closed in confirmed repo acme/web; acme/mobile#9 preserved due to error
  assert.deepEqual(partialFail.watchedClosed, ['acme/web#4'])
  assert.equal(partialFail.counts.unread, 1)

  // B2 case 2: repo removed from config (acme/mobile removed) -> must NOT mark acme/mobile#9 closed or prune it!
  await api('/sensors/github-prs', { config: { repositories: ['acme/web'] } }, 'PATCH')
  const afterRepoRemoved = await sync()
  assert.deepEqual(afterRepoRemoved.watchedClosed, ['acme/web#4'])
  // B2 case 3: pruneClosed removes ONLY confirmed closed PR (acme/web#4), keeping acme/mobile#9 intact
  const pruned = await watch({ viewerLogin: 'damiao', pruneClosed: true })
  assert.deepEqual(pruned.watchedClosed, [])
  assert.equal(pruned.counts.watched, 1)

  // Re-adding acme/mobile restores acme/mobile#9 as watched!
  await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
  outputs.set('acme/mobile', [page([{ ...pr(9, { author: 'bob' }), url: 'https://github.com/acme/mobile/pull/9' }])])
  const reAdded = await sync()
  assert.equal(reAdded.counts.watched, 2)
  assert.equal(reAdded.prs.find((item) => item.key === 'acme/mobile#9')?.watched, true)

  assert.equal((await read(first.viewerLogin, [one])).counts.unread, 1)
  assert.equal((await read(reAdded.viewerLogin, reAdded.prs)).counts.unread, 0)
  outputs.delete('acme/web')
  assert.equal((await sync()).prs.find((item) => item.key === 'acme/web#1')?.stale, true)
  const status = await daemon.runtime.runPromise(MiniAppHost.use((host) => host.refreshApp(GITHUB_INBOX_APP_ID, 'interval')))
  assert.equal(status.refreshed, true)
  await daemon.stop()
  daemon = await boot()
  outputs.set('acme/web', [page([pr(1, { replies: [comment('new', 'alice', 3)] })])])
  outputs.set('acme/mobile', [page([])])
  const afterRestart = await sync()
  assert.equal(afterRestart.counts.unread, 0)
  assert.equal(afterRestart.counts.watched, 1)
  assert.equal(afterRestart.prs[0]?.watched, true)
  assert.deepEqual(afterRestart.watchedClosed, ['acme/mobile#9'])
  await watch({ viewerLogin: 'damiao', pruneClosed: true })
  const unwatched = await watch({ viewerLogin: 'damiao', key: 'acme/web#1', watched: false })
  assert.equal(unwatched.counts.watched, 0)

  // B1 + Non-blocking: extra empty dir or tampered UI on disk revokes trustedBuiltinPopups immediately
  const v22Dir = join(directory, 'apps', GITHUB_INBOX_APP_ID, 'versions', 'v2.2')
  await mkdir(join(v22Dir, 'extra-empty'))
  assert.equal((await api<{ trustedBuiltinPopups?: boolean }>(app + '/ui')).trustedBuiltinPopups, false)
  await rm(join(v22Dir, 'extra-empty'), { recursive: true, force: true })
  assert.equal((await api<{ trustedBuiltinPopups?: boolean }>(app + '/ui')).trustedBuiltinPopups, true)
  await writeFile(join(v22Dir, 'ui', 'index.html'), '<!doctype html><html><body>tampered</body></html>')
  const tamperedUi = await api<{ trustedBuiltinPopups?: boolean }>(app + '/ui')
  assert.equal(tamperedUi.trustedBuiltinPopups, false)

  // Different viewer has isolated read receipts & watchlist; unknown viewerLogin cannot write watch
  outputs.set('acme/web', [page([pr(1, { replies: [comment('new', 'alice', 3)] })], 'bob')])
  outputs.set('acme/mobile', [page([], 'bob')])
  const bobSync = await sync()
  assert.equal(bobSync.counts.unread, 1)
  assert.equal(bobSync.counts.watched, 0)

  outputs.set('acme/web', [{ data: { viewer: null, repository: { pullRequests: { nodes: [pr(1)] } } } }])
  outputs.set('acme/mobile', [{ data: { viewer: null, repository: { pullRequests: { nodes: [] } } } }])
  const anonymousSync = await sync()
  assert.equal(anonymousSync.viewerLogin, null)
  await watch({ viewerLogin: null, key: 'acme/web#1', watched: true }, 400)
})

test('R2.1, R2.2 & R4.1: upgrades from Round 3 v2.1 preserving watch/read data, denies trust on rollback, and protects removed repos before/during sync', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-upgrade-'))
  let syncGate: (() => void) | null = null
  let syncEntered: (() => void) | null = null
  const outputs = new Map<string, unknown>()
  const runner: CommandRunner['Service'] = {
    run(request) {
      const repo = `${request.args[9]?.slice(6)}/${request.args[11]?.slice(5)}`
      return Effect.promise(async () => {
        if (syncGate) {
          syncEntered?.()
          await new Promise<void>((resolve) => {
            const release = syncGate
            syncGate = null
            setTimeout(() => {
              if (release) release()
            }, 0)
            syncGate = resolve
          })
        }
        if (outputs.has(repo)) return { stdout: JSON.stringify(outputs.get(repo)), stderr: '' }
        throw new CommandError({ ...request, message: 'missing', code: null, exitCode: 1, stdout: '', stderr: '' })
      })
    },
  }

  // Seed a realistic v2.1 installation on disk with existing watch & read data
  const appDir = join(directory, 'apps', GITHUB_INBOX_APP_ID)
  const v21Dir = join(appDir, 'versions', 'v2.1')
  const dataDir = join(appDir, 'data')
  await mkdir(join(v21Dir, 'ui'), { recursive: true })
  await mkdir(join(v21Dir, 'server'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(v21Dir, 'manifest.json'), JSON.stringify({
    id: GITHUB_INBOX_APP_ID,
    name: 'GitHub Inbox',
    description: 'Round 3 v2.1',
    version: 'v2.1',
    permissions: ['github.read'],
    uiEntry: 'ui/index.html',
    serverEntry: 'server/index.mjs',
    endpoints: [
      { method: 'GET', path: '/inbox', description: 'inbox' },
      { method: 'POST', path: '/sync', description: 'sync' },
      { method: 'POST', path: '/read', description: 'read' },
      { method: 'POST', path: '/watch', description: 'watch' },
    ],
  }, null, 2))
  await writeFile(join(v21Dir, 'ui', 'index.html'), '<!doctype html><html><body>Round 3 v2.1 UI</body></html>')
  await writeFile(join(v21Dir, 'server', 'index.mjs'), 'export default async function handle() { return { ok: true } }')
  await symlink('versions/v2.1', join(appDir, 'current'))
  await writeFile(join(appDir, 'state.json'), JSON.stringify({
    enabledVersion: 'v2.1',
    previousVersion: null,
    history: ['v2.1'],
    pendingVersion: null,
    updatedAt: timestamp(1),
  }, null, 2))
  await writeFile(join(dataDir, 'kv-store.json'), JSON.stringify({
    'read:damiao': { 'acme/web#1': timestamp(10) },
    'watch:damiao': { 'acme/web#1': timestamp(2), 'acme/web#4': timestamp(2) },
  }, null, 2))

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const api = async <Type = Snapshot>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    assert.equal(response.status, status, payload)
    return JSON.parse(payload) as Type
  }

  const app = `/apps/${GITHUB_INBOX_APP_ID}`
  // Round 3 v2.1 on disk is NOT trusted for popups
  const oldUi = await api<{ version: string; trustedBuiltinPopups?: boolean }>(app + '/ui')
  assert.equal(oldUi.version, 'v2.1')
  assert.equal(oldUi.trustedBuiltinPopups, false)

  // Upgrade to v2.2 via dedicated built-in install route & approve decision
  const installed = await api<{ version: string; decisionId: string }>('/apps/install/github-inbox', {}, 'POST', 201)
  assert.equal(installed.version, 'v2.2')
  const previewUpgrade = await api<{ trustedBuiltinPopups?: boolean }>(app + '/preview/v2.2')
  assert.equal(previewUpgrade.trustedBuiltinPopups, false)
  const { version: decisionVersion } = await api<{ version: number }>(`/decisions/${installed.decisionId}`)
  await api(`/decisions/${installed.decisionId}/answer`, {
    clientRequestId: randomUUID(),
    expectedVersion: decisionVersion,
    status: 'approved',
  })

  // Upgraded v2.2 is trusted and preserves Round 3 v2.1's watchlist and read receipts
  const upgradedUi = await api<{ version: string; previousVersion: string | null; trustedBuiltinPopups?: boolean }>(app + '/ui')
  assert.equal(upgradedUi.version, 'v2.2')
  assert.equal(upgradedUi.previousVersion, 'v2.1')
  assert.equal(upgradedUi.trustedBuiltinPopups, true)

  await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
  outputs.set('acme/web', [page([pr(1, { replies: [comment('old', 'alice', 5)] })])])
  outputs.set('acme/mobile', [page([])])
  const synced = await api(app + '/api/sync', {})
  assert.equal(synced.counts.unread, 0) // preserved read:damiao receipt at minute 10
  assert.equal(synced.counts.watched, 1) // preserved watch:damiao for acme/web#1
  assert.deepEqual(synced.watchedClosed, ['acme/web#4']) // acme/web#4 closed in confirmed acme/web

  // R2.2 case A: remove acme/web from config WITHOUT calling /sync -> /inbox & pruneClosed MUST NOT delete acme/web#4!
  await api('/sensors/github-prs', { config: { repositories: ['acme/mobile'] } }, 'PATCH')
  const inboxBeforeSync = await api(app + '/api/inbox')
  assert.deepEqual(inboxBeforeSync.watchedClosed, [])
  await api(app + '/api/watch', { viewerLogin: 'damiao', pruneClosed: true })

  // Re-add acme/web with #4 open -> #4 is STILL watched!
  await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
  outputs.set('acme/web', [page([pr(1, { replies: [comment('old', 'alice', 5)] }), pr(4)])])
  const restored = await api(app + '/api/sync', {})
  assert.equal(restored.prs.find((item) => item.key === 'acme/web#4')?.watched, true)

  // R2.2 case B: concurrent /sync running while acme/web is removed from config -> still protects acme/web#4!
  outputs.set('acme/web', [page([pr(1, { replies: [comment('old', 'alice', 5)] })])])
  let releaseConcurrentSync!: () => void
  const entered = new Promise<void>((resolve) => { syncEntered = resolve })
  syncGate = () => {}
  // Pause runner explicitly using a clean deferred promise
  const runnerPause = new Promise<void>((resolve) => { releaseConcurrentSync = resolve })
  const originalRun = runner.run.bind(runner)
  let pausedOnce = false
  runner.run = (req) => {
    const repo = `${req.args[9]?.slice(6)}/${req.args[11]?.slice(5)}`
    if (!pausedOnce && repo === 'acme/web') {
      pausedOnce = true
      return Effect.promise(async () => {
        syncEntered?.()
        await runnerPause
        return { stdout: JSON.stringify(outputs.get(repo)), stderr: '' }
      })
    }
    return originalRun(req)
  }
  syncGate = null
  const inFlightSync = api(app + '/api/sync', {})
  await entered
  // Remove acme/web while /sync is mid-flight!
  await api('/sensors/github-prs', { config: { repositories: ['acme/mobile'] } }, 'PATCH')
  releaseConcurrentSync()
  const afterConcurrentSync = await inFlightSync
  assert.deepEqual(afterConcurrentSync.watchedClosed, [])
  await api(app + '/api/watch', { viewerLogin: 'damiao', pruneClosed: true })

  // Re-add acme/web with #4 open -> #4 is STILL watched!
  await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
  outputs.set('acme/web', [page([pr(1), pr(4)])])
  const afterReadd2 = await api(app + '/api/sync', {})
  assert.equal(afterReadd2.prs.find((item) => item.key === 'acme/web#4')?.watched, true)

  // R4.1 rollback check: rolling back to Round 3 v2.1 revokes trustedBuiltinPopups
  await api(app + '/rollback', {})
  const rolledBackUi = await api<{ version: string; trustedBuiltinPopups?: boolean }>(app + '/ui')
  assert.equal(rolledBackUi.version, 'v2.1')
  assert.equal(rolledBackUi.trustedBuiltinPopups, false)
})

test('R3.1: pruneClosed shares commit lock with connectors config write and skips unnecessary configOnly calls', async (context) => {
  // 1) Direct handler race test: remove repo while storage.get is blocked during pruneClosed -> watch is NOT deleted, and no-candidate /inbox skips configOnly
  const serverSource = githubInboxBundle.files['server/index.mjs']!
  const handlerModule = await import(`data:text/javascript;base64,${Buffer.from(serverSource, 'utf8').toString('base64')}`)
  const handle = handlerModule.default as (
    req: { method: string; path: string; body?: unknown },
    ctx: {
      readState(): Promise<unknown>
      writeState(v: unknown): Promise<void>
      storage: { get(k: string): Promise<unknown>; set(k: string, v: unknown): Promise<void> }
      callHost(cap: string, params: unknown): Promise<unknown>
    },
  ) => Promise<{ status?: number; body?: unknown; watchedClosed?: string[] }>

  let state: unknown = {
    viewerLogin: 'alice',
    repositories: ['demo/web'],
    prs: [],
    errors: [],
    syncedAt: timestamp(5),
    syncError: null,
  }
  let liveRepos = ['demo/web']
  let configOnlyCalls = 0
  const kv = new Map<string, unknown>([['watch:alice', { 'demo/web#4': timestamp(1) }]])
  const storageGate: { release: (() => void) | null } = { release: null }
  let blockNextWatchGet = false
  let setCalls = 0
  const ctx = {
    async readState() { return state },
    async writeState(next: unknown) { state = next },
    storage: {
      async get(key: string) {
        if (blockNextWatchGet && key === 'watch:alice') {
          blockNextWatchGet = false
          await new Promise<void>((resolve) => { storageGate.release = resolve })
        }
        return kv.get(key) ?? null
      },
      async set(key: string, value: unknown) {
        setCalls++
        kv.set(key, value)
      },
    },
    async callHost(_cap: string, params: unknown) {
      if ((params as { configOnly?: boolean })?.configOnly) {
        configOnlyCalls++
        return { repositories: [...liveRepos] }
      }
      return state
    },
  }

  // Block storage.get during pruneClosed, remove demo/web from liveRepos before releasing -> MUST NOT delete watch!
  blockNextWatchGet = true
  const prunePromise = handle({ method: 'POST', path: '/watch', body: { viewerLogin: 'alice', pruneClosed: true } }, ctx)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(storageGate.release, 'expected watch storage.get to be paused')
  liveRepos = []
  storageGate.release()
  const pruneResult = await prunePromise
  assert.equal(setCalls, 0)
  assert.deepEqual(kv.get('watch:alice'), { 'demo/web#4': timestamp(1) })
  assert.deepEqual(pruneResult.watchedClosed, [])

  // When no local closed candidates exist (watch is currently open), /inbox skips configOnly
  state = {
    viewerLogin: 'alice',
    repositories: ['demo/web'],
    prs: [{ ...pr(4), author: 'alice', repo: 'demo/web', latestReply: null, unresolvedThreadCount: 0, reviewers: [] }],
    errors: [],
    syncedAt: timestamp(6),
    syncError: null,
  }
  const callsBeforeOpenInbox = configOnlyCalls
  await handle({ method: 'GET', path: '/inbox' }, ctx)
  assert.equal(configOnlyCalls, callsBeforeOpenInbox)

  // 2) Live Daemon shared lock test: pruneClosed waits for in-flight connectors config removal and preserves the removed repo's watch
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-lock-'))
  const { runner, outputs } = fixtureRunner()
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const api = async <Type = Snapshot>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    assert.equal(response.status, status, payload)
    return JSON.parse(payload) as Type
  }

  const app = `/apps/${GITHUB_INBOX_APP_ID}`
  await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
  const { decisionId } = await api<{ decisionId: string }>('/apps/install/github-inbox', {}, 'POST', 201)
  const { version } = await api<{ version: number }>(`/decisions/${decisionId}`)
  await api(`/decisions/${decisionId}/answer`, { clientRequestId: randomUUID(), expectedVersion: version, status: 'approved' })

  outputs.set('acme/web', [page([pr(4)])])
  outputs.set('acme/mobile', [page([])])
  await api(app + '/api/sync', {})
  await api(app + '/api/watch', { viewerLogin: 'damiao', key: 'acme/web#4', watched: true })
  // Close #4 in snapshot so it becomes a prune candidate
  outputs.set('acme/web', [page([])])
  const withClosed = await api(app + '/api/sync', {})
  assert.deepEqual(withClosed.watchedClosed, ['acme/web#4'])

  // Hold the shared per-directory lock, fire concurrent pruneClosed AND remove acme/web via connectors config before releasing
  let releaseLock!: () => void
  let lockAcquired!: () => void
  const acquired = new Promise<void>((resolve) => { lockAcquired = resolve })
  const lockTask = withConnectorsConfigLock(directory, async () => {
    lockAcquired()
    await new Promise<void>((resolve) => { releaseLock = resolve })
  })
  await acquired
  const waitForPendingCount = async (target: number, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs
    while (connectorsConfigLockPendingCount(directory) < target && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(
      connectorsConfigLockPendingCount(directory) >= target,
      `Expected connectors config lock pendingCount >= ${target}, got ${connectorsConfigLockPendingCount(directory)}`,
    )
  }

  // Queue config removal via production V2 sensor PATCH and wait until it is genuinely blocked on the lock
  assert.equal(connectorsConfigLockPendingCount(directory), 1)
  const removeTask = api('/sensors/github-prs', { config: { repositories: ['acme/mobile'] } }, 'PATCH')
  await waitForPendingCount(2)
  // Queue pruneClosed behind PATCH on the exact same lock and wait until it is genuinely queued
  const concurrentPrune = api(app + '/api/watch', { viewerLogin: 'damiao', pruneClosed: true })
  await waitForPendingCount(3)
  releaseLock()
  await Promise.all([lockTask, removeTask])
  const afterPrune = await concurrentPrune
  assert.deepEqual(afterPrune.watchedClosed, [])

  // Re-add acme/web with #4 open -> #4 MUST still be watched!
  await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
  outputs.set('acme/web', [page([pr(4)])])
  const afterRestore = await api(app + '/api/sync', {})
  assert.equal(afterRestore.prs.find((item) => item.key === 'acme/web#4')?.watched, true)
})

test('R4.2 & R4.3: pruneClosed survives idle worker reap while awaiting config lock and keeps PR reopened by concurrent /sync', async (context) => {
  // 1) R4.3: Direct handler test — pause configOnly, run concurrent /sync reopening demo/web#4, resume pruneClosed -> watch stays true
  const serverSource = githubInboxBundle.files['server/index.mjs']!
  const handlerModule = await import(`data:text/javascript;base64,${Buffer.from(serverSource, 'utf8').toString('base64')}`)
  const handle = handlerModule.default as (
    req: { method: string; path: string; body?: unknown },
    ctx: {
      readState(): Promise<unknown>
      writeState(v: unknown): Promise<void>
      storage: { get(k: string): Promise<unknown>; set(k: string, v: unknown): Promise<void> }
      callHost(cap: string, params: unknown): Promise<unknown>
    },
  ) => Promise<{ prs?: Array<{ key: string; watched?: boolean }>; watchedClosed?: string[] }>

  let state: unknown = {
    viewerLogin: 'alice',
    repositories: ['demo/web'],
    prs: [],
    errors: [],
    syncedAt: timestamp(5),
    syncError: null,
  }
  const reopenedPr = {
    ...pr(4),
    author: 'alice',
    repo: 'demo/web',
    latestReply: null,
    unresolvedThreadCount: 0,
    reviewers: [],
  }
  const kv = new Map<string, unknown>([['watch:alice', { 'demo/web#4': timestamp(1) }]])
  const configGate: { release: (() => void) | null } = { release: null }
  let pauseNextConfigOnly = true
  let setCalls = 0
  const ctx = {
    async readState() { return state },
    async writeState(next: unknown) { state = next },
    storage: {
      async get(key: string) { return kv.get(key) ?? null },
      async set(key: string, value: unknown) { setCalls++; kv.set(key, value) },
    },
    async callHost(_cap: string, params: unknown) {
      if ((params as { configOnly?: boolean })?.configOnly) {
        if (pauseNextConfigOnly) {
          pauseNextConfigOnly = false
          await new Promise<void>((resolve) => { configGate.release = resolve })
        }
        return { repositories: ['demo/web'] }
      }
      return { viewerLogin: 'alice', repositories: ['demo/web'], prs: [reopenedPr], errors: [] }
    },
  }

  const prunePromise = handle({ method: 'POST', path: '/watch', body: { viewerLogin: 'alice', pruneClosed: true } }, ctx)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(configGate.release, 'expected configOnly to pause')
  // Concurrent /sync completes and reopens demo/web#4 while pruneClosed is paused on configOnly
  const syncRes = await handle({ method: 'POST', path: '/sync' }, ctx)
  assert.equal(syncRes.prs?.find((item) => item.key === 'demo/web#4')?.watched, true)
  // Resume pruneClosed -> MUST re-read latest state inside commit lock and keep demo/web#4 watched!
  configGate.release()
  const pruneRes = await prunePromise
  assert.equal(setCalls, 0)
  assert.deepEqual(kv.get('watch:alice'), { 'demo/web#4': timestamp(1) })
  assert.equal(pruneRes.prs?.find((item) => item.key === 'demo/web#4')?.watched, true)

  // 2) R4.2: Live Daemon with short idleTimeoutMs — worker is reaped while pruneClosed awaits config lock -> succeeds with zero uncaught IPC errors
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r42-'))
  const { runner, outputs } = fixtureRunner()
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  process.on('uncaughtException', onUncaught)
  context.after(() => { process.off('uncaughtException', onUncaught) })

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { idleTimeoutMs: 120 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const api = async <Type = Snapshot>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    assert.equal(response.status, status, payload)
    return JSON.parse(payload) as Type
  }

  const app = `/apps/${GITHUB_INBOX_APP_ID}`
  await api('/sensors/github-prs', { config: { repositories: ['acme/web'] } }, 'PATCH')
  const { decisionId } = await api<{ decisionId: string }>('/apps/install/github-inbox', {}, 'POST', 201)
  const { version } = await api<{ version: number }>(`/decisions/${decisionId}`)
  await api(`/decisions/${decisionId}/answer`, { clientRequestId: randomUUID(), expectedVersion: version, status: 'approved' })

  outputs.set('acme/web', [page([pr(4)])])
  await api(app + '/api/sync', {})
  await api(app + '/api/watch', { viewerLogin: 'damiao', key: 'acme/web#4', watched: true })
  outputs.set('acme/web', [page([])])
  assert.deepEqual((await api(app + '/api/sync', {})).watchedClosed, ['acme/web#4'])

  // Hold config lock longer than idleTimeoutMs so active worker is idle-reaped while pruneClosed waits for the lock
  let lockEntered!: () => void
  const entered = new Promise<void>((resolve) => { lockEntered = resolve })
  const lockHold = withConnectorsConfigLock(directory, async () => {
    lockEntered()
    await new Promise<void>((resolve) => setTimeout(resolve, 260))
  })
  await entered
  const pruneWhileReaped = api(app + '/api/watch', { viewerLogin: 'damiao', pruneClosed: true })
  await lockHold
  const pruneAfterReap = await pruneWhileReaped
  assert.deepEqual(pruneAfterReap.watchedClosed, [])
  assert.deepEqual(uncaught, [])
})

test('R5.1: IPC send backpressure (returning false with successful callback) waits for terminal state and holds config lock during pruneClosed', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r51-'))
  const { runner, outputs } = fixtureRunner()
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const api = async <Type = Snapshot>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    assert.equal(response.status, status, payload)
    return JSON.parse(payload) as Type
  }

  // Intercept newly spawned worker ChildProcess instances via ChildProcess.prototype.on
  // (Node attaches `send` as an own property inside setupChannel before `child.on('message', ...)`).
  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const wrappedChildren = new WeakSet<ChildProcess>()
  let backpressureEnabled = false
  let backpressureWatchCount = 0
  let holdNextHostResult = false
  let hostResultHeldResolve: (() => void) | null = null
  const hostResultHeld = new Promise<void>((resolve) => { hostResultHeldResolve = resolve })
  const deferredHostResult: { flush: (() => void) | null } = { flush: null }

  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }

  ChildProcess.prototype.on = function patchedOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && !wrappedChildren.has(this) && typeof this.send === 'function') {
      wrappedChildren.add(this)
      const originalSend = this.send.bind(this)
      this.send = ((...args: unknown[]) => {
        const message = args[0] as { type?: string; req?: { path?: string } } | undefined
        if (backpressureEnabled && message?.type === 'request' && message.req?.path === '/watch') {
          backpressureWatchCount += 1
          originalSend(...(args as Parameters<typeof originalSend>))
          return false
        }
        if (holdNextHostResult && message?.type === 'host_result') {
          holdNextHostResult = false
          deferredHostResult.flush = () => {
            originalSend(...(args as Parameters<typeof originalSend>))
          }
          hostResultHeldResolve?.()
          return true
        }
        return originalSend(...(args as Parameters<typeof originalSend>))
      }) as ChildProcess['send']
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  try {
    const app = `/apps/${GITHUB_INBOX_APP_ID}`
    await api('/sensors/github-prs', { config: { repositories: ['acme/web', 'acme/mobile'] } }, 'PATCH')
    const { decisionId } = await api<{ decisionId: string }>('/apps/install/github-inbox', {}, 'POST', 201)
    const { version } = await api<{ version: number }>(`/decisions/${decisionId}`)
    await api(`/decisions/${decisionId}/answer`, { clientRequestId: randomUUID(), expectedVersion: version, status: 'approved' })

    outputs.set('acme/web', [page([pr(4)])])
    outputs.set('acme/mobile', [page([])])
    await api(app + '/api/sync', {})

    // 1) Normal POST /watch under backpressure waits for terminal 200 (never 502 with silent write)
    backpressureEnabled = true
    const watched = await api(app + '/api/watch', { viewerLogin: 'damiao', key: 'acme/web#4', watched: true })
    assert.equal(backpressureWatchCount, 1)
    assert.equal(watched.prs.find((item) => item.key === 'acme/web#4')?.watched, true)

    // Close #4 so pruneClosed has a valid candidate in acme/web
    outputs.set('acme/web', [page([])])
    const withClosed = await api(app + '/api/sync', {})
    assert.deepEqual(withClosed.watchedClosed, ['acme/web#4'])

    // 2) Backpressured pruneClosed with delayed host_result MUST retain inFlight & config lock until terminal state
    holdNextHostResult = true
    const completionOrder: string[] = []
    const prunePromise = api(app + '/api/watch', { viewerLogin: 'damiao', pruneClosed: true }).then((result) => {
      completionOrder.push('prune')
      return result
    })
    await hostResultHeld
    assert.equal(backpressureWatchCount, 2)
    assert.ok(deferredHostResult.flush, 'expected configOnly host_result to be paused')

    // Concurrent config update removing acme/web MUST wait for the backpressured prune to finish
    const configUpdatePromise = api('/sensors/github-prs', { config: { repositories: ['acme/mobile'] } }, 'PATCH').then((result) => {
      completionOrder.push('config')
      return result
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 80))
    assert.deepEqual(completionOrder, [], 'neither prune nor config update may finish while backpressured prune is still in flight')

    // Directly verify on-disk connectors config & KV store remain untouched while config lock is held
    const diskConfigDuringHold = await readSensorConfigFile(directory)
    assert.deepEqual(diskConfigDuringHold.sensors['github-prs']?.config.repositories, ['acme/web', 'acme/mobile'])
    const kvPath = join(directory, 'apps', GITHUB_INBOX_APP_ID, 'data', 'kv-store.json')
    const kvDuringHold = JSON.parse(await readFile(kvPath, 'utf8')) as Record<string, Record<string, string>>
    assert.ok(kvDuringHold['watch:damiao']?.['acme/web#4'], 'star must remain on disk until backpressured prune completes')

    deferredHostResult.flush()
    const [pruned] = await Promise.all([prunePromise, configUpdatePromise])
    assert.deepEqual(completionOrder, ['prune', 'config'])
    assert.deepEqual(pruned.watchedClosed, [])
    const diskConfigAfter = await readSensorConfigFile(directory)
    assert.deepEqual(diskConfigAfter.sensors['github-prs']?.config.repositories, ['acme/mobile'])
    const kvAfter = JSON.parse(await readFile(kvPath, 'utf8')) as Record<string, Record<string, string>>
    assert.equal(kvAfter['watch:damiao']?.['acme/web#4'], undefined)
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreChildProcessOn()
  }
})

test('R5.2: late github.read host_result after worker timeout returns 504 without uncaught IPC errors and recovers cleanly', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r52-'))
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  let immediatePayload = JSON.stringify([page([pr(9)])])

  // Track the exact deferred promise per gh invocation
  let pendingCall: {
    notifyStarted: () => void
    promise: Promise<{ stdout: string; stderr: string }>
  } | null = null
  const armHang = () => {
    let notifyStarted!: () => void
    let resolve!: (value: { stdout: string; stderr: string }) => void
    let reject!: (error: CommandError) => void
    const started = new Promise<void>((done) => { notifyStarted = done })
    const promise = new Promise<{ stdout: string; stderr: string }>((res, rej) => {
      resolve = res
      reject = rej
    })
    pendingCall = { notifyStarted, promise }
    return { started, resolve, reject }
  }

  const runner: CommandRunner['Service'] = {
    run(request) {
      if (pendingCall) {
        const current = pendingCall
        pendingCall = null
        current.notifyStarted()
        return Effect.tryPromise({
          try: () => current.promise,
          catch: (error) => error instanceof CommandError
            ? error
            : new CommandError({ ...request, message: String(error), code: null, exitCode: 1, stdout: '', stderr: '' }),
        })
      }
      return Effect.succeed({ stdout: immediatePayload, stderr: '' })
    },
  }

  // Capture spawned worker ChildProcess instances so we can await real OS exit before resolving late host_call
  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const captured: { child: ChildProcess | null } = { child: null }
  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }
  ChildProcess.prototype.on = function captureChildOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && typeof this.send === 'function') {
      captured.child = this
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { requestTimeoutMs: 250 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const api = async <Type = Snapshot>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    assert.equal(response.status, status, payload)
    return JSON.parse(payload) as Type
  }

  const waitChildExit = async (child: ChildProcess | null) => {
    assert.ok(child, 'expected worker ChildProcess to be captured')
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
  }

  try {
    const app = `/apps/${GITHUB_INBOX_APP_ID}`
    await api('/sensors/github-prs', { config: { repositories: ['acme/web'] } }, 'PATCH')
    const { decisionId } = await api<{ decisionId: string }>('/apps/install/github-inbox', {}, 'POST', 201)
    const { version } = await api<{ version: number }>(`/decisions/${decisionId}`)
    await api(`/decisions/${decisionId}/answer`, { clientRequestId: randomUUID(), expectedVersion: version, status: 'approved' })

    // 1) Timeout while github.read is pending -> 504, wait for killed worker exit, then resolve late GraphQL data
    const lateSuccess = armHang()
    const timedOut1 = await api<{ code?: string }>(app + '/api/sync', {}, 'POST', 504)
    assert.equal(timedOut1.code, 'timeout')
    await lateSuccess.started
    const killedChild1 = captured.child
    await waitChildExit(killedChild1)
    assert.equal(killedChild1?.connected, false)
    assert.equal(
      await daemon.runtime.runPromise(Effect.gen(function* () {
        const host = yield* MiniAppHost
        return yield* host.activeWorkerCount()
      })),
      0,
    )

    // Deliver late success after worker IPC channel is closed
    lateSuccess.resolve({ stdout: JSON.stringify([page([pr(9)])]), stderr: '' })
    await new Promise<void>((resolve) => setTimeout(resolve, 80))
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])

    // 2) Timeout again -> deliver late rejection (exercises host_call catch path after channel close)
    const lateFailure = armHang()
    const timedOut2 = await api<{ code?: string }>(app + '/api/sync', {}, 'POST', 504)
    assert.equal(timedOut2.code, 'timeout')
    await lateFailure.started
    const killedChild2 = captured.child
    await waitChildExit(killedChild2)
    assert.equal(killedChild2?.connected, false)

    lateFailure.reject(new CommandError({
      command: 'gh',
      args: [],
      message: 'late command error',
      code: null,
      exitCode: 1,
      stdout: '',
      stderr: '',
    }))
    await new Promise<void>((resolve) => setTimeout(resolve, 80))
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])

    // 3) Host process stays alive and next requests succeed on a fresh worker
    immediatePayload = JSON.stringify([page([pr(12)])])
    const inboxAfterTimeout = await api(app + '/api/inbox')
    assert.equal(Array.isArray(inboxAfterTimeout.prs), true)
    const synced = await api(app + '/api/sync', {})
    assert.equal(synced.prs.some((item) => item.key === 'acme/web#12'), true)
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])

    // 4) Late gate_result (both success and rejection) after worker timeout drops cleanly with zero sends or uncaught errors
    const gateDir = await mkdtemp(join(tmpdir(), 'github-inbox-r52-gate-'))
    context.after(async () => { await rm(gateDir, { recursive: true, force: true }) })
    let pendingPropose: {
      notifyStarted: () => void
      promise: Promise<Decision>
    } | null = null
    const armProposeHang = () => {
      let notifyStarted!: () => void
      let resolve!: (value: Decision) => void
      let reject!: (error: Error) => void
      const started = new Promise<void>((done) => { notifyStarted = done })
      const promise = new Promise<Decision>((res, rej) => {
        resolve = res
        reject = rej
      })
      pendingPropose = { notifyStarted, promise }
      return { started, resolve, reject }
    }
    const makeDecision = (id: string): Decision => ({
      id: DecisionId.make(id),
      threadId: null,
      kind: 'external_write',
      status: 'pending',
      proposal: { title: 'Late gate fixture' },
      answer: null,
      version: 1,
      createdAt: timestamp(1),
      expiresAt: null,
    })

    const mockConversation = Layer.succeed(Conversation, {
      propose() {
        if (pendingPropose) {
          const current = pendingPropose
          pendingPropose = null
          current.notifyStarted()
          return Effect.tryPromise({
            try: () => current.promise,
            catch: (error) => new ValidationError({ message: error instanceof Error ? error.message : String(error) }),
          })
        }
        return Effect.succeed(makeDecision(`dec-${randomUUID()}`))
      },
    } as unknown as Conversation['Service'])

    const mockPlugins = Layer.succeed(PluginHost, {
      get: () => Effect.succeed(undefined),
      broadcast: () => Effect.void,
    } as unknown as PluginHost['Service'])

    const gateLayer = makeMiniAppLayer({ requestTimeoutMs: 250 }).pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(DaemonConfig, { directory: gateDir, token: 'test-token' }),
        mockPlugins,
        mockConversation,
      )),
    )
    const gateRuntime = ManagedRuntime.make(gateLayer)
    context.after(async () => { await gateRuntime.dispose() })

    const gateAppId = MiniAppId.make('late-gate-app')
    const gateManifest = {
      id: gateAppId,
      name: 'Late Gate App',
      version: 'v1',
      permissions: [] as string[],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'POST' as const, path: '/write', description: 'Request gated external write' }],
    }
    const gateBundle = buildMiniAppBundle({
      version: 'v1',
      manifest: {
        id: gateAppId,
        name: 'Late Gate App',
        permissions: [],
        endpoints: [{ method: 'POST', path: '/write', description: 'Request gated external write' }],
      },
      ui: '<!doctype html><html><body>gate</body></html>',
      server: `export default async function handle(req, ctx) {
  const pending = await ctx.requestExternalWrite({ title: 'Late Gate Write' })
  return { status: 200, body: { pending } }
}`,
    })
    await gateRuntime.runPromise(Effect.gen(function* () {
      const host = yield* MiniAppHost
      yield* host.installVersion({ appId: gateAppId, manifest: gateManifest, ...gateBundle, proposeEnable: false })
      yield* host.enableVersion(gateAppId, 'v1')
    }))

    const invokeGateWrite = () => gateRuntime.runPromise(Effect.gen(function* () {
      const host = yield* MiniAppHost
      return yield* host.invokeHttp({ appId: gateAppId, method: 'POST', path: '/write', body: {}, source: 'http' })
    }))

    // 4a) Late gate_result success after timeout
    const lateGateOk = armProposeHang()
    await assert.rejects(
      invokeGateWrite,
      (error: unknown) => error instanceof MiniAppError && error.code === 'timeout',
    )
    await lateGateOk.started
    const killedGate1 = captured.child
    await waitChildExit(killedGate1)
    assert.equal(killedGate1?.connected, false)
    lateGateOk.resolve(makeDecision('dec-late-ok'))
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])

    // 4b) Late gate_result rejection after timeout
    const lateGateErr = armProposeHang()
    await assert.rejects(
      invokeGateWrite,
      (error: unknown) => error instanceof MiniAppError && error.code === 'timeout',
    )
    await lateGateErr.started
    const killedGate2 = captured.child
    await waitChildExit(killedGate2)
    assert.equal(killedGate2?.connected, false)
    lateGateErr.reject(new Error('late propose failure'))
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])

    // 4c) Recovery: fresh worker handles normal external write gate -> pending_decision
    const recoveredGate = await invokeGateWrite()
    assert.equal(recoveredGate.kind, 'pending_decision')
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreChildProcessOn()
  }
})

test('R6.1: alive worker with disconnected IPC is evicted immediately without waiting for idleTimeoutMs, while healthy-channel send glitches do not evict', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r61-'))
  const { runner } = fixtureRunner()
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const wrappedChildren = new WeakSet<ChildProcess>()
  const spawnedChildren: ChildProcess[] = []
  let failNextHealthyRequestSend = false

  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }

  ChildProcess.prototype.on = function trackWorkerOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && !wrappedChildren.has(this) && typeof this.send === 'function') {
      wrappedChildren.add(this)
      spawnedChildren.push(this)
      const originalSend = this.send.bind(this)
      this.send = ((...args: unknown[]) => {
        const message = args[0] as { type?: string } | undefined
        const maybeCallback = args.at(-1)
        if (failNextHealthyRequestSend && message?.type === 'request' && this.connected) {
          failNextHealthyRequestSend = false
          if (typeof maybeCallback === 'function') {
            queueMicrotask(() => {
              (maybeCallback as (err: Error | null) => void)(new Error('transient healthy-channel send glitch'))
            })
          }
          return true
        }
        return originalSend(...(args as Parameters<typeof originalSend>))
      }) as ChildProcess['send']
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { idleTimeoutMs: 900 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }) })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const api = async <Type = Record<string, unknown>>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    assert.equal(response.status, status, payload)
    return JSON.parse(payload) as Type
  }

  try {
    // Install a Mini-App whose worker keeps an active timer and ignores SIGTERM so it stays alive after IPC disconnect
    const appId = 'alive-disconnect-app'
    const manifest = {
      id: MiniAppId.make(appId),
      name: 'Alive Disconnect App',
      version: 'v1',
      permissions: [] as string[],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'GET' as const, path: '/status', description: 'Read live worker status' }],
    }
    const bundle = buildMiniAppBundle({
      version: 'v1',
      manifest: {
        id: MiniAppId.make(appId),
        name: 'Alive Disconnect App',
        permissions: [],
        endpoints: [{ method: 'GET', path: '/status', description: 'Read live worker status' }],
      },
      ui: '<!doctype html><html><body>alive</body></html>',
      server: `const keepAlive = setInterval(() => {}, 60_000)
process.on('SIGTERM', () => {})
export default async function handle() {
  return { status: 200, body: { ok: true, pid: process.pid } }
}`,
    })
    const { decisionId } = await api<{ decisionId: string }>('/apps/install', {
      appId,
      version: bundle.version,
      manifest,
      files: bundle.files,
      proposeEnable: true,
    }, 'POST', 201)
    const { version } = await api<{ version: number }>(`/decisions/${decisionId}`)
    await api(`/decisions/${decisionId}/answer`, { clientRequestId: randomUUID(), expectedVersion: version, status: 'approved' })

    // 1) Initial request succeeds on first worker
    const first = await api<{ ok: boolean; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(first.ok, true)
    assert.equal(spawnedChildren.length, 1)
    const firstChild = spawnedChildren[0]!
    assert.equal(firstChild.pid, first.pid)

    // 2) Disconnect real worker IPC while process stays alive, and emit a local error event
    firstChild.disconnect()
    assert.equal(firstChild.connected, false)
    assert.equal(firstChild.exitCode, null)
    firstChild.emit('error', new Error('simulated ipc error on disconnected child'))

    // 3) Rapid retries well within idleTimeoutMs (900ms) recover immediately on a new worker
    const startedAt = Date.now()
    let secondPid: number | null = null
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await api<{ ok: boolean; pid: number }>(`/apps/${appId}/api/status`)
      assert.equal(res.ok, true)
      assert.notEqual(res.pid, first.pid, 'must not reuse disconnected worker')
      secondPid = secondPid ?? res.pid
      assert.equal(res.pid, secondPid, 'rapid retries should share the healthy replacement worker')
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
    }
    assert.ok(Date.now() - startedAt < 800, 'recovery must not wait for idleTimeoutMs')
    assert.equal(spawnedChildren.length, 2)
    const secondChild = spawnedChildren[1]!
    assert.equal(secondChild.connected, true)

    // 4) Wait for old worker's forced SIGKILL exit and emit a late error -> replacement worker stays intact
    if (firstChild.exitCode === null && firstChild.signalCode === null) {
      await new Promise<void>((resolve) => firstChild.once('exit', () => resolve()))
    }
    firstChild.emit('error', new Error('late error from already-exited old worker'))
    const afterOldExit = await api<{ ok: boolean; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(afterOldExit.pid, secondPid, 'old worker exit/error must not evict replacement worker')
    assert.equal(spawnedChildren.length, 2)

    // 5) One-off send failure on a STILL-HEALTHY channel returns 502 without evicting the healthy worker
    failNextHealthyRequestSend = true
    const glitch = await api<{ code?: string }>(`/apps/${appId}/api/status`, undefined, 'GET', 502)
    assert.equal(glitch.code, 'crashed')
    const afterGlitch = await api<{ ok: boolean; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(afterGlitch.ok, true)
    assert.equal(afterGlitch.pid, secondPid, 'healthy worker must remain reusable after a one-off send failure')
    assert.equal(spawnedChildren.length, 2)

    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreChildProcessOn()
  }
})

test('R7.1: concurrent waiters on a failing startup coalesce onto one replacement worker with zero orphan processes and bounded retries', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r71-'))
  const { runner } = fixtureRunner()
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const wrappedChildren = new WeakSet<ChildProcess>()
  const allSpawnedChildren: ChildProcess[] = []
  let onNextSpawn: ((child: ChildProcess) => void) | null = null

  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }

  ChildProcess.prototype.on = function trackStartupWorkerOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && !wrappedChildren.has(this) && typeof this.send === 'function') {
      wrappedChildren.add(this)
      allSpawnedChildren.push(this)
      const notify = onNextSpawn
      onNextSpawn = null
      notify?.(this)
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  let stopped = false
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { idleTimeoutMs: 180, requestTimeoutMs: 2500 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => {
    if (!stopped) {
      stopped = true
      await daemon.stop()
    }
    for (const child of allSpawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
    }
    await rm(directory, { recursive: true, force: true })
  })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const rawApi = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    return { status: response.status, body: JSON.parse(payload) as Record<string, unknown> }
  }
  const api = async <Type = Record<string, unknown>>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', expectedStatus = 200) => {
    const result = await rawApi(path, body, method)
    assert.equal(result.status, expectedStatus, JSON.stringify(result.body))
    return result.body as Type
  }

  const installAndApprove = async (appId: string, name: string, server: string) => {
    const manifest = {
      id: MiniAppId.make(appId),
      name,
      version: 'v1',
      permissions: [] as string[],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'GET' as const, path: '/status', description: 'Read status' }],
    }
    const bundle = buildMiniAppBundle({
      version: 'v1',
      manifest: {
        id: MiniAppId.make(appId),
        name,
        permissions: [],
        endpoints: [{ method: 'GET', path: '/status', description: 'Read status' }],
      },
      ui: '<!doctype html><html><body>status</body></html>',
      server,
    })
    const { decisionId } = await api<{ decisionId: string }>('/apps/install', {
      appId,
      version: bundle.version,
      manifest,
      files: bundle.files,
      proposeEnable: true,
    }, 'POST', 201)
    const { version } = await api<{ version: number }>(`/decisions/${decisionId}`)
    await api(`/decisions/${decisionId}/answer`, { clientRequestId: randomUUID(), expectedVersion: version, status: 'approved' })
  }

  const waitChildExit = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`worker pid ${child.pid} did not exit in time`)), 2000)
      child.once('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
  }

  const assertPidDead = (pid: number | undefined) => {
    assert.ok(typeof pid === 'number' && pid > 0)
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH')
  }

  const activeWorkerCount = () => daemon.runtime.runPromise(Effect.gen(function* () {
    const host = yield* MiniAppHost
    return yield* host.activeWorkerCount()
  }))

  try {
    // 1) Slow-start app: 1 spawner + 5 concurrent waiters -> disconnect unready worker -> all 5 waiters coalesce onto ONE replacement PID
    const slowAppId = 'slow-start-app'
    await installAndApprove(
      slowAppId,
      'Slow Start App',
      `await new Promise((resolve) => setTimeout(resolve, 350))
export default async function handle() {
  return { status: 200, body: { ok: true, pid: process.pid } }
}`,
    )

    const firstSpawned = new Promise<ChildProcess>((resolve) => { onNextSpawn = resolve })
    const initialReq = rawApi(`/apps/${slowAppId}/api/status`)
    const unreadyChild = await firstSpawned
    const waiterReqs = Array.from({ length: 5 }, () => rawApi(`/apps/${slowAppId}/api/status`))

    // Wait briefly while startup is still in progress: must still have only 1 spawned worker
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    assert.equal(allSpawnedChildren.length, 1, 'concurrent startup waiters must share the initial worker')
    assert.equal(unreadyChild.exitCode, null)

    // Disconnect real IPC on the unready worker
    unreadyChild.disconnect()
    const [initialRes, ...waiterResults] = await Promise.all([initialReq, ...waiterReqs])
    assert.equal(initialRes.status, 502)
    assert.equal(initialRes.body.code, 'crashed')

    const replacementPids = new Set<number>()
    for (const res of waiterResults) {
      assert.equal(res.status, 200, JSON.stringify(res.body))
      assert.equal(res.body.ok, true)
      assert.equal(typeof res.body.pid, 'number')
      assert.notEqual(res.body.pid, unreadyChild.pid)
      replacementPids.add(res.body.pid as number)
    }
    assert.equal(replacementPids.size, 1, `all concurrent waiters must share one replacement PID, got ${[...replacementPids].join(',')}`)
    assert.equal(allSpawnedChildren.length, 2, 'must spawn at most one replacement worker')

    const replacementPid = [...replacementPids][0]!
    const registeredChild = allSpawnedChildren[1]!
    assert.equal(registeredChild.pid, replacementPid)
    assert.equal(await activeWorkerCount(), 1)

    // Immediate follow-up request hits the exact same registered replacement worker
    const followUp = await api<{ ok: boolean; pid: number }>(`/apps/${slowAppId}/api/status`)
    assert.equal(followUp.pid, replacementPid)
    assert.equal(allSpawnedChildren.length, 2)

    // Idle reclaim clears activeWorkerCount and leaves ZERO alive child processes
    await Promise.all(allSpawnedChildren.map(waitChildExit))
    assert.equal(await activeWorkerCount(), 0)
    for (const child of allSpawnedChildren) {
      assertPidDead(child.pid)
    }

    // 2) Permanently crashing startup under high concurrency: bounded spawns (<= 2) and zero residual children
    const crashAppId = 'always-crash-app'
    await installAndApprove(
      crashAppId,
      'Always Crash App',
      `await new Promise((resolve) => setTimeout(resolve, 80))
throw new Error('permanent startup crash')`,
    )
    const beforeCrashSpawns = allSpawnedChildren.length
    const crashResults = await Promise.all(
      Array.from({ length: 6 }, () => rawApi(`/apps/${crashAppId}/api/status`)),
    )
    for (const res of crashResults) {
      assert.equal(res.status, 502)
      assert.equal(res.body.code, 'crashed')
    }
    const crashSpawnCount = allSpawnedChildren.length - beforeCrashSpawns
    assert.ok(crashSpawnCount >= 1 && crashSpawnCount <= 2, `permanent crash must bound concurrent spawns to <= 2, got ${crashSpawnCount}`)
    await Promise.all(allSpawnedChildren.slice(beforeCrashSpawns).map(waitChildExit))
    assert.equal(await activeWorkerCount(), 0)
    for (const child of allSpawnedChildren.slice(beforeCrashSpawns)) {
      assertPidDead(child.pid)
    }

    // 3) Host shutdown (daemon.stop) cleans up active worker with zero leftover PIDs
    const liveBeforeStop = await api<{ ok: boolean; pid: number }>(`/apps/${slowAppId}/api/status`)
    assert.equal(liveBeforeStop.ok, true)
    assert.equal(await activeWorkerCount(), 1)
    stopped = true
    await daemon.stop()
    await Promise.all(allSpawnedChildren.map(waitChildExit))
    for (const child of allSpawnedChildren) {
      assertPidDead(child.pid)
    }

    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreChildProcessOn()
  }
})

test('R8.1: enableVersion and rollbackApp stop stale startup waiters from respawning old version when new version has no worker', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r81-'))
  const { runner } = fixtureRunner()
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const wrappedChildren = new WeakSet<ChildProcess>()
  const allSpawnedChildren: ChildProcess[] = []
  let onNextSpawn: ((child: ChildProcess) => void) | null = null

  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }

  ChildProcess.prototype.on = function trackR81WorkerOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && !wrappedChildren.has(this) && typeof this.send === 'function') {
      wrappedChildren.add(this)
      allSpawnedChildren.push(this)
      const notify = onNextSpawn
      onNextSpawn = null
      notify?.(this)
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  let stopped = false
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { idleTimeoutMs: 220, requestTimeoutMs: 2500 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => {
    if (!stopped) {
      stopped = true
      await daemon.stop()
    }
    for (const child of allSpawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
    }
    await rm(directory, { recursive: true, force: true })
  })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const rawApi = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    return { status: response.status, body: JSON.parse(payload) as Record<string, unknown> }
  }
  const api = async <Type = Record<string, unknown>>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', expectedStatus = 200) => {
    const result = await rawApi(path, body, method)
    assert.equal(result.status, expectedStatus, JSON.stringify(result.body))
    return result.body as Type
  }

  const installVersion = async (appId: string, version: string, delayMs: number, proposeEnable: boolean) => {
    const manifest = {
      id: MiniAppId.make(appId),
      name: 'Version Switch App',
      version,
      permissions: [] as string[],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'GET' as const, path: '/status', description: 'Read version and pid' }],
    }
    const bundle = buildMiniAppBundle({
      version,
      manifest: {
        id: MiniAppId.make(appId),
        name: 'Version Switch App',
        permissions: [],
        endpoints: [{ method: 'GET', path: '/status', description: 'Read version and pid' }],
      },
      ui: `<!doctype html><html><body>${version}</body></html>`,
      server: `await new Promise((resolve) => setTimeout(resolve, ${delayMs}))
export default async function handle() {
  return { status: 200, body: { ok: true, version: ${JSON.stringify(version)}, pid: process.pid } }
}`,
    })
    const installed = await api<{ decisionId: string | null }>('/apps/install', {
      appId,
      version: bundle.version,
      manifest,
      files: bundle.files,
      proposeEnable,
    }, 'POST', 201)
    if (proposeEnable && installed.decisionId) {
      const { version: decisionVersion } = await api<{ version: number }>(`/decisions/${installed.decisionId}`)
      await api(`/decisions/${installed.decisionId}/answer`, {
        clientRequestId: randomUUID(),
        expectedVersion: decisionVersion,
        status: 'approved',
      })
    }
  }

  const waitChildExit = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`worker pid ${child.pid} did not exit in time`)), 2000)
      child.once('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
  }
  const assertPidDead = (pid: number | undefined) => {
    assert.ok(typeof pid === 'number' && pid > 0)
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH')
  }
  const activeWorkerCount = () => daemon.runtime.runPromise(Effect.gen(function* () {
    const host = yield* MiniAppHost
    return yield* host.activeWorkerCount()
  }))

  try {
    const appId = 'version-switch-r81'
    await installVersion(appId, 'v1', 420, true)
    await installVersion(appId, 'v2', 320, false)

    // 1) v1 slow startup + 5 concurrent waiters -> enableVersion(v2) without pre-warming v2 worker
    const v1Spawned = new Promise<ChildProcess>((resolve) => { onNextSpawn = resolve })
    const initialV1Req = rawApi(`/apps/${appId}/api/status`)
    const v1Child = await v1Spawned
    const v1Waiters = Array.from({ length: 5 }, () => rawApi(`/apps/${appId}/api/status`))
    await new Promise<void>((resolve) => setTimeout(resolve, 90))
    assert.equal(allSpawnedChildren.length, 1)

    await daemon.runtime.runPromise(Effect.gen(function* () {
      const host = yield* MiniAppHost
      yield* host.enableVersion(MiniAppId.make(appId), 'v2')
    }))

    const v1Results = await Promise.all([initialV1Req, ...v1Waiters])
    for (const res of v1Results) {
      assert.equal(res.status, 502, `stale v1 waiter must fail with 502 instead of serving v1: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.code, 'crashed')
    }
    assert.equal(allSpawnedChildren.length, 1, 'stale v1 waiters must NOT respawn v1 after enableVersion(v2)')
    await waitChildExit(v1Child)
    assertPidDead(v1Child.pid)
    assert.equal(await activeWorkerCount(), 0)

    // Fresh request spawns v2 cleanly and returns 200 v2
    const v2First = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(v2First.version, 'v2')
    assert.equal(allSpawnedChildren.length, 2)
    await waitChildExit(allSpawnedChildren[1]!)
    assert.equal(await activeWorkerCount(), 0)

    // 2) Same protection during rollbackApp(v2 -> v1) with no registered v1 worker
    const v2SlowSpawned = new Promise<ChildProcess>((resolve) => { onNextSpawn = resolve })
    const initialV2Req = rawApi(`/apps/${appId}/api/status`)
    const v2SlowChild = await v2SlowSpawned
    const v2Waiters = Array.from({ length: 4 }, () => rawApi(`/apps/${appId}/api/status`))
    await new Promise<void>((resolve) => setTimeout(resolve, 90))
    assert.equal(allSpawnedChildren.length, 3)

    await daemon.runtime.runPromise(Effect.gen(function* () {
      const host = yield* MiniAppHost
      yield* host.rollback(MiniAppId.make(appId))
    }))

    const v2Results = await Promise.all([initialV2Req, ...v2Waiters])
    for (const res of v2Results) {
      assert.equal(res.status, 502, `stale v2 waiter must fail with 502 after rollback: ${JSON.stringify(res.body)}`)
      assert.equal(res.body.code, 'crashed')
    }
    assert.equal(allSpawnedChildren.length, 3, 'stale v2 waiters must NOT respawn v2 after rollbackApp')
    await waitChildExit(v2SlowChild)
    assertPidDead(v2SlowChild.pid)
    assert.equal(await activeWorkerCount(), 0)

    // Fresh request after rollback runs cleanly on v1
    const v1AfterRollback = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(v1AfterRollback.version, 'v1')
    assert.equal(allSpawnedChildren.length, 4)

    stopped = true
    await daemon.stop()
    await Promise.all(allSpawnedChildren.map(waitChildExit))
    for (const child of allSpawnedChildren) {
      assertPidDead(child.pid)
    }
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreChildProcessOn()
  }
})

test('R8.2: stale v1 request paused before getOrSpawnWorker cannot evict live v2 worker or respawn v1', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r82-'))
  const { runner } = fixtureRunner()
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const wrappedChildren = new WeakSet<ChildProcess>()
  const allSpawnedChildren: ChildProcess[] = []
  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }
  ChildProcess.prototype.on = function trackR82WorkerOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && !wrappedChildren.has(this) && typeof this.send === 'function') {
      wrappedChildren.add(this)
      allSpawnedChildren.push(this)
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  // Controllable pause on ONE read of v1/manifest.json and ONE realpath(dataDir) via live builtin ESM export sync
  const originalReadFile = fsPromises.readFile
  const originalRealpath = fsPromises.realpath
  let pauseNextV1Manifest = false
  let pauseNextDataRealpath = false
  let v1ManifestPausedResolve: (() => void) | null = null
  const v1ManifestPaused = new Promise<void>((resolve) => { v1ManifestPausedResolve = resolve })
  const v1ManifestGate: { release: (() => void) | null } = { release: null }
  let dataRealpathPausedResolve: (() => void) | null = null
  const dataRealpathPaused = new Promise<void>((resolve) => { dataRealpathPausedResolve = resolve })
  const dataRealpathGate: { release: (() => void) | null } = { release: null }

  const restoreFsPromises = () => {
    fsPromises.readFile = originalReadFile
    fsPromises.realpath = originalRealpath
    syncBuiltinESMExports()
  }
  fsPromises.readFile = (async function patchedReadFile(this: unknown, target: unknown, ...rest: unknown[]) {
    if (pauseNextV1Manifest && typeof target === 'string' && target.endsWith('/versions/v1/manifest.json')) {
      pauseNextV1Manifest = false
      v1ManifestPausedResolve?.()
      await new Promise<void>((resolve) => { v1ManifestGate.release = resolve })
    }
    return (originalReadFile as (...args: unknown[]) => Promise<unknown>).apply(this, [target, ...rest])
  }) as typeof fsPromises.readFile
  fsPromises.realpath = (async function patchedRealpath(this: unknown, target: unknown, ...rest: unknown[]) {
    if (pauseNextDataRealpath && typeof target === 'string' && target.endsWith('/version-evict-r82/data')) {
      pauseNextDataRealpath = false
      dataRealpathPausedResolve?.()
      await new Promise<void>((resolve) => { dataRealpathGate.release = resolve })
    }
    return (originalRealpath as (...args: unknown[]) => Promise<unknown>).apply(this, [target, ...rest])
  }) as typeof fsPromises.realpath
  syncBuiltinESMExports()
  context.after(restoreFsPromises)

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  let stopped = false
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { idleTimeoutMs: 1_500, requestTimeoutMs: 2500 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => {
    if (!stopped) {
      stopped = true
      await daemon.stop()
    }
    for (const child of allSpawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
    }
    await rm(directory, { recursive: true, force: true })
  })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const rawApi = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    return { status: response.status, body: JSON.parse(payload) as Record<string, unknown> }
  }
  const api = async <Type = Record<string, unknown>>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', expectedStatus = 200) => {
    const result = await rawApi(path, body, method)
    assert.equal(result.status, expectedStatus, JSON.stringify(result.body))
    return result.body as Type
  }

  const installVersion = async (appId: string, version: string, proposeEnable: boolean) => {
    const manifest = {
      id: MiniAppId.make(appId),
      name: 'Version Evict App',
      version,
      permissions: [] as string[],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'GET' as const, path: '/status', description: 'Read version and pid' }],
    }
    const bundle = buildMiniAppBundle({
      version,
      manifest: {
        id: MiniAppId.make(appId),
        name: 'Version Evict App',
        permissions: [],
        endpoints: [{ method: 'GET', path: '/status', description: 'Read version and pid' }],
      },
      ui: `<!doctype html><html><body>${version}</body></html>`,
      server: `export default async function handle() {
  return { status: 200, body: { ok: true, version: ${JSON.stringify(version)}, pid: process.pid } }
}`,
    })
    const installed = await api<{ decisionId: string | null }>('/apps/install', {
      appId,
      version: bundle.version,
      manifest,
      files: bundle.files,
      proposeEnable,
    }, 'POST', 201)
    if (proposeEnable && installed.decisionId) {
      const { version: decisionVersion } = await api<{ version: number }>(`/decisions/${installed.decisionId}`)
      await api(`/decisions/${installed.decisionId}/answer`, {
        clientRequestId: randomUUID(),
        expectedVersion: decisionVersion,
        status: 'approved',
      })
    }
  }

  const waitChildExit = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`worker pid ${child.pid} did not exit in time`)), 2000)
      child.once('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
  }
  const assertPidDead = (pid: number | undefined) => {
    assert.ok(typeof pid === 'number' && pid > 0)
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH')
  }

  try {
    const appId = 'version-evict-r82'
    await installVersion(appId, 'v1', true)
    await installVersion(appId, 'v2', false)

    // 1) Pause stale v1 request on v1/manifest.json -> enable v2 & start live v2 worker -> release stale request
    pauseNextV1Manifest = true
    const staleManifestReq = rawApi(`/apps/${appId}/api/status`)
    await v1ManifestPaused
    assert.ok(v1ManifestGate.release, 'expected v1/manifest.json read to pause')

    await daemon.runtime.runPromise(Effect.gen(function* () {
      const host = yield* MiniAppHost
      yield* host.enableVersion(MiniAppId.make(appId), 'v2')
    }))
    const liveV2 = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(liveV2.version, 'v2')
    assert.equal(allSpawnedChildren.length, 1)

    v1ManifestGate.release()
    const staleManifestRes = await staleManifestReq
    assert.equal(staleManifestRes.status, 502, JSON.stringify(staleManifestRes.body))
    assert.equal(staleManifestRes.body.code, 'crashed')
    assert.equal(allSpawnedChildren.length, 1, 'stale v1 request must NOT spawn a v1 worker')

    const followUpV2 = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(followUpV2.version, 'v2')
    assert.equal(followUpV2.pid, liveV2.pid, 'live v2 worker PID must remain intact and un-evicted')
    assert.equal(allSpawnedChildren.length, 1)

    // 2) Also verify stale request paused inside getOrSpawnWorker (realpath(dataDir)) cannot evict live worker
    await daemon.runtime.runPromise(Effect.gen(function* () {
      const host = yield* MiniAppHost
      yield* host.rollback(MiniAppId.make(appId))
    }))
    pauseNextDataRealpath = true
    const staleDataReq = rawApi(`/apps/${appId}/api/status`)
    await dataRealpathPaused
    assert.ok(dataRealpathGate.release, 'expected getOrSpawnWorker dataDir realpath to pause')

    await daemon.runtime.runPromise(Effect.gen(function* () {
      const host = yield* MiniAppHost
      yield* host.enableVersion(MiniAppId.make(appId), 'v2')
    }))
    const liveV2Second = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(liveV2Second.version, 'v2')
    const spawnsBeforeRelease = allSpawnedChildren.length

    dataRealpathGate.release()
    const staleDataRes = await staleDataReq
    assert.equal(staleDataRes.status, 502, JSON.stringify(staleDataRes.body))
    assert.equal(staleDataRes.body.code, 'crashed')
    assert.equal(allSpawnedChildren.length, spawnsBeforeRelease)

    const followUpV2Second = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(followUpV2Second.version, 'v2')
    assert.equal(followUpV2Second.pid, liveV2Second.pid, 'live v2 worker must not be evicted by stale request inside getOrSpawnWorker')
    assert.equal(allSpawnedChildren.length, spawnsBeforeRelease)

    stopped = true
    await daemon.stop()
    await Promise.all(allSpawnedChildren.map(waitChildExit))
    for (const child of allSpawnedChildren) {
      assertPidDead(child.pid)
    }
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreFsPromises()
    restoreChildProcessOn()
  }
})

test('R9.1: concurrent /status during rename(current) visibility window does not prematurely start or mis-kill target worker on enableVersion and rollbackApp', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r91-'))
  const { runner } = fixtureRunner()
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const wrappedChildren = new WeakSet<ChildProcess>()
  const allSpawnedChildren: ChildProcess[] = []
  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }
  ChildProcess.prototype.on = function trackR91WorkerOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && !wrappedChildren.has(this) && typeof this.send === 'function') {
      wrappedChildren.add(this)
      allSpawnedChildren.push(this)
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  // Allow real OS rename(current) to complete and become visible on disk, then pause Promise delivery.
  const originalRename = fsPromises.rename
  const appId = 'version-window-r91'
  let renameGate: {
    notifyVisible: () => void
    release: () => void
    wait: Promise<void>
  } | null = null
  const armPostRenamePause = () => {
    let notifyVisible!: () => void
    let release!: () => void
    const visible = new Promise<void>((resolve) => { notifyVisible = resolve })
    const wait = new Promise<void>((resolve) => { release = resolve })
    renameGate = { notifyVisible, release, wait }
    return { visible, release }
  }
  const restoreFsPromises = () => {
    fsPromises.rename = originalRename
    syncBuiltinESMExports()
  }
  fsPromises.rename = (async function patchedRename(this: unknown, oldPath: unknown, newPath: unknown) {
    await (originalRename as (a: unknown, b: unknown) => Promise<void>).call(this, oldPath, newPath)
    if (renameGate && typeof newPath === 'string' && newPath.endsWith(`/${appId}/current`)) {
      const currentGate = renameGate
      renameGate = null
      currentGate.notifyVisible()
      await currentGate.wait
    }
  }) as typeof fsPromises.rename
  syncBuiltinESMExports()
  context.after(restoreFsPromises)

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  let stopped = false
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { idleTimeoutMs: 1_500, requestTimeoutMs: 2500 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => {
    if (!stopped) {
      stopped = true
      await daemon.stop()
    }
    for (const child of allSpawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
    }
    await rm(directory, { recursive: true, force: true })
  })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const rawApi = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    return { status: response.status, body: JSON.parse(payload) as Record<string, unknown> }
  }
  const api = async <Type = Record<string, unknown>>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', expectedStatus = 200) => {
    const result = await rawApi(path, body, method)
    assert.equal(result.status, expectedStatus, JSON.stringify(result.body))
    return result.body as Type
  }

  const installVersion = async (version: string, proposeEnable: boolean) => {
    const manifest = {
      id: MiniAppId.make(appId),
      name: 'Version Window App',
      version,
      permissions: [] as string[],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'GET' as const, path: '/status', description: 'Read version and pid' }],
    }
    const bundle = buildMiniAppBundle({
      version,
      manifest: {
        id: MiniAppId.make(appId),
        name: 'Version Window App',
        permissions: [],
        endpoints: [{ method: 'GET', path: '/status', description: 'Read version and pid' }],
      },
      ui: `<!doctype html><html><body>${version}</body></html>`,
      server: `export default async function handle() {
  return { status: 200, body: { ok: true, version: ${JSON.stringify(version)}, pid: process.pid } }
}`,
    })
    const installed = await api<{ decisionId: string | null }>('/apps/install', {
      appId,
      version: bundle.version,
      manifest,
      files: bundle.files,
      proposeEnable,
    }, 'POST', 201)
    if (proposeEnable && installed.decisionId) {
      const { version: decisionVersion } = await api<{ version: number }>(`/decisions/${installed.decisionId}`)
      await api(`/decisions/${installed.decisionId}/answer`, {
        clientRequestId: randomUUID(),
        expectedVersion: decisionVersion,
        status: 'approved',
      })
    }
  }

  const waitChildExit = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`worker pid ${child.pid} did not exit in time`)), 2000)
      child.once('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
  }
  const assertPidDead = (pid: number | undefined) => {
    assert.ok(typeof pid === 'number' && pid > 0)
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH')
  }
  const activeWorkerCount = () => daemon.runtime.runPromise(Effect.gen(function* () {
    const host = yield* MiniAppHost
    return yield* host.activeWorkerCount()
  }))

  try {
    await installVersion('v1', true)
    await installVersion('v2', false)

    // Warm v1 worker
    const initialV1 = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(initialV1.version, 'v1')
    assert.equal(allSpawnedChildren.length, 1)

    // 1) enableVersion(v2): pause AFTER real rename(current) is visible on disk
    const enablePause = armPostRenamePause()
    const enablePromise = api<{ version: string; previousVersion: string | null }>(`/apps/${appId}/enable`, { version: 'v2' }, 'POST', 200)
    await enablePause.visible
    assert.equal(await readlink(join(directory, 'apps', appId, 'current')), join('versions', 'v2'))

    // Concurrent /status during publish window must fail retryably without prematurely spawning v2
    const duringEnable = await rawApi(`/apps/${appId}/api/status`)
    assert.equal(duringEnable.status, 502, JSON.stringify(duringEnable.body))
    assert.equal(duringEnable.body.code, 'crashed')
    assert.equal(allSpawnedChildren.length, 1, 'must not spawn target v2 worker before publish commits')

    enablePause.release()
    const enabled = await enablePromise
    assert.equal(enabled.version, 'v2')
    assert.equal(enabled.previousVersion, 'v1')
    await waitChildExit(allSpawnedChildren[0]!)
    assert.equal(await activeWorkerCount(), 0)

    // Subsequent requests spawn ONE healthy v2 worker and keep reusing the exact same PID
    const v2First = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    const v2Second = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(v2First.version, 'v2')
    assert.equal(v2Second.pid, v2First.pid)
    assert.equal(allSpawnedChildren.length, 2)

    // 2) rollbackApp(v2 -> v1): pause AFTER real rename(current) is visible on disk
    const rollbackPause = armPostRenamePause()
    const rollbackPromise = api<{ version: string; previousVersion: string | null }>(`/apps/${appId}/rollback`, {}, 'POST', 200)
    await rollbackPause.visible
    assert.equal(await readlink(join(directory, 'apps', appId, 'current')), join('versions', 'v1'))

    const duringRollback = await rawApi(`/apps/${appId}/api/status`)
    assert.equal(duringRollback.status, 502, JSON.stringify(duringRollback.body))
    assert.equal(duringRollback.body.code, 'crashed')
    assert.equal(allSpawnedChildren.length, 2, 'must not spawn target v1 worker before rollback commits')

    rollbackPause.release()
    const rolledBack = await rollbackPromise
    assert.equal(rolledBack.version, 'v1')
    await waitChildExit(allSpawnedChildren[1]!)
    assert.equal(await activeWorkerCount(), 0)

    // Subsequent requests spawn ONE healthy v1 worker and keep reusing the exact same PID
    const v1AfterFirst = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    const v1AfterSecond = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(v1AfterFirst.version, 'v1')
    assert.equal(v1AfterSecond.pid, v1AfterFirst.pid)
    assert.equal(allSpawnedChildren.length, 3)

    stopped = true
    await daemon.stop()
    await Promise.all(allSpawnedChildren.map(waitChildExit))
    for (const child of allSpawnedChildren) {
      assertPidDead(child.pid)
    }
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreFsPromises()
    restoreChildProcessOn()
  }
})

test('R9.2: failed state.json write during enableVersion or rollbackApp rolls back current symlink cleanly so retry and rollback succeed', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'github-inbox-r92-'))
  const { runner } = fixtureRunner()
  const uncaught: unknown[] = []
  const unhandled: unknown[] = []
  const onUncaught = (error: unknown) => { uncaught.push(error) }
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUnhandled)
  context.after(() => {
    process.off('uncaughtException', onUncaught)
    process.off('unhandledRejection', onUnhandled)
  })

  const ownOnDescriptor = Object.getOwnPropertyDescriptor(ChildProcess.prototype, 'on')
  const inheritedOn = ChildProcess.prototype.on
  const wrappedChildren = new WeakSet<ChildProcess>()
  const allSpawnedChildren: ChildProcess[] = []
  const restoreChildProcessOn = () => {
    if (ownOnDescriptor) {
      Object.defineProperty(ChildProcess.prototype, 'on', ownOnDescriptor)
    } else {
      Reflect.deleteProperty(ChildProcess.prototype, 'on')
    }
  }
  ChildProcess.prototype.on = function trackR92WorkerOn(this: ChildProcess, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === 'message' && !wrappedChildren.has(this) && typeof this.send === 'function') {
      wrappedChildren.add(this)
      allSpawnedChildren.push(this)
    }
    return inheritedOn.call(this, event as never, listener as never)
  } as typeof ChildProcess.prototype.on
  context.after(restoreChildProcessOn)

  // Inject single-shot ENOSPC on state.json atomic rename
  const originalRename = fsPromises.rename
  const appId = 'version-txn-r92'
  let failNextStateRename = false
  const restoreFsPromises = () => {
    fsPromises.rename = originalRename
    syncBuiltinESMExports()
  }
  fsPromises.rename = (async function patchedStateRename(this: unknown, oldPath: unknown, newPath: unknown) {
    if (failNextStateRename && typeof newPath === 'string' && newPath.endsWith(`/${appId}/state.json`)) {
      failNextStateRename = false
      const err = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      throw err
    }
    return (originalRename as (a: unknown, b: unknown) => Promise<void>).call(this, oldPath, newPath)
  }) as typeof fsPromises.rename
  syncBuiltinESMExports()
  context.after(restoreFsPromises)

  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startDaemon>>
  let stopped = false
  try {
    daemon = await startDaemon({
      port: 0,
      commandRunner: Layer.succeed(CommandRunner, runner),
      miniApp: { idleTimeoutMs: 1_500, requestTimeoutMs: 2500 },
      connectors: { autoPoll: false },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  context.after(async () => {
    if (!stopped) {
      stopped = true
      await daemon.stop()
    }
    for (const child of allSpawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
    }
    await rm(directory, { recursive: true, force: true })
  })

  const { token } = await daemon.runtime.runPromise(DaemonConfig)
  const rawApi = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const address = daemon.server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.text()
    return { status: response.status, body: JSON.parse(payload) as Record<string, unknown> }
  }
  const api = async <Type = Record<string, unknown>>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', expectedStatus = 200) => {
    const result = await rawApi(path, body, method)
    assert.equal(result.status, expectedStatus, JSON.stringify(result.body))
    return result.body as Type
  }

  const installVersion = async (version: string, proposeEnable: boolean) => {
    const manifest = {
      id: MiniAppId.make(appId),
      name: 'Version Txn App',
      version,
      permissions: [] as string[],
      uiEntry: 'ui/index.html',
      serverEntry: 'server/index.mjs',
      endpoints: [{ method: 'GET' as const, path: '/status', description: 'Read version and pid' }],
    }
    const bundle = buildMiniAppBundle({
      version,
      manifest: {
        id: MiniAppId.make(appId),
        name: 'Version Txn App',
        permissions: [],
        endpoints: [{ method: 'GET', path: '/status', description: 'Read version and pid' }],
      },
      ui: `<!doctype html><html><body>${version}</body></html>`,
      server: `export default async function handle() {
  return { status: 200, body: { ok: true, version: ${JSON.stringify(version)}, pid: process.pid } }
}`,
    })
    const installed = await api<{ decisionId: string | null }>('/apps/install', {
      appId,
      version: bundle.version,
      manifest,
      files: bundle.files,
      proposeEnable,
    }, 'POST', 201)
    if (proposeEnable && installed.decisionId) {
      const { version: decisionVersion } = await api<{ version: number }>(`/decisions/${installed.decisionId}`)
      await api(`/decisions/${installed.decisionId}/answer`, {
        clientRequestId: randomUUID(),
        expectedVersion: decisionVersion,
        status: 'approved',
      })
    }
  }

  const waitChildExit = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`worker pid ${child.pid} did not exit in time`)), 2000)
      child.once('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
  }
  const assertPidDead = (pid: number | undefined) => {
    assert.ok(typeof pid === 'number' && pid > 0)
    assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH')
  }

  try {
    await installVersion('v1', true)
    await installVersion('v2', false)

    const appDir = join(directory, 'apps', appId)
    const statePath = join(appDir, 'state.json')
    const currentLink = join(appDir, 'current')

    const v1Initial = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(v1Initial.version, 'v1')

    // 1) Inject ENOSPC on state.json rename during enableVersion(v2) -> fails cleanly & rolls back `current` to v1
    failNextStateRename = true
    const failedEnable = await rawApi(`/apps/${appId}/enable`, { version: 'v2' }, 'POST')
    assert.equal(failedEnable.status, 502, JSON.stringify(failedEnable.body))
    assert.equal(await readlink(currentLink), join('versions', 'v1'), 'current symlink must roll back to v1 on state.json failure')
    const stateAfterFailedEnable = JSON.parse(await readFile(statePath, 'utf8')) as { enabledVersion: string; previousVersion: string | null }
    assert.equal(stateAfterFailedEnable.enabledVersion, 'v1')
    const statusStillV1 = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(statusStillV1.version, 'v1')
    assert.equal(statusStillV1.pid, v1Initial.pid)

    // Retry enableVersion(v2) now that fault is cleared -> commits both current and state.json with previousVersion: 'v1'
    const retriedEnable = await api<{ version: string; previousVersion: string | null }>(`/apps/${appId}/enable`, { version: 'v2' }, 'POST', 200)
    assert.equal(retriedEnable.version, 'v2')
    assert.equal(retriedEnable.previousVersion, 'v1')
    assert.equal(await readlink(currentLink), join('versions', 'v2'))
    const stateAfterRetry = JSON.parse(await readFile(statePath, 'utf8')) as { enabledVersion: string; previousVersion: string | null }
    assert.equal(stateAfterRetry.enabledVersion, 'v2')
    assert.equal(stateAfterRetry.previousVersion, 'v1')
    const v2Live = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(v2Live.version, 'v2')

    // 2) Inject ENOSPC on state.json rename during rollbackApp(v2 -> v1) -> rolls back `current` to v2, then retry succeeds (NOT 409)
    failNextStateRename = true
    const failedRollback = await rawApi(`/apps/${appId}/rollback`, {}, 'POST')
    assert.equal(failedRollback.status, 502, JSON.stringify(failedRollback.body))
    assert.equal(await readlink(currentLink), join('versions', 'v2'), 'current symlink must roll back to v2 when rollback state.json fails')
    const stateAfterFailedRollback = JSON.parse(await readFile(statePath, 'utf8')) as { enabledVersion: string; previousVersion: string | null }
    assert.equal(stateAfterFailedRollback.enabledVersion, 'v2')
    assert.equal(stateAfterFailedRollback.previousVersion, 'v1')
    const statusStillV2 = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(statusStillV2.version, 'v2')
    assert.equal(statusStillV2.pid, v2Live.pid)

    const retriedRollback = await api<{ version: string; previousVersion: string | null }>(`/apps/${appId}/rollback`, {}, 'POST', 200)
    assert.equal(retriedRollback.version, 'v1')
    assert.equal(await readlink(currentLink), join('versions', 'v1'))
    const v1AfterRollback = await api<{ ok: boolean; version: string; pid: number }>(`/apps/${appId}/api/status`)
    assert.equal(v1AfterRollback.version, 'v1')

    // 3) Split-metadata idempotent repair safety net: if disk current is already v2 while state.json still says v1, enableVersion(v2) repairs history so rollback works
    await rm(currentLink, { force: true })
    await symlink(join('versions', 'v2'), currentLink)
    await writeFile(statePath, JSON.stringify({
      enabledVersion: 'v1',
      previousVersion: null,
      history: [],
      pendingVersion: 'v2',
      updatedAt: timestamp(2),
    }, null, 2))
    const repairedEnable = await api<{ version: string; previousVersion: string | null }>(`/apps/${appId}/enable`, { version: 'v2' }, 'POST', 200)
    assert.equal(repairedEnable.version, 'v2')
    assert.equal(repairedEnable.previousVersion, 'v1')
    const rollbackAfterRepair = await api<{ version: string }>(`/apps/${appId}/rollback`, {}, 'POST', 200)
    assert.equal(rollbackAfterRepair.version, 'v1')

    stopped = true
    await daemon.stop()
    await Promise.all(allSpawnedChildren.map(waitChildExit))
    for (const child of allSpawnedChildren) {
      assertPidDead(child.pid)
    }
    assert.deepEqual(uncaught, [])
    assert.deepEqual(unhandled, [])
  } finally {
    restoreFsPromises()
    restoreChildProcessOn()
  }
})
