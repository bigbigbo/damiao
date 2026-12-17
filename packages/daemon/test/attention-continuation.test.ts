import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { AttentionLedger, CaptureLoopInput, ValidationError, type AttentionConfig, type CaptureLoopReceipt, type LoopContinuationStatus, type LoopProbeBinding } from '@damiao/contracts'
import { Schema } from 'effect'
import { CONTINUATION_MAX_HOP_MS, CONTINUATION_MAX_TOKENS } from '../src/contexts/attention/domain.js'
import { AttentionService } from '../src/contexts/attention/infra.js'
import { catastrophicBashReason, herdrLifecycleBashReason, validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand } from '../src/contexts/brain/command-guards.js'
import { TOKEN_BUDGET_EXHAUSTED_MESSAGE, type InferenceRequest } from '../src/contexts/brain/domain.js'
import { AmbientContextService } from '../src/contexts/connectors/domain.js'
import { SqliteStore } from '../src/platform/sqlite-store.js'
import { at, createAttentionHarness } from './fixtures/attention-harness.js'
import { startTestDaemon } from './fixtures/start-daemon.js'

type Harness = Awaited<ReturnType<typeof createAttentionHarness>>
const emptyFocus = '# 目标与在跟的事\n'
const file = (path: string): LoopProbeBinding => ({ kind: 'file', args: { path, contains: 'ready' } })
const prompt = '核实交付物是否就绪，给出本次检查的结论。'
const done = { outcome: 'done', report: '交付物内容已核实。' }
const pause = { outcome: 'wait', stageNote: '已校验输入，等待下一次读取', summary: '输入校验通过，尚待核实输出。' }
const exec = promisify(execFile)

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
const waiverState = (h: Harness, id: string) => h.sql<{ budget_waived: number }>('SELECT budget_waived FROM loop_continuations WHERE loop_id = ?', id)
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
  request.onUsage?.({ input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, total: tokens, effective: tokens })
}

