import type { BrainModelConnectivityError, BrainModelConnectivityInput, BrainModelConnectivityResult } from '@damiao/contracts'
import { modelConnectivityPrompt } from '@damiao/prompts'
import { Clock, Effect } from 'effect'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { describeModelFailure, modelHttpStatus } from './model-request-errors.js'

type ConnectivityRuntime = Pick<ModelRuntime, 'getPhysicalModel' | 'checkAuth' | 'completeSimple' | 'settleCredentialWrites'>

const errors: Record<BrainModelConnectivityError, string> = {
  not_found: '未找到指定模型。',
  auth_missing: '此模型服务尚未配置凭据。',
  auth_invalid: '模型服务拒绝了凭据。请核对服务商签发的 API Key 或重新登录。',
  rate_limited: '模型服务已限流，请稍后重试。',
  timeout: '模型服务响应超时。',
  network: '无法连接模型服务，请检查地址和网络。',
  request_rejected: '模型服务拒绝了请求，请检查模型和服务地址。',
  model_error: '模型服务未返回有效文本。',
}
function classify(error: unknown, status = (error as { status?: number } | null)?.status): BrainModelConnectivityError {
  if (status === 400 || status === 404 || status === 422) return 'request_rejected'
  if (status === 401 || status === 403) return 'auth_invalid'
  if (status === 429) return 'rate_limited'
  if (status && status >= 400 && status <= 599) return 'model_error'
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/\b(?:401|403|unauthorized|forbidden|invalid[_ ](?:api[_ ]key|token)|OAuth refresh failed)\b/i.test(message)) return 'auth_invalid'
  if (/\b(?:429|rate[-_ ]limit(?:ed)?)\b/i.test(message)) return 'rate_limited'
  if (/\b(?:ETIMEDOUT|timeout|timed out|aborted)\b/i.test(message)) return 'timeout'
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|network|fetch failed|connection error)\b/i.test(message)) return 'network'
  return 'model_error'
}

export function testModelConnectivity(
  load: () => Promise<ConnectivityRuntime>,
  { provider, modelId }: BrainModelConnectivityInput,
): Effect.Effect<BrainModelConnectivityResult> {
  return Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    const started = yield* Clock.currentTimeNanos
    const result = yield* Effect.tryPromise({
      async try(signal): Promise<BrainModelConnectivityError | { code: BrainModelConnectivityError; message: string } | 'OK' | undefined> {
        const runtime = await load()
        try {
          signal.throwIfAborted()
          const model = runtime.getPhysicalModel(provider, modelId)
          if (!model) return 'not_found'
          if (!await runtime.checkAuth(provider, { signal })) return 'auth_missing'
          signal.throwIfAborted()
          // Ignore the requested thinkingLevel; omit reasoning for the connectivity probe.
          const result = await runtime.completeSimple(model, {
            systemPrompt: modelConnectivityPrompt.render({}),
            messages: [{ role: 'user', content: 'ping', timestamp: start }],
          }, {
            signal, maxTokens: 16, maxRetries: 0, disableContinuation: true, transport: 'sse',
            transformHeaders: (headers) => { signal.throwIfAborted(); return headers },
          })
          if (result.stopReason === 'error') {
            const status = modelHttpStatus(result)
            const code = classify(result.errorMessage, status)
            return { code, message: status || code === 'model_error' ? await describeModelFailure(result) : errors[code] }
          }
          if (result.stopReason === 'aborted') return 'timeout'
          const text = result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim()
          if (!text) return 'model_error'
          if (text === 'OK') return 'OK'
        } finally { await runtime.settleCredentialWrites() }
      },
      catch: classify,
    }).pipe(Effect.timeout('15 seconds'), Effect.catch((error) =>
      Effect.succeed(typeof error === 'string' ? error : 'timeout' as const)))
    const ended = yield* Clock.currentTimeNanos
    const summary = { provider, modelId, checkedAt: new Date(start).toISOString(),
      latencyMs: Math.max(0, Number((ended - started) / 1_000_000n)) }
    return result && result !== 'OK'
      ? { ...summary, ok: false, errorCode: typeof result === 'string' ? result : result.code,
        errorMessage: typeof result === 'string' ? errors[result] : result.message, replyPreview: null }
      : { ...summary, ok: true, errorCode: null, errorMessage: null, replyPreview: result ?? null }
  })
}
