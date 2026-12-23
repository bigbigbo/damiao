import { Data } from 'effect'

export class DecisionError extends Data.TaggedError('DecisionError')<{
  readonly reason: 'provider_failed' | 'invalid_response' | 'timeout'
}> {}

export function invalid(): never {
  throw new DecisionError({ reason: 'invalid_response' })
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function keys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name))
}

export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function probability(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return invalid()
  return value
}

export function parse(text: string): unknown {
  if (text.length > 128 * 1024) return invalid()
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return invalid() }
  // JSON.parse silently accepts duplicate keys, including escaped spellings.
  const stack: (Set<string> | null)[] = []
  for (const [token, string, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}\[\]]/gs)) {
    if (token === '{') stack.push(new Set())
    else if (token === '[') stack.push(null)
    else if (token === '}' || token === ']') stack.pop()
    else if (colon) {
      const current = stack.at(-1)!
      const key = JSON.parse(string!)
      if (current.has(key)) return invalid()
      current.add(key)
    }
  }
  return parsed
}
