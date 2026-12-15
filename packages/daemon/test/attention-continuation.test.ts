import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { AttentionLedger, CaptureLoopInput, ValidationError, type CaptureLoopReceipt, type LoopContinuationStatus, type LoopProbeBinding } from '@damiao/contracts'
import { Schema } from 'effect'
import { AttentionService } from '../src/contexts/attention/infra.js'
import { validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand } from '../src/contexts/brain/command-guards.js'
import { TOKEN_BUDGET_EXHAUSTED_MESSAGE, type InferenceRequest } from '../src/contexts/brain/domain.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { at, createAttentionHarness } from './fixtures/attention-harness.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const emptyFocus = '# 目标与在跟的事\n'
const file = (path: string): LoopProbeBinding => ({ kind: 'file', args: { path, contains: 'ready' } })
const prompt = '核实交付物是否就绪，给出本次检查的结论。'
const done = { outcome: 'done', report: '交付物内容已核实。' }
const pause = { outcome: 'wait', stageNote: '已校验输入，等待下一次读取', summary: '输入校验通过，尚待核实输出。' }

function settleTool(request: InferenceRequest) {
  return request.tools.find((tool) => tool.name === 'loop_continuation_settle')
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const chat = (h: Harness) => h.sql<{ role: string; content: string; refs_json: string }>('SELECT role, content, refs_json FROM messages ORDER BY seq')
const attempts = (h: Harness) => h.requests.filter(settleTool)
const ledger = async (h: Harness) => Schema.decodeUnknownSync(AttentionLedger)(await h.api('/attention/ledger'))
const tick = (h: Harness, clock: () => Date) => h.run(h.attention.tick(clock(), { clock, prep: false, triage: false, patrol: false }))
const capture = (h: Harness, probe: LoopProbeBinding, continuation: NonNullable<CaptureLoopInput['continuation']> = { prompt }) =>
  h.send<CaptureLoopReceipt>('POST', '/attention/loops', { title: '交付物检查', fulfillment: true, probe, continuation,
    options: [{ label: '旧交接按钮', replyText: '开始核实' }] }, 201)

async function status(h: Harness, id: string, expected: LoopContinuationStatus) {
  for (let i = 0; i < 150; i++) {
    const loop = (await ledger(h)).items.find((item) => item.id === id)
    if (loop?.continuation?.status === expected) return loop
    await sleep(10)
  }
  assert.fail(`Expected continuation ${id} to reach ${expected}: ${JSON.stringify((await ledger(h)).items)}`)
}

function metered(request: InferenceRequest, tokens: number) {
  request.onUsage?.({ input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, total: tokens })
}

test('E3 probe wakes an opted-in loop once and delivers a single final report without a card', async (t) => {
  let now = at(7, 9)
  let content = 'pending'
  const clock = () => now
  const h = await createAttentionHarness(t, emptyFocus, { clock, probes: { readFile: async () => content }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) {
      assert.deepEqual(request.tools.map(({ name }) => name), ['loop_continuation_settle'])
      assert.equal(request.sessionMode, 'ephemeral')
      assert.equal(request.readOnlyGuard?.unattended, true)
      assert.equal(request.maxOutputTokens, undefined)
      assert.equal(request.thinkingOverride, 'low')
      const jsonSchema = Schema.toJsonSchemaDocument(tool.parameters).schema as {
        readonly type?: unknown
        readonly anyOf?: unknown
        readonly properties?: Record<string, unknown>
        readonly required?: readonly string[]
      }
      assert.equal(jsonSchema.type, 'object')
      assert.equal(jsonSchema.anyOf, undefined)
      assert.deepEqual(jsonSchema.required, ['outcome'])
      for (const field of ['outcome', 'report', 'stageNote', 'summary', 'probe', 'recheckAfterSeconds', 'options']) {
        assert.ok(jsonSchema.properties && field in jsonSchema.properties, `missing property ${field}`)
      }
      assert.match(request.context.message.content, /文件已就绪/u)
      metered(request, 321)
      await tool.execute(done)
    }
    return ''
  } })
  const { loop } = await capture(h, file('/first'))
  assert.equal(loop.continuation?.status, 'armed')
  assert.deepEqual(await chat(h), [])
  content = 'ready'
  now = at(7, 9, 6)
  await Promise.all([tick(h, clock), tick(h, clock)])
  const verified = await status(h, loop.id, 'done')
  assert.equal(verified.state, 'closed')
  assert.equal(verified.closedBy, 'evidence')
  assert.equal(attempts(h).length, 1)
  const [message] = await chat(h)
  assert.match(message!.content, /交付物内容已核实/u)
  assert.deepEqual(JSON.parse(message!.refs_json), [])
  assert.equal((await ledger(h)).budget.continuationTokens, 321)
  await tick(h, clock)
  assert.equal((await chat(h)).length, 1)
})