test('E3 probe wakes an opted-in loop once and delivers a single final report without a card', async (t) => {
  let now = at(7, 9)
  let content = 'pending'
  const clock = () => now
  const h = await createAttentionHarness(t, emptyFocus, { clock, probes: { readFile: async () => content }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) {
      const tools = new Map(request.tools.map((tool) => [tool.name, tool]))
      for (const name of ['herdr_status', 'search_conversations', 'connector_fixture_inspect', 'mcp_fixture__lookup']) {
        assert.equal(tools.get(name)?.readOnly, true, name)
      }
      for (const name of ['herdr_dispatch', 'herdr_cleanup', 'connector_fixture_update', 'mcp_fixture__update', 'asset_path']) {
        assert.equal(tools.has(name), false, name)
      }
      assert.deepEqual(await tools.get('connector_fixture_inspect')?.execute({}), { ready: true })
      assert.deepEqual(await tools.get('mcp_fixture__lookup')?.execute({}), { toolName: 'lookup' })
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
      request.onUsage?.({ input: 111, output: 10, cacheRead: 1801, cacheWrite: 19, total: 1941, effective: 321 })
      await tool.execute(done)
    }
    return ''
  } })
  const { connectorRegistry } = await h.runtime.runPromise(AmbientContextService)
  connectorRegistry.register({
    id: 'fixture-inspection', kind: 'local-plugin', name: 'Fixture inspection', description: 'Inspection fixture', configSchema: [],
    async probe() { return { status: 'ready', detail: 'ok' } },
    getTools: () => [
      { name: 'connector_fixture_inspect', description: 'Inspect fixture', readOnly: true, async execute() { return { ready: true } } },
      { name: 'connector_fixture_update', description: 'Update fixture', readOnly: false, async execute() { throw new Error('mutation') } },
    ],
  })
  connectorRegistry.register({
    id: 'mcp:fixture', kind: 'mcp', name: 'Fixture MCP', description: 'MCP fixture',
    tools: [
      { name: 'lookup', description: 'Inspect fixture', readOnly: true },
      { name: 'update', description: 'Update fixture', readOnly: false },
    ],
    async callTool(toolName) { return { toolName } },
  })
  await connectorRegistry.updateConfig('fixture-inspection', { enabled: true })
  await connectorRegistry.updateConfig('mcp:fixture', { enabled: true })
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
    probes: { run: async (bin, args, options) => {
      const { stdout } = await exec(bin, [...args], { cwd: options?.cwd, timeout: options?.timeoutMs, signal: options?.signal })
      return { stdout, exitCode: 0 }
    }, readFile: async (path) => {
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
  const expression = String.raw`.items[] | "\(.name)"`
  await writeFile(join(h.root, 'inspect-fixture'), `#!/bin/sh\n[ "$2" = '${expression}' ] || exit 1\nprintf 'ready\\n'\n`, { mode: 0o700 })
  const command = `./inspect-fixture --jq '${expression}' | grep -E 'ready|complete'`
  const { loop } = await capture(h, { kind: 'shell_ro', args: { command, cwd: h.root, expect: '^ready$' } })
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

test('settlement priority preserves escalate at daily cap and allows wait at the per-hop ceiling when daily headroom remains', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, {
    config: { continuationDailyCap: 240_000, dailyTokenCap: 300_000 },
    probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      const tool = settleTool(request)
      if (!tool) return ''
      const attemptNo = attempts(h).length
      if (attemptNo === 1) {
        assert.equal(request.tokenBudget, CONTINUATION_MAX_TOKENS)
        metered(request, CONTINUATION_MAX_TOKENS)
        await tool.execute({ ...pause, recheckAfterSeconds: 300 })
        return ''
      }
      if (attemptNo === 2) {
        assert.equal(request.tokenBudget, 40_000)
        metered(request, 40_000)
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
})

test('unlimited continuation persists across config patches, bypasses the shared cap and still stops at the single-hop fuse', async (t) => {
  const now = at(7, 9)
  const h = await createAttentionHarness(t, emptyFocus, {
    clock: () => now,
    probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      if (!settleTool(request)) return ''
      assert.equal(request.tokenBudget, CONTINUATION_MAX_TOKENS)
      metered(request, CONTINUATION_MAX_TOKENS)
      return 'No settlement even though the final response reached the fuse.'
    },
  })
  const defaults = await h.api<AttentionConfig>('/attention/config')
  assert.deepEqual([defaults.dailyTokenCap, defaults.continuationDailyCap], [1_000_000, 500_000])
  await h.exec((db) => db.prepare(`INSERT INTO proactive_token_usage (id, kind, tokens_total, created_at)
    VALUES ('prior-usage', 'agent_patrol', 120, ?)`).run(now.toISOString()))
  const updated = await h.send<AttentionConfig>('PUT', '/attention/config', { dailyTokenCap: 100, continuationDailyCap: null })
  assert.equal(updated.continuationDailyCap, null)
  await h.send('PUT', '/attention/config', { dailyQuota: 2 })
  assert.equal((await h.api<AttentionConfig>('/attention/config')).continuationDailyCap, null)
  assert.equal(JSON.parse(await readFile(join(h.stateDir, 'attention-config.json'), 'utf8')).continuationDailyCap, null)

  const { loop } = await capture(h, file('/unlimited'))
  const stopped = await status(h, loop.id, 'escalated')
  assert.equal(stopped.continuation?.canExtend, false)
  const [message] = await chat(h)
  assert.match(message!.content, /调用量已达到单轮安全上限，已熔断暂停/u)
  const [card] = JSON.parse(message!.refs_json)
  assert.deepEqual(card.options.map((option: { action: string }) => option.action), ['ack'])
  assert.deepEqual(await h.sql('SELECT reason_codes_json FROM touches WHERE id = ?', card.touchId),
    [{ reason_codes_json: '["continuation_budget_stopped"]' }])
  await h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'extend_continuation' }, 400)
  await h.send('POST', `/attention/touches/${card.touchId}/react`, { optionId: 'ack' })
  const { budget } = await ledger(h)
  assert.deepEqual([budget.continuationCap, budget.continuationTokens, budget.spentTokens], [null, 200_000, 200_120])
  assert.deepEqual(await h.sql('SELECT tokens_used, resume_touch_id FROM loop_continuations WHERE loop_id = ?', loop.id),
    [{ tokens_used: 200_000, resume_touch_id: null }])
  const finite = await h.send<AttentionConfig>('PUT', '/attention/config', { continuationDailyCap: 0 })
  assert.equal(finite.continuationDailyCap, 0)
  const next = await capture(h, file('/finite'))
  assert.equal((await status(h, next.loop.id, 'escalated')).continuation?.extendKind, 'daily_budget_waiver')
  assert.equal(attempts(h).length, 1)
})

