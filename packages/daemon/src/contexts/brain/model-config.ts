import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent'
import {
  BrainModelConfig, JudgeModelConfig, UpdateBrainModelConfig, type DiscoveredModel, type EffectiveBrainModel,
} from '@damiao/contracts'
import { Schema } from 'effect'

type ModelInfo = Pick<DiscoveredModel, 'provider' | 'id' | 'name' | 'reasoning'>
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

  async setConfig(input: UpdateBrainModelConfig): Promise<BrainModelConfig> {
    const { provider, modelId, thinkingLevel = null } = decodeUpdate(input)
    const config = { provider, modelId, thinkingLevel, updatedAt: new Date().toISOString() }
    await this.writeConfig(async () => ({ ...config, ...await this.getJudgeConfig() }))
    return config
  }

  async getJudgeConfig(): Promise<JudgeModelConfig> {
    const raw: Record<string, unknown> = await readFile(this.path, 'utf8').then((text) => JSON.parse(text), (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return {}
    })
    return Schema.decodeUnknownSync(JudgeModelConfig)({ judge: raw.judge ?? null, phrase: raw.phrase ?? null })
  }

  async setJudgeConfig(input: JudgeModelConfig): Promise<JudgeModelConfig> {
    const config = Schema.decodeUnknownSync(JudgeModelConfig)(input)
    await this.writeConfig(async () => ({ ...await this.getConfig(), ...config }))
    return config
  }

  private writeConfig(read: () => Promise<BrainModelConfig & JudgeModelConfig>): Promise<void> {
    const write = this.pendingWrite.then(async () => {
      const { judge, phrase, ...config } = await read()
      await this.writeFile({ ...config, ...(judge ? { judge } : {}), ...(phrase ? { phrase } : {}) })
    })
    this.pendingWrite = write.catch(() => {})
    return write
  }

  private async writeFile(config: BrainModelConfig & Partial<JudgeModelConfig>): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
      await rename(temporary, this.path)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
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

  async listDiscoveredModels(cwd = this.directory): Promise<DiscoveredModel[]> {
    const models = await (this.options.discoverModels?.(cwd) ?? this.discoverPiModels(cwd))
    return models.map(({ provider, id, name, reasoning }) => ({
      provider, id, name, reasoning,
      strengths: reasoning ? ['多步推理', '复杂信息归纳'] : ['日常问答', '文本整理'],
      recommendedFor: reasoning ? '方案比较、排查复杂问题' : '摘要、改写和简短沟通',
    }))
  }

  private async discoverPiModels(cwd: string): Promise<readonly ModelInfo[]> {
    const { createAgentSessionServices } = await import('@earendil-works/pi-coding-agent')
    const { modelRuntime } = await createAgentSessionServices({
      cwd, agentDir: this.options.agentDir, resourceLoaderOptions: { noExtensions: true },
    })
    return modelRuntime.getAvailable()
  }
}
