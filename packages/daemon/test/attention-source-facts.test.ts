import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultConnectorsConfig, HttpUrl, type SensorFact } from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import { safeHttpUrl } from '../src/contexts/attention/domain.js'
import { fragmentSignals } from '../src/contexts/attention/infra.js'
import { applyJudgeBatch, freezeJudgeBatch } from '../src/contexts/attention/judge.js'
import { inferProbeFromObjectKeys, runProbe, type ProbeDeps } from '../src/contexts/attention/probes/index.js'
import { emptyIdentity, resolveSelfIdentity } from '../src/contexts/attention/probes/self-identity.js'
import { createGithubPrsSensorPlugin, validateReadOnlyGhArgs, type GithubPrSummaryItem } from '../src/contexts/connectors/builtin/github.js'
import { createJiraAssignedSensorPlugin, createJiraBuiltinConnectorPlugin } from '../src/contexts/connectors/builtin/jira.js'
import { sensorProtocol, type StoredSensorFragment } from '../src/contexts/connectors/fragment-facts.js'
import type { SensorPollCtx } from '../src/contexts/connectors/sensor-runtime.js'
import { readGithubPullRequests } from '../src/contexts/mini-app/github-plugin.js'
import { createAttentionHarness, githubPullRequestFixture, at } from './fixtures/attention-harness.js'

const now = at(9, 11)
const iso = now.toISOString()
const later = (minutes: number) => new Date(+now + minutes * 60_000)
const signal = new AbortController().signal
const prUrl = 'https://github.com/org/app/pull/42'
const issueUrl = 'https://jira.example.test/browse/DEMO-42'
const prProbe = { kind: 'gh_pr', args: { repo: 'org/app', number: 42 } } as const
async function courtSync(h: Awaited<ReturnType<typeof createAttentionHarness>>, loopId: string) {
  for (let i = 0; i < 250; i++) {
    const [row] = await h.sql<{ content: string }>(`SELECT content FROM touches
      JOIN messages ON messages.id = json_extract(meta_json, '$.messageId')
      WHERE loop_id = ? AND json_extract(meta_json, '$.courtSync') = 1`, loopId)
    if (row) return row.content
    await delay(10)
  }
  return assert.fail(`等待球权同步超时：${loopId}`)
}
const probeDefaults = { identity: emptyIdentity, now: () => now, jira: null, readFile: async () => '', slackReplies: async () => [],
  run: async () => { throw new Error('unexpected command') }, fetchJson: async () => { throw new Error('unexpected network') } } satisfies ProbeDeps
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const pollContext = (config: SensorPollCtx['config'], native: object, cursor: SensorPollCtx['cursor'] = {}, baselineEstablished = false): SensorPollCtx => ({
  config, connector: { native } as SensorPollCtx['connector'], cursor, baselineEstablished, signal, now, sensorId: 'fixture' as SensorPollCtx['sensorId'],
})
const fragment = (metadata: unknown): StoredSensorFragment => ({
  id: 'f', source: 'arbitrary-plugin', thread_id: 'any:thread', sender: 'Source', timestamp: iso, content: 'Review rollout',
  metadata_json: JSON.stringify(metadata),
})

test('shared URLs and old metadata are safe and channel-independent', () => {
  const isHttpUrl = Schema.is(HttpUrl)
  for (const value of ['javascript:alert(1)', 'https://', 'https://[a]', 'https://a/b(c)', 'https://a/b\\c', 'https://a/b\u0000',
    'https://a/b\u0085', 'https://a/b\n', `https://a/${'x'.repeat(2048)}`]) {
    assert.equal(isHttpUrl(value), false, JSON.stringify(value))
    assert.equal(safeHttpUrl(value), null)
  }
  assert.equal(safeHttpUrl('https://bad:port/'), null)
  assert.equal(safeHttpUrl('HTTP://source.test/path?q=a%28b%29'), 'HTTP://source.test/path?q=a%28b%29')
  const [fact] = sensorProtocol(fragment({
    object: 'gh:pr:org/app#42', firsthand: true, url: prUrl, probe: prProbe, actorRole: 'author', courtHint: 'them',
    changeSummary: ' Waiting for review ',
  })).facts
  assert.deepEqual(fact, { object: 'gh:pr:org/app#42', firsthand: true, state: 'open', summary: 'Review rollout',
    url: prUrl, probe: prProbe, actorRole: 'author', courtHint: 'them', changeSummary: 'Waiting for review' })
  const [sanitized] = sensorProtocol(fragment({ facts: [{ ...fact, url: 'javascript:bad', probe: { kind: 'unknown', args: {} } }] })).facts
  assert.equal(sanitized?.summary, 'Review rollout')
  assert.equal(sanitized?.url, undefined)
  assert.equal(sanitized?.probe, undefined)
})

