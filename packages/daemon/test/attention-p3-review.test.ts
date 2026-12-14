import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AttentionHabitsResult, AttentionLedger, AttentionOnboarding, SourceId } from '@damiao/contracts'
import { Effect, Fiber } from 'effect'
import { suppressedKey } from '../src/contexts/attention/habits.js'
import { startAttentionTicker } from '../src/contexts/attention/infra.js'
import { scanLocal } from '../src/contexts/attention/onboarding.js'
import type { ProbeCommand } from '../src/contexts/attention/probes/index.js'
import { emptyIdentity } from '../src/contexts/attention/probes/self-identity.js'
import { createComposioCalendarSensorPlugin, GOOGLECALENDAR_EVENTS_LIST } from '../src/contexts/connectors/composio-calendar.js'
import { COMPOSIO_CATALOG } from '../src/contexts/connectors/composio.js'
import type { ConnectorReadOnlyClient } from '../src/contexts/connectors/registry.js'
import { at, createAttentionHarness, insertUserMessage, iso, seedRecordedAttentionCard } from './fixtures/attention-harness.js'
import { gitRepo, realGit } from './fixtures/git-fixture.js'

const HOUR = 3_600_000

// --- 1 + 3: the Day-1 scan is strictly local, off the ledger permit, under one deadline, and only the user's own ------

test('review 1/3: Day-1 reads review requests from the local cache only (never gh), off the permit and under one deadline; no verified email means no branch and no rhythm', async (context) => {
  const calls: string[] = []
  let releaseScan: (() => void) | undefined
  const scanGate = new Promise<void>((resolve) => { releaseScan = resolve })
  const run: ProbeCommand = async (command, args) => {
    calls.push([command, ...args].join(' '))
    if (command === 'git' && args.includes('config')) {
      await scanGate
      return { stdout: '', exitCode: 1 }
    }
    if (command === 'git' && args.includes('for-each-ref')) return { stdout: `feat/x\t${new Date().toISOString()}\tstranger@example.test\n`, exitCode: 0 }
    if (command === 'git' && args.includes('log')) return { stdout: `${new Date().toISOString()}\tstranger@example.test\n`, exitCode: 0 }
    return { stdout: '', exitCode: 1 }
  }
  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run } })
  await mkdir(join(h.home, 'code', 'app', '.git'), { recursive: true })
  const now = new Date()
  await h.ingest([
    {
      source: 'github', threadId: 'github:org/app#7', threadTitle: 'org/app #7', sender: 'GitHub', timestamp: new Date(now.getTime() - HOUR).toISOString(),
      content: '加登录', workspaceHint: 'org/app', metadata: { number: 7, title: '加登录', state: 'OPEN', updatedAt: new Date(now.getTime() - HOUR).toISOString(), reviewers: ['Casey'] },
    },
    {
      source: 'github', threadId: 'github:org/app#8', threadTitle: 'org/app #8', sender: 'GitHub', timestamp: new Date(now.getTime() - HOUR).toISOString(),
      content: '别人的', workspaceHint: 'org/app', metadata: { number: 8, title: '别人的', state: 'OPEN', updatedAt: new Date(now.getTime() - HOUR).toISOString(), reviewers: ['someone'] },
    },
    {
      source: 'github', threadId: 'github:org/app#9', threadTitle: 'org/app #9', sender: 'GitHub', timestamp: new Date(now.getTime() - HOUR).toISOString(),
      content: '已合入', workspaceHint: 'org/app', metadata: { number: 9, title: '已合入', state: 'MERGED', merged: true, reviewers: ['casey'] },
    },
  ], now)

  // The scan blocks on git; meanwhile the ledger answers captures and turn ends at once.
  const scanning = h.send<AttentionOnboarding>('POST', '/attention/onboarding', { consent: true })
  await new Promise((resolve) => setTimeout(resolve, 50))
  const started = Date.now()
  await h.run(h.attention.capture({ title: '扫描中也能记账', court: 'you' }))
  assert.ok(Date.now() - started < 1_000, 'a slow scan never holds the ledger permit')
  await h.send('POST', '/attention/onboarding', { consent: true }, 409)
  releaseScan!()
  const scanned = await scanning

  assert.equal(calls.filter((call) => call.startsWith('gh ')).length, 0, 'gh is never invoked')
  assert.deepEqual(scanned.candidates.map(({ kind, title }) => [kind, title]), [['review', '评审 org/app#7：加登录']],
    'only an open cached PR that names the user; nothing from authors that are not verifiably the user')
  assert.equal((await h.api<AttentionLedger>('/attention/ledger')).habits.some(({ key }) => key.startsWith('window:')), false, 'no rhythm from strangers')
})

