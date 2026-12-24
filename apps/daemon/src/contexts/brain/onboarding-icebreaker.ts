import { createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ProviderBaseUrl, type AuthorizedIcebreakerTarget, type IcebreakerDisclosedPayload } from '@damiao/contracts'
import type { Api, Context, Model } from '@earendil-works/pi-ai'
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options'
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { onboardingIcebreakerSystemPrompt, onboardingIcebreakerUserPrompt } from '@damiao/prompts'
import { Schema } from 'effect'
import { hasConfiguredCommand } from './models-json-store.js'
import { parseAuth, parseModelsForDisplay, readConfig, readSecureText } from './pi-config-files.js'

export const FETCH_BINDABLE_APIS: ReadonlySet<string> = new Set([
  'anthropic-messages', 'openai-completions', 'openai-responses', 'openai-codex-responses',
  'azure-openai-responses', 'google-generative-ai', 'google-vertex', 'mistral-conversations', 'pi-messages',
])
const responsesApis = new Set(['openai-responses', 'openai-codex-responses', 'azure-openai-responses'])
const revisionKey = randomBytes(32)
const isProviderBaseUrl = Schema.is(ProviderBaseUrl)
const copilotOAuthOrigins = new Set([
  'https://api.githubcopilot.com', 'https://api.individual.githubcopilot.com',
  'https://api.business.githubcopilot.com', 'https://api.enterprise.githubcopilot.com',
])

export class IcebreakerTargetChanged extends Schema.TaggedError<IcebreakerTargetChanged>()('IcebreakerTargetChanged', {}) {}

export function icebreakerSelectionRevision(agentDir: string, directory: string) {
  const readSelection = (path: string) => {
    const raw = readSecureText(path)
    if (raw === null) return null
    try {
      const value = JSON.parse(raw)
      return [value?.provider ?? value?.defaultProvider, value?.modelId ?? value?.defaultModel]
    } catch { return raw }
  }
  return createHmac('sha256', revisionKey).update(JSON.stringify([
    readSelection(join(directory, 'brain-config.json')), readSelection(join(agentDir, 'settings.json')),
  ])).digest('hex')
}

export function buildDisclosedIcebreakerPayload(input: {
  now: number
  assistantName: string
  model?: Model<Api>
  overridden: boolean
  installedClis: IcebreakerDisclosedPayload['installedClis']
  enabledSkillsCount: number
}): IcebreakerDisclosedPayload {
  const hour = new Date(input.now).getHours()
  const provider = input.model && !input.overridden && getBuiltinProviders().find((id) => id === input.model?.provider)
  const builtin = provider ? getBuiltinModels(provider).find(({ id }) => id === input.model?.id) : undefined
  const modelLabel = builtin && builtin.name === input.model?.name && builtin.name.length <= 80 ? builtin.name : '当前已连接模型'
  return {
    timeBucket: hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 18 ? 'afternoon'
      : hour >= 18 && hour < 23 ? 'evening' : 'late_night',
    assistantName: input.assistantName, modelLabel, installedClis: input.installedClis,
    enabledSkillsCount: Math.min(10_000, input.enabledSkillsCount),
  }
}

export function normalizedIcebreakerTarget(raw: string) {
  if (!isProviderBaseUrl(raw)) return null
  const url = new URL(raw)
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

function envReferences(value: unknown): string[] {
  if (typeof value === 'string') {
    const match = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(value)
    return match ? [match[1] ?? match[2]!] : []
  }
  return value && typeof value === 'object' ? Object.values(value).flatMap(envReferences) : []
}

export function readIcebreakerAuth(agentDir: string, provider: string) {
  const { data, revision } = readConfig(join(agentDir, 'auth.json'), 'auth.json', parseAuth)
  return { revision, entry: Object.hasOwn(data, provider) ? data[provider] : undefined }
}

export async function previewIcebreakerTarget(
  runtime: ModelRuntime, model: Model<Api>, auth: ReturnType<typeof readIcebreakerAuth>,
) {
  if (auth.entry?.type !== 'oauth' || runtime.getProviderAuthStatus(model.provider).source !== 'stored') {
    return normalizedIcebreakerTarget(model.baseUrl)
  }
  if (runtime.getRegisteredProviderIds().includes(model.provider)) return null
  // Unlike getAuth, the built-in OAuth projection does not refresh or write a credential.
  const oauth = runtime.getProvider(model.provider)?.auth.oauth
  if (!oauth) return null
  const { baseUrl } = await oauth.toAuth(auth.entry)
  const target = normalizedIcebreakerTarget(baseUrl ?? model.baseUrl)
  return baseUrl && (model.provider !== 'github-copilot' || !target || !copilotOAuthOrigins.has(target))
    ? null : target
}

export function icebreakerConfig(
  runtime: ModelRuntime, model: Model<Api>, agentDir: string, previewBaseUrl: string,
  auth: ReturnType<typeof readIcebreakerAuth>, authorizedAuth = auth,
) {
  const { provider, id: modelId, api } = model
  const models = parseModelsForDisplay(readSecureText(join(agentDir, 'models.json'))).models.providers
  const rawModelsJsonProviderEntry = Object.hasOwn(models, provider) ? models[provider] : undefined
  const authStatus = runtime.getProviderAuthStatus(provider)
  const registered = runtime.getRegisteredProviderIds().includes(provider)
  const namedEnv = [authStatus.label ?? '', ...envReferences(rawModelsJsonProviderEntry), ...envReferences(auth.entry)]
  // Some built-in auth labels describe a credential type rather than naming the env var.
  const ambientAuth = Object.keys(process.env).filter((key) =>
    /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|GITHUB_TOKEN|BASE_URL|CLOUD_LOCATION|CLOUD_PROJECT|APPLICATION_CREDENTIALS)/.test(key))
  const env = Object.fromEntries([...new Set([...namedEnv, ...ambientAuth])].filter(Boolean).sort()
    .map((key) => [key, process.env[key] ?? null]))
  const modelConfigRevision = createHmac('sha256', revisionKey).update(JSON.stringify({
    provider, modelId, api, previewBaseUrl, rawModelsJsonProviderEntry,
    rawAuthJsonEntryOrResolvedEnvValue: { entry: authorizedAuth.entry, env, source: authStatus.source },
  })).digest('hex')
  return {
    modelConfigRevision,
    overridden: rawModelsJsonProviderEntry !== undefined || registered,
    supportedAuth: !registered && authStatus.source !== 'runtime' && authStatus.source !== 'models_json_command'
      && (!rawModelsJsonProviderEntry || !hasConfiguredCommand(rawModelsJsonProviderEntry)),
  }
}