test('GitHub poll distinguishes owner and reviewer; only a confirmed disappeared PR closes', async () => {
  const sensor = createGithubPrsSensorPlugin()
  const own: GithubPrSummaryItem = { number: 42, title: 'Rollout', url: prUrl, updatedAt: iso, author: 'CASEY', viewerLogin: 'casey',
    isDraft: false, ci: 'passing', reviewers: ['alice'], reviewDecision: 'REVIEW_REQUIRED' }
  let open = [own, { ...own, number: 43, author: 'alice', reviewers: ['CASEY'] }, { ...own, number: 44, reviewDecision: 'CHANGES_REQUESTED' }]
  const checked: number[] = []
  const native = {
    listOpenPullRequests: async () => open,
    readPullRequestState: async (_repo: string, number: number) => {
      checked.push(number)
      if (number === 43) throw new Error('unavailable')
      return { title: 'Rollout', url: prUrl, state: 'CLOSED', updatedAt: later(1).toISOString() }
    },
  }
  const config = { repositories: ['org/app'] }
  const first = await sensor.poll!(pollContext(config, native))
  const primary = first.fragments!.map((entry) => entry.facts![0]!)
  assert.deepEqual(primary.map((fact) => [fact.actorRole, fact.courtHint, fact.request?.toSelf ?? false]), [
    ['author', 'them', false], ['reviewer', 'you', true], ['author', 'you', false],
  ])
  assert.equal(primary[0]!.url, prUrl)
  assert.deepEqual(primary[0]!.probe, prProbe)
  assert.match(first.fragments![0]!.content, /Author: CASEY/)
  const reply = { id: 'r1', author: 'alice', kind: 'comment', createdAt: later(1).toISOString(), isFromViewer: false }
  open = [{ ...own, latestReply: reply }, open[1]!, open[2]!]
  const withComment = await sensor.poll!(pollContext(config, native, first.nextCursor, true))
  assert.equal(withComment.fragments?.[0]?.facts?.[0]?.courtHint, 'you')
  assert.match(withComment.fragments?.[0]?.facts?.[0]?.changeSummary ?? '', /alice.*评论/)
  open = [open[2]!]
  const closed = await sensor.poll!(pollContext(config, native, withComment.nextCursor, true))
  assert.deepEqual(checked.sort(), [42, 43])
  assert.deepEqual(closed.fragments?.map((item) => item.facts?.[0]?.state), ['done'])
  assert.match(closed.fragments?.[0]?.facts?.[0]?.changeSummary ?? '', /关闭（未合并）/)
  assert.equal(Object.hasOwn(closed.nextCursor.pullRequests as object, 'org/app#42'), false)
  assert.equal(Object.hasOwn(closed.nextCursor.pullRequests as object, 'org/app#43'), true)
})

test('Jira batches disappearances only from a complete poll and reports actual reassignment or status', async () => {
  const sensor = createJiraAssignedSensorPlugin()
  const calls: string[] = []
  const issue = (key: string, name: string | null, done = false) => ({ key, fields: {
    summary: 'Rollout', status: { name: done ? 'Resolved' : 'In Progress', statusCategory: { key: done ? 'done' : 'indeterminate' } },
    assignee: name ? { displayName: name, accountId: name.toLowerCase() } : null,
    updated: (name === 'Casey' ? now : later(1)).toISOString(),
  } })
  let listed: unknown[] = [issue('DEMO-42', 'Casey'), issue('DEMO-43', 'Casey'), issue('DEMO-44', 'Casey')]
  let complete = true
  const native = { searchIssues: async (jql: string) => {
    calls.push(jql)
    return { baseUrl: 'https://jira.example.test', complete,
      issues: jql.startsWith('key in') ? [issue('DEMO-42', 'Alice'), issue('DEMO-43', null, true)] : listed }
  } }
  const config = { jql: 'assignee = currentUser()', selfName: 'Casey' }
  const baseline = await sensor.poll!(pollContext(config, native))
  assert.equal(baseline.fragments?.[0]?.facts?.[0]?.courtHint, 'you')
  listed = []
  complete = false
  const partial = await sensor.poll!(pollContext(config, native, baseline.nextCursor, true))
  assert.equal(partial.fragments?.length, 0)
  assert.equal(calls.length, 2)
  complete = true
  const { fragments, nextCursor } = await sensor.poll!(pollContext(config, native, partial.nextCursor, true))
  assert.deepEqual(calls.slice(2), [config.jql, 'key in (DEMO-42, DEMO-43, DEMO-44)'])
  const facts = Object.fromEntries(fragments!.map((entry) => [entry.threadId, entry.facts![0]!]))
  assert.deepEqual([facts['jira:DEMO-42']?.state, facts['jira:DEMO-42']?.courtHint, facts['jira:DEMO-42']?.actorRole,
    facts['jira:DEMO-42']?.url, facts['jira:DEMO-42']?.probe], ['progressed', 'them', 'observer', issueUrl, { kind: 'jira', args: { key: 'DEMO-42' } }])
  assert.match(facts['jira:DEMO-42']!.changeSummary!, /Casey.*Alice/)
  assert.equal(facts['jira:DEMO-43']?.state, 'done')
  assert.match(facts['jira:DEMO-43']!.changeSummary!, /Resolved/)
  assert.equal(facts['jira:DEMO-44']?.state, 'done')
  assert.match(facts['jira:DEMO-44']!.changeSummary!, /不可访问/)
  assert.deepEqual(Object.keys(nextCursor.issues as object), ['DEMO-43'])
})

