import { mkdir, writeFile } from './fenced-files.js'
import { dirname, join } from 'node:path'
import { HERDR_KEY_PATTERN, HerdrIntegration, type HerdrRuntimeSnapshot, type HerdrStatusSnapshot } from '@damiao/contracts'
import { Context, Effect, Layer, Schema } from 'effect'
import { CommandError, CommandRunner } from './command-runner.js'
import { DaemonConfig } from './config.js'
import { buildHerdrExecEnv, findHerdrExecutable, makeHerdrRuntime, type HerdrRuntime } from './herdr-runtime.js'
import { sanitizeHerdrExcerpt } from './herdr-redaction.js'
import { HerdrCommandFailure, makeHerdrSocketClient, resolveHerdrSocketPath, type HerdrSocketClient } from './herdr-socket-client.js'

export { HerdrCommandFailure } from './herdr-socket-client.js'

// Herdr assigns case-sensitive base-62 IDs. Agent names use lowercase ASCII.
export const HERDR_TARGET_PATTERN = /^(?:[a-z][a-z0-9_-]{0,31}|w[0-9A-Za-z]+:p[0-9A-Za-z]+)$/
export const HERDR_AGENT_START_TIMEOUT_MS = 30_000
const READY_TTL_MS = 30_000
const socketFailures = new Set(['server_not_running', 'socket_permission_denied', 'socket_error', 'unexpected_eof', 'timeout', 'invalid_response'])
const connectionFailure = /server_not_running|no herdr server is running|econnrefused|socket|connection refused|not running|incompatib/i

export { HERDR_KEY_PATTERN } from '@damiao/contracts'
export { buildHerdrExecEnv, findHerdrExecutable, stripHerdrCallerContext } from './herdr-runtime.js'

const flag = Schema.optionalKey(Schema.NullOr(Schema.Boolean))
const decodeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  client: Schema.Struct({ version: Schema.String }),
  server: Schema.Struct({
    running: Schema.Boolean,
    version: Schema.optionalKey(Schema.NullOr(Schema.String)),
    protocol: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    compatible: flag,
    endpoint_compatible: flag,
    restart_needed: flag,
  }),
})))

export const HERDR_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/
export const HERDR_WORKSPACE_PATTERN = /^w[0-9A-Za-z]+$/
export const HERDR_PANE_PATTERN = /^w[0-9A-Za-z]+:p[0-9A-Za-z]+$/

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String))
const workspace = Schema.Struct({
  workspace_id: Schema.String,
  label: optionalText,
  checkout_path: optionalText,
  agent_status: optionalText,
  worktree: Schema.optionalKey(Schema.NullOr(Schema.Struct({ checkout_path: optionalText, repo_name: optionalText, is_linked_worktree: flag }))),
})
const pane = Schema.Struct({
  pane_id: Schema.String, cwd: optionalText, foreground_cwd: optionalText, terminal_id: optionalText, agent: optionalText,
})
const placement = Schema.Struct({
  workspace: Schema.optionalKey(workspace),
  root_pane: Schema.optionalKey(pane),
  pane: Schema.optionalKey(pane),
  worktree: Schema.optionalKey(Schema.Struct({ path: Schema.String, branch: optionalText })),
})
const agentSession = Schema.optionalKey(Schema.NullOr(Schema.Union([
  Schema.String,
  Schema.Struct({ value: optionalText }),
])))
const agent = Schema.Struct({
  name: optionalText,
  pane_id: Schema.String,
  workspace_id: optionalText,
  tab_id: optionalText,
  terminal_title_stripped: optionalText,
  focused: flag,
  agent: optionalText,
  agent_status: optionalText,
  state_change_seq: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  completion_seq: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  interactive_ready: flag,
  launch_pending: flag,
  terminal_id: optionalText,
  agent_session: agentSession,
  cwd: optionalText,
  foreground_cwd: optionalText,
})

const agentList = Schema.Struct({ agents: Schema.Array(agent) })
const workspaceList = Schema.Struct({ workspaces: Schema.Array(workspace) })
const officeAgent = Schema.Struct({ ...agent.fields, workspace_id: Schema.String })
const sessionSnapshot = Schema.Struct({ ...workspaceList.fields, agents: Schema.Array(officeAgent) })
const integrationList = Schema.Struct({ integrations: Schema.Array(HerdrIntegration) })
const readResult = Schema.Struct({ read: Schema.Struct({ text: Schema.String }) })
const pong = Schema.Struct({ version: Schema.String, protocol: Schema.Number, capabilities: Schema.optionalKey(Schema.Unknown) })

