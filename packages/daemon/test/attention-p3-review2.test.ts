import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { AttentionHabitsResult, AttentionLedger, SensorPollResult, SourceId } from '@damiao/contracts'
import { Effect } from 'effect'
import { INTERRUPTED_HINT } from '../src/contexts/attention/onboarding.js'
import { runProbe, type ProbeCommand, type ProbeDeps } from '../src/contexts/attention/probes/index.js'
import { emptyIdentity } from '../src/contexts/attention/probes/self-identity.js'
import {
  createGithubBuiltinConnectorPlugin, createGithubPrsSensorPlugin, validateReadOnlyGhArgs,
  type GithubBranchHead, type GithubPrSummaryItem, type GithubReadOnlyNativeClient,
} from '../src/contexts/connectors/builtin/github.js'
import { createComposioCalendarSensorPlugin, GOOGLECALENDAR_EVENTS_LIST } from '../src/contexts/connectors/composio-calendar.js'
import type { NewAmbientFragmentInput } from '../src/contexts/connectors/domain.js'
import type { ConnectorReadOnlyClient } from '../src/contexts/connectors/registry.js'
import { at, createAttentionHarness, insertUserMessage, iso } from './fixtures/attention-harness.js'
import { gitRepo, realGit } from './fixtures/git-fixture.js'

// Regression tests for the second P3 review, one block per finding.

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const itemOf = async (h: Harness, id: string) => (await h.api<AttentionLedger>('/attention/ledger')).items.find((item) => item.id === id)!

// --- 1: a revert is never lost behind a long history; a moved branch keeps its integrated identity ------------------

/** `count` empty commits on `main` in one `git fast-import` run (seconds faster than `git commit` in a loop). */
function fillerCommits(repo: Awaited<ReturnType<typeof gitRepo>>, count: number) {
  const tip = execFileSync('git', ['-C', repo.dir, 'rev-parse', 'main'], { env: repo.env }).toString().trim()
  const stream = Array.from({ length: count }, (_, index) => {
    const message = `filler ${index}\n`
    return [`commit refs/heads/main`, `committer Fixture <fixture@example.test> ${1_800_000_000 + index} +0000`,
      `data ${Buffer.byteLength(message)}`, message, ...(index === 0 ? [`from ${tip}`] : []), ''].join('\n')
  }).join('\n')
  execFileSync('git', ['-C', repo.dir, 'fast-import', '--quiet'], { env: repo.env, input: stream })
  execFileSync('git', ['-C', repo.dir, 'reset', '-q', '--hard', 'main'], { env: repo.env })
}

const gitDeps: ProbeDeps = {
  run: realGit, readFile: async () => '', fetchJson: async () => ({}), jira: null, slackReplies: async () => [],
  identity: emptyIdentity, now: () => new Date(),
}

test('review2 1: a revert followed by 520 commits still reopens; a revert of it closes again; a branch that moves on or is deleted keeps its pinned identity', async (context) => {
  const repo = await gitRepo(context)
  await repo.git('checkout', '-q', '-b', 'feat')
  await writeFile(join(repo.dir, 'b.txt'), 'feature\n')
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', 'feature')
  const featOid = await repo.git('rev-parse', 'HEAD')
  await repo.git('checkout', '-q', 'main')
  await repo.git('merge', '-q', '--no-ff', '-m', 'merge feat', 'feat')
  await repo.git('revert', '--no-edit', '-m', '1', await repo.git('rev-parse', 'HEAD'))
  const revertOid = await repo.git('rev-parse', 'HEAD')
  fillerCommits(repo, 520)
  assert.equal(Number(await repo.git('rev-list', '--count', `${revertOid}..main`)), 520, 'the revert is older than the newest 500 commits')

  const args = { kind: 'git_ref' as const, repo: repo.dir, ref: 'feat', into: 'main' }
  const reverted = await runProbe(args, gitDeps)
  assert.equal(reverted.verdict, 'reopened', 'the revert is found however many commits came after it')
  assert.match(reverted.summary, new RegExp(revertOid.slice(0, 7)))
  assert.equal(reverted.pin, featOid)

  await repo.git('revert', '--no-edit', revertOid)
  fillerCommits(repo, 30)
  const relanded = await runProbe(args, gitDeps)
  assert.equal(relanded.verdict, 'done', 'a revert of the revert puts it back')

  // The branch moves on with unmerged work: the pinned commit is still the one that was integrated.
  await repo.git('checkout', '-q', 'feat')
  await writeFile(join(repo.dir, 'c.txt'), 'later\n')
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', 'later work')
  await repo.git('checkout', '-q', 'main')
  assert.equal((await runProbe(args, gitDeps)).verdict, 'open', 'without a pin the moved tip reads as unmerged')
  const pinned = await runProbe({ ...args, pinned: featOid }, gitDeps)
  assert.equal(pinned.verdict, 'done', 'with the pin it stays merged')
  assert.equal(pinned.digest, relanded.digest, 'the same integration, the same state')
  await repo.git('branch', '-q', '-D', 'feat')
  assert.equal((await runProbe({ ...args, pinned: featOid }, gitDeps)).verdict, 'done', 'a deleted branch keeps its pinned identity')
  await assert.rejects(runProbe(args, gitDeps), 'without a pin a deleted branch cannot be read')
})

