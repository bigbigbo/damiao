import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type {
  AttentionCardRef, AttentionExplanation, AttentionLedger, AttentionLoop, CaptureLoopReceipt,
  LoopCaptureRef, Thread,
} from '@damiao/contracts'
import { stripProjectionHeader } from '../src/contexts/attention/projection.js'
import { createFocusProjectionGuardExtension } from '../src/contexts/brain/infra.js'
import { parseFocusMarkdown } from '../src/contexts/brain/focus-store.js'
import { at, createAttentionHarness, iso } from './fixtures/attention-harness.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
interface MessageRow { readonly id: string; readonly role: string; readonly content: string; readonly refs: string; readonly threadId: string | null }

const messages = (h: Harness) =>
  h.sql<MessageRow>('SELECT id, role, content, refs_json AS refs, thread_id AS threadId FROM messages ORDER BY seq')
const cardsIn = (rows: readonly MessageRow[]) => rows.flatMap((row) => (JSON.parse(row.refs) as { kind: string }[])
  .filter((ref): ref is AttentionCardRef => ref.kind === 'attention_card').map((ref) => ({ ...ref, content: row.content, messageId: row.id })))
const command = (expectedVersion = 0) => ({ clientRequestId: randomUUID(), expectedVersion })

async function waitFor<T>(probe: () => Promise<T | undefined | null | false>, label: string): Promise<T> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('FOCUS guard: old engine fields never allow writes, edits, moves or redirection into FOCUS.md', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  const handlers: ((event: { toolName: string; input: unknown }) => Promise<{ block?: boolean } | undefined>)[] = []
  createFocusProjectionGuardExtension(h.stateDir, h.stateDir)({ on: (_name: string, handler: never) => { handlers.push(handler) } } as never)
  const call = (toolName: string, input: unknown) => handlers[0]!({ toolName, input })
  assert.equal((await call('write', { path: 'memory/FOCUS.md' }))?.block, true)
  assert.equal((await call('edit', { path: join(h.stateDir, 'memory', 'FOCUS.md') }))?.block, true)
  assert.equal((await call('bash', { command: 'echo x > memory/FOCUS.md' }))?.block, true)
  assert.equal((await call('bash', { command: 'mv /tmp/x memory/FOCUS.md' }))?.block, true)
  assert.equal(await call('write', { path: 'memory/GOALS.md' }), undefined)
  assert.equal(await call('read', { path: 'memory/FOCUS.md' }), undefined)
  await h.setEngine('legacy')
  assert.equal((await call('write', { path: 'memory/FOCUS.md' }))?.block, true)
})

// --- The live engine ------------------------------------------------------------------------------------------

const FOCUS = `## 目标
- 把 Q1 发布稳住

## 在跟的事
### [F-10] 等 org/app#10 合入
- 在等谁：外部
- 怎么算结束：PR 合并
- 关联对象：org/app#10

### [F-11] org/app#11 的 CI
- 在等谁：外部
- 怎么算结束：CI 通过
- 关联对象：gh:ci:org/app#11

### [F-12] 回复报价
- 在等谁：用户
- 怎么算结束：你回复

### [F-13] 确认合同条款
- 在等谁：用户
- 怎么算结束：你确认

## 已关闭
### [F-01] 旧事
- 关闭结论：已完成
`

