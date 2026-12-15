import assert from 'node:assert/strict'
import fs, { existsSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { EventSeq, MessageId, maxRawStreamBytes, type AssetContentResponse, type AssetListResponse, type AssetRecord, type Message, type MessageResult, type Thread } from '@damiao/contracts'
import Database from 'better-sqlite3'
import { Effect, Layer } from 'effect'
import { assetGuardReason, assetTools, AssetsService, makeAssets, resolveAssetsRoot, type Assets } from '../src/contexts/assets/index.js'
import { BrainInference, type InferenceRequest } from '../src/contexts/brain/index.js'
import { resolveWithinRoot } from '../src/contexts/assets/paths.js'
import { Schedules } from '../src/contexts/schedules/infra.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

const DAY_MS = 24 * 60 * 60 * 1000
const fixedNow = Date.parse('2026-12-07T04:00:00Z')
const bookmarkFixture: Message = {
  id: MessageId.make('bookmark-fixture'), seq: EventSeq.make(1), threadId: null, role: 'user',
  content: '采样笔记\n\n全文内容关键字', refs: [], version: 1, createdAt: new Date(fixedNow).toISOString(),
}

async function home(context: TestContext) {
  const previous = process.env.DAMIAO_ASSETS_DIR
  delete process.env.DAMIAO_ASSETS_DIR
  const directory = await mkdtemp(join(tmpdir(), 'assets-test-'))
  const services: Assets[] = []
  context.after(async () => {
    for (const service of services) service.stop()
    if (previous === undefined) delete process.env.DAMIAO_ASSETS_DIR
    else process.env.DAMIAO_ASSETS_DIR = previous
    await rm(directory, { recursive: true, force: true })
  })
  return {
    directory,
    open(options: Parameters<typeof makeAssets>[1] = { now: () => fixedNow }) {
      const service = makeAssets(directory, options)
      services.push(service)
      return service
    },
  }
}

test('asset_path hands out readable paths, resolves collisions and never leaves empty stub files', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()

  const report = assets.allocate({ zone: 'artifact', title: '示例笔记同步审计报告', extension: 'md', threadId: null })
  assert.equal(report.relativePath, 'artifacts/2026-12/2026-12-07-示例笔记同步审计报告.md')
  assert.equal(report.path, join(directory, report.relativePath))
  assert.equal(existsSync(report.path), false, '单文件不预先落 0 字节占位')
  assert.equal(existsSync(join(directory, 'artifacts/2026-12')), true)

  const second = assets.allocate({ zone: 'artifact', title: '示例笔记同步审计报告', extension: 'md' })
  assert.equal(second.relativePath, 'artifacts/2026-12/2026-12-07-示例笔记同步审计报告-2.md')
  assert.notEqual(second.id, report.id)

  const bundle = assets.allocate({ zone: 'artifact', title: 'Worker Orchestration Debate', isDirectory: true })
  assert.equal(bundle.relativePath, 'artifacts/2026-12/2026-12-07-Worker-Orchestration-Debate')
  assert.equal(existsSync(bundle.path), true, '成组产出先建目录')

  const scratch = assets.allocate({ zone: 'scratch', title: '子代理提示词', extension: 'md' })
  assert.equal(scratch.id, null)
  assert.equal(scratch.relativePath, 'scratch/子代理提示词/子代理提示词.md')
  assert.equal(existsSync(join(directory, 'scratch/子代理提示词')), true)
  assert.equal(existsSync(scratch.path), false)

  const manifest = await readFile(join(directory, '.damiao/manifest.jsonl'), 'utf8')
  assert.equal(manifest.trim().split('\n').length, 3, '中间物不进清单')
  assert.doesNotMatch(manifest, /scratch/u)

  assert.throws(() => resolveWithinRoot(directory, '../../etc/passwd'), /路径越界/u)
  assert.equal(resolveAssetsRoot(directory, {}), directory)
  assert.equal(resolveAssetsRoot(directory, { DAMIAO_ASSETS_DIR: '/' }), directory)
  assert.equal(resolveAssetsRoot(directory, { DAMIAO_ASSETS_DIR: join(directory, 'elsewhere') }), join(directory, 'elsewhere'))
})

