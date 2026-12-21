import { AssetPathToolInput, AssetToolInput, ValidationError, type JsonValue } from '@damiao/contracts'
import { Schema } from 'effect'
import type { BrainTool } from '../brain/domain.js'
import type { Assets } from './service.js'

const ReadOnlyAssetToolInput = Schema.Struct({
  ...AssetToolInput.fields,
  action: Schema.Literals(['search', 'list']),
})

const decodePath = Schema.decodeUnknownSync(AssetPathToolInput, { onExcessProperty: 'error' })
const decodeAsset = Schema.decodeUnknownSync(AssetToolInput, { onExcessProperty: 'error' })
const decodeReadOnlyAsset = Schema.decodeUnknownSync(ReadOnlyAssetToolInput, { onExcessProperty: 'error' })

/** The two prompt lines that keep deliverables out of `/tmp` and out of `memory/`. */
export const assetRule = [
  '- **产出落点**：给用户看的交付物（报告、审计、方案、长文草稿、调研、评审意见、截图、导出物）在写之前先调 `asset_path`（`zone: "artifact"`）拿规范路径，然后自己写或把该路径交给子代理写。不要写进 `/tmp`，也不要写进 `memory/`；找以前的产出或资料库文件用 `asset`。',
  '- **中间物落点**：可重算的一次性文件（子代理提示词、diff、抓取缓存、脚本输出）调 `asset_path`（`zone: "scratch"`）拿路径，7 天后自动清理。代码仓里的文件照常直接写。',
].join('\n')

export interface AssetToolOrigin {
  readonly threadId?: string | null
  readonly messageId?: string | null
}

function curate(service: Assets, action: 'promote' | 'archive' | 'restore', assetId: string | undefined) {
  if (!assetId) throw new ValidationError({ message: '请先用 search 或 list 找到 assetId' })
  return service.update(assetId, action === 'promote' ? { inLibrary: true } : { status: action === 'archive' ? 'archived' : 'active' })
}

/**
 * Two tools and nothing else: one hands out a canonical path before writing, the other finds and
 * curates what was already written. Read-only background turns only get the search half.
 */
export function assetTools(service: Assets, origin: AssetToolOrigin = {}, options: { readonly readOnly?: boolean; readonly canCurate?: boolean } = {}): BrainTool[] {
  const readOnly = options.readOnly === true
  const find: BrainTool = {
    name: 'asset',
    ...(readOnly ? { readOnly: true } : {}),
    description: readOnly
      ? 'Search or list the user’s past deliverables and library documents by title, body text or path. Read-only: returns paths and metadata you can then read with the native read tool.'
      : 'Search, list and curate the user’s deliverables and library documents. Use search with q for a topic, list for the most recent ones, and promote (keep it in the library and protect it), archive or restore only when the user asks. Pass assetId from a previous search or list result.',
    parameters: readOnly ? ReadOnlyAssetToolInput : AssetToolInput,
    async execute(input, signal) {
      signal?.throwIfAborted()
      const action = readOnly ? decodeReadOnlyAsset(input) : decodeAsset(input)
      if (action.action === 'search' || action.action === 'list') {
        const query = {
          ...(action.action === 'search' && action.q ? { q: action.q } : {}),
          ...(action.scope ? { scope: action.scope } : {}),
          ...(action.kind ? { kind: action.kind } : {}),
          limit: action.limit ?? 10,
        }
        const result = service.list(query)
        return {
          rootDir: result.rootDir,
          total: result.total,
          items: result.items.map(({ id, title, relativePath, absolutePath, zone, kind, status, inLibrary, bytes, updatedAt }) =>
            ({ id, title, relativePath, absolutePath, zone, kind, status, inLibrary, bytes, updatedAt })),
        } as unknown as JsonValue
      }
      if (options.canCurate === false) throw new ValidationError({ message: '整理已有交付物需要用户指示。' })
      return curate(service, action.action, action.assetId) as unknown as JsonValue
    },
  }
  if (readOnly) return [find]

  const allocate: BrainTool = {
    name: 'asset_path',
    description: 'Reserve the canonical path for a file before writing it. Use zone "artifact" for anything the user will read or keep (reports, audits, architecture docs, long drafts, reviews, screenshots, exports) and zone "scratch" for recomputable intermediates (sub-agent prompt files, diffs, caches) which are cleaned up after 7 days. Pass a human title in the user’s language, the file extension (default md), or isDirectory true for a bundle of related files. Then write to the returned absolute path yourself, with bash, or by passing it to a Herdr sub-agent. Never write deliverables into /tmp or into memory/.',
    parameters: AssetPathToolInput,
    async execute(input, signal) {
      signal?.throwIfAborted()
      const request = decodePath(input)
      const allocation = service.allocate({
        zone: request.zone,
        title: request.title,
        ...(request.filename === undefined ? {} : { filename: request.filename }),
        ...(request.extension === undefined ? {} : { extension: request.extension }),
        ...(request.isDirectory === undefined ? {} : { isDirectory: request.isDirectory }),
        ...(request.focusId === undefined ? {} : { focusId: request.focusId }),
        ...(request.summary === undefined ? {} : { summary: request.summary }),
        threadId: origin.threadId ?? null,
        messageId: origin.messageId ?? null,
      })
      return { ...allocation, rootDir: service.rootDir } as unknown as JsonValue
    },
  }
  return [allocate, find]
}
