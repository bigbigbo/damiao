import {
  BrainModelSelectionError, ProviderModelRef, type BrainModelConfig, type EffectiveBrainModel, type UpdateBrainModelConfig,
} from '@damiao/contracts'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Clock, Context, Effect, Layer, Schema } from 'effect'
import { SqliteStore } from '../../platform/sqlite-store.js'
import { PiModelRuntime } from './pi-model-runtime.js'
import { updateOnboardingRail } from './onboarding-store.js'

export function publishBrainModel(
  store: SqliteStore['Service'], brainConfig: BrainModelConfig, effectiveBrainModel: EffectiveBrainModel,
) {
  const summary = { brainConfig, effectiveBrainModel }
  return store.write((tx) => {
    tx.appendEvent({ type: 'brain.model_updated', entityId: 'brain-model', version: 1, summary })
    if (effectiveBrainModel.modelReady) updateOnboardingRail(tx, 'brain')
    return summary
  })
}

export function checkBrainModelSelection(runtime: ModelRuntime, provider: string, modelId: string) {
  if (!runtime.getPhysicalModel(provider, modelId)) {
    throw new BrainModelSelectionError({ code: 'model_not_found', message: '未找到指定的物理模型。' })
  }
  if (!runtime.hasConfiguredAuth(provider)) {
    throw new BrainModelSelectionError({ code: 'auth_missing', message: '此 Provider 尚未配置认证。' })
  }
}

const operation = <A>(tryAction: () => Promise<A>) => Effect.tryPromise({ try: tryAction, catch: (error) => error })
const isModelId = Schema.is(ProviderModelRef.fields.modelId)

function makeBrainModelUpdates(models: PiModelRuntime['Service'], store: SqliteStore['Service']) {
  const publish = Effect.gen(function* () {
    const config = yield* operation(() => models.configStore.getConfig())
    const { effectiveBrainModel } = yield* operation(() => models.resolveModel(undefined, { currentSnapshot: true }))
    return yield* publishBrainModel(store, config, effectiveBrainModel)
  })
  return {
    publish,
    select: (input: UpdateBrainModelConfig) => Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* operation(async () => {
        if (input.provider && input.modelId) checkBrainModelSelection(await models.getRuntime(), input.provider, input.modelId)
        await models.configStore.setConfig(input, now)
      })
      return yield* publish
    }),
    afterLogin: (provider: string, signal: AbortSignal) => Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const selected = yield* operation(async () => {
        const [config, effective, runtime] = await Promise.all([
          models.configStore.getConfig(), models.configStore.getEffectiveModel(), models.getRuntime(),
        ])
        signal.throwIfAborted()
        if (config.updatedAt !== null || effective.provider || !runtime.hasConfiguredAuth(provider)) return null
        const model = runtime.getModels(provider).find(({ id }) => isModelId(id) && runtime.getPhysicalModel(provider, id))
        if (!model) return null
        await models.configStore.setConfig({ provider, modelId: model.id }, now)
        return { provider, modelId: model.id }
      })
      if (!signal.aborted) yield* publish
      return selected
    }),
  }
}

export class BrainModelUpdates extends Context.Service<BrainModelUpdates, ReturnType<typeof makeBrainModelUpdates>>()(
  '@damiao/daemon/BrainModelUpdates',
) {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    return makeBrainModelUpdates(yield* PiModelRuntime, yield* SqliteStore)
  }))
}