test('daily exhaustion after wait offers a waiver that lasts exactly five hops and then clears', async (t) => {
  let now = at(7, 9)
  const clock = () => now
  const h = await createAttentionHarness(t, emptyFocus, {
    clock, config: { dailyTokenCap: 100 }, probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      const tool = settleTool(request)
      if (tool) {
        assert.equal(request.tokenBudget, attempts(h).length === 1 ? 100 : CONTINUATION_MAX_TOKENS)
        metered(request, 100)
        await tool.execute({ ...pause, recheckAfterSeconds: 120 })
      }
      return ''
    },
  })
  const { loop } = await capture(h, file('/wait-at-daily-cap'))
  const stopped = await status(h, loop.id, 'escalated')
  assert.equal(stopped.continuation?.extendKind, 'daily_budget_waiver')
  const [message] = await chat(h)
  assert.match(message!.content, /今日后台核实额度已用完/u)
  const [card] = JSON.parse(message!.refs_json)
  assert.equal(card.options[0].label, '豁免今日上限并继续盯 5 轮')
  await h.send('POST', `/attention/touches/${card.touchId}/react`, { optionId: 'extend' })
  const resumed = await status(h, loop.id, 'waiting')
  assert.equal(resumed.continuation?.hopsUsed, 1)
  assert.deepEqual(await waiverState(h, loop.id), [{ budget_waived: 1 }])
  await h.send('POST', `/attention/touches/${card.touchId}/react`, { optionId: 'extend' }, 409)

  for (const minute of [2, 4, 6, 8]) {
    now = at(7, 9, minute)
    await tick(h, clock)
    await status(h, loop.id, minute === 8 ? 'escalated' : 'waiting')
  }
  assert.equal(attempts(h).length, 6)
  const messages = await chat(h)
  assert.equal(messages.length, 2)
  assert.match(messages[1]!.content, /已跑完 5 轮/u)
  assert.equal(JSON.parse(messages[1]!.refs_json)[0].options[0].label, '继续盯 5 轮')
  assert.deepEqual(await waiverState(h, loop.id), [{ budget_waived: 0 }])
})

test('an ordinary limit extension cannot waive the daily cap, but an explicit Live Desk waiver runs and clears on done', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, { probes: { readFile: async () => 'ready' }, infer: async (request) => {
    const tool = settleTool(request)
    if (tool) await tool.execute(attempts(h).length === 1 ? { ...pause, recheckAfterSeconds: 300 } : done)
    return ''
  } })
  const { loop } = await capture(h, file('/limit'), { prompt, maxHops: 1 })
  await status(h, loop.id, 'escalated')
  await h.send('PUT', '/attention/config', { continuationDailyCap: 0 })
  const extend = () => h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'extend_continuation' })
  await extend()
  assert.equal((await status(h, loop.id, 'escalated')).continuation?.extendKind, 'daily_budget_waiver')
  assert.deepEqual(await waiverState(h, loop.id), [{ budget_waived: 0 }])
  assert.equal(attempts(h).length, 1)
  await extend()
  await status(h, loop.id, 'done')
  assert.equal(attempts(h)[1]?.tokenBudget, CONTINUATION_MAX_TOKENS)
  assert.deepEqual(await waiverState(h, loop.id), [{ budget_waived: 0 }])
  assert.equal((await chat(h)).length, 3)
})

