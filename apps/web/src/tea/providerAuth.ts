import {
  CreateIsolatedRelayProviderInput, ProviderId, UpsertCustomProviderInput,
  type AuthMethod, type CustomProviderApi, type CustomProviderAuthMode, type EffectiveBrainModel,
  type ProviderAuthNotice, type ProviderAuthPrompt, type ProviderAuthSessionSnapshot, type ProviderCatalogItem,
  type ProviderModelRef,
} from '@damiao/contracts'
import { Option, Schema } from 'effect'
import { DecodeError, formatApiError, HttpError, NetworkError, UnauthorizedError, VersionConflictError } from '../services/errors.js'

export const authPollMs = 2_000
export const probeCost = '将发送极简测试请求，可能产生微量模型计费。'
export const sharedCredentialFile = '~/.pi/agent/auth.json'

export function isActiveSession(session: ProviderAuthSessionSnapshot): boolean {
  return session.finishedAt === null && (
    session.status === 'starting' || session.status === 'awaiting_input'
    || session.status === 'awaiting_external' || session.status === 'verifying'
  )
}

export function acceptSession(previous: ProviderAuthSessionSnapshot | undefined, next: ProviderAuthSessionSnapshot) {
  return !previous || (previous.sessionId === next.sessionId && isActiveSession(previous) && next.revision > previous.revision)
    ? next : previous
}

export interface AuthSessionRegistry {
  readonly snapshots: readonly ProviderAuthSessionSnapshot[]
  readonly unavailable: readonly string[]
}

export const emptyAuthRegistry: AuthSessionRegistry = { snapshots: [], unavailable: [] }

export function applyAuthSnapshot(registry: AuthSessionRegistry, incoming: ProviderAuthSessionSnapshot): AuthSessionRegistry {
  if (registry.unavailable.includes(incoming.sessionId)) return registry
  const previous = registry.snapshots.find((item) => item.sessionId === incoming.sessionId)
  if (acceptSession(previous, incoming) !== incoming || previous === incoming) return registry
  // Keep terminal revisions as fences without keeping device codes or prompts.
  const next = isActiveSession(incoming) ? incoming : { ...incoming, activePrompt: null, notices: [] }
  return { ...registry, snapshots: [...registry.snapshots.filter((item) => item.sessionId !== incoming.sessionId), next] }
}

export function markAuthSessionUnavailable(registry: AuthSessionRegistry, sessionId: string): AuthSessionRegistry {
  if (!registry.snapshots.some((item) => item.sessionId === sessionId && isActiveSession(item))) return registry
  return { unavailable: [...registry.unavailable, sessionId], snapshots: registry.snapshots.filter((item) => item.sessionId !== sessionId) }
}

export type ProviderView =
  | { readonly type: 'home' }
  | { readonly type: 'session'; readonly id: string }
  | { readonly type: 'relay' }
  | { readonly type: 'custom'; readonly provider?: ProviderCatalogItem }
  | { readonly type: 'models'; readonly providerId: string }

type Confirmation =
  | { readonly type: 'overwrite'; readonly provider: ProviderCatalogItem; readonly method: AuthMethod }
  | { readonly type: 'logout' | 'delete'; readonly provider: ProviderCatalogItem }

type Filter = 'all' | 'configured' | 'oauth' | 'api_key' | 'custom'
export type Feedback = { readonly kind: 'conflict' | 'auth' | 'network' | 'invalid' | 'missing' | 'server'; readonly text: string }
export interface ProviderAuthState {
  readonly view: ProviderView | null
  readonly search: string
  readonly filter: Filter
  readonly confirmation: Confirmation | null
  readonly busy: boolean
  readonly feedback: Feedback | null
}

export const initialProviderAuth: ProviderAuthState = {
  view: null, search: '', filter: 'all', confirmation: null, busy: false, feedback: null,
}

export type ProviderAuthMsg =
  | { readonly type: 'search'; readonly value: string }
  | { readonly type: 'filter'; readonly value: Filter }
  | { readonly type: 'view'; readonly view: ProviderView }
  | { readonly type: 'confirm'; readonly confirmation: Confirmation | null }
  | { readonly type: 'pending' }
  | { readonly type: 'settled'; readonly feedback?: Feedback; readonly view?: ProviderView; readonly confirmation?: Confirmation }

