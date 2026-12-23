import type { ProactivePreferences } from '@damiao/contracts'
import { proactiveScreenPrompt } from '@damiao/prompts'
import { Context, Effect, Layer } from 'effect'
import { nativeCredential, type NativeProvider } from './decision-credentials.js'
import { count, DecisionError, invalid, keys, object, parse, probability } from './decision-validation.js'

const vendor = {
  gemini: { model: 'gemini-decision-2', url: 'https://generativelanguage.googleapis.com/v1beta/decisions' },
  jev: { model: 'jev-1.16.0', url: 'https://api.typesafe.ai/v1/systemone' },
} as const
const questions = { wake_agent: { type: 'noul', instructions: proactiveScreenPrompt.render({}) } }
export const ROUTINE_BUDGET = 32_000
export const WAKE_THRESHOLD = 0.35

type Usage = { input: number; output: number; microUsd: number }
type Prepared = { provider: NativeProvider; body: string; upper: Usage }

function usage(provider: NativeProvider, input: number, output: number): Usage {
  // Standard input prices in microdollars/token: Gemini $0.10/M, Jev $0.042/M (output is not billed).
  return { input, output, microUsd: provider === 'gemini' ? Math.ceil(input / 10) : Math.ceil(input * 42 / 1_000) }
}

export function prepareNative(provider: NativeProvider, state: string): Prepared | undefined {
  const { model } = vendor[provider]
  const body = JSON.stringify(provider === 'gemini' ? { model, input: state, questions } : { model, state, questions })
  // Include vendor protocol framing and the question, not just the unescaped state.
  const input = Buffer.byteLength(body) + 256 + 24
  if (input > ROUTINE_BUDGET) return
  return { provider, body, upper: usage(provider, input, provider === 'gemini' ? 0 : 96) }
}

async function responseText(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return invalid()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > 128 * 1024) return invalid()
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    void reader.cancel().catch(() => undefined)
    return invalid()
  } finally { reader.releaseLock() }
}

function askNative(request: typeof fetch, provider: NativeProvider, prepared: Prepared, key: string, record: (value: Usage) => void) {
  return Effect.tryPromise({
    try: async (signal) => {
      if (provider !== prepared.provider) return invalid()
      const { body } = prepared
      const headers = new Headers({ 'Content-Type': 'application/json' })
      if (provider === 'gemini') headers.set('x-goog-api-key', key)
      else headers.set('Authorization', `Bearer ${key}`)
      const response = await request(vendor[provider].url, { method: 'POST', headers, body, redirect: 'error', signal })
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        throw new DecisionError({ reason: 'provider_failed' })
      }
      const raw = parse(await responseText(response))
      signal.throwIfAborted()
      if (!object(raw) || !object(raw.usage)) return invalid()
      const input = raw.usage[provider === 'gemini' ? 'total_input_tokens' : 'input_tokens']
      const output = raw.usage[provider === 'gemini' ? 'total_output_tokens' : 'output_tokens']
      if (!count(input) || input === 0 || !count(output) || !count(input + output)) return invalid()
      record(usage(provider, input, output))
      if (Object.hasOwn(raw, 'error') || input > prepared.upper.input || output > prepared.upper.output
        || (provider === 'jev' && raw.model !== vendor.jev.model)
        || (provider === 'gemini' && Object.hasOwn(raw.usage, 'total_tokens') && raw.usage.total_tokens !== input)) return invalid()
      if (!keys(raw.answers, ['wake_agent'])) return invalid()
      const answer = raw.answers.wake_agent
      const withConfidence = provider === 'gemini' || (object(answer) && Object.hasOwn(answer, 'confidence'))
      if (!keys(answer, withConfidence ? ['type', 'noul', 'confidence'] : ['type', 'noul']) || answer.type !== 'noul') return invalid()
      if (withConfidence) probability(answer.confidence)
      return probability(answer.noul)
    },
    catch: (error) => error instanceof DecisionError ? error : new DecisionError({ reason: 'provider_failed' }),
  }).pipe(Effect.timeoutOrElse({ duration: '20 seconds', orElse: () => Effect.fail(new DecisionError({ reason: 'timeout' })) }))
}

function make(request: typeof fetch, credential: typeof nativeCredential) {
  return {
    select: (engine: ProactivePreferences['engine'], directory: string, piAgentDir?: string) => Effect.promise(async (signal) => {
      const providers: readonly NativeProvider[] = engine === 'auto' ? ['gemini', 'jev'] : engine === 'main' ? [] : [engine]
      for (const provider of providers) {
        signal.throwIfAborted()
        const key = await credential(provider, directory, piAgentDir).catch(() => undefined)
        if (key) return { provider, ask: (prepared: Prepared, record: (value: Usage) => void) => askNative(request, provider, prepared, key, record) }
      }
    }),
  }
}

export class NativeDecision extends Context.Service<NativeDecision, ReturnType<typeof make>>()('NativeDecision') {
  static layer(request: typeof fetch = globalThis.fetch, credential = nativeCredential) {
    return Layer.succeed(this, make(request, credential))
  }
}
