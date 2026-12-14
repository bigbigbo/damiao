import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { AttentionExplanation, AttentionLedger, AttentionLogs, ValidationError } from '@damiao/contracts'
import { Effect } from 'effect'
import {
  afterProbeRun, applyClosureMatrix, confirmObservation, explainReason, explainReasons,
  MAX_VERIFY_MS, MIN_VERIFY_MS, parseProbeArgs, PROBE_MAX_LEVEL, probeTargetKey, verifyDelayMs,
  type ClosureLoop, type Observation, type ProbeArgs,
} from '../src/contexts/attention/domain.js'
import { normalizeObjectKey, planFocusImport } from '../src/contexts/attention/importer.js'
import { fragmentSignals, type AttentionOptions } from '../src/contexts/attention/infra.js'
import { dryRunProbe, runProbe, type ProbeCommand, type ProbeDeps } from '../src/contexts/attention/probes/index.js'
import { catastrophicBashReason, validateReadOnlyRecheckCommand } from '../src/contexts/brain/command-guards.js'
import { createGithubBuiltinConnectorPlugin, createGithubPrsSensorPlugin, processGithubPrsPoll, type GithubReadOnlyNativeClient } from '../src/contexts/connectors/builtin/github.js'
import { AmbientContextService, type NewAmbientFragmentInput } from '../src/contexts/connectors/domain.js'
import type { SensorPollCtx } from '../src/contexts/connectors/sensor-runtime.js'
import { emptyIdentity, resolveSelfIdentity } from '../src/contexts/attention/probes/self-identity.js'
import { parseFocusMarkdown } from '../src/contexts/brain/focus-store.js'
import type { SqliteStore } from '../src/platform/sqlite-store.js'
import { at, createAttentionHarness, insertUserMessage, iso } from './fixtures/attention-harness.js'
const prLoop: ClosureLoop = {
  title: '等 #5 合入', state: 'open', closeBy: 'evidence', probeKind: 'gh_pr', probeTargetKey: 'gh:pr:org/app#5', fulfillment: false,
}

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    objectKey: 'gh:pr:org/app#5', probe: 'gh_pr', level: 3, verdict: 'done', actorIsSelf: false, summary: '#5 已合入（teammate）',
    digest: 'merged', observedAt: iso(8, 10), ...overrides,
  }
}

// --- Pure kernel -------------------------------------------------------------------------------------------------

test('F-35: only enabled E3 probe kinds on the defining object close silently', () => {
  const targets = {
    gh_pr: 'gh:pr:org/app#5', gh_ci: 'gh:ci:org/app#5', jira: 'jira:demo-1', git_ref: 'git:ref:/r@feat',
    calendar: 'calendar:2026-12-08t10:00:00.000z', file: 'file:/tmp/report.pdf',
  } as const
  for (const [kind, key] of Object.entries(targets)) {
    const outcome = applyClosureMatrix({ ...prLoop, probeKind: kind as keyof typeof targets, probeTargetKey: key },
      observation({ probe: kind, objectKey: key }), false)
    const canClose = kind !== 'gh_ci' && kind !== 'file'
    assert.deepEqual([outcome.state, outcome.closedBy, outcome.reason, outcome.shift], canClose
      ? ['soft_closed', 'evidence', 'silent_closed', false] : ['presumed_done', null, 'silent_scope', false], kind)
  }
  for (const kind of ['slack_thread', 'shell_ro'] as const) {
    assert.equal(PROBE_MAX_LEVEL[kind], 2)
    const capped = confirmObservation(kind, null, observation({ probe: kind, objectKey: 'k' }))
    assert.equal(capped.level, 2)
    assert.equal(applyClosureMatrix({ ...prLoop, probeKind: kind, probeTargetKey: 'k' }, capped, false).state, 'presumed_done')
  }
  assert.equal(applyClosureMatrix(prLoop, observation({ level: 1 }), false).reason, 'noted', 'E0/E1 only notes')
})

test('closing matrix: self-made E3 shifts silently, non-equivalent evidence only progresses, counter-evidence reopens honestly, an open circuit only presumes', () => {
  const self = applyClosureMatrix(prLoop, observation({ actorIsSelf: true }), false)
  assert.deepEqual([self.state, self.closedBy, self.reason, self.shift], ['soft_closed', 'self', 'self_closed', true])

  const release: ClosureLoop = { title: '发布 v2 上线', state: 'open', closeBy: 'you', probeKind: null, probeTargetKey: null, fulfillment: false }
  const merged = applyClosureMatrix(release, observation(), false)
  assert.deepEqual([merged.state, merged.reason], ['open', 'progressed'], 'a merged PR is not the release being done')
  assert.equal(applyClosureMatrix({ ...prLoop, probeTargetKey: 'gh:pr:org/app#6' }, observation(), false).reason, 'progressed')

  const reopened = applyClosureMatrix({ ...prLoop, state: 'soft_closed' }, observation({ verdict: 'reopened', summary: '#5 被 revert' }), false)
  assert.equal(reopened.state, 'open')
  assert.equal(reopened.note, '「等 #5 合入」之前标为已完成，现在有新变化（#5 被 revert），已恢复跟进。')

  const circuit = applyClosureMatrix(prLoop, observation(), true)
  assert.deepEqual([circuit.state, circuit.reason], ['presumed_done', 'circuit_open'])

  const promised = applyClosureMatrix({ ...prLoop, fulfillment: true }, observation(), false)
  assert.deepEqual([promised.state, promised.reason], ['open', 'tier0_fulfillment'], 'a promised result is delivered before it is crossed off')
})

test('a flapping probe needs two identical done reads, and a done object that reads open again is counter-evidence', () => {
  const first = confirmObservation('gh_ci', { verdict: 'open', digest: 'pending' }, observation({ probe: 'gh_ci', digest: 'green' }))
  assert.equal(first.verdict, 'progressed')
  assert.equal(confirmObservation('gh_ci', { verdict: 'progressed', digest: 'green' }, observation({ probe: 'gh_ci', digest: 'green' })).verdict, 'done')
  assert.equal(confirmObservation('gh_pr', { verdict: 'done', digest: 'merged' }, observation({ verdict: 'open', digest: 'open' })).verdict, 'reopened')
})

test('probe validation, backoff and historical explanations', async () => {
  const now = at(8, 10)

  assert.throws(() => parseProbeArgs('shell_ro', { command: 'rm -rf /tmp/x' }), (error: ValidationError) => error._tag === 'ValidationError')
  assert.throws(() => parseProbeArgs('gh_pr', { repo: 'not a repo', number: 5 }))
  assert.throws(() => parseProbeArgs('git_ref', { repo: 'relative', ref: 'a', into: 'main' }))
  assert.deepEqual(parseProbeArgs('shell_ro', { command: 'gh pr view 5 --json state', expect: 'MERGED' }),
    { kind: 'shell_ro', command: 'gh pr view 5 --json state', expect: 'MERGED' })

  assert.equal(verifyDelayMs(60_000, 0), MIN_VERIFY_MS)
  assert.equal(verifyDelayMs(MIN_VERIFY_MS, 3), 8 * MIN_VERIFY_MS)
  assert.equal(verifyDelayMs(MIN_VERIFY_MS, 30), MAX_VERIFY_MS)
  let schedule = afterProbeRun({ unchangedRuns: 0, failures: 0 }, { ok: false }, now)
  assert.deepEqual([schedule.status, schedule.nextVerifyAt], ['ok', new Date(now.getTime() + 2 * MIN_VERIFY_MS).toISOString()])
  for (let run = 2; run <= 3; run++) schedule = afterProbeRun(schedule, { ok: false }, now)
  assert.deepEqual([schedule.status, schedule.nextVerifyAt], ['broken', null])

  const failing: ProbeCommand = async () => ({ stdout: '', exitCode: 1 })
  const deps: ProbeDeps = {
    run: failing, readFile: async () => '', fetchJson: async () => ({}), jira: null, slackReplies: async () => [],
    identity: emptyIdentity, now: () => now,
  }
  assert.deepEqual(await dryRunProbe('gh_pr', { repo: 'org/app', number: 5 }, deps), { ok: false, reason: 'gh exited with 1' })
  assert.equal((await dryRunProbe('jira', { key: 'DEMO-1' }, deps) as { ok: boolean }).ok, false)

  const hung = await resolveSelfIdentity({
    run: () => Promise.reject(new Error('timeout')), readFile: () => Promise.reject(new Error('ENOENT')), home: '/nowhere', directory: '/nowhere',
  })
  assert.deepEqual(hung, emptyIdentity, 'identity resolution degrades instead of hanging or throwing')
  assert.equal(explainReason('just_touched'), '12 小时内刚聊过这件事，之后也没有新进展。')
  assert.deepEqual(explainReasons(['tier3_your_court', 'rendered_from_template', 'budget_prep_stopped']), ['这件事搁置了一阵，怕你忙忘顺手提醒一下。'])
  assert.deepEqual(explainReasons(['budget_shift_tray']), ['当前额度偏紧，这条先放进稍后列表，不主动打扰。'])
})

