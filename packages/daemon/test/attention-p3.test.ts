import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type {
  AttentionCardRef, AttentionConfig, AttentionExplanation, AttentionHabitsResult, AttentionLedger, AttentionOnboarding,
} from '@damiao/contracts'
import type { ProbeCommand } from '../src/contexts/attention/probes/index.js'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { at, createAttentionHarness, insertUserMessage, iso, seedRecordedAttentionCard } from './fixtures/attention-harness.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
interface MessageRow { readonly id: string; readonly role: string; readonly content: string; readonly refs: string }
interface TouchRow { readonly posture: string; readonly codes: string; readonly tokens: number; readonly meta: string; readonly moment: string | null }

const messages = (h: Harness) => h.sql<MessageRow>('SELECT id, role, content, refs_json AS refs FROM messages ORDER BY seq')
const cardsIn = (rows: readonly MessageRow[]) => rows.flatMap((row) => (JSON.parse(row.refs) as { kind: string }[])
  .filter((ref): ref is AttentionCardRef => ref.kind === 'attention_card').map((ref) => ({ ...ref, content: row.content, messageId: row.id })))
const touch = async (h: Harness, id: string | null) => (await h.sql<TouchRow>(
  'SELECT posture, reason_codes_json AS codes, tokens, meta_json AS meta, moment FROM touches WHERE id = ?', id))[0]!

/** A capture that is due soon enough to be eligible at once. */
const yours = (h: Harness, title: string, now: Date, extra: Record<string, unknown> = {}) =>
  h.run(h.attention.capture({ title, court: 'you', ...extra }, now))

async function waitFor<T>(probe: () => Promise<T | undefined | null | false>, label: string): Promise<T> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// --- wrap --------------------------------------------------------------------------------------------------------

test('wrap: the 0-token receipt panel refreshes in the wrap window or on a goodbye; on Friday it promises the open work items for Monday; only an expiring item gives a card', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  // Friday, December 11th.
  await h.run(h.attention.tick(at(11, 9)))
  await yours(h, '整理发布清单', at(11, 9, 1), { lane: 'work' })
  await yours(h, '回复报价', at(11, 9, 2), { lane: 'work' })
  h.github.prs.set('org/app#60', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  await h.run(h.attention.capture({ title: '等 org/app#60 合入', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 60 } } }, at(11, 9, 3)))

  const before = await h.run(h.attention.ledger(at(11, 15)))
  assert.equal(before.wrap.active, false)
  await h.exec((db) => insertUserMessage(db, '今天先这样，下班了', iso(11, 16)))
  await h.run(h.attention.tick(at(11, 16, 1)))
  const wrap = (await h.run(h.attention.ledger(at(11, 16, 2)))).wrap
  assert.equal(wrap.active, true, 'a goodbye opens the wrap receipt')
  assert.deepEqual([wrap.captured, wrap.autoClosed], [3, 1])
  assert.equal(wrap.fridayPromise?.count, 2)
  assert.match(wrap.line, /今天新增 3 件、自动完成 1 件；明早暂时没有急着处理的事。工作上的这 2 件周一再提醒你。/)
  assert.equal(cardsIn(await messages(h)).length, 0, 'nothing urgent: no card, only the panel')
  assert.equal(h.llmCalls(), 0)

  // An irreversible item that would expire before Monday's arrival is the only thing that gives a card at wrap.
  await yours(h, '续签证书', at(11, 16, 3), { dueAt: iso(12, 6), irreversible: true })
  await h.run(h.attention.tick(at(11, 18, 5)))
  assert.deepEqual(cardsIn(await messages(h)).map(({ moment }) => moment), ['fire'])
  assert.match(cardsIn(await messages(h))[0]!.content, /续签证书/)
})

// --- Day-1 invite and the git-log bootstrap ---------------------------------------------------------------------

function fakeGit(repo: string, branchAt: string) {
  const calls: string[] = []
  const run: ProbeCommand = async (command, args) => {
    calls.push([command, ...args].join(' '))
    if (command !== 'git' || args[1] !== repo) return { stdout: '', exitCode: 128 }
    const sub = args.slice(2)
    if (sub[0] === 'config' && sub[1] === 'user.email') return { stdout: 'me@example.com\n', exitCode: 0 }
    if (sub[0] === 'for-each-ref' && sub.includes('refs/heads/')) {
      return { stdout: `main\t${branchAt}\tme@example.com\nfeat/login\t${branchAt}\tme@example.com\nold\t2026-10-01T10:00:00+08:00\tme@example.com\n`, exitCode: 0 }
    }
    if (sub[0] === 'for-each-ref') return { stdout: 'abc refs/heads/main\n', exitCode: 0 }
    if (sub[0] === 'symbolic-ref') return { stdout: '', exitCode: 1 }
    if (sub[0] === 'rev-parse') return { stdout: 'abc\n', exitCode: 0 }
    if (sub[0] === 'merge-base') return { stdout: '', exitCode: 1 }
    if (sub[0] === 'log') {
      const lines: string[] = []
      for (let offset = 1; offset <= 22; offset++) {
        const date = new Date(branchAt)
        date.setDate(date.getDate() - offset)
        if (date.getDay() === 0 || date.getDay() === 6) continue
        const commitAt = (hour: number, minute: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute).toISOString()
        lines.push(`${commitAt(9, 40)}\tme@example.com`, `${commitAt(18, 30)}\tme@example.com`)
      }
      return { stdout: lines.join('\n'), exitCode: 0 }
    }
    return { stdout: '', exitCode: 0 }
  }
  return { run, calls }
}

