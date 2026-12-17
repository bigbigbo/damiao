import type { Account, Usage } from './decision.js'
import type { NativeProvider } from './decision-credentials.js'
import { checkSignal, count, DecisionError, invalid, keys, object, parse } from './decision-validation.js'

type Noul = { type: 'noul'; instructions: string }
type Choice = { type: 'choice'; instructions: string; criteria: Readonly<Record<string, string>> }
type Score = { type: 'score'; instructions: string; criteria: readonly string[] }
export type Questions = Readonly<Record<string, Noul | Choice | Score>>
export type NativeAnswer = { type: 'noul'; yes: number }
  | { type: 'choice'; choice: string; probabilities: Readonly<Record<string, number>>; confidence: number }
  | { type: 'score'; expected: number; confidence: number }

const vendor = {
  gemini: { model: 'gemini-decision-2', url: 'https://generativelanguage.googleapis.com/v1beta/decisions' },
  jev: { model: 'jev-1.16.0', url: 'https://api.typesafe.ai/v1/systemone' },
} as const

export const ROUTINE_BUDGET = 32_000
export const EXPANDED_BUDGET = 64_000
const protocolFraming = 256
const questionFraming = 24
const distributionTolerance = 0.001

export function prepareNative(provider: NativeProvider, state: string, questions: Questions, budget: number) {
  const entries = Object.entries(questions)
  if (entries.length > 1_000) return
  const body = JSON.stringify(provider === 'gemini'
    ? { model: vendor.gemini.model, input: state, questions }
    : { model: vendor.jev.model, state, questions })
  // Byte fallback bounds plain text tokens and leaves room for provider-side formatting.
  const input = Buffer.byteLength(body) + protocolFraming + entries.length * questionFraming
  if (input > budget) return
  if (provider === 'jev') {
    const base = Buffer.byteLength(JSON.stringify({ model: vendor.jev.model, state })) + protocolFraming
    if (base > ROUTINE_BUDGET || entries.some(([name, question]) =>
      base + Buffer.byteLength(JSON.stringify({ [name]: question })) + questionFraming > ROUTINE_BUDGET)) return
  }
  // Jev meters (but does not bill) the typed answer tokens; Gemini generates none.
  const output = provider === 'gemini' ? 0 : 32 + entries.reduce((sum, [, question]) => sum
    + 64 + (question.type === 'noul' ? 0 : 32 * Object.keys(question.criteria).length), 0)
  return { body, upper: usage(provider, input, output) }
}

function usage(provider: NativeProvider, input: number, output: number): Usage {
  // Standard price in microdollars/token: Gemini $0.10/M, Jev $0.042/M.
  return { input, output, microUsd: provider === 'gemini' ? Math.ceil(input / 10) : Math.ceil(input * 42 / 1_000) }
}

function responseUsage(provider: NativeProvider, raw: unknown): Usage {
  if (!object(raw)) return invalid()
  const input = raw[provider === 'gemini' ? 'total_input_tokens' : 'input_tokens']
  const output = raw[provider === 'gemini' ? 'total_output_tokens' : 'output_tokens']
  if (!count(input) || input === 0 || !count(output)) return invalid()
  return usage(provider, input, output)
}

function probability(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return invalid()
  return value
}

function distribution(raw: unknown, options: readonly string[]): Record<string, number> {
  if (!keys(raw, options)) return invalid()
  const values = Object.fromEntries(options.map((option) => [option, probability(raw[option])]))
  const total = Object.values(values).reduce((sum, p) => sum + p, 0)
  if (Math.abs(total - 1) > distributionTolerance) return invalid()
  return values
}

