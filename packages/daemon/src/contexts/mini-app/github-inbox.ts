import { createHash, timingSafeEqual } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { MiniAppId } from '@damiao/contracts'
import { githubInboxUi } from './github-inbox-ui.js'
import { buildMiniAppBundle, type MiniAppBundleChecks } from './scaffold.js'

export const GITHUB_INBOX_APP_ID = MiniAppId.make('github-inbox')

const server = String.raw`
const empty = { viewerLogin: null, repositories: [], prs: [], errors: [], syncedAt: null, syncError: null }
const login = (value) => value?.toLowerCase()
const keyOf = (pr) => pr.repo + '#' + pr.number
const receiptKey = (data) => 'read:' + (login(data.viewerLogin) ?? '')
const watchKey = (data) => 'watch:' + (login(data.viewerLogin) ?? '')
const prKeyPattern = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}#)[a-z0-9_.-]{1,100}#[1-9]\d*$/i
let syncing
let readWrites = Promise.resolve()
let watchWrites = Promise.resolve()
let stateCommits = Promise.resolve()

function withCommitLock(fn) {
  const result = stateCommits.then(fn)
  stateCommits = result.catch(() => {})
  return result
}

async function readLiveConfiguredRepositories(ctx) {
  try {
    const res = await ctx.callHost('github.read', { configOnly: true })
    if (!Array.isArray(res?.repositories)) return null
    return new Set(res.repositories.map((value) => String(value).trim().toLowerCase()).filter(Boolean))
  } catch {
    return null
  }
}

function snapshotConfirmedRepositories(data, failed) {
  const confirmed = new Set()
  if (!data.syncedAt || data.syncError) return confirmed
  for (const rawRepo of data.repositories ?? []) {
    const repo = String(rawRepo).trim().toLowerCase()
    if (repo && !failed.has(repo)) confirmed.add(repo)
  }
  return confirmed
}

function localClosedCandidates(data, failed, openKeys, watchedMap) {
  const confirmed = snapshotConfirmedRepositories(data, failed)
  if (confirmed.size === 0) return []
  const candidates = []
  for (const key of Object.keys(watchedMap)) {
    const normalized = key.toLowerCase()
    if (openKeys.has(normalized)) continue
    const repo = normalized.split('#')[0]
    if (confirmed.has(repo)) candidates.push(key)
  }
  candidates.sort()
  return candidates
}

async function resolveConfirmedClosedKeys(ctx, candidates) {
  if (candidates.length === 0) return []
  const liveConfigured = await readLiveConfiguredRepositories(ctx)
  if (!liveConfigured) return []
  return candidates.filter((key) => liveConfigured.has(key.toLowerCase().split('#')[0]))
}

async function snapshot(ctx) {
  const data = await ctx.readState() ?? empty
  const seen = await ctx.storage.get(receiptKey(data)) ?? {}
  const watchedMap = data.viewerLogin ? (await ctx.storage.get(watchKey(data)) ?? {}) : {}
  const counts = { unread: 0, watched: 0, watchedUnread: 0, mine: 0, review: 0, all: data.prs.length }
  const viewer = login(data.viewerLogin)
  const failed = new Set((data.errors ?? []).map(({ repo }) => String(repo).trim().toLowerCase()))
  const openKeys = new Set()
  const prs = data.prs.map((pr) => {
    const repoLower = String(pr.repo).trim().toLowerCase()
    const key = keyOf(pr)
    const normalizedKey = repoLower + '#' + pr.number
    openKeys.add(normalizedKey)
    const reply = pr.latestReply
    const replyAt = viewer && reply?.author && login(reply.author) !== viewer ? reply.createdAt : null
    const seenAt = typeof seen[key] === 'string' && seen[key].length > 0 ? seen[key] : null
    const unread = Boolean(replyAt && (!seenAt || Date.parse(replyAt) > Date.parse(seenAt)))
    const pending = seen[key] === undefined && !unread && pr.unresolvedThreadCount > 0
    const watched = Boolean(watchedMap[normalizedKey])
    const mine = Boolean(viewer && viewer === login(pr.author))
    const review = Boolean(viewer && !pr.isDraft && pr.reviewers.some((name) => login(name) === viewer))
    if (unread) counts.unread++
    if (watched) {
      counts.watched++
      if (unread) counts.watchedUnread++
    }
    if (mine) counts.mine++
    if (review) counts.review++
    return {
      ...pr,
      key,
      replyAt,
      seenAt,
      unread,
      pending,
      watched,
      mine,
      review,
      stale: Boolean(data.syncError || failed.has(repoLower)),
    }
  })
  const candidates = localClosedCandidates(data, failed, openKeys, watchedMap)
  const watchedClosed = await resolveConfirmedClosedKeys(ctx, candidates)
  const activity = (pr) => Math.max(Date.parse(pr.updatedAt), Date.parse(pr.latestReply?.createdAt ?? '') || 0)
  prs.sort((left, right) => Number(right.unread) - Number(left.unread) || activity(right) - activity(left) || left.key.localeCompare(right.key))
  return { ...data, prs, counts, watchedClosed }
}

async function sync(ctx) {
  let result
  let readFailed = false
  try {
    result = await ctx.callHost('github.read', {})
  } catch {
    readFailed = true
  }
  await withCommitLock(async () => {
    const previous = await ctx.readState() ?? empty
    if (readFailed) {
      await ctx.writeState({ ...previous, syncError: '无法读取仓库配置，请检查 GitHub 连接器设置。' })
      return
    }
    const failed = new Set(result.errors.map(({ repo }) => repo))
    const viewerLogin = result.viewerLogin ?? (failed.size && failed.size === result.repositories.length ? previous.viewerLogin : null)
    const previousRows = login(viewerLogin) === login(previous.viewerLogin)
      ? previous.prs.filter((pr) => failed.has(pr.repo)) : []
    await ctx.writeState({
      ...result, viewerLogin, prs: [...result.prs, ...previousRows], syncError: null,
      syncedAt: failed.size && failed.size === result.repositories.length ? previous.syncedAt : new Date().toISOString(),
    })
  })
}

async function markRead(ctx, body) {
  if (!Array.isArray(body?.items) || typeof body.viewerLogin !== 'string' && body.viewerLogin !== null) {
    return { status: 400, body: { error: '请选择要标为已读的 PR。' } }
  }
  const data = await snapshot(ctx)
  if (login(data.viewerLogin) !== login(body.viewerLogin)) return data
  const visible = new Map(data.prs.map((pr) => [pr.key, pr]))
  const storageKey = receiptKey(data)
  const seen = await ctx.storage.get(storageKey) ?? {}
  for (const item of body.items) {
    const pr = visible.get(item?.key)
    if (!pr) continue
    if (item.replyAt === null && pr.pending) seen[pr.key] ??= ''
    if (typeof item.replyAt !== 'string') continue
    const at = Date.parse(item.replyAt)
    if (pr.replyAt && at <= Date.parse(pr.replyAt) && (!seen[pr.key] || at > Date.parse(seen[pr.key]))) {
      seen[pr.key] = new Date(at).toISOString()
    }
  }
  await ctx.storage.set(storageKey, seen)
  return snapshot(ctx)
}

async function updateWatch(ctx, body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body) || (typeof body.viewerLogin !== 'string' && body.viewerLogin !== null)) {
    return { status: 400, body: { error: '请提供有效的关注请求。' } }
  }
  const hasPrune = body.pruneClosed !== undefined
  const hasKeyOrWatched = body.key !== undefined || body.watched !== undefined
  if (hasPrune) {
    if (body.pruneClosed !== true || hasKeyOrWatched) {
      return { status: 400, body: { error: '清理已关闭关注时不能混用 PR 关注参数。' } }
    }
  } else if (body.watched !== undefined && typeof body.watched !== 'boolean') {
    return { status: 400, body: { error: 'watched 必须为布尔值。' } }
  } else if (typeof body.key !== 'string' || !prKeyPattern.test(body.key)) {
    return { status: 400, body: { error: '请指定有效的 PR 标识。' } }
  }

  if (hasPrune) {
    const initialState = await ctx.readState() ?? empty
    if (!initialState.viewerLogin) {
      return { status: 400, body: { error: '未识别当前 GitHub 账号，暂无法修改关注列表。' } }
    }
    if (login(initialState.viewerLogin) !== login(body.viewerLogin)) return snapshot(ctx)
    const initialWatched = { ...(await ctx.storage.get(watchKey(initialState)) ?? {}) }
    const initialFailed = new Set((initialState.errors ?? []).map(({ repo }) => String(repo).trim().toLowerCase()))
    const initialOpenKeys = new Set((initialState.prs ?? []).map((pr) => String(pr.repo).trim().toLowerCase() + '#' + pr.number))
    const initialCandidates = localClosedCandidates(initialState, initialFailed, initialOpenKeys, initialWatched)
    if (initialCandidates.length > 0) {
      const liveConfigured = await readLiveConfiguredRepositories(ctx)
      if (liveConfigured && liveConfigured.size > 0) {
        await withCommitLock(async () => {
          const freshState = await ctx.readState() ?? empty
          if (!freshState.viewerLogin || login(freshState.viewerLogin) !== login(body.viewerLogin)) return
          const storageKey = watchKey(freshState)
          const freshWatched = { ...(await ctx.storage.get(storageKey) ?? {}) }
          const freshFailed = new Set((freshState.errors ?? []).map(({ repo }) => String(repo).trim().toLowerCase()))
          const freshOpenKeys = new Set((freshState.prs ?? []).map((pr) => String(pr.repo).trim().toLowerCase() + '#' + pr.number))
          const freshCandidates = localClosedCandidates(freshState, freshFailed, freshOpenKeys, freshWatched)
          const toDelete = freshCandidates.filter((key) => liveConfigured.has(key.toLowerCase().split('#')[0]))
          if (toDelete.length > 0) {
            for (const closedKey of toDelete) delete freshWatched[closedKey]
            await ctx.storage.set(storageKey, freshWatched)
          }
        })
      }
    }
    return snapshot(ctx)
  }

  return withCommitLock(async () => {
    const state = await ctx.readState() ?? empty
    if (!state.viewerLogin) {
      return { status: 400, body: { error: '未识别当前 GitHub 账号，暂无法修改关注列表。' } }
    }
    if (login(state.viewerLogin) !== login(body.viewerLogin)) return snapshot(ctx)
    const storageKey = watchKey(state)
    const watchedMap = { ...(await ctx.storage.get(storageKey) ?? {}) }
    const [rawRepo, rawNum] = body.key.split('#')
    const normalizedKey = rawRepo.toLowerCase() + '#' + rawNum
    const nextWatched = typeof body.watched === 'boolean' ? body.watched : !watchedMap[normalizedKey]
    if (nextWatched) {
      const visibleKeys = new Set((state.prs ?? []).map((pr) => String(pr.repo).trim().toLowerCase() + '#' + pr.number))
      if (!visibleKeys.has(normalizedKey)) {
        return { status: 400, body: { error: '只能关注当前可见的开放 PR。' } }
      }
      watchedMap[normalizedKey] = new Date().toISOString()
    } else {
      delete watchedMap[normalizedKey]
    }
    await ctx.storage.set(storageKey, watchedMap)
    return snapshot(ctx)
  })
}

export default async function handle(req, ctx) {
  if (req.method === 'GET' && req.path === '/inbox') return snapshot(ctx)
  if (req.method === 'POST' && req.path === '/sync') {
    syncing ??= sync(ctx).finally(() => { syncing = undefined })
    await syncing
    return snapshot(ctx)
  }
  if (req.method === 'POST' && req.path === '/read') {
    const result = readWrites.then(() => markRead(ctx, req.body))
    readWrites = result.catch(() => {})
    return result
  }
  if (req.method === 'POST' && req.path === '/watch') {
    const result = watchWrites.then(() => updateWatch(ctx, req.body))
    watchWrites = result.catch(() => {})
    return result
  }
  return { status: 404, body: { error: '接口不存在。' } }
}
`