test('E2 wakes a silent first hop, validates replacement probes, and hands off a summary to a second probe', async (t) => {
  let now = at(7, 9)
  let content = 'pending'
  const clock = () => now
  const h = await createAttentionHarness(t, emptyFocus, { clock,
    probes: { run: async () => ({ stdout: 'ready', exitCode: 0 }), readFile: async (path) => {
      if (path === '/bad') throw new Error('unavailable')
      return content
    } }, infer: async (request) => {
      const tool = settleTool(request)
      if (!tool) return '{}'
      const input = JSON.parse(request.context.message.content)
      if (input.hop === 1) {
        await assert.rejects(tool.execute({ ...pause, probe: file('/bad') }), /试跑失败/u)
        await assert.rejects(tool.execute({ ...pause, probe: { kind: 'shell_ro', args: { command: 'echo ready' } } }), /expect/u)
        await assert.rejects(tool.execute({ ...pause, probe: { kind: 'file', args: { path: 'relative' } } }), /path/u)
        await assert.rejects(tool.execute({ ...pause, report: 'extra' }), /report/u)
        await tool.execute({ ...pause, probe: file('/second'), recheckAfterSeconds: 700 })
      } else {
        assert.equal(input.previousSummary, pause.summary)
        assert.equal(input.triggerEvidence, '文件已就绪')
        await tool.execute(done)
      }
      return '闲聊文本不能决定结果'
    } })
  const { loop } = await capture(h, { kind: 'shell_ro', args: { command: 'echo ready', expect: '^ready$' } })
  const waiting = await status(h, loop.id, 'waiting')
  assert.equal(waiting.probeKind, 'file')
  assert.equal(waiting.continuation?.stageNote, pause.stageNote)
  assert.equal(waiting.continuation?.nextCheckAt, new Date(+now + 700_000).toISOString())
  assert.match(await h.run(h.attention.promptIndex()), /已校验输入/u)
  await sleep(25)
  assert.match(await readFile(join(h.stateDir, 'memory', 'FOCUS.md'), 'utf8'), /续跑进度：已校验输入/u)
  assert.deepEqual(await chat(h), [])
  assert.deepEqual(await h.sql('SELECT level, verdict FROM evidence WHERE probe = ?', 'shell_ro'), [{ level: 2, verdict: 'done' }])
  content = 'ready'
  now = at(7, 9, 6)
  await tick(h, clock)
  await status(h, loop.id, 'done')
  assert.equal(attempts(h).length, 2)
  assert.equal((await chat(h)).length, 1)
})

