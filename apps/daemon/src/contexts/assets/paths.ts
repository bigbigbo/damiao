import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AssetId, AssetKind } from '@damiao/contracts'

export const ARTIFACTS_DIR = 'artifacts'
export const LIBRARY_DIR = 'library'
export const SCRATCH_DIR = 'scratch'
export const STATE_DIR = '.damiao'
export const MANIFEST_FILE = join(STATE_DIR, 'manifest.jsonl')
export const INDEX_DB_FILE = 'assets-index.db'

/**
 * Assets live in the Agent Home by default. `DAMIAO_ASSETS_DIR` moves the visible
 * `artifacts/library/scratch` tree elsewhere (productization migration) as long as it is a real
 * absolute path outside the filesystem root.
 */
export function resolveAssetsRoot(agentHome: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DAMIAO_ASSETS_DIR?.trim()
  if (!override) return agentHome
  const expanded = override.startsWith('~') ? join(homedir(), override.slice(1)) : override
  // A relative override would silently follow the daemon's cwd, so only an absolute path is honoured.
  if (!isAbsolute(expanded)) return agentHome
  const resolved = resolve(expanded)
  if (dirname(resolved) === resolved) return agentHome
  return resolved
}

export function ensureAssetDirs(root: string): void {
  for (const sub of [ARTIFACTS_DIR, LIBRARY_DIR, SCRATCH_DIR, STATE_DIR]) {
    mkdirSync(join(root, sub), { recursive: true, mode: 0o700 })
  }
}

/** Readable slug: keeps CJK, letters and digits, turns everything else into single dashes. */
export function slugify(raw: string, maxLength = 60): string {
  const slug = raw
    .normalize('NFKC')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, '')
  return slug || 'asset'
}

export function sanitizeExtension(raw: string | undefined): string | null {
  if (!raw) return null
  const ext = raw.trim().replace(/^\.+/, '').toLowerCase()
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : null
}

/** Accepts `name.ext` or one user subfolder (`模板/name.ext`); every segment is slugified. */
export function sanitizeFilename(raw: string): { readonly folder: string | null; readonly base: string; readonly extension: string | null } {
  const segments = raw.split('/').filter((part) => part.trim() && part !== '.' && part !== '..')
  const last = segments.pop() ?? ''
  const extension = sanitizeExtension(extname(last).slice(1))
  const base = slugify(extension ? last.slice(0, last.length - extension.length - 1) : last)
  const folder = segments.length ? slugify(segments[segments.length - 1]!, 40) : null
  return { folder, base, extension }
}

export function monthFolder(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

export function dayPrefix(now: Date): string {
  return `${monthFolder(now)}-${String(now.getDate()).padStart(2, '0')}`
}

/** Ids are derived from the canonical relative path, so a deleted index rebuilds with identical ids. */
export function assetIdForPath(relativePath: string): AssetId {
  return `ast_${createHash('sha256').update(relativePath).digest('hex').slice(0, 12)}` as AssetId
}

export function withSuffix(relativePath: string, attempt: number, isDirectory: boolean): string {
  if (attempt <= 1) return relativePath
  const ext = isDirectory ? '' : extname(relativePath)
  return `${relativePath.slice(0, relativePath.length - ext.length)}-${attempt}${ext}`
}

const TEXT_EXTENSIONS = new Set([
  'md', 'markdown', 'txt', 'json', 'jsonl', 'ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx',
  'py', 'sh', 'yaml', 'yml', 'css', 'html', 'csv', 'sql', 'toml', 'xml',
])
const CODE_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'py', 'sh', 'json', 'jsonl', 'yaml', 'yml', 'sql', 'toml', 'xml', 'css', 'html'])
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', heic: 'image/heic', avif: 'image/avif',
}
const TEXT_MIME: Record<string, string> = {
  md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', json: 'application/json',
  csv: 'text/csv', yaml: 'text/yaml', yml: 'text/yaml', html: 'text/plain', xml: 'text/plain',
}

export function isTextExtension(relativePath: string): boolean {
  return TEXT_EXTENSIONS.has(extname(relativePath).slice(1).toLowerCase())
}

export function isMarkdownPath(relativePath: string): boolean {
  const ext = extname(relativePath).slice(1).toLowerCase()
  return ext === 'md' || ext === 'markdown'
}

export function assetKindFor(relativePath: string, isDirectory: boolean): AssetKind {
  if (isDirectory) return 'other'
  const ext = extname(relativePath).slice(1).toLowerCase()
  if (ext in IMAGE_MIME) return 'image'
  if (CODE_EXTENSIONS.has(ext)) return 'code'
  if (TEXT_EXTENSIONS.has(ext) || ext === 'pdf' || ext === 'docx') return 'document'
  return 'other'
}

export function mimeTypeFor(relativePath: string, isDirectory: boolean): string {
  if (isDirectory) return 'inode/directory'
  const ext = extname(relativePath).slice(1).toLowerCase()
  return IMAGE_MIME[ext] ?? TEXT_MIME[ext] ?? (TEXT_EXTENSIONS.has(ext) ? 'text/plain' : 'application/octet-stream')
}

/** Resolves the closest existing ancestor so symlinked roots (`/tmp` on macOS) compare equal. */
export function realPathOfNearestAncestor(target: string): string {
  let current = resolve(target)
  const tail: string[] = []
  while (true) {
    try {
      return join(realpathSync(current), ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(target)
      tail.push(current.slice(parent.length + 1))
      current = parent
    }
  }
}

export function isInside(root: string, target: string): boolean {
  const rel = relative(realPathOfNearestAncestor(root), realPathOfNearestAncestor(target))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** Rejects traversal and absolute escapes before touching the filesystem. */
export function resolveWithinRoot(root: string, relativePath: string): string {
  const target = resolve(root, relativePath)
  if (!isInside(root, target)) throw new Error(`路径越界：${relativePath}`)
  return target
}