export const githubInboxBundle = buildMiniAppBundle({
  version: 'v2.2',
  manifest: {
    id: GITHUB_INBOX_APP_ID,
    name: 'GitHub Inbox',
    description: '集中查看开放 PR、自选关注列表与完整评论时间线',
    permissions: ['github.read'],
    refreshTriggers: { endpoint: '/sync', method: 'POST', intervalSec: 180 },
    endpoints: [
      { method: 'GET', path: '/inbox', description: '读取开放 PR、关注列表、完整评论和未读状态。' },
      { method: 'POST', path: '/sync', description: '刷新所有已配置的 GitHub 仓库。' },
      { method: 'POST', path: '/read', description: '把指定的可见回复标为本地已读。' },
      { method: 'POST', path: '/watch', description: '加入/取消关注的 PR 或清理已关闭的关注项。' },
    ],
  },
  ui: githubInboxUi,
  server,
})

function sha256(content: string | Buffer): Buffer {
  return createHash('sha256').update(content).digest()
}

function digestMatches(actual: string | Buffer, expected: Buffer): boolean {
  const actualDigest = sha256(actual)
  return actualDigest.length === expected.length && timingSafeEqual(actualDigest, expected)
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value && typeof value === 'object') {
    const sorted = Object.create(null) as Record<string, unknown>
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortJsonValue((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}

function canonicalJson(raw: string): string | null {
  try {
    return JSON.stringify(sortJsonValue(JSON.parse(raw)))
  } catch {
    return null
  }
}

const EXPECTED_BUILTIN_MANIFEST_DIGEST = sha256(canonicalJson(githubInboxBundle.files['manifest.json']!) ?? '')
const EXPECTED_BUILTIN_UI_DIGEST = sha256(githubInboxBundle.files['ui/index.html']!)
const EXPECTED_BUILTIN_SERVER_DIGEST = sha256(githubInboxBundle.files['server/index.mjs']!)
const EXPECTED_BUILTIN_DIRS = ['server', 'ui'] as const
const EXPECTED_BUILTIN_FILES = ['manifest.json', 'server/index.mjs', 'ui/index.html'] as const

async function collectInventory(
  rootDir: string,
  currentDir = rootDir,
): Promise<{ files: string[]; dirs: string[] } | null> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  const files: string[] = []
  const dirs: string[] = []
  for (const entry of entries) {
    const full = join(currentDir, entry.name)
    const info = await lstat(full)
    if (info.isSymbolicLink()) return null
    const relPath = relative(rootDir, full).split(sep).join('/')
    if (info.isDirectory()) {
      dirs.push(relPath)
      const nested = await collectInventory(rootDir, full)
      if (!nested) return null
      dirs.push(...nested.dirs)
      files.push(...nested.files)
    } else if (info.isFile()) {
      files.push(relPath)
    } else {
      return null
    }
  }
  return { files, dirs }
}

export async function verifyBuiltInGithubInboxIntegrity(
  versionDir: string,
  inlinedHtml: string,
): Promise<boolean> {
  try {
    const rootStat = await lstat(versionDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false

    const inventory = await collectInventory(versionDir)
    if (!inventory) return false
    inventory.dirs.sort()
    inventory.files.sort()
    if (inventory.dirs.length !== EXPECTED_BUILTIN_DIRS.length) return false
    for (let index = 0; index < EXPECTED_BUILTIN_DIRS.length; index++) {
      if (inventory.dirs[index] !== EXPECTED_BUILTIN_DIRS[index]) return false
    }
    if (inventory.files.length !== EXPECTED_BUILTIN_FILES.length) return false
    for (let index = 0; index < EXPECTED_BUILTIN_FILES.length; index++) {
      if (inventory.files[index] !== EXPECTED_BUILTIN_FILES[index]) return false
    }

    const [manifestRaw, uiRaw, serverRaw] = await Promise.all([
      readFile(join(versionDir, 'manifest.json'), 'utf8'),
      readFile(join(versionDir, 'ui/index.html'), 'utf8'),
      readFile(join(versionDir, 'server/index.mjs'), 'utf8'),
    ])
    const canonicalManifest = canonicalJson(manifestRaw)
    if (!canonicalManifest) return false
    return (
      digestMatches(canonicalManifest, EXPECTED_BUILTIN_MANIFEST_DIGEST)
      && digestMatches(uiRaw, EXPECTED_BUILTIN_UI_DIGEST)
      && digestMatches(inlinedHtml, EXPECTED_BUILTIN_UI_DIGEST)
      && digestMatches(serverRaw, EXPECTED_BUILTIN_SERVER_DIGEST)
    )
  } catch {
    return false
  }
}

export const githubInboxBundleChecks: MiniAppBundleChecks = {
  hostReads: {
    'github.read': () => ({
      viewerLogin: 'damiao',
      repositories: ['demo/web'],
      prs: [
        {
          repo: 'demo/web',
          number: 1,
          title: 'Smoke PR',
          url: 'https://github.com/demo/web/pull/1',
          updatedAt: '2026-11-26T00:00:00.000Z',
          isDraft: false,
          reviewDecision: null,
          headRefName: 'feat/smoke',
          baseRefName: 'main',
          ci: 'passing',
          reviewers: [],
          author: 'damiao',
          viewerLogin: 'damiao',
          commentCount: 0,
          unresolvedThreadCount: 0,
          hasOlderReviewThreads: false,
          hasMoreReplies: false,
          latestReply: null,
          recentReplies: [],
          replies: [],
        },
      ],
      errors: [],
    }),
  },
  requests: [
    { method: 'GET', path: '/inbox' },
    { method: 'POST', path: '/sync' },
    { method: 'POST', path: '/read', body: { viewerLogin: 'damiao', items: [] } },
    { method: 'POST', path: '/watch', body: { viewerLogin: 'damiao', key: 'demo/web#1', watched: true } },
  ],
}
