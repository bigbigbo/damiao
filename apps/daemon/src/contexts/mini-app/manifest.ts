import { readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { MiniAppId, MiniAppManifest, NotFoundError, ValidationError } from '@damiao/contracts'
import { Schema } from 'effect'
import { MINI_APP_ID_PATTERN, MINI_APP_VERSION_PATTERN, MiniAppError } from './domain.js'

const MAX_UI_ASSET_BYTES = 512 * 1024

export function assertValidAppId(appId: string): MiniAppId {
  if (!MINI_APP_ID_PATTERN.test(appId)) {
    throw new ValidationError({
      message: `Invalid Mini-App ID "${appId}". Use lowercase letters, numbers, "-" or "_".`,
    })
  }
  return MiniAppId.make(appId)
}

export function assertValidVersion(version: string): string {
  if (!MINI_APP_VERSION_PATTERN.test(version)) {
    throw new ValidationError({
      message: `Invalid Mini-App version "${version}".`,
    })
  }
  return version
}

export function assertSafeRelativePath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').trim()
  if (
    !normalized
    || isAbsolute(normalized)
    || normalized.startsWith('/')
    || normalized.includes('\0')
    || normalized.split('/').some((part) => part === '..' || part === '')
  ) {
    throw new MiniAppError({
      code: 'invalid_path',
      message: `Path "${relativePath}" must be a clean relative path inside the Mini-App version directory.`,
    })
  }
  return normalized
}

async function resolveConfinedFile(rootDir: string, relPath: string): Promise<string> {
  const safeRel = assertSafeRelativePath(relPath)
  const realRoot = await realpath(rootDir)
  const candidate = resolve(realRoot, safeRel)
  const realTarget = await realpath(candidate).catch(() => {
    throw new MiniAppError({
      code: 'invalid_path',
      message: `Required Mini-App file not found: ${safeRel}`,
    })
  })
  const rel = relative(realRoot, realTarget)
  if (!rel || isAbsolute(rel) || rel.startsWith('..') || rel.split(sep).includes('..')) {
    throw new MiniAppError({
      code: 'invalid_path',
      message: `Mini-App file "${safeRel}" escapes the version directory.`,
    })
  }
  return realTarget
}

export async function loadManifestFromVersion(
  appDir: string,
  appId: MiniAppId,
  version: string,
): Promise<{
  readonly versionDir: string
  readonly manifest: MiniAppManifest
  readonly uiEntryPath: string
  readonly serverEntryPath: string
}> {
  const versionDir = join(appDir, 'versions', assertValidVersion(version))
  const manifestPath = join(versionDir, 'manifest.json')
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new NotFoundError({ message: `Mini-App "${appId}" version "${version}" was not found` })
    }
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Failed to parse manifest.json for "${appId}@${version}": ${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const decoded = Schema.decodeUnknownResult(MiniAppManifest)(parsedJson)
  if (decoded._tag === 'Failure') {
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Invalid manifest.json for "${appId}@${version}": ${decoded.failure.message}`,
    })
  }
  const manifest = decoded.success
  if (manifest.id !== appId) {
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Manifest id "${manifest.id}" does not match app directory "${appId}"`,
    })
  }
  for (const endpoint of manifest.endpoints) {
    if (!endpoint.path.startsWith('/') || endpoint.path.includes('..')) {
      throw new MiniAppError({
        code: 'invalid_manifest',
        message: `Invalid endpoint path "${endpoint.path}" in manifest for "${appId}"`,
      })
    }
  }

  const uiEntryPath = await resolveConfinedFile(versionDir, manifest.uiEntry)
  const serverEntryPath = await resolveConfinedFile(versionDir, manifest.serverEntry)
  return { versionDir, manifest, uiEntryPath, serverEntryPath }
}

export async function inlineLocalUiAssets(versionDir: string, uiEntryPath: string): Promise<string> {
  const realVersionDir = await realpath(versionDir)
  const htmlBuffer = await readFile(uiEntryPath)
  if (htmlBuffer.byteLength > MAX_UI_ASSET_BYTES) {
    throw new MiniAppError({
      code: 'invalid_manifest',
      message: `Mini-App UI HTML exceeds maximum allowed size (${MAX_UI_ASSET_BYTES} bytes)`,
    })
  }
  let html = htmlBuffer.toString('utf8')
  const uiDir = dirname(uiEntryPath)

  // Inline local relative stylesheets and strip external stylesheet links.
  const linkMatches = [...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi)]
  for (const match of linkMatches) {
    const tag = match[0]
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1]
    if (!href) continue
    if (/^(?:https?:)?\/\//i.test(href)) {
      html = html.replace(tag, '')
      continue
    }
    const assetRel = relative(realVersionDir, resolve(uiDir, href))
    const resolvedAsset = await resolveConfinedFile(realVersionDir, assetRel)
    const css = await readFile(resolvedAsset, 'utf8')
    html = html.replace(tag, `<style>\n${css.replace(/<\/style>/gi, '<\\/style>')}\n</style>`)
  }

  // Inline local relative scripts and strip external script tags.
  const scriptMatches = [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi)]
  for (const match of scriptMatches) {
    const tag = match[0]
    const src = match[1]!
    if (/^(?:https?:)?\/\//i.test(src)) {
      html = html.replace(tag, '')
      continue
    }
    const assetRel = relative(realVersionDir, resolve(uiDir, src))
    const resolvedAsset = await resolveConfinedFile(realVersionDir, assetRel)
    const js = await readFile(resolvedAsset, 'utf8')
    html = html.replace(tag, `<script>\n${js.replace(/<\/script>/gi, '<\\/script>')}\n</script>`)
  }

  return html
}
