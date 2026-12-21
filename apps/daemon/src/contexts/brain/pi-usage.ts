import type { InferenceTokenUsage } from './domain.js'

function extractSessionTokenUsage(messages: readonly unknown[]): InferenceTokenUsage {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let total = 0
  let effectiveTenths = 0
  let costUsd = 0
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0

  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue
    const msg = raw as { role?: unknown; usage?: Record<string, unknown> }
    if (msg.role !== 'assistant' || !msg.usage || typeof msg.usage !== 'object') continue
    const u = msg.usage
    const i = count(u.input)
    const o = count(u.output)
    const cr = count(u.cacheRead)
    const cw = count(u.cacheWrite)
    const rawTotal = count(u.totalTokens) || i + o + cr + cw
    input += i
    output += o
    cacheRead += cr
    cacheWrite += cw
    total += rawTotal
    if (typeof u.cost === 'object' && u.cost !== null) costUsd += count((u.cost as { total?: unknown }).total)
    // Pi normalizes input separately from both cache buckets. Keep total-only responses in mixed sessions.
    effectiveTenths += cr > 0 ? Math.min(rawTotal * 10, (i + o + cw) * 10 + cr) : rawTotal * 10
  }

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    effective: Math.min(total, Math.ceil(effectiveTenths / 10)),
    ...(costUsd > 0 ? { costMicroUsd: Math.round(costUsd * 1_000_000) } : {}),
  }
}

/**
 * Sums the usage of every assistant response of one run as it ends, failed responses included: Pi drops a
 * failed attempt from `session.messages` before retrying it. With a `tokenBudget`, the session is aborted at the
 * end of a tool turn once effective usage reaches it, so the follow-up request for those tool results is never sent.
 */
export function watchSessionUsage(
  session: { subscribe(listener: (event: { readonly type: string }) => void): () => void; abort(): Promise<void> },
  tokenBudget?: number,
  onUsage?: (usage: InferenceTokenUsage) => void,
  costBudgetMicroUsd?: number,
): { readonly usage: () => InferenceTokenUsage; readonly exhausted: () => boolean; readonly dispose: () => void } {
  const responses: unknown[] = []
  let exhausted = false
  const dispose = session.subscribe((event) => {
    if (event.type === 'message_end') {
      const message = (event as { readonly message?: { readonly role?: unknown } }).message
      if (message?.role === 'assistant') {
        responses.push(message)
        onUsage?.(extractSessionTokenUsage(responses))
      }
    }
    if (event.type !== 'turn_end' || exhausted || tokenBudget === undefined && costBudgetMicroUsd === undefined) return
    if (!((event as { readonly toolResults?: readonly unknown[] }).toolResults?.length)) return
    const usage = extractSessionTokenUsage(responses)
    if (usage.effective >= (tokenBudget ?? Infinity) || (usage.costMicroUsd ?? 0) >= (costBudgetMicroUsd ?? Infinity)) {
      exhausted = true
      void session.abort().catch(() => {})
    }
  })
  return { usage: () => extractSessionTokenUsage(responses), exhausted: () => exhausted, dispose }
}
