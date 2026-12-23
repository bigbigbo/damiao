import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { object, parse } from './decision-validation.js'

export type NativeProvider = 'gemini' | 'jev'
const maxCredentialBytes = 64 * 1024

function apiKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const key = value.trim()
  return /^[!-~]{1,2048}$/.test(key) && !key.startsWith('$') ? key : undefined
}

async function privateJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > maxCredentialBytes) return
      const buffer = Buffer.alloc(maxCredentialBytes + 1)
      const { bytesRead } = await file.read({ buffer, length: buffer.length })
      if (bytesRead > maxCredentialBytes) return
      const data = parse(buffer.toString('utf8', 0, bytesRead))
      if (object(data)) return data
    } finally { await file.close() }
  } catch {
    // Missing, insecure, unreadable and malformed files are not credentials.
  }
}

export async function nativeCredential(provider: NativeProvider, directory: string, piAgentDir?: string): Promise<string | undefined> {
  const env = provider === 'gemini' ? 'GEMINI_API_KEY' : 'TYPESAFE_API_KEY'
  const providerName = provider === 'gemini' ? 'google' : 'typesafe'
  const fromEnv = apiKey(process.env[env])
  if (fromEnv) return fromEnv

  const file = await privateJson(join(directory, 'decision-credentials.json'))
  const entry = file?.[provider] ?? file?.[providerName]
  const fromFile = apiKey(file?.[env]) ?? apiKey(file?.[provider === 'gemini' ? 'geminiApiKey' : 'typesafeApiKey'])
    ?? apiKey(file?.[provider === 'gemini' ? 'gemini_api_key' : 'typesafe_api_key'])
    ?? apiKey(object(entry) ? entry.apiKey : entry)
  if (fromFile) return fromFile

  const piDir = piAgentDir ?? (await import('@earendil-works/pi-coding-agent')).getAgentDir()
  const pi = (await privateJson(join(piDir, 'auth.json')))?.[providerName]
  // Pi OAuth tokens and shell-backed API keys are not credentials for these endpoints.
  const key = object(pi) && pi.type === 'api_key' ? apiKey(pi.key) : undefined
  return key && !key.startsWith('!') ? key : undefined
}
