import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, unlinkSync, writeFileSync,
  type Dirent,
} from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import {
  ConflictError, NotFoundError, ValidationError, maxLibraryUploadBytes,
  type AssetAllocation, type AssetAllocationZone, type AssetContentResponse, type AssetDirectoryEntry,
  type AssetListQuery, type AssetListResponse, type AssetRecord, type AssetUpdateInput, type AssetZone, type Message, type MessageId,
} from '@damiao/contracts'
import { Context, Effect, Layer } from 'effect'
import { DaemonConfig } from '../../platform/config.js'
import { agentHomeFence } from '../../platform/agent-home-lock.js'
import { AssetIndex, toAssetRecord, type IndexedAsset } from './index-db.js'
import { AssetManifest, type ManifestEntry } from './manifest.js'
import {
  ARTIFACTS_DIR, INDEX_DB_FILE, LIBRARY_DIR, MANIFEST_FILE, SCRATCH_DIR, assetIdForPath, assetKindFor, dayPrefix,
  ensureAssetDirs, isInside, isMarkdownPath, isTextExtension, mimeTypeFor, monthFolder, realPathOfNearestAncestor,
  resolveAssetsRoot, resolveWithinRoot, sanitizeExtension, sanitizeFilename, slugify, withSuffix,
} from './paths.js'

const BODY_EXCERPT_BYTES = 64 * 1024
const PREVIEW_BYTES = 200 * 1024
const HASH_LIMIT_BYTES = 32 * 1024 * 1024
const BOOKMARK_HEADER_BYTES = 128
const SCRATCH_TTL_DAYS = 7

export interface AllocateAssetInput {
  readonly zone: AssetAllocationZone
  readonly title: string
  readonly filename?: string | undefined
  readonly extension?: string | undefined
  readonly isDirectory?: boolean | undefined
  readonly threadId?: string | null | undefined
  readonly focusId?: string | null | undefined
  readonly messageId?: string | null | undefined
  readonly summary?: string | null | undefined
}

export interface MakeAssetsOptions {
  readonly now?: () => number
  readonly env?: NodeJS.ProcessEnv
  readonly rootDir?: string
  readonly sqliteInMemory?: boolean
  readonly reveal?: (absolutePath: string) => Promise<void>
}

interface DiskEntry {
  readonly relativePath: string
  readonly isDirectory: boolean
}

function revealWithFinder(absolutePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('open', ['-R', absolutePath], { timeout: 10_000 }, (error) => error ? reject(error) : resolve())
  })
}

function firstHeading(text: string): string | null {
  const match = text.match(/^#\s+(.+)$/mu)
  return match ? match[1]!.trim().slice(0, 160) : null
}

function bookmarkTitle(message: Message, uploads: string): string {
  for (const line of message.content.split(/\r?\n/u)) {
    if (dirname(line.trim()) === uploads || /^\s*(?:`{3,}|~{3,})/u.test(line)) continue
    const text = line
      .replace(/!\[[^\]]*\]\([^)]*\)/gu, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/^\s*(?:[>#*+\-]+\s*|\d+[.)]\s+)/u, '')
      .replace(/[#>*`_~]/gu, '')
      .trim()
    if (/[\p{L}\p{N}]/u.test(text)) return [...text].slice(0, 30).join('').trimEnd()
  }
  return `收藏消息 · ${message.createdAt.slice(0, 10)}`
}

function bookmarkHash(messageId: string): string {
  return createHash('sha256').update(messageId).digest('hex')
}

function matchingBookmarkHeader(text: string, messageId: string): string | null {
  const match = /^<!-- (?:damiao|agent-desk):message-bookmark:([a-f0-9]{64}) -->/u.exec(text)
  return match && match[1] === bookmarkHash(messageId) ? match[0] : null
}

function stripBookmarkHeader(text: string, messageId: string | null): string {
  const marker = messageId && matchingBookmarkHeader(text, messageId)
  return marker ? text.slice(marker.length).replace(/^\r?\n\r?\n/u, '') : text
}

/** Trims a byte slice back to the last complete UTF-8 sequence so a cut never produces U+FFFD. */
function utf8Boundary(buffer: Buffer): Buffer {
  for (let back = 0; back < 4 && back < buffer.byteLength; back += 1) {
    const byte = buffer[buffer.byteLength - 1 - back]!
    if (byte < 0x80) return back === 0 ? buffer : buffer.subarray(0, buffer.byteLength - back)
    if (byte >= 0xc0) {
      const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2
      return back + 1 === width ? buffer : buffer.subarray(0, buffer.byteLength - back - 1)
    }
  }
  return buffer
}

/** Reads at most `limit` bytes, so a multi-gigabyte file never lands in memory for a preview. */
function readExcerpt(path: string, limit: number): { readonly text: string; readonly truncated: boolean } {
  const handle = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(limit + 1)
    const read = readSync(handle, buffer, 0, limit + 1, 0)
    const truncated = read > limit
    return { text: utf8Boundary(buffer.subarray(0, Math.min(read, limit))).toString('utf8'), truncated }
  } finally {
    closeSync(handle)
  }
}