test('timed waits clamp both ends, withdraw the old binding and can finish without a probe', async (t) => {
  let now = at(7, 9)
  const clock = () => now
  const h = await createAttentionHarness(t, emptyFocus, { clock, probes: { readFile: async () => 'ready' }, infer: async (request) => {
    const tool = settleTool(request)
    if (!tool) return '{}'
    const { hop, triggerEvidence } = JSON.parse(request.context.message.content)
    if (hop > 1) assert.match(triggerEvidence, /等待时间已到/u)
    if (hop === 1) await tool.execute({ ...pause, recheckAfterSeconds: 1 })
    if (hop === 2) await tool.execute({ ...pause, recheckAfterSeconds: 90_000 })
    if (hop === 3) await tool.execute(done)
    return ''
  } })
  const { loop } = await capture(h, file('/first'))
  const waiting = await status(h, loop.id, 'waiting')
  assert.equal(waiting.probeKind, null)
  assert.equal(waiting.continuation?.nextCheckAt, at(7, 9, 2).toISOString())
  now = at(7, 9, 1)
  await tick(h, clock)
  assert.equal(attempts(h).length, 1)
  now = at(7, 9, 2)
  await tick(h, clock)
  const later = await status(h, loop.id, 'waiting')
  assert.equal(later.continuation?.nextCheckAt, at(7, 10, 2).toISOString())
  assert.deepEqual(await chat(h), [])
  now = at(7, 10, 2)
  await tick(h, clock)
  await status(h, loop.id, 'done')
  assert.equal(attempts(h).length, 3)
})

test('a confirmed observation cannot wake two hops even when rebound to the same probe', async (t) => {
  let now = at(7, 9)
  const clock = () => now
  const probe = file('/same')
  const h = await createAttentionHarness(t, emptyFocus, { clock, probes: { readFile: async () => 'ready' }, infer: async (request) => {
    if (attempts(h).length === 1) await settleTool(request)?.execute({ ...pause, probe })
    return ''
  } })
  const { loop } = await capture(h, probe)
  await status(h, loop.id, 'waiting')
  now = at(7, 9, 10)
  await tick(h, clock)
  assert.equal(attempts(h).length, 1)
  assert.deepEqual(await chat(h), [])
  await h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'drop' })
  assert.equal((await status(h, loop.id, 'cancelled')).state, 'dropped')
})

test('missing settlement escalates and explicit escalation delivers only the supplied user choices', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, { probes: { readFile: async () => 'ready' }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool && attempts(h).length === 2) await tool.execute({ outcome: 'escalate', report: '变更需要批准。',
      options: [{ label: '核对变更', replyText: '请列出需要批准的变更' }] })
    return 'done 交付物完成（普通文本）'
  } })
  const first = await capture(h, file('/first'))
  assert.equal((await status(h, first.loop.id, 'escalated')).state, 'open')
  assert.match((await chat(h))[0]!.content, /未提交结构化结果.*普通文本/u)
  const second = await capture(h, file('/second'))
  await status(h, second.loop.id, 'escalated')
  const messages = await chat(h)
  assert.equal(messages.length, 2)
  const [card] = JSON.parse(messages[1]!.refs_json)
  assert.deepEqual(card.options.map((option: { label: string }) => option.label), ['核对变更'])
})

test('hop limit preserves progress and the card grants five more rounds without adding a user message', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, { probes: { readFile: async () => 'ready' }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) await tool.execute(attempts(h).length === 1 ? { ...pause, recheckAfterSeconds: 300 } : done)
    return ''
  } })
  const { loop } = await capture(h, file('/first'), { prompt, maxHops: 1 })
  const limit = await status(h, loop.id, 'escalated')
  assert.equal(limit.continuation?.canExtend, true)
  const [message] = await chat(h)
  assert.match(message!.content, /已跑完 1 轮.*\n最新进度：已校验输入/u)
  const [card] = JSON.parse(message!.refs_json)
  assert.deepEqual(card.options.map((option: { action: string }) => option.action), ['extend_continuation', 'ack'])
  await h.send('POST', `/attention/touches/${card.touchId}/react`, { optionId: 'extend' })
  const after = await status(h, loop.id, 'done')
  assert.equal(after.continuation?.maxHops, 5)
  assert.equal(after.continuation?.hopsUsed, 1)
  assert.equal(JSON.parse(attempts(h)[1]!.context.message.content).previousSummary, pause.summary)
  assert.deepEqual((await chat(h)).map(({ role }) => role), ['assistant', 'assistant'])
  await h.send('POST', `/attention/touches/${card.touchId}/react`, { optionId: 'extend' }, 409)
})

