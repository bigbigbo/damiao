import {
  maxLibraryUploadBytes,
  ThreadId,
  type AssetContentResponse,
  type AssetDirectoryEntry,
  type AssetKind,
  type AssetRecord,
  type AssetScope,
} from '@damiao/contracts'
import { Effect } from 'effect'
import {
  Archive,
  ArchiveX,
  ArrowLeft,
  BookmarkMinus,
  BookmarkPlus,
  Check,
  Copy,
  Expand,
  FolderOpen,
  Image as ImageIcon,
  Info,
  MessagesSquare,
  RefreshCw,
  Search,
  Upload,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import {
  useAssetContent,
  useAssetList,
  useReindexAssets,
  useRevealAsset,
  useUpdateAsset,
  useUploadLibraryFile,
} from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import {
  assetStatusBadge,
  canLeaveLibrary,
  formatAssetBytes,
  formatAssetDate,
  isLibraryZoneAsset,
} from '../services/assets.js'
import { copyTextToClipboard } from '../services/clipboard.js'
import { formatApiError, HttpError } from '../services/errors.js'
import { AssetKindIcon, assetKindDescription } from './AssetCapsule.js'
import { AssetLightbox, type LightboxSlide } from './AssetLightbox.js'
import { MarkdownContent } from './MarkdownContent.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'
import { Tabs, TabsList, TabsTrigger } from './ui/tabs.js'

const scopeTabs: ReadonlyArray<{ readonly value: AssetScope; readonly label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'library', label: '资料库' },
  { value: 'artifacts', label: '产出' },
  { value: 'archived', label: '已归档' },
]

const kindOptions: ReadonlyArray<{ readonly value: AssetKind | 'all'; readonly label: string }> = [
  { value: 'all', label: '全部类型' },
  { value: 'document', label: '文档' },
  { value: 'image', label: '图片' },
  { value: 'code', label: '代码' },
  { value: 'other', label: '其他' },
]

const badgeTone: Record<ReturnType<typeof assetStatusBadge>['tone'], string> = {
  library: 'border-emerald-600/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  artifact: '',
  archived: 'text-[var(--damiao-text-muted)]',
}

const FINDER_RENAME_HINT = '在 Finder 里直接重命名已入库的产出，会改变它基于路径的 ID，入库与标题等信息会重置。'
const BUNDLE_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|heic)$/i

function isPreviewableImageEntry(entry: AssetDirectoryEntry): boolean {
  return !entry.isDirectory && BUNDLE_IMAGE_EXT_RE.test(entry.name)
}

/** Chunked so that a file near the 20 MB ceiling does not hold the main thread for seconds. */
async function encodeFileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)))
  }
  return btoa(chunks.join(''))
}

function AssetImagePreview({ api, asset }: { readonly api: ApiClient; readonly asset: AssetRecord }) {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | null = null
    let active = true
    setUrl(null)
    setError(null)
    setLightboxOpen(false)
    Effect.runPromise(api.fetchAssetBlob(asset.id, controller.signal))
      .then((blob) => {
        if (!active) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      })
      .catch((cause) => {
        if (!active) return
        setError(cause instanceof HttpError ? cause.message : formatApiError(cause))
      })
    return () => {
      active = false
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [api, asset.id])

  if (error) {
    return (
      <p role="alert" data-testid="library-image-error" className="rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)] px-3 py-2 text-xs text-[var(--damiao-text-secondary)]">
        {error}
      </p>
    )
  }
  if (!url) return <p role="status" className="text-xs text-[var(--damiao-text-muted)]">正在读取图片…</p>
  return (
    <>
      <div className="group relative overflow-hidden rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] p-2 shadow-[var(--damiao-shadow-card)]">
        <button
          type="button"
          data-testid="library-image-lightbox-trigger"
          aria-label={`放大查看「${asset.title}」`}
          onClick={() => setLightboxOpen(true)}
          className="relative block w-full cursor-zoom-in overflow-hidden rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--damiao-focus-color)]"
        >
          <img
            src={url}
            alt={asset.title}
            data-testid="library-image-preview"
            className="max-h-[68vh] w-full rounded-xl object-contain transition-transform duration-200 group-hover:scale-[1.005]"
          />
          <span className="pointer-events-none absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-lg border border-white/15 bg-black/55 px-2 py-1 text-[11px] font-medium text-white opacity-85 backdrop-blur-sm transition-opacity group-hover:opacity-100">
            <Expand className="size-3" strokeWidth={1.75} />
            <span>查看大图</span>
          </span>
        </button>
      </div>
      <AssetLightbox
        open={lightboxOpen}
        index={0}
        slides={[{ src: url, alt: asset.title, title: asset.title }]}
        onClose={() => setLightboxOpen(false)}
      />
    </>
  )
}

