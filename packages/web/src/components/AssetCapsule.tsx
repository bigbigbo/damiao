import type { AssetKind, AssetRecord } from '@damiao/contracts'
import { ArrowUpRight, FileCode, FileText, FolderOpen, Image as ImageIcon, Paperclip, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useAssetImagePreview } from '../hooks/useAssetImagePreview.js'
import type { ApiClient } from '../services/api.js'
import { assetKindLabels, formatAssetBytes } from '../services/assets.js'
import { AssetLightbox } from './AssetLightbox.js'
import { cn } from './ui/cn.js'

const kindIcons: Record<AssetKind, LucideIcon> = {
  document: FileText,
  image: ImageIcon,
  code: FileCode,
  other: Paperclip,
}

export function AssetKindIcon({ asset, className }: { readonly asset: AssetRecord; readonly className?: string }) {
  const Icon = asset.isDirectory ? FolderOpen : kindIcons[asset.kind]
  return <Icon className={cn('shrink-0', className)} strokeWidth={1.5} aria-hidden="true" />
}

export function assetKindDescription(asset: AssetRecord): string {
  return asset.isDirectory ? '成组产出' : assetKindLabels[asset.kind]
}

export interface AssetCapsulesProps {
  readonly assets: ReadonlyArray<AssetRecord>
  readonly onOpenAsset: (assetId: string) => void
  readonly api?: ApiClient
}

const kindTones: Record<AssetKind | 'directory', string> = {
  document: 'important',
  code: 'tip',
  directory: 'warning',
  image: 'note',
  other: 'caution',
}

function isImage(asset: AssetRecord) {
  return asset.kind === 'image' && !asset.isDirectory
}

function AssetImageTile({ api, asset, onOpenAsset, onZoom, onPreview }: {
  readonly api?: ApiClient
  readonly asset: AssetRecord
  readonly onOpenAsset: (id: string) => void
  readonly onZoom: (id: string) => void
  readonly onPreview: (id: string, url?: string) => void
}) {
  const preview = useAssetImagePreview(api, asset.id, asset.updatedAt)
  const [failedUrl, setFailedUrl] = useState<string>()
  const failed = failedUrl !== undefined && failedUrl === preview?.url
  const url = failed ? undefined : preview?.url
  useEffect(() => {
    onPreview(asset.id, url)
    return () => onPreview(asset.id)
  }, [asset.id, onPreview, url])

  return (
    <figure className="asset-image-tile">
      <button
        type="button" data-testid={`asset-capsule-${asset.id}`}
        className="asset-image-trigger" data-preview-ready={Boolean(url)}
        onClick={() => url ? onZoom(asset.id) : onOpenAsset(asset.id)}
        aria-label={url ? `放大查看「${asset.title}」` : `在资料库打开「${asset.title}」`}
      >
        {url ? <img src={url} alt={asset.title} loading="lazy" decoding="async" onError={() => setFailedUrl(url)} /> : (
          <span className="flex items-center gap-1.5 px-2 text-xs text-[var(--damiao-text-secondary)]">
            <ImageIcon size={16} aria-hidden="true" />
            {api && !preview?.error && !failed ? '正在读取图片…' : '在资料库查看'}
          </span>
        )}
      </button>
      <figcaption className="asset-image-caption">
        <span className="min-w-0 flex-1 truncate font-medium" title={asset.title}>{asset.title}</span>
        <span className="shrink-0 text-[var(--damiao-text-muted)] tabular-nums">{formatAssetBytes(asset.bytes)}</span>
        <button
          type="button" data-testid={`asset-image-library-${asset.id}`} className="asset-image-library"
          title="在资料库打开" aria-label={`在资料库打开「${asset.title}」`} onClick={() => onOpenAsset(asset.id)}
        >
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </figcaption>
    </figure>
  )
}

export function AssetCapsules({ assets, onOpenAsset, api }: AssetCapsulesProps) {
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [openImage, setOpenImage] = useState<string | null>(null)
  const onPreview = useCallback((id: string, url?: string) => {
    setUrls((previous) => {
      if (previous.get(id) === url) return previous
      const next = new Map(previous)
      if (url) next.set(id, url)
      else next.delete(id)
      return next
    })
  }, [])
  if (assets.length === 0) return null

  const images = assets.filter(isImage)
  const files = assets.filter((asset) => !isImage(asset))
  const slides = images.flatMap((asset) => {
    const src = urls.get(asset.id)
    return src ? [{ id: asset.id, src, alt: asset.title, title: asset.title }] : []
  })
  const index = slides.findIndex((slide) => slide.id === openImage)
  return (
    <div data-testid="asset-capsules" className="asset-capsules mt-2 space-y-2">
      {images.length > 0 ? (
        <div data-testid="asset-image-gallery" className="asset-image-gallery" data-single={images.length === 1}>
          {images.map((asset) => (
            <AssetImageTile key={asset.id} api={api} asset={asset} onOpenAsset={onOpenAsset} onZoom={setOpenImage} onPreview={onPreview} />
          ))}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {files.map((asset) => (
            <button
              key={asset.id} type="button" data-testid={`asset-capsule-${asset.id}`}
              className="asset-mini-card" data-rich-tone={kindTones[asset.isDirectory ? 'directory' : asset.kind]}
              onClick={() => onOpenAsset(asset.id)} title={`${assetKindDescription(asset)} · ${asset.relativePath}`}
            >
              <span className="asset-kind-badge"><AssetKindIcon asset={asset} className="size-4" /></span>
              <span className="min-w-0 text-left">
                <span className="block truncate text-xs font-semibold">{asset.title}</span>
                <span className="block text-[10.5px] text-[var(--damiao-text-muted)] tabular-nums">
                  {assetKindDescription(asset)} · {asset.isDirectory ? `${asset.fileCount} 个文件` : formatAssetBytes(asset.bytes)}
                </span>
              </span>
              <ArrowUpRight size={14} aria-hidden="true" className="ml-auto shrink-0 text-[var(--damiao-text-muted)]" />
            </button>
          ))}
        </div>
      ) : null}
      <AssetLightbox
        open={index >= 0} index={Math.max(index, 0)} slides={slides}
        onClose={() => setOpenImage(null)}
        onIndexChange={(next) => { if (slides[next]) setOpenImage(slides[next].id) }}
      />
    </div>
  )
}