test('FOCUS import maps semantics read-only: only a literal "merged" done-when lets a PR close the loop', () => {
  const doc = parseFocusMarkdown(FOCUS)
  const drafts = new Map(planFocusImport(doc).map((draft) => [draft.sourceKey, draft]))
  assert.deepEqual(planFocusImport(doc), planFocusImport(parseFocusMarkdown(FOCUS)), 'the import plan is deterministic')
  const pr = drafts.get('focus:F-35')!
  assert.deepEqual([pr.closeBy, pr.probe, pr.court, pr.lane, pr.projectKey], ['evidence', { kind: 'gh_pr', repo: 'org/app', number: 5 }, 'them', 'work', 'org/app'])
  const release = drafts.get('focus:F-40')!
  assert.deepEqual([release.closeBy, release.probe, release.objectKeys], ['you', null, ['gh:pr:org/app#7']])
  const ci = drafts.get('focus:F-91')!
  assert.deepEqual([ci.probe?.kind, ci.fulfillment], ['gh_ci', true])
  assert.deepEqual([drafts.get('focus:F-05')!.court, drafts.get('focus:F-01')!.state, drafts.get('focus:F-01')!.closeNote], ['you', 'closed', '已完成'])
})

// --- Daemon: shadow co-run ---------------------------------------------------------------------------------------

const FOCUS = `## 在跟的事
### [F-35] 等 org/app#5 合入
- 来由：同事在修登录 bug
- 在等谁：外部
- 怎么算结束：PR 合并
- 关联对象：https://github.com/org/app/pull/5

### [F-36] 我自己的 org/app#6
- 在等谁：外部
- 怎么算结束：PR 合并
- 关联对象：org/app#6

### [F-40] 发布 v2 上线
- 在等谁：外部
- 怎么算结束：v2 发布到生产
- 关联对象：org/app#7

### [F-91] org/app#91 的 CI
- 来由：CI 过了叫我
- 在等谁：外部
- 怎么算结束：CI 通过
- 关联对象：gh:ci:org/app#91

### [F-05] 回复合同续签
- 在等谁：用户
- 怎么算结束：你给出答复

## 已关闭
### [F-01] 旧事
- 关闭结论：已完成
`

const createHarness = (context: TestContext, focus: string, probes: AttentionOptions['probes'] = {}) =>
  createAttentionHarness(context, focus, { probes })