test('review2 1 (ledger): the probe pins the integrated commit; later unmerged commits on the branch never reopen the closed loop; a caller cannot pin', async (context) => {
  const repo = await gitRepo(context)
  await repo.git('checkout', '-q', '-b', 'feat')
  await writeFile(join(repo.dir, 'b.txt'), 'feature\n')
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', 'feature')
  const featOid = await repo.git('rev-parse', 'HEAD')
  await repo.git('checkout', '-q', 'main')
  await repo.git('merge', '-q', '--no-ff', '-m', 'merge feat', 'feat')

  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run: realGit } })
  await h.run(h.attention.tick(at(8, 9)))
  const forged = 'f'.repeat(40)
  const loop = (await h.run(h.attention.capture({
    title: '等 feat 合入 main', court: 'them', probe: { kind: 'git_ref', args: { repo: repo.dir, ref: 'feat', into: 'main', pinned: forged } },
  }, at(8, 9, 1)))).loop
  assert.equal(loop.state, 'soft_closed')
  const stored = async () => JSON.parse((await h.sql<{ args: string }>('SELECT probe_args_json AS args FROM loops WHERE id = ?', loop.id))[0]!.args) as { pinned?: string }
  assert.equal((await stored()).pinned, featOid, 'the reading pins the integrated commit, not the caller\'s value')

  await repo.git('checkout', '-q', 'feat')
  await writeFile(join(repo.dir, 'c.txt'), 'later\n')
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', 'later work')
  await repo.git('checkout', '-q', 'main')
  await h.exec((db) => db.prepare('UPDATE loops SET next_verify_at = ? WHERE id = ?').run(iso(9, 9), loop.id))
  await h.run(h.attention.verifyDue(at(9, 10)))
  assert.equal((await itemOf(h, loop.id)).state, 'soft_closed', 'new unmerged work on the branch does not undo the merge')
  assert.equal((await stored()).pinned, featOid)
})

// --- 2: prep books on the day the booking is made; a failed call keeps the usage it reported ----------------------------

const sec = (day: number, hour: number, minute: number, second: number) => new Date(2026, 11, day, hour, minute, second)
const prepTouches = (h: Harness) => h.sql<{ at: string; tokens: number; meta: string }>(
  `SELECT at, tokens, meta_json AS meta FROM touches WHERE json_extract(meta_json, '$.prep') IS NOT NULL ORDER BY at`)