test('Day-1: nothing is scanned before consent; on yes a 0-token local scan offers at most 3 recent items to tick and seeds the work hours from 60 days of git log', async (context) => {
  let git: ReturnType<typeof fakeGit> | undefined
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    probes: { run: (command, args, options) => git!.run(command, args, options) },
  })
  const repo = join(h.home, 'code', 'app')
  await mkdir(join(repo, '.git'), { recursive: true })
  git = fakeGit(repo, new Date(Date.now() - 3_600_000).toISOString())
  await h.run(h.attention.tick(at(8, 9)))

  let ledger = await h.api<AttentionLedger>('/attention/ledger')
  assert.deepEqual([ledger.onboarding.status, ledger.onboarding.candidates], ['pending', []])
  assert.equal(git.calls.filter((call) => call.includes('for-each-ref --sort') || call.includes(' log ')).length, 0, 'no scan before consent')
  await h.send('POST', '/attention/onboarding', { consent: 'yes' }, 400)
  await h.send('POST', '/attention/onboarding', { consent: true }, 401, false)

  const scanned = await h.send<AttentionOnboarding>('POST', '/attention/onboarding', { consent: true })
  assert.equal(scanned.status, 'scanned')
  assert.ok(scanned.candidates.length >= 1 && scanned.candidates.length <= 3)
  assert.deepEqual(scanned.candidates.map(({ kind, title }) => [kind, title]), [['branch', '收尾分支 feat/login（app）']], 'stale and merged branches are left out')
  assert.equal(h.llmCalls(), 0, 'the scan costs 0 tokens')
  assert.equal(git.calls.filter((call) => call.startsWith('gh ')).length, 0, 'the scan never reaches the network')

  // The work hours come from the commit log and show up in the habits notebook.
  const config = await h.api<AttentionConfig>('/attention/config')
  assert.deepEqual([config.arrivalHour, config.wrapHour], [9, 18])
  ledger = await h.api<AttentionLedger>('/attention/ledger')
  assert.ok(ledger.habits.some(({ key, hour, pinned }) => key === 'window:arrival' && hour === 9 && !pinned))

  // Confirming captures exactly the ticked items, with a git_ref probe; an unknown id is refused.
  await h.send('POST', '/attention/onboarding/confirm', { candidateIds: ['cand_nope'] }, 400)
  const confirmed = await h.send<AttentionOnboarding>('POST', '/attention/onboarding/confirm', { candidateIds: [scanned.candidates[0]!.id] })
  assert.equal(confirmed.status, 'confirmed')
  const loop = (await h.api<AttentionLedger>('/attention/ledger')).items.find(({ title }) => title === '收尾分支 feat/login（app）')!
  assert.deepEqual([loop.probeKind, loop.closeBy, loop.court, loop.trust], ['git_ref', 'evidence', 'you', 'explicit'])
  // Asking again never rescans.
  const calls = git.calls.length
  assert.equal((await h.send<AttentionOnboarding>('POST', '/attention/onboarding', { consent: true })).status, 'confirmed')
  assert.equal(git.calls.length, calls)
})

test('Day-1: declining is remembered and nothing is read; an empty scan stays honestly quiet with one silent hint and no git history leaves the default hours', async (context) => {
  const calls: string[] = []
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    probes: { run: async (command, args) => { calls.push([command, ...args].join(' ')); return { stdout: '', exitCode: 1 } } },
  })
  await h.run(h.attention.tick(at(8, 9)))
  const declined = await h.send<AttentionOnboarding>('POST', '/attention/onboarding', { consent: false })
  assert.equal(declined.status, 'declined')
  assert.equal(calls.filter((call) => call.startsWith('git -C') || call.startsWith('gh search')).length, 0)
  assert.equal((await h.api<AttentionLedger>('/attention/ledger')).onboarding.status, 'declined')

  // Changing their mind later still works; with no repos and nothing found, one quiet line and no card.
  const empty = await h.send<AttentionOnboarding>('POST', '/attention/onboarding', { consent: true })
  assert.deepEqual([empty.status, empty.candidates.length], ['empty', 0])
  assert.match(empty.hint ?? '', /没找到本地代码仓库/)
  assert.equal(cardsIn(await messages(h)).length, 0, 'zero empty small talk')
  assert.deepEqual((await h.api<AttentionConfig>('/attention/config')).arrivalHour, 10, 'no history, the default hour stays')
})