test('token-budget abort offers a waiver at the daily cap but not when the waived hop trips its own fuse', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, {
    config: { continuationDailyCap: 50 }, probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      if (!settleTool(request)) return ''
      const first = attempts(h).length === 1
      assert.equal(request.tokenBudget, first ? 50 : CONTINUATION_MAX_TOKENS)
      metered(request, request.tokenBudget!)
      throw new Error(TOKEN_BUDGET_EXHAUSTED_MESSAGE)
    },
  })
  const { loop } = await capture(h, file('/fuel'))
  await status(h, loop.id, 'escalated')
  const [offer] = JSON.parse((await chat(h))[0]!.refs_json)
  await h.send('POST', `/attention/touches/${offer.touchId}/react`, { optionId: 'extend' })
  assert.equal((await status(h, loop.id, 'escalated')).continuation?.canExtend, false)
  const [, message] = await chat(h)
  assert.match(message!.content, /调用量已达到单轮安全上限/u)
  assert.deepEqual(JSON.parse(message!.refs_json)[0].options.map((option: { action: string }) => option.action), ['ack'])
  assert.deepEqual(await waiverState(h, loop.id), [{ budget_waived: 0 }])
})

test('hitting the token fuse at the exact daily cap is ack-only', async (t) => {
  const h = await createAttentionHarness(t, emptyFocus, {
    config: { continuationDailyCap: CONTINUATION_MAX_TOKENS }, probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      if (!settleTool(request)) return ''
      assert.equal(request.tokenBudget, CONTINUATION_MAX_TOKENS)
      metered(request, CONTINUATION_MAX_TOKENS)
      throw new Error(TOKEN_BUDGET_EXHAUSTED_MESSAGE)
    },
  })
  const { loop } = await capture(h, file('/exact-cap'))
  const stopped = await status(h, loop.id, 'escalated')
  assert.equal(stopped.continuation?.canExtend, false)
  const [message] = await chat(h)
  assert.match(message!.content, /调用量已达到单轮安全上限/u)
  assert.deepEqual(JSON.parse(message!.refs_json)[0].options.map((option: { action: string }) => option.action), ['ack'])
  const { continuationTokens, continuationCap } = (await ledger(h)).budget
  assert.equal(continuationTokens, continuationCap)
})

test('a mid-hop cap raise lets a truncated hop retry within the original window', async (t) => {
  const clock = () => at(7, 9)
  const entered = deferred<void>()
  const release = deferred<void>()
  const h = await createAttentionHarness(t, emptyFocus, {
    clock, config: { continuationDailyCap: 50 }, probes: { readFile: async () => 'ready' },
    infer: async (request) => {
      const tool = settleTool(request)
      if (!tool) return ''
      if (attempts(h).length === 1) {
        entered.resolve()
        await release.promise
        assert.equal(request.tokenBudget, 50)
        metered(request, 50)
        throw new Error(TOKEN_BUDGET_EXHAUSTED_MESSAGE)
      }
      assert.equal(request.tokenBudget, 450)
      metered(request, 25)
      await tool.execute(done)
      return ''
    },
  })
  const { loop } = await capture(h, file('/cap-raised'), { prompt, maxHops: 2 })
  await entered.promise
  const deadline = () => h.sql('SELECT deadline_at FROM loop_continuations WHERE loop_id = ?', loop.id)
  let originalDeadline
  try {
    originalDeadline = await deadline()
    await h.send('PUT', '/attention/config', { continuationDailyCap: 500 })
  } finally { release.resolve() }
  const waiting = await status(h, loop.id, 'waiting')
  assert.equal(waiting.continuation?.hopsUsed, 1)
  assert.equal(waiting.continuation?.canExtend, false)
  assert.deepEqual(await chat(h), [])

  await tick(h, clock)
  assert.equal((await status(h, loop.id, 'done')).continuation?.hopsUsed, 2)
  assert.deepEqual(await deadline(), originalDeadline)
  const [first, second] = attempts(h).map((request) => JSON.parse(request.context.message.content))
  assert.equal(second.triggerEvidence, first.triggerEvidence)
  assert.equal((await ledger(h)).budget.continuationTokens, 75)
})