test('written files become searchable, and deleting the index rebuilds every record from disk plus manifest', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()

  const report = assets.allocate({
    zone: 'artifact', title: '示例笔记同步审计报告', extension: 'md', threadId: 'main', focusId: 'F-36', summary: '笔记同步覆盖率核对',
  })
  await writeFile(report.path, '# 示例笔记同步审计报告\n\n覆盖率 notebook coverage 98.2%。\n')
  const note = assets.allocate({ zone: 'artifact', title: 'Herdr Worker Notes', extension: 'md' })
  await writeFile(note.path, '# Herdr Worker Notes\n\nDispatch and relay observations.\n')

  const chinese = assets.search('审计报告')
  assert.deepEqual(chinese.items.map((item) => item.relativePath), [report.relativePath])
  assert.equal(chinese.items[0]!.bytes > 0, true)
  assert.match(chinese.items[0]!.sha256 ?? '', /^[a-f0-9]{64}$/u)
  assert.equal(chinese.items[0]!.threadId, 'main')
  assert.equal(chinese.items[0]!.focusId, 'F-36')
  assert.equal(chinese.rootDir, directory)

  assert.deepEqual(assets.search('notebook').items.map((item) => item.id), [report.id], '正文命中')
  assert.deepEqual(assets.search('Dispatch').items.map((item) => item.id), [note.id], '英文正文命中')
  assert.deepEqual(assets.search('报告', { scope: 'library' }).items, [], '未入库的产出不在资料库视图')

  assets.update(report.id!, { inLibrary: true })
  assets.update(note.id!, { status: 'archived' })
  assert.deepEqual(assets.list({ scope: 'library' }).items.map((item) => item.id), [report.id])
  assert.deepEqual(assets.list({ scope: 'artifacts' }).items.map((item) => item.id), [])
  assert.deepEqual(assets.list({ scope: 'archived' }).items.map((item) => item.id), [note.id])

  const before = assets.list({ scope: 'all', limit: 50 }).items
  assert.equal(before.length, 1)
  assets.stop()
  await rm(join(directory, 'assets-index.db'), { force: true })
  await rm(join(directory, 'assets-index.db-wal'), { force: true })
  await rm(join(directory, 'assets-index.db-shm'), { force: true })

  const rebuilt = open()
  assert.deepEqual(rebuilt.list({ scope: 'all', limit: 50 }).items, before, '删库重建逐项一致')
  assert.deepEqual(rebuilt.list({ scope: 'archived' }).items.map((item) => item.id), [note.id])
  assert.deepEqual(rebuilt.search('notebook').items.map((item) => item.id), [report.id], 'FTS 正文重建')
  assert.equal(rebuilt.get(report.id!).inLibrary, true)

  // A file the user dropped into library/ by hand is adopted with a stable id across rebuilds.
  await writeFile(join(directory, 'library/api-guideline.md'), '# API Guideline\n\nUse bearer tokens.\n')
  const adopted = rebuilt.list({ scope: 'library' }).items.find((item) => item.relativePath === 'library/api-guideline.md')
  assert.equal(adopted?.title, 'API Guideline')
  assert.equal(adopted?.inLibrary, true)
  assert.equal(rebuilt.reindex() >= 2, true)
  assert.equal(rebuilt.get(adopted!.id).id, adopted!.id)
})

