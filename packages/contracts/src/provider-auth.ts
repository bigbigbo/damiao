import { Schema, SchemaGetter } from 'effect'
import { HttpUrl, NonBlank, ProviderId, Timestamp } from './ids.js'
import { BrainModelConfig, EffectiveBrainModel } from './protocol.js'
import { IcebreakerPreview, ProviderBaseUrl } from './onboarding.js'
import { isLoopbackHostname } from './local-pairing.js'

export { ProviderId } from './ids.js'
export const AuthMethod = Schema.Literals(['oauth', 'api_key'])
export type AuthMethod = typeof AuthMethod.Type
export const ProviderAuthSource = Schema.Literals([
  'stored', 'runtime', 'environment', 'fallback', 'models_json_key', 'models_json_command',
])
export const CustomProviderAuthMode = Schema.Literals(['env_var', 'stored_key', 'none'])
export type CustomProviderAuthMode = typeof CustomProviderAuthMode.Type
export const CustomProviderApi = Schema.Literals([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
])
export type CustomProviderApi = typeof CustomProviderApi.Type

const withoutControlCharacters = Schema.makeFilter((value: string) =>
  !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) || 'Provider and model labels cannot contain control characters')
const modelId = NonBlank.check(Schema.isMaxLength(200), withoutControlCharacters)
const modelName = NonBlank.check(Schema.isMaxLength(200), withoutControlCharacters)
const providerName = NonBlank.check(Schema.isMaxLength(80), withoutControlCharacters)
const intBetween = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
const contextWindow = intBetween(1, 100_000_000)
const maxTokens = intBetween(1, 10_000_000)
const envVarName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/))
const apiKey = NonBlank.check(Schema.isMaxLength(4096))
const timestamp = Schema.declare(Schema.is(Timestamp), {
  expected: 'a timestamp',
  toCodecArbitrary: () => Schema.link<string>()(intBetween(0, 4_102_444_800_000), {
    decode: SchemaGetter.transform((ms) => new Date(ms).toISOString()), encode: SchemaGetter.forbiddenEncoding,
  }),
  toCodecJson: () => Schema.link<string>()(Schema.String, {
    decode: SchemaGetter.passthrough(), encode: SchemaGetter.passthrough(),
  }),
})

export const ProviderAuthStatusView = Schema.Struct({
  configured: Schema.Boolean,
  credentialType: Schema.NullOr(AuthMethod),
  source: Schema.NullOr(ProviderAuthSource),
  label: Schema.NullOr(Schema.String),
  isUsingOAuth: Schema.Boolean,
  isUsingSubscription: Schema.Boolean,
  sharedWithPiCli: Schema.Boolean,
})
export const ProviderModelSummary = Schema.Struct({
  id: modelId, name: modelName, reasoning: Schema.Boolean,
  contextWindow: Schema.NullOr(contextWindow),
  maxTokens: Schema.NullOr(maxTokens),
  api: Schema.optionalKey(NonBlank),
})
export const ProviderModelsSnapshot = Schema.Struct({
  providerId: ProviderId,
  models: Schema.Array(ProviderModelSummary),
})
export type ProviderModelsSnapshot = typeof ProviderModelsSnapshot.Type

export const ProviderCatalogItem = Schema.Struct({
  id: ProviderId,
  name: NonBlank,
  origin: Schema.Literals(['builtin', 'models_json', 'extension']),
  supportsOAuth: Schema.Boolean,
  oauthName: Schema.NullOr(Schema.String),
  oauthLoginLabel: Schema.NullOr(Schema.String),
  oauthIsSubscription: Schema.Boolean,
  supportsApiKeyLogin: Schema.Boolean,
  apiKeyName: Schema.NullOr(Schema.String),
  modelCount: intBetween(0, Number.MAX_SAFE_INTEGER),
  authStatus: ProviderAuthStatusView,
  editableCustom: Schema.Boolean,
  customAuthMode: Schema.optionalKey(CustomProviderAuthMode),
  configError: Schema.NullOr(Schema.String),
})
export type ProviderCatalogItem = typeof ProviderCatalogItem.Type
export const ProviderCatalogSnapshot = Schema.Struct({
  providers: Schema.Array(ProviderCatalogItem),
  agentDirHint: NonBlank,
  sharedAuthFileLabel: NonBlank,
  modelsJsonError: Schema.NullOr(Schema.String),
  checkedAt: timestamp,
})
export type ProviderCatalogSnapshot = typeof ProviderCatalogSnapshot.Type