// --- Habits notebook and the two knobs -------------------------------------------------------------------------

test('habits pin and edit user rules; mute does not swallow promised results', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 9)))
  await h.exec((db) => db.prepare(`INSERT INTO habits (key, sentence, stats_json, pinned, updated_at) VALUES
    ('window:arrival', '你通常 9 点前后开工，到岗问候放在这之后', '{"hour":9,"source":"git_log"}', 0, ?),
    ('rule:test', '一条要删掉的规矩', '{}', 0, ?)`).run(iso(8, 9), iso(8, 9)))

  const edited = await h.send<AttentionHabitsResult>('PATCH', '/attention/habits/window:arrival', { action: 'edit', hour: 8 })
  const arrival = edited.habits.find(({ key }) => key === 'window:arrival')!
  assert.deepEqual([arrival.hour, arrival.pinned, edited.config.arrivalHour], [8, true, 8])
  assert.match(arrival.sentence, /8 点/)
  await h.send('PATCH', '/attention/habits/window:arrival', { action: 'edit', hour: 25 }, 400)
  await h.send('PATCH', '/attention/habits/rule:test', { action: 'edit', hour: 8 }, 400)
  await h.send('PATCH', '/attention/habits/nope:x', { action: 'confirm' }, 404)
  await h.send('PATCH', '/attention/habits/BAD KEY', { action: 'confirm' }, 400)
  await h.send('PATCH', '/attention/habits/rule:test', { action: 'confirm' }, 401, false)
  const removed = await h.send<AttentionHabitsResult>('PATCH', '/attention/habits/rule:test', { action: 'reject' })
  assert.ok(!removed.habits.some(({ key }) => key === 'rule:test'))

  // A pinned window is never overwritten by statistics (the git-log bootstrap).
  const { writeRhythm } = await import('../src/contexts/attention/habits.js')
  await h.exec((db) => writeRhythm(db, { arrivalHour: 11, wrapHour: 20, days: 30 }, at(8, 10)))
  const config = await h.api<AttentionConfig>('/attention/config')
  assert.deepEqual([config.arrivalHour, config.wrapHour], [8, 20], 'the user\'s hour stands; the unpinned wrap hour follows the log')

  const muted = await h.send<AttentionConfig>('PUT', '/attention/config', { mutedUntil: iso(8, 20) })
  assert.equal(muted.mutedUntil, iso(8, 20))
  const result = await h.run(h.attention.capture({
    title: '等 org/app#70 合入后告诉你', court: 'them', fulfillment: true, probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 70 } },
  }, at(8, 12, 1)))
  h.github.prs.set('org/app#70', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  for (const minutes of [6, 12]) await h.run(h.attention.tick(new Date(at(8, 12, 1).getTime() + minutes * 60_000)))
  assert.ok(cardsIn(await messages(h)).some(({ loopId }) => loopId === result.loop.id), 'mute never swallows a promised result')
  assert.equal((await h.send<AttentionConfig>('PUT', '/attention/config', { mutedUntil: null })).mutedUntil, null)
})

test('rules in conversation: "少说点" takes effect in the same turn and is pinned; the tool is only on v2 main turns', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    infer: async (request) => {
      const rule = request.tools.find(({ name }) => name === 'attention_rule')
      if (rule && request.context.message.content.includes('少说点')) {
        await rule.execute({ sentence: '少说点：只提醒确需处理的事项', interruptLevel: 'quiet' })
        return '好，之后少说。'
      }
      return '好的。'
    },
  })
  await h.run(h.attention.tick(at(8, 9)))
  const { message } = await h.send<{ message: { id: string } }>('POST', '/messages', { clientRequestId: crypto.randomUUID(), expectedVersion: 0, content: '少说点' }, 201)
  await waitFor(async () => (await messages(h)).find((row) => row.role === 'assistant' && row.refs.includes(message.id)), 'the reply')
  const config = await h.api<AttentionConfig>('/attention/config')
  assert.equal(config.interruptLevel, 'quiet')
  const habits = (await h.api<AttentionLedger>('/attention/ledger')).habits
  assert.ok(habits.some(({ key, pinned, sentence }) => key.startsWith('rule:') && pinned && sentence.startsWith('少说点')))
  await h.send('POST', '/attention/rules', { sentence: '' }, 400)
  await h.send('POST', '/attention/rules', { sentence: 'x', dailyQuota: 9 }, 400)
  const muted = await h.send<AttentionHabitsResult>('POST', '/attention/rules', { sentence: '今晚别打扰我', muteHours: 3 })
  assert.ok(muted.config.mutedUntil !== null)
})