function AssetDirectoryPreview({
  api,
  asset,
  entries,
}: {
  readonly api: ApiClient
  readonly asset: AssetRecord
  readonly entries: ReadonlyArray<AssetDirectoryEntry>
}) {
  const imageEntries = useMemo(() => entries.filter(isPreviewableImageEntry), [entries])
  const [imageUrls, setImageUrls] = useState<Readonly<Record<string, string>>>({})
  const [imageErrors, setImageErrors] = useState<Readonly<Record<string, string>>>({})
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  useEffect(() => {
    if (imageEntries.length === 0) {
      setImageUrls({})
      setImageErrors({})
      setLightboxIndex(null)
      return
    }
    const controller = new AbortController()
    const createdUrls: string[] = []
    let active = true
    setImageUrls({})
    setImageErrors({})
    setLightboxIndex(null)

    for (const entry of imageEntries) {
      void Effect.runPromise(api.fetchAssetBlob(asset.id, controller.signal, entry.name))
        .then((blob) => {
          if (!active) return
          const url = URL.createObjectURL(blob)
          createdUrls.push(url)
          setImageUrls((prev) => ({ ...prev, [entry.name]: url }))
        })
        .catch((cause) => {
          if (!active) return
          const msg = cause instanceof HttpError ? cause.message : formatApiError(cause)
          setImageErrors((prev) => ({ ...prev, [entry.name]: msg }))
        })
    }

    return () => {
      active = false
      controller.abort()
      for (const url of createdUrls) URL.revokeObjectURL(url)
    }
  }, [api, asset.id, imageEntries])

  const loadedSlides: ReadonlyArray<{ readonly entryName: string; readonly slide: LightboxSlide }> = useMemo(
    () => imageEntries.flatMap((entry) => {
      const src = imageUrls[entry.name]
      return src ? [{ entryName: entry.name, slide: { src, alt: entry.name, title: entry.name } }] : []
    }),
    [imageEntries, imageUrls],
  )

  function openImageByName(name: string) {
    const idx = loadedSlides.findIndex((item) => item.entryName === name)
    if (idx >= 0) setLightboxIndex(idx)
  }

  return (
    <div className="space-y-4">
      {imageEntries.length > 0 ? (
        <div data-testid="library-directory-gallery" className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {imageEntries.map((entry) => {
            const url = imageUrls[entry.name]
            const err = imageErrors[entry.name]
            return (
              <div
                key={entry.relativePath}
                className="group overflow-hidden rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] shadow-[var(--damiao-shadow-card)]"
              >
                {url ? (
                  <button
                    type="button"
                    data-testid={`library-bundle-image-${entry.name}`}
                    aria-label={`放大查看 ${entry.name}`}
                    onClick={() => openImageByName(entry.name)}
                    className="relative block aspect-[16/10] w-full cursor-zoom-in overflow-hidden bg-[var(--damiao-surface-recessed)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--damiao-focus-color)]"
                  >
                    <img
                      src={url}
                      alt={entry.name}
                      className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                    />
                    <span className="pointer-events-none absolute right-2 bottom-2 inline-flex size-6 items-center justify-center rounded-md bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100">
                      <Expand className="size-3" strokeWidth={1.75} />
                    </span>
                  </button>
                ) : (
                  <div className="flex aspect-[16/10] w-full items-center justify-center bg-[var(--damiao-surface-recessed)] px-3 text-center text-[11px] text-[var(--damiao-text-muted)]">
                    {err ? err : '正在读取图片…'}
                  </div>
                )}
                <div className="flex items-center justify-between gap-2 border-t border-[var(--damiao-border-hairline)] px-2.5 py-1.5 text-[11px]">
                  <span className="min-w-0 truncate font-mono text-[var(--damiao-text-primary)]" title={entry.name}>
                    {entry.name}
                  </span>
                  <span className="shrink-0 text-[var(--damiao-text-muted)] tabular-nums">
                    {formatAssetBytes(entry.bytes)}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      ) : null}

      <ul data-testid="library-directory-entries" className="divide-y divide-[var(--damiao-border-hairline)] rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)]">
        {entries.map((entry) => {
          const canOpenLightbox = isPreviewableImageEntry(entry) && Boolean(imageUrls[entry.name])
          return (
            <li key={entry.relativePath} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
              {canOpenLightbox ? (
                <button
                  type="button"
                  onClick={() => openImageByName(entry.name)}
                  className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 truncate font-mono text-[11.5px] text-[var(--damiao-text-primary)] hover:underline"
                >
                  <ImageIcon className="size-3.5 shrink-0 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
                  <span className="truncate">{entry.name}</span>
                </button>
              ) : (
                <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--damiao-text-primary)]">
                  {entry.name}
                </span>
              )}
              <span className="shrink-0 text-[11px] text-[var(--damiao-text-muted)] tabular-nums">
                {entry.isDirectory ? '子目录' : formatAssetBytes(entry.bytes)}
              </span>
            </li>
          )
        })}
      </ul>

      <AssetLightbox
        open={lightboxIndex !== null}
        index={lightboxIndex ?? 0}
        slides={loadedSlides.map((item) => item.slide)}
        onClose={() => setLightboxIndex(null)}
        onIndexChange={(next) => setLightboxIndex(next)}
      />
    </div>
  )
}

function AssetTextPreview({ text }: { readonly text: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  return (
    <div className="min-w-0 overflow-hidden rounded-xl border border-white/10 bg-[var(--damiao-surface-code)]">
      <div className="flex items-center justify-end border-b border-white/[0.07] bg-[var(--damiao-surface-code-header)] px-3 py-1.5">
        <button
          type="button"
          data-testid="library-text-copy"
          onClick={() => void copyTextToClipboard(text).then(setCopied)}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--damiao-text-code-label)] transition-colors hover:bg-white/10 hover:text-[var(--damiao-text-code)]"
        >
          {copied ? <Check className="size-3" strokeWidth={1.75} /> : <Copy className="size-3" strokeWidth={1.5} />}
          <span aria-live="polite">{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="max-h-[68vh] min-w-0 overflow-auto px-3.5 py-3 font-mono text-[12px] leading-5 text-[var(--damiao-text-code)]">
        <code>{text}</code>
      </pre>
    </div>
  )
}

function AssetPreviewBody({
  api,
  content,
  onReveal,
}: {
  readonly api: ApiClient
  readonly content: AssetContentResponse
  readonly onReveal: () => void
}) {
  const { asset } = content
  const truncationNotice = content.truncated ? (
    <div data-testid="library-truncation-notice" className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--damiao-warning-border)] bg-[var(--damiao-warning-surface)] px-2.5 py-1.5 text-[11px] text-[var(--damiao-warning-text)]">
      <span>内容过长，这里只显示开头部分。</span>
      <Button variant="outline" size="xs" onClick={onReveal}>在 Finder 中显示</Button>
    </div>
  ) : null

  switch (content.contentType) {
    case 'markdown':
      return (
        <div className="space-y-3">
          {truncationNotice}
          <div className="rounded-2xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] px-5 py-4 shadow-[var(--damiao-shadow-card)] sm:px-6 sm:py-5">
            <MarkdownContent content={content.textContent ?? ''} />
          </div>
        </div>
      )
    case 'text':
      return (
        <div className="space-y-2.5">
          {truncationNotice}
          <AssetTextPreview text={content.textContent ?? ''} />
        </div>
      )
    case 'image':
      return <AssetImagePreview api={api} asset={asset} />
    case 'directory':
      return <AssetDirectoryPreview api={api} asset={asset} entries={content.entries ?? []} />
    case 'binary':
      return (
        <div data-testid="library-binary-preview" className="space-y-2 rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-card)] px-4 py-3.5 text-xs text-[var(--damiao-text-secondary)] shadow-[var(--damiao-shadow-card)]">
          <p>这份文件不便在网页里预览（{asset.mimeType || '未知类型'} · {formatAssetBytes(asset.bytes)}）。</p>
          <p className="font-mono text-[11px] wrap-anywhere text-[var(--damiao-text-muted)]">{asset.absolutePath}</p>
          <Button variant="outline" size="xs" onClick={onReveal}>在 Finder 中显示</Button>
        </div>
      )
  }
}