const promptId = NonBlank.check(Schema.isMaxLength(128))
const prompt = { promptId, message: Schema.String }
const placeholder = Schema.optionalKey(Schema.String)
export const ProviderAuthPrompt = Schema.Union([
  Schema.Struct({ ...prompt, type: Schema.Literal('secret'), placeholder }),
  Schema.Struct({ ...prompt, type: Schema.Literal('text'), placeholder, allowEmpty: Schema.Boolean }),
  Schema.Struct({ ...prompt, type: Schema.Literal('manual_code'), placeholder }),
  Schema.Struct({
    ...prompt, type: Schema.Literal('select'),
    options: Schema.Array(Schema.Struct({ id: NonBlank, label: NonBlank, description: Schema.optionalKey(Schema.String) })),
  }),
])
export type ProviderAuthPrompt = typeof ProviderAuthPrompt.Type
export const ProviderAuthNotice = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('device_code'), userCode: NonBlank, verificationUri: HttpUrl,
    intervalSeconds: Schema.NullOr(intBetween(1, 300)), expiresInSeconds: Schema.NullOr(intBetween(1, 7200)),
    openBrowserOnConfirm: Schema.Boolean, copyCodeOnConfirm: Schema.Boolean, at: timestamp,
  }),
  Schema.Struct({ type: Schema.Literal('auth_url'), url: HttpUrl, instructions: Schema.NullOr(Schema.String), at: timestamp }),
  Schema.Struct({ type: Schema.Literal('progress'), message: Schema.String, at: timestamp }),
  Schema.Struct({
    type: Schema.Literal('info'), message: Schema.String,
    links: Schema.Array(Schema.Struct({ url: HttpUrl, label: Schema.optionalKey(Schema.String) })),
    at: timestamp,
  }),
])
export type ProviderAuthNotice = typeof ProviderAuthNotice.Type
export const ProviderAuthSessionId = Schema.String.check(
  Schema.isPattern(/^pauth_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
)
export const ProviderAuthSessionStatus = Schema.Literals([
  'starting', 'awaiting_input', 'awaiting_external', 'verifying',
  'succeeded', 'synced_with_warning', 'failed', 'cancelled', 'expired',
])
export type ProviderAuthSessionStatus = typeof ProviderAuthSessionStatus.Type
export const ProviderModelRef = Schema.Struct({ provider: ProviderId, modelId })
export type ProviderModelRef = typeof ProviderModelRef.Type
export const ProviderAuthSessionSnapshot = Schema.Struct({
  sessionId: ProviderAuthSessionId, providerId: ProviderId, method: AuthMethod,
  status: ProviderAuthSessionStatus,
  revision: intBetween(1, Number.MAX_SAFE_INTEGER),
  activePrompt: Schema.NullOr(ProviderAuthPrompt),
  notices: Schema.Array(ProviderAuthNotice),
  error: Schema.NullOr(Schema.String),
  warning: Schema.NullOr(Schema.String),
  autoSelectedModel: Schema.NullOr(ProviderModelRef),
  createdAt: timestamp, expiresAt: timestamp, finishedAt: Schema.NullOr(timestamp),
})
export type ProviderAuthSessionSnapshot = typeof ProviderAuthSessionSnapshot.Type
export const ProviderAuthSessionList = Schema.Array(ProviderAuthSessionSnapshot)
export const StartProviderAuthInput = Schema.Struct({
  providerId: ProviderId, method: AuthMethod, confirmOverwrite: Schema.optionalKey(Schema.Boolean),
})
export type StartProviderAuthInput = typeof StartProviderAuthInput.Type
export const RespondProviderAuthInput = Schema.Struct({
  promptId, value: Schema.String.check(Schema.isMaxLength(4096)),
})
export type RespondProviderAuthInput = typeof RespondProviderAuthInput.Type

// Check the authority as typed, not just the WHATWG-normalized hostname (e.g. 127.1).
export function isLocalProviderUrl(raw: string): boolean {
  const authority = /^https?:\/\/(\[::1\]|[^/:]+)(?::\d+)?(?:\/|$)/i.exec(raw)?.[1]?.toLowerCase()
  return authority !== undefined && isLoopbackHostname(authority)
}

export const RelayCredentialInput = Schema.Union([
  Schema.Struct({ mode: Schema.Literal('stored_key'), apiKey }),
  Schema.Struct({ mode: Schema.Literal('env_var'), envVarName }),
])
export type RelayCredentialInput = typeof RelayCredentialInput.Type
export const CreateIsolatedRelayProviderInput = Schema.Struct({
  providerId: Schema.optionalKey(ProviderId), name: Schema.optionalKey(providerName),
  baseUrl: ProviderBaseUrl, credential: RelayCredentialInput,
  modelId, modelName: Schema.optionalKey(modelName), baseModelRef: Schema.NullOr(ProviderModelRef),
  explicitApi: Schema.optionalKey(CustomProviderApi), selectAsActiveBrain: Schema.Boolean,
}).check(Schema.makeFilter((value) => {
  if (!isLocalProviderUrl(value.baseUrl) && new URL(value.baseUrl).protocol !== 'https:') {
    return '携带凭据的非本机中转地址必须使用 https://。'
  }
  if (value.baseModelRef === null && value.explicitApi === undefined) return '未指定基准模型时必须指定 API 协议。'
}))
export type CreateIsolatedRelayProviderInput = typeof CreateIsolatedRelayProviderInput.Type
export const BrainModelUpdateResult = Schema.Struct({
  brainConfig: BrainModelConfig,
  effectiveBrainModel: EffectiveBrainModel,
})
export const CreateIsolatedRelayProviderResult = BrainModelUpdateResult.mapFields((fields) => ({
  ...fields, providerId: ProviderId, modelId, provider: ProviderCatalogItem,
  icebreakerPreview: Schema.optionalKey(IcebreakerPreview),
}))
export const UpsertCustomProviderResult = ProviderCatalogItem.mapFields((fields) => ({
  ...fields, icebreakerPreview: Schema.optionalKey(IcebreakerPreview),
}))

const customProvider = {
  providerId: Schema.optionalKey(ProviderId),
  name: providerName, baseUrl: ProviderBaseUrl, api: CustomProviderApi,
  models: Schema.Array(Schema.Struct({
    id: modelId, name: Schema.optionalKey(modelName), reasoning: Schema.optionalKey(Schema.Boolean),
    contextWindow: Schema.optionalKey(contextWindow), maxTokens: Schema.optionalKey(maxTokens),
  })).check(Schema.isBetweenLength(1, 100)),
}
const authenticatedUrl = (value: { readonly baseUrl: string }) =>
  isLocalProviderUrl(value.baseUrl) || new URL(value.baseUrl).protocol === 'https:'
    ? undefined : '携带凭据的非本机地址必须使用 https://。'
export const UpsertCustomProviderInput = Schema.Union([
  Schema.Struct({
    ...customProvider, authMode: Schema.Literal('stored_key'), apiKey, authHeader: Schema.optionalKey(Schema.Boolean),
  }).check(Schema.makeFilter(authenticatedUrl)),
  Schema.Struct({
    ...customProvider, authMode: Schema.Literal('env_var'), envVarName, authHeader: Schema.optionalKey(Schema.Boolean),
  }).check(Schema.makeFilter(authenticatedUrl)),
  Schema.Struct({
    ...customProvider, authMode: Schema.Literal('none'), authHeader: Schema.optionalKey(Schema.Literal(false)),
  }).check(Schema.makeFilter((value) => isLocalProviderUrl(value.baseUrl) ? undefined : '仅本机地址支持无鉴权。')),
])
export type UpsertCustomProviderInput = typeof UpsertCustomProviderInput.Type

export const LocalRuntimesProbeSnapshot = Schema.Struct({
  checkedAt: timestamp,
  candidates: Schema.Array(Schema.Struct({
    runtime: Schema.Literals(['ollama', 'vllm']),
    baseUrl: ProviderBaseUrl,
    api: Schema.Literal('openai-completions'),
    authMode: Schema.Literal('none'),
    models: Schema.Array(Schema.Struct({ id: modelId })).check(Schema.isMaxLength(100)),
  })).check(Schema.isMaxLength(4)),
})
export type LocalRuntimesProbeSnapshot = typeof LocalRuntimesProbeSnapshot.Type
