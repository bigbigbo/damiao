import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { AttentionLedger, SensorPollResult, SourceId } from '@damiao/contracts'
import { runProbe, type ProbeDeps } from '../src/contexts/attention/probes/index.js'
import { emptyIdentity } from '../src/contexts/attention/probes/self-identity.js'
import { createGithubPrsSensorPlugin, type GithubBranchHead, type GithubReadOnlyNativeClient } from '../src/contexts/connectors/builtin/github.js'
import { createComposioCalendarSensorPlugin, GOOGLECALENDAR_EVENTS_LIST } from '../src/contexts/connectors/composio-calendar.js'
import type { NewAmbientFragmentInput } from '../src/contexts/connectors/domain.js'
import type { ConnectorReadOnlyClient } from '../src/contexts/connectors/registry.js'
import { at, createAttentionHarness, iso } from './fixtures/attention-harness.js'
import { gitRepo, realGit } from './fixtures/git-fixture.js'

// Regression tests for the third P3 review, one block per finding.

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const itemOf = async (h: Harness, id: string) => (await h.api<AttentionLedger>('/attention/ledger')).items.find((item) => item.id === id)!
const later = (base: Date, ms: number) => new Date(base.getTime() + ms)

// --- 1: the first integrated commit stays the identity; a later merge from the same branch never replaces it ---------

const gitDeps: ProbeDeps = {
  run: realGit, readFile: async () => '', fetchJson: async () => ({}), jira: null, slackReplies: async () => [],
  identity: emptyIdentity, now: () => new Date(),
}

async function commitOn(repo: Awaited<ReturnType<typeof gitRepo>>, branch: string, file: string, message: string) {
  await repo.git('checkout', '-q', branch)
  await writeFile(join(repo.dir, file), `${message}\n`)
  await repo.git('add', '.')
  await repo.git('commit', '-q', '-m', message)
  return repo.git('rev-parse', 'HEAD')
}

test('review3 1: A merges and closes the loop (pinned A); B from the same branch merges too; reverting A on main reopens it, still tracking A', async (context) => {
  const repo = await gitRepo(context)
  await repo.git('checkout', '-q', '-b', 'feat')
  const featA = await commitOn(repo, 'feat', 'a.txt', 'feature A')
  await repo.git('checkout', '-q', 'main')
  await repo.git('merge', '-q', '--no-ff', '-m', 'merge feat (A)', 'feat')

  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run: realGit } })
  await h.run(h.attention.tick(at(8, 9)))
  const loop = (await h.run(h.attention.capture({
    title: '等 feat 合入 main', court: 'them', probe: { kind: 'git_ref', args: { repo: repo.dir, ref: 'feat', into: 'main' } },
  }, at(8, 9, 1)))).loop
  assert.equal(loop.state, 'soft_closed')
  const pinned = async () => (JSON.parse((await h.sql<{ args: string }>('SELECT probe_args_json AS args FROM loops WHERE id = ?', loop.id))[0]!.args) as { pinned?: string }).pinned
  assert.equal(await pinned(), featA)
  const verify = async (when: Date) => {
    await h.exec((db) => db.prepare('UPDATE loops SET next_verify_at = ? WHERE id = ?').run(later(when, -60_000).toISOString(), loop.id))
    await h.run(h.attention.verifyDue(when))
  }

  // An unrelated follow-up on the same branch also merges: the loop stays closed, and its identity is still A.
  const featB = await commitOn(repo, 'feat', 'b.txt', 'feature B')
  await repo.git('checkout', '-q', 'main')
  await repo.git('merge', '-q', '--no-ff', '-m', 'merge feat (B)', 'feat')
  assert.equal(await repo.git('rev-parse', 'feat'), featB)
  await verify(at(8, 10))
  assert.equal((await itemOf(h, loop.id)).state, 'soft_closed')
  assert.equal(await pinned(), featA, 'a later merged tip never replaces the pin')

  // A (not B) is reverted on main: the loop reopens, because the probe still checks A.
  await repo.git('revert', '--no-edit', featA)
  const revertOid = await repo.git('rev-parse', 'HEAD')
  const reading = await runProbe({ kind: 'git_ref', repo: repo.dir, ref: 'feat', into: 'main', pinned: featA }, gitDeps)
  assert.deepEqual([reading.verdict, reading.pin], ['reopened', featA])
  assert.match(reading.summary, new RegExp(revertOid.slice(0, 7)))
  await verify(at(8, 11))
  assert.equal((await itemOf(h, loop.id)).state, 'open', 'the revert of the pinned commit reopens the loop')
  assert.equal(await pinned(), featA)
})

