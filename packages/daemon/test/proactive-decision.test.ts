import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  DecisionError, selectDecisionEngine,
  type Account, type DecisionGroup, type DecisionPort, type TextModel, type Usage,
} from '../src/contexts/proactive/decision.js'

async function fixture(t: TestContext) {
  const directory = join(process.cwd(), `.decision-test-${randomUUID()}`)
  const pi = join(directory, 'pi')
  await mkdir(pi, { recursive: true, mode: 0o700 })
  const names = ['GEMINI_API_KEY', 'TYPESAFE_API_KEY', 'PI_CODING_AGENT_DIR'] as const
  const before = names.map((name) => process.env[name])
  t.after(async () => {
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name]
      else process.env[name] = before[i]
    })
    await rm(directory, { recursive: true, force: true })
  })
  delete process.env.GEMINI_API_KEY
  delete process.env.TYPESAFE_API_KEY
  process.env.PI_CODING_AGENT_DIR = pi
  return { directory, pi }
}

function accounting() {
  const upper: Usage[] = []
  const actual: Usage[] = []
  const account: Account = async (reserved, call) => {
    upper.push(reserved)
    return call((observed) => actual.push(observed))
  }
  return { account, upper, actual }
}

const group = (id: string, summary = `Review ${id}`, text = `Full evidence for ${id}`): DecisionGroup => ({ id, summary, text })
const signal = () => new AbortController().signal
const reason = (expected: DecisionError['reason']) => (error: unknown) =>
  error instanceof DecisionError && error.reason === expected && error.message === `Proactive decision: ${expected}`

type Question = { type: 'noul' | 'choice' | 'score'; instructions: string; criteria?: Record<string, string> | string[] }
interface NativeRequest { model: string; input?: string; state?: string; questions: Record<string, Question> }
type NativeResult = ReturnType<typeof resultFor>
function nativeRequest(init: RequestInit | undefined): NativeRequest {
  assert.equal(init?.method, 'POST')
  assert.equal(init?.redirect, 'error')
  assert.ok(init.signal instanceof AbortSignal)
  assert.equal(typeof init.body, 'string')
  return JSON.parse(init.body as string) as NativeRequest
}

function resultFor(body: NativeRequest, picks: {
  relevant?: Readonly<Record<string, number>>; collision?: Readonly<Record<string, number>>
  best?: string; update?: string; speak?: string; ring?: number
} = {}) {
  const gemini = body.model === 'gemini-decision-2'
  const answers: Record<string, Record<string, unknown>> = Object.fromEntries(Object.entries(body.questions).map(([name, q]) => {
    const label = name.split('_')[0]!
    if (q.type === 'noul') {
      const noul = name.endsWith('_collision') ? picks.collision?.[label] ?? 0
        : name.endsWith('_relevant') || name.endsWith('_catalog') ? picks.relevant?.[label] ?? 0.99
        : name.endsWith('_ring') ? picks.ring ?? 0 : 0.99
      return [name, { type: 'noul', noul, ...(gemini ? { confidence: Math.max(noul, 1 - noul) } : {}) }]
    }
    if (q.type === 'choice') {
      const choice = name === 'best' ? picks.best ?? 'g_none' : (name.endsWith('_update') ? picks.update : picks.speak) ?? 'none'
      const probabilities = Object.fromEntries(Object.keys(q.criteria!).map((option) => [option, option === choice ? 1 : 0]))
      return [name, { type: 'choice', choice, probabilities, confidence: 1 }]
    }
    const levels = Object.entries(q.criteria!)
    const probabilities = Object.fromEntries(levels.map(([i]) => [i, Number(i) === levels.length - 1 ? 1 : 0]))
    return [name, { type: 'score', score: levels.length - 1, probabilities, legend: Object.fromEntries(levels), confidence: 1 }]
  }))
  return {
    answers,
    ...(gemini ? {} : { model: body.model }),
    usage: gemini ? { total_input_tokens: 101, total_output_tokens: 0, total_tokens: 101 } : { input_tokens: 101, output_tokens: 47 },
  }
}

const offlineMain: TextModel = {
  estimate: () => ({ input: 1_000, output: 400, microUsd: 200 }),
  generate: async () => { throw new Error('Offline test model not configured') },
}

