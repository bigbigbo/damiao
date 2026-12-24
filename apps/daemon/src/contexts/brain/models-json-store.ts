import { isDeepStrictEqual } from 'node:util'
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import {
  ConflictError, CustomProviderApi, NotFoundError, ValidationError, type CreateIsolatedRelayProviderInput,
  type CustomProviderAuthMode, type UpsertCustomProviderInput,
} from '@damiao/contracts'
import { Context, Effect, Layer, Schema } from 'effect'
import { AgentHomeLock } from '../../platform/agent-home-lock.js'
import { makeModelsTransaction } from './models-json-transaction.js'
import {
  configConflict, configJson, parseAuth, parseModels, parseModelsForDisplay, readConfig, type AuthFile, type JsonObject,
} from './pi-config-files.js'
import { PiModelRuntime } from './pi-model-runtime.js'
import { validateAndEscapeLiteralSecret } from './secret-input-guard.js'

export const NO_AUTH_PLACEHOLDER = 'damiao-no-auth'
export const builtinProviderIds: ReadonlySet<string> = new Set(getBuiltinProviders())
const isCustomApi = Schema.is(CustomProviderApi)
const collision = () => new ConflictError({ message: '该 Provider ID 已被占用，请选择其他 ID。' })
const verificationFailed = () => new ConflictError({ message: '无法验证 Provider 的模型、认证来源或目标地址，未保存配置。' })

const isCommand = (value: unknown) => typeof value === 'string' && value.startsWith('!')
const hasCommandHeader = (headers: unknown) => headers != null && Object.values(headers).some(isCommand)
export function hasConfiguredCommand(provider: JsonObject): boolean {
  return isCommand(provider.apiKey) || hasCommandHeader(provider.headers)
    || (provider.models as JsonObject[] | undefined)?.some((model) => hasCommandHeader(model.headers)) === true
    || Object.values((provider.modelOverrides as Record<string, JsonObject> | undefined) ?? {})
      .some((model) => hasCommandHeader(model.headers))
}

export const isReadOnlyProvider = (provider: JsonObject) => Boolean(provider.oauth) || hasConfiguredCommand(provider)
function assertEditableProvider(provider: JsonObject) {
  if (isReadOnlyProvider(provider)) throw new ConflictError({ message: '该 Provider 包含仅可在 Pi 中编辑的配置。' })
}

export function customAuthMode(provider: JsonObject, hasStored: boolean): CustomProviderAuthMode | undefined {
  if (hasStored) return 'stored_key'
  if (provider.apiKey === NO_AUTH_PLACEHOLDER && provider.authHeader === false) return 'none'
  if (typeof provider.apiKey === 'string' && /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(provider.apiKey)) {
    return 'env_var'
  }
}

function relayDefinition(runtime: ModelRuntime, input: CreateIsolatedRelayProviderInput) {
  const ref = input.baseModelRef
  const base = ref ? runtime.getPhysicalModel(ref.provider, ref.modelId) : undefined
  if (ref && !base) throw new ValidationError({ message: '未找到物理基准模型。' })
  const api = input.explicitApi ?? base?.api
  if (!isCustomApi(api)) throw new ValidationError({ message: '请为该中转显式指定受支持的 API 协议。' })
  // Never clone a model's URL, headers, provider compatibility or request body configuration.
  const model = {
    id: input.modelId, name: input.modelName ?? input.modelId,
    ...(base && {
      reasoning: base.reasoning, input: base.input, contextWindow: base.contextWindow, maxTokens: base.maxTokens,
    }),
  }
  return { name: input.name ?? input.modelId.slice(0, 80), baseUrl: input.baseUrl, api, models: [model] }
}