test('ledger end to end: silent closes, self closes, fulfillment, revert and user-visible receipts', async (context) => {
  const h = await createHarness(context, FOCUS)
  const t0 = at(8, 10)
  h.github.prs.set('org/app#5', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  h.github.prs.set('org/app#6', { state: 'MERGED', mergedBy: { login: 'Casey' } })
  h.github.checks.set('org/app#91', [{ conclusion: null, state: 'PENDING' }])
  // A PR merged a minute ago by a teammate closes deterministically at birth; the user's own merge closes as a shift.
  const first = await h.run(h.attention.tick(t0))
  assert.equal((await h.api<AttentionLedger>('/attention/ledger')).items.length, 6)
  assert.ok(first.verified >= 2)
  const pr = await h.loopOf('F-35')
  assert.deepEqual([pr.state, pr.closedBy, pr.closeNote], ['soft_closed', 'evidence', '#5 已合入（teammate）'])
  const own = await h.loopOf('F-36')
  assert.deepEqual([own.state, own.closedBy], ['soft_closed', 'self'])
  assert.deepEqual([(await h.loopOf('F-01')).state, (await h.loopOf('F-40')).probeKind], ['closed', null])

  const again = await h.run(h.attention.tick(new Date(t0.getTime() + 60_000)))
  assert.deepEqual(again.outcomes, [])

  // Non-equivalent evidence: the release item's PR merging is progress, not the release.
  const signal = await h.run(h.attention.ingestSignals([
    { objectKey: 'https://github.com/org/app/pull/7', probe: 'gh_pr', level: 3, verdict: 'done', summary: '#7 已合入', actor: 'teammate' },
    { objectKey: 'gh:pr:other/repo#1', probe: 'gh_pr', level: 3, verdict: 'done', summary: '无关 PR' },
  ], new Date(t0.getTime() + 2 * 60_000)))
  assert.deepEqual([signal.matched, signal.cold, signal.outcomes.map((o) => o.reason)], [1, 1, ['progressed']])
  assert.equal((await h.loopOf('F-40')).state, 'open')

  // #91: the user talked about it, then 40 minutes later CI is confirmed green: a 0-token fire card.
  await h.exec((db) => insertUserMessage(db, '看下 org/app#91 的 CI 卡在哪', iso(8, 10, 26)))
  h.github.checks.set('org/app#91', [{ conclusion: 'SUCCESS' }])
  await h.run(h.attention.tick(at(8, 11, 0)))
  assert.equal((await h.loopOf('F-91')).lastTouchedAt, iso(8, 10, 26))
  assert.equal((await h.loopOf('F-91')).state, 'open', 'one green read is not yet a result')
  const confirmed = await h.run(h.attention.tick(at(8, 11, 6)))
  assert.ok(confirmed.moments.includes('fire'))
  assert.deepEqual([(await h.loopOf('F-91')).state, (await h.loopOf('F-91')).closeNote], ['soft_closed', '结果已告诉你：「org/app#91 的 CI」'])

  // A revert is counter-evidence: the loop reopens with an honest note, and the stale "merged" read cannot re-close it.
  await h.run(h.attention.ingestSignals([
    { objectKey: 'org/app#5', probe: 'gh_pr', level: 3, verdict: 'reopened', summary: '#5 已被 revert', actor: 'teammate' },
  ], at(8, 12)))
  await h.run(h.attention.tick(at(8, 13)))
  const reverted = await h.loopOf('F-35')
  assert.deepEqual([reverted.state, reverted.closeNote], ['open', '「等 org/app#5 合入」之前标为已完成，现在有新变化（#5 已被 revert），已恢复跟进。'])

  const log = await h.api<AttentionLogs>('/attention/logs')
  assert.ok(log.items.some(({ kind, title }) => kind === 'reminded' && title === 'org/app#91 的 CI'))
  assert.equal(log.items.filter(({ kind }) => kind === 'completed').length, 2)
  assert.ok(h.github.calls.every((call) => call.startsWith('gh api graphql ') || call.endsWith('--json statusCheckRollup,headRefOid')),
    'GitHub probes only ran read-only PR and CI queries')

  const ledger = await h.api<AttentionLedger>('/attention/ledger')
  assert.equal(ledger.items.length, 6)
  const explanation = await h.api<AttentionExplanation>(`/attention/explain/${own.id}`)
  assert.ok(explanation.sentences.includes('查到是你自己刚完成的，已自动标为已完成，不再打扰。'))
  await h.api('/attention/explain/loop_missing', 404)
  await h.api('/attention/ledger', 401, false)
  await h.api('/attention/logs?limit=0', 400)
})

test('probe lifecycle: a failed birth dry run hands closing to the user, 3 failures break the probe, and undoing a silent close trips the circuit for that probe kind', async (context) => {
  const item = (id: string, number: number) => `### [${id}] 等 org/app#${number} 合入\n- 在等谁：外部\n- 怎么算结束：PR 合并\n- 关联对象：org/app#${number}\n`
  const h = await createHarness(context, `## 在跟的事\n${item('F-50', 50)}\n${item('F-51', 51)}\n${item('F-52', 52)}\n${item('F-53', 53)}`)
  const t0 = at(9, 10)
  h.github.failing.add('org/app#50')
  h.github.prs.set('org/app#52', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  await h.run(h.attention.tick(t0))

  const birth = await h.loopOf('F-50')
  assert.deepEqual([birth.closeBy, birth.probeKind, birth.probeStatus], ['you', null, 'none'])
  assert.ok((await h.api<AttentionExplanation>(`/attention/explain/${birth.id}`)).sentences
    .includes('目前没法自动核实结果，之后由你确认是否完成。'))

  const closed = await h.loopOf('F-52')
  assert.equal(closed.state, 'soft_closed')
  const undone = (await h.run(h.attention.undoClose(closed.id, new Date(t0.getTime() + 60_000))))!
  assert.deepEqual([undone.state, undone.closeNote], ['open', '你撤销了「等 org/app#52 合入」的自动完成，已恢复跟进。'])
  assert.deepEqual(await h.sql('SELECT key, pinned FROM habits'), [], 'the breaker takes no notebook row')
  assert.deepEqual(await h.sql(`SELECT json_extract(meta_json, '$.circuit') AS circuit, posture, shadow FROM touches
    WHERE json_extract(meta_json, '$.circuit') IS NOT NULL`), [{ circuit: 'gh_pr', posture: 'quiet', shadow: 0 }])

  h.github.failing.add('org/app#51')
  h.github.prs.set('org/app#53', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  for (const minutes of [10, 30, 70]) await h.run(h.attention.verifyDue(new Date(t0.getTime() + minutes * 60_000)))
  const broken = await h.loopOf('F-51')
  assert.deepEqual([broken.probeStatus, broken.nextVerifyAt, broken.state], ['broken', null, 'open'])
  const presumed = await h.loopOf('F-53')
  assert.equal(presumed.state, 'presumed_done', 'with the circuit open a gh_pr hit only stops nagging')
  assert.ok((await h.api<AttentionExplanation>(`/attention/explain/${presumed.id}`)).reasonCodes.includes('circuit_open'))
  assert.equal((await h.loopOf('F-52')).state, 'open', 'the undone close stays undone')
})

// --- Round-2 regressions -----------------------------------------------------------------------------------------

const focusOf = (...items: string[]) => `## 在跟的事\n${items.join('\n')}`
const item = (id: string, doneWhen: string, object: string, extra = '', title = `事项 ${id}`) =>
  `### [${id}] ${title}\n- 在等谁：外部\n- 怎么算结束：${doneWhen}\n- 关联对象：${object}\n${extra}`
const merged = (login = 'teammate', oid = 'c0ffee') => ({ state: 'MERGED', mergedBy: { login }, mergedAt: iso(8, 9), mergeCommit: { oid } })

test('the shared command guard still rejects recursive root and home deletion', () => {
  assert.ok(catastrophicBashReason('rm -rf /'))
  assert.ok(catastrophicBashReason('rm -r -f "$HOME"'))
  assert.equal(catastrophicBashReason('git status --short'), undefined)
})

test('recheck commands stay strictly read-only, shell_ro is re-checked before it runs, and an import never promotes one to a probe', async () => {
  for (const command of [
    'git -c core.pager=sh log', 'git --config-env=core.pager=EVIL log', 'git --git-dir=/tmp/x status', 'git --work-tree=/ status',
    'git --exec-path=/tmp log', 'git branch newname', 'git branch -D main', 'git branch -m old new', 'git tag v9', 'git tag -a v9 -m x',
    'git tag -d v1', 'git log --output=/tmp/x', 'git diff --output /tmp/x',
  ]) assert.throws(() => validateReadOnlyRecheckCommand(command), (error: ValidationError) => error._tag === 'ValidationError', command)
  for (const command of [
    "git branch --list 'feat/*'", 'git -C /repo branch --show-current', 'git branch -a --contains abc123', 'git tag --list v1.*',
    'git tag -n1 --list', 'git --no-pager log -1',
  ]) assert.doesNotThrow(() => validateReadOnlyRecheckCommand(command), command)

  let ran = 0
  const deps: ProbeDeps = {
    run: async () => { ran++; return { stdout: 'MERGED', exitCode: 0 } }, readFile: async () => '', fetchJson: async () => ({}),
    jira: null, slackReplies: async () => [], identity: emptyIdentity, now: () => at(8, 10),
  }
  const smuggled: ProbeArgs = { kind: 'shell_ro', command: 'git -c core.pager=sh log', expect: 'x' }
  await assert.rejects(runProbe(smuggled, deps))
  assert.equal(ran, 0, 'a stored shell_ro command that no longer validates never reaches the shell')

  const drafts = new Map(planFocusImport(parseFocusMarkdown(focusOf(
    `### [F-200] 等发布\n- 在等谁：外部\n- 怎么算结束：状态变为 MERGED\n- 复查方法：gh pr view 200 --repo org/app --json state\n`,
    item('F-201', 'PR 合并后发布到生产', 'org/app#201'),
    item('F-202', '合并并部署', 'org/app#202'),
    item('F-203', 'CI 通过后上线', 'gh:ci:org/app#203'),
    item('F-204', 'merged and deployed', 'org/app#204'),
    item('F-205', '工单完成并通知客户', 'DEMO-5'),
    item('F-206', '已合入', 'org/app#206'),
    item('F-207', 'CI 全绿', 'org/app#207'),
    item('F-208', 'DEMO-8 工单关闭', 'DEMO-8'),
    item('F-209', 'merged', 'https://github.com/org/app/pull/209'),
  ))).map((draft) => [draft.sourceKey.slice(6), [draft.closeBy, draft.probe?.kind ?? null]]))
  assert.deepEqual(Object.fromEntries(drafts), {
    'F-200': ['you', null], 'F-201': ['you', null], 'F-202': ['you', null], 'F-203': ['you', null], 'F-204': ['you', null],
    'F-205': ['you', null], 'F-206': ['evidence', 'gh_pr'], 'F-207': ['evidence', 'gh_ci'], 'F-208': ['evidence', 'jira'],
    'F-209': ['evidence', 'gh_pr'],
  })
})

test('FOCUS target selection: a done-when binds the one object it names, or the only linked object of its kind, and nothing else', () => {
  const multi = (id: string, doneWhen: string, ...objects: string[]) =>
    `### [${id}] 事项 ${id}\n- 在等谁：外部\n- 怎么算结束：${doneWhen}\n- 关联对象：${objects.join(', ')}\n`
  const plan = new Map(planFocusImport(parseFocusMarkdown(focusOf(
    multi('F-300', '#10、#20 都合并', 'org/app#10', 'org/app#20'),
    multi('F-301', '#20 合并', 'org/app#10', 'org/app#20'),
    multi('F-302', 'PR 合并', 'org/app#10', 'org/app#20'),
    multi('F-303', 'org/app#20 合并', 'org/app#10', 'org/app#20'),
    multi('F-304', 'other/repo#20 合并', 'org/app#10', 'org/app#20'),
    multi('F-305', '#30 合并', 'org/app#10', 'org/app#20'),
    multi('F-306', '#20 合并', 'org/a#20', 'org/b#20'),
    multi('F-307', 'CI 通过', 'org/app#5', 'gh:ci:org/app#5'),
    multi('F-308', 'CI 通过', 'gh:ci:org/app#5', 'gh:ci:org/app#6'),
    multi('F-309', '工单完成', 'DEMO-1', 'DEMO-2'),
    multi('F-310', 'DEMO-2 工单完成', 'DEMO-1', 'DEMO-2'),
    multi('F-311', 'https://github.com/org/app/pull/20 merged', 'org/app#10', 'org/app#20'),
  ))).map((draft) => [draft.sourceKey.slice(6), draft.probe ? [draft.closeBy, probeTargetKey(draft.probe)] : [draft.closeBy, null]]))
  assert.deepEqual(Object.fromEntries(plan), {
    'F-300': ['you', null], 'F-301': ['evidence', 'gh:pr:org/app#20'], 'F-302': ['you', null], 'F-303': ['evidence', 'gh:pr:org/app#20'],
    'F-304': ['you', null], 'F-305': ['you', null], 'F-306': ['you', null], 'F-307': ['evidence', 'gh:ci:org/app#5'],
    'F-308': ['you', null], 'F-309': ['you', null], 'F-310': ['evidence', 'jira:demo-2'], 'F-311': ['evidence', 'gh:pr:org/app#20'],
  })

  const [a, b] = ['https://github.com/org/app/pull/10', 'https://github.com/org/app/pull/20']
  for (const joiner of ['、', '，', ',', '；', ';', '(', '（', '"', "'", '']) {
    const [draft] = planFocusImport(parseFocusMarkdown(focusOf(multi('F-312', `${a}${joiner}${b} 合并`, 'org/app#10', 'org/app#20'))))
    assert.deepEqual([draft!.closeBy, draft!.probe], ['you', null], `two URLs joined by ${JSON.stringify(joiner)} name two targets`)
  }
  for (const doneWhen of [`${b}，已合并`, `（${b}）合并`, `"${b}" merged`]) {
    const [draft] = planFocusImport(parseFocusMarkdown(focusOf(multi('F-313', doneWhen, 'org/app#10', 'org/app#20'))))
    assert.deepEqual([draft!.closeBy, draft!.probe && probeTargetKey(draft!.probe)], ['evidence', 'gh:pr:org/app#20'], `a URL ends at its punctuation: ${doneWhen}`)
  }
  for (const joined of [`${a}${b}`, `${a}、${b}`, `${a},${b}`, `${a}/files合并`]) {
    assert.ok(!normalizeObjectKey(joined)?.startsWith('gh:pr:'), `${joined} is not one PR`)
  }
  assert.deepEqual([`${a}/files`, `${a}#issuecomment-1`, `${a}.`, 'github.com/org/app/pull/10'].map(normalizeObjectKey), Array(4).fill('gh:pr:org/app#10'))
})

test('one closing pipeline: loops sharing a PR both close, a reverted PR never re-closes, re-closeable probes need a genuinely new state, flapping probes need two reads at different times, and a PR read open after merging reopens', async (context) => {
  const h = await createHarness(context, focusOf(
    item('F-220', 'PR 合并', 'org/app#220'), item('F-221', '已合入', 'https://github.com/org/app/pull/220'),
    item('F-222', 'PR 合并', 'org/app#222'), item('F-223', 'CI 通过', 'gh:ci:org/app#223'), item('F-224', 'CI 通过', 'gh:ci:org/app#224'),
  ))
  h.github.prs.set('org/app#220', merged())
  await h.run(h.attention.tick(at(8, 10)))
  assert.deepEqual([(await h.loopOf('F-220')).state, (await h.loopOf('F-221')).state], ['soft_closed', 'soft_closed'],
    'evidence on a shared object is judged per loop')
  assert.ok(h.github.calls.some((call) => call.endsWith('number=220') && call.includes('reviewThreads')))

  type Verdict = 'done' | 'reopened' | 'progressed'
  const signal = (objectKey: string, probe: string, verdict: Verdict, digest: string, observedAt: string, actor = 'teammate', level: 2 | 3 = 3) =>
    ({ objectKey, probe, level, verdict, summary: `${objectKey} ${verdict}`, actor, digest, observedAt })
  const stateAfter = async (id: string, signals: Parameters<typeof h.attention.ingestSignals>[0], now: Date) => {
    await h.run(h.attention.ingestSignals(signals, now))
    return (await h.loopOf(id)).state
  }

  const pr = (verdict: Verdict, digest: string, minute: number, actor?: string, level?: 2 | 3) =>
    signal('org/app#222', 'gh_pr', verdict, digest, iso(8, 11, minute), actor, level)
  assert.equal(await stateAfter('F-222', [pr('done', 'merged:c0ffee', 0)], at(8, 11, 0)), 'soft_closed')
  assert.equal(await stateAfter('F-222', [pr('reopened', 'revert:r1', 1)], at(8, 11, 1)), 'open')
  assert.equal(await stateAfter('F-222', [pr('progressed', 'review:changes', 2)], at(8, 11, 2)), 'open')
  assert.equal(await stateAfter('F-222', [pr('done', 'merged:c0ffee', 3)], at(8, 11, 3)), 'open',
    'the disputed merge replayed after intervening progress cannot re-close')
  assert.equal(await stateAfter('F-222', [pr('done', 'merged:beef', 4, 'GitHub', 2)], at(8, 11, 4)), 'open',
    'nor can any later merge claim on the same PR number, whatever its source or digest')

  const ci = (objectKey: string, verdict: Verdict, digest: string, observedAt: string) => signal(objectKey, 'gh_ci', verdict, digest, observedAt)
  const green = ci('gh:ci:org/app#223', 'done', 'sha1:SUCCESS', iso(8, 12))
  assert.equal(await stateAfter('F-223', [green], at(8, 12)), 'open', 'one pushed green read is not yet a result')
  assert.equal(await stateAfter('F-223', [green], at(8, 12, 1)), 'open', 'the same event replayed with the same timestamp is not a second read')
  assert.equal(await stateAfter('F-223', [{ ...green, observedAt: iso(8, 12, 2) }], at(8, 12, 2)), 'presumed_done')

  const rerun = (verdict: Verdict, digest: string, minute: number) => ci('gh:ci:org/app#224', verdict, digest, iso(8, 13, minute))
  await h.run(h.attention.ingestSignals([rerun('done', 'sha1:SUCCESS', 0)], at(8, 13, 0)))
  assert.equal(await stateAfter('F-224', [rerun('done', 'sha1:SUCCESS', 1)], at(8, 13, 1)), 'presumed_done')
  assert.equal(await stateAfter('F-224', [rerun('reopened', 'sha1:FAILURE', 2)], at(8, 13, 2)), 'open')
  assert.equal(await stateAfter('F-224', [rerun('progressed', 'sha1:PENDING', 3)], at(8, 13, 3)), 'open')
  await h.run(h.attention.ingestSignals([rerun('done', 'sha1:SUCCESS', 4)], at(8, 13, 4)))
  assert.equal(await stateAfter('F-224', [rerun('done', 'sha1:SUCCESS', 5)], at(8, 13, 5)), 'open',
    'a state already done before the reopen cannot close again, even after intervening progress')
  await h.run(h.attention.ingestSignals([rerun('done', 'sha2:SUCCESS', 6)], at(8, 13, 6)))
  assert.equal(await stateAfter('F-224', [rerun('done', 'sha2:SUCCESS', 7)], at(8, 13, 7)), 'presumed_done', 'a genuinely new state can be marked as possibly done again')

  h.github.prs.set('org/app#220', { state: 'OPEN' })
  await h.run(h.attention.verifyDue(at(8, 14)))
  for (const id of ['F-220', 'F-221']) {
    const reopened = await h.loopOf(id)
    assert.equal(reopened.state, 'open', `${id} reopens when its merged PR reads open again`)
    assert.match(reopened.closeNote ?? '', /已恢复跟进/)
  }
})

function insertFragment(db: Parameters<Parameters<SqliteStore['Service']['write']>[0]>[0]['db'], fragment: {
  id: string; source: string; thread: string; sender: string; content: string; at: string; metadata?: unknown
}) {
  db.prepare(`INSERT INTO ambient_fragments (id, source, thread_id, sender, timestamp, content, content_hash, search_text, metadata_json, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(fragment.id, fragment.source, fragment.thread, fragment.sender, fragment.at, fragment.content,
    `hash-${fragment.id}`, fragment.content, JSON.stringify(fragment.metadata ?? {}), fragment.at)
}

test('local signals: only a merged revert PR in the cold index reopens through the tick, at zero network cost; an open or draft revert PR and chat hearsay only note', async (context) => {
  const h = await createHarness(context, focusOf(item('F-230', 'PR 合并', 'org/app#230'), item('F-231', 'PR 合并', 'org/app#231')))
  h.github.prs.set('org/app#230', merged())
  h.github.prs.set('org/app#231', merged())
  await h.run(h.attention.tick(at(8, 10)))
  assert.deepEqual([(await h.loopOf('F-230')).state, (await h.loopOf('F-231')).state], ['soft_closed', 'soft_closed'])

  const revertPr = (id: string, number: number, minute: number, metadata: Record<string, unknown>) => ({
    id, source: 'github', thread: `github:org/app#${number}`, sender: 'GitHub', at: iso(8, 10, minute),
    content: `Revert "fix login" (#230)\nCI: passing · Review: none · https://github.com/org/app/pull/${number}`,
    metadata: { number, ci: 'passing', ...metadata },
  })
  await h.exec((db) => {
    insertFragment(db, revertPr('frag-open', 240, 20, { isDraft: false }))
    insertFragment(db, revertPr('frag-draft', 241, 21, { isDraft: true }))
    insertFragment(db, { id: 'frag-chat', source: 'slack', thread: 'slack:C1:1.0', sender: 'alice', at: iso(8, 10, 22), content: '刚 revert 了 org/app#231' })
  })
  const callsBefore = h.github.calls.length
  const pending = await h.run(h.attention.tick(at(8, 10, 30)))
  assert.ok(h.github.calls.slice(callsBefore).every((call) => /number=(230|231)$/.test(call)), 'reading the cold index adds no network call of its own')
  assert.deepEqual([(await h.loopOf('F-230')).state, (await h.loopOf('F-231')).state], ['soft_closed', 'soft_closed'],
    'a proposed revert is not a revert, and a chat mention is hearsay')
  assert.ok(pending.outcomes.every((o) => o.reason !== 'reopened'))
  assert.deepEqual(await h.sql(`SELECT level, verdict FROM evidence WHERE loop_id = ? AND summary LIKE '有人提出 revert%' ORDER BY observed_at`,
    (await h.loopOf('F-230')).id), [{ level: 1, verdict: 'reopened' }], 'unchanged proposals share one hearsay note')

  await h.exec((db) => insertFragment(db, revertPr('frag-merged', 240, 40, { state: 'MERGED' })))
  const result = await h.run(h.attention.tick(at(8, 10, 50)))
  const reverted = await h.loopOf('F-230')
  assert.deepEqual([reverted.state, result.outcomes.find((o) => o.loopId === reverted.id)?.reason], ['open', 'reopened'])
  assert.match(reverted.closeNote ?? '', /org\/app#230 已被 revert），已恢复跟进/)
  assert.equal((await h.loopOf('F-231')).state, 'soft_closed')

  const replay = await h.run(h.attention.tick(at(8, 20)))
  assert.equal((await h.loopOf('F-230')).state, 'open', 'the next poll still reads the old merge and cannot re-close it')
  assert.deepEqual(replay.outcomes.filter((o) => o.loopId === reverted.id), [])
})

test('fulfillment: only the loop\'s own defining result counts, and two results resolved in one tick are both delivered', async (context) => {
  const h = await createHarness(context, focusOf(
    item('F-240', 'v3 发布到生产', 'org/app#240', '- 来由：上线了叫我\n'),
    item('F-241', 'CI 通过', 'gh:ci:org/app#241', '- 来由：CI 过了叫我\n'),
    item('F-242', 'CI 通过', 'gh:ci:org/app#242', '- 来由：CI 过了叫我\n'),
  ))
  await h.run(h.attention.tick(at(8, 10)))
  await h.run(h.attention.ingestSignals([
    { objectKey: 'org/app#240', probe: 'gh_pr', level: 3, verdict: 'done', summary: '#240 已合入', actor: 'teammate' },
  ], at(8, 10, 1)))
  h.github.checks.set('org/app#241', [{ conclusion: 'SUCCESS' }])
  h.github.checks.set('org/app#242', [{ conclusion: 'SUCCESS' }])
  await h.run(h.attention.tick(at(8, 10, 10)))
  const both = await h.run(h.attention.tick(at(8, 10, 20)))
  assert.ok(both.moments.includes('fire'))
  const told = async () => (await Promise.all(['F-241', 'F-242'].map(h.loopOf))).filter((loop) => loop.state === 'soft_closed').length
  assert.equal(await told(), 1, 'one card per breakpoint')
  const next = await h.run(h.attention.tick(at(8, 10, 21)))
  assert.ok(next.moments.includes('fire'), 'the second pending result fires on the next tick without new evidence')
  assert.equal(await told(), 2)
  const release = await h.loopOf('F-240')
  assert.equal(release.state, 'open', 'a merged PR linked to a release item is progress, not the promised result')
  const cards = await h.sql<{ loopId: string }>(`SELECT loop_id AS loopId FROM touches WHERE posture = 'card' AND moment = 'fire' ORDER BY at`)
  assert.deepEqual(cards.map(({ loopId }) => loopId).sort(), [(await h.loopOf('F-241')).id, (await h.loopOf('F-242')).id].sort())
})

test('fulfillment: a queued result withdrawn by newer counter-evidence neither fires nor closes', async (context) => {
  const h = await createHarness(context, focusOf(
    item('F-243', 'CI 通过', 'gh:ci:org/app#243', '- 来由：CI 过了叫我\n'),
    item('F-244', 'CI 通过', 'gh:ci:org/app#244', '- 来由：CI 过了叫我\n'),
  ))
  await h.run(h.attention.tick(at(8, 10)))
  h.github.checks.set('org/app#243', [{ conclusion: 'SUCCESS' }])
  h.github.checks.set('org/app#244', [{ conclusion: 'SUCCESS' }])
  await h.run(h.attention.tick(at(8, 10, 10)))
  assert.ok((await h.run(h.attention.tick(at(8, 10, 20)))).moments.includes('fire'))
  const loops = await Promise.all(['F-243', 'F-244'].map(h.loopOf))
  const queued = loops.find((loop) => loop.state === 'open')!
  assert.equal(loops.filter((loop) => loop.state === 'soft_closed').length, 1)

  h.github.checks.set(queued.objectKeys[0]!.replace('gh:ci:', ''), [{ conclusion: 'FAILURE' }])
  const next = await h.run(h.attention.tick(at(8, 10, 26)))
  assert.ok(!next.moments.includes('fire'), 'the red CI withdraws the queued result')
  assert.equal((await h.loopOf(queued.sourceKey!.slice(6))).state, 'open')
  assert.deepEqual(await h.sql(`SELECT COUNT(*) AS n FROM touches WHERE loop_id = ? AND posture = 'card'`, queued.id), [{ n: 0 }])
})

test('nights pause routine polling but not first runs or items that cannot wait', async (context) => {
  const h = await createHarness(context, focusOf(
    item('F-260', 'PR 合并', 'org/app#260'),
    item('F-261', 'PR 合并', 'org/app#261', `- 截止时间：${iso(8, 15)}\n`),
    '### [F-262] 回复合同续签\n- 在等谁：用户\n- 怎么算结束：你给出答复\n- 关联对象：DEMO-62\n', '### [F-264] 回家修水管\n- 在等谁：用户\n- 怎么算结束：你修好\n',
  ))
  await h.run(h.attention.tick(at(7, 10)))
  await h.exec((db) => db.prepare(`INSERT INTO loops (id, source_key, title, court, close_by, probe_kind, probe_args_json, probe_status, lane, created_at, updated_at)
    VALUES ('loop_263', 'focus:F-263', '事项 F-263', 'them', 'evidence', 'gh_pr', ?, 'pending', 'work', ?, ?)`)
    .run(JSON.stringify({ repo: 'org/app', number: 263 }), iso(7, 23, 30), iso(7, 23, 30)))
  const callsBefore = h.github.calls.length
  await h.run(h.attention.verifyDue(at(7, 23, 30)))
  const polled = h.github.calls.slice(callsBefore).map((call) => /number=(\d+)$/.exec(call)?.[1]).sort()
  assert.deepEqual(polled, ['261', '263'], 'at night only the item due before next arrival and the first run go out')

})

test('Jira credentials come only from the active connector registry, honouring enabled, never from a stale legacy file', async (context) => {
  const fetches: string[] = []
  const h = await createHarness(context, focusOf(item('F-270', '工单完成', 'DEMO-7')), {
    fetchJson: async (url) => {
      fetches.push(url)
      return { fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } }
    },
  })
  await mkdir(join(h.stateDir, 'connectors'), { recursive: true })
  await writeFile(join(h.stateDir, 'connectors', 'config.json'),
    JSON.stringify({ jira: { enabled: true, baseUrl: 'https://stale.example.net', email: 'old@example.com', apiToken: 'stale' } }))
  await h.run(h.attention.tick(at(8, 10)))
  assert.equal(fetches.length, 0, 'a disabled registry connector means unconfigured, whatever the legacy file says')
  assert.deepEqual([(await h.loopOf('F-270')).closeBy, (await h.loopOf('F-270')).probeKind], ['you', null])

  const ambient = await h.runtime.runPromise(AmbientContextService)
  await ambient.connectorRegistry.updateConfig('jira', {
    enabled: true, config: { baseUrl: 'https://demo.example.net', email: 'me@example.com', apiToken: 'live' },
  })
  const { loop } = await h.run(h.attention.capture({ title: '跟进工单', probe: { kind: 'jira', args: { key: 'DEMO-8' } } }, at(8, 11)))
  assert.ok(fetches.includes('https://demo.example.net/rest/api/3/issue/DEMO-8?fields=status,assignee,updated,summary'))
  assert.ok(fetches.every((url) => url.startsWith('https://demo.example.net/')))
  assert.equal(loop.probeStatus, 'ok')
})

test('audit: a presumed close is not a silent close, and report rows keep what was true when they happened', async (context) => {
  const h = await createHarness(context, focusOf(item('F-280', 'PR 合并', 'org/app#280'), item('F-281', 'PR 合并', 'org/app#281')))
  h.github.prs.set('org/app#280', merged())
  await h.run(h.attention.tick(at(8, 10)))
  await h.exec((db) => db.prepare("UPDATE loops SET title = '改过名的事项' WHERE source_key = 'focus:F-280'").run())
  await h.run(h.attention.tick(at(8, 11)))
  const closed = await h.loopOf('F-280')
  assert.equal(closed.title, '改过名的事项')
  await h.run(h.attention.undoClose(closed.id, at(8, 12)))
  h.github.prs.set('org/app#281', merged())
  await h.run(h.attention.verifyDue(at(8, 14)))
  assert.equal((await h.loopOf('F-281')).state, 'presumed_done')

  const report = await h.api<AttentionLogs>('/attention/logs')
  assert.deepEqual(report.items.filter(({ kind }) => kind === 'completed').map(({ title }) => title), ['事项 F-280'])
  assert.deepEqual(await h.sql(`SELECT posture, reason_codes_json AS codes FROM touches WHERE loop_id = ?`, (await h.loopOf('F-281')).id),
    [{ posture: 'quiet', codes: '["circuit_open"]' }])
})

test('scope disposal cancels in-flight probe IO instead of leaking it', async (context) => {
  const h = await createHarness(context, focusOf(item('F-290', 'PR 合并', 'org/app#290')))
  h.github.hanging.add('org/app#290')
  const timedOut = await h.run(h.attention.tick(at(8, 10)).pipe(Effect.timeoutOption('200 millis')))
  assert.equal(timedOut._tag, 'None')
  assert.deepEqual(h.github.aborted, ['org/app#290'], 'the hung gh call received the abort')
  h.github.hanging.delete('org/app#290')
  await h.run(h.attention.tick(at(8, 10, 1)))
  assert.equal((await h.loopOf('F-290')).probeStatus, 'ok', 'the engine keeps working after the cancelled run')
})

test('scope disposal also aborts an in-flight file probe read', async (context) => {
  const aborted: string[] = []
  const h = await createHarness(context, focusOf(), {
    readFile: (path, signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => {
      aborted.push(path)
      reject(new Error('aborted'))
    })),
  })
  await h.exec((db) => db.prepare(`INSERT INTO loops (id, title, close_by, probe_kind, probe_args_json, probe_status, next_verify_at, created_at, updated_at)
    VALUES ('loop-file', '等报告生成', 'evidence', 'file', '{"kind":"file","path":"/tmp/report.txt"}', 'ok', ?, ?, ?)`).run(iso(8, 9), iso(8, 9), iso(8, 9)))
  const timedOut = await h.run(h.attention.verifyDue(at(8, 10)).pipe(Effect.timeoutOption('200 millis')))
  assert.equal(timedOut._tag, 'None')
  assert.deepEqual(aborted, ['/tmp/report.txt'])
})