test('a slow probe does not hold the prep permit across the 04:00 budget rollover', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    prepDailyCap: 20_000,
    config: { dailyTokenCap: 100_000 },
    infer: (request) => {
      if (!request.disableAllTools) return '好的。'
      request.onUsage?.({ total: 600 } as never)
      return '- 要点\n草稿：好的。'
    },
  })
  await h.run(h.attention.tick(at(8, 3, 40)))
  await h.run(h.attention.capture({ title: '回复法务', court: 'you', dueAt: iso(8, 18) }, at(8, 3, 41)))
  const watched = await h.run(h.attention.capture({ title: '等 org/app#5 合入', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 5 } } }, at(8, 3, 42)))
  // The old logical day is at the 70% stop line: a booking dated before 04:00 would be refused.
  await h.exec((db) => db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, reason_codes_json, shadow, tokens, meta_json)
    VALUES ('tch_spent', ?, NULL, NULL, 'work', 'quiet', '[]', 0, 70000, '{}')`).run(iso(8, 3, 0)))

  // Keep the probe blocked while prep checks the budget on both sides of 04:00.
  let release: (() => void) | undefined
  h.github.gates.set('org/app#5', new Promise<void>((resolve) => { release = resolve }))
  context.after(() => release?.())
  // Pending, so the rest window (before 04:00) does not skip it.
  await h.exec((db) => db.prepare(`UPDATE loops SET next_verify_at = ?, probe_status = 'pending' WHERE id = ?`).run(iso(8, 3), watched.loop.id))
  const callsBefore = h.github.calls.length
  const ticking = h.run(h.attention.tick(at(8, 3, 58), { prep: false }))
  for (let round = 0; round < 200 && h.github.calls.length === callsBefore; round++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(h.github.calls.length > callsBefore, 'the tick is inside its probe')
  let id
  try {
    assert.equal(await h.run(h.attention.prepDue(sec(8, 3, 59, 59))), null, 'the old day is at the stop line')
    id = await h.run(h.attention.prepDue(sec(8, 4, 0, 1)))
  } finally { release!(); await ticking }
  assert.ok(id, 'the new day has budget: prep is booked')
  const [row] = await prepTouches(h)
  assert.equal(row!.at, sec(8, 4, 0, 1).toISOString(), 'booked at the time the booking was made, on the new logical day')
  const budget = (await h.run(h.attention.ledger(sec(8, 4, 0, 2)))).budget
  assert.deepEqual([budget.spentTokens, budget.prepTokens], [600, 600], 'counted against the new day only')
})

test('review2 2: the provider check crossing 04:00 is re-read inside the booking write; an overrun reported before a failure is booked in full', async (context) => {
  let clock = sec(8, 3, 59, 59)
  let crossOnCheck = false
  let fail = false
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    prepDailyCap: 20_000,
    config: { dailyTokenCap: 100_000 },
    capsOutput: () => {
      if (crossOnCheck) clock = sec(8, 4, 0, 1)
      return true
    },
    infer: (request) => {
      if (!request.disableAllTools) return '好的。'
      request.onUsage?.({ total: fail ? 12_000 : 500 } as never)
      if (fail) throw new Error('model timed out after streaming')
      return '- 要点\n草稿：好的。'
    },
  })
  await h.run(h.attention.tick(at(8, 3, 40)))
  await h.run(h.attention.capture({ title: '回复法务', court: 'you', dueAt: iso(8, 18) }, at(8, 3, 41)))
  // 60% spent on the old day: still under the stop line, so only the day the write lands on tells the two apart.
  await h.exec((db) => db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, reason_codes_json, shadow, tokens, meta_json)
    VALUES ('tch_spent', ?, NULL, NULL, 'work', 'quiet', '[]', 0, 60000, '{}')`).run(iso(8, 3, 0)))
  crossOnCheck = true
  assert.ok(await h.run(h.attention.prepDue(() => clock)))
  const booked = (await prepTouches(h))[0]
  assert.equal(booked!.at, sec(8, 4, 0, 1).toISOString(), 'the write re-reads the clock after the async provider check')
  assert.equal((await h.run(h.attention.ledger(sec(8, 4, 0, 2)))).budget.spentTokens, 500, 'the new day\'s budget carries it')

  // The next loop: the model reports 12,000 tokens (over the 8,000 bound) and then fails.
  crossOnCheck = false
  fail = true
  clock = sec(8, 9, 0, 0)
  await h.run(h.attention.capture({ title: '回复客户', court: 'you', dueAt: iso(8, 20) }, at(8, 8, 59)))
  assert.ok(await h.run(h.attention.prepDue(() => clock)))
  const row = (await prepTouches(h)).at(-1)
  assert.equal(row!.tokens, 12_000, 'the reported overrun is booked even though the call failed')
  assert.equal((JSON.parse(row!.meta) as { prep: { status: string } }).prep.status, 'failed')
})

// --- 3 + 4a: the GitHub sensor is a real push producer, and a reviewer-only change refreshes the cold index ------------

/** One GitHub sensor poll through its real entry point, against a fake read-only native client. */
function githubSensor(native: Partial<GithubReadOnlyNativeClient>) {
  const sensor = createGithubPrsSensorPlugin({ mergedListBudgetMs: 2_000 })
  let cursor: Record<string, unknown> = {}
  let baseline = false
  return async (now: Date): Promise<SensorPollResult> => {
    const result = await sensor.poll!({
      sensorId: 'github-prs' as SourceId, config: { repositories: ['org/app'] }, cursor: cursor as never, baselineEstablished: baseline,
      connector: { native } as never, signal: new AbortController().signal, now,
    })
    cursor = result.nextCursor as Record<string, unknown>
    baseline = true
    return result
  }
}

/** What the sensor runtime writes into `ambient_fragments` for a poll's explicit fragments. */
const persisted = (result: SensorPollResult): NewAmbientFragmentInput[] => (result.fragments ?? []).map((fragment) => ({
  source: fragment.source ?? ('github' as SourceId), threadId: fragment.threadId, threadTitle: fragment.threadTitle ?? null, sender: fragment.sender,
  timestamp: fragment.timestamp, content: fragment.content, workspaceHint: fragment.workspaceHint ?? null, metadata: fragment.metadata ?? {},
}))
const pushesIn = (result: SensorPollResult) => (result.fragments ?? []).filter((fragment) => (fragment.metadata as { event?: unknown } | undefined)?.event === 'push')