test('auto selects configured adapters, explicit selection does not downgrade, and credentials follow precedence', async (t) => {
  const { directory, pi } = await fixture(t)
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    assert.ok(new Headers(init?.headers).get('x-goog-api-key') === expected)
    return Response.json(resultFor(nativeRequest(init), { relevant: { g0: 0 } }))
  }
  const options = { directory, main: offlineMain, fetch }
  assert.equal((await selectDecisionEngine('auto', options))?.id, 'main')
  assert.equal(await selectDecisionEngine('auto', { directory, fetch }), null)
  assert.equal(await selectDecisionEngine('gemini', options), null)
  process.env.TYPESAFE_API_KEY = 'synthetic-jev-env'
  assert.equal((await selectDecisionEngine('auto', options))?.id, 'jev')
  assert.equal((await selectDecisionEngine('main', options))?.id, 'main')
  const auth = join(pi, 'auth.json')
  await writeFile(auth, JSON.stringify({ google: { type: 'oauth', access: 'synthetic-oauth' } }), { mode: 0o600 })
  assert.equal(await selectDecisionEngine('gemini', options), null)
  await writeFile(auth, JSON.stringify({ google: { type: 'api_key', key: 'synthetic-pi' } }))
  const credentials = join(directory, 'decision-credentials.json')
  let expected = 'synthetic-pi'
  await writeFile(credentials, JSON.stringify({ GEMINI_API_KEY: 'synthetic-private' }), { mode: 0o644 })
  await chmod(credentials, 0o644)
  const trigger = async () => (await selectDecisionEngine('auto', options))!.decide({}, [group('1')], accounting().account, signal())
  await trigger()
  await chmod(credentials, 0o600)
  expected = 'synthetic-private'
  await trigger()
  process.env.GEMINI_API_KEY = 'synthetic-env'
  expected = 'synthetic-env'
  await trigger()
  delete process.env.GEMINI_API_KEY
  await rm(credentials)
  await symlink(auth, credentials)
  expected = 'synthetic-pi'
  await trigger()
})

test('Gemini screens a fitting full bundle for recent-chat collision before refining Top 3', async (t) => {
  const { directory } = await fixture(t)
  process.env.GEMINI_API_KEY = 'synthetic-gemini'
  const { account, actual } = accounting()
  const requests: NativeRequest[] = []
  const chat = { recentMain: ['Already delivered review on red/repo#2386.'], focus: 'Blue repo rollout' }
  const groups = [
    group('red/repo#2386', 'red/repo#2386 old review', 'original review task'),
    group('blue/repo#2386', 'blue/repo#2386 rollout', 'yesterday’s rollout instructions in full'),
    group('today', 'new deadline', 'the actual deadline'),
    group('announcement', 'old announcement', 'complete announcement'),
    group('fourth', 'other item', 'not included in refinement'),
    group('noise', 'irrelevant discussion'),
  ]
  const engine = await selectDecisionEngine('gemini', { directory, fetch: async (url, init) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions')
    assert.ok(new Headers(init?.headers).get('x-goog-api-key') === 'synthetic-gemini')
    const request = nativeRequest(init)
    assert.equal(request.model, 'gemini-decision-2')
    assert.equal(request.state, undefined)
    requests.push(request)
    const data = JSON.parse(request.input!)
    assert.deepEqual(data.shared, chat)
    if (requests.length === 1) {
      assert.equal(data.groups.length, 6)
      assert.deepEqual(data.groups.map((item: { text: string }) => item.text), groups.map((group) => group.text))
      assert.equal(Object.keys(request.questions).length, 12)
      return Response.json(resultFor(request, {
        relevant: { g0: 1, g1: 0.98, g2: 0.96, g3: 0.95, g4: 0.94, g5: 0.10 }, collision: { g0: 1 },
      }))
    }
    assert.equal(Object.keys(request.questions).length, 19)
    assert.deepEqual(data.groups.map((item: { id: string }) => item.id), ['g1', 'g2', 'g3'])
    assert.equal(data.groups[0].text, groups[1]!.text)
    assert.deepEqual(Object.keys(request.questions.best!.criteria!), ['g_none', 'g1', 'g2', 'g3'])
    return Response.json(resultFor(request, { best: 'g1', speak: 'historical', update: 'upsert_fact' }))
  } })
  assert.ok(engine)
  const plan = await engine.decide(chat, groups, account, signal())
  assert.deepEqual(plan.coveredIds, ['red/repo#2386'])
  assert.deepEqual(plan.updates.map(({ id }) => id), groups.slice(1, 4).map(({ id }) => id))
  assert.deepEqual(plan.speakCandidate, {
    id: 'blue/repo#2386', assertion: 'historical', urgency: 'quiet', evidenceIds: ['blue/repo#2386'],
  })
  assert.deepEqual(actual, Array.from({ length: 2 }, () => ({ input: 101, output: 0, microUsd: 11 })))
})

