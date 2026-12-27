import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { WebContents } from 'electron'

// Share the exact matcher with the isolated preload. Never persist the bearer,
// arbitrary renderer keys or data loaded from an unrelated Agent Home.
const keys = /^damiao\.(?:theme\.v1|sidebar-collapsed|notification-prefs\.v1|conversation-read\.v1|composer-draft\.v1:(?:main|thread:[\w-]{1,128}))$/
const maxBytes = 16 * 1024 * 1024

function filterPreferences(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  return Object.fromEntries(Object.entries(input).filter(
    ([key, value]) => keys.test(key) && typeof value === 'string',
  ))
}

function readPreferences(file: string) {
  try {
    const info = lstatSync(file)
    if (info.isFile() && info.size <= maxBytes) {
      return filterPreferences(JSON.parse(readFileSync(file, 'utf8')))
    }
  } catch { /* First launch or a damaged snapshot. */ }
  return {}
}

export function attachPreferences(contents: WebContents, origin: string, userData: string, agentHome: string) {
  const profile = createHash('sha256').update(resolve(agentHome)).digest('hex')
  const directory = join(userData, 'workbench')
  const file = join(directory, profile + '.json')
  let saved = JSON.stringify(readPreferences(file))
  function save(data: unknown) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    const next = JSON.stringify(filterPreferences(data))
    if (next === saved || Buffer.byteLength(next) > maxBytes) return
    const temp = join(directory, randomUUID() + '.tmp')
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      writeFileSync(temp, next, { mode: 0o600, flag: 'wx' })
      renameSync(temp, file)
      saved = next
    } catch {
      console.warn('Could not save Damiao workbench preferences.')
      try { rmSync(temp, { force: true }) } catch { /* Best effort cleanup. */ }
    }
  }
  contents.ipc.on('damiao:preferences', (event, action: unknown, data: unknown) => {
    const frame = event.senderFrame
    const trusted = event.sender === contents && frame === contents.mainFrame && URL.parse(frame.url)?.origin === origin
    if (trusted && action === 'save') save(data)
    event.returnValue = trusted && action === 'restore' ? { keys: keys.source, values: JSON.parse(saved) } : null
  })
}