test('the elapsed window expires a sleeping loop, terminal done survives hitting the daily cap, and later work stops before launch', async (t) => {
  let now = at(7, 9)
  const clock = () => now
  const h = await createAttentionHarness(t, emptyFocus, { clock, config: { continuationDailyCap: 220 }, probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      const tool = settleTool(request)
      if (tool && attempts(h).length === 1) {
        assert.equal(request.tokenBudget, 220)
        metered(request, 120)
        await tool.execute({ ...pause, recheckAfterSeconds: 3600 })
      } else if (tool) {
        assert.equal(request.tokenBudget, 100)
        metered(request, 100)
        await tool.execute(done)
      }
      return ''
    } })
  const first = await capture(h, file('/first'), { prompt, maxDurationMinutes: 10 })
  await status(h, first.loop.id, 'waiting')
  now = at(7, 9, 10)
  await tick(h, clock)
  await status(h, first.loop.id, 'escalated')
  assert.match((await chat(h))[0]!.content, /总时长上限/u)
  const second = await capture(h, file('/second'))
  const finishedSecond = await status(h, second.loop.id, 'done')
  assert.equal(finishedSecond.state, 'closed')
  assert.match((await chat(h))[1]!.content, /已核实完成.*交付物内容已核实/u)
  const third = await capture(h, file('/third'))
  await status(h, third.loop.id, 'escalated')
  assert.equal(attempts(h).length, 2)
  assert.equal((await ledger(h)).budget.continuationTokens, 220)
  assert.equal((await ledger(h)).budget.spentTokens, 220)
  assert.match((await chat(h))[2]!.content, /额度已用完/u)
})

test('settlement priority preserves escalate at cap, allows wait at per-hop ceiling when daily headroom remains, and escalates unsettled budget exhaustion', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, {
    config: { continuationDailyCap: 40_000, dailyTokenCap: 100_000 },
    probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      const tool = settleTool(request)
      if (!tool) return ''
      const attemptNo = attempts(h).length
      if (attemptNo === 1) {
        // Hop 1 consumes the full per-hop tokenBudget (16_000) and settles as wait; 24_000 daily headroom remains.
        assert.equal(request.tokenBudget, 16_000)
        metered(request, 16_000)
        await tool.execute({ ...pause, recheckAfterSeconds: 300 })
        return ''
      }
      if (attemptNo === 2) {
        // Hop 2 consumes the full remaining daily cap and explicitly escalates with user options.
        metered(request, 24_000)
        await tool.execute({ outcome: 'escalate', report: '需要人工审批变更。',
          options: [{ label: '确认审批', replyText: '我已审批' }] })
        return ''
      }
      return ''
    },
  })
  const waitAtHopCap = await capture(h, file('/hop-cap'))
  const waiting = await status(h, waitAtHopCap.loop.id, 'waiting')
  assert.equal(waiting.continuation?.stageNote, pause.stageNote)
  assert.deepEqual(await chat(h), [])

  const escalateAtDailyCap = await capture(h, file('/daily-cap-escalate'))
  await status(h, escalateAtDailyCap.loop.id, 'escalated')
  const [message] = await chat(h)
  assert.match(message!.content, /需要人工审批变更/u)
  const [card] = JSON.parse(message!.refs_json)
  assert.deepEqual(card.options.map((option: { label: string }) => option.label), ['确认审批'])

  // Separate harness verifying unsettled TOKEN_BUDGET_EXHAUSTED_MESSAGE escalates with continuation_budget_stopped.
  const h2 = await createAttentionHarness(t, emptyFocus, {
    probes: { readFile: async () => 'ready' },
    infer: () => Promise.reject(new Error(TOKEN_BUDGET_EXHAUSTED_MESSAGE)),
  })
  const exhausted = await capture(h2, file('/unsettled-exhausted'))
  const stopped = await status(h2, exhausted.loop.id, 'escalated')
  assert.equal(stopped.continuation?.canExtend, true)
  assert.match((await chat(h2))[0]!.content, /用量上限/u)
})