test('Jev catalogs the entire oversized pool, reads only the Top 10 in full and enforces both windows', async (t) => {
  const { directory } = await fixture(t)
  process.env.TYPESAFE_API_KEY = 'synthetic-jev'
  let dispatches = 0
  const { account, actual, upper } = accounting()
  const engine = await selectDecisionEngine('jev', { directory, fetch: async (url, init) => {
    dispatches++
    assert.equal(url, 'https://api.typesafe.ai/v1/systemone')
    const headers = new Headers(init?.headers)
    assert.ok(headers.get('Authorization') === 'Bearer synthetic-jev')
    assert.equal(headers.has('TypeSafe-Danger-Zone-Long-Context'), false)
    const request = nativeRequest(init)
    assert.equal(request.model, 'jev-1.16.0')
    assert.equal(request.input, undefined)
    const groups = JSON.parse(request.state!).groups as { id: string; text?: string }[]
    if (dispatches === 1) {
      assert.equal(groups.length, 200)
      assert.ok(groups.every(({ text }) => text === undefined))
      return Response.json(resultFor(request, { relevant: Object.fromEntries(
        groups.map(({ id }, index) => [id, index >= 190 ? 0.99 : 0.10]),
      ) }))
    }
    assert.equal(groups.length, 10)
    assert.equal(groups[0]?.id, 'g190')
    assert.ok(groups.every(({ text }) => text?.includes('Full evidence')))
    return Response.json(resultFor(request, { relevant: Object.fromEntries(groups.map(({ id }) => [id, 0])) }))
  } })
  assert.ok(engine)
  const groups = Array.from({ length: 200 }, (_, i) => group(String(i), `Project detail ${'a'.repeat(250)}`, `Full evidence ${'b'.repeat(500)}`))
  assert.deepEqual((await engine.decide({}, groups, account, signal())).coveredIds, [])
  assert.ok(upper[0]!.input > 32_000 && upper[0]!.input <= 64_000)
  assert.deepEqual(actual, Array.from({ length: 2 }, () => ({ input: 101, output: 47, microUsd: 5 })))
  await assert.rejects(engine.decide({ recentMain: '界'.repeat(11_000) }, [group('1')], account, signal()), reason('input_too_large'))
  assert.equal(dispatches, 2)
  assert.equal(upper.length, 2)
})

test('Jev second pass validates the pinned response and vetoes a newly discovered collision without giving speech to second place', async (t) => {
  const { directory } = await fixture(t)
  process.env.TYPESAFE_API_KEY = 'synthetic-jev'
  const { account, actual } = accounting()
  let call = 0
  const engine = (await selectDecisionEngine('jev', { directory, fetch: async (_url, init) => {
    const req = nativeRequest(init)
    return Response.json(resultFor(req, ++call === 1 ? {} : {
      best: 'g0', collision: { g0: 0.99 }, speak: 'current', ring: 1,
    }))
  } }))!
  const groups = [group('covered at full-text'), group('cannot substitute')]
  assert.deepEqual(await engine.decide({}, groups, account, signal()), {
    coveredIds: ['covered at full-text'], updates: [], speakCandidate: null,
  })
  assert.equal(actual.length, 2)
  call = 0
  const urgent = (await selectDecisionEngine('jev', { directory, fetch: async (_url, init) => {
    const req = nativeRequest(init)
    return Response.json(resultFor(req, ++call === 1 ? {} : { best: 'g0', speak: 'current', ring: 1 }))
  } }))!
  assert.equal((await urgent.decide({}, groups, account, signal())).speakCandidate?.urgency, 'ring')
})