test('Jira currentUser results establish court even when assignee privacy hides the configured selfName', async () => {
  const native = { searchIssues: async (jql: string) => {
    assert.equal(jql, defaultConnectorsConfig.jira.jql)
    return { baseUrl: 'https://jira.example.test', complete: true, issues: [{
      key: 'DEMO-42', fields: { summary: 'Rollout', status: { name: 'In Progress' }, updated: iso,
        assignee: { accountId: 'private-id', displayName: 'Casey D.' } },
    }] }
  } }
  const result = await createJiraAssignedSensorPlugin().poll!(pollContext({ selfName: 'casey@corp.example' }, native))
  const fact = result.fragments?.[0]?.facts?.[0]
  assert.deepEqual([fact?.courtHint, fact?.firsthand, fact?.state], ['you', true, 'open'])
})

test('Jira isolates a poisonous JQL key, preserves transient failures, and drops JQL-only exits', async () => {
  const config = { jql: 'assignee = currentUser() AND priority = High', selfName: 'Casey' }
  const issue = (key: string, assignee = 'Casey', status = 'Open') => ({ key, fields: {
    summary: key, assignee: { displayName: assignee }, status: { name: status }, updated: iso,
  } })
  const keys = ['DEMO-42', 'DEMO-43', 'DEMO-45', 'DEMO-44', 'DEMO-46']
  let baseline = true
  let transient = true
  const lookups: string[] = []
  const plugin = createJiraBuiltinConnectorPlugin({ fetchImpl: async (url) => {
    const jql = new URL(String(url)).searchParams.get('jql')!
    if (jql === config.jql) return Response.json({ isLast: true, issues: baseline ? keys.map((key) => issue(key)) : [] })
    lookups.push(jql)
    if (jql.includes('DEMO-44')) return new Response(null, { status: 400 })
    if (jql.includes('DEMO-45') && transient) return new Response(null, { status: 429 })
    return Response.json({ isLast: true, issues: [
      issue('DEMO-42', 'Alice'), issue('DEMO-43', 'Casey', 'Resolved'), issue('DEMO-45', 'Alice'), issue('DEMO-46'),
    ].filter(({ key }) => jql.includes(key)) })
  } })
  const native = plugin.createReadOnlyClient!({ config: { baseUrl: 'https://jira.example.test' }, signal } as never)
  const sensor = createJiraAssignedSensorPlugin()
  const first = await sensor.poll!(pollContext(config, native))
  baseline = false
  const second = await sensor.poll!(pollContext(config, native, first.nextCursor, true))
  const facts = Object.fromEntries(second.fragments!.map(({ threadId, facts }) => [threadId, facts![0]!]))
  assert.equal(lookups[0], 'key in (DEMO-42, DEMO-43, DEMO-45, DEMO-44, DEMO-46)')
  assert.ok(lookups.includes('key in (DEMO-44)'))
  assert.equal(facts['jira:DEMO-42']?.courtHint, 'them')
  assert.equal(facts['jira:DEMO-43']?.state, 'done')
  assert.match(facts['jira:DEMO-44']!.changeSummary!, /不可访问/)
  assert.equal(facts['jira:DEMO-45'], undefined)
  assert.equal(facts['jira:DEMO-46'], undefined)
  assert.deepEqual(Object.keys(second.nextCursor.issues as object), ['DEMO-43', 'DEMO-45'])
  transient = false
  lookups.length = 0
  const third = await sensor.poll!(pollContext(config, native, second.nextCursor, true))
  assert.deepEqual(lookups, ['key in (DEMO-45)'])
  assert.equal(third.fragments?.[0]?.facts?.[0]?.courtHint, 'them')
})

