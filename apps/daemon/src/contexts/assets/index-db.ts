import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import type { AssetId, AssetKind, AssetListQuery, AssetRecord, AssetStatus, AssetZone } from '@damiao/contracts'

/** Bumping this wipes and rebuilds the index; it is pure derived data, never migrated. */
export const ASSET_INDEX_VERSION = 2

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE assets (
  id            TEXT PRIMARY KEY,
  relative_path TEXT NOT NULL UNIQUE,
  zone          TEXT NOT NULL CHECK (zone IN ('artifact', 'library')),
  kind          TEXT NOT NULL,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  in_library    INTEGER NOT NULL DEFAULT 0,
  summary       TEXT,
  mime_type     TEXT NOT NULL,
  bytes         INTEGER NOT NULL DEFAULT 0,
  sha256        TEXT,
  thread_id     TEXT,
  focus_id      TEXT,
  message_id    TEXT,
  is_directory  INTEGER NOT NULL DEFAULT 0,
  file_count    INTEGER NOT NULL DEFAULT 0,
  mtime_ms      INTEGER NOT NULL DEFAULT 0,
  on_disk       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX assets_recent ON assets(status, updated_at DESC);
CREATE INDEX assets_zone ON assets(zone, in_library);
CREATE VIRTUAL TABLE assets_fts USING fts5(title, summary, body, relative_path, tokenize = 'trigram');
`

export interface IndexedAsset {
  readonly id: AssetId
  readonly relativePath: string
  readonly zone: AssetZone
  readonly kind: AssetKind
  readonly title: string
  readonly status: AssetStatus
  readonly inLibrary: boolean
  readonly summary: string | null
  readonly mimeType: string
  readonly bytes: number
  readonly sha256: string | null
  readonly threadId: string | null
  readonly focusId: string | null
  readonly messageId: string | null
  readonly isDirectory: boolean
  readonly fileCount: number
  readonly mtimeMs: number
  readonly onDisk: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

interface Row {
  id: string
  relative_path: string
  zone: AssetZone
  kind: AssetKind
  title: string
  status: AssetStatus
  in_library: number
  summary: string | null
  mime_type: string
  bytes: number
  sha256: string | null
  thread_id: string | null
  focus_id: string | null
  message_id: string | null
  is_directory: number
  file_count: number
  mtime_ms: number
  on_disk: number
  created_at: string
  updated_at: string
}

function toIndexed(row: Row): IndexedAsset {
  return {
    id: row.id as AssetId,
    relativePath: row.relative_path,
    zone: row.zone,
    kind: row.kind,
    title: row.title,
    status: row.status,
    inLibrary: row.in_library === 1,
    summary: row.summary,
    mimeType: row.mime_type,
    bytes: row.bytes,
    sha256: row.sha256,
    threadId: row.thread_id,
    focusId: row.focus_id,
    messageId: row.message_id,
    isDirectory: row.is_directory === 1,
    fileCount: row.file_count,
    mtimeMs: row.mtime_ms,
    onDisk: row.on_disk === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function createSchema(db: Database.Database): void {
  if (db.memory) db.pragma('temp_store = MEMORY')
  else db.pragma('journal_mode = WAL')
  db.exec(SCHEMA)
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(ASSET_INDEX_VERSION))
}

/** Opens the derived index, recreating it from scratch when missing, corrupted or outdated. */
export function openAssetIndexDb(path: string): Database.Database {
  if (path === ':memory:') {
    const db = new Database(path)
    try {
      createSchema(db)
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const open = () => new Database(path)
  // A file so broken that opening it throws is still only derived data worth deleting.
  let db: Database.Database | null = null
  try {
    db = open()
    const version = db.prepare<[], { value: string }>(`SELECT value FROM meta WHERE key = 'schema_version'`).get()
    if (version?.value === String(ASSET_INDEX_VERSION)) {
      db.pragma('journal_mode = WAL')
      db.prepare('SELECT 1 FROM assets LIMIT 1').get()
      db.prepare(`SELECT 1 FROM assets_fts WHERE assets_fts MATCH 'zzz' LIMIT 1`).get()
      return db
    }
  } catch {
    // Corrupted or foreign database: fall through and rebuild it.
  }
  try { db?.close() } catch { /* already unusable */ }
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true, recursive: true })
  db = open()
  createSchema(db)
  return db
}

export class AssetIndex {
  readonly db: Database.Database

  constructor(private readonly path: string) {
    this.db = openAssetIndexDb(path)
  }

  /** Drops every row so the next sync rebuilds from disk plus the manifest. */
  clear(): void {
    this.db.exec('DELETE FROM assets_fts; DELETE FROM assets;')
  }

  upsert(asset: IndexedAsset, body: string): void {
    const existing = this.db.prepare<[string], { rowid: number }>('SELECT rowid FROM assets WHERE id = ?').get(asset.id)
    const values = [
      asset.relativePath, asset.zone, asset.kind, asset.title, asset.status, asset.inLibrary ? 1 : 0, asset.summary,
      asset.mimeType, asset.bytes, asset.sha256, asset.threadId, asset.focusId, asset.messageId,
      asset.isDirectory ? 1 : 0, asset.fileCount, asset.mtimeMs, asset.onDisk ? 1 : 0, asset.updatedAt,
    ] as const
    let rowid: number
    if (existing) {
      this.db.prepare(`UPDATE assets SET relative_path = ?, zone = ?, kind = ?, title = ?, status = ?, in_library = ?, summary = ?,
        mime_type = ?, bytes = ?, sha256 = ?, thread_id = ?, focus_id = ?, message_id = ?, is_directory = ?, file_count = ?,
        mtime_ms = ?, on_disk = ?, updated_at = ? WHERE id = ?`).run(...values, asset.id)
      rowid = existing.rowid
      this.db.prepare('DELETE FROM assets_fts WHERE rowid = ?').run(rowid)
    } else {
      const inserted = this.db.prepare(`INSERT INTO assets (relative_path, zone, kind, title, status, in_library, summary,
        mime_type, bytes, sha256, thread_id, focus_id, message_id, is_directory, file_count, mtime_ms, on_disk, updated_at,
        id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...values, asset.id, asset.createdAt)
      rowid = Number(inserted.lastInsertRowid)
    }
    this.db.prepare('INSERT INTO assets_fts (rowid, title, summary, body, relative_path) VALUES (?, ?, ?, ?, ?)')
      .run(rowid, asset.title, asset.summary ?? '', body, asset.relativePath)
  }

  remove(id: AssetId): void {
    const row = this.db.prepare<[string], { rowid: number }>('SELECT rowid FROM assets WHERE id = ?').get(id)
    if (!row) return
    this.db.prepare('DELETE FROM assets_fts WHERE rowid = ?').run(row.rowid)
    this.db.prepare('DELETE FROM assets WHERE id = ?').run(id)
  }

  get(id: string): IndexedAsset | undefined {
    const row = this.db.prepare<[string], Row>('SELECT * FROM assets WHERE id = ?').get(id)
    return row ? toIndexed(row) : undefined
  }

  byPath(relativePath: string): IndexedAsset | undefined {
    const row = this.db.prepare<[string], Row>('SELECT * FROM assets WHERE relative_path = ?').get(relativePath)
    return row ? toIndexed(row) : undefined
  }

  all(): readonly IndexedAsset[] {
    return this.db.prepare<[], Row>('SELECT * FROM assets').all().map(toIndexed)
  }

  protectedPaths(): readonly string[] {
    return this.db.prepare<[], { relative_path: string }>(
      `SELECT relative_path FROM assets WHERE in_library = 1 OR zone = 'library'`,
    ).all().map((row) => row.relative_path)
  }

  query(filters: AssetListQuery): { readonly items: readonly IndexedAsset[]; readonly total: number } {
    const where: string[] = ['assets.on_disk = 1']
    const params: unknown[] = []
    const scope = filters.scope ?? 'all'
    if (scope === 'archived') where.push(`assets.status = 'archived'`)
    else where.push(`assets.status = 'active'`)
    if (scope === 'library') where.push(`(assets.zone = 'library' OR assets.in_library = 1)`)
    if (scope === 'artifacts') where.push(`assets.zone = 'artifact' AND assets.in_library = 0`)
    if (filters.zone) { where.push('assets.zone = ?'); params.push(filters.zone) }
    if (filters.kind) { where.push('assets.kind = ?'); params.push(filters.kind) }
    if (filters.threadId) { where.push('assets.thread_id = ?'); params.push(filters.threadId) }
    if (filters.focusId) { where.push('assets.focus_id = ?'); params.push(filters.focusId) }

    const term = filters.q?.trim() ?? ''
    let from = 'assets'
    if (term.length >= 3) {
      from = 'assets JOIN assets_fts ON assets_fts.rowid = assets.rowid'
      where.push('assets_fts MATCH ?')
      params.push(`"${term.replace(/"/g, '""')}"`)
    } else if (term.length > 0) {
      // The trigram tokenizer cannot match 1-2 character terms; fall back to a plain substring scan.
      where.push('(assets.title LIKE ? ESCAPE \'\\\' OR assets.relative_path LIKE ? ESCAPE \'\\\' OR IFNULL(assets.summary, \'\') LIKE ? ESCAPE \'\\\')')
      const like = `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
      params.push(like, like, like)
    }
    const clause = `FROM ${from} WHERE ${where.join(' AND ')}`
    const total = this.db.prepare<unknown[], { count: number }>(`SELECT COUNT(*) AS count ${clause}`).get(...params)!.count
    const items = this.db.prepare<unknown[], Row>(
      `SELECT assets.* ${clause} ORDER BY assets.updated_at DESC, assets.relative_path LIMIT ?`,
    ).all(...params, filters.limit ?? 50).map(toIndexed)
    return { items, total }
  }

  close(): void {
    try { this.db.close() } catch { /* already closed */ }
  }

  get location(): string {
    return this.path
  }
}

export function toAssetRecord(asset: IndexedAsset, absolutePath: string): AssetRecord {
  const { mtimeMs: _mtimeMs, onDisk: _onDisk, ...rest } = asset
  return { ...rest, absolutePath }
}