function agentSummary(row: typeof agent.Type) {
  return {
    name: row.name?.trim() || null, paneId: row.pane_id, agentKind: row.agent ?? null,
    status: row.agent_status ?? 'unknown', completionSeq: row.completion_seq ?? null,
    stateChangeSeq: row.state_change_seq ?? null,
    cwd: row.foreground_cwd ?? row.cwd ?? null, interactiveReady: row.interactive_ready ?? null,
    launchPending: row.launch_pending ?? null, terminalId: row.terminal_id ?? null,
    agentSessionId: typeof row.agent_session === 'string' ? row.agent_session : row.agent_session?.value ?? null,
  }
}

function herdrErrorCode(raw: string): string | undefined {
  try {
    const code: unknown = JSON.parse(raw)?.error?.code
    if (typeof code === 'string' && /^[a-z][a-z0-9_]*$/.test(code)) return code
  } catch { /* CLI output can be plain terminal text. */ }
  return undefined
}

function dispatchErrorDetail(raw: string) {
  try {
    const message: unknown = JSON.parse(raw)?.error?.message
    if (typeof message === 'string') return message
  } catch { /* A CLI may emit plain text. */ }
  return raw
}

function decodeHerdrResult<S extends Schema.ConstraintDecoder<unknown, never>>(type: S, stdout: string): S['Type'] {
  const code = herdrErrorCode(stdout)
  if (code) throw new HerdrCommandFailure(code)
  const { result } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ result: Schema.Unknown })))(stdout)
  return Schema.decodeUnknownSync(type)(result)
}

function workspaceSummary(row: typeof workspace.Type) {
  return {
    id: row.workspace_id, label: row.label ?? null, status: row.agent_status ?? null,
    checkoutPath: row.worktree?.is_linked_worktree === true ? row.worktree.checkout_path ?? null : null,
  }
}

function placementSummary(row: typeof placement.Type) {
  const placed = row.root_pane ?? row.pane
  if (!placed || !HERDR_PANE_PATTERN.test(placed.pane_id)) throw new HerdrCommandFailure('invalid_placement')
  const workspaceId = placed.pane_id.split(':')[0]!
  if (row.workspace && row.workspace.workspace_id !== workspaceId) throw new HerdrCommandFailure('invalid_placement')
  return { workspaceId, paneId: placed.pane_id, worktreePath: row.worktree?.path ?? null, branch: row.worktree?.branch ?? null }
}

export type HerdrProbe = Omit<HerdrStatusSnapshot, 'skillEnabled' | 'detectedCodingClis'>