test('legacy Jira probe heals without an email: Bearer, v2 fallback and cached /myself identify the new assignee', async (t) => {
  const paths: string[] = []
  let assignee = { accountId: 'self-id', displayName: 'Casey' }
  const h = await createAttentionHarness(t, '', { probes: { fetchJson: async (url, headers) => {
    const { pathname, searchParams } = new URL(url)
    paths.push(pathname)
    assert.equal(headers.Authorization, 'Bearer fixture-token')
    if (pathname.startsWith('/rest/api/3')) throw Object.assign(new Error('gone'), { status: 410 })
    if (pathname.endsWith('/myself')) return { accountId: 'self-id', displayName: 'Casey' }
    assert.equal(searchParams.get('fields'), 'status,assignee,updated,summary')
    return { fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, assignee, updated: iso } }
  } } })
  await h.send('PATCH', '/v2/connectors/jira', { enabled: true, config: { baseUrl: 'https://jira.example.test', apiToken: 'fixture-token' } })
  await h.exec((db) => {
    db.prepare(`INSERT INTO loops (id, title, court, close_by, trust, lane, created_at, updated_at)
      VALUES ('legacy', 'Rollout', 'you', 'you', 'explicit', 'any', ?, ?)`).run(iso, iso)
    db.exec("INSERT INTO loop_objects VALUES ('legacy', 'jira:demo-42')")
  })
  await h.run(h.attention.verifyDue(now))
  let ledger = await h.run(h.attention.ledger(now))
  assert.deepEqual(ledger.items.filter(({ id }) => id === 'legacy').map((loop) =>
    [loop.probeKind, loop.probeStatus, loop.closeBy, loop.court, loop.sourceUrl]), [['jira', 'ok', 'evidence', 'you', issueUrl]])
  assignee = { accountId: 'other-id', displayName: 'Alice' }
  const result = await h.run(h.attention.verifyDue(later(20)))
  ledger = await h.run(h.attention.ledger(later(20)))
  assert.equal(ledger.items.find(({ id }) => id === 'legacy')?.court, 'them')
  assert.equal(result[0]?.reason, 'jit_court_moved')
  assert.deepEqual(paths, ['/rest/api/3/issue/DEMO-42', '/rest/api/2/issue/DEMO-42', '/rest/api/2/myself',
    '/rest/api/3/issue/DEMO-42', '/rest/api/2/issue/DEMO-42'])
  const evidence = await h.sql<{ summary: string }>("SELECT summary FROM evidence WHERE loop_id = 'legacy' ORDER BY rowid DESC")
  assert.match(evidence[0]!.summary, /Alice/)
  assert.match(await courtSync(h, 'legacy'), /Alice.*不用你接手.*jira\.example\.test\/browse\/DEMO-42/u)
})

test('Jira cannot infer reassignment from hidden identity fields; closed status names still work', async () => {
  const target = { kind: 'jira', key: 'DEMO-42' } as const
  let status = 'In Progress'
  let assignee: { accountId: string; displayName: string; emailAddress?: string } | null = { accountId: 'private', displayName: 'Hidden name' }
  const deps = { ...probeDefaults, jira: { baseUrl: 'https://jira.example.test', email: 'casey@example.test', apiToken: 'test-token' },
    fetchJson: async (url: string) => {
      if (url.endsWith('myself')) throw Object.assign(new Error('timeout'), { status: 503 })
      return { fields: { status: { name: status }, assignee } }
    } }
  const result = await runProbe(target, deps)
  assert.deepEqual([result.court, result.verdict], [undefined, 'open'])
  assignee = { ...assignee, emailAddress: 'other@example.test' }
  assert.equal((await runProbe(target, deps)).court, 'them')
  assignee.emailAddress = 'CASEY@example.test'
  assert.equal((await runProbe(target, deps)).court, 'you')
  assignee = null
  assert.equal((await runProbe(target, deps)).court, 'them')
  status = 'Resolved'
  assert.equal((await runProbe(target, deps)).verdict, 'done')
})