test('review2 3: the GitHub connector reads remote branch heads with a read-only GraphQL query', async () => {
  const seen: string[][] = []
  const oid = 'c'.repeat(40)
  const plugin = createGithubBuiltinConnectorPlugin({
    runner: {
      run: (request) => {
        seen.push([request.command, ...request.args])
        return Effect.succeed({ stdout: JSON.stringify({ data: { repository: { refs: { nodes: [
          { name: 'main', target: { oid, committedDate: '2026-12-08T03:00:00Z' } }, { name: 'broken', target: {} },
        ] } } } }), stderr: '' })
      },
    },
  })
  assert.ok(plugin.readOnlyNativeMethods?.includes('listBranchHeads'))
  const client = plugin.createReadOnlyClient!({} as never) as unknown as GithubReadOnlyNativeClient
  assert.deepEqual(await client.listBranchHeads!('Org/App'), [{ ref: 'refs/heads/main', oid, committedAt: '2026-12-08T03:00:00Z' }])
  const [command, ...args] = seen[0]!
  assert.deepEqual([command, ...args.slice(0, 4)], ['gh', 'api', 'graphql', '--hostname', 'github.com'], 'the same host as the open-PR read')
  assert.doesNotThrow(() => validateReadOnlyGhArgs(command!, args), 'the query passes the read-only guard')
  assert.ok(args.includes('owner=org') && args.includes('name=app'))
})