export function makeHerdrGateway(
  runner: CommandRunner['Service'],
  lookup = findHerdrExecutable,
  now = Date.now,
  // Custom command runners keep their CLI contract unless explicitly paired with a transport.
  transport: HerdrSocketClient | undefined = CommandRunner.isLive(runner) && lookup === findHerdrExecutable
    ? makeHerdrSocketClient(() => resolveHerdrSocketPath(buildHerdrExecEnv())) : undefined,
  runtime?: HerdrRuntime,
) {
  const withEndpoint = <T>(run: () => Promise<T>) => runtime ? runtime.withEndpoint(run) : run()
  const withEnvironment = <T>(run: (env: NodeJS.ProcessEnv) => Promise<T>) =>
    runtime ? runtime.withEndpoint(({ env }) => run(env)) : run(buildHerdrExecEnv())
  async function binary() {
    return runtime ? runtime.withEndpoint(runtime.resolveBinary) : null
  }
  const socket = (env: NodeJS.ProcessEnv) => runtime
    ? makeHerdrSocketClient(() => resolveHerdrSocketPath(env)) : transport
  const hasSocket = Boolean(runtime || transport)
  const invoke = (command: string, args: readonly string[], timeoutMs: number, env = buildHerdrExecEnv()) =>
    runner.run({ command, args, timeoutMs, env })

  let cached: HerdrProbe | undefined
  let freshUntil = 0
  let failures = 0
  let pending: Promise<HerdrProbe> | undefined
  let forcePending = false
  const skillAttempts = new Map<string, Promise<boolean>>()

  async function checkStatus(env: NodeJS.ProcessEnv): Promise<HerdrProbe> {
    const checkedAt = new Date(now()).toISOString()
    const executable = await binary()
    const binaryPath = runtime ? executable?.path ?? null : await lookup(env)
    const runtimeStatus: HerdrRuntimeSnapshot | undefined = runtime ? await runtime.withEndpoint(({ settings }) => Promise.resolve({
      source: executable?.source ?? null, socketMode: settings.socketMode, serverVersion: null, protocol: null, integrations: [],
    })) : undefined
    const base = { binaryPath, checkedAt, ...(runtimeStatus && { runtime: runtimeStatus }), installUrl: 'https://herdr.dev/', version: null, integrationWarnings: [] }
    if (!binaryPath) return { ...base, state: 'absent', detail: '找不到 Herdr 命令。' }
    const result = await Effect.runPromise(Effect.result(invoke(binaryPath, ['status', '--json'], 3_000, env)))
    if (result._tag === 'Failure') {
      const error = result.failure
      if (/(?:unknown|unsupported|unexpected|unrecognized)\s+(?:flag|argument|option|command)|incompatib/i.test(error.stderr)) {
        return { ...base, state: 'incompatible', detail: 'Herdr 版本与状态接口不兼容。' }
      }
      return { ...base, state: 'stopped', detail: '无法连接 Herdr，或读取已超时。' }
    }
    let status: ReturnType<typeof decodeStatus>
    try { status = decodeStatus(result.success.stdout) } catch {
      return { ...base, state: 'incompatible', detail: 'Herdr 状态数据格式有误。' }
    }
    const server = status.server
    const detected = { ...base, version: status.client.version, ...(runtimeStatus && { runtime: {
      ...runtimeStatus, serverVersion: server.version ?? null, protocol: server.protocol ?? null,
    } }) }
    if (!server.running) return { ...detected, state: 'stopped', detail: runtime ? 'Herdr 服务未运行。' : 'Herdr 未运行。请先打开 Herdr。' }
    if (server.compatible === false || server.endpoint_compatible === false) {
      return { ...detected, state: 'incompatible', detail: 'Herdr 客户端与服务端版本不兼容。' }
    }
    const integrations = hasSocket ? await listIntegrations().catch(() => []) : []
    const integrationWarnings = hasSocket
      ? integrations.filter(({ state }) => state === 'outdated').map(({ target }) => `${target}: outdated`)
      : await Effect.runPromise(invoke(binaryPath, ['integration', 'status'], 2_000, env).pipe(
        Effect.map(({ stdout }) => stdout.split(/\r?\n/).map((line) => line.trim())
          .filter((line) => /^[^:]+:\s+outdated\b/i.test(line))),
        Effect.orElseSucceed(() => []),
      ))
    const detail = server.restart_needed ? 'Herdr 已连接。重启 Herdr 可载入更新。' : 'Herdr 已连接。'
    return { ...detected, state: 'ready', detail, integrationWarnings,
      ...(detected.runtime && { runtime: { ...detected.runtime, integrations } }) }
  }

  function run(args: readonly string[], timeoutMs = 10_000) {
    return Effect.promise(() => withEnvironment(async (env) => ({ env,
      command: runtime ? (await binary())?.path ?? null : await lookup(env),
    }))).pipe(
      Effect.flatMap(({ command, env }) => command
        ? invoke(command, args, timeoutMs, env)
        : Effect.fail(new CommandError({ command: 'herdr', args, message: 'Herdr executable missing', code: 'ENOENT', exitCode: null, stdout: '', stderr: '' }))),
      Effect.tapError((error) => Effect.sync(() => {
        if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED' || connectionFailure.test(error.stderr)) freshUntil = 0
      })),
    )
  }

  async function command(args: readonly string[], timeoutMs?: number, signal?: AbortSignal) {
    const result = await Effect.runPromise(Effect.result(run(args, timeoutMs)), { signal })
    const isDispatch = args[0] === 'agent' && (args[1] === 'start' || args[1] === 'prompt')
    if (result._tag === 'Failure') {
      const { stdout, stderr } = result.failure
      const code = herdrErrorCode(stdout) ?? herdrErrorCode(stderr)
        ?? stderr.match(/\b(agent_not_ready|agent_prompt_stalled|agent_blocked|blocked|timeout)\b/)?.[1]
        ?? (result.failure.code === 'ENOENT' || result.failure.code === 'ECONNREFUSED' ? 'server_not_running' : 'cli_failed')
      const detail = isDispatch ? sanitizeHerdrExcerpt(dispatchErrorDetail(stderr.trim() || stdout), { maxLines: 8, maxBytes: 1000 }) : ''
      throw new HerdrCommandFailure(code, detail || code)
    }
    const code = herdrErrorCode(result.success.stdout)
    if (code) throw new HerdrCommandFailure(code, isDispatch
      ? sanitizeHerdrExcerpt(dispatchErrorDetail(result.success.stdout), { maxLines: 8, maxBytes: 1000 }) || code : code)
    return result.success.stdout
  }

  async function rpc(method: string, params: Record<string, unknown>, type: string, options?: { signal?: AbortSignal; timeoutMs?: number }) {
    try {
      const result = await withEnvironment((env) => {
        const client = socket(env)
        if (!client) throw new HerdrCommandFailure('socket_unavailable')
        return client.request(method, params, options)
      })
      if (result.type !== type) throw new HerdrCommandFailure('invalid_response')
      return result
    } catch (error) {
      if (error instanceof HerdrCommandFailure && socketFailures.has(error.code)) freshUntil = 0
      throw error
    }
  }

  function decode<S extends Schema.ConstraintDecoder<unknown, never>>(schema: S, value: unknown): S['Type'] {
    try { return Schema.decodeUnknownSync(schema)(value) } catch {
      freshUntil = 0
      throw new HerdrCommandFailure('invalid_response')
    }
  }

  async function listIntegrations() {
    return decode(integrationList, await rpc('integration.list', {}, 'integration_list', { timeoutMs: 2_000 })).integrations
  }

  async function read(method: 'agent.read' | 'pane.read', target: string, source: 'recent_unwrapped' | 'visible',
    lines: number, { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    if (!hasSocket) return command([method === 'agent.read' ? 'agent' : 'pane', 'read', target,
      '--source', source.replace('_', '-'), '--lines', String(lines)], timeoutMs, signal)
    const params = method === 'agent.read' ? { target } : { pane_id: target }
    return decode(readResult, await rpc(method, { ...params, source, lines }, 'pane_read', { signal, timeoutMs })).read.text
  }

  function validateKeys(keys: readonly string[]) {
    if (keys.length === 0 || keys.some((key) => !HERDR_KEY_PATTERN.test(key))) throw new HerdrCommandFailure('invalid_keys')
  }

  let probeKey: string | undefined
  function probeStatus(refresh = false): Promise<HerdrProbe> {
    return withEnvironment((env) => probeBound(refresh, env))
  }

  async function probeBound(refresh: boolean, env: NodeJS.ProcessEnv): Promise<HerdrProbe> {
    const key = runtime ? JSON.stringify([env.HERDR_SOCKET_PATH, (await binary())?.path]) : ''
    if (pending && probeKey !== key) await pending
    if (probeKey !== key) {
      freshUntil = 0
      cached = undefined
      probeKey = key
    }
    if (pending) {
      forcePending ||= refresh
      return pending
    }
    if (!refresh && cached?.state === 'ready' && now() < freshUntil) return Promise.resolve(cached)
    forcePending = refresh
    pending = checkStatus(env).then((next) => {
      if (next.state === 'ready') {
        failures = 0
        freshUntil = now() + READY_TTL_MS
      } else {
        freshUntil = 0
        if (!forcePending && cached?.state === 'ready' && ++failures < 2) return cached
        failures = 0
      }
      return cached = next
    }).finally(() => { pending = undefined })
    return pending
  }

  const labelArgs = (label?: string) => label === undefined ? [] : ['--label', label]

  return {
    run,
    withEndpoint,
    supportsRuntime: Boolean(runtime),
    ensureRuntime: async (force = false, installManaged = false) => {
      if (!runtime) return
      await runtime.ensure(force, installManaged)
      if (cached?.state !== 'ready' || force) freshUntil = 0
    },
    async createWorktree(
      input: { repo: string; branch: string; base?: string; label?: string; trustRepository?: boolean },
      signal?: AbortSignal,
    ) {
      return placementSummary(decodeHerdrResult(placement, await command([
        'worktree', 'create', '--cwd', input.repo, '--branch', input.branch,
        ...(input.base === undefined ? [] : ['--base', input.base]), ...labelArgs(input.label),
        ...(input.trustRepository === true ? ['--trust-repository'] : []), '--no-focus',
      ], 45_000, signal)))
    },
    async createWorkspace({ cwd, label }: { cwd: string; label?: string }, signal?: AbortSignal) {
      return placementSummary(decodeHerdrResult(placement, await command([
        'workspace', 'create', '--cwd', cwd, ...labelArgs(label), '--no-focus',
      ], undefined, signal)))
    },
    async createTab({ workspaceId, cwd, label }: { workspaceId: string; cwd: string; label?: string }, signal?: AbortSignal) {
      return placementSummary(decodeHerdrResult(placement, await command([
        'tab', 'create', '--workspace', workspaceId, '--cwd', cwd, ...labelArgs(label), '--no-focus',
      ], undefined, signal)))
    },
    async startAgent(input: { name: string; kind: string; paneId: string; args?: readonly string[]; timeoutMs?: number }, signal?: AbortSignal) {
      const timeout = input.timeoutMs ?? HERDR_AGENT_START_TIMEOUT_MS
      await command(['agent', 'start', input.name, '--kind', input.kind, '--pane', input.paneId,
        '--timeout', String(timeout), '--', ...input.args ?? []], timeout + 2_000, signal)
    },
    async promptAgent({ target, prompt, waitForStart }: { target: string; prompt: string; waitForStart?: boolean },
      signal?: AbortSignal): Promise<ReturnType<typeof agentSummary> | void> {
      if (!HERDR_TARGET_PATTERN.test(target)) throw new HerdrCommandFailure('invalid_target')
      const until = ['working', 'done', 'blocked']
      if (waitForStart && hasSocket) {
        const result = await rpc('agent.prompt', { target, text: prompt, wait: { until, timeout_ms: 6_000 } },
          'agent_prompted', { timeoutMs: 8_000, signal })
        return agentSummary(decode(Schema.Struct({ agent }), result).agent)
      } else {
        const wait = waitForStart ? ['--wait', ...until.flatMap((status) => ['--until', status]), '--timeout', '6000'] : []
        const output = await command(['agent', 'prompt', target, ...wait, ...(prompt.startsWith('-') ? ['--'] : []), prompt],
          waitForStart ? 8_000 : undefined, signal)
        if (waitForStart && output.trim().startsWith('{')) {
          const result = decodeHerdrResult(Schema.Struct({ agent: Schema.optionalKey(agent) }), output)
          if (result.agent) return agentSummary(result.agent)
        }
      }
    },
    async sendKeys(paneId: string, keys: readonly string[], signal?: AbortSignal) {
      if (!HERDR_PANE_PATTERN.test(paneId)) throw new HerdrCommandFailure('invalid_target')
      validateKeys(keys)
      if (hasSocket) await rpc('pane.send_keys', { pane_id: paneId, keys }, 'ok', { signal })
      else await command(['pane', 'send-keys', paneId, ...keys], undefined, signal)
    },
    async sendAgentKeys(target: string, keys: readonly string[], signal?: AbortSignal) {
      if (!HERDR_TARGET_PATTERN.test(target)) throw new HerdrCommandFailure('invalid_target')
      validateKeys(keys)
      if (hasSocket) await rpc('agent.send_keys', { target, keys }, 'ok', { signal })
      else await command(['agent', 'send-keys', target, ...keys], undefined, signal)
    },
    async sendPaneInput(paneId: string, input: { text?: string; keys?: readonly string[] }, signal?: AbortSignal) {
      if (!HERDR_PANE_PATTERN.test(paneId)) throw new HerdrCommandFailure('invalid_target')
      if (!input.text && !input.keys?.length) throw new HerdrCommandFailure('invalid_input')
      if (input.keys?.length) validateKeys(input.keys)
      if (hasSocket) {
        await rpc('pane.send_input', { pane_id: paneId, text: input.text, keys: input.keys }, 'ok', { signal })
      } else {
        if (input.text) await command(['pane', 'send-text', paneId, ...(input.text.startsWith('-') ? ['--'] : []), input.text], undefined, signal)
        if (input.keys?.length) await command(['pane', 'send-keys', paneId, ...input.keys], undefined, signal)
      }
    },
    async sendPaneText(paneId: string, text: string, signal?: AbortSignal) {
      if (!HERDR_PANE_PATTERN.test(paneId)) throw new HerdrCommandFailure('invalid_target')
      if (hasSocket) await rpc('pane.send_text', { pane_id: paneId, text }, 'ok', { signal })
      else await command(['pane', 'send-text', paneId, ...(text.startsWith('-') ? ['--'] : []), text], undefined, signal)
    },
    async focusAgent(target: string) {
      if (!HERDR_TARGET_PATTERN.test(target)) throw new HerdrCommandFailure('invalid_target')
      try { await command(['agent', 'focus', target]) } catch (error) {
        if (!HERDR_PANE_PATTERN.test(target)) throw error
        await command(['pane', 'focus', target])
      }
    },
    async removeWorktree({ workspaceId, force, trustRepository }: { workspaceId: string; force?: boolean; trustRepository?: boolean }) {
      const removed = Schema.Struct({ type: Schema.Literal('worktree_removed') })
      decodeHerdrResult(removed, await command(['worktree', 'remove', '--workspace', workspaceId,
        ...(force ? ['--force'] : []), ...(trustRepository ? ['--trust-repository'] : [])], 45_000))
    },
    async closePane(paneId: string, signal?: AbortSignal) {
      if (!HERDR_PANE_PATTERN.test(paneId)) throw new HerdrCommandFailure('invalid_target')
      await rpc('pane.close', { pane_id: paneId }, 'ok', { signal })
    },
    async closeWorkspace(workspaceId: string) {
      await command(['workspace', 'close', workspaceId])
    },
    async ping(signal?: AbortSignal) {
      return decode(pong, await rpc('ping', {}, 'pong', { signal }))
    },
    async sessionSnapshot(signal?: AbortSignal) {
      const timeoutMs = 1800
      if (hasSocket) {
        const { snapshot } = await rpc('session.snapshot', {}, 'session_snapshot', { signal, timeoutMs }).catch(async (error: unknown) => {
          if (error instanceof HerdrCommandFailure && (error.code === 'server_not_running' || error.code === 'unknown_method')) {
            const status = await probeStatus(true)
            if (status.state !== 'ready') throw new HerdrCommandFailure(status.state, status.detail)
          }
          throw error
        })
        return decode(sessionSnapshot, snapshot)
      }
      const status = await probeStatus()
      if (status.state !== 'ready') throw new HerdrCommandFailure(status.state, status.detail)
      const [workspaceOutput, agentOutput] = await Promise.all([
        command(['workspace', 'list'], timeoutMs, signal), command(['agent', 'list'], timeoutMs, signal),
      ])
      try {
        return {
          ...decodeHerdrResult(workspaceList, workspaceOutput),
          ...decodeHerdrResult(Schema.Struct({ agents: sessionSnapshot.fields.agents }), agentOutput),
        }
      } catch { throw new HerdrCommandFailure('invalid_response') }
    },
    subscribeToPanes: hasSocket ? (paneIds: readonly string[], handlers: Parameters<HerdrSocketClient['subscribe']>[1]) => {
      let stream: ReturnType<HerdrSocketClient['subscribe']> | undefined
      const abort = new AbortController()
      const ready = withEnvironment((env) => {
        stream = socket(env)!.subscribe([
          { type: 'pane.exited' }, { type: 'pane.closed' },
          ...paneIds.map((pane_id) => ({ type: 'pane.agent_status_changed' as const, pane_id })),
        ], handlers, { timeoutMs: 1800, signal: abort.signal })
        return stream.ready
      })
      return { ready, close() { abort.abort(); stream?.close() } }
    } : undefined,
    async listAgents(signal?: AbortSignal) {
      const result = hasSocket
        ? decode(agentList, await rpc('agent.list', {}, 'agent_list', { signal }))
        : decodeHerdrResult(agentList, await command(['agent', 'list'], undefined, signal))
      return result.agents.map(agentSummary)
    },
    async getAgent(target: string, signal?: AbortSignal) {
      if (!HERDR_TARGET_PATTERN.test(target)) throw new HerdrCommandFailure('invalid_target')
      const schema = Schema.Struct({ agent })
      const result = hasSocket
        ? decode(schema, await rpc('agent.get', { target }, 'agent_info', { signal }))
        : decodeHerdrResult(schema, await command(['agent', 'get', target], undefined, signal))
      return agentSummary(result.agent)
    },
    async explainAgent(target: string, signal?: AbortSignal) {
      if (!HERDR_TARGET_PATTERN.test(target)) throw new HerdrCommandFailure('invalid_target')
      const schema = Schema.Struct({ explain: Schema.Unknown })
      const result = hasSocket
        ? decode(schema, await rpc('agent.explain', { target }, 'agent_explain', { signal }))
        : decodeHerdrResult(schema, await command(['agent', 'explain', target], undefined, signal))
      return result.explain
    },
    async listWorkspaces() {
      const result = hasSocket
        ? decode(workspaceList, await rpc('workspace.list', {}, 'workspace_list'))
        : decodeHerdrResult(workspaceList, await command(['workspace', 'list']))
      return result.workspaces.map(workspaceSummary)
    },
    async listPanes(workspaceId: string) {
      const schema = Schema.Struct({ panes: Schema.Array(pane) })
      const result = hasSocket
        ? decode(schema, await rpc('pane.list', { workspace_id: workspaceId }, 'pane_list'))
        : decodeHerdrResult(schema, await command(['pane', 'list', '--workspace', workspaceId]))
      return result.panes.map((row) => ({ paneId: row.pane_id, cwd: row.foreground_cwd ?? row.cwd ?? null }))
    },
    async getPane(paneId: string, signal?: AbortSignal) {
      if (!HERDR_PANE_PATTERN.test(paneId)) throw new HerdrCommandFailure('invalid_target')
      const schema = Schema.Struct({ pane })
      const result = hasSocket
        ? decode(schema, await rpc('pane.get', { pane_id: paneId }, 'pane_info', { signal }))
        : decodeHerdrResult(schema, await command(['pane', 'get', paneId], undefined, signal))
      return { paneId: result.pane.pane_id, cwd: result.pane.foreground_cwd ?? result.pane.cwd ?? null,
        terminalId: result.pane.terminal_id ?? null, agentKind: result.pane.agent ?? null }
    },
    readAgentOutput(target: string, lines = 120, options?: { signal?: AbortSignal; timeoutMs?: number }) {
      if (!HERDR_TARGET_PATTERN.test(target)) throw new HerdrCommandFailure('invalid_target')
      return read('agent.read', target, 'recent_unwrapped', lines, options)
    },
    readPane(paneId: string, lines: number, signal?: AbortSignal) {
      if (!HERDR_PANE_PATTERN.test(paneId)) throw new HerdrCommandFailure('invalid_target')
      return read('pane.read', paneId, 'recent_unwrapped', lines, { signal })
    },
    readVisiblePane(paneId: string, lines = 40, signal?: AbortSignal) {
      if (!HERDR_PANE_PATTERN.test(paneId)) throw new HerdrCommandFailure('invalid_target')
      return read('pane.read', paneId, 'visible', lines, { signal })
    },
    listIntegrations,
    async installIntegration(target: string, signal?: AbortSignal) {
      const schema = Schema.Struct({ details: Schema.Struct({ messages: Schema.Array(Schema.String) }) })
      return decode(schema, await rpc('integration.install', { target }, 'integration_install', { signal })).details
    },
    probeStatus,
    async bootstrapSkill(directory: string, binaryPath: string) {
      const path = join(directory, 'skills/herdr/SKILL.md')
      const pendingAttempt = skillAttempts.get(binaryPath)
      if (pendingAttempt) {
        await pendingAttempt
        return
      }
      const attempt = (async () => {
        try {
          const { stdout } = await withEnvironment((env) => Effect.runPromise(invoke(binaryPath, ['--skill'], 3_000, env)))
          if (!/^---\r?\n[\s\S]*?^name:\s*herdr\s*$/m.test(stdout)) return false
          await mkdir(dirname(path), { recursive: true, mode: 0o700 })
          await writeFile(path, stdout, { flag: 'wx', mode: 0o600 })
          return true
        } catch { return false }
      })()
      skillAttempts.set(binaryPath, attempt)
      if (await attempt) skillAttempts.delete(binaryPath)
    },
  }
}

export class HerdrGateway extends Context.Service<HerdrGateway, ReturnType<typeof makeHerdrGateway>>()('@damiao/daemon/HerdrGateway') {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const runner = yield* CommandRunner
    return makeHerdrGateway(runner)
  }))

  static readonly runtimeLayer = Layer.effect(this, Effect.gen(function* () {
    const runner = yield* CommandRunner
    const { directory } = yield* DaemonConfig
    return CommandRunner.isLive(runner)
      ? makeHerdrGateway(runner, findHerdrExecutable, Date.now, undefined, makeHerdrRuntime(directory))
      : makeHerdrGateway(runner)
  }))
}
