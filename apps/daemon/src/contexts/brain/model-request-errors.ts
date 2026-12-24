import { AsyncLocalStorage } from 'node:async_hooks'
import { isContextOverflow, isRetryableAssistantError, type AssistantMessage } from '@earendil-works/pi-ai'

const fieldHints = new Map([
  ['reasoning_effort', '模型拒绝了推理强度参数，可尝试关闭推理或换用其他模型。'],
  ['reasoning.effort', '模型拒绝了推理强度参数，可尝试关闭推理或换用其他模型。'],
  ['max_completion_tokens', '模型拒绝了输出长度参数。'],
  ['max_output_tokens', '模型拒绝了输出长度参数。'],
  ['max_tokens', '模型拒绝了输出长度参数。'],
  ['tools', '模型拒绝了工具配置。'],
  ['tool_choice', '模型拒绝了工具配置。'],
  ['stream_options', '模型拒绝了流式响应参数。'],
  ['messages', '模型拒绝了消息格式。'],
  ['input', '模型拒绝了消息格式。'],
  ['model', '模型不可用，请检查模型名称及账号权限。'],
])
const statusHints = new Map([
  [400, '模型服务拒绝了请求，但未返回可安全展示的具体原因。请检查模型、推理强度或账号权限。'],
  [401, '模型服务拒绝了凭据，请检查 API Key 或重新登录。'],
  [403, '模型服务拒绝了访问，请检查账号权限或登录状态。'],
  [404, '模型或模型服务路径不可用，请检查模型名称与服务地址。'],
  [422, '模型服务无法处理请求，请检查模型和参数。'],
  [429, '模型服务已限流，请稍后重试。'],
])
type HttpFailure = { status: number; field: Promise<string | undefined> }
const httpFailures = new WeakMap<AssistantMessage, HttpFailure>()
const operationResult = new AsyncLocalStorage<(message: AssistantMessage) => void>()

export function recordModelResult(message: AssistantMessage, http: HttpFailure | undefined) {
  if (http && message.stopReason === 'error') httpFailures.set(message, http)
  operationResult.getStore()?.(message)
}

// Pi's manual compaction throws a plain Error instead of returning its assistant message.
export function trackModelResult() {
  let latest: AssistantMessage | undefined
  return {
    run: <A>(work: () => A) => operationResult.run((message) => { latest = message }, work),
    failure: () => latest?.stopReason === 'error' ? latest : undefined,
  }
}

export function modelHttpStatus(message: AssistantMessage) {
  return httpFailures.get(message)?.status
}

const genericFailure = '模型未能完成请求，请重试或检查模型设置。'
const networkFailure = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)\b|no such host|socket hang up|fetch failed|network error|tls handshake timeout|connection reset|bad gateway|service unavailable|gateway timeout/i

export function safeModelFailure(message: AssistantMessage, field?: string) {
  const status = modelHttpStatus(message)
  const overflow = isContextOverflow(message)
  const quota = status === 429 && !isRetryableAssistantError({
    ...message, errorMessage: `429 ${message.errorMessage ?? ''}`,
  })
  const hint = overflow ? '请求超出了模型的上下文上限，请缩短对话或换用上下文更大的模型。'
    : quota ? '模型服务额度已用尽，请检查账号配额或账单。'
      : (field && fieldHints.get(field)) || (status && statusHints.get(status))
        || (message.errorMessage?.startsWith('OAuth refresh failed for ') ? '模型登录状态失效，请重新登录。'
          : networkFailure.test(message.errorMessage ?? '') ? 'Network error：无法连接模型服务，请检查地址和网络。' : genericFailure)
  return status ? `HTTP ${status}：${hint}` : hint
}

export async function describeModelFailure(message: AssistantMessage) {
  return safeModelFailure(message, await httpFailures.get(message)?.field)
}

async function readErrorField(response: Response) {
  if (!/^application\/(?:json|[\w.+-]+\+json)\b/i.test(response.headers.get('content-type') ?? '')) return undefined
  const reader = response.clone().body?.getReader()
  if (!reader) return undefined
  try {
    const decoder = new TextDecoder()
    let size = 0
    let text = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 16_384) return undefined
      text += decoder.decode(value, { stream: true })
    }
    const error = JSON.parse(text + decoder.decode())?.error
    if (typeof error?.param === 'string' && fieldHints.has(error.param)) return error.param as string
    if (error?.code === 'model_not_found') return 'model'
    return undefined
  } finally { void reader.cancel().catch(() => {}) }
}

export function captureModelHttpError(fetch: typeof globalThis.fetch) {
  let current: { failure?: HttpFailure } = {}
  const observedFetch: typeof globalThis.fetch = async (input, init) => {
    // Isolate attempts so even a superseded request resolving last cannot replace the current result.
    const attempt: typeof current = {}
    current = attempt
    const response = await fetch(input, init)
    const status = response.status
    if (status >= 400 && status <= 599) {
      // Provider error bodies may echo credentials or prompts. Only surface known fields, never raw text.
      const field = status === 400 || status === 404 || status === 422
        ? readErrorField(response).catch(() => undefined) : Promise.resolve(undefined)
      attempt.failure = { status, field }
    }
    return response
  }
  return { fetch: observedFetch, failure: () => current.failure }
}