test('FOCUS.md becomes a read-only projection, goals move to GOALS.md, and only a merged PR closes silently', async (context) => {
  const h = await createAttentionHarness(context, FOCUS)
  h.github.prs.set('org/app#10', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  h.github.checks.set('org/app#11', [{ conclusion: 'SUCCESS' }])

  await h.run(h.attention.tick(at(8, 10)))
  await h.run(h.attention.tick(at(8, 10, 6)))
  const ledger = await h.run(h.attention.ledger(at(8, 10, 6)))
  assert.equal((await h.loopOf('F-10')).state, 'soft_closed')
  const ci = await h.loopOf('F-11')
  assert.equal(ci.state, 'presumed_done', 'a green CI is a strong hint, not a silent close, in P2')
  assert.ok((await h.api<AttentionExplanation>(`/attention/explain/${ci.id}`)).reasonCodes.includes('silent_scope'))
  assert.deepEqual(ledger.presumedDone.map(({ title }) => title), ['org/app#11 的 CI'])
  assert.deepEqual(ledger.receipts.map(({ loop }) => loop.title), ['等 org/app#10 合入'])

  // What the user's files look like: goals in GOALS.md, FOCUS.md a banner-topped view that still parses for rollback.
  assert.match(await readFile(join(h.stateDir, 'memory', 'GOALS.md'), 'utf8'), /把 Q1 发布稳住/)
  const projection = await readFile(join(h.stateDir, 'memory', 'FOCUS.md'), 'utf8')
  assert.match(projection, /^<!-- 只读视图/)
  const parsed = parseFocusMarkdown(stripProjectionHeader(projection))
  assert.deepEqual(parsed.openItems.map(({ id }) => id).sort(), ['F-11', 'F-12', 'F-13'])
  assert.ok(parsed.closedLines.some((line) => line.includes('[F-10]')))

  // A hand edit is never read back: the next tick restores the projection and the ledger is unchanged.
  const before = await h.sql('SELECT id, state FROM loops ORDER BY id')
  await h.writeFocus('## 在跟的事\n### [F-99] 手写的新事\n- 在等谁：用户\n')
  await h.run(h.attention.tick(at(8, 10, 7)))
  assert.equal(await readFile(join(h.stateDir, 'memory', 'FOCUS.md'), 'utf8'), projection)
  assert.deepEqual(await h.sql('SELECT id, state FROM loops ORDER BY id'), before)

  await h.send('POST', '/proactive/evaluate', {}, 404)
  await h.api('/proactive/focus', 404)
  assert.equal(h.llmCalls(), 0)
})

const DESK = `## 在跟的事
### [F-20] 回复报价
- 在等谁：用户
- 怎么算结束：你回复

### [F-21] 确认合同条款
- 在等谁：用户
- 怎么算结束：你确认

### [F-22] 看设计稿
- 在等谁：用户
- 怎么算结束：你确认

### [F-23] 等 org/app#23 合入
- 在等谁：外部
- 怎么算结束：PR 合并
- 关联对象：org/app#23
`

test('capture at birth: the probe is dry-run, feedback and undo work, and fulfillment delivers the live result with the saved options', async (context) => {
  const h = await createAttentionHarness(context, '## 在跟的事\n')
  await h.run(h.attention.tick(at(8, 9)))
  const receipt = await h.send<CaptureLoopReceipt>('POST', '/attention/loops', {
    title: '等 org/app#30 合入后告诉你', court: 'them', fulfillment: true,
    probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 30 } },
    askLine: '#30 合进去了，要我顺手发版吗？', options: [{ label: '发吧', replyText: '发版吧' }],
  }, 201)
  assert.deepEqual([receipt.created, receipt.probe.status, receipt.loop.closeBy, receipt.loop.probeKind, receipt.ref], [true, 'ok', 'evidence', 'gh_pr', 'F-01'])
  assert.ok(receipt.loop.objectKeys.includes('gh:pr:org/app#30'))

  h.github.failing.add('org/app#31')
  const broken = await h.send<CaptureLoopReceipt>('POST', '/attention/loops', {
    title: '等 org/app#31 合入', court: 'them', probe: { kind: 'gh_pr', args: { repo: 'org/app', number: 31 } },
  }, 201)
  assert.deepEqual([broken.probe.status, broken.loop.closeBy, broken.loop.probeKind], ['failed', 'you', null])
  assert.match(broken.echo, /暂无法自动核实/)
  await h.send('POST', '/attention/loops', { title: '' }, 400)

  // Feedback and the 7-day undo.
  const dropped = await h.send<AttentionLoop>('PATCH', `/attention/loops/${broken.loop.id}`, { action: 'drop' })
  assert.equal(dropped.state, 'dropped')
  await h.send('PATCH', `/attention/loops/${broken.loop.id}`, { action: 'snooze' }, 400)
  assert.equal((await h.send<AttentionLoop>('PATCH', `/attention/loops/${broken.loop.id}`, { action: 'reopen' })).state, 'open')
  assert.equal((await h.send<AttentionLoop>('PATCH', '/attention/loops/F-02', { action: 'someday' })).state, 'someday')
  await h.send('PATCH', '/attention/loops/F-404', { action: 'done' }, 404)

  // The result lands on one fire card with the saved draft's actions and without using spontaneous quota.
  h.github.prs.set('org/app#30', { state: 'MERGED', mergedBy: { login: 'teammate' } })
  const base = at(8, 9).getTime()
  for (const minutes of [6, 12, 18]) await h.run(h.attention.tick(new Date(base + minutes * 60_000)))
  const card = cardsIn(await messages(h)).find((entry) => entry.loopId === receipt.loop.id)
  assert.ok(card, 'the fulfillment result was delivered')
  assert.match(card.content, /刚核过.*#30 已合入.*https:\/\/github\.com\/org\/app\/pull\/30/u)
  assert.deepEqual(card.options.map(({ label, action }) => [label, action]), [['发吧', 'reply'], ['知道了', 'ack']])
  const [touch] = await h.sql<{ renderedBy: string; tokens: number; meta: string }>(
    'SELECT rendered_by AS renderedBy, tokens, meta_json AS meta FROM touches WHERE id = ?', card.touchId)
  assert.deepEqual([touch!.renderedBy, touch!.tokens, JSON.parse(touch!.meta).quota], ['template', 0, 0])
  const closed = (await h.api<AttentionLedger>('/attention/ledger')).items.find(({ id }) => id === receipt.loop.id)!
  assert.equal(closed.state, 'soft_closed')
  const undone = await h.send<AttentionLoop>('POST', `/attention/loops/${closed.id}/undo-close`, undefined)
  assert.equal(undone.state, 'open')

  // The draft reply goes back into the conversation as the user's own words, in the same commit as the answer, and
  // the Brain answers it.
  await h.run(h.attention.react(card.touchId, { optionId: card.options[0]!.id }, new Date(base + 20 * 60_000)))
  assert.ok((await messages(h)).some((row) => row.role === 'user' && row.content === '发版吧'), 'the reply message')
  await waitFor(async () => h.requests.some((request) => request.context.message.content === '发版吧'), 'the Brain taking the reply')

  // A historical setting has no effect on capture.
  await h.setEngine('shadow')
  await h.send('POST', '/attention/loops', { title: '继续跟进合同' }, 201)
  assert.equal(h.requests.filter((request) => request.disableAllTools).length, 1, 'only the fulfillment attempted phrasing')
})