export interface LibraryViewProps {
  readonly api: ApiClient
  readonly queriesEnabled: boolean
  readonly selectedAssetId: string | null
  readonly onSelectAsset: (assetId: string | null) => void
  readonly onOpenThread: (threadId: ThreadId) => void
}

export function LibraryView({
  api,
  queriesEnabled,
  selectedAssetId,
  onSelectAsset,
  onOpenThread,
}: LibraryViewProps) {
  const [searchInput, setSearchInput] = useState('')
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<AssetScope>('all')
  const [kind, setKind] = useState<AssetKind | 'all'>('all')
  const [notice, setNotice] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (searchInput === query) return
    const timer = setTimeout(() => setQuery(searchInput), 180)
    return () => clearTimeout(timer)
  }, [searchInput, query])

  const listQuery = useAssetList(api, queriesEnabled, {
    ...(query.trim() ? { q: query.trim() } : {}),
    scope,
    ...(kind === 'all' ? {} : { kind }),
    limit: 100,
  })
  const contentQuery = useAssetContent(api, queriesEnabled ? selectedAssetId : null)
  const updateMutation = useUpdateAsset(api)
  const revealMutation = useRevealAsset(api)
  const reindexMutation = useReindexAssets(api)
  const uploadMutation = useUploadLibraryFile(api)

  const selected = contentQuery.data?.asset
    ?? listQuery.items.find((asset) => asset.id === selectedAssetId)
    ?? null

  async function runAction(action: () => Promise<string>) {
    try {
      setNotice(await action())
    } catch (error) {
      setNotice(formatApiError(error))
    }
  }

  const reveal = (asset: AssetRecord) => void runAction(async () => {
    await revealMutation.mutateAsync(asset.id)
    return `已在 Finder 中显示「${asset.title}」`
  })

  const patch = (asset: AssetRecord, input: Parameters<typeof updateMutation.mutateAsync>[0]['patch'], done: string) =>
    void runAction(async () => {
      await updateMutation.mutateAsync({ id: asset.id, patch: input })
      return done
    })

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > maxLibraryUploadBytes) {
      setNotice(`「${file.name}」有 ${formatAssetBytes(file.size)}，超过单个资料 20 MB 的上限。`)
      return
    }
    await runAction(async () => {
      const uploaded = await uploadMutation.mutateAsync({
        filename: file.name,
        contentBase64: await encodeFileBase64(file),
      })
      onSelectAsset(uploaded.id)
      return `已把「${uploaded.title}」收进资料库`
    })
  }

  const busy = updateMutation.isPending || reindexMutation.isPending || uploadMutation.isPending

  const noticeBanner = notice ? (
    <div data-testid="library-notice" role="status" className="shrink-0 border-b border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-notice)] px-3 py-1.5 text-center text-[11px] text-[var(--damiao-text-secondary)] sm:px-5">
      {notice}
    </div>
  ) : null

  if (selectedAssetId !== null) {
    return (
      <section data-testid="library-view" className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--damiao-bg-canvas)]">
        <div
          data-testid="library-detail-header"
          className="shrink-0 border-b border-[var(--damiao-border-hairline)] px-3 py-2.5 sm:px-5"
        >
          <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid="library-back-button"
              onClick={() => onSelectAsset(null)}
            >
              <ArrowLeft className="size-3.5" strokeWidth={1.75} />
              <span>返回资料库</span>
            </Button>

            {selected ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {selected.threadId ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    data-testid="library-detail-thread-button"
                    onClick={() => onOpenThread(ThreadId.make(selected.threadId!))}
                  >
                    <MessagesSquare className="size-3" strokeWidth={1.5} />
                    <span>打开来源旁聊</span>
                  </Button>
                ) : null}
                <Button variant="outline" size="xs" data-testid="library-reveal-button" disabled={revealMutation.isPending} onClick={() => reveal(selected)}>
                  <FolderOpen className="size-3" strokeWidth={1.5} />
                  <span>在 Finder 中显示</span>
                </Button>
                {!isLibraryZoneAsset(selected) && !selected.inLibrary ? (
                  <Button variant="outline" size="xs" data-testid="library-promote-button" disabled={busy}
                    onClick={() => patch(selected, { inLibrary: true }, `「${selected.title}」已收进资料库，大喵不会再覆盖它`)}>
                    <BookmarkPlus className="size-3" strokeWidth={1.5} />
                    <span>收进资料库</span>
                  </Button>
                ) : null}
                {canLeaveLibrary(selected) ? (
                  <Button variant="outline" size="xs" data-testid="library-demote-button" disabled={busy}
                    onClick={() => patch(selected, { inLibrary: false }, `「${selected.title}」已移出资料库`)}>
                    <BookmarkMinus className="size-3" strokeWidth={1.5} />
                    <span>移出资料库</span>
                  </Button>
                ) : null}
                {selected.status === 'archived' ? (
                  <Button variant="outline" size="xs" data-testid="library-restore-button" disabled={busy}
                    onClick={() => patch(selected, { status: 'active' }, `「${selected.title}」已恢复`)}>
                    <ArchiveX className="size-3" strokeWidth={1.5} />
                    <span>恢复</span>
                  </Button>
                ) : (
                  <Button variant="outline" size="xs" data-testid="library-archive-button" disabled={busy}
                    onClick={() => patch(selected, { status: 'archived' }, `「${selected.title}」已归档`)}>
                    <Archive className="size-3" strokeWidth={1.5} />
                    <span>归档</span>
                  </Button>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {noticeBanner}

        <div data-testid="library-detail-view" className="min-h-0 flex-1 overflow-y-auto px-3 py-5 sm:px-5">
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
            {selected ? (
              <>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[17px] font-semibold tracking-tight text-[var(--damiao-text-primary)]">
                      {selected.title}
                    </h2>
                    <Badge variant="outline" className={badgeTone[assetStatusBadge(selected).tone]}>
                      {assetStatusBadge(selected).label}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-[var(--damiao-text-muted)]">
                    <span className="font-mono break-all">{selected.relativePath}</span>
                    <span>·</span>
                    <span className="tabular-nums">{formatAssetDate(selected.updatedAt)}</span>
                    <span>·</span>
                    <span className="tabular-nums">
                      {selected.isDirectory ? `${selected.fileCount} 个文件` : formatAssetBytes(selected.bytes)}
                    </span>
                  </div>
                </div>

                {isLibraryZoneAsset(selected) ? (
                  <p data-testid="library-zone-note" className="rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)] px-3 py-2 text-[11.5px] leading-5 text-[var(--damiao-text-secondary)]">
                    这份资料放在 library/ 下，会一直留在资料库里受保护；需要收起来就归档，要挪走请在 Finder 中处理。
                  </p>
                ) : null}

                {contentQuery.isLoading ? (
                  <p role="status" className="py-8 text-center text-xs text-[var(--damiao-text-muted)]">正在读取内容…</p>
                ) : contentQuery.isError ? (
                  <p role="alert" className="py-8 text-center text-xs text-[var(--damiao-danger-text)]">{formatApiError(contentQuery.error)}</p>
                ) : contentQuery.data ? (
                  <AssetPreviewBody api={api} content={contentQuery.data} onReveal={() => reveal(selected)} />
                ) : null}

                <p className="flex items-start gap-1.5 pt-1 text-[11px] leading-5 text-[var(--damiao-text-muted)]">
                  <Info className="mt-0.5 size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  <span>{FINDER_RENAME_HINT}</span>
                </p>
              </>
            ) : contentQuery.isError ? (
              <p role="alert" className="py-12 text-center text-xs text-[var(--damiao-danger-text)]">
                {formatApiError(contentQuery.error)}
              </p>
            ) : (
              <p role="status" className="py-12 text-center text-xs text-[var(--damiao-text-muted)]">正在打开这份资产…</p>
            )}
          </div>
        </div>
      </section>
    )
  }

  return (
    <section data-testid="library-view" className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--damiao-bg-canvas)]">
      <div className="shrink-0 border-b border-[var(--damiao-border-hairline)] px-3 py-3 sm:px-5">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative flex min-w-0 flex-1 items-center">
              <Search className="pointer-events-none absolute left-2.5 size-3.5 text-[var(--damiao-text-muted)]" strokeWidth={1.5} aria-hidden="true" />
              <span className="sr-only">搜索资料库</span>
              <input
                type="search"
                data-testid="library-search-input"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="按标题或正文搜索产出与资料…"
                className="damiao-field h-9 w-full min-w-0 rounded-xl border pl-8 pr-2.5 text-[13px]"
              />
            </label>
            <input
              ref={fileInputRef}
              type="file"
              data-testid="library-upload-input"
              aria-label="选择要收进资料库的文件"
              className="hidden"
              onChange={(event) => void handleFileSelected(event)}
            />
            <Button
              variant="outline"
              size="sm"
              data-testid="library-upload-button"
              disabled={!queriesEnabled || uploadMutation.isPending}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="size-3.5" strokeWidth={1.5} />
              <span>{uploadMutation.isPending ? '上传中' : '上传文件进资料库'}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="library-reindex-button"
              disabled={!queriesEnabled || reindexMutation.isPending}
              onClick={() => void runAction(async () => {
                const result = await reindexMutation.mutateAsync()
                return `已重建索引，共 ${result.indexed} 项`
              })}
            >
              <RefreshCw className="size-3.5" strokeWidth={1.5} />
              <span>{reindexMutation.isPending ? '重建中' : '重建索引'}</span>
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Tabs value={scope} onValueChange={(value) => setScope(value as AssetScope)}>
              <TabsList className="rounded-xl border-b-0 bg-transparent px-0 py-0">
                {scopeTabs.map((tab) => (
                  <TabsTrigger key={tab.value} value={tab.value} data-testid={`library-scope-${tab.value}`}>
                    {tab.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <label className="flex items-center gap-1.5 text-[11px] text-[var(--damiao-text-muted)]">
              <span className="sr-only">按类型筛选</span>
              <select
                data-testid="library-kind-filter"
                aria-label="按类型筛选"
                value={kind}
                onChange={(event) => setKind(event.target.value as AssetKind | 'all')}
                className="damiao-field h-8 rounded-lg border px-2 text-[12px]"
              >
                {kindOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </div>

      {noticeBanner}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-2">
          {!queriesEnabled || listQuery.isLoading ? (
            <p role="status" className="py-12 text-center text-xs text-[var(--damiao-text-muted)]">正在翻开资料库…</p>
          ) : listQuery.isError ? (
            <p role="alert" className="py-12 text-center text-xs text-[var(--damiao-danger-text)]">{formatApiError(listQuery.error)}</p>
          ) : listQuery.items.length === 0 ? (
            <p data-testid="library-empty" className="py-12 text-center text-xs text-[var(--damiao-text-muted)]">
              {query.trim() ? `没有匹配「${query.trim()}」的资料。` : '这里还空着。大喵写出的产出会自动落在这里，你也可以上传自己的资料。'}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {listQuery.items.map((asset) => {
                const badge = assetStatusBadge(asset)
                return (
                  <li
                    key={asset.id}
                    data-testid={`library-card-${asset.id}`}
                    className="flex items-start gap-2.5 rounded-2xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)] px-3 py-2.5 shadow-[var(--damiao-shadow-card)] transition-colors hover:border-[var(--damiao-border-strong)]"
                  >
                    <AssetKindIcon asset={asset} className="mt-0.5 size-4 text-[var(--damiao-text-muted)]" />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <button
                        type="button"
                        data-testid={`library-open-${asset.id}`}
                        onClick={() => onSelectAsset(asset.id)}
                        className="min-w-0 cursor-pointer truncate text-left text-[13px] font-medium text-[var(--damiao-text-primary)] hover:underline"
                        title={asset.relativePath}
                      >
                        {asset.title}
                      </button>
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--damiao-text-muted)]">
                        <span className="tabular-nums">{formatAssetDate(asset.updatedAt)}</span>
                        <span>{assetKindDescription(asset)}</span>
                        <span className="tabular-nums">
                          {asset.isDirectory ? `${asset.fileCount} 个文件` : formatAssetBytes(asset.bytes)}
                        </span>
                        {asset.threadId ? (
                          <button
                            type="button"
                            data-testid={`library-source-thread-${asset.id}`}
                            onClick={() => onOpenThread(ThreadId.make(asset.threadId!))}
                            className="inline-flex cursor-pointer items-center gap-1 text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)] hover:underline"
                          >
                            <MessagesSquare className="size-3" strokeWidth={1.5} />
                            <span>来自旁聊</span>
                          </button>
                        ) : (
                          <span>{asset.messageId ? '来自主对话' : '手动加入'}</span>
                        )}
                      </div>
                    </div>
                    <Badge variant="outline" className={cn('shrink-0', badgeTone[badge.tone])}>{badge.label}</Badge>
                  </li>
                )
              })}
            </ul>
          )}

          <p className="flex items-start gap-1.5 px-1 pt-2 text-[11px] leading-5 text-[var(--damiao-text-muted)]">
            <Info className="mt-0.5 size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span data-testid="library-finder-hint">{FINDER_RENAME_HINT}</span>
          </p>
        </div>
      </div>
    </section>
  )
}