test('Jira PAT probes preserve court when /myself fails and only cross-tool identities differ', async (t) => {
  const target = { kind: 'jira', key: 'DEMO-42' } as const
  for (const { platform, version, assignee, alias } of [
    { platform: 'Server/DC', version: 2, assignee: { name: 'cdemo', key: 'JIRAUSER00001', emailAddress: 'casey@corp.example' },
      alias: { logins: ['CDEMO'] } },
    { platform: 'Cloud', version: 3, assignee: { accountId: 'private-id', emailAddress: 'casey@corp.example' },
      alias: { emails: ['CASEY@corp.example'] } },
  ]) await t.test(platform, async () => {
    const identity = { emails: ['personal@example.test'], logins: ['github-login'], names: ['Local display name'] }
    const deps = { ...probeDefaults, identity, jira: { baseUrl: 'https://jira.example.test', email: null, apiToken: 'test-token' },
      fetchJson: async (url: string, headers: Record<string, string>) => {
        assert.equal(headers.Authorization, 'Bearer test-token')
        if (!new URL(url).pathname.startsWith(`/rest/api/${version}/`)) throw Object.assign(new Error('not found'), { status: 404 })
        if (url.endsWith('myself')) throw Object.assign(new Error('unavailable'), { status: 503 })
        return { fields: { status: { name: 'Open' }, assignee: { ...assignee, displayName: 'Casey D.' } } }
      } }
    const reading = await runProbe(target, deps)
    assert.deepEqual([reading.court, reading.verdict], [undefined, 'open'])
    assert.equal((await runProbe(target, { ...deps, identity: { ...identity, ...alias } })).court, 'you')
  })
})

test('Jira reassignment requires same-field proof and authoritative IDs outrank local aliases', async () => {
  const target = { kind: 'jira', key: 'DEMO-42' } as const
  for (const { assignee, self, court } of [
    { assignee: { key: 'JIRAUSER00001' }, self: { name: 'cdemo' }, court: undefined },
    { assignee: { name: 'cdemo' }, self: { key: 'cdemo' }, court: undefined },
    { assignee: { key: 'JIRAUSER00001' }, self: { key: 'JIRAUSER00001' }, court: 'you' },
    { assignee: { key: 'JIRAUSER00001' }, self: { key: 'JIRAUSER10200' }, court: 'them' },
    { assignee: { name: 'cdemo' }, self: { name: 'alice' }, court: 'them' },
    { assignee: { emailAddress: 'casey@corp.example' }, self: { emailAddress: 'alice@corp.example' }, court: 'them' },
    { assignee: { accountId: 'one', emailAddress: 'casey@corp.example' },
      self: { accountId: 'two', emailAddress: 'casey@corp.example' }, court: 'them' },
  ]) {
    const deps = { ...probeDefaults, jira: { baseUrl: 'https://jira.example.test', email: null, apiToken: 'test-token' },
      identity: { ...emptyIdentity, names: ['Casey D.'] },
      fetchJson: async (url: string) => url.endsWith('myself') ? self : { fields: { status: { name: 'Open' }, assignee: {
        ...assignee, ...(court === 'them' ? { displayName: 'Casey D.' } : {}),
      } } } }
    assert.equal((await runProbe(target, deps)).court, court, JSON.stringify({ assignee, self }))
  }
})

test('Jira identity lookup is shared but one cancelled probe cannot cancel another', async () => {
  const target = { kind: 'jira', key: 'DEMO-42' } as const
  const a = new AbortController()
  const b = new AbortController()
  const myselfStarted = deferred<void>()
  const secondIssueRead = deferred<void>()
  const myself = deferred<{ accountId: string }>()
  let lookups = 0
  const deps = { ...probeDefaults, jira: { baseUrl: 'https://jira.example.test', email: null, apiToken: 'test-token' },
    fetchJson: async (url: string, _headers: Record<string, string>, signal?: AbortSignal) => {
      if (!url.endsWith('myself')) {
        if (signal === b.signal) secondIssueRead.resolve()
        return { fields: { status: { name: 'Open' }, assignee: { accountId: 'self-id' } } }
      }
      lookups++
      myselfStarted.resolve()
      assert.notEqual(signal, a.signal)
      assert.notEqual(signal, b.signal)
      signal?.addEventListener('abort', () => myself.reject(signal.reason), { once: true })
      return myself.promise
    } }
  const aResult = assert.rejects(runProbe(target, { ...deps, signal: a.signal }), { name: 'AbortError' })
  await myselfStarted.promise
  const bResult = runProbe(target, { ...deps, signal: b.signal })
  await secondIssueRead.promise
  a.abort()
  await aResult
  myself.resolve({ accountId: 'self-id' })
  assert.equal((await bResult).court, 'you')
  assert.equal(lookups, 1)
})