test('manual closure cancels a running hop and late settlement cannot write or send a message', async (t) => {
  const entered = deferred<InferenceRequest>()
  const release = deferred<void>()
  const completed = deferred<void>()
  const h = await createAttentionHarness(t, emptyFocus, { probes: { readFile: async () => 'ready' }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) {
      entered.resolve(request)
      await release.promise
      // Teardown reports final token usage on abort; runContinuation must await it instead of racing ahead.
      metered(request, 145)
      try { await assert.rejects(tool.execute(done), /abort/iu) } finally { completed.resolve() }
    }
    return ''
  } })
  const { loop } = await capture(h, file('/first'))
  await entered.promise
  await status(h, loop.id, 'running')
  await h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'done', note: '我已自行核实' })
  release.resolve()
  await completed.promise
  const closed = await status(h, loop.id, 'cancelled')
  assert.equal(closed.closedBy, 'you')
  assert.equal(closed.closeNote, '我已自行核实')
  assert.deepEqual(await chat(h), [])
  for (let i = 0; i < 50 && (await ledger(h)).budget.continuationTokens !== 145; i++) await sleep(10)
  assert.equal((await ledger(h)).budget.continuationTokens, 145)
})

test('daemon startup settles a persisted running hop once and preserves its resumable progress', async (t) => {
  const now = at(7, 9)
  const h = await createAttentionHarness(t, emptyFocus, { clock: () => now, probes: { readFile: async () => 'pending' } })
  const { loop } = await capture(h, file('/first'))
  await h.exec((db) => db.prepare(`UPDATE loop_continuations SET status = 'running', run_id = 'lost-run',
    hops_used = 1, stage_note = '已经核实一项', started_at = ?, deadline_at = ? WHERE loop_id = ?`)
    .run(now.toISOString(), at(7, 11).toISOString(), loop.id))
  await h.runtime.dispose()
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = h.stateDir
  const daemon = await startTestDaemon({ port: 0, connectors: { autoPoll: false }, attention: { clock: () => now } }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  try {
    const attention = await daemon.runtime.runPromise(AttentionService)
    const store = await daemon.runtime.runPromise(SqliteStore)
    await daemon.runtime.runPromise(attention.initialize())
    const resumed = (await daemon.runtime.runPromise(attention.ledger())).items[0]!
    assert.equal(resumed.continuation?.status, 'escalated')
    assert.equal(resumed.continuation?.canExtend, true)
    const messages = await daemon.runtime.runPromise(store.read((db) => db.prepare('SELECT content FROM messages').all()))
    assert.deepEqual(messages, [{ content: '「交付物检查」的后台核实因服务重启中断。\n最新进度：已经核实一项' }])
  } finally { await daemon.stop() }
})

test('ordinary probes remain zero token, and continuation configuration rejects out-of-range values', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, { probes: { readFile: async () => 'ready' } })
  const before = await h.send<CaptureLoopReceipt>('POST', '/attention/loops', { title: '普通跟进', probe: file('/ordinary') }, 201)
  assert.equal(before.loop.continuation, undefined)
  assert.equal(before.loop.state, 'presumed_done')
  assert.equal(attempts(h).length, 0)
  for (const continuation of [{ prompt: ' ' }, { prompt, maxHops: 9 }, { prompt, maxDurationMinutes: 361 }]) {
    assert.equal(Schema.is(CaptureLoopInput)({ title: '无效参数', probe: file('/invalid'), continuation }), false)
  }
})

