import type {
  BrainModelConnectivityInput, BrainModelConnectivityResult, BrainModelSettings, DiscoveredModel,
  EffectiveBrainModel, ThinkingLevel, UpdateBrainModelConfig,
} from '@damiao/contracts'

const EMPTY_MODELS: readonly DiscoveredModel[] = []

export function selectModelSettings(settings: BrainModelSettings | null, fallback: EffectiveBrainModel | null) {
  return {
    effectiveModel: settings?.effectiveBrainModel ?? fallback,
    brainConfig: settings?.brainConfig ?? null,
    models: settings?.models ?? EMPTY_MODELS,
  }
}

export function groupModelsByProvider(models: readonly DiscoveredModel[]) {
  const groups = new Map<string, DiscoveredModel[]>()
  for (const model of models) {
    const items = groups.get(model.provider)
    if (items) items.push(model)
    else groups.set(model.provider, [model])
  }
  return groups
}

type Groups = ReadonlyMap<string, readonly DiscoveredModel[]>
type Feedback = { readonly tone: 'ok' | 'error'; readonly text: string } | null

export interface ModelSelection {
  readonly selectedProvider: string
  readonly selectedModelId: string
  readonly selectedThinkingLevel: ThinkingLevel | null
}

export function selectModelDefaults(
  brainConfig: BrainModelSettings['brainConfig'] | null,
  effectiveModel: EffectiveBrainModel | null,
  groups: Groups,
): ModelSelection {
  const selectedProvider = brainConfig?.provider ?? effectiveModel?.provider ?? groups.keys().next().value ?? ''
  return {
    selectedProvider,
    selectedModelId: brainConfig?.modelId ?? effectiveModel?.modelId ?? groups.get(selectedProvider)?.[0]?.id ?? '',
    selectedThinkingLevel: brainConfig?.thinkingLevel ?? null,
  }
}

export interface ModelSettingsState extends ModelSelection {
  readonly baseline: ModelSelection
  readonly modelFeedback: Feedback
  readonly tokenInput: string
}

export type ModelSettingsMsg =
  | { readonly type: 'defaultsChanged'; readonly baseline: ModelSelection }
  | { readonly type: 'providerSelected'; readonly provider: string; readonly groups: Groups }
  | { readonly type: 'modelChanged'; readonly id: string; readonly selected?: boolean }
  | { readonly type: 'thinkingChanged'; readonly level: ThinkingLevel | null }
  | { readonly type: 'feedback'; readonly feedback: Feedback }
  | { readonly type: 'tokenChanged'; readonly value: string }

export function initModelSettings(baseline: ModelSelection): ModelSettingsState {
  return { ...baseline, baseline, modelFeedback: null, tokenInput: '' }
}

export function updateModelSettings(state: ModelSettingsState, msg: ModelSettingsMsg): ModelSettingsState {
  switch (msg.type) {
    case 'defaultsChanged': return { ...state, ...msg.baseline, baseline: msg.baseline }
    case 'providerSelected': return {
      ...state,
      selectedProvider: msg.provider,
      selectedModelId: msg.groups.get(msg.provider)?.[0]?.id ?? '',
      modelFeedback: null,
    }
    case 'modelChanged': return { ...state, selectedModelId: msg.id, modelFeedback: msg.selected ? null : state.modelFeedback }
    case 'thinkingChanged': return { ...state, selectedThinkingLevel: msg.level, modelFeedback: null }
    case 'feedback': return { ...state, modelFeedback: msg.feedback }
    case 'tokenChanged': return { ...state, tokenInput: msg.value }
  }
}

export function selectModelForm(state: ModelSettingsState, groups: Groups) {
  const providers = new Set(groups.keys())
  if (state.selectedProvider) providers.add(state.selectedProvider)
  const modelsForSelectedProvider = groups.get(state.selectedProvider) ?? EMPTY_MODELS
  return {
    providerOptions: [...providers],
    modelsForSelectedProvider,
    activeDiscoveredModel: modelsForSelectedProvider.find(({ id }) => id === state.selectedModelId) ?? null,
    modelCommand: modelsForSelectedProvider.some(({ id }) => id === state.selectedModelId) ? buildModelCommand(state) : null,
    token: state.tokenInput.trim(),
  }
}

function buildModelCommand(state: ModelSelection): UpdateBrainModelConfig | null {
  const provider = state.selectedProvider.trim()
  const modelId = state.selectedModelId.trim()
  return provider && modelId ? { provider, modelId, thinkingLevel: state.selectedThinkingLevel } : null
}

export const resetModelCommand: UpdateBrainModelConfig = { provider: null, modelId: null, thinkingLevel: null }

export const modelTarget = (model: EffectiveBrainModel | null): BrainModelConnectivityInput | null =>
  model?.provider && model.modelId ? { provider: model.provider, modelId: model.modelId } : null

export const targetKey = (model: BrainModelConnectivityInput | null) =>
  model ? JSON.stringify([model.provider, model.modelId]) : ''

export function shortModelName(model: EffectiveBrainModel | null, models: readonly DiscoveredModel[]): string {
  if (!model?.modelId || model.modelReady === false) return '未连接模型'
  const label = models.find(({ provider, id }) => provider === model.provider && id === model.modelId)?.name ?? model.modelId
  return label.split('/').at(-1) || label
}

export interface ModelActionState {
  readonly key: string
  readonly pending: number | null
  readonly result: BrainModelConnectivityResult | null
  readonly error: string | null
  readonly saved: boolean
}
export type ModelActionMsg =
  | { readonly type: 'target'; readonly key: string; readonly preservePending: boolean }
  | { readonly type: 'start'; readonly id: number }
  | { readonly type: 'finish'; readonly id: number; readonly result: BrainModelConnectivityResult | null; readonly saved: boolean; readonly error: string | null }

export const initModelAction = (key: string): ModelActionState => ({ key, pending: null, result: null, error: null, saved: false })

export function updateModelAction(state: ModelActionState, msg: ModelActionMsg): ModelActionState {
  switch (msg.type) {
    case 'target': return { ...initModelAction(msg.key), pending: msg.preservePending ? state.pending : null }
    case 'start': return { ...initModelAction(state.key), pending: msg.id }
    case 'finish': return state.pending !== msg.id ? state : {
      key: state.key, pending: null, result: msg.result, saved: msg.saved, error: msg.error,
    }
  }
}