test('native failures are sanitized, accounted, and never fail over', async (t) => {
  const { directory } = await fixture(t)
  process.env.GEMINI_API_KEY = 'synthetic-gemini'
  process.env.TYPESAFE_API_KEY = 'synthetic-jev'
  const cases: { name: string; mutate: (result: NativeResult) => Response; stage?: number; conservative?: boolean; failure?: 'provider_failed' }[] = [
    { name: 'missing answer', mutate: (body) => { delete body.answers.g0_collision; return Response.json(body) } },
    { name: 'extra answer', mutate: (body) => { body.answers.extra = body.answers.g0_collision!; return Response.json(body) } },
    { name: 'wrong type', mutate: (body) => { body.answers.g0_collision!.type = 'score'; return Response.json(body) } },
    { name: 'out-of-range Noul', mutate: (body) => { body.answers.g0_collision!.noul = 1.01; return Response.json(body) } },
    { name: 'duplicate keys', mutate: () => new Response('{"answers":{},"\\u0061nswers":{}}'), conservative: true },
    { name: 'invalid usage', mutate: (body) => { body.usage.total_input_tokens = 0; return Response.json(body) }, conservative: true },
    { name: 'HTTP rejection', mutate: () => new Response('Private vendor response', { status: 401 }), conservative: true, failure: 'provider_failed' },
    { name: 'wrong Choice distribution keys', stage: 2, mutate: (body) => {
      body.answers.best!.probabilities = { g0: 1, other: 0 }
      return Response.json(body)
    } },
    { name: 'winning option disagrees with distribution', stage: 2, mutate: (body) => {
      body.answers.best!.probabilities = { g0: 0.01, g_none: 0.99 }
      return Response.json(body)
    } },
    { name: 'invalid distribution sum', stage: 2, mutate: (body) => {
      body.answers.best!.probabilities = { g0: 0.9, g_none: 0.5 }
      return Response.json(body)
    } },
    { name: 'Score disagrees with distribution', stage: 2, mutate: (body) => { body.answers.g0_harm!.score = 0; return Response.json(body) } },
  ]
  for (const { name, mutate, stage = 1, conservative, failure = 'invalid_response' } of cases) await t.test(name, async () => {
    const { account, upper, actual } = accounting()
    let calls = 0
    const engine = await selectDecisionEngine('auto', { directory, main: offlineMain, fetch: async (url, init) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions')
      const decoded = resultFor(nativeRequest(init), { best: 'g0' })
      return ++calls === stage ? mutate(decoded) : Response.json(decoded)
    } })
    assert.equal(engine?.id, 'gemini')
    await assert.rejects(engine!.decide({}, [group('item')], account, signal()), reason(failure))
    assert.equal(calls, stage)
    assert.equal(actual.length, stage)
    assert.deepEqual(actual.at(-1), conservative ? upper.at(-1) : { input: 101, output: 0, microUsd: 11 })
  })
  let dispatched = false
  const { account, upper, actual } = accounting()
  const engine = (await selectDecisionEngine('gemini', { directory, fetch: async () => {
    dispatched = true
    throw new Error('Synthetic raw upstream error')
  } }))!
  await assert.rejects(engine.decide({}, [group('1')], account, signal()), reason('provider_failed'))
  assert.deepEqual(actual, upper)
  dispatched = false
  await assert.rejects(engine.decide({}, [group('1')], account, AbortSignal.abort()), reason('cancelled'))
  assert.equal(dispatched, false)
  const exceeded = accounting()
  const over = (await selectDecisionEngine('gemini', { directory, fetch: async (_url, init) => {
    const body = resultFor(nativeRequest(init))
    body.usage.total_input_tokens = 20_001
    body.usage.total_tokens = 20_001
    return Response.json(body)
  } }))!
  await assert.rejects(over.decide({}, [group('1')], exceeded.account, signal()), reason('invalid_response'))
  assert.deepEqual(exceeded.actual, [{ input: 20_001, output: 0, microUsd: 2_001 }])

  const { account: timedAccount, upper: reserved, actual: charged } = accounting()
  let timeouts = 0
  const originalTimeout = AbortSignal.timeout
  const timeout = t.mock.method(AbortSignal, 'timeout', () => originalTimeout(8))
  try {
    const timed = (await selectDecisionEngine('auto', { directory, main: offlineMain, fetch: async (url, init) => {
      timeouts++
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/decisions')
      return new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => reject(new Error('deadline missing')), 1000)
        const abort = () => { clearTimeout(keepAlive); reject(init?.signal?.reason) }
        if (init?.signal?.aborted) abort()
        else init?.signal?.addEventListener('abort', abort, { once: true })
      })
    } }))!
    await assert.rejects(timed.decide({}, [group('1')], timedAccount, signal()), reason('timeout'))
    assert.equal(timeouts, 1)
    assert.deepEqual(charged, reserved)
  } finally { timeout.mock.restore() }

  const tied = (await selectDecisionEngine('gemini', { directory, fetch: async (_url, init) => {
    const request = nativeRequest(init)
    const result = resultFor(request, { best: 'g0', speak: 'historical' })
    if (result.answers.best) result.answers.best.probabilities = { g0: 0.5, g_none: 0.5 }
    return Response.json(result)
  } }))!
  assert.equal((await tied.decide({}, [group('1')], accounting().account, signal())).speakCandidate, null)
})