// --- 2B Proactive Prep --------------------------------------------------------------------------------------------

test('2B prep: read-only talking points for an explicit loop, booked before the call inside both caps, settled after, shown on the card; stops at 70% of the total cap', async (context) => {
  const prompts: string[] = []
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    prepDailyCap: 20_000,
    config: { dailyTokenCap: 100_000 },
    infer: (request) => {
      if (!request.disableAllTools) return '好的。'
      if (request.context.message.content.startsWith('场合=')) return ''
      prompts.push(request.context.message.content)
      assert.equal(request.tools.length, 0, 'prep never mounts a tool')
      return '- 法务第二版改了违约金\n草稿：收到，周三前回复。'
    },
  })
  await h.run(h.attention.tick(at(8, 9)))
  const loop = await yours(h, '回复法务合同意见', at(8, 9, 1), { dueAt: iso(8, 23), irreversible: true })
  await h.run(h.attention.capture({ title: '推断出来的事', court: 'you' }, at(8, 9, 2)))
  await h.exec((db) => db.prepare(`UPDATE loops SET trust = 'inferred', engaged_at = NULL WHERE title = '推断出来的事'`).run())

  const prepId = await h.run(h.attention.prepDue(at(8, 10)))
  assert.ok(prepId)
  const prep = await touch(h, prepId)
  const meta = JSON.parse(prep.meta) as { prep: { status: string; text: string } }
  assert.equal(meta.prep.status, 'ready')
  assert.match(meta.prep.text, /违约金/)
  assert.ok(prep.tokens > 0 && prep.tokens <= 8_000)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0]!, /回复法务合同意见/)
  assert.ok(!prompts[0]!.includes('推断出来的事'), 'inferred loops never get prep')
  const ledger = await h.run(h.attention.ledger(at(8, 10)))
  assert.equal(ledger.budget.prepTokens, prep.tokens)
  assert.equal(ledger.budget.spentTokens, prep.tokens, 'prep counts inside the total cap')
  assert.deepEqual(ledger.preps.map(({ loopId }) => loopId), [loop.loop.id])
  assert.equal(await h.run(h.attention.prepDue(at(8, 10, 5))), null, 'one attempt per loop and day')

  // The card that follows carries the prep for one-click use.
  await h.run(h.attention.tick(at(8, 11), { prep: false }))
  const card = cardsIn(await messages(h)).find(({ loopId }) => loopId === loop.loop.id)!
  assert.match(card.prep ?? '', /草稿：/)

  // Past 70% of the total cap, prep stops at 0 tokens.
  await yours(h, '回复客户邮件', at(8, 11, 1), { dueAt: iso(9, 12) })
  await h.exec((db) => db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, reason_codes_json, tokens, shadow, meta_json)
    VALUES ('touch_spend', ?, NULL, NULL, 'work', 'quiet', '[]', 70000, 0, '{}')`).run(iso(8, 11, 2)))
  assert.equal(await h.run(h.attention.prepDue(at(8, 12))), null)
  assert.equal(prompts.length, 1)
})

test('2B prep: the daily sub-bucket caps it, a failed call keeps its reservation, and a provider that cannot cap its reply gets no prep at all', async (context) => {
  let fail = false
  let caps = true
  const h = await createAttentionHarness(context, '## 在跟的事\n', {
    prepDailyCap: 3_000, capsOutput: () => caps,
    infer: (request) => {
      if (!request.disableAllTools) return '好的。'
      if (fail) throw new Error('model down')
      return '- 要点'
    },
  })
  await h.run(h.attention.tick(at(8, 9)))
  await h.send('PUT', '/attention/config', { prepDailyCap: 30_000 }, 400)
  for (const title of ['甲件', '乙件', '丙件']) await yours(h, title, at(8, 9, 1), { dueAt: iso(9, 9) })

  caps = false
  assert.equal(await h.run(h.attention.prepDue(at(8, 10))), null, 'no enforceable cap, nothing reserved or sent')
  assert.equal(h.requests.filter((request) => request.disableAllTools).length, 0)
  caps = true

  fail = true
  const failed = await touch(h, await h.run(h.attention.prepDue(at(8, 10, 1))))
  assert.equal(JSON.parse(failed.meta).prep.status, 'failed')
  assert.ok(failed.tokens > 0, 'no refund on failure')
  fail = false
  const second = await h.run(h.attention.prepDue(at(8, 10, 2)))
  const third = await h.run(h.attention.prepDue(at(8, 10, 3)))
  const ledger = await h.run(h.attention.ledger(at(8, 10, 4)))
  assert.ok(ledger.budget.prepTokens <= 3_000, 'never past the sub-bucket')
  assert.ok(second === null || third === null, 'the sub-bucket runs out')
})

// --- jira / git_ref / calendar silent close ------------------------------------------------------------------------

test('silent close widens to jira, git_ref and calendar on equivalent E3 evidence; undo trips that probe\'s breaker only; a per-probe switch turns it off; a reverted ref reopens', async (context) => {
  let reverted = false
  const oid = (ref: string) => (ref.replace('^{commit}', '') === 'feat' ? 'a' : 'b').repeat(40)
  const run: ProbeCommand = async (command, args) => {
    if (command !== 'git') return { stdout: '', exitCode: 1 }
    const sub = args.slice(2)
    if (sub[0] === 'rev-parse') return { stdout: `${oid(sub.at(-1)!)}\n`, exitCode: 0 }
    if (sub[0] === 'merge-base') return { stdout: '', exitCode: 0 }
    // The pinned commit (a later read checks it, not the tip) is in the repository.
    if (sub[0] === 'cat-file') return { stdout: '', exitCode: 0 }
    if (sub[0] === 'log' && sub.includes('--merges')) return { stdout: '', exitCode: 0 }
    if (sub[0] === 'log') {
      const target = sub.at(-1)!.split('..')[0]!
      return { stdout: reverted && target === oid('feat') ? `${'c'.repeat(40)}\x1fRevert "feat"\n\nThis reverts commit ${target}.\x1e` : '', exitCode: 0 }
    }
    return { stdout: '', exitCode: 1 }
  }
  const fetchJson = async (url: string) => ({ fields: { status: { name: url.includes('DEMO-2') ? 'In Progress' : 'Done', statusCategory: { key: url.includes('DEMO-2') ? 'indeterminate' : 'done' } } } })
  const h = await createAttentionHarness(context, '## 在跟的事\n', { probes: { run, fetchJson } })
  await writeJira(h)
  await h.run(h.attention.tick(at(8, 9)))

  const jira = await h.run(h.attention.capture({ title: '等 DEMO-1 完成', court: 'them', probe: { kind: 'jira', args: { key: 'DEMO-1' } } }, at(8, 9, 1)))
  const ref = await h.run(h.attention.capture({ title: '等 feat 合入 main', court: 'them', probe: { kind: 'git_ref', args: { repo: '/repo', ref: 'feat', into: 'main' } } }, at(8, 9, 2)))
  const meeting = await h.run(h.attention.capture({ title: '开完周会', court: 'time', probe: { kind: 'calendar', args: { endsAt: iso(8, 8) } } }, at(8, 9, 3)))
  const release = await h.run(h.attention.capture({ title: '发版上线', court: 'them', objects: ['jira:DEMO-1'] }, at(8, 9, 4)))
  assert.deepEqual([jira.loop.state, ref.loop.state, meeting.loop.state], ['soft_closed', 'soft_closed', 'soft_closed'])
  assert.equal(release.loop.state, 'open', 'not semantically equivalent: the release is not the ticket')
  let ledger = await h.api<AttentionLedger>('/attention/ledger')
  assert.deepEqual(ledger.silentClose.map(({ probe, enabled, circuitOpen }) => [probe, enabled, circuitOpen]),
    [['gh_pr', true, false], ['jira', true, false], ['git_ref', true, false], ['calendar', true, false]])

  // Undo trips only the jira breaker; the next jira done stops at presumed_done, a git_ref still closes.
  await h.send('POST', `/attention/loops/${jira.loop.id}/undo-close`, undefined)
  ledger = await h.api<AttentionLedger>('/attention/ledger')
  assert.deepEqual(ledger.silentClose.filter(({ circuitOpen }) => circuitOpen).map(({ probe }) => probe), ['jira'])
  const jira2 = await h.run(h.attention.capture({ title: '等 DEMO-3 完成', court: 'them', probe: { kind: 'jira', args: { key: 'DEMO-3' } } }, at(8, 10)))
  assert.equal(jira2.loop.state, 'presumed_done')
  const ref2 = await h.run(h.attention.capture({ title: '等 fix 合入 main', court: 'them', probe: { kind: 'git_ref', args: { repo: '/repo', ref: 'fix', into: 'main' } } }, at(8, 10, 1)))
  assert.equal(ref2.loop.state, 'soft_closed')

  // The switch turns a probe kind's silent close off without touching the others.
  const config = await h.send<AttentionConfig>('PUT', '/attention/config', { silentProbes: { calendar: false } })
  assert.deepEqual(config.silentProbes, { gh_pr: true, jira: true, git_ref: true, calendar: false })
  const meeting2 = await h.run(h.attention.capture({ title: '开完评审会', court: 'time', probe: { kind: 'calendar', args: { endsAt: iso(8, 9) } } }, at(8, 10, 2)))
  assert.equal(meeting2.loop.state, 'presumed_done')
  assert.ok((await h.api<AttentionExplanation>(`/attention/explain/${meeting2.loop.id}`)).reasonCodes.includes('silent_scope'))

  // Counter-evidence reopens: main now carries a commit that reverts the ref.
  reverted = true
  await h.exec((db) => db.prepare(`UPDATE loops SET next_verify_at = ? WHERE id = ?`).run(iso(8, 10), ref.loop.id))
  await h.run(h.attention.verifyDue(at(8, 11)))
  const reopened = (await h.api<AttentionLedger>('/attention/ledger')).items.find(({ id }) => id === ref.loop.id)!
  assert.equal(reopened.state, 'open')
  assert.match(reopened.closeNote ?? '', /已恢复跟进/)
})

/** Jira credentials come from the active connector registry, as in the daemon. */
async function writeJira(h: Harness) {
  const ambient = await h.runtime.runPromise(AmbientContextService)
  await ambient.connectorRegistry.updateConfig('jira', { enabled: true, config: { baseUrl: 'https://jira.test', email: 'me@test', apiToken: 't' } })
}

test('3A: FOCUS.md stays a read-only projection after settings updates', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n### [F-01] 回复报价\n- 在等谁：用户\n- 怎么算结束：你回复\n')
  await h.run(h.attention.tick(at(8, 9)))
  assert.match(await readFile(join(h.stateDir, 'memory', 'FOCUS.md'), 'utf8'), /^<!-- 只读视图/)
  await h.send('PUT', '/attention/config', { engine: 'legacy' }, 400)
  await h.send('PUT', '/attention/config', { dailyQuota: 4 })
  const projection = await readFile(join(h.stateDir, 'memory', 'FOCUS.md'), 'utf8')
  assert.match(projection, /^<!-- 只读视图/)
  assert.match(projection, /\[F-01\] 回复报价/)
})

test('review regression: defer button schedules exact offered timestamp and rejects expired target time; legacy option still falls back', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 8)))
  const loop1 = await yours(h, '审批采购单', at(8, 8, 1), { lane: 'work' })
  const defer1 = { id: 'defer', label: '今天 10:00', action: 'defer' as const, replyText: null, until: iso(8, 10) }
  const card1Id = await h.exec((db) => seedRecordedAttentionCard(db, loop1.loop.id, at(8, 8, 30), [defer1]))

  // Clicking at 10:01 (after offered 10:00 passed) returns 409 and leaves reaction unset.
  await assert.rejects(
    () => h.run(h.attention.react(card1Id!, { optionId: defer1.id }, at(8, 10, 1))),
    /已经过了/,
  )
  const [card1Row] = await h.sql<{ reaction: string | null }>('SELECT reaction FROM touches WHERE id = ?', card1Id)
  assert.equal(card1Row?.reaction, null)

  // Clicking BEFORE offered time (09:00), even after changing arrivalHour to 11, honors exact 10:00!
  await h.run(h.attention.addRule({ sentence: '每天 11 点开工', arrivalHour: 11 }, at(8, 8, 50)))
  const reacted = await h.run(h.attention.react(card1Id!, { optionId: defer1.id }, at(8, 9, 0)))
  assert.equal(reacted.loop?.surfaceAfter, at(8, 10, 0).toISOString())

  // Legacy option without `until` still falls back to nextArrival cleanly.
  const loop2 = await yours(h, '旧版本卡片测试', at(8, 9, 5), { lane: 'work' })
  const card2Id = await h.exec((db) => seedRecordedAttentionCard(db, loop2.loop.id, at(8, 9, 10), [
    { id: 'defer', label: '稍后再说', action: 'defer', replyText: null },
  ]))
  const legacyReacted = await h.run(h.attention.react(card2Id!, { optionId: 'defer' }, at(8, 9, 15)))
  assert.equal(legacyReacted.loop?.id, loop2.loop.id)
  assert.equal(legacyReacted.loop?.surfaceAfter, at(8, 11, 0).toISOString())
})

test('review regression: exact handle/id/title matching, per-touch reply accounting, monotonic seq cursor, P.S. quote, and legacy whisper upgrade', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 9)))

  const lHandle = await yours(h, '核对接口文档', at(8, 9, 1), { lane: 'work' }) // F-01
  const lId = await yours(h, '验证缓存策略', at(8, 9, 2), { lane: 'work' })
  const lTax = await yours(h, '税', at(8, 9, 3), { lane: 'work' })
  const lOverlapA = await yours(h, '更新上线清单给产品组', at(8, 9, 4), { lane: 'work' })
  const lOverlapB = await yours(h, '核对上线清单的权限', at(8, 9, 5), { lane: 'work' })
  const lEnglish = await yours(h, 'review', at(8, 9, 6), { lane: 'work' })

  await h.exec((db) => {
    insertUserMessage(db, 'f-01 我晚点处理', iso(8, 9, 10))
    insertUserMessage(db, `看下 ${lId.loop.id} 的状态`, iso(8, 9, 11))
    insertUserMessage(db, '税', iso(8, 9, 12))
    insertUserMessage(db, '更新上线清单给产品组', iso(8, 9, 13))
    insertUserMessage(db, 'the reviewer finished', iso(8, 9, 14))
  })
  await h.run(h.attention.tick(at(8, 9, 15)))
  const touchedOf = async (id: string) => (await h.sql<{ t: string | null }>('SELECT last_touched_at AS t FROM loops WHERE id = ?', id))[0]?.t
  assert.ok(await touchedOf(lHandle.loop.id), 'lowercase handle f-01 matches F-01')
  assert.ok(await touchedOf(lId.loop.id), 'full loop_... ID matches')
  assert.ok(await touchedOf(lTax.loop.id), 'standalone single-char title matches')
  assert.ok(await touchedOf(lOverlapA.loop.id), 'exact whole title matches target loop')
  assert.equal(await touchedOf(lOverlapB.loop.id), null, 'shared 4-char CJK substring does NOT falsely credit unrelated loop')
  assert.equal(await touchedOf(lEnglish.loop.id), null, 'word boundary prevents reviewer from matching review')

  // Per-touch accounting: quoting card #1 of a 4-card sequence does NOT mark cards #2-#4 as answered!
  const lSeq = await yours(h, '四连卡测试项', at(8, 9, 20), { lane: 'work' })
  const msg1Id = 'msg_assistant_first_card'
  const ids = await h.exec((db) => {
    const ids = [9, 10, 11, 14].map((day) => seedRecordedAttentionCard(db, lSeq.loop.id, at(day, 10)))
    const { lastInsertRowid } = db.prepare(`INSERT INTO events (type, entity_id, version, summary_json, created_at)
      VALUES ('message.created', ?, 1, '{}', ?)`).run(msg1Id, iso(9, 10))
    db.prepare(`INSERT INTO messages (id, seq, thread_id, role, content, refs_json, created_at) VALUES (?, ?, NULL, 'assistant', 'card 1', ?, ?)`)
      .run(msg1Id, lastInsertRowid, JSON.stringify([{ kind: 'attention_card', loopId: lSeq.loop.id, touchId: ids[0] }]), iso(9, 10))
    return ids
  })
  // Quote card #1 after all 4 are exposed.
  await h.exec((db) => insertUserMessage(db, '第一条我看到了', iso(14, 13), [
    { kind: 'quote', messageId: msg1Id, role: 'assistant', excerpt: 'card 1' },
  ]))
  await h.run(h.attention.tick(at(14, 13, 5)))
  assert.deepEqual(await h.sql(`SELECT json_extract(meta_json, '$.repliedAt') AS replied FROM touches
    WHERE id IN (?, ?, ?, ?) ORDER BY at`, ...ids), [{ replied: iso(14, 13) }, { replied: null }, { replied: null }, { replied: null }])

  // P.S. quote: quoting an assistant message carrying `attention_ps` counts as answering that P.S. touch!
  const psTouchId = await h.exec((db) => seedRecordedAttentionCard(db, lSeq.loop.id, at(14, 14, 2), [], 'ps'))
  const psRef = { kind: 'attention_ps', touchId: psTouchId, loopId: lSeq.loop.id }
  const psMsgId = 'msg_assistant_ps_quote'
  await h.exec((db) => {
    const { lastInsertRowid } = db.prepare(`INSERT INTO events (type, entity_id, version, summary_json, created_at)
      VALUES ('message.created', ?, 1, '{}', ?)`).run(psMsgId, iso(14, 14, 2))
    db.prepare(`INSERT INTO messages (id, seq, thread_id, role, content, refs_json, created_at) VALUES (?, ?, NULL, 'assistant', '好的。', ?, ?)`)
      .run(psMsgId, lastInsertRowid, JSON.stringify([psRef]), iso(14, 14, 2))
  })
  // 500 filler messages + 1 P.S. quote all at the EXACT same timestamp!
  const sameTs = iso(14, 14, 3)
  await h.exec((db) => {
    for (let i = 0; i < 500; i += 1) insertUserMessage(db, `普通消息 ${i}`, sameTs)
    insertUserMessage(db, '好，我下午处理', sameTs, [{ kind: 'quote', messageId: psMsgId, role: 'assistant', excerpt: '好的。' }])
  })
  await h.run(h.attention.tick(at(14, 14, 4)))
  assert.ok(await touchedOf(psRef.loopId), 'P.S. quote after 500 same-timestamp messages is NOT skipped and touches the loop')
  const [psTouch] = await h.sql<{ replied: string | null }>(`SELECT json_extract(meta_json, '$.repliedAt') AS replied FROM touches WHERE id = ?`, psRef.touchId)
  assert.equal(psTouch?.replied, sameTs)

  // Legacy composer whisper upgrade: historical unanswered whisper stays discoverable in tray and explains honestly.
  const lLegacy = await yours(h, '升级前的旧浮条事项', at(14, 15), { lane: 'work' })
  await h.exec((db) => {
    db.prepare(`UPDATE loops SET told_digest = 'legacy_d' WHERE id = ?`).run(lLegacy.loop.id)
    db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, reason_codes_json, candidates_json, digest, rendered_by, tokens, shadow, meta_json)
      VALUES ('touch_legacy_whisper', ?, ?, 'shift', 'work', 'card', '["shift_whisper"]', '[]', 'legacy_d', 'template', 0, 0, ?)`).run(
      iso(14, 15, 1), lLegacy.loop.id, JSON.stringify({ title: '升级前的旧浮条事项', surface: 'whisper', text: '旧浮条文案' }),
    )
  })
  const ledger = await h.run(h.attention.ledger(at(14, 15, 5)))
  assert.ok(ledger.tray.some((item) => item.loop.id === lLegacy.loop.id), 'unreplied historical whisper stays visible in tray on upgrade')
  const explained = await h.run(h.attention.explain(lLegacy.loop.id, at(14, 15, 5)))
  assert.ok(explained.sentences.every((s) => !s.includes('发在对话里')), 'legacy composer whisper explanation never claims it was posted in chat')
})