test('re-arming or cancelling a waiting extension discards its daily waiver', async (t) => {
  let content = 'ready'
  const h = await createAttentionHarness(t, emptyFocus, {
    config: { continuationDailyCap: 0 }, probes: { readFile: async () => content },
    infer: async (request) => {
      await settleTool(request)?.execute({ ...pause, recheckAfterSeconds: 120 })
      return ''
    },
  })
  const startWaived = async (path: string) => {
    const { loop } = await capture(h, file(path))
    await status(h, loop.id, 'escalated')
    await h.send('PATCH', `/attention/loops/${loop.id}`, { action: 'extend_continuation' })
    await status(h, loop.id, 'waiting')
    assert.deepEqual(await waiverState(h, loop.id), [{ budget_waived: 1 }])
    return loop.id
  }
  const cancelled = await startWaived('/cancel-waiver')
  await h.send('PATCH', `/attention/loops/${cancelled}`, { action: 'drop' })
  await status(h, cancelled, 'cancelled')
  assert.deepEqual(await waiverState(h, cancelled), [{ budget_waived: 0 }])

  const rearmed = await startWaived('/re-arm-waiver')
  content = 'pending'
  await h.send('POST', '/attention/loops', { loopId: rearmed, title: '交付物检查', probe: file('/replacement'), continuation: { prompt } }, 201)
  await status(h, rearmed, 'armed')
  assert.deepEqual(await waiverState(h, rearmed), [{ budget_waived: 0 }])
})

test('a stalled hop honors the ten-minute fuse or the nearer overall deadline even at the daily cap', async (t) => {
  let now = at(7, 9)
  const clock = () => now
  const timeouts: number[] = []
  const expectedRemainder = 8 * 60_000
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== CONTINUATION_MAX_HOP_MS && ms !== expectedRemainder) return timeout(ms)
    timeouts.push(ms)
    return timeout(25)
  })
  const h = await createAttentionHarness(t, emptyFocus, {
    clock, config: { continuationDailyCap: 50 }, probes: { readFile: async () => 'ready' },
  })
  h.attention.bindBrain({
    activeTurns: () => 0,
    async continueLoop(attempt, signal) {
      if (attempt.title === '短窗口' && attempt.hop === 1) {
        return { settlement: { ...pause, outcome: 'wait', recheckAfterSeconds: 120 } }
      }
      attempt.reportUsage(attempt.tokenBudget)
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { failure: 'aborted' }
    },
  })
  const slow = await capture(h, file('/stalled'))
  assert.equal((await status(h, slow.loop.id, 'escalated')).continuation?.canExtend, false)
  const [message] = await chat(h)
  assert.match(message!.content, /耗时达到单轮安全上限/u)
  assert.deepEqual(JSON.parse(message!.refs_json)[0].options.map((option: { action: string }) => option.action), ['ack'])
  assert.equal((await ledger(h)).budget.continuationTokens, 50)
  await h.send('PUT', '/attention/config', { continuationDailyCap: 100 })
  const { loop } = await h.send<CaptureLoopReceipt>('POST', '/attention/loops', {
    title: '短窗口', fulfillment: true, probe: file('/short'), continuation: { prompt, maxDurationMinutes: 10 },
  }, 201)
  await status(h, loop.id, 'waiting')
  now = at(7, 9, 2)
  await tick(h, clock)
  const limit = await status(h, loop.id, 'escalated')
  assert.equal(limit.continuation?.canExtend, true)
  assert.equal(limit.continuation?.extendKind, undefined)
  assert.match((await chat(h))[1]!.content, /总时长上限/u)
  assert.deepEqual(timeouts, [CONTINUATION_MAX_HOP_MS, CONTINUATION_MAX_HOP_MS, expectedRemainder])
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
  let shellRuns = 0
  const h = await createAttentionHarness(t, emptyFocus, { probes: {
    readFile: async () => { throw new Error('enoent') },
    run: async () => { shellRuns++; return { stdout: 'ok', exitCode: 0 } },
  } })
  await h.send('POST', '/attention/loops', { title: '无探针续跑', continuation: { prompt } }, 400)
  await h.send('POST', '/attention/loops', { title: '不可读探针', probe: file('/missing'), continuation: { prompt } }, 400)
  await h.send('POST', '/attention/loops', {
    title: '越权命令探针',
    probe: { kind: 'shell_ro', args: { command: 'herdr agent start worker', expect: 'ok' } },
    continuation: { prompt },
  }, 400)
  await h.send('POST', '/attention/loops', {
    title: '缺少完成判据的 shell_ro 探针',
    probe: { kind: 'shell_ro', args: { command: 'echo ready' } },
    continuation: { prompt },
  }, 400)
  assert.equal(shellRuns, 0)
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