test('main is a single strict quiet-only plan over known IDs, and missing usage is conservatively accounted', async (t) => {
  const { directory } = await fixture(t)
  let result = ''
  let reported: Usage | undefined
  let calls = 0
  const model: TextModel = {
    ...offlineMain,
    generate: async (prompt, output, _signal, record) => {
      calls++
      assert.equal(output, 400)
      assert.match(prompt, /Full evidence/)
      if (reported) record(reported)
      return result
    },
  }
  const engine = (await selectDecisionEngine('main', { directory, main: model }))!
  const plan = {
    coveredIds: ['g0'], updates: [{ id: 'g1', action: 'upsert_fact', evidenceIds: ['g1'] }],
    speakCandidate: { id: 'g1', urgency: 'quiet', assertion: 'historical', evidenceIds: ['g1'] },
  }
  const { upper, actual, account } = accounting()
  const groups = [group('handled'), group('other')]
  result = JSON.stringify(plan)
  reported = { input: 77, output: 44, microUsd: 11 }
  assert.deepEqual(await engine.decide({}, groups, account, signal()), {
    coveredIds: ['handled'], updates: [{ id: 'other', action: 'upsert_fact', evidenceIds: ['other'] }],
    speakCandidate: { id: 'other', urgency: 'quiet', assertion: 'historical', evidenceIds: ['other'] },
  })
  assert.equal(calls, 1)
  assert.deepEqual(actual[0], reported)
  reported = undefined
  for (const invalidPlan of [
    `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``,
    `{"coveredIds":[],"coveredIds":[],"updates":[],"speakCandidate":null}`,
    JSON.stringify({ ...plan, coveredIds: ['g2'] }),
    JSON.stringify({ ...plan, coveredIds: ['g0', 'g1'] }),
    JSON.stringify({ ...plan, updates: [{ ...plan.updates[0], action: 'check_done' }] }),
    JSON.stringify({ ...plan, speakCandidate: { ...plan.speakCandidate, urgency: 'ring' } }),
    JSON.stringify({ ...plan, speakCandidate: { ...plan.speakCandidate, evidenceIds: ['g0'] } }),
  ]) {
    result = invalidPlan
    await assert.rejects(engine.decide({}, groups, account, signal()), reason('invalid_response'))
    assert.deepEqual(actual.at(-1), upper.at(-1))
  }

  const catalog = (await selectDecisionEngine('main', { directory, main: {
    ...model,
    generate: async (prompt, output) => {
      if (output === 150) {
        assert.match(prompt, /the end of the catalog/)
        assert.doesNotMatch(prompt, /full evidence 9/)
        return '{"ids":["g9"]}'
      }
      assert.match(prompt, /full evidence 9/)
      assert.doesNotMatch(prompt, /full evidence 0/)
      return '{"coveredIds":[],"updates":[],"speakCandidate":{"id":"g9","urgency":"quiet","assertion":"historical","evidenceIds":["g9"]}}'
    },
  } }))!
  const oversized = Array.from({ length: 10 }, (_, n) =>
    group(String(n), n === 9 ? 'the end of the catalog' : `Other lead ${n}`, `full evidence ${n} ${'a'.repeat(1400)}`))
  assert.equal((await catalog.decide({}, oversized, account, signal())).speakCandidate?.id, '9')
})

// Explicit opt-in; this uses only synthetic data and never prints credentials or response bodies.
test('live Gemini Decisions smoke', { skip: process.env.DAMIAO_LIVE_GEMINI_DECISION !== '1' }, async () => {
  const engine: DecisionPort | null = await selectDecisionEngine('gemini', {
    directory: process.env.DAMIAO_DIR || join(homedir(), '.damiao'),
  })
  assert.ok(engine, 'Gemini Decisions credentials unavailable')
  const { account, actual } = accounting()
  await engine.decide({
    now: '2026-01-21T14:00:00Z', focus: 'Ship the blue widget release at 15:00 UTC today',
    recentMain: [{ role: 'user', content: 'Thanks for confirming tomorrow’s office lunch.' }],
  }, [group('blue-release', 'New blue widget release instructions change the deployment action immediately',
    '14:00 UTC release coordinator notice: Today’s blue widget release now requires signing the build with the new key before the 15:00 UTC release slot. Builds signed with the prior key will be rejected.')], account, AbortSignal.timeout(45_000))
  assert.equal(actual.length, 2, 'The synthetic lead should reach both decision stages')
  assert.ok(actual.every(({ input, output, microUsd }) => input > 0 && output === 0 && microUsd > 0))
})
