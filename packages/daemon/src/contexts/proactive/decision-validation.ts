import { addAbortListener } from 'node:events'

export class DecisionError extends Error {
  constructor(readonly reason: 'provider_failed' | 'invalid_response' | 'input_too_large' | 'cancelled' | 'timeout') {
    super(`Proactive decision: ${reason}`)
    this.name = 'DecisionError'
  }
}

export function invalid(): never {
  throw new DecisionError('invalid_response')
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

export function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw new DecisionError('cancelled')
}

export async function abortable<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let subscription: ReturnType<typeof addAbortListener> | undefined
  const cancelled = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason))
  })
  try {
    return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return run() }), cancelled])
  } finally {
    subscription?.[Symbol.dispose]()
  }
}

export function parse(text: string): unknown {
  if (typeof text !== 'string' || text.length > 128 * 1024) invalid()
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return invalid() }
  // JSON.parse silently accepts duplicate keys, including escaped spellings of the same key.
  const stack: (Set<string> | null)[] = []
  for (const [token, string, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}\[\]]/gs)) {
    if (token === '{') stack.push(new Set())
    else if (token === '[') stack.push(null)
    else if (token === '}' || token === ']') stack.pop()
    else if (colon) {
      const current = stack.at(-1)!
      const key = JSON.parse(string!)
      if (current.has(key)) invalid()
      current.add(key)
    }
  }
  return parsed
}