test('CI rerun on the same commit: each run is its own state, so a green rerun after a red one closes again after two reads of it', async (context) => {
  const h = await createHarness(context, focusOf(item('F-226', 'CI 通过', 'gh:ci:org/app#226')))
  const run = (id: number, conclusion: string, minute: number) => [{
    name: 'build', conclusion, completedAt: iso(8, 9, minute), detailsUrl: `https://github.com/org/app/actions/runs/${id}`,
  }]
  const stateAt = async (minute: number) => {
    await h.run(h.attention.verifyDue(at(8, 10, minute)))
    return (await h.loopOf('F-226')).state
  }
  await h.run(h.attention.tick(at(8, 10)))
  h.github.checks.set('org/app#226', run(1, 'SUCCESS', 1))
  assert.equal(await stateAt(10), 'open')
  assert.equal(await stateAt(20), 'presumed_done', 'two reads of one green run agree')
  h.github.checks.set('org/app#226', run(2, 'FAILURE', 2))
  assert.equal(await stateAt(30), 'open')
  h.github.checks.set('org/app#226', run(3, 'SUCCESS', 3))
  assert.equal(await stateAt(40), 'open', 'the rerun needs its own second read')
  assert.equal(await stateAt(50), 'presumed_done', 'a fresh green rerun is not a replay of the disputed run')
})

