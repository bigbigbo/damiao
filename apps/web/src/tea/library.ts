import { maxLibraryUploadBytes, type AssetDirectoryEntry, type AssetKind, type AssetRecord, type AssetScope } from '@damiao/contracts'
import type { AssetListFilters } from '../queries/keys.js'
import { assetStatusBadge, canLeaveLibrary, formatAssetBytes, isLibraryZoneAsset } from '../services/assets.js'

export interface LibraryState {
  readonly searchInput: string
  readonly query: string
  readonly scope: AssetScope
  readonly kind: AssetKind | 'all'
  readonly notice: string | null
}

export const initialLibraryState: LibraryState = { searchInput: '', query: '', scope: 'all', kind: 'all', notice: null }

export type LibraryMsg =
  | { readonly type: 'searchEdited' | 'searchElapsed'; readonly value: string }
  | { readonly type: 'scopeSelected'; readonly scope: AssetScope }
  | { readonly type: 'kindSelected'; readonly kind: LibraryState['kind'] }
  | { readonly type: 'notice'; readonly text: string }

export function updateLibrary(state: LibraryState, msg: LibraryMsg): LibraryState {
  switch (msg.type) {
    case 'searchEdited': return { ...state, searchInput: msg.value }
    case 'searchElapsed': return msg.value === state.searchInput ? { ...state, query: msg.value } : state
    case 'scopeSelected': return { ...state, scope: msg.scope }
    case 'kindSelected': return { ...state, kind: msg.kind }
    case 'notice': return { ...state, notice: msg.text }
  }
}

export function selectLibraryFilters({ query, scope, kind }: LibraryState): AssetListFilters {
  const q = query.trim()
  return { ...(q ? { q } : {}), scope, ...(kind === 'all' ? {} : { kind }), limit: 100 }
}

export function selectLibraryAsset(id: string | null, items: readonly AssetRecord[], contentAsset?: AssetRecord) {
  const asset = contentAsset ?? items.find((item) => item.id === id)
  if (!asset) return null
  const libraryZone = isLibraryZoneAsset(asset)
  return {
    asset,
    libraryZone,
    badge: assetStatusBadge(asset),
    canPromote: !libraryZone && !asset.inLibrary,
    canDemote: canLeaveLibrary(asset),
  }
}

export function validateLibraryUpload(name: string, size: number) {
  return size > maxLibraryUploadBytes
    ? `「${name}」有 ${formatAssetBytes(size)}，超过单个资料 20 MB 的上限。`
    : null
}

export function isPreviewableImageEntry(entry: AssetDirectoryEntry): boolean {
  return !entry.isDirectory && /\.(png|jpe?g|gif|webp|avif|heic)$/i.test(entry.name)
}

export function selectDirectorySlides(entries: readonly AssetDirectoryEntry[], urls: Readonly<Record<string, string>>) {
  return entries.flatMap(({ name }) => {
    const src = urls[name]
    return src ? [{ entryName: name, slide: { src, alt: name, title: name } }] : []
  })
}