test('both recheck validators allow arbitrary inspection CLIs and preserve quoted or escaped pipes', () => {
  for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
    for (const command of [
      String.raw`gh api /items --jq '.items[] | "\(.name)"' | grep -E 'foo|bar'`,
      String.raw`custom-inspector --filter="\"name\" | \"state\"" | wc -l`,
      String.raw`printf '%s' foo\|bar | grep 'foo|bar'`,
      "printf '%s' 'literal | herdr agent start worker | rm -rf /'",
      "MODE='young|old' custom-inspector list | grep 'PATH=/example'",
      'gh run list --json status',
      'kubectl get pods',
      'az pipelines runs show --id 1',
      'herdr status',
      'git log --oneline -5',
    ]) assert.equal(validate(command), command)
  }
})

test('both recheck validators apply the same hard fences to every pipeline stage', () => {
  const blocked: [string, RegExp][] = [
    ['', /不能为空/u], ['  ', /不能为空/u], ["grep 'foo|bar", /未闭合/u], ['grep "foo|bar', /未闭合/u],
    [String.raw`grep "foo|\"bar`, /未闭合/u],
    ['pwd\n', /控制字符/u], ['\rpwd', /控制字符/u], ['pwd\nls', /控制字符/u], ['pwd \x00', /控制字符/u], ['pwd\x1b', /控制字符/u],
    ['LD_PRELOAD=/example custom-inspector list', /LD_PRELOAD/u],
    ["printf 'a|b' | LANG=C PATH='/example a|b' custom-inspector list", /PATH/u],
    ['env -i BASH_ENV=/example custom-inspector list', /BASH_ENV/u],
    ['DYLD_INSERT_LIBRARIES=/example custom-inspector list', /DYLD_INSERT_LIBRARIES/u],
    ['NODE_OPTIONS=--version custom-inspector list', /NODE_OPTIONS/u],
    ['rm -rf /', /recursive delete/u], ['rm -rf "$HOME"', /recursive delete/u],
    ["printf 'a|b' | /bin/rm -rf /", /recursive delete/u],
    ['git -C /example push --force origin main', /git push --force/u],
    ['sudo custom-inspector list', /privilege escalation/u],
    ['dd if=/dev/zero of=/dev/example', /raw disk/u], ['mkfs.ext4 /dev/example', /disk formatting/u],
    ["printf 'a|b' | herdr agent start worker", /herdr_dispatch/u],
    ["printf 'a|b' | herdr worktree remove --force", /herdr_cleanup/u],
    ["printf 'a|b' >|'herdr-settings.json'", /Herdr 设置/u],
    ['curl -X PUT http://127.0.0.1/v2/herdr/settings', /Herdr 设置/u],
  ]
  for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
    for (const [command, message] of blocked) {
      assert.throws(() => validate(command), (error: unknown) =>
        error instanceof ValidationError && message.test(error.message), JSON.stringify(command))
    }
  }
})

