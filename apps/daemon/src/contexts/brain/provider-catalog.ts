import {
  ConflictError, NotFoundError, ProviderId, ProviderModelSummary, type ProviderCatalogItem,
  type ProviderCatalogSnapshot, type ProviderModelsSnapshot,
} from '@damiao/contracts'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Schema } from 'effect'
import { builtinProviderIds, customAuthMode, isReadOnlyProvider, type ModelsJsonStore } from './models-json-store.js'
import type { PiModelRuntime } from './pi-model-runtime.js'

const isProviderId = Schema.is(ProviderId)
const isModelId = Schema.is(ProviderModelSummary.fields.id)
const isModelName = Schema.is(ProviderModelSummary.fields.name)
const sources = {
  stored: 'Pi CLI 共享凭据', runtime: '运行时凭据', environment: '环境变量', fallback: 'Provider 默认凭据',
  models_json_key: 'models.json 凭据', models_json_command: 'models.json 命令型凭据',
}
const checkedNumber = (value: number, max: number) => Number.isInteger(value) && value >= 1 && value <= max ? value : null
const configError = 'Pi 模型配置无法完全加载，请检查 models.json 与共享凭据。'

function modelList(runtime: ModelRuntime, id: string): ProviderModelsSnapshot['models'] {
  return runtime.getModels(id).filter((model) =>
    isModelId(model.id) && runtime.getPhysicalModel(id, model.id) !== undefined,
  ).map((model) => ({
    id: model.id, name: isModelName(model.name) ? model.name.trim() : model.id, reasoning: model.reasoning,
    contextWindow: checkedNumber(model.contextWindow, 100_000_000), maxTokens: checkedNumber(model.maxTokens, 10_000_000),
    api: model.api,
  }))
}

export function makeProviderCatalog(models: PiModelRuntime['Service'], files: ModelsJsonStore['Service']) {
  const notFound = () => new NotFoundError({ message: '未找到 Provider。' })
  const list = async (now: number, refresh = false): Promise<ProviderCatalogSnapshot> => {
    let modelsJsonError: string | null = null
    const capture = <A>(fn: () => A, fallback: A) => {
      try { return fn() } catch { modelsJsonError = configError; return fallback }
    }
    const config = capture(() => files.readModelsForDisplay(), { models: { providers: {} }, writable: false })
    const custom = config.models.providers
    const auth = capture(() => files.readAuth().data, null)
    let runtime: ModelRuntime | undefined
    try { runtime = await (refresh ? models.refreshRuntime() : models.getRuntime()) }
    catch (error) {
      if (!(error instanceof ConflictError)) throw error
      modelsJsonError = configError
    }
    if (runtime?.getError()) modelsJsonError = configError
    const registry = new Set(runtime?.getRegisteredProviderIds())
    const ids = new Set([...(runtime?.getProviders().map(({ id }) => id) ?? []), ...registry, ...Object.keys(custom)])
    const providers = Array.from(ids).filter(isProviderId).map((id): ProviderCatalogItem => {
      const provider = runtime?.getProvider(id)
      const origin = builtinProviderIds.has(id) ? 'builtin' : registry.has(id) ? 'extension' : 'models_json'
      const entry = Object.hasOwn(custom, id) ? custom[id] : undefined
      const stored = auth && Object.hasOwn(auth, id) ? auth[id] : undefined
      const status = runtime?.getProviderAuthStatus(id)
      const source = status?.source ?? null
      const mode = entry && origin === 'models_json' ? customAuthMode(entry, Boolean(stored)) : undefined
      const oauth = provider?.auth.oauth
      const apiKey = provider?.auth.apiKey
      const isUsingOAuth = runtime?.isUsingOAuth(id) ?? false
      const configured = runtime?.hasConfiguredAuth(id) ?? false
      return {
        id, name: provider?.name?.trim() || (typeof entry?.name === 'string' && entry.name.trim()) || id,
        origin, supportsOAuth: Boolean(oauth?.login), oauthName: oauth?.name ?? null,
        oauthLoginLabel: oauth?.loginLabel ?? null, oauthIsSubscription: oauth?.isSubscription ?? false,
        supportsApiKeyLogin: Boolean(apiKey?.login), apiKeyName: apiKey?.name ?? null,
        modelCount: runtime ? modelList(runtime, id).length : 0,
        authStatus: {
          configured, source, credentialType: source === 'stored' ? stored?.type ?? null
            : isUsingOAuth ? 'oauth' : configured ? 'api_key' : null,
          label: mode === 'none' ? '本地无鉴权' : source ? sources[source] : null,
          isUsingOAuth, isUsingSubscription: runtime?.isUsingSubscription(id) ?? false,
          sharedWithPiCli: source === 'stored',
        },
        editableCustom: config.writable && auth !== null && origin === 'models_json' && entry !== undefined && !isReadOnlyProvider(entry),
        ...(mode && { customAuthMode: mode }),
        configError: provider ? null : configError,
      }
    })
    return { providers, modelsJsonError, checkedAt: new Date(now).toISOString(),
      agentDirHint: 'Pi Agent Home', sharedAuthFileLabel: '~/.pi/agent/auth.json' }
  }
  return {
    list,
    async provider(id: string, now: number) {
      const provider = (await list(now)).providers.find((provider) => provider.id === id)
      if (!provider) throw notFound()
      return provider
    },
    async models(id: string): Promise<ProviderModelsSnapshot> {
      const runtime = await models.getRuntime()
      if (!runtime.getProvider(id)) throw notFound()
      return { providerId: id, models: modelList(runtime, id) }
    },
  }
}