test('GitHub probe reads court and closed status, and legacy keys resolve only an unambiguous target', async () => {
  const inferred = inferProbeFromObjectKeys(['sensor:custom', 'gh:org/app#42', 'gh:pr:org/app#42'])
  assert.deepEqual(inferred, { kind: 'gh_pr', repo: 'org/app', number: 42 })
  assert.equal(inferProbeFromObjectKeys(['gh:org/app#42', 'jira:DEMO-1']), null)
  assert.equal(inferProbeFromObjectKeys(['gh:./app#0']), null)
  let pr = githubPullRequestFixture(42, prUrl, { author: { login: 'Casey' }, reviewDecision: 'REVIEW_REQUIRED' })
  const deps: ProbeDeps = {
    identity: { ...emptyIdentity, logins: ['casey'] }, now: () => now, jira: null, readFile: async () => '',
    fetchJson: async () => { throw new Error('unexpected network') }, slackReplies: async () => [],
    run: async (command, args) => {
      validateReadOnlyGhArgs(command, args)
      assert.deepEqual(args.slice(-6), ['-f', 'owner=org', '-f', 'repo=app', '-F', 'number=42'])
      assert.match(args[5]!, /reviewThreads/)
      return { exitCode: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: pr } } }) }
    },
  }
  const first = await runProbe(inferred!, deps)
  assert.deepEqual([first.court, first.verdict, first.url], ['them', 'open', prUrl])
  assert.equal((await runProbe(inferred!, deps)).digest, first.digest)
  pr = githubPullRequestFixture(42, prUrl, { ...pr, author: { login: 'Alice' }, reviewRequests: { nodes: [{ requestedReviewer: { login: 'Casey' } }] } })
  assert.equal((await runProbe(inferred!, deps)).court, 'you')
  pr = githubPullRequestFixture(42, prUrl, { ...pr, reviewRequests: { nodes: [] } })
  assert.equal((await runProbe(inferred!, deps)).court, 'them')
  pr = { ...pr, state: 'CLOSED' }
  const closed = await runProbe(inferred!, deps)
  assert.deepEqual([closed.verdict, closed.court, closed.url], ['done', undefined, prUrl])
})

test('GitHub Sensor and probe share human comments, review threads, CI and current review requests', async () => {
  const sensor = createGithubPrsSensorPlugin()
  const comment = (id: string, login: string, minute: number, actorType = 'User') => ({
    id, author: { login, __typename: actorType }, bodyText: id, createdAt: later(minute).toISOString(), url: prUrl,
  })
  const review = (id: string, login: string, state: string, bodyText: string) => ({
    id, author: { login }, state, bodyText, submittedAt: iso, url: prUrl,
  })
  const issueComments = [comment('preview', 'vercel', 1, 'Bot'), comment('report', 'coverage[bot]', 8)]
  let pr = { ...githubPullRequestFixture(42, prUrl), author: { login: 'Casey' }, reviewDecision: 'REVIEW_REQUIRED' }
  const viewer = { login: 'casey' }
  const native = { listOpenPullRequests: (repo: string) => Effect.runPromise(readGithubPullRequests({
    run: ({ args }) => {
      assert.match(args[7]!, /reviewThreads[\s\S]*__typename/)
      return Effect.succeed({ stdout: JSON.stringify([{ data: { viewer, repository: { pullRequests: { nodes: [pr] } } } }]), stderr: '' })
    },
  }, repo)) }
  let incomplete = false
  const deps = { ...probeDefaults, run: async (_command: string, args: readonly string[]) => {
    assert.match(args[5]!, /reviewThreads[\s\S]*__typename/)
    return { exitCode: 0, stdout: JSON.stringify({ ...(incomplete ? { errors: [{ message: 'unavailable' }] } : {}),
      data: { viewer, repository: { pullRequest: pr } } }) }
  } }
  const snapshot = async (court: 'them' | 'you', actorRole: string, summary: RegExp) => {
    const polled = await sensor.poll!(pollContext({ repositories: ['org/app'], reviewerLogin: '' }, native))
    const fact = polled.fragments?.[0]?.facts?.[0]
    const probe = await runProbe({ kind: 'gh_pr', repo: 'org/app', number: 42 }, deps)
    assert.deepEqual([fact?.courtHint, probe.court, fact?.actorRole], [court, court, actorRole])
    assert.match(probe.summary, summary)
    assert.equal(fact?.changeSummary, probe.summary)
  }
  const update = (fields: Record<string, unknown>) => {
    pr = { ...pr, ...fields }
  }
  update({ comments: { totalCount: issueComments.length, nodes: issueComments } })
  await snapshot('them', 'author', /正在等他人评审/)
  const inline = comment('please fix', 'alice', 2)
  update({ reviews: { nodes: [review('r1', 'alice', 'COMMENTED', '')] },
    reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [inline] } }] } })
  await snapshot('you', 'author', /alice.*评论/)
  update({ reviews: { nodes: [review('r1', 'alice', 'COMMENTED', 'Please see inline')] },
    reviewThreads: { nodes: [{ isResolved: true, comments: { nodes: [inline, comment('fixed', 'casey', 3)] } }] } })
  await snapshot('them', 'author', /正在等他人评审/)
  update({ isDraft: true, reviewDecision: 'CHANGES_REQUESTED' })
  await snapshot('them', 'author', /仍是草稿/)
  update({ isDraft: false, reviewDecision: 'APPROVED', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } })
  await snapshot('them', 'author', /正在等他人评审/)
  update({ commits: { nodes: [{ commit: { statusCheckRollup: null } }] } })
  await snapshot('you', 'author', /无需等待 CI/)
  update({ author: { login: 'alice' }, reviews: { nodes: [review('r2', 'casey', 'APPROVED', '')] } })
  await snapshot('them', 'participant', /未再次请求你/)
  update({ reviewRequests: { nodes: [{ requestedReviewer: viewer }] } })
  await snapshot('you', 'reviewer', /等待你评审/)
  incomplete = true
  await assert.rejects(runProbe({ kind: 'gh_pr', repo: 'org/app', number: 42 }, deps), /incomplete PR/)
})