test('capture rejects continuation without a valid runnable probe and leaves chat clean', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, { probes: {
    readFile: async () => { throw new Error('enoent') },
    run: async () => ({ stdout: 'ok', exitCode: 0 }),
  } })
  await h.send('POST', '/attention/loops', { title: '无探针续跑', continuation: { prompt } }, 400)
  await h.send('POST', '/attention/loops', { title: '不可读探针', probe: file('/missing'), continuation: { prompt } }, 400)
  await h.send('POST', '/attention/loops', {
    title: '越权命令探针',
    probe: { kind: 'shell_ro', args: { command: 'curl https://example.com', expect: 'ok' } },
    continuation: { prompt },
  }, 400)
  await h.send('POST', '/attention/loops', {
    title: '缺少完成判据的 shell_ro 探针',
    probe: { kind: 'shell_ro', args: { command: 'echo ready' } },
    continuation: { prompt },
  }, 400)
  assert.deepEqual((await ledger(h)).items, [])
  assert.deepEqual(await chat(h), [])
})

test('re-arming an escalated continuation via loop_capture closes its stale progress card', async (t) => {
  let content = 'ready'
  const h = await createAttentionHarness(t, emptyFocus, { probes: { readFile: async () => content }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) await tool.execute({ ...pause, recheckAfterSeconds: 300 })
    return ''
  } })
  const { loop } = await capture(h, file('/first'), { prompt, maxHops: 1 })
  await status(h, loop.id, 'escalated')
  const [card] = JSON.parse((await chat(h))[0]!.refs_json)
  content = 'pending'
  const rearmed = await h.send<CaptureLoopReceipt>('POST', '/attention/loops', {
    loopId: loop.id, title: '交付物检查', probe: file('/second'), continuation: { prompt },
  }, 201)
  assert.equal(rearmed.loop.continuation?.status, 'armed')
  assert.equal(rearmed.loop.continuation?.canExtend, false)
  assert.deepEqual(await h.sql('SELECT reaction FROM touches WHERE id = ?', card.touchId), [{ reaction: 'ack' }])
  await h.send('POST', `/attention/touches/${card.touchId}/react`, { optionId: 'extend' }, 409)
})

test('Live Desk extend_continuation re-arms paused work, invalidates the old card, and runs the next hop', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, { probes: { readFile: async () => 'ready' }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) await tool.execute(attempts(h).length === 1 ? { ...pause, recheckAfterSeconds: 300 } : done)
    return ''
  } })
  const { loop } = await capture(h, file('/first'), { prompt, maxHops: 1 })
  await status(h, loop.id, 'escalated')
  const [card] = JSON.parse((await chat(h))[0]!.refs_json)
  await h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'extend_continuation' })
  const finished = await status(h, loop.id, 'done')
  assert.equal(finished.continuation?.canExtend, false)
  assert.equal(attempts(h).length, 2)
  await h.send('POST', `/attention/touches/${card.touchId}/react`, { optionId: 'extend' }, 409)
})

