import { HttpUrl } from '@damiao/contracts'
import { Schema } from 'effect'

const isHttpUrl = Schema.is(HttpUrl)

export function safeHttpUrl(raw: unknown): string | null {
  if (!isHttpUrl(raw)) return null
  const parsed = URL.parse(raw)
  return parsed?.hostname && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? raw : null
}
