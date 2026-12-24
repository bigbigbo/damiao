import { HttpUrl, type ProviderAuthNotice, type ProviderAuthPrompt } from '@damiao/contracts'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Schema } from 'effect'

export type AuthInteraction = Parameters<ModelRuntime['login']>[2]
export type AuthPrompt = Parameters<AuthInteraction['prompt']>[0]
type AuthNotice = Parameters<AuthInteraction['notify']>[0]

const isHttpUrl = Schema.is(HttpUrl)
function safeLink(raw: string): boolean {
  if (!isHttpUrl(raw)) return false
  try {
    const url = new URL(raw)
    return !url.username && !url.password && (url.protocol === 'https:'
      || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
  } catch { return false }
}

export function projectPrompt({ signal: _, ...prompt }: AuthPrompt, promptId: string): ProviderAuthPrompt {
  return prompt.type === 'text' ? { ...prompt, promptId, allowEmpty: true } : { ...prompt, promptId }
}

function bounded(value: number | undefined, max: number) {
  return value !== undefined && Number.isInteger(value) && value >= 1 && value <= max ? value : null
}

export function projectNotice(event: AuthNotice, at: string): ProviderAuthNotice | undefined {
  switch (event.type) {
    case 'auth_url':
      if (safeLink(event.url)) return { type: event.type, url: event.url, instructions: event.instructions ?? null, at }
      return
    case 'device_code':
      if (safeLink(event.verificationUri) && event.userCode.trim()) return {
        type: event.type, verificationUri: event.verificationUri, userCode: event.userCode,
        intervalSeconds: bounded(event.intervalSeconds, 300), expiresInSeconds: bounded(event.expiresInSeconds, 7200),
        openBrowserOnConfirm: event.openBrowserOnConfirm ?? true, copyCodeOnConfirm: event.copyCodeOnConfirm ?? true, at,
      }
      return
    case 'info': return {
      type: event.type, message: event.message, at,
      links: (event.links ?? []).filter(({ url }) => safeLink(url)).map(({ url, label }) => ({ url, ...(label && { label }) })),
    }
    case 'progress': return { type: event.type, message: event.message, at }
  }
}