test('foreground: only v2 main-thread turns get the ledger index and loop tools; a capture lands as a capsule on the reply', async (context) => {
  const h = await createAttentionHarness(context, '## 目标\n- 稳住发布\n\n## 在跟的事\n### [F-40] 回复报价\n- 在等谁：用户\n- 怎么算结束：你回复\n', {
    infer: async (request) => {
      const capture = request.tools.find(({ name }) => name === 'loop_capture')
      if (capture && request.context.message.content.includes('记一下')) {
        await capture.execute({ title: '周五前把合同发给法务', court: 'you', dueAt: iso(11, 18) })
        return '记下了。'
      }
      return '好的。'
    },
  })
  const ask = async (path: string, content: string, version = 0) => {
    const { message } = await h.send<{ message: { id: string } }>('POST', path, { ...command(version), content }, 201)
    return waitFor(async () => (await messages(h)).find((row) => row.role === 'assistant' && row.refs.includes(message.id)), 'the reply')
  }

  const reply = await ask('/messages', '记一下：周五前把合同发给法务')
  const main = h.requests.find((request) => request.context.message.content.startsWith('记一下'))!
  assert.ok(main.tools.some(({ name }) => name === 'loop_capture') && main.tools.some(({ name }) => name === 'loop_feedback'))
  assert.ok(!main.tools.some(({ name }) => name === 'update_focus_snooze' || name === 'register_recheck'))
  assert.match(main.instructions ?? '', /## 在跟的事（注意力账本[^\n]*\n- \[F-40\] 回复报价（待你处理）/)
  assert.match(main.instructions ?? '', /## GOALS\.md \(长期目标\)\n# 目标\n\n- 稳住发布/)
  assert.doesNotMatch(main.instructions ?? '', /## FOCUS\.md/)
  const capsule = (JSON.parse(reply.refs) as { kind: string }[]).find((ref): ref is LoopCaptureRef => ref.kind === 'loop_capture')
  assert.deepEqual([capsule?.title, capsule?.created], ['周五前把合同发给法务', true])
  const captured = (await h.api<AttentionLedger>('/attention/ledger')).items.find(({ title }) => title === '周五前把合同发给法务')
  assert.equal(captured?.dueAt, iso(11, 18))

  const thread = await h.send<Thread>('POST', '/threads', command(), 201)
  await ask(`/threads/${thread.id}/messages`, '旁聊里记一下这件事', thread.version)
  const side = h.requests.find((request) => request.context.message.threadId === thread.id)!
  assert.ok(!side.tools.some(({ name }) => name.startsWith('loop_')))
  assert.doesNotMatch(side.instructions ?? '', /注意力账本/)

  await h.setEngine('shadow')
  await ask('/messages', '继续使用待办')
  const shadow = h.requests.find((request) => request.context.message.content === '继续使用待办')!
  assert.ok(shadow.tools.some(({ name }) => name === 'loop_capture'))
})

test('a v2 write before the first tick lands on the migrated ledger, and a later tick never imports over it', async (context) => {
  const h = await createAttentionHarness(context, FOCUS)
  const receipt = await h.send<CaptureLoopReceipt>('POST', '/attention/loops', { title: '迁移前就记的事', court: 'you' }, 201)
  assert.ok(!['F-01', 'F-10', 'F-11', 'F-12', 'F-13'].includes(receipt.ref ?? ''), `a fresh ref, not ${receipt.ref}`)
  assert.ok((await h.loopOf('F-12')), 'FOCUS.md was imported before the capture')
  assert.match(await readFile(join(h.stateDir, 'memory', 'GOALS.md'), 'utf8'), /把 Q1 发布稳住/)
  const projection = await readFile(join(h.stateDir, 'memory', 'FOCUS.md'), 'utf8')
  assert.match(projection, /^<!-- 只读视图/)
  assert.match(projection, /迁移前就记的事/)
  await h.run(h.attention.tick(at(8, 10)))
  const ledger = await h.api<AttentionLedger>('/attention/ledger')
  assert.equal(ledger.items.find(({ id }) => id === receipt.loop.id)?.state, 'open')
})

test('the first v2 read migrates too: the ledger and explain before any tick see the legacy FOCUS.md items', async (context) => {
  const h = await createAttentionHarness(context, FOCUS)
  const ledger = await h.run(h.attention.ledger(at(8, 10)))
  assert.deepEqual(ledger.items.filter(({ state }) => state === 'open').map(({ sourceKey }) => sourceKey).sort(),
    ['focus:F-10', 'focus:F-11', 'focus:F-12', 'focus:F-13'])
  assert.match(await readFile(join(h.stateDir, 'memory', 'FOCUS.md'), 'utf8'), /^<!-- 只读视图/)
  assert.match(await readFile(join(h.stateDir, 'memory', 'GOALS.md'), 'utf8'), /把 Q1 发布稳住/)

  const other = await createAttentionHarness(context, FOCUS)
  await assert.rejects(other.run(other.attention.explain('loop_missing', at(8, 10))), /未找到/)
  assert.deepEqual(await other.sql('SELECT COUNT(*) AS n FROM loops WHERE state = \'open\''), [{ n: 4 }], 'explain migrated before it looked')
})

test('the Live Desk hears a self-made close without producing a mechanical reminder', async (context) => {
  const h = await createAttentionHarness(context, DESK)
  h.github.prs.set('org/app#23', { state: 'MERGED', mergedBy: { login: 'casey' } })
  const first = await h.run(h.attention.tick(at(8, 10)))
  const pr = await h.loopOf('F-23')
  assert.equal(pr.state, 'soft_closed')
  const updates = (await h.sql<{ summary: string }>(`SELECT summary_json AS summary FROM events WHERE type = 'attention.updated'`))
    .map(({ summary }) => JSON.parse(summary) as { reason: string; loopId: string | null })
  assert.ok(updates.some(({ reason, loopId }) => reason === 'evidence' && loopId === pr.id), 'a polled close reaches the Desk')

  assert.deepEqual(first.moments, [])
  const [shift] = await h.sql<{ moment: string; posture: string }>(`SELECT moment, posture FROM touches WHERE loop_id = ? AND posture = 'silent_close'`, pr.id)
  assert.deepEqual({ ...shift }, { moment: 'shift', posture: 'silent_close' })
  assert.deepEqual(cardsIn(await messages(h)), [])
  const ledger = await h.run(h.attention.ledger(at(8, 10)))
  assert.equal(ledger.whisper.length, 0)
})