function decode(provider: NativeProvider, questions: Questions, raw: unknown): Readonly<Record<string, NativeAnswer>> {
  if (!keys(raw, Object.keys(questions))) return invalid()
  return Object.fromEntries(Object.entries(questions).map(([name, question]): [string, NativeAnswer] => {
    const answer = raw[name]
    if (!object(answer) || answer.type !== question.type) return invalid()
    if (question.type === 'noul') {
      const withConfidence = provider === 'gemini' || Object.hasOwn(answer, 'confidence')
      if (!keys(answer, withConfidence ? ['type', 'noul', 'confidence'] : ['type', 'noul'])) return invalid()
      if (withConfidence) probability(answer.confidence)
      return [name, { type: 'noul', yes: probability(answer.noul) }]
    }
    if (question.type === 'choice') {
      if (!keys(answer, ['type', 'choice', 'probabilities', 'confidence'])) return invalid()
      const probabilities = distribution(answer.probabilities, Object.keys(question.criteria))
      const choice = answer.choice
      if (typeof choice !== 'string' || !Object.hasOwn(probabilities, choice)
        || probabilities[choice]! !== Math.max(...Object.values(probabilities))) return invalid()
      if (provider === 'gemini' && Object.keys(probabilities).some((option) =>
        option < choice && probabilities[option] === probabilities[choice])) return invalid()
      return [name, { type: 'choice', choice, probabilities, confidence: probability(answer.confidence) }]
    }
    const hasLegend = provider === 'jev' || Object.hasOwn(answer, 'legend')
    if (!keys(answer, hasLegend
      ? ['type', 'score', 'probabilities', 'confidence', 'legend']
      : ['type', 'score', 'probabilities', 'confidence'])) return invalid()
    const levels = question.criteria.map((_, i) => String(i))
    const legend = answer.legend
    if (hasLegend && (!keys(legend, levels) || levels.some((level, i) => legend[level] !== question.criteria[i]))) return invalid()
    const probabilities = distribution(answer.probabilities, levels)
    const mean = levels.reduce((sum, level, i) => sum + probabilities[level]! * i, 0)
    const max = levels.length - 1
    if (typeof answer.score !== 'number' || !Number.isFinite(answer.score) || answer.score < 0 || answer.score > max
      || Math.abs(answer.score - mean) > max * distributionTolerance) return invalid()
    return [name, { type: 'score', expected: mean / max, confidence: probability(answer.confidence) }]
  }))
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

export function nativeCaller(provider: NativeProvider, key: string, request: typeof fetch) {
  return async (prepared: NonNullable<ReturnType<typeof prepareNative>>, questions: Questions, account: Account, signal: AbortSignal) => {
    checkSignal(signal)
    return account(prepared.upper, async (record) => {
      if (signal.aborted) {
        record({ input: 0, output: 0, microUsd: 0 })
        throw new DecisionError('cancelled')
      }
      const deadline = AbortSignal.timeout(20_000)
      const requestSignal = AbortSignal.any([signal, deadline])
      let actual = prepared.upper
      try {
        const headers = new Headers({ 'Content-Type': 'application/json' })
        if (provider === 'gemini') headers.set('x-goog-api-key', key)
        else headers.set('Authorization', `Bearer ${key}`)
        const response = await request(vendor[provider].url, {
          method: 'POST', headers, body: prepared.body, redirect: 'error', signal: requestSignal,
        })
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined)
          throw new DecisionError('provider_failed')
        }
        const body = parse(await responseText(response))
        if (!object(body) || Object.hasOwn(body, 'error') || (provider === 'jev' && body.model !== vendor.jev.model)) return invalid()
        const reported = responseUsage(provider, body.usage)
        if (reported.input > prepared.upper.input || reported.output > prepared.upper.output
          || (provider === 'gemini' && object(body.usage) && Object.hasOwn(body.usage, 'total_tokens')
            && body.usage.total_tokens !== reported.input)) {
          actual = usage(provider, Math.max(reported.input, prepared.upper.input), Math.max(reported.output, prepared.upper.output))
          return invalid()
        }
        actual = reported
        if (requestSignal.aborted) throw new DecisionError('cancelled')
        return decode(provider, questions, body.answers)
      } catch (error) {
        if (signal.aborted) throw new DecisionError('cancelled')
        if (deadline.aborted) throw new DecisionError('timeout')
        if (error instanceof DecisionError) throw error
        throw new DecisionError('provider_failed')
      } finally { record(actual) }
    })
  }
}