test('manual drop ignores a late settlement that returns after cancellation and keeps closed-loop startup recovery silent', async (t) => {
  const entered = deferred<void>()
  const release = deferred<void>()
  const settled = deferred<void>()
  const now = at(7, 9)
  const h = await createAttentionHarness(t, emptyFocus, { clock: () => now, probes: { readFile: async () => 'ready' }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) {
      entered.resolve()
      await release.promise
      // Even if a provider returns plain text after cancellation, late persistence must drop it cleanly.
      settled.resolve()
      return '迟到的模型输出'
    }
    return ''
  } })
  const { loop } = await capture(h, file('/first'))
  await entered.promise
  await status(h, loop.id, 'running')
  await h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'drop', note: '不再核实' })
  release.resolve()
  await settled.promise
  await sleep(30)
  const dropped = await status(h, loop.id, 'cancelled')
  assert.equal(dropped.state, 'dropped')
  assert.equal(dropped.closeNote, '不再核实')
  assert.deepEqual(await chat(h), [])

  // Persisted running row on an already-closed loop is silently cancelled on daemon startup.
  await h.exec((db) => db.prepare(`UPDATE loop_continuations SET status = 'running', run_id = 'stale-closed-run' WHERE loop_id = ?`).run(loop.id))
  await h.runtime.dispose()
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = h.stateDir
  const daemon = await startTestDaemon({ port: 0, connectors: { autoPoll: false }, attention: { clock: () => now } }).finally(() => {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  })
  try {
    const attention = await daemon.runtime.runPromise(AttentionService)
    const store = await daemon.runtime.runPromise(SqliteStore)
    await daemon.runtime.runPromise(attention.initialize())
    const after = (await daemon.runtime.runPromise(attention.ledger())).items.find((item) => item.id === loop.id)!
    assert.equal(after.continuation?.status, 'cancelled')
    assert.deepEqual(await daemon.runtime.runPromise(store.read((db) => db.prepare('SELECT content FROM messages').all())), [])
  } finally { await daemon.stop() }
})

test('validateUnattendedReadOnlyCommand allows strict read-only commands and blocks expansions, writers, and non-whitelisted clients', () => {
  for (const allowed of [
    'cat /tmp/report.txt',
    "head -n 20 /tmp/report.txt | grep 'ready' | wc -l",
    "grep '#ready' /tmp/report.txt | uniq -c",
    'uniq -c /tmp/report.txt',
    'git rev-parse --short HEAD',
    'git -C /tmp/repo log --no-ext-diff --no-textconv --oneline -5',
    'git diff --no-ext-diff --no-textconv --stat -- README.md',
    'gh pr view 42 -R org/repo --json state',
    'gh pr checks 42 --repo=org/repo',
  ]) {
    assert.equal(validateUnattendedReadOnlyCommand(allowed), allowed)
  }
  for (const blocked of [
    'echo $HOME',
    'cat ~/secret',
    'ls /tmp/*',
    'cat /tmp/a \\',
    'rm -rf /tmp/demo',
    'sed -i s/a/b/ /tmp/a',
    "echo 'pwned' | uniq - /tmp/target-file",
    'uniq /tmp/in /tmp/out',
    'uniq -c /tmp/in /tmp/out',
    'uniq -- /tmp/in /tmp/out',
    'curl https://example.com',
    'jq . /tmp/a.json',
    'awk \'{print}\' /tmp/a',
    'python3 -c \'print(1)\'',
    'herdr status',
    'git log --oneline -5',
    'git -C /tmp/repo diff HEAD -- --no-ext-diff --no-textconv',
    'git -C /tmp/repo diff # --no-ext-diff --no-textconv',
    'git -C /tmp/repo log --no-ext-diff # --no-textconv',
    'git -c core.pager=sh log --no-ext-diff --no-textconv',
    'git push origin main',
    'gh api repos/org/repo',
    'gh pr view 42 --jq \'.title\'',
    'gh pr view 42 --web',
    'gh pr merge 42',
  ]) {
    assert.throws(() => validateUnattendedReadOnlyCommand(blocked), (error: unknown) => error instanceof ValidationError, blocked)
  }
  // validateReadOnlyRecheckCommand must also reject uniq output-file writes while allowing pipeline uniq.
  assert.equal(validateReadOnlyRecheckCommand('cat /tmp/report.txt | uniq -c'), 'cat /tmp/report.txt | uniq -c')
  for (const uniqWrite of ["echo 'pwned' | uniq - /tmp/target-file", 'uniq /tmp/in /tmp/out']) {
    assert.throws(() => validateReadOnlyRecheckCommand(uniqWrite), (error: unknown) => error instanceof ValidationError, uniqWrite)
  }
})
