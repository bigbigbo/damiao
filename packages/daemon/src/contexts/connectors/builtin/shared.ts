import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, resolve } from 'node:path'
import { ValidationError } from '@damiao/contracts'

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
])

function isBlockedMetadataHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (BLOCKED_METADATA_HOSTS.has(host)) return true
  if (host.startsWith('169.254.')) return true
  if (host.startsWith('::ffff:169.254.')) return true
  // WHATWG URL normalizes IPv4-mapped IPv6 link-local addresses (169.254.x.x) into ::ffff:a9fe:xxxx.
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/i.test(host)) return true
  // IPv6 link-local range fe80::/10
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true
  return false
}

export interface ValidateHttpBaseUrlOptions {
  /** Strip trailing slashes from base URLs (default true for REST base URLs; set false for exact MCP endpoints). */
  readonly stripTrailingSlash?: boolean
}

/**
 * Validates that an HTTP(S) base URL is syntactically valid, uses http/https only,
 * carries no embedded userinfo credentials, and does not point at cloud metadata endpoints.
 */
export function validateHttpBaseUrl(
  raw: string,
  label: string,
  options: ValidateHttpBaseUrlOptions = {},
): string {
  const stripTrailingSlash = options.stripTrailingSlash ?? true
  const trimmed = stripTrailingSlash ? raw.trim().replace(/\/+$/, '') : raw.trim()
  if (!trimmed) {
    throw new ValidationError({ message: `${label} is required.` })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ValidationError({ message: `${label} must be a valid HTTP(S) URL.` })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError({ message: `${label} must use http:// or https://.` })
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError({ message: `${label} must not embed credentials in the URL.` })
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new ValidationError({ message: `${label} host "${parsed.hostname}" is not permitted.` })
  }
  return trimmed
}

export function findExecutable(command: string): string | null {
  const paths = /[/\\]/.test(command)
    ? [resolve(command)]
    : (process.env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .flatMap((dir) =>
          (process.platform === 'win32' ? ['', '.exe'] : ['']).map((suffix) =>
            resolve(dir, command + suffix),
          ),
        )
  return (
    paths.find((path) => {
      try {
        accessSync(path, constants.X_OK)
        return statSync(path).isFile()
      } catch {
        return false
      }
    }) ?? null
  )
}

export function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}
