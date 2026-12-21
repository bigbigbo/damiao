import { stripVTControlCharacters } from 'node:util'

export function stripAnsi(raw: string): string {
  return stripVTControlCharacters(raw.replace(/\r\n?/g, '\n')
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, ''))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
}

export function redactHerdrText(raw: string): string {
  return stripAnsi(raw)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/(\b(?:set-cookie|cookie)[ \t]*:[ \t]*)[^\n]+/gi, '$1[REDACTED]')
    .replace(/(\b(?:authorization|[\w-]*(?:api[ _-]?key|token|secret|password|passwd|passphrase|private[_-]?key))["']?[ \t]*[:=][ \t]*(?:(?:Bearer|Basic|Token)[ \t]+)?|--(?:api[ _-]?key|[\w-]*token|[\w-]*secret|password|passphrase)[ \t]+)(?:\[REDACTED\]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s"',;}\]]+)/gi, '$1[REDACTED]')
    .replace(/((?<![\w-])(?:Bearer|Basic|Token)[ \t]+)[\w.~+/=-]{4,}/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_\w{12,}|github_pat_\w{16,}|xox[baprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{20,}|cb_[\w.-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\b[a-f0-9]{64,}\b/gi, '[REDACTED]')
}

/** Keep the newest complete UTF-8 characters. Redact before any truncation. */
export function sanitizeHerdrExcerpt(raw: string, { maxLines = 40, maxBytes = 3500 } = {}): string {
  const text = redactHerdrText(raw).trimEnd().split('\n').slice(-maxLines).join('\n')
  const bytes = Buffer.from(text)
  let start = Math.max(0, bytes.length - maxBytes)
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return bytes.toString('utf8', start).trimEnd()
}
