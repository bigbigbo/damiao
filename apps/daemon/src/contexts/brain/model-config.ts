import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent'
import {
  BrainModelConfig, UpdateBrainModelConfig, type DiscoveredModel, type EffectiveBrainModel,
} from '@damiao/contracts'
import { Clock, Effect, Schema } from 'effect'
import { commitAgentHomeWrite } from '../../platform/agent-home-lock.js'

const MAX_CONTEXT_WINDOW = 100_000_000
const checkedContextWindow = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_CONTEXT_WINDOW ? value : null

type ModelInfo = Pick<DiscoveredModel, 'provider' | 'id' | 'name' | 'reasoning'> & {
  readonly contextWindow?: number | null
}
type PiThinkingLevel = NonNullable<CreateAgentSessionOptions['thinkingLevel']>

interface BrainModelConfigOptions {
  agentDir?: string
  discoverModels?: (cwd: string) => Promise<readonly ModelInfo[]>
}

const decodeConfig = Schema.decodeUnknownSync(Schema.fromJsonString(BrainModelConfig))
const decodeUpdate = Schema.decodeUnknownSync(UpdateBrainModelConfig)

export class BrainModelConfigStore {
  private readonly path: string
  private pendingWrite = Promise.resolve()

  constructor(
    private readonly directory = resolve(process.env.DAMIAO_DIR || join(homedir(), '.damiao')),
    private readonly options: BrainModelConfigOptions = {},
  ) {
    this.path = join(directory, 'brain-config.json')
  }

  async getConfig(): Promise<BrainModelConfig> {
    const contents = await readFile(this.path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    return contents === undefined
      ? { provider: null, modelId: null, thinkingLevel: null, updatedAt: null }
      : decodeConfig(contents)
  }

  async setConfig(input: UpdateBrainModelConfig, now = Effect.runSync(Clock.currentTimeMillis)): Promise<BrainModelConfig> {
    const { provider, modelId, thinkingLevel = null } = decodeUpdate(input)
    const config = { provider, modelId, thinkingLevel, updatedAt: new Date(now).toISOString() }
    const write = this.pendingWrite.then(() => this.writeFile(config))
    this.pendingWrite = write.catch(() => {})
    await write
    return config
  }

  private writeFile(config: BrainModelConfig): void {
    commitAgentHomeWrite(this.directory, () => {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      const temporary = `${this.path}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
        renameSync(temporary, this.path)
      } finally { rmSync(temporary, { force: true }) }
    })
  }

  async getEffectiveModel(cwd = this.directory): Promise<EffectiveBrainModel & { thinkingLevel: PiThinkingLevel | null }> {
    const { provider, modelId, thinkingLevel } = await this.getConfig()
    if (provider && modelId) return { provider, modelId, thinkingLevel, source: 'configured' }
    const { getAgentDir, SettingsManager } = await import('@earendil-works/pi-coding-agent')
    const { defaultProvider, defaultModel, defaultThinkingLevel } =
      SettingsManager.create(cwd, this.options.agentDir ?? getAgentDir(), { projectTrusted: false }).getGlobalSettings()
    return {
      provider: defaultProvider ?? null,
      modelId: defaultModel ?? null,
      thinkingLevel: defaultThinkingLevel ?? null,
      source: defaultProvider && defaultModel ? 'pi_global_default' : 'none',
    }
  }

  async listDiscoveredModels(cwd = this.directory, available: readonly ModelInfo[] = []): Promise<DiscoveredModel[]> {
    const models = await (this.options.discoverModels?.(cwd) ?? available)
    return models.map(({ provider, id, name, reasoning, contextWindow }) => ({
      provider, id, name, reasoning,
      contextWindow: checkedContextWindow(contextWindow),
      strengths: reasoning ? ['多步推理', '复杂信息归纳'] : ['日常问答', '文本整理'],
      recommendedFor: reasoning ? '方案比较、排查复杂问题' : '摘要、改写和简短沟通',
    }))
  }

}