test('review 3: scanLocal stops at its one scan-wide deadline even when git never answers', async () => {
  const home = await mkdtemp(join(tmpdir(), 'attention-home-'))
  try {
    await mkdir(join(home, 'code', 'a', '.git'), { recursive: true })
    await mkdir(join(home, 'code', 'b', '.git'), { recursive: true })
    const hang: ProbeCommand = () => new Promise(() => {})
    const started = Date.now()
    const result = await scanLocal({
      run: hang, home, identity: { emails: ['me@example.test'], logins: [], names: [] }, now: new Date(),
      knownRepos: [], events: [], reviews: [], deadlineMs: 200,
    })
    assert.ok(Date.now() - started < 2_000, 'one deadline for the whole scan')
    assert.deepEqual([result.candidates.length, result.rhythm], [0, null])
    const none = await scanLocal({ run: realGit, home, identity: emptyIdentity, now: new Date(), knownRepos: [], events: [], reviews: [] })
    assert.deepEqual([none.candidates.length, none.rhythm], [0, null], 'no verified email: nobody is the user')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// --- 2: an ordinary git revert reopens a merged ref, even past the 7-day undo window ---------------------------------

test('review 2: a real repo: feature merged into main closes silently, an ordinary git revert reopens it (also after 7 days), a revert of the revert closes it again', async (context) => {
  const repo = await gitRepo(context)
  await repo.git('checkout', '-q', '-b', 'feat')
  await writeFile(join(repo.dir, 'b.txt'), 'feature\n')
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', 'feature')
  await repo.git('checkout', '-q', 'main')
  await repo.git('merge', '-q', '--no-ff', '-m', 'merge feat', 'feat')

  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run: realGit } })
  await h.run(h.attention.tick(at(8, 9)))
  const loop = (await h.run(h.attention.capture({
    title: '等 feat 合入 main', court: 'them', probe: { kind: 'git_ref', args: { repo: repo.dir, ref: 'feat', into: 'main' } },
  }, at(8, 9, 1)))).loop
  assert.equal(loop.state, 'soft_closed', 'merged: silently closed')

  const mergeOid = await repo.git('rev-parse', 'HEAD')
  await repo.git('revert', '--no-edit', '-m', '1', mergeOid)
  // Eight days later: past the undo window, the merged ref is still read.
  const later = at(16, 10)
  await h.exec((db) => db.prepare('UPDATE loops SET next_verify_at = ? WHERE id = ?').run(iso(16, 9), loop.id))
  await h.run(h.attention.verifyDue(later))
  let current = (await h.api<AttentionLedger>('/attention/ledger')).items.find(({ id }) => id === loop.id)!
  assert.equal(current.state, 'open', 'an ordinary revert commit on main reopens the loop')
  assert.match(current.closeNote ?? '', /revert/)

  // The old `done` reading cannot close it again; a revert of the revert can.
  const revertOid = await repo.git('rev-parse', 'HEAD')
  await repo.git('revert', '--no-edit', revertOid)
  await h.exec((db) => db.prepare('UPDATE loops SET next_verify_at = ? WHERE id = ?').run(iso(16, 10), loop.id))
  await h.run(h.attention.verifyDue(at(16, 11)))
  current = (await h.api<AttentionLedger>('/attention/ledger')).items.find(({ id }) => id === loop.id)!
  assert.notEqual(current.state, 'open', 'the change is back on main')
})

// --- 4: the calendar sensor and ordinary meetings ---------------------------------------------------------------------