test('self identity prefers the V2 Jira account but supports the old config', async () => {
  let hasV2 = true
  const resolve = () => resolveSelfIdentity({ home: '/home', directory: '/state', run: async () => ({ exitCode: 1, stdout: '' }),
    readFile: async (path) => path.endsWith('registry.json') && hasV2 ? '{"connectors":{"jira":{"enabled":true,"config":{"email":"v2@example.test"}}}}'
      : path.endsWith('/config.json') ? '{"jira":{"email":"legacy@example.test"}}' : '' })
  assert.deepEqual((await resolve()).emails, ['v2@example.test'])
  hasV2 = false
  assert.deepEqual((await resolve()).emails, ['legacy@example.test'])
})

test('Judge and ingestion bind facts from any source, show links, and quietly correct the court', async (t) => {
  const h = await createAttentionHarness(t, '')
  const fact: SensorFact = { object: 'gh:pr:org/app#42', state: 'open', firsthand: true, summary: 'Rollout',
    courtHint: 'you', url: prUrl, probe: prProbe, actorRole: 'reviewer', changeSummary: 'Review requested' }
  await h.ingest([
    { source: 'arbitrary-plugin', threadId: 'custom:review', sender: 'Alice', timestamp: iso, content: 'Review rollout', metadata: { facts: [fact] } },
    { source: 'arbitrary-plugin', threadId: 'custom:waiting', sender: 'Alice', timestamp: iso, content: 'Waiting on someone else',
      metadata: { facts: [{ ...fact, object: 'gh:pr:org/app#99', courtHint: 'them',
        probe: { kind: 'shell_ro', args: { command: 'pwd' } } }] } },
  ], now)
  await h.exec((db) => {
    const batch = freezeJudgeBatch(db, later(3), emptyIdentity, 0)!
    applyJudgeBatch(db, batch, batch.units.map(({ unitId }) => ({ unitId, verdict: 'intake', say: 'Please review' })), later(3), () => false)
  })
  const first = await h.run(h.attention.ledger(later(3)))
  assert.equal(first.inbound.length, 1)
  assert.deepEqual(first.items.filter(({ court }) => court === 'them').map(({ probeKind }) => probeKind), [null])
  const waiting = first.items.find(({ court }) => court === 'them')!
  assert.ok(!first.tray.some(({ loop }) => loop.id === waiting.id))
  assert.deepEqual(await h.sql(`SELECT posture, json_extract(meta_json, '$.candidateIntake') AS marked
    FROM touches WHERE loop_id = ? AND json_extract(meta_json, '$.judgeUnit') IS NOT NULL`, waiting.id), [{ posture: 'quiet', marked: null }])
  await h.exec((db) => db.prepare("INSERT INTO touches (id, at, loop_id, lane, posture) VALUES ('old-tray', ?, ?, 'work', 'tray')")
    .run(iso, waiting.id))
  assert.ok(!(await h.run(h.attention.ledger(later(3)))).tray.some(({ loop }) => loop.id === waiting.id))
  const candidate = first.inbound[0]!
  assert.equal(candidate.sourceUrl, prUrl)
  assert.equal(candidate.summary, 'Review requested')
  assert.deepEqual(first.items.filter(({ id }) => id === candidate.loopId).map((loop) =>
    [loop.sourceUrl, loop.probeKind, loop.probeStatus, loop.court]), [[prUrl, 'gh_pr', 'pending', 'you']])
  await h.exec((db) => {
    db.prepare(`INSERT INTO loops (id, title, court, close_by, trust, lane, created_at, updated_at)
      VALUES ('focus', 'Rollout', 'you', 'you', 'explicit', 'any', ?, ?)`).run(iso, iso)
    db.exec("INSERT INTO loop_objects VALUES ('focus', 'gh:pr:org/app#42')")
  })
  const moved = { ...fact, courtHint: 'them', changeSummary: 'Review assigned to Alice' }
  await h.run(h.attention.ingestSignals(fragmentSignals({ ...fragment({ facts: [moved] }), timestamp: later(4).toISOString() }), later(4)))
  const after = await h.run(h.attention.ledger(later(4)))
  assert.equal(after.inbound.length, 0)
  assert.deepEqual(after.items.filter(({ id }) => id === 'focus').map((loop) =>
    [loop.sourceUrl, loop.probeKind, loop.probeStatus, loop.court, loop.state]), [[prUrl, 'gh_pr', 'pending', 'them', 'open']])
  assert.deepEqual(await h.sql('SELECT state, closed_by, close_note FROM loops WHERE id = ?', candidate.loopId),
    [{ state: 'soft_closed', closed_by: 'evidence', close_note: 'Review assigned to Alice' }])
  assert.match(await courtSync(h, 'focus'), /Alice.*不用你接手.*github\.com\/org\/app\/pull\/42/u)
  const returnSignal = fragmentSignals({ ...fragment({ facts: [fact] }), timestamp: later(5).toISOString() })
  await h.run(h.attention.ingestSignals(returnSignal, later(5)))
  assert.equal((await h.run(h.attention.ledger(later(5)))).items.find(({ id }) => id === 'focus')?.court, 'you')
  assert.equal((await h.run(h.attention.ledger(later(5)))).items.find(({ id }) => id === candidate.loopId)?.state, 'soft_closed')
  assert.deepEqual(await h.sql("SELECT loop_id FROM touches WHERE json_extract(meta_json, '$.courtSync') = 1"), [{ loop_id: 'focus' }])
})

