import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, rmSync } from 'node:fs'
import { mkdirSync, renameSync, writeFileSync } from '../../platform/fenced-files.js'
import { dirname, join } from 'node:path'
import {
  ConflictError, maxOrchestrationChars, ValidationError,
  type OrchestrationPreferencesPayload, type UpdateOrchestrationPreferencesInput,
} from '@damiao/contracts'
import type { HerdrGateway } from '../../platform/herdr-gateway.js'
import { readHerdrSettings } from '../../platform/herdr-settings.js'
import type { CapabilitySettings } from './capabilities.js'
import { standingMarkdownLimits } from './memory-files.js'

export const maxOrchestrationFileBytes = 64 * 1024

function readOptional(path: string, truncateAt?: number): Buffer | null {
  let file: number
  try { file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    const info = fstatSync(file)
    if (!info.isFile() || (truncateAt === undefined && info.size > maxOrchestrationFileBytes)) throw new ValidationError({ message: '偏好文件无法读取，或超过 64 KiB。请在本地编辑器中检查。' })
    const bytes = Buffer.alloc(truncateAt === undefined ? info.size + 1 : Math.min(truncateAt, info.size))
    let length = 0
    while (length < bytes.length) {
      const read = readSync(file, bytes, length, bytes.length - length, null)
      if (!read) break
      length += read
    }
    if (length > info.size) throw new ConflictError({ message: '偏好文件正在更新，请重新加载。' })
    return bytes.subarray(0, length)
  } finally { closeSync(file) }
}

function revision(bytes: Buffer | null) {
  return bytes ? createHash('sha256').update(bytes).digest('hex') : 'missing'
}

export class OrchestrationPreferences {
  readonly path: string
  private readonly userPath: string

  constructor(directory: string) {
    this.path = join(directory, 'memory/ORCHESTRATION.md')
    this.userPath = join(directory, 'memory/USER.md')
  }

  read(): OrchestrationPreferencesPayload {
    const bytes = readOptional(this.path)
    const content = bytes?.toString('utf8') ?? ''
    return {
      path: this.path, content, exists: bytes !== null, revision: revision(bytes),
      maxChars: maxOrchestrationChars,
      fallbackSource: content.trim().length === 0 && this.readUserPreferences() ? 'user_md' : null,
    }
  }

  write({ content, expectedRevision }: UpdateOrchestrationPreferencesInput): OrchestrationPreferencesPayload {
    if (content.length > maxOrchestrationChars) throw new ValidationError({ message: '编排偏好超过字符上限。' })
    const checkRevision = () => {
      if (revision(readOptional(this.path)) !== expectedRevision) {
        throw new ConflictError({ message: '编排偏好已更新，草稿未保存。请加载最新版本后再试。' })
      }
    }
    checkRevision()
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' })
      checkRevision()
      renameSync(temporary, this.path)
    } finally { rmSync(temporary, { force: true }) }
    return this.read()
  }

  private readUserPreferences() {
    const limit = standingMarkdownLimits['USER.md']
    const user = (readOptional(this.userPath, limit * 4)?.toString('utf8') ?? '').slice(0, limit)
    return user.trim().length > 0 ? user : ''
  }

  promptContent() {
    return readOptional(this.path)?.toString('utf8').slice(0, maxOrchestrationChars) ?? ''
  }

  coordinationInstructions() {
    const content = this.promptContent()
    if (content.trim().length > 0) return `## ORCHESTRATION.md\n${content}`
    const user = this.readUserPreferences()
    return user ? `## USER.md\n${user}` : ''
  }

}

export async function probeHerdrEnvironment(
  gateway: HerdrGateway['Service'],
  capabilities: CapabilitySettings,
  refresh = false,
) {
  const [probe, settings] = await Promise.all([
    gateway.probeStatus(refresh),
    readHerdrSettings(capabilities.directory),
  ])
  const integrationWarnings = settings.warning ? [...probe.integrationWarnings, settings.warning] : probe.integrationWarnings
  let skillEnabled: boolean
  try { skillEnabled = capabilities.herdrEnabled() } catch {
    const warning = '无法读取 skills.json 或配置格式有误。修复配置后可重新启用 Herdr 技能。'
    return {
      ...probe,
      skillEnabled: false,
      integrationWarnings: [...integrationWarnings, warning],
    }
  }
  if (probe.state === 'ready' && probe.binaryPath && !capabilities.hasHerdrSkill()) {
    await gateway.bootstrapSkill(capabilities.directory, probe.binaryPath)
  }
  return { ...probe, skillEnabled, integrationWarnings }
}