test('review 4: Day-1 reads the local calendar cache and a meeting end wakes patrol', async (context) => {
  assert.equal(COMPOSIO_CATALOG.find(({ slug }) => slug === 'googlecalendar')?.supportsSensor, true)
  const now = new Date()
  const soon = new Date(now.getTime() + 2 * HOUR)
  const calls: string[] = []
  const connector: ConnectorReadOnlyClient = {
    connectorId: 'composio-cal-1' as SourceId, kind: 'mcp', readOnlyToolNames: [GOOGLECALENDAR_EVENTS_LIST],
    listTools: async () => [{ name: GOOGLECALENDAR_EVENTS_LIST, description: '', readOnly: true }] as never,
    callTool: async () => { throw new Error('writes are never used') },
    callReadOnly: async (name) => {
      calls.push(name)
      return { structuredContent: { successful: true, data: { items: [
        { id: 'ev1', summary: '需求评审', htmlLink: 'https://calendar.example.test/event/ev1',
          start: { dateTime: soon.toISOString() }, end: { dateTime: new Date(soon.getTime() + HOUR).toISOString() } },
        { id: 'ev2', summary: '已取消', status: 'cancelled', start: { dateTime: soon.toISOString() }, end: { dateTime: soon.toISOString() } },
      ] } } }
    },
  }
  const plugin = createComposioCalendarSensorPlugin('calendar-1' as SourceId, 'composio-cal-1' as SourceId, 'work')
  const polled = await plugin.poll!({
    sensorId: 'calendar-1' as SourceId, config: {}, cursor: {}, baselineEstablished: false, connector, signal: new AbortController().signal, now,
  })
  assert.deepEqual(calls, [GOOGLECALENDAR_EVENTS_LIST], 'only the read-only listing tool')
  assert.equal(polled.fragments?.length, 1)
  assert.deepEqual((polled.fragments![0]!.metadata as { eventId: string }).eventId, 'ev1')
  assert.equal((polled.fragments![0]!.metadata as { url: string }).url, 'https://calendar.example.test/event/ev1')
  assert.equal(polled.fragments![0]!.facts?.[0]?.url, 'https://calendar.example.test/event/ev1')
  const again = await plugin.poll!({
    sensorId: 'calendar-1' as SourceId, config: {}, cursor: polled.nextCursor, baselineEstablished: true, connector, signal: new AbortController().signal, now,
  })
  assert.equal(again.fragments?.length, 0, 'an unchanged event is not written again')

  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.ingest(polled.fragments!.map((fragment) => ({ ...fragment, source: 'calendar' as SourceId, metadata: fragment.metadata ?? {} })), now)
  await h.ingest(polled.fragments!.map((fragment) => ({ ...fragment, source: 'calendar' as SourceId, timestamp: new Date(now.getTime() + 1).toISOString(), metadata: fragment.metadata ?? {} })), now)
  const scanned = await h.send<AttentionOnboarding>('POST', '/attention/onboarding', { consent: true })
  assert.deepEqual(scanned.candidates.map(({ kind, title }) => [kind, title]), [['calendar', '准备「需求评审」']], 'one candidate per event')

  // An ordinary meeting can wake patrol without a loop of its own.
  const h2 = await createAttentionHarness(context, '## 在跟的事\n')
  await h2.run(h2.attention.tick(at(8, 9)))
  await h2.run(h2.attention.capture({ title: '回复报价', court: 'you' }, at(8, 9, 1)))
  h2.attention.bindBrain({ activeTurns: () => 0, patrol: async () => ({ text: 'null', tokens: 1 }) })
  await h2.ingest([{
    source: 'calendar' as SourceId, threadId: 'calendar:c:standup', threadTitle: '站会', sender: 'Google Calendar', timestamp: iso(8, 9),
    content: '站会', metadata: { eventId: 'standup', title: '站会', startsAt: iso(8, 9, 45), endsAt: iso(8, 10, 5) },
  }], at(8, 9, 2))
  await h2.run(h2.attention.tick(at(8, 10)))
  await h2.run(h2.attention.tick(at(8, 10, 10)))
  assert.equal((await h2.sql("SELECT id FROM touches WHERE id LIKE 'patrol_fact_%'")).length, 2)
})

// --- 6: a push with no local ref change ---------------------------------------------------------------------------------