test('local signals from the real GitHub producer: a merged revert PR reaches the cold index and reopens, an open or draft one only notes', async (context) => {
  const ghArgs: string[][] = []
  const builtin = createGithubBuiltinConnectorPlugin({
    runner: { run: (request) => Effect.sync(() => {
      ghArgs.push([...request.args])
      return { stdout: JSON.stringify([
        { number: 233, title: 'Revert "fix login" (#232)', url: 'https://github.com/org/app/pull/233', updatedAt: iso(8, 10, 40), mergedAt: iso(8, 10, 40), isDraft: false, state: 'MERGED' },
      ]), stderr: '' }
    }) },
  })
  const listMerged = (builtin.createReadOnlyClient!({} as never) as unknown as GithubReadOnlyNativeClient).listMergedPullRequests!
  assert.equal((await listMerged('org/app')).length, 1)
  assert.deepEqual(ghArgs, [['pr', 'list', '--repo', 'org/app', '--state', 'merged', '--limit', '20', '--json', 'number,title,url,updatedAt,mergedAt,isDraft,state,body']],
    'the merged listing passes the read-only gh guard')

  const h = await createHarness(context, focusOf(item('F-232', 'PR 合并', 'org/app#232')))
  h.github.prs.set('org/app#232', merged())
  await h.run(h.attention.tick(at(8, 10)))
  assert.equal((await h.loopOf('F-232')).state, 'soft_closed')

  const revert = (number: number, isDraft: boolean, minute: number) => ({
    number, title: 'Revert "fix login" (#232)', url: `https://github.com/org/app/pull/${number}`, updatedAt: iso(8, 10, minute),
    isDraft, reviewDecision: null, ci: 'passing', reviewers: [],
  })
  let open = [revert(233, false, 20), revert(234, true, 21)]
  let mergedList: Awaited<ReturnType<typeof listMerged>> = []
  let native: Partial<GithubReadOnlyNativeClient> = {
    listOpenPullRequests: async () => open, listMergedPullRequests: async () => { throw new Error('gh pr list failed') },
  }
  const sensor = createGithubPrsSensorPlugin()
  const poll = async (cursor: SensorPollCtx['cursor'], baselineEstablished: boolean, now: Date) => {
    const result = await sensor.poll!({
      sensorId: 'github-prs' as SensorPollCtx['sensorId'], config: { repositories: ['org/app'] }, cursor, baselineEstablished,
      connector: { native } as unknown as SensorPollCtx['connector'], signal: new AbortController().signal, now,
    })
    const fragments: NewAmbientFragmentInput[] = (result.fragments ?? []).map((fragment) => ({ ...fragment, source: fragment.source ?? 'github' }))
    return { ...result, fragments }
  }

  assert.equal((await poll({}, false, at(8, 10, 25))).fragments.length, 2, 'a failed merged listing does not cost the open-PR feed')
  native = { ...native, listMergedPullRequests: async () => mergedList }
  const first = await poll({}, false, at(8, 10, 25))
  await h.ingest(first.fragments, at(8, 10, 25))
  await h.run(h.attention.tick(at(8, 10, 30)))
  assert.equal((await h.loopOf('F-232')).state, 'soft_closed', 'an open or draft revert PR is only a proposal')

  open = [revert(234, true, 21)]
  mergedList = await listMerged('org/app')
  const second = await poll(first.nextCursor, true, at(8, 10, 45))
  assert.deepEqual(second.events, [], 'a merged PR is not a proactive change of its own')
  assert.deepEqual(second.fragments.map((fragment) => [fragment.threadId, (fragment.metadata as { state?: string }).state]), [['github:org/app#233', 'MERGED']])
  assert.equal((await poll(second.nextCursor, true, at(8, 10, 46))).fragments.length, 0, 'each merge is indexed once')
  await h.ingest(second.fragments, at(8, 10, 45))
  const result = await h.run(h.attention.tick(at(8, 10, 50)))
  const reverted = await h.loopOf('F-232')
  assert.deepEqual([reverted.state, result.outcomes.find((o) => o.loopId === reverted.id)?.reason], ['open', 'reopened'])
  assert.match(reverted.closeNote ?? '', /org\/app#232 已被 revert），已恢复跟进/)
})

test('revert classification: only a PR whose title leads with the revert, or GitHub\'s own Reverts line, names what it reverts', () => {
  const reverts = (title: string, body = '') => fragmentSignals({
    rowid: 1, id: 'frag', source: 'github', thread_id: 'github:org/app#240', sender: 'GitHub', timestamp: iso(8, 10), content_hash: 'h',
    content: [title, body, '已合入 · https://github.com/org/app/pull/240'].filter(Boolean).join('\n'), workspace_hint: 'org/app',
    metadata_json: JSON.stringify({ number: 240, title, state: 'MERGED', merged: true, isDraft: false }),
  }).filter((signal) => signal.verdict === 'reopened').map((signal) => [signal.objectKey, signal.level])
  for (const title of ['Prevent reverting #232', 'Do not revert #232', 'Fix bug after revert of #232', 'Add a revert button (#232)', '修复回滚 #232 之后的问题']) {
    assert.deepEqual(reverts(title), [], title)
  }
  for (const title of ['Revert "fix login" (#232)', 'Revert #232', 'revert: org/app#232', '[hotfix] Revert #232', '回滚 #232', '撤回合并 #232']) {
    assert.deepEqual(reverts(title), [['gh:pr:org/app#232', 2]], title)
  }
  assert.deepEqual(reverts('Revert "fix login"', 'Reverts org/app#232'), [['gh:pr:org/app#232', 2]], 'the GitHub revert button names its target in the body')
  assert.deepEqual(reverts('Revert "Fix logging (#231)"', 'Reverts org/app#232'), [['gh:pr:org/app#232', 2]],
    'a ref quoted from the reverted title is not a target when GitHub names one')
  assert.deepEqual(reverts('Bump deps', 'Reverts org/app#232'), [], 'the body line alone does not make a PR a revert')
  assert.deepEqual(reverts('Revert "fix login"', 'This reverts a change, see #231 and #232'), [], 'free prose in the body names nothing')
})

test('an already reverted PR never closes on its first probe, whether the revert lands in the same tick or was indexed before the item existed', async (context) => {
  const h = await createHarness(context, focusOf(item('F-235', 'PR 合并', 'org/app#235')))
  for (const number of [235, 236, 237]) h.github.prs.set(`org/app#${number}`, merged())
  const revertOf = (target: number, number: number, minute: number) => processGithubPrsPoll({
    prsByRepo: [], previousCursor: {}, initialized: true,
    mergedPrsByRepo: [{ repo: 'org/app', prs: [{
      number, title: 'Revert "fix login"', body: `Reverts org/app#${target}`, url: `https://github.com/org/app/pull/${number}`,
      updatedAt: iso(8, 9, minute), mergedAt: iso(8, 9, minute),
    }] }],
  }).fragments!

  await h.ingest(revertOf(235, 245, 30), at(8, 9, 30))
  await h.run(h.attention.tick(at(8, 10)))
  const first = await h.loopOf('F-235')
  assert.deepEqual([first.state, first.probeStatus], ['open', 'ok'], 'the first MERGED read of a reverted PR does not close it')
  await h.run(h.attention.verifyDue(at(8, 10, 30)))
  assert.equal((await h.loopOf('F-235')).state, 'open', 'nor does any later one')

  await h.ingest(revertOf(236, 246, 40), at(8, 10, 31))
  await h.run(h.attention.tick(at(8, 10, 32)))
  const capture = (number: number) => h.run(h.attention.capture({ title: `跟进 ${number}`, probe: { kind: 'gh_pr', args: { repo: 'org/app', number } } }, at(8, 11)))
  assert.deepEqual([(await capture(236)).loop.state, (await capture(237)).loop.state], ['open', 'soft_closed'],
    'a revert indexed before the item was added still holds, while an untouched merge closes as usual')
})

test('GitHub sensor: slow or failing merged listings are dropped within one short budget across repos and never cost the open-PR feed', async () => {
  const repositories = ['org/a', 'org/b', 'org/c']
  const native: Partial<GithubReadOnlyNativeClient> = {
    listOpenPullRequests: async (repo) => [{
      number: 1, title: `${repo} 改动`, url: `https://github.com/${repo}/pull/1`, updatedAt: iso(8, 10), isDraft: false,
      reviewDecision: null, ci: 'passing', reviewers: [],
    }],
    listMergedPullRequests: (repo) => repo === 'org/a'
      ? Promise.resolve([{ number: 2, title: 'Bump deps', url: 'https://github.com/org/a/pull/2', updatedAt: iso(8, 9), mergedAt: iso(8, 9) }])
      : repo === 'org/b' ? new Promise(() => {}) : Promise.reject(new Error('gh pr list failed')),
  }
  const started = Date.now()
  const result = await createGithubPrsSensorPlugin({ mergedListBudgetMs: 100 }).poll!({
    sensorId: 'github-prs' as SensorPollCtx['sensorId'], config: { repositories }, baselineEstablished: true,
    cursor: { mergedPullRequests: { 'org/b#9': iso(8, 8) } },
    connector: { native } as unknown as SensorPollCtx['connector'], signal: new AbortController().signal, now: at(8, 10),
  })
  assert.ok(Date.now() - started < 1_000, 'one shared budget, not one per repo')
  assert.deepEqual((result.fragments ?? []).map((fragment) => fragment.threadId).sort(),
    ['github:org/a#1', 'github:org/a#2', 'github:org/b#1', 'github:org/c#1'])
  assert.deepEqual(result.nextCursor.mergedPullRequests, { 'org/a#2': iso(8, 9), 'org/b#9': iso(8, 8) },
    'a repo that did not answer keeps its cursor for the next poll')
})

test('a ref quoted in a revert title neither reopens nor blocks that PR when GitHub\'s Reverts line names another', async (context) => {
  const h = await createHarness(context, focusOf(item('F-238', 'PR 合并', 'org/app#238'), item('F-239', 'PR 合并', 'org/app#239')))
  for (const number of [238, 239]) h.github.prs.set(`org/app#${number}`, merged())
  await h.ingest(processGithubPrsPoll({
    prsByRepo: [], previousCursor: {}, initialized: true,
    mergedPrsByRepo: [{ repo: 'org/app', prs: [{
      number: 248, title: 'Revert "Fix logging (#238)"', body: 'Reverts org/app#239', url: 'https://github.com/org/app/pull/248',
      updatedAt: iso(8, 9, 30), mergedAt: iso(8, 9, 30),
    }] }],
  }).fragments!, at(8, 9, 30))
  await h.run(h.attention.tick(at(8, 10)))
  assert.deepEqual([(await h.loopOf('F-238')).state, (await h.loopOf('F-239')).state], ['soft_closed', 'open'],
    'the first probe closes the quoted PR and holds the one GitHub says was reverted')
})

const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('GitHub sensor: the merged budget runs from the poll\'s start, so slow open listings get nothing added, and an open-listing failure stops merged polling cleanly', async () => {
  const openPr = (repo: string) => ({
    number: 1, title: `${repo} 改动`, url: `https://github.com/${repo}/pull/1`, updatedAt: iso(8, 10), isDraft: false,
    reviewDecision: null, ci: 'passing', reviewers: [],
  })
  let openDoneAt = 0
  const poll = (native: Partial<GithubReadOnlyNativeClient>, mergedListBudgetMs: number) => createGithubPrsSensorPlugin({ mergedListBudgetMs }).poll!({
    sensorId: 'github-prs' as SensorPollCtx['sensorId'], config: { repositories: ['org/a', 'org/b'] }, baselineEstablished: true, cursor: {},
    connector: { native } as unknown as SensorPollCtx['connector'], signal: new AbortController().signal, now: at(8, 10),
  })
  const hanging = () => new Promise<never>(() => {})

  const before = timeouts()
  const slow = await poll({
    listOpenPullRequests: async (repo) => { await sleep(150); openDoneAt = Date.now(); return [openPr(repo)] },
    listMergedPullRequests: hanging,
  }, 200)
  assert.ok(Date.now() - openDoneAt < 60, `nothing waited after the open listings (${Date.now() - openDoneAt}ms)`)
  assert.deepEqual((slow.fragments ?? []).map((fragment) => fragment.threadId), ['github:org/a#1', 'github:org/b#1'])
  assert.equal(timeouts(), before, 'no budget timer outlives the poll')

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const started = Date.now()
    await assert.rejects(poll({
      listOpenPullRequests: async (repo) => { if (repo === 'org/b') throw new Error('gh api failed'); return [openPr(repo)] },
      listMergedPullRequests: hanging,
    }, 10_000), /gh api failed/)
    assert.ok(Date.now() - started < 1_000, 'the failure is not held back by the merged budget')
    await sleep(20)
    assert.equal(timeouts(), before, 'the merged budget timer was cleared')
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('a Reverts line is read from the full body: cut at the excerpt edge or past it, it still names only its own PR', () => {
  const reverted = (body: string) => {
    const [fragment] = processGithubPrsPoll({
      prsByRepo: [], previousCursor: {}, initialized: true,
      mergedPrsByRepo: [{ repo: 'org/app', prs: [{
        number: 248, title: 'Revert "Fix logging (#231)"', body, url: 'https://github.com/org/app/pull/248', updatedAt: iso(8, 9), mergedAt: iso(8, 9),
      }] }],
    }).fragments!
    const targets = fragmentSignals({
      rowid: 1, id: 'frag', source: 'github', thread_id: fragment!.threadId, sender: fragment!.sender, timestamp: fragment!.timestamp,
      content: fragment!.content, content_hash: 'h', workspace_hint: 'org/app', metadata_json: JSON.stringify(fragment!.metadata),
    }).filter((signal) => signal.verdict === 'reopened').map((signal) => signal.objectKey)
    return { targets, content: fragment!.content }
  }
  const straddling = reverted(`${'x'.repeat(481)}\nReverts org/app#232`)
  assert.ok(`${'x'.repeat(481)}\nReverts org/app#232`.slice(0, 500).endsWith('org/app#23'), 'the line straddles the excerpt edge')
  assert.deepEqual(straddling.targets, ['gh:pr:org/app#232'])
  assert.doesNotMatch(straddling.content, /#23\b/, 'the excerpt keeps whole lines only')
  assert.deepEqual(reverted(`${'long context line\n'.repeat(50)}Reverts org/app#232`).targets, ['gh:pr:org/app#232'],
    'past the excerpt the quoted title ref still does not stand in')
  assert.deepEqual(reverted('No body lines here').targets, ['gh:pr:org/app#231'], 'without a Reverts line the title names the target')
})

test('GitHub reads are cancelled, not just abandoned: an open-listing failure, a poll abort or the merged budget kill in-flight gh calls', async () => {
  const openPr = (repo: string) => ({
    number: 1, title: `${repo} 改动`, url: `https://github.com/${repo}/pull/1`, updatedAt: iso(8, 10), isDraft: false,
    reviewDecision: null, ci: 'passing', reviewers: [],
  })
  const untilAborted = (signal: AbortSignal | undefined) => new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const poll = (native: Partial<GithubReadOnlyNativeClient>, signal: AbortSignal, mergedListBudgetMs = 10_000) =>
    createGithubPrsSensorPlugin({ mergedListBudgetMs }).poll!({
      sensorId: 'github-prs' as SensorPollCtx['sensorId'], config: { repositories: ['org/a', 'org/b'] }, baselineEstablished: true, cursor: {},
      connector: { native } as unknown as SensorPollCtx['connector'], signal, now: at(8, 10),
    })
  const merged: AbortSignal[] = []
  const recordMerged = (_repo: string, signal?: AbortSignal) => { merged.push(signal!); return untilAborted(signal) }

  await assert.rejects(poll({
    listOpenPullRequests: async (repo) => { if (repo === 'org/b') throw new Error('gh api failed'); return [openPr(repo)] },
    listMergedPullRequests: recordMerged,
  }, new AbortController().signal), /gh api failed/)
  assert.deepEqual(merged.map((signal) => signal.aborted), [true, true], 'an open-listing failure cancels the merged reads')

  merged.length = 0
  const stopPoll = new AbortController()
  let openSignal: AbortSignal | undefined
  const aborting = poll({
    listOpenPullRequests: (_repo, signal) => { openSignal = signal; return untilAborted(signal) },
    listMergedPullRequests: recordMerged,
  }, stopPoll.signal)
  await sleep(20)
  stopPoll.abort()
  await assert.rejects(aborting, /aborted/)
  assert.deepEqual([openSignal?.aborted, ...merged.map((signal) => signal.aborted)], [true, true, true], 'a poll abort cancels every read')

  merged.length = 0
  const expired = await poll({ listOpenPullRequests: async (repo) => [openPr(repo)], listMergedPullRequests: recordMerged }, new AbortController().signal, 50)
  assert.deepEqual(merged.map((signal) => signal.aborted), [true, true], 'the merged budget cancels slow merged reads')
  assert.deepEqual((expired.fragments ?? []).map((fragment) => fragment.threadId), ['github:org/a#1', 'github:org/b#1'], 'and keeps the open PRs')

  let started = 0
  let interrupted = 0
  const client = createGithubBuiltinConnectorPlugin({
    runner: { run: () => Effect.sync(() => { started++ }).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => Effect.sync(() => { interrupted++ }))) },
  }).createReadOnlyClient!({} as never) as unknown as GithubReadOnlyNativeClient
  const cancel = new AbortController()
  const reads = [client.listOpenPullRequests('org/app', cancel.signal), client.listMergedPullRequests!('org/app', cancel.signal)]
  await sleep(20)
  cancel.abort()
  for (const read of reads) await assert.rejects(read)
  assert.deepEqual([started, interrupted], [2, 2], 'aborting interrupts the running gh command')
  await assert.rejects(client.listMergedPullRequests!('org/app', cancel.signal))
  assert.equal(started, 2, 'an already aborted read never spawns gh')
})
