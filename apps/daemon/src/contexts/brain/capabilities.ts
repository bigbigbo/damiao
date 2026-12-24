import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getAgentDir, loadSkillsFromDir, type LoadedMcpConfig, type Skill } from '@earendil-works/pi-coding-agent'
import { McpDefinition, McpExposure, McpName, ValidationError, type CapabilitiesSnapshot, type McpSummary, type UpdateCapabilities } from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { redactMcpArgs, redactMcpCommand, redactMcpUrl } from '../connectors/store-utils.js'
import { commitAgentHomeWrite } from '../../platform/agent-home-lock.js'

const coreSkills = new Set(['herdr', 'ego-browser', 'agent-desktop', 'gh-stack', 'archify', 'grill-me'])
const decodeMcp = Schema.decodeUnknownOption(McpDefinition)
const decodeName = Schema.decodeUnknownOption(McpName)
const decodeExposure = Schema.decodeUnknownOption(McpExposure)
type StoredMcp = McpDefinition & { enabled: boolean; exposure: typeof McpExposure.Type }

export function defaultStateDirectory() {
  return resolve(process.env.DAMIAO_DIR || join(homedir(), '.damiao'))
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function readJson(path: string, isolated = false): unknown {
  try {
    if (!isolated) return JSON.parse(readFileSync(path, 'utf8'))
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!fstatSync(file).isFile()) throw new Error('Not a regular file')
      return JSON.parse(readFileSync(file, 'utf8'))
    } finally { closeSync(file) }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ValidationError({ message: `无法读取配置：${path}` })
  }
}

function writePrivateJson(path: string, value: unknown) {
  commitAgentHomeWrite(path, () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      renameSync(temp, path)
    } finally { rmSync(temp, { force: true }) }
  })
}

export class CapabilitySettings {
  readonly mcpFile: string
  readonly skillsFile: string

  constructor(readonly directory: string, private readonly home = homedir(), private readonly piDir = getAgentDir()) {
    this.mcpFile = join(directory, 'mcp.json')
    this.skillsFile = join(directory, 'skills.json')
  }

  private scanSkills() {
    const preferences = object(readJson(this.skillsFile))
    const custom = join(this.directory, 'skills')
    const roots = new Set([custom, join(this.piDir, 'skills'), ...[
      '.pi/agent/skills', '.agents/skills', '.codex/skills', '.codex/skills/.system', '.claude/skills', '.cursor/skills',
      '.gemini/skills', '.gemini/config/skills', '.gemini/antigravity-cli/skills', '.config/opencode/skills',
    ].map((path) => join(this.home, path))])
    const entries = new Map<string, { skill: Skill; sources: string[]; enabled: boolean; defaultEnabled: boolean }>()
    for (const root of roots) {
      for (const skill of loadSkillsFromDir({ dir: root, source: root }).skills.sort((left, right) => left.filePath.localeCompare(right.filePath))) {
        const existing = entries.get(skill.name)
        if (existing) {
          if (!existing.sources.includes(root)) existing.sources.push(root)
          continue
        }
        const defaultEnabled = root === custom || coreSkills.has(skill.name)
        const preference = Object.hasOwn(preferences, skill.name) ? preferences[skill.name] : undefined
        entries.set(skill.name, { skill, sources: [root], enabled: typeof preference === 'boolean' ? preference : defaultEnabled, defaultEnabled })
      }
    }
    return entries
  }

  hasHerdrSkill() {
    return this.scanSkills().has('herdr')
  }

