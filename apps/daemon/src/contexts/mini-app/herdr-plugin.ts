import { homedir } from 'node:os'
import { basename } from 'node:path'
import { Effect, Layer, Schema } from 'effect'
import { HERDR_TARGET_PATTERN, HerdrCommandFailure, HerdrGateway } from '../../platform/herdr-gateway.js'
import { redactHerdrText, sanitizeHerdrExcerpt } from '../../platform/herdr-redaction.js'
import { PluginHost } from '../../platform/plugin-host.js'

type Snapshot = Awaited<ReturnType<HerdrGateway['Service']['sessionSnapshot']>>
const decodeRequest = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ action: Schema.Literal('snapshot') }),
  Schema.Struct({ action: Schema.Literal('read_agent'), target: Schema.String, lines: Schema.optionalKey(Schema.Finite) }),
]))

function agentStatus(status?: string | null) {
  switch (status) {
    case 'working': case 'blocked': case 'idle': case 'done': return status
    default: return 'unknown'
  }
}

function safePath(path?: string | null) {
  if (!path) return null
  const clean = redactHerdrText(path)
  const home = homedir()
  return clean === home || clean.startsWith(`${home}/`) ? `~${clean.slice(home.length)}` : clean
}

function pathName(path?: string | null) {
  if (!path) return null
  const name = basename(path.trim())
  return name && name !== '.' && name !== '..' ? redactHerdrText(name) : null
}

function projectWorkspaces(workspaces: Snapshot['workspaces']) {
  return workspaces.map((row) => {
    const checkoutPath = row.worktree?.checkout_path ?? row.checkout_path
    return {
      id: row.workspace_id,
      label: redactHerdrText(row.label?.trim() || row.workspace_id),
      projectName: redactHerdrText(row.worktree?.repo_name?.trim() ?? '') || pathName(checkoutPath),
      checkout_path: safePath(checkoutPath),
      agent_status: agentStatus(row.agent_status),
    }
  })
}

function projectAgents(agents: Snapshot['agents']) {
  return agents.map((row) => ({
    name: row.name && HERDR_TARGET_PATTERN.test(row.name) ? row.name : null,
    pane_id: row.pane_id,
    workspace_id: row.workspace_id,
    tab_id: row.tab_id ?? null,
    agent: redactHerdrText(row.agent ?? 'unknown'),
    agent_status: agentStatus(row.agent_status),
    cwd: safePath(row.cwd),
    projectName: pathName(row.cwd),
    terminal_title_stripped: row.terminal_title_stripped ? redactHerdrText(row.terminal_title_stripped) : null,
    interactive_ready: row.interactive_ready ?? false,
    focused: row.focused ?? false,
  }))
}

function unavailable(reason: string) {
  return { available: false, reason, workspaces: [], agents: [] }
}

export const HerdrReadPluginLayer = Layer.effectDiscard(Effect.gen(function* () {
  const gateway = yield* HerdrGateway
  const plugins = yield* PluginHost
  async function snapshot() {
    try {
      const { workspaces, agents } = await gateway.sessionSnapshot()
      return { available: true, reason: null, workspaces: projectWorkspaces(workspaces), agents: projectAgents(agents) }
    } catch (error) {
      if (error instanceof HerdrCommandFailure) {
        switch (error.code) {
          case 'absent': case 'stopped': case 'incompatible': return unavailable(error.message)
          case 'invalid_response': return unavailable('Herdr 返回的工作区或工位数据格式有误。')
        }
      }
      return unavailable('无法连接 Herdr，或读取已超时。')
    }
  }

  yield* plugins.register('herdr.read', async (params: unknown) => {
    const request = decodeRequest(params)
    if (request.action === 'snapshot') return snapshot()
    if (!HERDR_TARGET_PATTERN.test(request.target)) throw new Error('请输入合法的 Agent 名称或 Pane ID。')
    const lines = Math.min(80, Math.max(20, Math.trunc(request.lines ?? 40)))
    const stdout = await gateway.readAgentOutput(request.target, lines, { timeoutMs: 1800 }).catch(() => { throw new Error('无法读取终端摘要，请确认工位仍在线后重试。') })
    const output = sanitizeHerdrExcerpt(stdout, { maxLines: lines, maxBytes: 16_000 })
    return { target: request.target, lines, output }
  })
}))