test('shell fences inspect command substitutions at every depth but not quoted literal data', () => {
  const catastrophic: [string, RegExp][] = [
    ['echo "$(rm -rf /)"', /recursive delete/u],
    ['echo "`rm -rf /`"', /recursive delete/u],
    ['echo "`echo \\`rm -rf /\\``"', /recursive delete/u],
    ['echo "$(git push --force origin main)"', /git push --force/u],
    ['echo "$(mkfs.ext4 /dev/example)"', /disk formatting/u],
    [`printf '%s' "$(printf '%s' ")" 'x|y'; (echo "$(git push --force origin main)"))"`, /git push --force/u],
  ]
  const herdr: [string, RegExp][] = [
    ['echo "$(herdr agent start worker)"', /herdr_dispatch/u],
    ['echo "`herdr worktree remove --force`"', /herdr_cleanup/u],
    ['grep "$(printf x > herdr-settings.json)" /dev/null', /Herdr 设置/u],
  ]
  for (const [command, reason] of catastrophic) assert.match(catastrophicBashReason(command) ?? '', reason, command)
  for (const [command, reason] of herdr) assert.match(herdrLifecycleBashReason(command) ?? '', reason, command)

  const backgroundOnly: [string, RegExp][] = [
    ['echo "$(sudo id)"', /privilege escalation/u],
    ['echo "$(dd if=/dev/zero of=/dev/example)"', /raw disk/u],
    ['echo "$(echo "$(PATH=/example custom-inspector)")"', /PATH/u],
    ['echo "`LD_PRELOAD=/example custom-inspector`"', /LD_PRELOAD/u],
    ['echo "$(printf x\n)"', /控制字符/u],
    ['echo "`printf x\x1b`"', /控制字符/u],
    ['echo "$(printf x"', /无法安全解析/u],
    ['echo "`printf x"', /无法安全解析/u],
  ]
  for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
    for (const [command, reason] of [...catastrophic, ...herdr, ...backgroundOnly]) {
      assert.throws(() => validate(command), reason, JSON.stringify(command))
    }
    for (const command of [
      "printf '%s' '$(rm -rf /)' '`herdr agent start worker`'",
      'echo "\\$(rm -rf /) \\`herdr agent start worker\\`"',
      `printf '%s' "$(cat 'herdr-settings.json' | grep '(a|b)')" | grep 'file|name'`,
      `printf '%s' "$(printf '%s' case)"`,
    ]) {
      assert.equal(validate(command), command)
      assert.equal(catastrophicBashReason(command), undefined, command)
      assert.equal(herdrLifecycleBashReason(command), undefined, command)
    }
  }
})

test('shell fences decode escaped quotes in double-quoted backtick substitutions', () => {
  const catastrophic = 'echo "`sh -c \\"rm -rf /\\"`"'
  const herdr = 'echo "`sh -c \\"herdr agent start worker\\"`"'
  const incomplete = 'echo "`sh -c \\"echo ready`"'
  assert.match(catastrophicBashReason(catastrophic) ?? '', /recursive delete/u)
  assert.match(herdrLifecycleBashReason(herdr) ?? '', /herdr_dispatch/u)
  assert.match(catastrophicBashReason(incomplete) ?? '', /无法安全解析/u)
  assert.match(herdrLifecycleBashReason(incomplete) ?? '', /无法安全解析/u)

  for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
    assert.throws(() => validate(catastrophic), /recursive delete/u)
    assert.throws(() => validate(herdr), /herdr_dispatch/u)
    assert.throws(() => validate(incomplete), /无法安全解析/u)
    for (const command of [
      'echo "`sh -c \\"printf \'%s\' \'rm -rf /\'\\"`"',
      'echo `printf \'%s\' \\"`',
    ]) {
      assert.equal(validate(command), command)
      assert.equal(catastrophicBashReason(command), undefined, command)
      assert.equal(herdrLifecycleBashReason(command), undefined, command)
    }
  }
})