function greetingContext(payload: IcebreakerDisclosedPayload, now: number): Context {
  return {
    systemPrompt: onboardingIcebreakerSystemPrompt.render({}),
    messages: [{ role: 'user', content: onboardingIcebreakerUserPrompt.render(payload), timestamp: now }],
  }
}

export function icebreakerTokenLimits(model: Model<Api>, payload: IcebreakerDisclosedPayload, now: number) {
  const maxTokens = model.maxTokens > 0 ? Math.min(220, model.maxTokens) : 220
  const compat = model.compat as { supportsMaxOutputTokens?: boolean } | undefined
  // The OpenAI driver can omit the field for ChatGPT sign-in; its late auth resolution
  // is deliberately not performed by the read-only preview.
  const capped = !(model.api === 'openai-responses' && model.provider === 'openai' && model.baseUrl === 'https://api.openai.com/v1')
    && (!responsesApis.has(model.api) || compat?.supportsMaxOutputTokens !== false)
  const clamped = clampMaxTokensToContext(model, normalizeContext(greetingContext(payload, now)), maxTokens)
  return { maxTokens, effectiveMaxTokens: !capped ? null : responsesApis.has(model.api) ? Math.max(16, clamped) : clamped }
}

export function openBoundIcebreakerStream({
  runtime, model, target, liveRevision, dispatch, fetch, now, signal, onFailure,
}: {
  runtime: Pick<ModelRuntime, 'streamSimple'>
  model: Model<Api>
  target: AuthorizedIcebreakerTarget
  liveRevision: () => string
  dispatch: () => boolean
  fetch: typeof globalThis.fetch
  now: number
  signal: AbortSignal
  onFailure: (code: 'target_changed' | 'auth_invalid' | 'rate_limited' | 'network') => void
}) {
  const expected = new URL(target.targetOriginAndPath)
  const basePath = expected.pathname.replace(/\/+$/, '')
  const rejectTarget = (): never => {
    onFailure('target_changed')
    throw new IcebreakerTargetChanged()
  }
  if (!FETCH_BINDABLE_APIS.has(model.api) || model.provider !== target.provider || model.id !== target.modelId
    || !normalizedIcebreakerTarget(target.targetOriginAndPath)) rejectTarget()
  const boundFetch: typeof globalThis.fetch = async (input, init) => {
    signal.throwIfAborted()
    let current: string
    try { current = liveRevision() }
    catch { rejectTarget() }
    if (current! !== target.modelConfigRevision) rejectTarget()
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.origin !== expected.origin || url.username || url.password
      || /%(?:2[fFeE]|5[cC]|25)/.test(url.pathname)
      || (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))) rejectTarget()
    // The following synchronous CAS and transport invocation have no event-loop gap.
    if (!dispatch()) rejectTarget()
    try {
      const response = await fetch(input, { ...init, signal, redirect: 'error' })
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {})
        return rejectTarget()
      }
      if (response.status === 401 || response.status === 403) onFailure('auth_invalid')
      if (response.status === 429) onFailure('rate_limited')
      return response
    } catch (error) {
      if (!(error instanceof IcebreakerTargetChanged) && !signal.aborted) onFailure('network')
      throw error
    }
  }
  return runtime.streamSimple(model, greetingContext(target.disclosedPayload, now), {
    signal, fetch: boundFetch, transport: 'sse', maxRetries: 0, disableContinuation: true,
    maxTokens: icebreakerTokenLimits(model, target.disclosedPayload, now).maxTokens,
  })
}