test('review3 1: a pinned commit that is no longer in the target reads open, never hopping to a merged tip; an unreadable pin is a failed read', async (context) => {
  const repo = await gitRepo(context)
  const base = await repo.git('rev-parse', 'main')
  await repo.git('checkout', '-q', '-b', 'feat')
  const featA = await commitOn(repo, 'feat', 'a.txt', 'feature A')
  await repo.git('checkout', '-q', 'main')
  await repo.git('merge', '-q', '--no-ff', '-m', 'merge feat', 'feat')
  const args = { kind: 'git_ref' as const, repo: repo.dir, ref: 'feat', into: 'main' }
  assert.equal((await runProbe({ ...args, pinned: featA }, gitDeps)).verdict, 'done')

  // History is rewritten: main and feat both restart from the base; feat's new tip C merges, A is gone from main.
  await repo.git('reset', '-q', '--hard', base)
  await repo.git('branch', '-q', '-f', 'feat', base)
  const featC = await commitOn(repo, 'feat', 'c.txt', 'feature C')
  await repo.git('checkout', '-q', 'main')
  await repo.git('merge', '-q', '--no-ff', '-m', 'merge feat (C)', 'feat')
  assert.equal((await runProbe(args, gitDeps)).pin, featC, 'unpinned, the merged tip is found')
  const stale = await runProbe({ ...args, pinned: featA }, gitDeps)
  assert.equal(stale.verdict, 'open', 'the pinned identity is no longer integrated')
  assert.equal(stale.pin, undefined, 'and it is not swapped for the merged tip')
  await assert.rejects(runProbe({ ...args, pinned: 'e'.repeat(40) }, gitDeps), /cat-file/, 'a pin git does not have is never guessed around')
})

// --- 3: a head that comes back is a new push, never a duplicate of its first sighting ----------------------------------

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
const persisted = (result: SensorPollResult): NewAmbientFragmentInput[] => (result.fragments ?? []).map((fragment) => ({
  source: fragment.source ?? ('github' as SourceId), threadId: fragment.threadId, threadTitle: fragment.threadTitle ?? null, sender: fragment.sender,
  timestamp: fragment.timestamp, content: fragment.content, workspaceHint: fragment.workspaceHint ?? null, metadata: fragment.metadata ?? {},
}))
const pushesIn = (result: SensorPollResult) => (result.fragments ?? []).filter((fragment) => (fragment.metadata as { event?: unknown } | undefined)?.event === 'push')