test('shell fences inspect the env -P command and reject its alternate path only in rechecks', () => {
  for (const option of ['-P /usr/bin', '-P/usr/bin', '-iP /usr/bin', '-vP/usr/bin']) {
    const catastrophic = `env ${option} rm -rf /`
    const herdr = `env ${option} herdr agent start worker`
    const allowed = `env ${option} git status --short`
    assert.match(catastrophicBashReason(catastrophic) ?? '', /recursive delete/u, catastrophic)
    assert.match(herdrLifecycleBashReason(herdr) ?? '', /herdr_dispatch/u, herdr)
    assert.equal(catastrophicBashReason(allowed), undefined, allowed)
    assert.equal(herdrLifecycleBashReason(allowed), undefined, allowed)
    for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
      assert.throws(() => validate(allowed), /敏感环境变量 PATH/u, allowed)
    }
  }
  for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
    for (const command of ['env -iuP git status --short', "env -- printf '%s' -P"]) {
      assert.equal(validate(command), command)
    }
  }
})

test('shell fences follow interpreter flags, builtin and env split-string arguments', () => {
  const catastrophic = [
    'sh -c -- "rm -rf /"',
    'sh -c -e "rm -rf /"',
    'sh -ec "rm -rf /"',
    'sh -ce -o errexit -- "rm -rf /"',
    'ksh -c "rm -rf /"',
    'builtin eval "rm -rf /"',
    'env -S "rm -rf /"',
    'env --split-string="rm -rf" /',
    `env -iS 'sh -ec' 'rm -rf /'`,
  ]
  const herdr = [
    'bash -c -- "herdr agent start worker"',
    'bash -c --noprofile "herdr agent start worker"',
    '/bin/ksh -ec "herdr agent start worker"',
    `env --split-string 'herdr agent start' worker`,
  ]
  for (const command of catastrophic) assert.match(catastrophicBashReason(command) ?? '', /recursive delete/u, command)
  for (const command of herdr) assert.match(herdrLifecycleBashReason(command) ?? '', /herdr_dispatch/u, command)
  for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
    for (const command of catastrophic) assert.throws(() => validate(command), /recursive delete/u, command)
    for (const command of herdr) assert.throws(() => validate(command), /herdr_dispatch/u, command)
    assert.throws(() => validate('sh -c -- "PATH=/example custom-inspector"'), /PATH/u)
    assert.throws(() => validate('env -S "FOO=1 LD_PRELOAD=/example custom-inspector"'), /LD_PRELOAD/u)
    for (const command of [
      `env -S 'sh -ec' -- 'custom-inspector list | grep "a|b"'`,
      `ksh -c 'git status --short | grep "a|b"'`,
    ]) assert.equal(validate(command), command)
  }
})

test('recheck rejects sensitive environment declarations in compound and nested commands', () => {
  for (const validate of [validateReadOnlyRecheckCommand, validateUnattendedReadOnlyCommand]) {
    for (const [command, reason] of [
      ['export LD_PRELOAD=/example.so && custom-inspector', /LD_PRELOAD/u],
      ['export PATH=/example; custom-inspector', /PATH/u],
      ['declare -x LD_PRELOAD=/example.so || custom-inspector', /LD_PRELOAD/u],
      ['typeset -x NODE_OPTIONS+=--version; custom-inspector', /NODE_OPTIONS/u],
      ['local BASH_ENV', /BASH_ENV/u],
      ['readonly PATH=/example; custom-inspector', /PATH/u],
      ['echo "$(readonly LD_PRELOAD=/example.so)"', /LD_PRELOAD/u],
      ['echo "$(export DYLD_INSERT_LIBRARIES=/example)"', /DYLD_INSERT_LIBRARIES/u],
    ] as const) assert.throws(() => validate(command), reason, command)
    for (const command of [
      "export MODE='read|test' && custom-inspector list || printf '%s' 'export PATH=/example'",
      "readonly MODE='read|test' && custom-inspector list || printf '%s' 'readonly PATH=/example'",
    ]) assert.equal(validate(command), command)
  }
})