export function makeModelsJsonStore(
  models: Pick<PiModelRuntime['Service'], 'agentDir' | 'getRuntime' | 'refreshRuntime' | 'signal'>,
  fence: AgentHomeLock['Service'],
) {
  const tx = makeModelsTransaction(models.agentDir, fence)
  const readModels = () => readConfig(tx.modelsPath, 'models.json', parseModels)
  const readAuth = () => readConfig(tx.authPath, 'auth.json', parseAuth)

  const edit = <A>(authLock: boolean, update: (state: {
    runtime: ModelRuntime
    providers: Record<string, JsonObject>
    auth: AuthFile
    occupied: Set<string>
    protectedIds: Set<string>
  }) => { value: A; authChanged: boolean; verify: (runtime: ModelRuntime) => Promise<void> }) =>
    tx.withLockedFiles(async ({ holdAuth, publish }) => {
      if (authLock) holdAuth()
      const currentModels = readModels()
      const currentAuth = readAuth()
      const runtime = await models.getRuntime()
      if (runtime.getError()) throw configConflict('models.json')
      const providers = currentModels.data.providers
      const auth = currentAuth.data
      const registered = runtime.getRegisteredProviderIds()
      const occupied = new Set([
        ...Object.keys(providers), ...Object.keys(auth), ...runtime.getProviders().map(({ id }) => id), ...registered,
      ])
      const protectedIds = new Set([...builtinProviderIds, ...registered])
      const { value, authChanged, verify } = update({ runtime, providers, auth, occupied, protectedIds })
      if (!authChanged && readAuth().raw !== currentAuth.raw) throw configConflict('auth.json')
      return publish({
        models: { before: currentModels.raw, after: configJson(currentModels.data) },
        ...(authChanged && { auth: { before: currentAuth.raw, after: configJson(auth) } }),
      }, async () => {
        try {
          const updated = await models.getRuntime()
          if (updated.getError()) throw verificationFailed()
          await verify(updated)
          if (!authChanged && readAuth().raw !== currentAuth.raw) throw configConflict('auth.json')
          return value
        } catch (error) {
          if (fence.signal.aborted) throw fence.signal.reason
          if (error instanceof ConflictError) throw error
          throw verificationFailed()
        }
      }, models.getRuntime)
    })

  const checkModels = (id: string, ids: readonly string[], target: string, mode: CustomProviderAuthMode) =>
    async (runtime: ModelRuntime) => {
      const expected = { stored_key: 'stored', env_var: 'environment', none: 'models_json_key' }[mode]
      if (runtime.getProviderAuthStatus(id).source !== expected || !runtime.hasConfiguredAuth(id)) throw verificationFailed()
      for (const modelId of ids) {
        const model = runtime.getPhysicalModel(id, modelId)
        if (!model || model.baseUrl !== target) throw verificationFailed()
        const auth = await runtime.getAuth(model, { signal: models.signal })
        if (!auth || (auth.auth.baseUrl !== undefined && auth.auth.baseUrl !== model.baseUrl)) throw verificationFailed()
      }
    }

  const configureAuth = (
    provider: JsonObject, auth: AuthFile, id: string, mode: CustomProviderAuthMode, value?: string,
  ) => {
    if (mode === 'stored_key') {
      delete provider.apiKey
      auth[id] = { type: 'api_key', key: value! }
      return true
    }
    if (mode === 'env_var') {
      if (Object.hasOwn(auth, id)) throw new ConflictError({ message: '请先登出共享凭据，再切换为环境变量。' })
      provider.apiKey = `$${value}`
      return false
    }
    provider.apiKey = NO_AUTH_PLACEHOLDER
    provider.authHeader = false
    return deleteAuth(auth, id)
  }
  const deleteAuth = (auth: AuthFile, id: string) => Object.hasOwn(auth, id) && delete auth[id]
  const savedConfigMatcher = (id: string, provider: JsonObject, expectedAuth: AuthFile[string] | undefined, envName?: string) => {
    const expectedEnv = envName ? process.env[envName] : undefined
    return () => isDeepStrictEqual(readModels().data.providers[id], provider)
      && isDeepStrictEqual(readAuth().data[id], expectedAuth)
      && (!envName || process.env[envName] === expectedEnv)
  }
  return {
    readModels, readAuth, recover: tx.recover,
    readModelsForDisplay: () => readConfig(tx.modelsPath, 'models.json', parseModelsForDisplay).data,
    assertWritable() {
      fence.assertOwner()
      tx.assertNoPending()
      readModels()
      readAuth()
    },
    createRelay(input: CreateIsolatedRelayProviderInput, assertInactive: (id: string) => void) {
      const mode = input.credential.mode
      const value = input.credential.mode === 'stored_key'
        ? validateAndEscapeLiteralSecret(input.credential.apiKey) : input.credential.envVarName
      return edit(mode === 'stored_key', ({ runtime, providers, auth, occupied, protectedIds }) => {
        for (const id of protectedIds) occupied.add(id)
        let providerId = input.providerId
        if (providerId !== undefined && occupied.has(providerId)) throw collision()
        if (providerId === undefined) {
          const slug = input.modelId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 44)
          const prefix = slug ? `relay-${slug}` : 'relay'
          providerId = prefix
          for (let suffix = 2; occupied.has(providerId); suffix++) providerId = `${prefix}-${suffix}`
        }
        assertInactive(providerId)
        const provider: JsonObject = relayDefinition(runtime, input)
        Object.defineProperty(providers, providerId, { value: provider, enumerable: true, configurable: true, writable: true })
        const authChanged = configureAuth(provider, auth, providerId, mode, value)
        const id = providerId
        return {
          value: { provider: id, modelId: input.modelId,
            matchesSavedConfig: savedConfigMatcher(id, provider, auth[id], mode === 'env_var' ? value : undefined) }, authChanged,
          verify: checkModels(providerId, [input.modelId], input.baseUrl, mode),
        }
      })
    },
    upsert(id: string, input: UpsertCustomProviderInput) {
      if (input.providerId !== undefined && input.providerId !== id) {
        throw new ValidationError({ message: 'Provider ID 必须与请求路径一致。' })
      }
      const ids = input.models.map(({ id }) => id)
      if (new Set(ids).size !== ids.length) throw new ValidationError({ message: '模型 ID 不可重复。' })
      const mode = input.authMode
      const value = input.authMode === 'stored_key' ? validateAndEscapeLiteralSecret(input.apiKey)
        : input.authMode === 'env_var' ? input.envVarName : undefined
      return edit(mode !== 'env_var', ({ providers, auth, occupied, protectedIds }) => {
        if (protectedIds.has(id) || (occupied.has(id) && !Object.hasOwn(providers, id))) throw collision()
        const previous = Object.hasOwn(providers, id) ? providers[id]! : {}
        assertEditableProvider(previous)
        const oldModels = new Map((previous.models as JsonObject[] | undefined)?.map((model) => [model.id, model]))
        const provider: JsonObject = {
          ...previous, name: input.name, baseUrl: input.baseUrl, api: input.api, authHeader: input.authHeader ?? false,
          models: input.models.map((model) => ({ ...oldModels.get(model.id), ...model, baseUrl: input.baseUrl, api: input.api })),
        }
        Object.defineProperty(providers, id, { value: provider, enumerable: true, configurable: true, writable: true })
        const authChanged = configureAuth(provider, auth, id, mode, value)
        return { value: savedConfigMatcher(id, provider, auth[id], mode === 'env_var' ? value : undefined), authChanged,
          verify: checkModels(id, ids, input.baseUrl, mode) }
      })
    },
    remove(id: string) {
      return edit(true, ({ providers, auth, protectedIds }) => {
        if (protectedIds.has(id)) throw collision()
        if (!Object.hasOwn(providers, id)) throw new NotFoundError({ message: '未找到自定义 Provider。' })
        assertEditableProvider(providers[id]!)
        delete providers[id]
        return { value: id, authChanged: deleteAuth(auth, id), verify: async (runtime) => {
          if (runtime.getProvider(id)) throw verificationFailed()
        } }
      })
    },
  }
}

export class ModelsJsonStore extends Context.Service<ModelsJsonStore, ReturnType<typeof makeModelsJsonStore>>()(
  '@damiao/daemon/ModelsJsonStore',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const store = makeModelsJsonStore(yield* PiModelRuntime, yield* AgentHomeLock)
    // Keep an ambiguous journal intact. Its presence fences subsequent config mutations.
    yield* Effect.tryPromise({ try: store.recover, catch: () => configConflict('pending-relay-tx.json') }).pipe(
      Effect.catch(() => Effect.logWarning('Pi configuration recovery requires attention; shared settings are read-only.')),
    )
    return store
  }))
}