  herdrEnabled() {
    const saved = readJson(this.skillsFile)
    if (saved === undefined) return true
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)
      || (Object.hasOwn(saved, 'herdr') && typeof object(saved).herdr !== 'boolean')) {
      throw new ValidationError({ message: 'skills.json 格式无效。' })
    }
    return object(saved).herdr !== false
  }

  setHerdrEnabled(enabled: boolean) {
    writePrivateJson(this.skillsFile, { ...object(readJson(this.skillsFile)), herdr: enabled })
  }

  enabledSkills() {
    return [...this.scanSkills().values()].filter(({ enabled }) => enabled).map(({ skill }) => skill)
  }

  discoveredSkillsCount() {
    return this.scanSkills().size
  }

  private localMcpFiles() {
    return [...new Set([join(this.piDir, 'mcp.json'), join(this.home, '.pi/agent/mcp.json'),
      join(this.home, '.cursor/mcp.json'), join(this.home, '.gemini/settings.json'), join(this.home, '.claude.json')])]
      .filter((path) => resolve(path) !== resolve(this.mcpFile))
  }

  private readMcp(path: string, strict: boolean, warnings: string[] = []) {
    const raw = readJson(path, strict)
    const servers = new Map<string, StoredMcp>()
    if (raw === undefined) return servers
    const rawServers = object(raw).mcpServers
    if (strict && (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers))) {
      throw new ValidationError({ message: 'MCP 配置格式无效。' })
    }
    for (const [name, value] of Object.entries(object(rawServers))) {
      const fields = object(value)
      const type = fields.type ?? (fields.command ? 'stdio' : fields.url ? 'http' : undefined)
      const decoded = decodeMcp({ ...fields, type: type === 'streamable-http' || type === 'streamableHttp' ? 'http' : type })
      if (Option.isNone(decoded) || Option.isNone(decodeName(name)) || !validMcpEndpoint(decoded.value)) {
        if (strict) throw new ValidationError({ message: 'MCP 配置包含无效服务。' })
        warnings.push(`跳过无法识别的 MCP 服务：${path}`)
        continue
      }
      servers.set(name, {
        ...decoded.value, enabled: strict && fields.enabled === true,
        exposure: Option.getOrElse(decodeExposure(fields.exposure), () => 'deferred' as const),
      })
    }
    return servers
  }

  loadMcp(): LoadedMcpConfig {
    try {
      const servers = [...this.readMcp(this.mcpFile, true)].flatMap(([name, config]) => {
        if (!config.enabled) return []
        const piConfig = config.type === 'stdio' ? { ...config, args: [...config.args ?? []] } : config
        return [{ name, config: piConfig, source: this.mcpFile, scope: 'global' as const }]
      })
      return { servers, errors: [], autoEnableCodemode: false }
    } catch { return { servers: [], errors: ['无法读取 MCP 配置。'], autoEnableCodemode: false } }
  }

  snapshot(): CapabilitiesSnapshot {
    const warnings: string[] = []
    const configured = this.readMcp(this.mcpFile, true)
    const discoveredMcp = this.localMcpFiles().flatMap((path) => {
      try {
        return [...this.readMcp(path, false, warnings)].map(([name, server]) => summarize(name, path, server, configured.has(name)))
      } catch { warnings.push(`无法读取 MCP 配置：${path}`); return [] }
    })
    const skills = [...this.scanSkills().values()].map(({ skill, sources, enabled, defaultEnabled }) => ({
      name: skill.name, description: skill.description, path: skill.filePath, sources, enabled, defaultEnabled,
    })).sort((left, right) => left.name.localeCompare(right.name))
    return {
      skills, configuredMcp: [...configured].map(([name, server]) => summarize(name, this.mcpFile, server, true)),
      discoveredMcp, warnings: [...new Set(warnings)],
    }
  }

  update(input: UpdateCapabilities): CapabilitiesSnapshot {
    if (input.action === 'skill') {
      if (input.name === 'herdr') this.setHerdrEnabled(input.enabled)
      else if (!this.scanSkills().has(input.name)) throw new ValidationError({ message: 'Skill 已不在扫描结果中，请重扫。' })
      else writePrivateJson(this.skillsFile, { ...object(readJson(this.skillsFile)), [input.name]: input.enabled })
      return this.snapshot()
    }
    const servers = this.readMcp(this.mcpFile, true)
    const existing = servers.get(input.name)
    switch (input.action) {
      case 'import':
      case 'add': {
        if (existing) throw new ValidationError({ message: '已配置同名 MCP 服务。' })
        const server = input.action === 'add' ? input.definition
          : this.localMcpFiles().includes(input.source) ? this.readMcp(input.source, false).get(input.name) : undefined
        if (!server || !validMcpEndpoint(server)) throw new ValidationError({ message: 'MCP 服务配置无效或已移除。' })
        servers.set(input.name, { ...server, enabled: false, exposure: 'deferred' })
        break
      }
      case 'remove':
        servers.delete(input.name)
        break
      case 'edit': {
        if (!existing) throw new ValidationError({ message: '尚未配置此服务。' })
        const { action, name, ...patch } = input
        const decoded = decodeMcp({ ...existing, ...patch })
        if (Option.isNone(decoded) || !validMcpEndpoint(decoded.value)) throw new ValidationError({ message: 'MCP 服务配置无效。' })
        servers.set(name, { ...decoded.value, enabled: patch.enabled ?? existing.enabled, exposure: patch.exposure ?? existing.exposure })
        break
      }
    }
    writePrivateJson(this.mcpFile, { mcpServers: Object.fromEntries(servers) })
    return this.snapshot()
  }
}

function validMcpEndpoint(server: McpDefinition) {
  if (server.type === 'stdio') return true
  const url = URL.parse(server.url)
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:')
}

function summarize(name: string, source: string, server: StoredMcp, imported: boolean): McpSummary {
  const stdio = server.type === 'stdio'
  const secretValues = stdio ? Object.values(server.env ?? {}) : []
  const args = !stdio ? [] : redactMcpArgs(server.args ?? [], secretValues)
  return {
    name, source, transport: stdio ? 'stdio' : 'streamable-http',
    command: stdio ? redactMcpCommand(server.command, secretValues) : null, args,
    url: stdio ? null : redactMcpUrl(server.url),
    envKeys: stdio ? Object.keys(server.env ?? {}) : [], headerKeys: stdio ? [] : Object.keys(server.headers ?? {}),
    enabled: server.enabled, exposure: server.exposure, imported,
  }
}