test('review 6: a push does not mechanically interrupt the user', async (context) => {
  const repo = await gitRepo(context)
  await repo.git('remote', 'add', 'origin', 'git@github.com:Org/App.git')
  // An unmerged branch keeps the git_ref loop open, so its repository is watched.
  await repo.git('checkout', '-q', '-b', 'feat')
  await writeFile(join(repo.dir, 'b.txt'), 'two\n')
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', 'feat')
  await repo.git('checkout', '-q', 'main')
  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run: realGit } })
  await h.run(h.attention.tick(at(8, 9)))
  await h.run(h.attention.capture({ title: '收尾 feat', court: 'you', probe: { kind: 'git_ref', args: { repo: repo.dir, ref: 'feat', into: 'main' } } }, at(8, 9, 1)))
  assert.deepEqual(await h.sql(`SELECT state FROM loops WHERE probe_kind = 'git_ref'`), [{ state: 'open' }], 'the unmerged branch stays open')
  await h.run(h.attention.capture({ title: '回复报价', court: 'you' }, at(8, 9, 2)))
  await h.run(h.attention.tick(at(8, 10)))
  const quiet = await h.run(h.attention.tick(at(8, 11)))
  assert.ok(!quiet.moments.includes('shift'), 'no ref moved, no push: nothing')
  await h.ingest([{
    source: 'git' as SourceId, threadId: 'git:push:1', sender: 'git', timestamp: iso(8, 11, 30), content: 'pushed main',
    metadata: { event: 'push', repo: 'org/app' },
  }], at(8, 11, 30))
  const pushed = await h.run(h.attention.tick(at(8, 12)))
  assert.deepEqual(pushed.moments, [])
  await h.ingest([{
    source: 'git' as SourceId, threadId: 'git:push:2', sender: 'git', timestamp: iso(8, 12, 30), content: 'pushed elsewhere',
    metadata: { event: 'push', repo: 'someone/else' },
  }], at(8, 12, 30))
  assert.ok(!(await h.run(h.attention.tick(at(8, 13)))).moments.includes('shift'), 'a push anywhere else says nothing')
})

// --- 8: wrap ------------------------------------------------------------------------------------------------------------

test('review 8: wrap publishes its flips, obeys the wrap switch, counts exactly what it lists, and a goodbye belongs to its own day and clears queued arrivals', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  // Friday, December 11th; seven work items open.
  await h.run(h.attention.tick(at(11, 9)))
  for (let index = 1; index <= 7; index++) await h.run(h.attention.capture({ title: `工作 ${index}`, court: 'you', lane: 'work' }, at(11, 9, index)))
  const wrapEvents = async () => (await h.sql<{ summary: string }>(`SELECT summary_json AS summary FROM events WHERE type = 'attention.updated'`))
    .filter(({ summary }) => (JSON.parse(summary) as { reason?: string }).reason === 'wrap').length
  await h.run(h.attention.tick(at(11, 17, 50)))
  const before = await wrapEvents()
  await h.run(h.attention.tick(at(11, 18, 5)))
  assert.equal(await wrapEvents(), before + 1, 'entering the wrap window tells the desk to re-read')
  const { wrap } = await h.run(h.attention.ledger(at(11, 18, 6)))
  assert.equal(wrap.active, true)
  assert.equal(wrap.fridayPromise?.count, wrap.fridayPromise?.titles.length, 'the promise counts what it lists')
  assert.match(wrap.line, new RegExp(`工作上的这 ${wrap.fridayPromise!.titles.length} 件周一再提醒你`))

  await h.send('PUT', '/attention/config', { moments: { wrap: { work: false } } })
  assert.equal((await h.run(h.attention.ledger(at(11, 18, 7)))).wrap.active, true, 'the retired switch does not hide the receipt')

  // A goodbye said at 23:30 on Monday belongs to Monday: Tuesday after 04:00 is not wrapped up.
  const h2 = await createAttentionHarness(context, '## 在跟的事\n')
  await h2.run(h2.attention.tick(at(14, 9)))
  await h2.exec((db) => insertUserMessage(db, '今天先这样，下班了', iso(14, 23, 30)))
  await h2.run(h2.attention.tick(at(15, 5)))
  assert.equal((await h2.run(h2.attention.ledger(at(15, 5, 1)))).wrap.active, false, 'last night\'s goodbye is not today\'s')

  // A goodbye today drops an arrival that was waiting for the user's turn to end.
  const h3 = await createAttentionHarness(context, '## 在跟的事\n')
  await h3.run(h3.attention.tick(at(14, 9)))
  await h3.run(h3.attention.capture({ title: '回复报价', court: 'you' }, at(14, 9, 1)))
  await h3.exec((db) => insertUserMessage(db, '好的，下班了', iso(14, 16)))
  const after3 = await h3.run(h3.attention.tick(at(14, 16, 1)))
  assert.ok(!after3.moments.includes('arrival'), 'no arrival after a goodbye')
  assert.equal((await h3.run(h3.attention.ledger(at(14, 16, 2)))).wrap.active, true)
})

