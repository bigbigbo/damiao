import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { ModelRef } from '@damiao/contracts'
import { CLASSIFY_TIMEOUT_MS, FALLBACK_JUDGE_TIMEOUT_MS, JUDGE_TIMEOUT_MS, type ClassifyCase } from '../attention/judge.js'
import type { PhraseLine } from '../attention/render.js'
import { BrainModelConfigStore } from './model-config.js'

type AttentionRole = 'judge' | 'phrase' | 'fallback' | 'patrol'
const loadRuntime = async () => (await import('@earendil-works/pi-coding-agent')).ModelRuntime.create()

export async function resolveAttentionModel(config: BrainModelConfigStore, role: AttentionRole, models: Pick<ModelRuntime, 'getModel'>) {
  const refs = await config.getJudgeConfig()
  const override: ModelRef | null = role === 'fallback' ? null
    : role === 'patrol' ? refs.judge?.kind === 'chat' ? refs.judge : null : refs[role]
  const preferred = override ? models.getModel(override.provider, override.modelId) : undefined
  if (preferred) return { model: preferred, degraded: false }
  const main = await config.getEffectiveModel()
  const model = main.provider && main.modelId ? models.getModel(main.provider, main.modelId) : undefined
  return {
    model, degraded: override !== null,
    reason: override ? `找不到 ${override.provider}/${override.modelId}，已临时回退秘书模型` : undefined,
  }
}

export function attentionClassifier(
  config: BrainModelConfigStore,
  runtime: () => Promise<Pick<ModelRuntime, 'getModelOfType' | 'classify'>> = loadRuntime,
): () => Promise<ClassifyCase | undefined> {
  return async () => {
    const ref = (await config.getJudgeConfig()).judge
    if (ref?.kind !== 'classifier') return undefined
    let resolved: Promise<Pick<ModelRuntime, 'getModelOfType' | 'classify'>> | undefined
    return async (request, signal) => {
      const started = Date.now()
      const models = await (resolved ??= runtime())
      const model = models.getModelOfType('classifier', ref.provider, ref.modelId)
      if (!model) return { text: '', tokens: 0, ok: false, reason: `找不到分类器 ${ref.provider}/${ref.modelId}` }
      const result = await models.classify(model, request, { timeoutMs: CLASSIFY_TIMEOUT_MS, maxRetries: 0, signal })
      return {
        text: '', model: `${ref.provider}/${ref.modelId}`, answers: result.answers, tokens: result.usage?.totalTokens ?? 0,
        costUsd: result.usage?.cost.total ?? 0, ok: result.stopReason === 'stop',
        reason: result.errorMessage, latencyMs: Date.now() - started,
      }
    }
  }
}

/** Pi's native one-shot path: no session, resource loader, tools or standing memory. */
export function attentionCompletion(
  config: BrainModelConfigStore,
  role: AttentionRole,
  runtime: () => Promise<Pick<ModelRuntime, 'getModel' | 'completeSimple'>> = loadRuntime,
  capEnforceable?: (model: NonNullable<Awaited<ReturnType<typeof resolveAttentionModel>>['model']>) => boolean,
): PhraseLine {
  return async (request, signal) => {
    const started = Date.now()
    try {
      const models = await runtime()
      const { model, degraded, reason } = await resolveAttentionModel(config, role, models)
      if (!model) return { text: '', tokens: 0, costUsd: 0, ok: false, degraded: true, reason: '没有可用的秘书或决策模型', latencyMs: Date.now() - started }
      if (capEnforceable && !capEnforceable(model)) {
        return { text: '', tokens: 0, costUsd: 0, ok: false, degraded, reason: reason ?? '措辞模型不支持输出上限', latencyMs: Date.now() - started }
      }
      const result = await models.completeSimple(model, {
        systemPrompt: request.instructions,
        messages: [{ role: 'user', content: request.prompt, timestamp: Date.now() }],
      }, {
        // completeSimple encodes thinking: off as an absent reasoning level; omit toolChoice when no tools are supplied
        // because OpenAI/Copilot endpoints reject tool_choice without tools (HTTP 400 invalid_request_body).
        reasoning: undefined, disableContinuation: true, maxTokens: request.maxOutputTokens,
        timeoutMs: role === 'phrase' ? 20_000 : role === 'fallback' || role === 'patrol' ? FALLBACK_JUDGE_TIMEOUT_MS : JUDGE_TIMEOUT_MS, maxRetries: 0, signal,
      })
      return {
        model: `${model.provider}/${model.id}`,
        text: result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'),
        tokens: result.usage.totalTokens, costUsd: result.usage.cost.total,
        ok: result.stopReason !== 'error' && result.stopReason !== 'aborted', degraded,
        reason: reason ?? result.errorMessage,
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      return { text: '', tokens: 0, costUsd: 0, ok: false, reason: error instanceof Error ? error.message : String(error), latencyMs: Date.now() - started }
    }
  }
}
