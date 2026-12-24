import type { EffectiveBrainModel, ProviderAuthSessionSnapshot, ProviderCatalogItem, ProviderCatalogSnapshot } from '@damiao/contracts'

export const fixtureTime = '2026-01-01T00:00:00.000Z'
export const sessionId = 'pauth_12345678-1234-1234-1234-123456789abc'
export function authSnapshot(fields: Partial<ProviderAuthSessionSnapshot> = {}): ProviderAuthSessionSnapshot {
  return {
    sessionId, providerId: 'github-copilot', method: 'oauth', status: 'awaiting_input', revision: 1,
    activePrompt: { type: 'text', promptId: 'fixture-text', message: '可留空的 OAuth 输入', allowEmpty: true },
    notices: [], error: null, warning: null, autoSelectedModel: null, createdAt: fixtureTime,
    expiresAt: '2026-01-01T00:15:00.000Z', finishedAt: null, ...fields,
  }
}

export const unconfigured: EffectiveBrainModel = {
  provider: null, modelId: null, source: 'none', thinkingLevel: null,
  modelReady: false, authStatus: 'unconfigured', hasAnyConfiguredProvider: false,
}
export const config = { provider: null, modelId: null, thinkingLevel: null, updatedAt: null }
export const brain = { brainConfig: config, effectiveBrainModel: unconfigured }
export const models = ['fixture-one', 'fixture-two'].map((id) => ({ id, name: id, reasoning: false, contextWindow: null, maxTokens: null }))

export function provider(id: string, fields: Partial<ProviderCatalogItem> = {}): ProviderCatalogItem {
  return {
    id, name: id, origin: 'builtin', supportsOAuth: false, oauthName: null, oauthLoginLabel: null, oauthIsSubscription: false,
    supportsApiKeyLogin: true, apiKeyName: null, modelCount: 2, editableCustom: false, configError: null,
    authStatus: {
      configured: false, source: null, label: null, credentialType: null, sharedWithPiCli: false,
      isUsingOAuth: false, isUsingSubscription: false,
    },
    ...fields,
  }
}

export const credential = (source: ProviderCatalogItem['authStatus']['source'], sharedWithPiCli = false) => ({
  ...provider('fixture').authStatus, configured: true, credentialType: 'api_key' as const, source, sharedWithPiCli,
})
export const catalog = (providers: readonly ProviderCatalogItem[]): ProviderCatalogSnapshot => ({
  providers, agentDirHint: 'Pi Agent Home', sharedAuthFileLabel: '~/.pi/agent/auth.json', modelsJsonError: null, checkedAt: fixtureTime,
})
