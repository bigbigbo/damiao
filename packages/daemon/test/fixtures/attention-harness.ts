import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { AttentionLedger } from '@damiao/contracts'
import type { AttentionCardOption, AttentionMoment } from '@damiao/contracts'
import { Effect, Layer } from 'effect'
import { AttentionService, type AttentionOptions } from '../../src/contexts/attention/infra.js'
import type { ProbeCommand } from '../../src/contexts/attention/probes/index.js'
import { BrainInference, InferenceError, type InferenceRequest } from '../../src/contexts/brain/domain.js'
import type { NewAmbientFragmentInput } from '../../src/contexts/connectors/domain.js'
import { ingestAmbientFragmentsInTx } from '../../src/contexts/connectors/sqlite.js'
import { startDaemon } from '../../src/edge/server.js'
import { DaemonConfig } from '../../src/platform/config.js'
import { SqliteStore } from '../../src/platform/sqlite-store.js'
import { offlineHerdr } from './offline-herdr.js'

// December 2026: the 7th is a Monday, the 12th and 13th a weekend.
export const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute)
export const iso = (day: number, hour: number, minute = 0) => at(day, hour, minute).toISOString()

export function githubPullRequestFixture(number: number, url: string, pr: Record<string, unknown> = {}) {
  return {
    state: 'OPEN', number, url, title: 'Pull request', updatedAt: iso(7, 9), isDraft: false, reviewDecision: null,
    reviewRequests: { nodes: [] }, commits: { nodes: [] },
    ...pr,
  }
}

export interface FakeGithub {
  readonly prs: Map<string, { state: string; mergedBy?: { login: string } | null; mergedAt?: string; mergeCommit?: { oid: string } }>
  readonly checks: Map<string, { conclusion: string | null; state?: string; name?: string; completedAt?: string; detailsUrl?: string }[]>
  readonly failing: Set<string>
  readonly gates: Map<string, Promise<void>>
  readonly hanging: Set<string>
  readonly aborted: string[]
  readonly calls: string[]
}

type Db = Parameters<Parameters<SqliteStore['Service']['write']>[0]>[0]['db']

export interface AttentionHarnessOptions {
  readonly probes?: AttentionOptions['probes']
  readonly notifyDesktop?: AttentionOptions['notifyDesktop']
  readonly herdr?: Pick<NonNullable<Parameters<typeof startDaemon>[0]>, 'herdrGateway' | 'herdrPollIntervalMs'>
  /** Written to `attention-config.json` before the daemon starts. */
  readonly engine?: 'legacy' | 'shadow' | 'v2'
  readonly clock?: () => Date
  readonly withoutInference?: boolean
  /** Every model call; the default answers `{}`. A throw becomes an `InferenceError`. */
  readonly infer?: (request: InferenceRequest) => string | Promise<string>
  /** Whether the model enforces the reply cap provider-side; the default can. */
  readonly capsOutput?: () => boolean
  /**
   * Proactive Prep's daily sub-bucket. The product default is 20,000; the harness defaults to 0 so the P1/P2 suites
   * keep measuring card spend alone, and P3 turns it on where it is under test.
   */
  readonly prepDailyCap?: number
  /** Extra fields for `attention-config.json`. */
  readonly config?: Record<string, unknown>
}