test('promoted artifacts and library files are protected from agent writes while repos and /tmp stay free', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()
  const repo = await mkdtemp(join(tmpdir(), 'assets-repo-'))
  context.after(() => rm(repo, { recursive: true, force: true }))

  const draft = assets.allocate({ zone: 'artifact', title: '资产方案', extension: 'md' })
  await writeFile(draft.path, '# 资产方案\n\n初稿。\n')
  const keeper = assets.allocate({ zone: 'artifact', title: '定稿方案', extension: 'md' })
  await writeFile(keeper.path, '# 定稿方案\n\n已拍板。\n')
  await writeFile(join(directory, 'library/规范.md'), '# 规范\n\n用户自带。\n')
  assets.list({})
  assets.update(keeper.id!, { inLibrary: true })

  // Read live, so anything promoted later in the same turn is protected without rebuilding the guard.
  const guard = { protectedPaths: () => assets.protectedPaths() }
  const blocked = (toolName: string, input: unknown, cwd = repo) => assetGuardReason(guard, cwd, toolName, input)
  const spaced = join(directory, 'library/我的 规范.md')
  await writeFile(spaced, '# 带空格\n')
  assets.list({})

  assert.match(blocked('write', { path: keeper.path }) ?? '', /已收进资料库/u)
  assert.match(blocked('edit', { path: keeper.path }) ?? '', /已收进资料库/u)
  assert.match(blocked('write', { path: join(directory, 'library/规范.md') }) ?? '', /已收进资料库/u)
  assert.match(blocked('bash', { command: `rm -rf ${join(directory, 'library/规范.md')}` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('write', { path: `@${keeper.path}` }) ?? '', /已收进资料库/u)
  assert.match(blocked('write', { path: `file://${keeper.path}` }) ?? '', /已收进资料库/u)

  // Quoting, renaming, copying over, redirecting and piping are all ways to lose the same file.
  assert.match(blocked('bash', { command: `rm '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `rm "${spaced}"` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `mv '${spaced}' /tmp/taken.md` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `mv /tmp/incoming.md '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `cp /tmp/incoming.md '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `truncate -s 0 '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `echo x > '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `echo x >> '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `echo x | tee '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `find ${join(directory, 'library')} -name '*.md' -delete` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `pnpm build && rm -f '${spaced}'` }) ?? '', /只能由用户删除/u)
  assert.match(blocked('bash', { command: `sudo rm -rf ${directory}` }) ?? '', /只能由用户删除/u, '连根删除也要拦')
  assert.match(blocked('bash', { command: `mv ${join(directory, 'library')} /tmp/library-backup` }) ?? '', /只能由用户删除/u)

  assert.equal(blocked('write', { path: draft.path }), undefined, '未入库的产出可继续迭代')
  assert.equal(blocked('write', { path: '/tmp/scratch-fixture.md' }), undefined, '/tmp 零拦截')
  assert.equal(blocked('write', { path: 'packages/web/src/components/library/LibraryView.tsx' }), undefined, '代码仓零拦截')
  assert.equal(blocked('edit', { path: join(repo, 'src/library/index.ts') }), undefined)
  assert.equal(blocked('bash', { command: 'rm -rf packages/web/src/components/library' }), undefined, '同名前端目录零误伤')
  assert.equal(blocked('bash', { command: `echo build > ${join(repo, 'out.txt')}` }), undefined, '仓库内重定向零拦截')
  assert.equal(blocked('bash', { command: `rm -rf ${join(directory, 'scratch/旧任务')}` }), undefined, '中间物可以自行清理')
  assert.equal(blocked('bash', { command: `cat '${spaced}' | head -5` }), undefined, '读取管道零拦截')
  assert.equal(blocked('bash', { command: 'ls -la' }), undefined)
  assert.equal(blocked('read', { path: keeper.path }), undefined, '读取永远放行')

  // Promoting mid-turn must take effect for the rest of that same turn.
  assert.equal(blocked('write', { path: draft.path }), undefined)
  assets.update(draft.id!, { inLibrary: true })
  assert.match(blocked('write', { path: draft.path }) ?? '', /已收进资料库/u, '本轮内入库立即生效')
})

test('a poisoned manifest line or an escaping symlink is skipped instead of breaking the whole library', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()
  const good = assets.allocate({ zone: 'artifact', title: '正常产出', extension: 'md' })
  await writeFile(good.path, '# 正常产出\n\nhealthy body.\n')
  assets.list({})
  assets.stop()

  const outside = await mkdtemp(join(tmpdir(), 'assets-outside-'))
  context.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, 'secret.md'), '# 不该被索引\n')
  await symlink(join(outside, 'secret.md'), join(directory, 'library/escape.md'))
  await symlink(outside, join(directory, 'artifacts/2026-12/escape-dir'))
  const manifestPath = join(directory, '.damiao/manifest.jsonl')
  const poison = [
    JSON.stringify({ id: 'ast_evil00000001', path: '../../outside.md', zone: 'library', isDirectory: false }),
    JSON.stringify({ id: 'ast_evil00000002', path: '/etc/passwd', zone: 'library', isDirectory: false }),
    JSON.stringify({ id: 'ast_evil00000003', path: 'library/../../escape.md', zone: 'library', isDirectory: false }),
    'not json at all',
  ].join('\n')
  await writeFile(manifestPath, `${await readFile(manifestPath, 'utf8')}${poison}\n`)

  const reopened = open()
  const paths = reopened.list({ scope: 'all', limit: 50 }).items.map((item) => item.relativePath)
  assert.deepEqual(paths, [good.relativePath], '坏记录与越界软链都不进索引，好记录照常可见')
  assert.deepEqual(reopened.search('healthy').items.map((item) => item.id), [good.id])
  assert.equal(reopened.get(good.id!).title, '正常产出')
  assert.equal(reopened.reindex(), 1, '重建索引不被坏记录阻断')
  assert.deepEqual(reopened.content(good.id!).asset.relativePath, good.relativePath)
  assert.equal(reopened.protectedPaths().includes(join(directory, 'library')), true)
})

test('oversize, mistyped and hostile payloads fail loudly instead of taking the daemon with them', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()

  // A preview reads a bounded window and never splits a multibyte character.
  const long = assets.allocate({ zone: 'artifact', title: '长文', extension: 'md' })
  await writeFile(long.path, '一'.repeat(400_000))
  const preview = assets.content(long.id!) as { textContent: string; truncated: boolean }
  assert.equal(preview.truncated, true)
  assert.equal(preview.textContent.includes('\ufffd'), false, '截断不产生半个汉字')
  assert.equal(preview.textContent.length > 0 && preview.textContent.length < 400_000, true)

  // `raw` reports the size so the route can refuse a file that belongs in Finder.
  const huge = assets.allocate({ zone: 'artifact', title: '巨型附件', extension: 'bin' })
  await writeFile(huge.path, '')
  await truncate(huge.path, 40 * 1024 * 1024)
  assets.list({})
  assert.equal(assets.raw(huge.id!).size > maxRawStreamBytes, true)

  assert.throws(() => assets.addLibraryFile({ filename: 'bad.md', contentBase64: 'not valid base64!!' }), /合法的 base64/u)
  assert.throws(() => assets.addLibraryFile({ filename: 'bad.md', contentBase64: 'YWJ' }), /合法的 base64/u)
  const ok = assets.addLibraryFile({ filename: 'good.md', contentBase64: Buffer.from('# 好的\n').toString('base64') })
  assert.equal(existsSync(join(directory, ok.relativePath)), true)

  // The manifest stays append-only until it is worth compacting, and compaction keeps every semantic.
  const manifestPath = join(directory, '.damiao/manifest.jsonl')
  for (let round = 0; round < 40; round += 1) assets.update(long.id!, { title: `长文 ${round}` })
  const lines = (await readFile(manifestPath, 'utf8')).trim().split('\n')
  assert.equal(lines.length < 40, true, '清单会压缩')
  assert.equal(assets.get(long.id!).title, '长文 39')

  // A corrupted index is derived data: it is rebuilt, not mourned.
  assets.stop()
  await writeFile(join(directory, 'assets-index.db'), Buffer.from('this is not a sqlite file at all'))
  const rebuilt = open()
  assert.equal(rebuilt.get(long.id!).title, '长文 39', '索引损坏后从清单与磁盘重建')
})

test('scratch entries expire after 7 days while artifacts, library, memory and uploads stay untouched', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()
  const stale = fixedNow - 9 * DAY_MS

  const keeper = assets.allocate({ zone: 'artifact', title: '长期产出', extension: 'md' })
  await writeFile(keeper.path, '# 长期产出\n')
  await utimes(keeper.path, new Date(stale), new Date(stale))
  for (const relative of ['library/规范.md', 'memory/MEMORY.md', 'uploads/shot.png']) {
    await mkdir(join(directory, relative, '..'), { recursive: true })
    await writeFile(join(directory, relative), 'keep')
    await utimes(join(directory, relative), new Date(stale), new Date(stale))
  }
  const old = assets.allocate({ zone: 'scratch', title: '旧任务', extension: 'md' })
  await writeFile(old.path, 'old')
  await utimes(old.path, new Date(stale), new Date(stale))
  await utimes(join(directory, 'scratch/旧任务'), new Date(stale), new Date(stale))
  const fresh = assets.allocate({ zone: 'scratch', title: '新任务', extension: 'md' })
  await writeFile(fresh.path, 'fresh')

  assert.deepEqual(assets.cleanupExpiredScratch(), ['scratch/旧任务'])
  assert.equal(existsSync(old.path), false)
  assert.equal(existsSync(fresh.path), true)
  assert.equal(existsSync(keeper.path), true)
  for (const relative of ['library/规范.md', 'memory/MEMORY.md', 'uploads/shot.png']) {
    assert.equal(existsSync(join(directory, relative)), true, relative)
  }
  assert.deepEqual(assets.cleanupExpiredScratch(), [])
})

test('reveal validates containment and only runs on paths that exist inside the assets root', async (context) => {
  const { open } = await home(context)
  const revealed: string[] = []
  const assets = open({ now: () => fixedNow, reveal: async (path) => { revealed.push(path) } })
  const draft = assets.allocate({ zone: 'artifact', title: '可见产出', extension: 'md' })

  await assert.rejects(assets.revealInFinder(draft.id!), /还没有落盘/u)
  await writeFile(draft.path, '# 可见产出\n')
  assert.deepEqual(await assets.revealInFinder(draft.id!), { revealed: true, path: draft.path })
  assert.deepEqual(revealed, [draft.path])
  await assert.rejects(assets.revealInFinder('ast_not_a_real_id'), /找不到这份资产/u)
})

test('read-only background turns get search without the mutating tools', async (context) => {
  const { open } = await home(context)
  const assets = open()
  const draft = assets.allocate({ zone: 'artifact', title: '只读检索目标', extension: 'md' })
  await writeFile(draft.path, '# 只读检索目标\n\nreadonly background body.\n')

  const foreground = assetTools(assets, { threadId: null, messageId: 'msg_1' })
  assert.deepEqual(foreground.map((tool) => tool.name), ['asset_path', 'asset'])

  const background = assetTools(assets, { threadId: null }, { readOnly: true })
  assert.deepEqual(background.map((tool) => tool.name), ['asset'])
  const found = await background[0]!.execute({ action: 'search', q: 'readonly background' }) as { items: { id: string }[] }
  assert.deepEqual(found.items.map((item) => item.id), [draft.id])
  await assert.rejects(background[0]!.execute({ action: 'promote', assetId: draft.id! }))
  await assert.rejects(background[0]!.execute({ action: 'archive', assetId: draft.id! }))

  const allocated = await foreground[0]!.execute({ zone: 'artifact', title: '前台产出', extension: 'md' }) as { relativePath: string }
  assert.match(allocated.relativePath, /^artifacts\/\d{4}-\d{2}\/\d{4}-\d{2}-\d{2}-前台产出\.md$/u)
  await foreground[1]!.execute({ action: 'promote', assetId: draft.id! })
  assert.equal(assets.get(draft.id!).inLibrary, true)
})

test('scheduled background queries carry the library guard', async (context) => {
  const previousStateDir = process.env.DAMIAO_DIR
  const previousAssetsDir = process.env.DAMIAO_ASSETS_DIR
  delete process.env.DAMIAO_ASSETS_DIR
  const root = await mkdtemp(join(tmpdir(), 'assets-wakeup-'))
  const directory = join(root, 'state')
  await mkdir(join(directory, 'memory'), { recursive: true })
  await writeFile(join(directory, 'SOUL.md'), '---\nname: Nova\n---\n\n简短回复。\n')
  await writeFile(join(directory, 'memory/FOCUS.md'), '## 在跟的事\n### [F-01] 等发布\n- 在等谁：外部\n- 关联对象：deploy:demo\n## 已关闭\n')
  process.env.DAMIAO_DIR = directory

  let scheduleNow = Date.now()
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  const guards: (InferenceRequest['assetGuard'])[] = []
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      if (previousStateDir === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previousStateDir
      if (previousAssetsDir !== undefined) process.env.DAMIAO_ASSETS_DIR = previousAssetsDir
      await rm(root, { recursive: true, force: true })
    }
  })
  try {
    daemon = await startTestDaemon({
      port: 0,
      scheduleClock: { now: () => scheduleNow },
      inference: Layer.succeed(BrainInference, {
        infer: (request) => {
          if (request.scheduledQuery) {
            guards.push(request.assetGuard)
            markStarted()
          }
          return Effect.succeed('[NO_USER_REPLY]')
        },
      }),
    })
  } finally {
    if (previousStateDir === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previousStateDir
  }
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://${address.address}:${address.port}/v1`
  const token = (await readFile(join(directory, 'token'), 'utf8')).trim()
  const post = (route: string, body: unknown) => fetch(`${url}${route}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  })

  await writeFile(join(directory, 'library/规范.md'), '# 规范\n\n用户自带。\n')
  const origin = await post('/messages', { clientRequestId: 'asset-origin', expectedVersion: 0, content: '查询发布状态' })
  assert.equal(origin.status, 201)
  const { message } = await origin.json() as { message: { id: string } }
  const schedule = await post('/schedules', {
    clientRequestId: 'asset-query', expectedVersion: 0, kind: 'readonly_query', title: '检查发布', queryPrompt: '读取发布状态',
    timezone: 'UTC', originMessageId: message.id, rule: { kind: 'once', at: new Date(scheduleNow + 60_000).toISOString() },
  })
  assert.equal(schedule.status, 201)
  scheduleNow += 61_000
  const schedules = await daemon.runtime.runPromise(Schedules)
  await schedules.tick()
  await Effect.runPromise(Effect.promise(() => started).pipe(Effect.timeout('3 seconds')))

  const guard = guards.find((item) => item !== undefined)
  assert.ok(guard, '定时查询必须带上资料库护栏')
  assert.equal(guard.protectedPaths().includes(join(directory, 'library')), true)
  assert.match(
    assetGuardReason(guard, root, 'write', { path: join(directory, 'library/规范.md') }) ?? '',
    /已收进资料库/u,
  )
})

test('assets REST API lists, previews, serves, patches, uploads and rejects unknown ids', async (context) => {
  const previousAssetsDir = process.env.DAMIAO_ASSETS_DIR
  const previousStateDir = process.env.DAMIAO_DIR
  delete process.env.DAMIAO_ASSETS_DIR
  const root = await mkdtemp(join(tmpdir(), 'assets-http-'))
  const directory = join(root, 'state')
  process.env.DAMIAO_DIR = directory
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      if (previousStateDir === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previousStateDir
      if (previousAssetsDir !== undefined) process.env.DAMIAO_ASSETS_DIR = previousAssetsDir
      await rm(root, { recursive: true, force: true })
    }
  })
  daemon = await startTestDaemon({ port: 0 })
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://${address.address}:${address.port}/v1`
  const token = (await readFile(join(directory, 'token'), 'utf8')).trim()
  const headers = { Authorization: `Bearer ${token}` }
  const call = (route: string, init?: RequestInit) =>
    fetch(`${url}${route}`, { ...init, headers: { ...headers, ...init?.headers }, signal: AbortSignal.timeout(5000) })

  assert.equal((await fetch(`${url}/assets`, { signal: AbortSignal.timeout(5000) })).status, 401)

  await mkdir(join(directory, 'artifacts/2026-12'), { recursive: true })
  await writeFile(join(directory, 'artifacts/2026-12/2026-12-07-接口审计.md'), '# 接口审计\n\nendpoint coverage report.\n')

  const listed = await (await call('/assets')).json() as AssetListResponse
  assert.equal(listed.rootDir, directory)
  assert.equal(listed.total, 1)
  const audit = listed.items[0]!
  assert.equal(audit.title, '接口审计')
  assert.equal(audit.kind, 'document')

  const searched = await (await call('/assets?q=endpoint%20coverage&scope=all&limit=5')).json() as AssetListResponse
  assert.deepEqual(searched.items.map((item) => item.id), [audit.id])

  const preview = await (await call(`/assets/${audit.id}/content`)).json() as { contentType: string; textContent: string; truncated: boolean }
  assert.equal(preview.contentType, 'markdown')
  assert.match(preview.textContent, /endpoint coverage report/u)
  assert.equal(preview.truncated, false)

  const raw = await call(`/assets/${audit.id}/raw`)
  assert.equal(raw.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.match(raw.headers.get('Content-Type') ?? '', /text\/markdown/u)
  assert.match(await raw.text(), /# 接口审计/u)

  const patched = await (await call(`/assets/${audit.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inLibrary: true, title: '接口审计（定稿）' }),
  })).json() as AssetRecord
  assert.equal(patched.inLibrary, true)
  assert.equal(patched.title, '接口审计（定稿）')
  assert.deepEqual(((await (await call('/assets?scope=library')).json() as AssetListResponse).items).map((item) => item.id), [audit.id])

  const uploaded = await call('/assets/library', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'API 指南.md', contentBase64: Buffer.from('# API 指南\n\nbearer only.\n').toString('base64') }),
  })
  assert.equal(uploaded.status, 201)
  const guideline = await uploaded.json() as AssetRecord
  assert.equal(guideline.relativePath, 'library/API-指南.md')
  assert.equal(guideline.zone, 'library')
  assert.equal(existsSync(join(directory, guideline.relativePath)), true)

  const reindexed = await (await call('/assets/reindex', { method: 'POST' })).json() as { indexed: number; rootDir: string }
  assert.equal(reindexed.indexed, 2)
  assert.equal(reindexed.rootDir, directory)
  assert.equal((await (await call(`/assets/${guideline.id}`)).json() as AssetRecord).title, 'API 指南')

  // A stored page is served inert, and a file too big to stream points the user at Finder instead.
  await writeFile(join(directory, 'artifacts/2026-12/2026-12-07-报告.html'), '<script>alert(1)</script>')
  await writeFile(join(directory, 'artifacts/2026-12/2026-12-07-备份.bin'), '')
  await truncate(join(directory, 'artifacts/2026-12/2026-12-07-备份.bin'), maxRawStreamBytes + 1024)
  const refreshed = await (await call('/assets?limit=20')).json() as AssetListResponse
  const page = refreshed.items.find((item) => item.relativePath.endsWith('.html'))!
  const backup = refreshed.items.find((item) => item.relativePath.endsWith('.bin'))!
  const served = await call(`/assets/${page.id}/raw`)
  assert.equal(served.headers.get('Content-Type'), 'text/plain; charset=utf-8')
  assert.equal(served.headers.get('X-Content-Type-Options'), 'nosniff')
  const refused = await call(`/assets/${backup.id}/raw`)
  assert.equal(refused.status, 413)
  assert.match((await refused.json() as { error: string }).error, /Finder/u)

  assert.equal((await call('/assets/..%2F..%2Fetc%2Fpasswd/raw')).status, 404)
  assert.equal((await call('/assets/ast_missing00000/content')).status, 404)
  assert.equal((await call('/assets?scope=nope')).status, 400)
  assert.equal((await call('/assets/library', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename: 'empty.md', contentBase64: '' }),
  })).status, 400)

  // Directory bundles allow streaming individual safe child files via ?entry=, while blocking traversal and missing entry.
  const bundleDir = join(directory, 'artifacts/2026-12/2026-12-07-实测截图')
  await mkdir(bundleDir, { recursive: true })
  await writeFile(join(bundleDir, '01-desktop.png'), Buffer.from('fake-png-bytes'))
  await writeFile(join(directory, 'secret.txt'), 'nope')
  await symlink(join(directory, 'secret.txt'), join(bundleDir, 'escape.png'))
  await call('/assets/reindex', { method: 'POST' })
  const afterBundle = await (await call('/assets?limit=20')).json() as AssetListResponse
  const bundle = afterBundle.items.find((item) => item.isDirectory)!
  assert.equal((await call(`/assets/${bundle.id}/raw`)).status, 400)
  const bundleImg = await call(`/assets/${bundle.id}/raw?entry=01-desktop.png`)
  assert.equal(bundleImg.status, 200)
  assert.equal(bundleImg.headers.get('Content-Type'), 'image/png')
  assert.equal(await bundleImg.text(), 'fake-png-bytes')
  assert.equal((await call(`/assets/${bundle.id}/raw?entry=../secret.txt`)).status, 400)
  assert.equal((await call(`/assets/${bundle.id}/raw?entry=escape.png`)).status, 400)
  assert.equal((await call(`/assets/${bundle.id}/raw?entry=missing.png`)).status, 404)
})

test('message bookmarks persist across reindex, restore archived copies, and remove only their own files', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'saved-assets-http-'))
  const previousStateDir = process.env.DAMIAO_DIR
  const previousAssetsDir = process.env.DAMIAO_ASSETS_DIR
  process.env.DAMIAO_DIR = directory
  delete process.env.DAMIAO_ASSETS_DIR
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined
  context.after(async () => {
    try {
      await daemon?.stop()
    } finally {
      if (previousStateDir === undefined) delete process.env.DAMIAO_DIR
      else process.env.DAMIAO_DIR = previousStateDir
      if (previousAssetsDir !== undefined) process.env.DAMIAO_ASSETS_DIR = previousAssetsDir
      await rm(directory, { recursive: true, force: true })
    }
  })
  daemon = await startTestDaemon({ port: 0 })
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const token = (await readFile(join(directory, 'token'), 'utf8')).trim()
  const call = (route: string, method = 'GET', body?: unknown) => fetch(`http://${address.address}:${address.port}/v1${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })
  async function json<T>(route: string, method = 'GET', body?: unknown, status = 200): Promise<T> {
    const response = await call(route, method, body)
    assert.equal(response.status, status, `${method} ${route}`)
    return await response.json() as T
  }
  const prefix = '/assets/message-bookmarks'
  const bookmarkPath = (messageId: string) => `${prefix}/${encodeURIComponent(messageId)}`
  const create = (path: string, clientRequestId: string, content: string, role: string, expectedVersion: number) =>
    json<MessageResult>(path, 'POST', { clientRequestId, expectedVersion, role, content }, 201)

  const thread = await json<Thread>('/threads', 'POST', { clientRequestId: 'bookmark-thread', expectedVersion: 0, title: '发版旁聊' }, 201)
  const threadRoute = `/threads/${thread.id}/messages`
  const longTitle = '这份需要收藏的操作记录'.repeat(4)
  const mainUser = await create('/messages', 'bookmark-main-user', `\n---\n> ## **\`${longTitle}\`**\n\n真实用户正文`, 'user', 0)
  const mainAssistant = await create('/messages', 'bookmark-main-assistant', `资料正文\n${'甲'.repeat(25_000)}\n独特全文尾部`, 'assistant', 0)
  const sideUser = await create(threadRoute, 'bookmark-side-user', join(directory, 'uploads/20261210-010000-abc123def456.png'), 'user', thread.version)
  const sideAssistant = await create(threadRoute, 'bookmark-side-assistant', '## 旁聊答复\n\n旁聊正文', 'assistant', sideUser.threadVersion!)
  const system = await create('/messages', 'bookmark-system', '系统提示', 'system', 0)
  assert.equal((await call(bookmarkPath('missing-message'), 'PUT')).status, 404)
  assert.equal((await call(bookmarkPath(system.message.id), 'PUT')).status, 404)
  assert.equal((await call(bookmarkPath(' '), 'PUT')).status, 400)
  assert.equal((await call(bookmarkPath(' '), 'DELETE')).status, 400)
  assert.deepEqual(await json(prefix), [])

  const assets = await daemon.runtime.runPromise(AssetsService)
  const produced = assets.allocate({ zone: 'artifact', title: '同一条消息的其他产出', messageId: mainUser.message.id })
  await writeFile(produced.path, 'keep artifact')
  const unrelated = join(directory, 'library/手动笔记.md')
  await writeFile(unrelated, 'keep note')
  const cases = [mainUser, mainAssistant, sideUser, sideAssistant]
  const [first, duplicate] = await Promise.all([
    json<AssetRecord>(bookmarkPath(mainUser.message.id), 'PUT', { content: '伪造正文', threadId: thread.id }),
    json<AssetRecord>(bookmarkPath(mainUser.message.id), 'PUT'),
  ])
  assert.deepEqual(duplicate, first)
  assert.equal(first.title, [...longTitle].slice(0, 30).join(''))
  const records = [first, ...await Promise.all(cases.slice(1).map(({ message }) => json<AssetRecord>(bookmarkPath(message.id), 'PUT')))]
  assert.equal(records[2]!.title, `收藏消息 · ${sideUser.message.createdAt.slice(0, 10)}`)
  assert.equal((await readdir(join(directory, 'library'))).length, 5)
  const readIndex = (asset: AssetRecord) => {
    const db = new Database(assets.indexPath, { readonly: true })
    try {
      return db.prepare('SELECT message_id, thread_id, zone, in_library, status FROM assets WHERE id = ?').get(asset.id)
    } finally {
      db.close()
    }
  }
  for (const [index, { message }] of cases.entries()) {
    const asset = records[index]!
    assert.deepEqual(readIndex(asset), {
      message_id: message.id, thread_id: message.threadId, zone: 'library', in_library: 1, status: 'active',
    })
    const expected = `- 角色：${message.role === 'user' ? '用户' : '助手'}\n- 来源会话：${message.threadId ? '发版旁聊' : '主对话'}\n- 时间：${message.createdAt}\n\n${message.content}`
    const markdown = await readFile(asset.absolutePath, 'utf8')
    assert.match(markdown, /^<!-- damiao:message-bookmark:[a-f0-9]{64} -->\n\n/u)
    assert.equal(markdown.slice(markdown.indexOf('\n\n') + 2), expected)
    assert.equal((await json<AssetContentResponse>(`/assets/${asset.id}/content`)).textContent, expected)
  }
  await json('/assets/reindex', 'POST')
  const fts = await json<AssetListResponse>('/assets?q=' + encodeURIComponent('独特全文尾部'))
  assert.deepEqual(fts.items.map(({ id }) => id), [records[1]!.id])
  for (const term of ['damiao:message-bookmark', 'message-bookmark']) {
    assert.equal((await json<AssetListResponse>(`/assets?q=${encodeURIComponent(term)}`)).total, 0)
  }
  for (const asset of records) {
    const rebuilt = await json<AssetRecord>(`/assets/${asset.id}`)
    assert.deepEqual([rebuilt.messageId, rebuilt.threadId, rebuilt.title], [asset.messageId, asset.threadId, asset.title])
  }
  assert.deepEqual(new Set(await json<string[]>(prefix)), new Set(cases.map(({ message }) => message.id)))

  await json(`/assets/${first.id}`, 'PATCH', { status: 'archived', title: '用户手动改名' })
  assert.ok(!(await json<string[]>(prefix)).includes(mainUser.message.id))
  const restored = await json<AssetRecord>(bookmarkPath(mainUser.message.id), 'PUT')
  assert.deepEqual([restored.id, restored.status, restored.title], [first.id, 'active', '用户手动改名'])
  await json(`/assets/${first.id}`, 'PATCH', { status: 'archived' })

  const sideBookmark = records[3]!
  await rm(sideBookmark.absolutePath)
  assert.ok(!(await json<string[]>(prefix)).includes(sideAssistant.message.id))
  await json('/assets/reindex', 'POST')
  assert.equal((await call(`/assets/${sideBookmark.id}`)).status, 404)
  const recreated = await json<AssetRecord>(bookmarkPath(sideAssistant.message.id), 'PUT')
  assert.equal(recreated.id, sideBookmark.id)
  assert.ok(existsSync(recreated.absolutePath))
  assert.ok((await json<string[]>(prefix)).includes(sideAssistant.message.id))
  await rm(sideBookmark.absolutePath)
  assert.equal(await json(bookmarkPath(sideAssistant.message.id), 'DELETE'), null)
  assert.equal(readIndex(sideBookmark), undefined)
  assert.ok(!(await readFile(assets.manifestPath, 'utf8')).includes(`"id":"${sideBookmark.id}"`))

  await rm(first.absolutePath)
  await symlink(unrelated, first.absolutePath)
  assert.equal((await call(bookmarkPath(mainUser.message.id), 'DELETE')).status, 409)
  assert.equal(await readFile(unrelated, 'utf8'), 'keep note')
  await rm(first.absolutePath)
  const userMarkdown = '# 用户原文件\n\n独立笔记搜索命中。'
  await writeFile(first.absolutePath, userMarkdown)
  assert.equal((await call(bookmarkPath(mainUser.message.id), 'DELETE')).status, 409)
  assert.ok(!(await json<string[]>(prefix)).includes(mainUser.message.id))
  const findReplacement = async () => {
    const { items } = await json<AssetListResponse>(`/assets?scope=library&q=${encodeURIComponent('独立笔记搜索')}`)
    assert.deepEqual(items.map(({ id, title, messageId, threadId }) => ({ id, title, messageId, threadId })), [
      { id: first.id, title: '用户原文件', messageId: null, threadId: null },
    ])
  }
  await findReplacement()
  await json('/assets/reindex', 'POST')
  await findReplacement()
  assert.equal((await json<AssetContentResponse>(`/assets/${first.id}/content`)).textContent, userMarkdown)
  const rebookmarked = await json<AssetRecord>(bookmarkPath(mainUser.message.id), 'PUT')
  assert.notEqual(rebookmarked.relativePath, first.relativePath)
  assert.equal(rebookmarked.messageId, mainUser.message.id)
  assert.equal(await readFile(first.absolutePath, 'utf8'), userMarkdown)
  assert.ok((await json<string[]>(prefix)).includes(mainUser.message.id))
  assert.equal(await json(bookmarkPath(mainUser.message.id), 'DELETE'), null)
  assert.equal(await json(bookmarkPath(mainUser.message.id), 'DELETE'), null)
  assert.equal(existsSync(rebookmarked.absolutePath), false)
  assert.equal(readIndex(rebookmarked), undefined)
  assert.ok(!(await readFile(assets.manifestPath, 'utf8')).includes(`"id":"${rebookmarked.id}"`))
  assert.ok(!(await readFile(assets.manifestPath, 'utf8')).includes(`"id":"${first.id}"`))
  assert.equal(await readFile(produced.path, 'utf8'), 'keep artifact')
  assert.equal(await readFile(unrelated, 'utf8'), 'keep note')
  await json('/assets/reindex', 'POST')
  await findReplacement()
  assert.equal((await call(`/assets/${rebookmarked.id}`)).status, 404)
  assert.equal((await json<string[]>(prefix)).length, 2)
})

test('bookmark allocation skips an occupied symlink and rejects a symlinked library root', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()
  const first = assets.bookmarkMessage(bookmarkFixture, null)
  const target = join(directory, 'outside-library.md')
  await rm(first.absolutePath)
  await symlink(target, first.absolutePath)
  assert.throws(() => assets.removeMessageBookmark(bookmarkFixture.id), { _tag: 'ConflictError' })
  const saved = assets.bookmarkMessage(bookmarkFixture, null)
  assert.notEqual(saved.relativePath, first.relativePath)
  assert.equal(fs.readlinkSync(first.absolutePath), target)
  assert.equal(existsSync(target), false)

  const nextRoot = join(directory, 'foreign-library')
  fs.renameSync(join(directory, 'library'), nextRoot)
  await symlink(nextRoot, join(directory, 'library'))
  const manifestBefore = await readFile(assets.manifestPath, 'utf8')
  assert.throws(() => assets.bookmarkMessage(bookmarkFixture, null), { _tag: 'ConflictError' })
  assert.equal(await readFile(assets.manifestPath, 'utf8'), manifestBefore)
})

test('bookmark file races accept the same marker, preserve a conflicting file and finish cleanup after ENOENT', async (context) => {
  const { open } = await home(context)
  const assets = open()
  const link = fs.linkSync
  const unlink = fs.unlinkSync
  const linkOwned = context.mock.method(fs, 'linkSync', (source: string, target: string) => {
    link(source, target)
    link(source, target)
  })
  syncBuiltinESMExports()
  const saved = (() => {
    try {
      return assets.bookmarkMessage(bookmarkFixture, null)
    } finally {
      linkOwned.mock.restore()
      syncBuiltinESMExports()
    }
  })()
  assert.equal(linkOwned.mock.callCount(), 1)
  assert.deepEqual(assets.messageBookmarkIds(), [bookmarkFixture.id])

  const unlinkMissing = context.mock.method(fs, 'unlinkSync', (path: string) => {
    unlink(path)
    unlink(path)
  })
  syncBuiltinESMExports()
  try {
    assert.equal(assets.removeMessageBookmark(bookmarkFixture.id), null)
  } finally {
    unlinkMissing.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(unlinkMissing.mock.callCount(), 1)
  assert.equal(await readFile(assets.manifestPath, 'utf8'), '')
  assert.throws(() => assets.get(saved.id), { _tag: 'NotFoundError' })

  const userMarkdown = '# 用户独立保存的文件'
  const linkConflict = context.mock.method(fs, 'linkSync', (source: string, target: string) => {
    fs.writeFileSync(target, userMarkdown, { flag: 'wx' })
    link(source, target)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => assets.bookmarkMessage(bookmarkFixture, null), { _tag: 'ConflictError' })
  } finally {
    linkConflict.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(linkConflict.mock.callCount(), 1)
  assert.equal(await readFile(saved.absolutePath, 'utf8'), userMarkdown)
  assert.equal(await readFile(assets.manifestPath, 'utf8'), '')
  assert.equal(assets.get(saved.id).messageId, null)
  assert.notEqual(assets.bookmarkMessage(bookmarkFixture, null).id, saved.id)
})

test('the derived index rebuild clears legacy bookmark markers and keeps its large file read limit', async (context) => {
  const { directory, open } = await home(context)
  const assets = open()
  const saved = assets.bookmarkMessage(bookmarkFixture, null)
  const withHeader = (await readFile(saved.absolutePath, 'utf8')).replace(/^<!-- damiao:/u, '<!-- agent-desk:')
  await writeFile(saved.absolutePath, withHeader)
  assets.stop()

  const legacy = new Database(assets.indexPath)
  try {
    legacy.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run()
    legacy.prepare('UPDATE assets_fts SET body = ?').run(withHeader)
  } finally {
    legacy.close()
  }
  const reopened = open()
  assert.deepEqual(reopened.messageBookmarkIds(), [bookmarkFixture.id])
  assert.equal(reopened.bookmarkMessage(bookmarkFixture, null).id, saved.id)
  assert.equal(await readFile(saved.absolutePath, 'utf8'), withHeader)
  const content = reopened.content(saved.id)
  assert.equal(content.asset.messageId, bookmarkFixture.id)
  assert.equal(content.textContent, withHeader.slice(withHeader.indexOf('\n\n') + 2))
  for (const term of ['agent-desk', 'message-bookmark']) {
    assert.equal(reopened.search(term).total, 0)
  }
  assert.equal(reopened.search('全文内容关键字').total, 1)
  await truncate(saved.absolutePath, maxRawStreamBytes + 1)
  assert.equal(reopened.get(saved.id).sha256, null)
  assert.equal(reopened.search('全文内容关键字').total, 0)

  const copied = join(directory, 'library/手动复制.md')
  await writeFile(copied, withHeader)
  const matches = reopened.search('agent-desk').items
  assert.deepEqual(matches.map(({ absolutePath }) => absolutePath), [copied])
  assert.equal(reopened.content(matches[0]!.id).textContent, withHeader)
})