test('review3 3: a force-push back to A (same oid and commit date) is a third push in the cold index', async (context) => {
  const repo = await gitRepo(context)
  await repo.git('remote', 'add', 'origin', 'git@github.com:Org/App.git')
  // An unmerged branch keeps the git_ref loop open, so the repository is watched.
  await repo.git('checkout', '-q', '-b', 'feat')
  await commitOn(repo, 'feat', 'b.txt', 'feat')
  await repo.git('checkout', '-q', 'main')
  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run: realGit } })
  await h.run(h.attention.tick(at(8, 9)))
  await h.run(h.attention.capture({ title: '收尾 feat', court: 'you', probe: { kind: 'git_ref', args: { repo: repo.dir, ref: 'feat', into: 'main' } } }, at(8, 9, 1)))
  await h.run(h.attention.capture({ title: '回复报价', court: 'you' }, at(8, 9, 2)))
  await h.run(h.attention.tick(at(8, 9, 3)))

  const head = (oid: string, committedAt: string): GithubBranchHead => ({ ref: 'refs/heads/main', oid, committedAt })
  const A = head('a'.repeat(40), '2026-12-08T00:30:00.000Z')
  const B = head('b'.repeat(40), '2026-12-08T00:45:00.000Z')
  let heads: GithubBranchHead[] = [head('0'.repeat(40), '2026-12-08T00:00:00.000Z')]
  const poll = githubSensor({ listOpenPullRequests: async () => [], listBranchHeads: async () => heads })
  const pushCount = async () => (await h.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ambient_fragments WHERE json_extract(metadata_json, '$.event') = 'push'`))[0]!.n
  const step = async (hour: number, next: GithubBranchHead[]) => {
    heads = next
    const result = await poll(at(8, hour, 30))
    await h.ingest(persisted(result), at(8, hour, 30))
    const tick = await h.run(h.attention.tick(at(8, hour + 1)))
    return { pushes: pushesIn(result), shifted: tick.moments.includes('shift') }
  }

  assert.deepEqual((await step(9, heads)).pushes, [], 'the first look only records the heads')
  const first = await step(10, [A])
  assert.equal(first.pushes.length, 1)
  assert.equal(first.pushes[0]!.timestamp, at(8, 10, 30).toISOString(), 'stamped when the poll saw the move')
  assert.equal((first.pushes[0]!.metadata as { committedAt?: string }).committedAt, A.committedAt, 'the commit date is kept as metadata')
  assert.equal(first.shifted, false)
  assert.equal((await step(11, [B])).pushes.length, 1)
  const back = await step(12, [A])
  assert.equal(back.pushes.length, 1, 'the force-push back to A is a transition')
  assert.equal(await pushCount(), 3, 'and the cold index keeps it, not a duplicate of the first sighting of A')
  assert.equal(back.shifted, false)
})

// --- 4: a full page of events proves nothing about the ones it did not return -------------------------------------------

test('review3 4: an event that falls off a full page stays tracked, uncancelled; its later bare cancellation is retracted; expired ones are let go', async () => {
  let items: Record<string, unknown>[] = []
  const connector: ConnectorReadOnlyClient = {
    connectorId: 'composio-cal-1' as SourceId, kind: 'mcp', readOnlyToolNames: [GOOGLECALENDAR_EVENTS_LIST],
    listTools: async () => [{ name: GOOGLECALENDAR_EVENTS_LIST, description: '', readOnly: true }] as never,
    callTool: async () => { throw new Error('writes are never used') },
    callReadOnly: async () => ({ structuredContent: { successful: true, data: { items } } }),
  }
  const plugin = createComposioCalendarSensorPlugin('calendar-1' as SourceId, 'composio-cal-1' as SourceId, 'work')
  let cursor: Record<string, unknown> = {}
  const poll = async (now: Date, maxResults: number) => {
    const result = await plugin.poll!({
      sensorId: 'calendar-1' as SourceId, config: { maxResults }, cursor: cursor as never, baselineEstablished: true, connector,
      signal: new AbortController().signal, now,
    })
    cursor = result.nextCursor as Record<string, unknown>
    return (result.fragments ?? []).map(({ metadata }) => [(metadata as { eventId: string }).eventId, (metadata as { status: string }).status])
  }
  const tracked = () => cursor.events as Record<string, { status: string; startsAt: string }>
  const event = (id: string, title: string, start: string, end: string) => ({ id, summary: title, start: { dateTime: start }, end: { dateTime: end } })

  items = [event('E1', '需求评审', iso(8, 14), iso(8, 15)), event('E2', '周同步', iso(8, 16), iso(8, 17))]
  assert.deepEqual(await poll(at(8, 9), 50), [['E1', 'confirmed'], ['E2', 'confirmed']])

  // A full page (limit 1) has only E1: E2 is not cancelled, and stays in the cursor as it was.
  items = [event('E1', '需求评审', iso(8, 14), iso(8, 15))]
  assert.deepEqual(await poll(at(8, 9, 10), 1), [], 'nothing is inferred from a full page')
  assert.deepEqual(Object.keys(tracked()).sort(), ['E1', 'E2'])
  assert.deepEqual([tracked().E2!.status, tracked().E2!.startsAt], ['confirmed', iso(8, 16)])

  // E2 is cancelled later and comes back bare: it is retracted from what the cursor carried.
  items = [{ id: 'E2', status: 'cancelled' }]
  assert.deepEqual(await poll(at(8, 9, 20), 1), [['E2', 'cancelled']], 'the bare cancellation is not skipped')
  assert.equal(tracked().E2!.status, 'cancelled')
  assert.equal(tracked().E1!.status, 'confirmed', 'E1, off this page, is carried, not cancelled')

  // Once E1 has ended before the window, a full page lets it go instead of carrying it forever.
  items = [event('E3', '复盘', iso(8, 18), iso(8, 19))]
  assert.deepEqual(await poll(at(8, 16, 30), 1), [['E3', 'confirmed']])
  assert.deepEqual(Object.keys(tracked()).sort(), ['E2', 'E3'], 'E1 ended before the window; E2 still ends inside it')
})

test('review4 1: a short page with a continuation token (camelCase, snake_case, or nested event_data) preserves unseen events until a tokenless short page arrives', async () => {
  let data: Record<string, unknown> = { items: [] }
  const connector: ConnectorReadOnlyClient = {
    connectorId: 'composio-cal-2' as SourceId, kind: 'mcp', readOnlyToolNames: [GOOGLECALENDAR_EVENTS_LIST],
    listTools: async () => [{ name: GOOGLECALENDAR_EVENTS_LIST, description: '', readOnly: true }] as never,
    callTool: async () => { throw new Error('writes are never used') },
    callReadOnly: async () => ({ structuredContent: { successful: true, data } }),
  }
  const plugin = createComposioCalendarSensorPlugin('calendar-2' as SourceId, 'composio-cal-2' as SourceId, 'work')
  let cursor: Record<string, unknown> = {}
  const poll = async (now: Date, nextData: Record<string, unknown>) => {
    data = nextData
    const result = await plugin.poll!({
      sensorId: 'calendar-2' as SourceId, config: { maxResults: 50 }, cursor: cursor as never, baselineEstablished: true, connector,
      signal: new AbortController().signal, now,
    })
    cursor = result.nextCursor as Record<string, unknown>
    return (result.fragments ?? []).map(({ metadata }) => [(metadata as { eventId: string }).eventId, (metadata as { status: string }).status])
  }
  const tracked = () => cursor.events as Record<string, { status: string; startsAt: string }>
  const event = (id: string, title: string, start: string, end: string) => ({ id, summary: title, start: { dateTime: start }, end: { dateTime: end } })
  const e1 = event('E1', '需求评审', iso(8, 14), iso(8, 15))
  const e2 = event('E2', '周同步', iso(8, 16), iso(8, 17))

  assert.deepEqual(await poll(at(8, 9), { items: [e1, e2] }), [['E1', 'confirmed'], ['E2', 'confirmed']])

  // Short page (1 < 50) with camelCase nextPageToken: E2 is not cancelled.
  assert.deepEqual(await poll(at(8, 9, 10), { items: [e1], nextPageToken: 'page-2' }), [])
  assert.equal(tracked().E2!.status, 'confirmed')

  // Short empty page (0 < 50) with snake_case next_page_token: neither E1 nor E2 is cancelled.
  assert.deepEqual(await poll(at(8, 9, 20), { items: [], next_page_token: 'page-3' }), [])
  assert.deepEqual([tracked().E1!.status, tracked().E2!.status], ['confirmed', 'confirmed'])

  // Nested Composio event_data wrapper with snake_case and camelCase continuation tokens: E2 stays confirmed.
  assert.deepEqual(await poll(at(8, 9, 30), { event_data: { event_data: [e1], next_page_token: 'page-4' } }), [])
  assert.equal(tracked().E2!.status, 'confirmed')
  assert.deepEqual(await poll(at(8, 9, 40), { event_data: { event_data: [e1], nextPageToken: 'page-5' } }), [])
  assert.equal(tracked().E2!.status, 'confirmed')

  // Subsequent short page without a non-empty continuation token cancels the truly missing E2.
  assert.deepEqual(await poll(at(8, 9, 50), { items: [e1], nextPageToken: '   ' }), [['E2', 'cancelled']])
  assert.deepEqual([tracked().E1!.status, tracked().E2!.status], ['confirmed', 'cancelled'])
})
