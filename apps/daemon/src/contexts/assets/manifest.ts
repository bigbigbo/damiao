import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type { AssetId, AssetStatus, AssetZone } from '@damiao/contracts'

/** One authoritative semantic record; the last line for an id wins. */
export interface ManifestEntry {
  readonly id: AssetId
  readonly path: string
  readonly zone: AssetZone
  readonly title: string
  readonly status: AssetStatus
  readonly inLibrary: boolean
  readonly isDirectory: boolean
  readonly summary: string | null
  readonly threadId: string | null
  readonly focusId: string | null
  readonly messageId: string | null
  readonly messageBookmark?: true
  readonly aliases: readonly string[]
  readonly createdAt: string
  readonly at: string
}

/**
 * A hand-edited or corrupted line must never be able to point the index outside the assets root,
 * so the ledger only accepts canonical `artifacts/` and `library/` relative paths.
 */
export function isCanonicalAssetPath(path: unknown): path is string {
  return typeof path === 'string'
    && (path.startsWith('artifacts/') || path.startsWith('library/'))
    && !path.includes('\0') && !path.includes('\\')
    && !isAbsolute(path)
    && path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

function isEntry(value: unknown): value is ManifestEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry.id === 'string' && entry.id.length > 0
    && isCanonicalAssetPath(entry.path)
    && (entry.zone === 'artifact' || entry.zone === 'library')
}

function normalize(raw: ManifestEntry): ManifestEntry {
  return {
    id: raw.id,
    path: raw.path,
    zone: raw.zone,
    title: typeof raw.title === 'string' ? raw.title : '',
    status: raw.status === 'archived' ? 'archived' : 'active',
    inLibrary: raw.inLibrary === true,
    isDirectory: raw.isDirectory === true,
    summary: typeof raw.summary === 'string' ? raw.summary : null,
    threadId: typeof raw.threadId === 'string' ? raw.threadId : null,
    focusId: typeof raw.focusId === 'string' ? raw.focusId : null,
    messageId: typeof raw.messageId === 'string' ? raw.messageId : null,
    ...(raw.messageBookmark === true ? { messageBookmark: true } : {}),
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((alias): alias is string => typeof alias === 'string') : [],
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : raw.at,
    at: typeof raw.at === 'string' ? raw.at : new Date(0).toISOString(),
  }
}

/** Append-only JSONL log that survives an index wipe; compacted once it grows past 3x the live set. */
export class AssetManifest {
  private lines = 0

  constructor(private readonly path: string) {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
  }

  read(): Map<AssetId, ManifestEntry> {
    const entries = new Map<AssetId, ManifestEntry>()
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.lines = 0
      return entries
    }
    let count = 0
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      count += 1
      try {
        const parsed: unknown = JSON.parse(line)
        if (isEntry(parsed)) entries.set(parsed.id, normalize(parsed))
      } catch {
        // A half-written or hand-edited line never blocks the rest of the ledger.
      }
    }
    this.lines = count
    return entries
  }

  append(entry: ManifestEntry): void {
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    this.lines += 1
  }

  remove(id: AssetId): void {
    const entries = this.read()
    if (entries.delete(id)) this.replace(entries)
  }

  /** Rewrites the log atomically when it holds more than 3 lines per live asset. */
  compactIfNeeded(): boolean {
    const entries = this.read()
    if (this.lines <= Math.max(entries.size * 3, 32)) return false
    this.replace(entries)
    return true
  }

  private replace(entries: ReadonlyMap<AssetId, ManifestEntry>): void {
    const temp = `${this.path}.tmp`
    writeFileSync(temp, [...entries.values()].map((entry) => `${JSON.stringify(entry)}\n`).join(''), { mode: 0o600 })
    renameSync(temp, this.path)
    this.lines = entries.size
  }
}
