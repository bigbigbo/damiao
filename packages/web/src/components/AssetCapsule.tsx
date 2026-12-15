import type { AssetKind, AssetRecord } from '@damiao/contracts'
import { FileCode, FileText, FolderOpen, Image as ImageIcon, Paperclip, type LucideIcon } from 'lucide-react'
import { assetKindLabels, formatAssetBytes } from '../services/assets.js'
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
}

/** The lightweight trail a chat turn leaves behind: one pill per artifact, opening the library preview. */
export function AssetCapsules({ assets, onOpenAsset }: AssetCapsulesProps) {
  if (assets.length === 0) return null
  return (
    <div data-testid="asset-capsules" className="mt-2 flex flex-wrap items-center gap-1.5">
      {assets.map((asset) => (
        <button
          key={asset.id}
          type="button"
          data-testid={`asset-capsule-${asset.id}`}
          onClick={() => onOpenAsset(asset.id)}
          title={`${assetKindDescription(asset)} · ${asset.relativePath}`}
          className="inline-flex h-6 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]/70 px-2 text-[11px] text-[var(--damiao-text-secondary)] transition-colors hover:border-[var(--damiao-border-strong)] hover:text-[var(--damiao-text-primary)] pointer-coarse:min-h-10"
        >
          <AssetKindIcon asset={asset} className="size-3" />
          <span className="min-w-0 truncate">{asset.title}</span>
          <span className="shrink-0 text-[10px] text-[var(--damiao-text-muted)] tabular-nums">
            {asset.isDirectory ? `${asset.fileCount} 个文件` : formatAssetBytes(asset.bytes)}
          </span>
        </button>
      ))}
    </div>
  )
}