// --- 10: habits ---------------------------------------------------------------------------------------------------------

test('review 10: twenty pinned rules survive a circuit breaker; [不对] deletes quiet, source and proposal rows and learning never brings them back', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 9)))
  h.github.prs.set('org/app#70', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  const closed = await h.run(h.attention.capture({ title: '等 org/app#70 合入', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 70 } } }, at(8, 9, 1)))
  assert.equal(closed.loop.state, 'soft_closed')
  for (let index = 0; index < 20; index++) await h.send('POST', '/attention/rules', { sentence: `第 ${index} 条规矩` })
  await h.send('POST', '/attention/rules', { sentence: '第 21 条规矩' }, 409)
  const pinnedBefore = (await h.api<AttentionLedger>('/attention/ledger')).habits.filter(({ pinned }) => pinned).map(({ key }) => key).sort()
  assert.equal(pinnedBefore.length, 20)

  await h.send('POST', `/attention/loops/${closed.loop.id}/undo-close`, undefined)
  const afterUndo = await h.api<AttentionLedger>('/attention/ledger')
  assert.deepEqual(afterUndo.habits.filter(({ pinned }) => pinned).map(({ key }) => key).sort(), pinnedBefore, 'every pinned rule survives')
  assert.deepEqual(afterUndo.silentClose.find(({ probe }) => probe === 'gh_pr')?.circuitOpen, true, 'the breaker still trips')
  assert.ok(!afterUndo.habits.some(({ key }) => key.startsWith('circuit:')), 'breakers never take a notebook line')
  h.github.prs.set('org/app#71', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  const held = await h.run(h.attention.capture({ title: '等 org/app#71 合入', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 71 } } }, at(8, 9, 2)))
  assert.equal(held.loop.state, 'presumed_done', 'with the breaker open a merge only stops the nagging')

  // [不对] on learned rows removes them, and the learner leaves them alone.
  const h2 = await createAttentionHarness(context, '## 在跟的事\n')
  await h2.run(h2.attention.tick(at(8, 9)))
  await h2.exec((db) => {
    const put = db.prepare(`INSERT INTO habits (key, sentence, stats_json, pinned, updated_at) VALUES (?, ?, ?, 0, ?)`)
    put.run('quiet:shift:work', '换挡先不提', JSON.stringify({ moment: 'shift', lane: 'work', notice: true }), iso(8, 9))
    put.run('source:jira', 'Jira 来源先不提', JSON.stringify({ source: 'jira', notice: true }), iso(8, 9))
    put.run('propose:quota:4', '要不要多一张', JSON.stringify({ proposal: { dailyQuota: 4 } }), iso(8, 9))
  })
  for (const key of ['quiet:shift:work', 'source:jira', 'propose:quota:4']) {
    const result = await h2.send<AttentionHabitsResult>('PATCH', `/attention/habits/${key}`, { action: 'reject' })
    assert.ok(!result.habits.some((habit) => habit.key === key), `${key} is gone from the notebook`)
    assert.equal((await h2.sql<{ n: number }>('SELECT COUNT(*) AS n FROM habits WHERE key = ?', suppressedKey(key)))[0]!.n, 0, 'no marker row')
    assert.equal((await h2.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM touches WHERE shadow = 0 AND posture = 'quiet'
      AND json_extract(meta_json, '$.suppressed') = ?`, key))[0]!.n, 1, 'the suppression is a touch')
  }
  await h2.send('PATCH', `/attention/habits/${suppressedKey('source:jira')}`, { action: 'confirm' }, 400)
  await h2.run(h2.attention.tick(at(8, 20)))
  const habits = (await h2.api<AttentionLedger>('/attention/ledger')).habits
  assert.deepEqual(habits.map(({ key }) => key), [], 'learning never recreates a rejected row and never shows a marker')
})

// --- 11: prep accounting and freshness ----------------------------------------------------------------------------------

test('review 11: prep books on the logical day it is dispatched on, an overrun is booked in full, and stale prep (newer evidence) is not shown', async (context) => {
  let usage = 0
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    prepDailyCap: 20_000,
    infer: (request) => {
      if (!request.disableAllTools) return '好的。'
      request.onUsage?.({ total: usage } as never)
      return '- 要点\n草稿：好的。'
    },
  })
  await h.run(h.attention.tick(at(8, 3, 50)))
  await h.run(h.attention.capture({ title: '回复法务', court: 'you', dueAt: iso(8, 18) }, at(8, 3, 51)))

  // A tick that started before 04:00 dispatches prep after it: it is booked on the new day.
  usage = 9_000
  const id = await h.run(h.attention.prepDue(at(8, 4, 1)))
  assert.ok(id)
  const [row] = await h.sql<{ at: string; tokens: number }>('SELECT at, tokens FROM touches WHERE id = ?', id)
  assert.equal(row!.at, iso(8, 4, 1))
  assert.equal(row!.tokens, 9_000, 'reported usage above the reservation is booked in full')
  const ledger = await h.run(h.attention.ledger(at(8, 4, 2)))
  assert.equal(ledger.budget.prepTokens, 9_000)
  assert.equal(ledger.preps.length, 1)

  // Newer evidence on the loop makes that prep stale.
  await h.exec((db) => db.prepare(`INSERT INTO evidence (id, object_key, loop_id, probe, level, verdict, actor_is_self, summary, digest, observed_at)
    SELECT 'ev_new', 'chat:new', id, 'chat', 1, 'progressed', 0, '法务又发来一版', 'digest-new', ? FROM loops WHERE title = '回复法务'`).run(iso(8, 5)))
  assert.equal((await h.run(h.attention.ledger(at(8, 5, 1)))).preps.length, 0, 'stale prep is not offered')
})

// --- 12: one operation per react ----------------------------------------------------------------------------------------

test('review 12: react takes exactly one operation; combinations, false flags and an empty body are 400 with no ledger change', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 9)))
  const { loop } = await h.run(h.attention.capture({ title: '回复报价', court: 'you' }))
  const id = await h.exec((db) => seedRecordedAttentionCard(db, loop.id, at(8, 9)))
  const snapshot = async () => JSON.stringify(await h.sql('SELECT id, reaction, meta_json FROM touches ORDER BY id'))
  const before = await snapshot()
  for (const body of [{ dismiss: true, next: true }, { dismiss: true, optionId: 'a' }, { next: false }, { dismiss: false }, {}]) {
    await h.send('POST', `/attention/touches/${id}/react`, body, 400)
  }
  assert.equal(await snapshot(), before)
  await h.send('POST', `/attention/touches/${id}/react`, { dismiss: true })
})

// --- tick cadence ---------------------------------------------------------------------------------------------------------

test('review 5: the ticker keeps its cadence while a prep call is slow', async (context) => {
  let releasePrep: (() => void) | undefined
  const prepGate = new Promise<void>((resolve) => { releasePrep = resolve })
  context.after(() => releasePrep?.())
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    prepDailyCap: 20_000,
    infer: async (request) => {
      if (request.disableAllTools) await prepGate
      return '- 要点'
    },
  })
  await h.run(h.attention.capture({ title: '回复法务', court: 'you', dueAt: new Date(Date.now() + 4 * HOUR).toISOString() }))
  const ticks: number[] = []
  const ticker = h.runtime.runFork(Effect.scoped(startAttentionTicker(10, () => {
    ticks.push(Date.now())
    return new Date()
  }).pipe(Effect.andThen(Effect.never))))
  context.after(() => Effect.runPromise(Fiber.interrupt(ticker)))
  await new Promise((resolve) => setTimeout(resolve, 600))
  assert.ok(ticks.length >= 4, `ticks keep coming while prep waits (${ticks.length})`)
  releasePrep!()
  await Effect.runPromise(Fiber.interrupt(ticker))
})