export function makeAssets(agentHome: string, options: MakeAssetsOptions = {}) {
  const now = options.now ?? Date.now
  const rootDir = options.rootDir ?? resolveAssetsRoot(agentHome, options.env)
  const libraryRoot = join(rootDir, LIBRARY_DIR)
  const uploads = resolve(agentHome, 'uploads')
  const fence = agentHomeFence(agentHome)
  const commit = <A>(write: () => A) => fence ? fence.commit(write) : write()
  commit(() => ensureAssetDirs(rootDir))
  const manifest = commit(() => new AssetManifest(join(rootDir, MANIFEST_FILE)))
  const index = commit(() => new AssetIndex(options.sqliteInMemory ? ':memory:' : join(agentHome, INDEX_DB_FILE)))
  const reveal = options.reveal ?? revealWithFinder
  let cleanupTimer: ReturnType<typeof setInterval> | undefined

  const absolute = (relativePath: string) => resolveWithinRoot(rootDir, relativePath)
  const stamp = () => new Date(now()).toISOString()

  function listDir(path: string): readonly Dirent[] {
    try {
      return readdirSync(path, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.'))
    } catch {
      return []
    }
  }

  /**
   * `artifacts/` holds month folders of files and bundle dirs; `library/` holds files and one user
   * folder level. Symlinks are skipped so nothing outside the root can be pulled into the index.
   */
  function walkDisk(): readonly DiskEntry[] {
    const found: DiskEntry[] = []
    for (const month of listDir(join(rootDir, ARTIFACTS_DIR))) {
      const monthPath = `${ARTIFACTS_DIR}/${month.name}`
      if (month.isSymbolicLink()) continue
      if (month.isFile()) { found.push({ relativePath: monthPath, isDirectory: false }); continue }
      if (!month.isDirectory()) continue
      for (const entry of listDir(join(rootDir, monthPath))) {
        if (entry.isSymbolicLink()) continue
        if (entry.isFile() || entry.isDirectory()) {
          found.push({ relativePath: `${monthPath}/${entry.name}`, isDirectory: entry.isDirectory() })
        }
      }
    }
    for (const entry of listDir(join(rootDir, LIBRARY_DIR))) {
      const entryPath = `${LIBRARY_DIR}/${entry.name}`
      if (entry.isSymbolicLink()) continue
      if (entry.isFile()) { found.push({ relativePath: entryPath, isDirectory: false }); continue }
      if (!entry.isDirectory()) continue
      for (const child of listDir(join(rootDir, entryPath))) {
        if (child.isFile() && !child.isSymbolicLink()) found.push({ relativePath: `${entryPath}/${child.name}`, isDirectory: false })
      }
    }
    return found
  }

  function bundleFiles(relativePath: string): readonly string[] {
    return listDir(absolute(relativePath)).filter((entry) => entry.isFile()).map((entry) => entry.name)
  }

  /** Cheap stat-only shape used to skip re-reading files that have not moved since the last sync. */
  function shapeOf(relativePath: string, isDirectory: boolean) {
    const path = absolute(relativePath)
    let info: ReturnType<typeof statSync>
    try {
      info = statSync(path)
    } catch {
      return { onDisk: false, bytes: 0, mtimeMs: 0, fileCount: 0 }
    }
    if (!isDirectory && !info.isDirectory()) {
      return { onDisk: true, bytes: info.size, mtimeMs: Math.round(info.mtimeMs), fileCount: 0 }
    }
    const files = bundleFiles(relativePath)
    const bytes = files.reduce((total, name) => {
      try { return total + statSync(join(path, name)).size } catch { return total }
    }, 0)
    return { onDisk: true, bytes, mtimeMs: Math.round(info.mtimeMs), fileCount: files.length }
  }

  function contentOf(relativePath: string, isDirectory: boolean, bookmarkMessageId: string | null) {
    const path = absolute(relativePath)
    if (isDirectory) {
      let body = ''
      let heading: string | null = null
      for (const name of bundleFiles(relativePath)) {
        if (!isMarkdownPath(name) || body.length >= BODY_EXCERPT_BYTES) continue
        const { text } = readExcerpt(join(path, name), BODY_EXCERPT_BYTES - body.length)
        heading ??= firstHeading(text)
        body += `${name}\n${text}\n`
      }
      return { sha256: null, body, heading }
    }
    let buffer: Buffer | null = null
    try {
      buffer = statSync(path).size <= HASH_LIMIT_BYTES ? readFileSync(path) : null
    } catch {
      return { sha256: null, body: '', heading: null }
    }
    const body = buffer && isTextExtension(relativePath)
      ? stripBookmarkHeader((bookmarkMessageId ? buffer : buffer.subarray(0, BODY_EXCERPT_BYTES)).toString('utf8'), bookmarkMessageId)
      : ''
    return {
      sha256: buffer ? createHash('sha256').update(buffer).digest('hex') : null,
      body,
      heading: isMarkdownPath(relativePath) ? firstHeading(body) : null,
    }
  }

  function zoneOf(relativePath: string): AssetZone {
    return relativePath.startsWith(`${LIBRARY_DIR}/`) ? 'library' : 'artifact'
  }

  function writeEntry(entry: ManifestEntry): void {
    manifest.append(entry)
    manifest.compactIfNeeded()
  }

  function matchesSemantics(existing: IndexedAsset, semantics: ManifestEntry | null): boolean {
    if (!semantics) return true
    return existing.title === (semantics.title.trim() || existing.title) && existing.status === semantics.status
      && existing.inLibrary === semantics.inLibrary && existing.summary === semantics.summary
      && existing.threadId === semantics.threadId && existing.focusId === semantics.focusId
      && existing.messageId === semantics.messageId
      && existing.updatedAt >= semantics.at
  }

  function refresh(relativePath: string, isDirectory: boolean, semantics: ManifestEntry | null): void {
    const id = assetIdForPath(relativePath)
    const existing = index.get(id)
    const shape = shapeOf(relativePath, isDirectory)
    if (existing && existing.onDisk === shape.onDisk && existing.mtimeMs === shape.mtimeMs
      && existing.bytes === shape.bytes && existing.fileCount === shape.fileCount && matchesSemantics(existing, semantics)) return
    const { sha256, body, heading } = contentOf(relativePath, isDirectory, semantics?.messageBookmark ? semantics.messageId : null)
    const createdAt = semantics?.createdAt ?? existing?.createdAt ?? stamp()
    const freshAt = Math.max(shape.mtimeMs, Date.parse(semantics?.at ?? createdAt), Date.parse(createdAt))
    index.upsert({
      id,
      relativePath,
      zone: semantics?.zone ?? zoneOf(relativePath),
      kind: assetKindFor(relativePath, isDirectory),
      title: semantics?.title.trim() || heading || basename(relativePath, extname(relativePath)).replace(/^\d{4}-\d{2}-\d{2}-/, ''),
      status: semantics?.status ?? existing?.status ?? 'active',
      inLibrary: semantics?.inLibrary ?? existing?.inLibrary ?? zoneOf(relativePath) === 'library',
      summary: semantics?.summary ?? existing?.summary ?? null,
      mimeType: mimeTypeFor(relativePath, isDirectory),
      bytes: shape.bytes,
      sha256,
      threadId: semantics?.threadId ?? existing?.threadId ?? null,
      focusId: semantics?.focusId ?? existing?.focusId ?? null,
      messageId: semantics?.messageId ?? existing?.messageId ?? null,
      isDirectory,
      fileCount: shape.fileCount,
      mtimeMs: shape.mtimeMs,
      onDisk: shape.onDisk,
      createdAt,
      updatedAt: new Date(freshAt).toISOString(),
    }, body)
  }

  /** Reconciles manifest semantics and disk reality into the derived index; safe to call before every read. */
  function sync(): void {
    if (fence?.signal.aborted) return
    commit(syncIndex)
  }

  function syncIndex(): void {
    const entries = manifest.read()
    const semanticsByPath = new Map<string, ManifestEntry>()
    for (const entry of entries.values()) semanticsByPath.set(entry.path, entry)
    const indexed = new Set<string>()
    /** One unreadable or out-of-bounds entry is dropped from the index, never allowed to fail the sweep. */
    const visit = (relativePath: string, isDirectory: boolean, semantics: ManifestEntry | null) => {
      try {
        const replacedBookmark = semantics?.messageBookmark && !bookmarkFile(semantics)?.exists
        if (replacedBookmark) {
          const previous = index.byPath(relativePath)
          if (previous?.messageId) index.remove(previous.id)
        }
        refresh(relativePath, isDirectory, replacedBookmark ? null : semantics)
        indexed.add(relativePath)
      } catch (error) {
        console.warn(`[assets] 跳过无法索引的资产 ${relativePath}:`, error)
      }
    }
    const onDisk = walkDisk()
    for (const { relativePath, isDirectory } of onDisk) visit(relativePath, isDirectory, semanticsByPath.get(relativePath) ?? null)
    const walked = new Set(onDisk.map((entry) => entry.relativePath))
    for (const entry of semanticsByPath.values()) {
      if (!walked.has(entry.path) && !entry.messageBookmark) visit(entry.path, entry.isDirectory, entry)
    }
    for (const asset of index.all()) {
      if (!indexed.has(asset.relativePath)) index.remove(asset.id)
    }
  }

  function record(asset: IndexedAsset): AssetRecord {
    return toAssetRecord(asset, absolute(asset.relativePath))
  }

  function requireAsset(id: string): IndexedAsset {
    const asset = index.get(id)
    if (!asset) throw new NotFoundError({ message: '找不到这份资产' })
    return asset
  }

  function taken(relativePath: string, manifestPaths: ReadonlySet<string>): boolean {
    return manifestPaths.has(relativePath)
      || lstatSync(join(rootDir, relativePath), { throwIfNoEntry: false }) !== undefined
      || index.byPath(relativePath) !== undefined
  }

  function availablePath(base: string, isDirectory: boolean, manifestPaths: ReadonlySet<string>): string {
    let relativePath = base
    for (let attempt = 2; taken(relativePath, manifestPaths); attempt += 1) {
      if (attempt > 200) throw new ValidationError({ message: '同名产出太多了，请换一个标题' })
      relativePath = withSuffix(base, attempt, isDirectory)
    }
    return relativePath
  }

  function allocate(input: AllocateAssetInput): AssetAllocation {
    const title = input.title.trim()
    if (!title) throw new ValidationError({ message: '请给产出写一个人话标题' })
    const slug = slugify(title)
    const given = input.filename ? sanitizeFilename(input.filename) : null
    const isDirectory = input.isDirectory === true
    const extension = isDirectory ? null : (sanitizeExtension(input.extension) ?? given?.extension ?? 'md')
    const date = new Date(now())
    const manifestPaths = new Set([...manifest.read().values()].map((entry) => entry.path))
    const suffix = extension ? `.${extension}` : ''

    let base: string
    if (input.zone === 'scratch') {
      const folder = `${SCRATCH_DIR}/${slug}`
      base = isDirectory ? folder : `${folder}/${given?.base || slug}${suffix}`
    } else if (input.zone === 'library') {
      const folder = given?.folder ? `${LIBRARY_DIR}/${given.folder}` : LIBRARY_DIR
      base = `${folder}/${given?.base || slug}${suffix}`
    } else {
      base = `${ARTIFACTS_DIR}/${monthFolder(date)}/${dayPrefix(date)}-${slug}${suffix}`
    }

    const relativePath = availablePath(base, isDirectory, manifestPaths)
    const path = absolute(relativePath)
    mkdirSync(isDirectory ? path : dirname(path), { recursive: true, mode: 0o700 })

    if (input.zone === 'scratch') return { id: null, path, relativePath, zone: 'scratch' }

    const at = stamp()
    const id = assetIdForPath(relativePath)
    const entry: ManifestEntry = {
      id,
      path: relativePath,
      zone: input.zone,
      title,
      status: 'active',
      inLibrary: input.zone === 'library',
      isDirectory,
      summary: input.summary?.trim() || null,
      threadId: input.threadId ?? null,
      focusId: input.focusId ?? null,
      messageId: input.messageId ?? null,
      aliases: [],
      createdAt: at,
      at,
    }
    writeEntry(entry)
    refresh(relativePath, isDirectory, entry)
    return { id, path, relativePath, zone: input.zone }
  }

  function list(query: AssetListQuery): AssetListResponse {
    sync()
    const { items, total } = index.query(query)
    return { items: items.map(record), total, rootDir }
  }

  function semanticsFor(asset: IndexedAsset): ManifestEntry {
    const existing = manifest.read().get(asset.id)
    if (existing && (!existing.messageBookmark || asset.messageId)) return existing
    return {
      id: asset.id, path: asset.relativePath, zone: asset.zone, title: asset.title, status: asset.status,
      inLibrary: asset.inLibrary, isDirectory: asset.isDirectory, summary: asset.summary, threadId: asset.threadId,
      focusId: asset.focusId, messageId: asset.messageId, aliases: [], createdAt: asset.createdAt, at: asset.createdAt,
    }
  }

  function update(id: string, patch: AssetUpdateInput): AssetRecord {
    const asset = requireAsset(id)
    const current = semanticsFor(asset)
    const next: ManifestEntry = {
      ...current,
      title: patch.title?.trim() || current.title,
      inLibrary: patch.inLibrary ?? current.inLibrary,
      status: patch.status ?? current.status,
      at: stamp(),
    }
    writeEntry(next)
    refresh(asset.relativePath, asset.isDirectory, next)
    return record(requireAsset(id))
  }

  function content(id: string): AssetContentResponse {
    const asset = requireAsset(id)
    const path = absolute(asset.relativePath)
    if (!existsSync(path)) throw new NotFoundError({ message: '这份资产还没有落盘' })
    if (asset.isDirectory) {
      const entries: AssetDirectoryEntry[] = listDir(path).map((entry) => {
        const childPath = join(path, entry.name)
        let bytes = 0
        try { bytes = entry.isFile() ? statSync(childPath).size : 0 } catch { bytes = 0 }
        return { name: entry.name, relativePath: `${asset.relativePath}/${entry.name}`, bytes, isDirectory: entry.isDirectory() }
      })
      return { asset: record(asset), contentType: 'directory', entries }
    }
    if (asset.kind === 'image') return { asset: record(asset), contentType: 'image' }
    if (!isTextExtension(asset.relativePath)) return { asset: record(asset), contentType: 'binary' }
    const { text, truncated } = readExcerpt(path, PREVIEW_BYTES)
    return {
      asset: record(asset),
      contentType: isMarkdownPath(asset.relativePath) ? 'markdown' : 'text',
      textContent: stripBookmarkHeader(text, asset.zone === 'library' ? asset.messageId : null),
      truncated,
    }
  }

  /** Metadata only: the route streams the file so a large asset never lands in the daemon's heap. */
  function raw(id: string, entryName?: string): { readonly absolutePath: string; readonly mimeType: string; readonly size: number } {
    const asset = requireAsset(id)
    const path = absolute(asset.relativePath)
    if (asset.isDirectory) {
      const trimmed = entryName?.trim()
      if (!trimmed) throw new ValidationError({ message: '成组产出请逐个文件读取' })
      if (trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
        throw new ValidationError({ message: '无效的子文件名' })
      }
      if (!existsSync(path)) throw new NotFoundError({ message: '这份资产还没有落盘' })
      const realDir = realPathOfNearestAncestor(path)
      const childPath = join(realDir, trimmed)
      if (!existsSync(childPath)) throw new NotFoundError({ message: '找不到对应的子文件' })
      const realChild = realPathOfNearestAncestor(childPath)
      if (realChild === realDir || !isInside(realDir, realChild)) {
        throw new ValidationError({ message: '子文件路径越界' })
      }
      const info = statSync(realChild)
      if (!info.isFile()) throw new ValidationError({ message: '只能直接读取普通文件' })
      return { absolutePath: realChild, mimeType: mimeTypeFor(trimmed, false), size: info.size }
    }
    if (!existsSync(path)) throw new NotFoundError({ message: '这份资产还没有落盘' })
    return { absolutePath: path, mimeType: asset.mimeType, size: statSync(path).size }
  }

  function addLibraryFile(input: { readonly filename: string; readonly contentBase64: string; readonly title?: string | undefined }): AssetRecord {
    // `Buffer.from` silently drops invalid characters, which would store a corrupted file as if it uploaded fine.
    const encoded = input.contentBase64.trim()
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      throw new ValidationError({ message: '上传内容不是合法的 base64' })
    }
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.byteLength === 0) throw new ValidationError({ message: '上传内容为空' })
    if (bytes.byteLength > maxLibraryUploadBytes) throw new ValidationError({ message: '单个资料不能超过 20 MB' })
    const title = input.title?.trim() || basename(input.filename).replace(extname(input.filename), '')
    const allocation = allocate({ zone: 'library', title, filename: input.filename, summary: null })
    writeFileSync(allocation.path, bytes, { mode: 0o600 })
    refresh(allocation.relativePath, false, manifest.read().get(allocation.id!) ?? null)
    return record(requireAsset(allocation.id!))
  }

  function bookmarkFile(entry: ManifestEntry) {
    if (!entry.messageBookmark || !entry.messageId || entry.zone !== 'library' || entry.isDirectory
      || entry.path !== `${LIBRARY_DIR}/${basename(entry.path)}` || !entry.path.endsWith('.md')
      || entry.id !== assetIdForPath(entry.path)
      || !lstatSync(libraryRoot, { throwIfNoEntry: false })?.isDirectory()) return null
    const path = join(libraryRoot, basename(entry.path))
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return { path, exists: false }
    if (!info.isFile()) return null
    // The Library path may have been reused by a file the user saved independently.
    try {
      return matchingBookmarkHeader(readExcerpt(path, BOOKMARK_HEADER_BYTES).text, entry.messageId)
        ? { path, exists: true }
        : null
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { path, exists: false } : null
    }
  }

  function messageBookmarkIds(): MessageId[] {
    const ids: MessageId[] = []
    for (const entry of manifest.read().values()) {
      if (entry.status !== 'active' || !entry.inLibrary || !entry.messageId) continue
      if (bookmarkFile(entry)?.exists) {
        ids.push(entry.messageId as MessageId)
      }
    }
    return ids
  }

  function bookmarkMessage(message: Message, threadTitle: string | null): AssetRecord {
    if (!lstatSync(libraryRoot, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ConflictError({ message: '消息收藏路径不可用' })
    }
    const entries = manifest.read()
    let entry = [...entries.values()].find((item) => item.messageBookmark && item.messageId === message.id)
    let file = entry && bookmarkFile(entry)
    if (!entry || !file) {
      if (entry) {
        forgetBookmark(entry)
        entries.delete(entry.id)
      }
      const at = stamp()
      const title = bookmarkTitle(message, uploads)
      const key = bookmarkHash(message.id).slice(0, 12)
      const manifestPaths = new Set([...entries.values()].map((item) => item.path))
      const path = availablePath(`${LIBRARY_DIR}/${slugify(title)}-${key}.md`, false, manifestPaths)
      entry = {
        id: assetIdForPath(path), path, zone: 'library', title, status: 'active', inLibrary: true,
        isDirectory: false, summary: null, threadId: message.threadId, focusId: null, messageId: message.id,
        messageBookmark: true, aliases: [], createdAt: at, at,
      }
      file = bookmarkFile(entry)
      if (!file) throw new ConflictError({ message: '消息收藏路径不可用' })
      // Persist the reservation first so a retry can complete the same save.
      manifest.append(entry)
    }

    if (!file.exists) {
      const role = message.role === 'user' ? '用户' : '助手'
      const source = (threadTitle?.trim() || (message.threadId ? '旁聊' : '主对话'))
        .replace(/\s+/gu, ' ').replace(/[\\`*_{}\[\]()<>!]/gu, '\\$&')
      const markdown = `<!-- damiao:message-bookmark:${bookmarkHash(message.id)} -->\n\n- 角色：${role}\n- 来源会话：${source}\n- 时间：${message.createdAt}\n\n${message.content}`
      const temporary = join(libraryRoot, `.${randomUUID()}.tmp`)
      try {
        writeFileSync(temporary, markdown, { mode: 0o600, flag: 'wx' })
        try {
          linkSync(temporary, file.path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          if (!bookmarkFile(entry)?.exists) {
            forgetBookmark(entry)
            throw new ConflictError({ message: '消息收藏路径不可用' })
          }
        }
      } finally {
        rmSync(temporary, { force: true })
      }
    }
    if (entry.status !== 'active' || !entry.inLibrary) {
      entry = { ...entry, status: 'active', inLibrary: true, at: stamp() }
      writeEntry(entry)
    }
    refresh(entry.path, false, entry)
    return record(requireAsset(entry.id))
  }

  function forgetBookmark(entry: ManifestEntry): void {
    index.remove(entry.id)
    manifest.remove(entry.id)
  }

  function removeMessageBookmark(messageId: MessageId): null {
    const entry = [...manifest.read().values()].find((item) => item.messageBookmark && item.messageId === messageId)
    if (!entry) return null
    const file = bookmarkFile(entry)
    if (!file) throw new ConflictError({ message: '消息收藏路径不可用' })
    if (file.exists) {
      try {
        unlinkSync(file.path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    forgetBookmark(entry)
    return null
  }

  function protectedPaths(): readonly string[] {
    return [join(rootDir, LIBRARY_DIR), ...index.protectedPaths().map((relativePath) => join(rootDir, relativePath))]
  }

  /** Library items and promoted artifacts are the user's; the agent may add new versions but never overwrite these. */
  function isProtectedLibraryPath(target: string): boolean {
    const resolved = realPathOfNearestAncestor(target)
    if (!isInside(rootDir, resolved)) return false
    return protectedPaths().some((guarded) => isInside(guarded, resolved))
  }

  /** Removes stale `scratch/` entries only; artifacts, library, memory and uploads are never touched. */
  function cleanupExpiredScratch(at: number = now(), ttlDays = SCRATCH_TTL_DAYS): readonly string[] {
    const cutoff = at - ttlDays * 24 * 60 * 60 * 1000
    const removed: string[] = []
    const scratchRoot = join(rootDir, SCRATCH_DIR)
    for (const entry of listDir(scratchRoot)) {
      const path = join(scratchRoot, entry.name)
      try {
        if (newestMtime(path) > cutoff) continue
        rmSync(path, { recursive: true, force: true })
        removed.push(`${SCRATCH_DIR}/${entry.name}`)
      } catch {
        // A locked or already removed scratch entry must never break startup.
      }
    }
    return removed
  }

  function newestMtime(path: string): number {
    const info = statSync(path)
    if (!info.isDirectory()) return info.mtimeMs
    let newest = info.mtimeMs
    for (const entry of listDir(path)) {
      try { newest = Math.max(newest, newestMtime(join(path, entry.name))) } catch { /* unreadable child */ }
    }
    return newest
  }

  return {
    rootDir,
    indexPath: index.location,
    manifestPath: join(rootDir, MANIFEST_FILE),
    allocate: (input: AllocateAssetInput) => commit(() => allocate(input)),
    list,
    search: (q: string, filters: Omit<AssetListQuery, 'q'> = {}) => list({ ...filters, q }),
    get: (id: string) => {
      sync()
      return record(requireAsset(id))
    },
    content: (id: string) => {
      sync()
      return content(id)
    },
    raw: (id: string, entryName?: string) => {
      sync()
      return raw(id, entryName)
    },
    update: (...args: Parameters<typeof update>) => commit(() => update(...args)),
    addLibraryFile: (...args: Parameters<typeof addLibraryFile>) => commit(() => addLibraryFile(...args)),
    messageBookmarkIds,
    bookmarkMessage: (...args: Parameters<typeof bookmarkMessage>) => commit(() => bookmarkMessage(...args)),
    removeMessageBookmark: (...args: Parameters<typeof removeMessageBookmark>) => commit(() => removeMessageBookmark(...args)),
    protectedPaths,
    isProtectedLibraryPath,
    cleanupExpiredScratch: (...args: Parameters<typeof cleanupExpiredScratch>) => commit(() => cleanupExpiredScratch(...args)),
    sync,
    reindex: () => commit(() => {
      index.clear()
      sync()
      return index.query({ limit: 1 }).total
    }),
    async revealInFinder(id: string) {
      const asset = requireAsset(id)
      const path = absolute(asset.relativePath)
      if (!existsSync(path)) throw new NotFoundError({ message: '这份资产还没有落盘' })
      await reveal(path)
      return { revealed: true, path }
    },
    start() {
      sync()
      commit(cleanupExpiredScratch)
      cleanupTimer ??= setInterval(() => {
        try { commit(cleanupExpiredScratch) } catch (error) { console.error(error) }
      }, 24 * 60 * 60 * 1000)
      cleanupTimer.unref?.()
    },
    stopWriting() {
      if (cleanupTimer) clearInterval(cleanupTimer)
      cleanupTimer = undefined
    },
    stop() {
      if (cleanupTimer) clearInterval(cleanupTimer)
      cleanupTimer = undefined
      index.close()
    },
  }
}

export type Assets = ReturnType<typeof makeAssets>

export class AssetsService extends Context.Service<AssetsService, Assets>()('@damiao/daemon/AssetsService') {
  static readonly layer = Layer.effect(this, Effect.gen(function* () {
    const { directory, assetsDirectory, sqliteInMemory } = yield* DaemonConfig
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        const service = makeAssets(directory, { rootDir: assetsDirectory, sqliteInMemory })
        agentHomeFence(directory)?.signal.addEventListener('abort', service.stopWriting, { once: true })
        return service
      }),
      (service) => Effect.sync(() => {
        agentHomeFence(directory)?.signal.removeEventListener('abort', service.stopWriting)
        service.stop()
      }),
    )
  }))
}