/** A daemon on a temp Agent Home with FOCUS.md, a fake `gh` and a counting model. */
export async function createAttentionHarness(context: TestContext, focus: string, options: AttentionHarnessOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'attention-'))
  const stateDir = join(root, 'state')
  await mkdir(join(stateDir, 'memory'), { recursive: true })
  await writeFile(join(stateDir, 'memory', 'FOCUS.md'), focus)
  const home = join(root, 'home')
  await mkdir(home, { recursive: true })
  const baseConfig = { prepDailyCap: options.prepDailyCap ?? 0, ...options.config }
  await writeFile(join(stateDir, 'attention-config.json'), JSON.stringify({ ...(options.engine ? { engine: options.engine } : {}), ...baseConfig }))
  const github: FakeGithub = { prs: new Map(), checks: new Map(), failing: new Set(), gates: new Map(), hanging: new Set(), aborted: [], calls: [] }
  const run: ProbeCommand = async (command, args, runOptions) => {
    github.calls.push([command, ...args].join(' '))
    if (command !== 'gh') return { stdout: '', exitCode: 127 }
    const graph = args[0] === 'api' && args[1] === 'graphql'
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1)
    const repo = graph ? `${field('owner')}/${field('repo')}` : args[4]
    const number = graph ? field('number') : args[2]
    const key = `${repo}#${number}`
    await github.gates.get(key)
    if (github.failing.has(key)) return { stdout: 'HTTP 502', exitCode: 1 }
    if (github.hanging.has(key)) {
      return new Promise((_, reject) => runOptions?.signal?.addEventListener('abort', () => {
        github.aborted.push(key)
        reject(new Error('aborted'))
      }))
    }
    const value = graph ? { data: { viewer: { login: 'casey' }, repository: {
      pullRequest: githubPullRequestFixture(Number(number), `https://github.com/${repo}/pull/${number}`, github.prs.get(key)),
    } } } : { statusCheckRollup: github.checks.get(key) ?? [] }
    return { stdout: JSON.stringify(value), exitCode: 0 }
  }
  const requests: InferenceRequest[] = []
  const previous = process.env.DAMIAO_DIR
  process.env.DAMIAO_DIR = stateDir
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  context.after(async () => {
    try { await daemon?.stop() } finally { await rm(root, { recursive: true, force: true }) }
  })
  try {
    daemon = await startDaemon({
      herdrGateway: offlineHerdr,
      ...options.herdr,
      port: 0,
      inference: options.withoutInference ? undefined : Layer.succeed(BrainInference, {
        completeAttention: () => async (request, _signal) => {
          let tokens = 0
          const synthetic: InferenceRequest = {
            cwd: stateDir, instructions: request.instructions,
            context: { message: { id: 'test-phrase' as never, seq: 0 as never, threadId: null, role: 'user',
              content: request.prompt, refs: [], version: 1, createdAt: new Date().toISOString() }, history: [] },
            tools: [], sessionMode: 'ephemeral', disableAllTools: true, thinkingOverride: 'off',
            tokenBudget: request.reserve, maxOutputTokens: request.maxOutputTokens, onDelta() {},
            onUsage: (usage) => { tokens = usage.total },
          }
          requests.push(synthetic)
          try { return { text: await options.infer?.(synthetic) ?? '{}', tokens, costUsd: 0, ok: true } }
          catch { return { text: '', tokens, costUsd: 0, ok: false } }
        },
        capsOutput: () => Effect.sync(() => options.capsOutput?.() ?? true),
        infer: (request) => Effect.tryPromise({
          try: async () => {
            requests.push(request)
            return await options.infer?.(request) ?? '{}'
          },
          catch: (error) => new InferenceError({ message: error instanceof Error ? error.message : String(error) }),
        }),
      }),
      connectors: { autoPoll: false },
      attention: { identity: { emails: [], logins: ['casey'], names: [] }, home, clock: options.clock ?? (() => at(7, 9)),
        probes: { run, ...options.probes }, notifyDesktop: options.notifyDesktop ?? (() => {}) },
    })
  } finally {
    if (previous === undefined) delete process.env.DAMIAO_DIR
    else process.env.DAMIAO_DIR = previous
  }
  const runtime = daemon.runtime
  const { token } = await runtime.runPromise(DaemonConfig)
  const store = await runtime.runPromise(SqliteStore)
  const attention = await runtime.runPromise(AttentionService)
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  const send = async <T>(method: string, path: string, body: unknown, expectedStatus = 200, auth = true): Promise<T> => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(6_000),
    })
    const text = await response.text()
    const json = (response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) as T
    assert.equal(response.status, expectedStatus, `HTTP ${response.status} on ${method} ${path}: ${JSON.stringify(json)}`)
    return json
  }
  const api = <T>(path: string, expectedStatus = 200, auth = true) => send<T>('GET', path, undefined, expectedStatus, auth)
  const sql = <T>(query: string, ...params: unknown[]) => runtime.runPromise(store.read((db) => db.prepare(query).all(...params) as T[]))
  const exec = <T>(work: (db: Db) => T) => runtime.runPromise(store.write((tx) => work(tx.db)))
  const run$ = <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect)
  const loopOf = async (focusId: string) => (await api<AttentionLedger>('/attention/ledger')).items.find((item) => item.sourceKey === `focus:${focusId}`)!
  const writeFocus = (content: string) => writeFile(join(stateDir, 'memory', 'FOCUS.md'), content)
  const setEngine = (engine: NonNullable<AttentionHarnessOptions['engine']>) => writeFile(join(stateDir, 'attention-config.json'), JSON.stringify({ engine, ...baseConfig }))
  const ingest = (fragments: readonly NewAmbientFragmentInput[], now: Date) =>
    runtime.runPromise(store.write((tx) => ingestAmbientFragmentsInTx(tx, fragments, 5000, now)))
  return {
    root, home, stateDir, runtime, github, attention, api, send, sql, exec, ingest, run: run$, loopOf, writeFocus, setEngine, baseUrl, token,
    server: daemon.server, requests, llmCalls: () => requests.length,
  }
}

export function seedRecordedAttentionCard(db: Db, loopId: string, at: Date, options: readonly AttentionCardOption[] = [],
  moment: AttentionMoment = 'arrival', extra: Record<string, unknown> = {}) {
  const touchId = `touch_${randomUUID()}`
  db.prepare(`INSERT INTO touches (id, at, loop_id, moment, lane, posture, shadow, meta_json)
    VALUES (?, ?, ?, ?, 'work', 'card', 0, ?)`).run(touchId, at.toISOString(), loopId, moment, JSON.stringify({
    options, surface: moment === 'ps' ? 'ps' : 'main', ...extra,
  }))
  return touchId
}

export function insertUserMessage(db: Db, content: string, createdAt: string, refs: readonly unknown[] = []) {
  const id = `msg_${randomUUID()}`
  const { lastInsertRowid } = db.prepare(`INSERT INTO events (type, entity_id, version, summary_json, created_at)
    VALUES ('message.created', ?, 1, '{}', ?)`).run(id, createdAt)
  db.prepare(`INSERT INTO messages (id, seq, thread_id, role, content, refs_json, created_at) VALUES (?, ?, NULL, 'user', ?, ?, ?)`)
    .run(id, lastInsertRowid, content, JSON.stringify(refs), createdAt)
}
