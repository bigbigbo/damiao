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
const rejectionMessages = new Set([400, 404, 422].flatMap((status) =>
  [statusHints.get(status), ...fieldHints.values()].map((hint) => `HTTP ${status}：${hint}`)))

export function modelRequestRejection(message: string | undefined) {
  return message && rejectionMessages.has(message) ? message : undefined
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
  let detail: Promise<string> | undefined
  const observedFetch: typeof globalThis.fetch = async (input, init) => {
    detail = undefined
    const response = await fetch(input, init)
    const status = response.status
    if (status >= 400 && status <= 599) {
      // Provider error bodies may echo credentials or prompts. Only surface known fields, never raw text.
      const field = status === 400 || status === 404 || status === 422
        ? readErrorField(response).catch(() => undefined) : Promise.resolve(undefined)
      detail = field.then((name) => `HTTP ${status}：${(name && fieldHints.get(name))
        || statusHints.get(status) || '模型服务未能完成请求。'}`)
    }
    return response
  }
  return { fetch: observedFetch, detail: () => detail }
}