test('review2 3: a remote push lands in ambient_fragments without a mechanical reminder', async (context) => {
  const repo = await gitRepo(context)
  await repo.git('remote', 'add', 'origin', 'git@github.com:Org/App.git')
  // An unmerged branch keeps the git_ref loop open, so the repository is watched (its local refs never move below).
  await repo.git('checkout', '-q', '-b', 'feat')
  await writeFile(join(repo.dir, 'b.txt'), 'two\n')
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', 'feat')
  await repo.git('checkout', '-q', 'main')
  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run: realGit } })
  await h.run(h.attention.tick(at(8, 9)))
  await h.run(h.attention.capture({ title: '收尾 feat', court: 'you', probe: { kind: 'git_ref', args: { repo: repo.dir, ref: 'feat', into: 'main' } } }, at(8, 9, 1)))
  await h.run(h.attention.capture({ title: '回复报价', court: 'you' }, at(8, 9, 2)))
  await h.run(h.attention.tick(at(8, 10)))
  const localRefs = await repo.git('for-each-ref')

  let heads: GithubBranchHead[] = [{ ref: 'refs/heads/main', oid: 'a'.repeat(40) }, { ref: 'refs/heads/feat', oid: 'b'.repeat(40) }]
  const poll = githubSensor({ listOpenPullRequests: async () => [], listBranchHeads: async () => heads })
  const baseline = await poll(at(8, 10, 30))
  assert.deepEqual(pushesIn(baseline), [], 'the first poll only records the heads')
  await h.ingest(persisted(baseline), at(8, 10, 30))
  assert.ok(!(await h.run(h.attention.tick(at(8, 11)))).moments.includes('shift'), 'nothing moved: no shift')

  // Someone pushes main from another machine: GitHub's head moves, the local clone does not.
  heads = [{ ref: 'refs/heads/main', oid: 'd'.repeat(40) }, { ref: 'refs/heads/feat', oid: 'b'.repeat(40) }]
  const pushed = await poll(at(8, 11, 30))
  assert.deepEqual(pushesIn(pushed).map(({ source, metadata }) => [source, metadata]),
    [['github', { event: 'push', repo: 'org/app', ref: 'refs/heads/main', headOid: 'd'.repeat(40) }]])
  await h.ingest(persisted(pushed), at(8, 11, 30))
  assert.equal((await h.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ambient_fragments WHERE json_extract(metadata_json, '$.event') = 'push'`))[0]!.n, 1)
  const shifted = await h.run(h.attention.tick(at(8, 12)))
  assert.deepEqual(shifted.moments, [])
  assert.equal(await repo.git('for-each-ref'), localRefs, 'no local ref moved')

  assert.deepEqual(pushesIn(await poll(at(8, 12, 30))), [], 'an unchanged head is not pushed again')
})

test('review2 4a: a reviewer-only PR change refreshes ambient_fragments and the Day-1 review cache without a change alert', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  const now = new Date()
  const pr = (reviewers: string[]): GithubPrSummaryItem => ({
    number: 7, title: '加登录', url: 'https://github.com/org/app/pull/7', updatedAt: new Date(now.getTime() - 3_600_000).toISOString(),
    isDraft: false, reviewDecision: 'REVIEW_REQUIRED', ci: 'passing', reviewers,
  })
  let current = pr(['someone'])
  const poll = githubSensor({ listOpenPullRequests: async () => [current] })
  await h.ingest(persisted(await poll(now)), now)
  current = pr(['someone', 'Casey'])
  const refreshed = await poll(now)
  assert.equal(refreshed.fragments?.length, 1, 'the reviewer-only change is a new fragment')
  assert.deepEqual(refreshed.events, [], 'and no proactive change alert')
  await h.ingest(persisted(refreshed), now)
  const latest = await h.sql<{ meta: string }>(`SELECT metadata_json AS meta FROM ambient_fragments WHERE thread_id = 'github:org/app#7' ORDER BY rowid DESC LIMIT 1`)
  assert.deepEqual((JSON.parse(latest[0]!.meta) as { reviewers: string[] }).reviewers, ['someone', 'Casey'])

  const scanned = await h.send<{ status: string; candidates: { title: string }[] }>('POST', '/attention/onboarding', { consent: true })
  assert.ok(scanned.candidates.some(({ title }) => title.includes('加登录')), 'Day-1 reads the refreshed reviewers')
  assert.equal((await poll(now)).fragments?.length, 0, 'unchanged: nothing new')
})

// --- 4c: a moved or cancelled meeting never ends at its old time and leaves the Day-1 scan ----------------------------

test('review2 4c: rescheduled and cancelled events get revisions; no false meeting-end shift; the Day-1 scan sees only live events', async (context) => {
  let items: Record<string, unknown>[] = []
  const connector: ConnectorReadOnlyClient = {
    connectorId: 'composio-cal-1' as SourceId, kind: 'mcp', readOnlyToolNames: [GOOGLECALENDAR_EVENTS_LIST],
    listTools: async () => [{ name: GOOGLECALENDAR_EVENTS_LIST, description: '', readOnly: true }] as never,
    callTool: async () => { throw new Error('writes are never used') },
    callReadOnly: async () => ({ structuredContent: { successful: true, data: { items } } }),
  }
  const plugin = createComposioCalendarSensorPlugin('calendar-1' as SourceId, 'composio-cal-1' as SourceId, 'work')
  let cursor: Record<string, unknown> = {}
  const poll = async (now: Date) => {
    const result = await plugin.poll!({
      sensorId: 'calendar-1' as SourceId, config: {}, cursor: cursor as never, baselineEstablished: true, connector, signal: new AbortController().signal, now,
    })
    cursor = result.nextCursor as Record<string, unknown>
    return (result.fragments ?? []).map((fragment) => ({ ...fragment, source: 'calendar' as SourceId, threadTitle: fragment.threadTitle ?? null,
      workspaceHint: null, metadata: fragment.metadata ?? {} }))
  }
  const event = (id: string, title: string, start: string, end: string, status?: string) =>
    ({ id, summary: title, start: { dateTime: start }, end: { dateTime: end }, ...(status ? { status } : {}) })
  const statusOf = (fragments: Awaited<ReturnType<typeof poll>>) =>
    fragments.map(({ metadata }) => [(metadata as { eventId: string }).eventId, (metadata as { status: string }).status, (metadata as { startsAt: string }).startsAt])

  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 9)))
  await h.run(h.attention.capture({ title: '回复报价', court: 'you' }, at(8, 9, 1)))
  items = [
    event('review', '需求评审', iso(8, 9, 30), iso(8, 10, 0)),
    event('sync', '周同步', iso(8, 9, 40), iso(8, 10, 5)),
    event('retro', '复盘', iso(8, 9, 45), iso(8, 10, 10)),
  ]
  const first = await poll(at(8, 9, 2))
  assert.equal(first.length, 3)
  await h.ingest(first, at(8, 9, 2))

  // The review moves to the afternoon, the sync is cancelled, the retro silently drops out of the listing.
  items = [event('review', '需求评审', iso(8, 15), iso(8, 16)), event('sync', '周同步', iso(8, 9, 40), iso(8, 10, 5), 'cancelled')]
  const revised = await poll(at(8, 9, 20))
  assert.deepEqual(statusOf(revised), [
    ['review', 'confirmed', iso(8, 15)], ['sync', 'cancelled', iso(8, 9, 40)], ['retro', 'cancelled', iso(8, 9, 45)],
  ], 'a move is a new revision; a cancellation and a disappearance are cancelled revisions')
  await h.ingest(revised, at(8, 9, 20))
  assert.deepEqual(await poll(at(8, 9, 25)), [], 'nothing changed: nothing new')

  await h.run(h.attention.capture({ title: '回复报价', court: 'you' }, at(8, 9, 25)))
  h.attention.bindBrain({ activeTurns: () => 0, patrol: async () => ({ text: 'null', tokens: 1 }) })
  await h.run(h.attention.tick(at(8, 9, 50)))
  const pastOldEnds = await h.run(h.attention.tick(at(8, 10, 15)))
  assert.ok(!pastOldEnds.moments.includes('shift'), 'no meeting ends at an old or cancelled time')
  assert.deepEqual(await h.sql("SELECT id FROM touches WHERE id LIKE 'patrol_fact_%'"), [])

  const scan = await h.run(h.attention.onboard(true, at(8, 10, 20)))
  assert.deepEqual(scan.candidates.map(({ title }) => title), ['准备「需求评审」'], 'only the live event, at its new time')

  await h.run(h.attention.tick(at(8, 15, 55)))
  await h.run(h.attention.tick(at(8, 16, 5)))
  assert.equal((await h.sql("SELECT id FROM touches WHERE id LIKE 'patrol_fact_%'")).length, 2)
})

// --- 5: the consent and the scan claim are on disk before the scan; an interrupted scan never asks or scans again -------

const onboardingFile = async (h: Harness) => JSON.parse(await readFile(join(h.stateDir, 'attention-onboarding.json'), 'utf8')) as {
  status: string; consentedAt: string | null; claimedAt: string | null; hint: string | null
}

test('review2 5: a restart with a scan claim on disk never re-prompts or re-scans; the claim settles to empty with a hint', async (context) => {
  const calls: string[] = []
  const run: ProbeCommand = async (command, args) => {
    calls.push([command, ...args].join(' '))
    return { stdout: '', exitCode: 1 }
  }
  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run } })
  await mkdir(join(h.home, 'code', 'app', '.git'), { recursive: true })
  // What the previous process left behind: consent given, the scan claimed, then the daemon went away.
  await writeFile(join(h.stateDir, 'attention-onboarding.json'), JSON.stringify({
    status: 'scanning', candidates: [], hint: null, repos: [], at: iso(8, 8, 59), consentedAt: iso(8, 8, 59), claimedAt: iso(8, 8, 59),
  }))
  const before = (await h.api<AttentionLedger>('/attention/ledger')).onboarding
  assert.equal(before.status, 'scanning', 'never back to pending: the invite does not return')

  await h.run(h.attention.tick(at(8, 9)))
  const settled = await onboardingFile(h)
  assert.deepEqual([settled.status, settled.hint, settled.consentedAt], ['empty', INTERRUPTED_HINT, iso(8, 8, 59)], 'settled, consent kept')
  assert.equal((await h.api<AttentionLedger>('/attention/ledger')).onboarding.status, 'empty')
  const again = await h.send<{ status: string }>('POST', '/attention/onboarding', { consent: true })
  assert.equal(again.status, 'empty', 'a later yes does not scan a second time')
  assert.equal(calls.filter((call) => call.startsWith('git')).length, 0, 'nothing was scanned after the restart')
})

test('review2 5: the claim is written before the scan; a second yes is refused; an engine switch mid-scan settles once on return, never re-scanning', async (context) => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  context.after(() => release?.())
  let scans = 0
  const run: ProbeCommand = async (command, args) => {
    if (command === 'git' && args.includes('config')) {
      scans++
      await gate
    }
    return { stdout: '', exitCode: 1 }
  }
  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run } })
  await mkdir(join(h.home, 'code', 'app', '.git'), { recursive: true })
  await h.run(h.attention.tick(at(8, 9)))
  const scanning = h.send('POST', '/attention/onboarding', { consent: true })
  for (let round = 0; round < 200 && scans === 0; round++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(scans, 1, 'the scan is running')
  const claim = await onboardingFile(h)
  assert.equal(claim.status, 'scanning')
  assert.ok(claim.consentedAt && claim.claimedAt, 'consent and claim are on disk while the scan runs')
  await h.send('POST', '/attention/onboarding', { consent: true }, 409)
  await h.run(h.attention.tick(at(8, 9, 1)))
  assert.equal((await onboardingFile(h)).status, 'scanning', 'a live scan is not settled from under it')

  await h.send('PUT', '/attention/config', { engine: 'legacy' }, 400)
  release!()
  const settled = await scanning as { status: string }
  assert.notEqual(settled.status, 'scanning')
  assert.equal((await h.send<{ status: string }>('POST', '/attention/onboarding', { consent: true })).status, settled.status)
  assert.equal(scans, 1, 'scanned exactly once')
})

test('review2 6: a hard deadline lands on the main timeline even when a sensor time edge is due', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 9)))
  const urgent = await h.run(h.attention.capture({ title: '提交合同盖章', court: 'you', irreversible: true, dueAt: iso(8, 17) }, at(8, 9, 1)))
  // An ordinary meeting ends on the same tick the deadline fires.
  await h.ingest([{
    source: 'calendar' as SourceId, threadId: 'calendar:c:standup', threadTitle: '站会', sender: 'Google Calendar', timestamp: iso(8, 9),
    content: '站会', metadata: { eventId: 'standup', title: '站会', startsAt: iso(8, 9, 30), endsAt: iso(8, 9, 50) },
  }], at(8, 9, 2))
  const result = await h.run(h.attention.tick(at(8, 10)))
  assert.equal(result.moments[0], 'fire', 'the fire is decided first')
  const [card] = await h.sql<{ moment: string; posture: string; meta: string }>(
    `SELECT moment, posture, meta_json AS meta FROM touches WHERE shadow = 0 AND loop_id = ? AND posture IN ('card', 'tray') ORDER BY at, rowid`, urgent.loop.id)
  assert.deepEqual([card!.moment, card!.posture], ['fire', 'card'], 'a main-timeline card, not a whisper')
  const [message] = await h.sql<{ refs: string }>(`SELECT refs_json AS refs FROM messages WHERE role = 'assistant' ORDER BY seq DESC LIMIT 1`)
  assert.ok((JSON.parse(message!.refs) as { kind: string; loopId?: string }[]).some((ref) => ref.kind === 'attention_card' && ref.loopId === urgent.loop.id),
    'the card is in the main conversation')
})

test('review2 7: a goodbye said 12.5 hours before a restart on the same logical day still keeps the wrap open and arrivals away', async (context) => {
  const h = await createAttentionHarness(context, '## \u5728\u8ddf\u7684\u4e8b\n')
  // Tuesday 05:00 (inside the 04:00 logical day): the user signs off. The daemon first runs at 17:30, 12.5 hours later,
  // before the wrap window opens, so only the goodbye can make the wrap active.
  await h.run(h.attention.capture({ title: '\u56de\u590d\u62a5\u4ef7', court: 'you' }, at(7, 9)))
  await h.exec((db) => insertUserMessage(db, '\u597d\uff0c\u4eca\u5929\u5148\u8fd9\u6837\uff0c\u4e0b\u73ed\u4e86', iso(8, 5)))
  await h.run(h.attention.tick(at(8, 17, 30)))
  assert.equal((await h.run(h.attention.ledger(at(8, 17, 31)))).wrap.active, true, 'the goodbye survives the restart')
  await h.exec((db) => insertUserMessage(db, '\u518d\u95ee\u4e00\u53e5', iso(8, 17, 40)))
  const next = await h.run(h.attention.tick(at(8, 17, 41)))
  assert.ok(!next.moments.includes('arrival'), 'coming back after the goodbye is not an arrival')

  // The next logical day starts clean.
  const h2 = await createAttentionHarness(context, '## \u5728\u8ddf\u7684\u4e8b\n')
  await h2.exec((db) => insertUserMessage(db, '\u597d\uff0c\u4eca\u5929\u5148\u8fd9\u6837\uff0c\u4e0b\u73ed\u4e86', iso(8, 3, 30)))
  await h2.run(h2.attention.tick(at(8, 17, 30)))
  assert.equal((await h2.run(h2.attention.ledger(at(8, 17, 31)))).wrap.active, false, 'a goodbye before 04:00 belongs to the day before')
})

// --- 8: bookkeeping lives in touches, never in the 20-row notebook ---------------------------------------------------------

const hiddenRows = (h: Harness) => h.sql<{ key: string }>(`SELECT key FROM habits WHERE key LIKE 'circuit:%' OR key LIKE '!_suppressed:%' ESCAPE '!'`)
const circuitOf = async (h: Harness, probe: string) => (await h.api<AttentionLedger>('/attention/ledger')).silentClose.find((row) => row.probe === probe)?.circuitOpen

test('review2 8: with twenty pinned rules a breaker trips, suppression holds and a lift clears it, all without one hidden habits row', async (context) => {
  let now = at(8, 9)
  const h = await createAttentionHarness(context, '## \u5728\u8ddf\u7684\u4e8b\n', { clock: () => now })
  await h.run(h.attention.tick(at(8, 9)))
  for (let index = 0; index < 19; index++) await h.send('POST', '/attention/rules', { sentence: `\u7b2c ${index} \u6761\u89c4\u77e9` })
  // A learned row takes the twentieth line; [\u4e0d\u5bf9] frees it, and its suppression is a touch, not a marker row.
  await h.exec((db) => db.prepare(`INSERT INTO habits (key, sentence, stats_json, pinned, updated_at) VALUES (?, ?, ?, 0, ?)`)
    .run('source:gh_pr', 'GitHub PR \u6765\u6e90\u5148\u4e0d\u63d0', JSON.stringify({ source: 'gh_pr', notice: true }), iso(8, 9)))
  await h.send<AttentionHabitsResult>('PATCH', '/attention/habits/source:gh_pr', { action: 'reject' })
  // With the line free, three dismissed PR cards would quiet the gh_pr source again; the suppression touch keeps the
  // learner off it.
  for (let index = 0; index < 3; index++) {
    const loop = await h.run(h.attention.capture({
      title: `\u8bc4\u5ba1 org/app#${60 + index}`, court: 'you', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 60 + index } },
    }, at(8, 9, 10 + index)))
    await h.exec((db) => db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, reason_codes_json, shadow, reaction)
      VALUES (?, ?, ?, 'shift', 'work', 'card', '[]', 0, 'dismiss')`).run(`touch_dismiss_${index}`, iso(8, 10, index), loop.loop.id))
  }
  await h.run(h.attention.tick(at(8, 11)))
  assert.ok(!(await h.api<AttentionLedger>('/attention/ledger')).habits.some(({ key }) => key === 'source:gh_pr'), 'a rejected row is never learned again')

  await h.send('POST', '/attention/rules', { sentence: '\u7b2c 19 \u6761\u89c4\u77e9' })
  const pinned = () => h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM habits WHERE pinned = 1').then((rows) => rows[0]!.n)
  assert.equal(await pinned(), 20, 'the freed line went to the user\'s twentieth rule')
  assert.deepEqual(await hiddenRows(h), [])

  // An undo trips the gh_pr breaker with the notebook full.
  h.github.prs.set('org/app#80', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  const closed = await h.run(h.attention.capture({ title: '\u7b49 org/app#80 \u5408\u5165', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 80 } } }, at(8, 11, 1)))
  assert.equal(closed.loop.state, 'soft_closed')
  now = at(8, 11, 1)
  await h.send('POST', `/attention/loops/${closed.loop.id}/undo-close`, undefined)
  assert.equal(await circuitOf(h, 'gh_pr'), true, 'the breaker is open')
  assert.deepEqual([await pinned(), await hiddenRows(h)], [20, []], 'it took no row and pushed out none')
  h.github.prs.set('org/app#81', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  const held = await h.run(h.attention.capture({ title: '\u7b49 org/app#81 \u5408\u5165', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 81 } } }, at(8, 11, 2)))
  assert.equal(held.loop.state, 'presumed_done', 'an open breaker holds a merge to presumed_done')

  // [\u4e0d\u5bf9] lifts it with no row to delete; [\u6539] is refused; a second lift finds nothing open.
  now = at(8, 11, 2)
  await h.send('PATCH', '/attention/habits/circuit:gh_pr', { action: 'edit', sentence: '\u6539\u4e00\u4e0b' }, 400)
  await h.send('PATCH', '/attention/habits/circuit:gh_pr', { action: 'reject' })
  assert.equal(await circuitOf(h, 'gh_pr'), false, 'the lift clears circuitOpen')
  await h.send('PATCH', '/attention/habits/circuit:gh_pr', { action: 'reject' }, 404)
  h.github.prs.set('org/app#82', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  const again = await h.run(h.attention.capture({ title: '\u7b49 org/app#82 \u5408\u5165', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 82 } } }, at(8, 11, 3)))
  assert.equal(again.loop.state, 'soft_closed', 'silent close works again')
  assert.deepEqual([await pinned(), await hiddenRows(h)], [20, []])
  const marks = await h.sql<{ meta: string }>(`SELECT meta_json AS meta FROM touches WHERE shadow = 0 AND posture = 'quiet' AND loop_id IS NOT ? AND (
    json_extract(meta_json, '$.circuit') IS NOT NULL OR json_extract(meta_json, '$.circuitLift') IS NOT NULL OR json_extract(meta_json, '$.suppressed') IS NOT NULL) ORDER BY at, rowid`, '')
  assert.deepEqual(marks.map(({ meta }) => Object.keys(JSON.parse(meta) as object)[0]), ['suppressed', 'circuit', 'circuitLift'])
})

test('review2 8: rows an older build spent on bookkeeping are still honoured, then moved into touches and their lines freed', async (context) => {
  const h = await createAttentionHarness(context, '## \u5728\u8ddf\u7684\u4e8b\n')
  await h.run(h.attention.tick(at(8, 9)))
  for (let index = 0; index < 18; index++) await h.send('POST', '/attention/rules', { sentence: `\u7b2c ${index} \u6761\u89c4\u77e9` })
  await h.exec((db) => {
    const put = db.prepare(`INSERT INTO habits (key, sentence, stats_json, pinned, updated_at) VALUES (?, ?, ?, 1, ?)`)
    put.run('circuit:jira', '\u5148\u4e0d\u81ea\u52a8\u5212\u6389 Jira', '{}', iso(8, 9, 1))
    put.run('_suppressed:source:jira', 'Jira \u6765\u6e90\u5148\u4e0d\u63d0', JSON.stringify({ rejected: 'source:jira' }), iso(8, 9, 2))
  })
  assert.equal(await circuitOf(h, 'jira'), true, 'a legacy breaker row still reads as open')
  // The table is full (18 rules and 2 legacy rows): the next rule takes a line a legacy row gives back.
  await h.send('POST', '/attention/rules', { sentence: '\u7b2c 18 \u6761\u89c4\u77e9' })
  assert.deepEqual(await hiddenRows(h), [], 'the legacy rows moved out')
  assert.equal(await circuitOf(h, 'jira'), true, 'and the breaker is still open')
  const [suppressed] = await h.sql<{ at: string }>(`SELECT at FROM touches WHERE json_extract(meta_json, '$.suppressed') = 'source:jira'`)
  assert.equal(suppressed?.at, iso(8, 9, 2), 'the suppression keeps its time')
  await h.send('POST', '/attention/rules', { sentence: '\u7b2c 19 \u6761\u89c4\u77e9' })
  assert.equal((await h.sql<{ n: number }>('SELECT COUNT(*) AS n FROM habits WHERE pinned = 1'))[0]!.n, 20)
  await h.send('PATCH', '/attention/habits/circuit:jira', { action: 'reject' })
  assert.equal(await circuitOf(h, 'jira'), false)
})
