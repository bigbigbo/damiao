import { MiniAppId, type JsonValue } from '@damiao/contracts'
import { HERDR_TARGET_PATTERN } from '../../platform/herdr-gateway.js'
import { herdrPixelOfficeUi } from './herdr-pixel-office-ui.js'
import { buildMiniAppBundle, type MiniAppBundleChecks } from './scaffold.js'

export const HERDR_PIXEL_OFFICE_APP_ID = MiniAppId.make('herdr-pixel-office')

const server = String.raw`
const targetPattern = ${HERDR_TARGET_PATTERN}

async function snapshot(ctx) {
  const data = await ctx.callHost('herdr.read', { action: 'snapshot' })
  const counts = { total: 0, working: 0, blocked: 0, idle: 0, done: 0, unknown: 0 }
  const rooms = new Map(data.workspaces.map((room) => [room.id, { ...room, seats: [] }]))
  for (const seat of data.agents) {
    let room = rooms.get(seat.workspace_id)
    if (!room) {
      room = { id: seat.workspace_id, label: seat.workspace_id, checkout_path: null, agent_status: 'unknown', seats: [] }
      rooms.set(room.id, room)
    }
    room.seats.push({
      ...seat,
      projectName: room.projectName || seat.projectName || (room.label === room.id ? '未知项目' : room.label),
      workspaceLabel: room.label,
    })
    counts.total++
    counts[seat.agent_status]++
  }
  return { available: data.available, reason: data.reason, counts, workspaces: [...rooms.values()], refreshedAt: new Date().toISOString() }
}

export default async function handle(req, ctx) {
  if (req.method === 'GET' && req.path === '/agent-output') {
    const target = req.query.target
    if (typeof target !== 'string' || !targetPattern.test(target)) {
      return { status: 400, body: { error: '请输入合法的 Agent 名称或 Pane ID。' } }
    }
    try {
      return await ctx.callHost('herdr.read', { action: 'read_agent', target, lines: 40 })
    } catch (error) {
      return { status: 404, body: { error: '无法读取终端摘要，请确认工位仍在线后重试。' } }
    }
  }
  if ((req.method === 'GET' && req.path === '/snapshot') || (req.method === 'POST' && req.path === '/refresh')) {
    return snapshot(ctx)
  }
  if (req.method === 'GET' && req.path === '/summary') {
    const { available, reason, counts, workspaces, refreshedAt } = await snapshot(ctx)
    const active = workspaces.flatMap((room) => room.seats
      .filter((seat) => seat.agent_status === 'working' || seat.agent_status === 'blocked')
      .map((seat) => ({
        name: seat.name, agent: seat.agent, status: seat.agent_status, pane_id: seat.pane_id,
        workspace: seat.workspaceLabel, projectName: seat.projectName,
      })))
    return { available, reason, counts, refreshedAt, active }
  }
  return { status: 404, body: { error: '接口不存在。' } }
}
`

export const herdrPixelOfficeBundle = buildMiniAppBundle({
  version: 'v3',
  manifest: {
    id: HERDR_PIXEL_OFFICE_APP_ID,
    name: 'Herdr 像素办公室',
    description: '实时以像素办公室场景展示本机 Herdr Workspace 与各 Coding Agent 运行状态',
    permissions: ['herdr.read'],
    endpoints: [
      { method: 'GET', path: '/snapshot', description: '读取实时工位状态与统计。' },
      { method: 'POST', path: '/refresh', description: '立即重读 Herdr 并通知办公室刷新。' },
      { method: 'GET', path: '/agent-output', description: '按 target 读取近期终端摘要。' },
      { method: 'GET', path: '/summary', agentTool: 'herdr_pixel_office_summary', description: '读取正在工作或阻塞的 Agent 概要。' },
    ],
  },
  ui: herdrPixelOfficeUi,
  server,
})

export const herdrPixelOfficeBundleChecks: MiniAppBundleChecks = {
  hostReads: {
    'herdr.read': (input): JsonValue => {
      if ((input as { action: string }).action === 'read_agent') return { target: 'w1:p1', lines: 40, output: 'Checks passed' }
      return {
        available: true, reason: null, workspaces: [{ id: 'w1', label: 'Studio', projectName: 'demo-studio', checkout_path: null, agent_status: 'working' }],
        agents: [{ name: 'studio-dev', pane_id: 'w1:p1', workspace_id: 'w1', agent: 'codex', agent_status: 'working' }],
      }
    },
  },
  requests: [
    { method: 'GET', path: '/snapshot' },
    { method: 'POST', path: '/refresh' },
    { method: 'GET', path: '/agent-output', query: { target: 'w1:p1' } },
    { method: 'GET', path: '/summary' },
  ],
}