test('review2 regression: whole-title hyphen/underscore/short-CJK boundaries', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 7, 50)))

  // I1: hyphen/underscore adjacent English tokens and 2-3 char CJK substrings must NOT falsely mark loops replied.
  const lTax = await yours(h, '报税', at(8, 7, 51), { lane: 'work' })
  const taxCardId = await h.exec((db) => seedRecordedAttentionCard(db, lTax.loop.id, at(8, 7, 51)))
  const lApi = await yours(h, 'api', at(8, 7, 52), { lane: 'work' })
  const lCi = await yours(h, 'ci', at(8, 7, 53), { lane: 'work' })
  const lLaunch = await yours(h, '上线', at(8, 7, 54), { lane: 'work' })

  await h.exec((db) => {
    insertUserMessage(db, '今天去申报税务局交材料', iso(8, 7, 55))
    insertUserMessage(db, '看了下 rapid-api_v2 的文档', iso(8, 7, 56))
    insertUserMessage(db, '把 flaky-ci_job 修了', iso(8, 7, 57))
    insertUserMessage(db, '我把上线前的准备做完了', iso(8, 7, 58))
  })
  await h.run(h.attention.tick(at(8, 7, 59)))
  const touchedOf = async (id: string) => (await h.sql<{ t: string | null }>('SELECT last_touched_at AS t FROM loops WHERE id = ?', id))[0]?.t
  const repliedOf = async (touchId: string) => (await h.sql<{ r: string | null }>(`SELECT json_extract(meta_json, '$.repliedAt') AS r FROM touches WHERE id = ?`, touchId))[0]?.r
  assert.equal(await touchedOf(lTax.loop.id), null, '报税 must not match 申报税务局')
  assert.equal(await repliedOf(taxCardId!), null, 'false-positive message must not set $.repliedAt on card touch')
  assert.equal(await touchedOf(lApi.loop.id), null, 'api must not match rapid-api_v2')
  assert.equal(await touchedOf(lCi.loop.id), null, 'ci must not match flaky-ci_job')
  assert.equal(await touchedOf(lLaunch.loop.id), null, '上线 must not match 上线前的准备')

  // Standalone / punctuated short titles and bounded Latin words DO match.
  await h.exec((db) => {
    insertUserMessage(db, '报税，今天交完了', iso(8, 8, 1))
    insertUserMessage(db, '看了下 api 文档', iso(8, 8, 2))
    insertUserMessage(db, '上线 已完成', iso(8, 8, 3))
  })
  await h.run(h.attention.tick(at(8, 8, 4)))
  assert.ok(await touchedOf(lTax.loop.id), 'punctuated 报税 matches')
  assert.ok(await repliedOf(taxCardId!), 'true reply sets $.repliedAt on card touch')
  assert.ok(await touchedOf(lApi.loop.id), 'space-bounded api matches')
  assert.ok(await touchedOf(lLaunch.loop.id), 'space-bounded 上线 matches')
})