export function updateProviderAuth(state: ProviderAuthState, msg: ProviderAuthMsg): ProviderAuthState {
  switch (msg.type) {
    case 'search': return { ...state, search: msg.value }
    case 'filter': return { ...state, filter: msg.value }
    case 'view': return { ...state, view: msg.view, confirmation: null, feedback: null }
    case 'confirm': return { ...state, confirmation: msg.confirmation, feedback: null }
    case 'pending': return { ...state, busy: true, feedback: null }
    case 'settled': return {
      ...state, busy: false, feedback: msg.feedback ?? null,
      view: msg.view ?? state.view, confirmation: msg.confirmation ?? (msg.feedback ? state.confirmation : null),
    }
  }
}

export function providerError(error: unknown): Feedback {
  if (error instanceof VersionConflictError) return { kind: 'conflict', text: error.message }
  const kind = error instanceof NetworkError ? 'network'
    : error instanceof UnauthorizedError ? 'auth'
    : error instanceof DecodeError ? 'invalid'
    : error instanceof HttpError && error.status === 404 ? 'missing'
    : error instanceof HttpError && (error.status === 400 || error.status === 422) ? 'invalid' : 'server'
  return { kind, text: formatApiError(error) }
}

export const providerHasCredential = (provider: ProviderCatalogItem) =>
  provider.authStatus.configured || (provider.customAuthMode === 'none' && !provider.configError)

export const providerCanSelect = (provider: ProviderCatalogItem) =>
  providerHasCredential(provider) && !provider.configError && provider.modelCount > 0

export function credentialLabels(provider: ProviderCatalogItem): readonly string[] {
  const { source, isUsingOAuth, credentialType } = provider.authStatus
  const label = provider.customAuthMode === 'none' ? '本地无鉴权' : source ? {
    environment: '环境变量', stored: '本地存储', models_json_key: 'models.json Key',
    models_json_command: 'models.json 命令', runtime: '运行时注入', fallback: '提供方默认凭据',
  }[source] : null
  return [...(isUsingOAuth || credentialType === 'oauth' ? ['OAuth'] : []), ...(label ? [label] : [])]
}

export function filterProviders(providers: readonly ProviderCatalogItem[], { search, filter }: ProviderAuthState) {
  const tokens = search.toLowerCase().trim().split(/\s+/).filter(Boolean)
  return providers.filter((provider) => {
    const text = [provider.id, provider.name, provider.oauthName, provider.apiKeyName,
      provider.id === 'anthropic' ? 'Claude' : null].join(' ').toLowerCase()
    return tokens.every((token) => text.includes(token)) && (
      filter === 'all' || (filter === 'configured' && providerHasCredential(provider))
      || (filter === 'oauth' && provider.supportsOAuth) || (filter === 'api_key' && provider.supportsApiKeyLogin)
      || (filter === 'custom' && provider.origin === 'models_json')
    )
  })
}

export function selectProviderView(state: ProviderAuthState, sessions: readonly ProviderAuthSessionSnapshot[]): ProviderView {
  if (state.view) return state.view
  const active = sessions.filter(isActiveSession).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]
  return active ? { type: 'session', id: active.sessionId } : { type: 'home' }
}

export function wakeupMode(model: EffectiveBrainModel | null, providers: readonly ProviderCatalogItem[]) {
  return model?.hasAnyConfiguredProvider || providers.some(providerHasCredential) ? 'choose_model' : 'connect'
}

export function hasProtectedComposerInput(input: {
  readonly draft: string
  readonly attachments: ReadonlyArray<unknown>
  readonly uploading: number
  readonly quote: unknown
}): boolean {
  return Boolean(input.draft.length || input.attachments.length || input.uploading > 0 || input.quote)
}

const control = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const safe = (value: string) => !control.test(value) && !value.trimStart().startsWith('!')
export function promptValueError(prompt: ProviderAuthPrompt, value: string): string | null {
  if (prompt.type === 'select') return null
  if (control.test(value)) return '输入不能包含控制字符。'
  if (value.trimStart().startsWith('!')) return '输入不能以 ! 开头，也不支持命令。'
  return null
}

export function validPromptValue(prompt: ProviderAuthPrompt, value: string): boolean {
  if (value.length > 4096) return false
  if (prompt.type === 'select') return prompt.options.some(({ id }) => id === value)
  return !promptValueError(prompt, value) && (Boolean(value.trim()) || (prompt.type === 'text' && prompt.allowEmpty))
}

export type BrowserFeedback = 'idle' | 'ok' | 'blocked'
export const initialDeviceFeedback = { copy: 'idle', open: 'idle' } as const satisfies Record<string, BrowserFeedback>
export function updateDeviceFeedback(state: Record<'copy' | 'open', BrowserFeedback>,
  event: { readonly type: 'copy' | 'open'; readonly result: BrowserFeedback }) {
  return { ...state, [event.type]: event.result }
}