test('Judge attach returns the court on a current firsthand fact without reviving stale advice', async (t) => {
  const h = await createAttentionHarness(t, '')
  await h.exec((db) => {
    const insert = db.prepare(`INSERT INTO loops (id, title, court, created_at, updated_at, last_verified_at)
      VALUES (?, 'Rollout', 'them', ?, ?, ?)`)
    insert.run('fresh', iso, iso, null)
    insert.run('stale', iso, iso, later(2).toISOString())
  })
  const input = (threadId: string, number: number) => ({
    source: 'arbitrary-plugin', threadId, sender: 'Alice', timestamp: later(1).toISOString(), content: 'Please recheck',
    metadata: { facts: [{ object: `gh:pr:org/app#${number}`, state: 'progressed', firsthand: true, courtHint: 'you', summary: 'Changes requested' }] },
  })
  await h.ingest([input('fresh', 42), input('stale', 43)], later(1))
  await h.exec((db) => {
    const batch = freezeJudgeBatch(db, later(3), emptyIdentity, 0)!
    applyJudgeBatch(db, batch, batch.units.map(({ unitId, threadId }) => ({
      unitId, verdict: 'attach', loopRef: threadId, say: 'Changes requested',
    })), later(3), () => false)
  })
  const { items, tray } = await h.run(h.attention.ledger(later(3)))
  assert.deepEqual(items.filter(({ id }) => id === 'fresh' || id === 'stale').map(({ id, court }) => [id, court]).sort(),
    [['fresh', 'you'], ['stale', 'them']])
  assert.deepEqual(tray, [])
})