export function deviceSecondsLeft(
  notice: Extract<ProviderAuthNotice, { type: 'device_code' }>, expiresAt: string, now: number,
) {
  const sessionDeadline = Date.parse(expiresAt)
  const providerDeadline = notice.expiresInSeconds === null ? Infinity : Date.parse(notice.at) + notice.expiresInSeconds * 1_000
  return Math.max(0, Math.ceil((Math.min(sessionDeadline, providerDeadline) - now) / 1_000))
}

export interface EndpointDraft {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly modelIds: string
  readonly mode: CustomProviderAuthMode
  readonly credential: string
  readonly api: CustomProviderApi
  readonly baseModelRef: ProviderModelRef | null
  readonly activate: boolean
}

export const endpointDefaults: EndpointDraft = {
  id: '', name: '', baseUrl: '', modelIds: '', mode: 'stored_key', credential: '',
  api: 'openai-completions', baseModelRef: null, activate: false,
}

export function updateEndpoint(state: EndpointDraft, change: Partial<EndpointDraft>): EndpointDraft {
  return { ...state, ...change,
    ...(change.mode && change.mode !== state.mode ? { credential: '' } : {}),
    ...(change.api ? { baseModelRef: null } : {}),
  }
}

// This is a preview only. The daemon allocates the collision-safe ID under its lock.
export function relayIdPreview(modelId: string) {
  const slug = modelId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 44)
  return slug ? `relay-${slug}` : 'relay'
}

function validateSharedFields(draft: EndpointDraft): string | null {
  if (![draft.baseUrl, draft.id, draft.name, draft.credential].every(safe)) return '不允许命令型输入或控制字符。'
  if (draft.mode === 'stored_key' && (!draft.credential.trim() || draft.credential.length > 4096)) return '请填写专用 API Key。'
  if (draft.mode === 'env_var' && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(draft.credential)) return '请填写有效的环境变量名。'
  return null
}

type Validation<A> = { readonly ok: true; readonly input: A } | { readonly ok: false; readonly error: string }

export function validateRelay(draft: EndpointDraft): Validation<CreateIsolatedRelayProviderInput> {
  const error = validateSharedFields(draft)
  if (error) return { ok: false, error }
  if (draft.mode === 'none' || !safe(draft.modelIds)) return { ok: false, error: '请填写一个模型 ID 和专用凭据。' }
  const input = Schema.decodeUnknownOption(CreateIsolatedRelayProviderInput)({
    ...(draft.id ? { providerId: draft.id } : {}), baseUrl: draft.baseUrl, modelId: draft.modelIds.trim(),
    credential: draft.mode === 'stored_key' ? { mode: draft.mode, apiKey: draft.credential.trim() }
      : { mode: draft.mode, envVarName: draft.credential },
    baseModelRef: draft.baseModelRef, ...(draft.baseModelRef ? {} : { explicitApi: draft.api }),
    selectAsActiveBrain: draft.activate,
  })
  return Option.isSome(input) ? { ok: true, input: input.value }
    : { ok: false, error: '请检查模型 ID、提供方标识和 Base URL。非本机地址须用 HTTPS，地址不能包含凭据、问号或片段。' }
}

export function validateCustom(draft: EndpointDraft): Validation<UpsertCustomProviderInput> {
  const error = validateSharedFields(draft)
  if (error) return { ok: false, error }
  const modelIds = draft.modelIds.split('\n').map((id) => id.trim()).filter(Boolean)
  if (!Schema.is(ProviderId)(draft.id) || !modelIds.length || new Set(modelIds).size !== modelIds.length
    || draft.modelIds.split('\n').some((id) => !safe(id))) {
    return { ok: false, error: '请填写有效的提供方标识和模型 ID；每行一个模型，不可重复。' }
  }
  const input = Schema.decodeUnknownOption(UpsertCustomProviderInput)({
    providerId: draft.id, name: draft.name.trim(), baseUrl: draft.baseUrl, api: draft.api,
    models: modelIds.map((id) => ({ id })), authMode: draft.mode,
    ...(draft.mode === 'stored_key' ? { apiKey: draft.credential.trim() }
      : draft.mode === 'env_var' ? { envVarName: draft.credential } : {}),
  })
  return Option.isSome(input) ? { ok: true, input: input.value }
    : { ok: false, error: '请检查名称和 Base URL：无鉴权仅支持本机；非本机须用 HTTPS，地址不能包含凭据、问号或片段。' }
}
