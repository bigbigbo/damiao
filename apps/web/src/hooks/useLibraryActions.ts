import type { AssetRecord, AssetUpdateInput } from '@damiao/contracts'
import { useReindexAssets, useRevealAsset, useUpdateAsset, useUploadLibraryFile } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { validateLibraryUpload } from '../tea/library.js'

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

export function useLibraryActions(api: ApiClient, onSelect: (id: string) => void, notice: (text: string) => void) {
  const update = useUpdateAsset(api)
  const reveal = useRevealAsset(api)
  const reindex = useReindexAssets(api)
  const upload = useUploadLibraryFile(api)

  async function run(action: () => Promise<string>) {
    try {
      notice(await action())
    } catch (error) {
      notice(formatApiError(error))
    }
  }

  return {
    busy: update.isPending || reindex.isPending || upload.isPending,
    revealing: reveal.isPending,
    reindexing: reindex.isPending,
    uploading: upload.isPending,
    reveal: (asset: AssetRecord) => void run(async () => {
      await reveal.mutateAsync(asset.id)
      return `已在 Finder 中显示「${asset.title}」`
    }),
    patch: (asset: AssetRecord, patch: AssetUpdateInput, done: string) => void run(async () => {
      await update.mutateAsync({ id: asset.id, patch })
      return done
    }),
    reindex: () => void run(async () => {
      const { indexed } = await reindex.mutateAsync()
      return `已重建索引，共 ${indexed} 项`
    }),
    upload(file: File) {
      const invalid = validateLibraryUpload(file.name, file.size)
      if (invalid) {
        notice(invalid)
        return
      }
      void run(async () => {
        const uploaded = await upload.mutateAsync({ filename: file.name, contentBase64: await encodeFileBase64(file) })
        onSelect(uploaded.id)
        return `已把「${uploaded.title}」收进资料库`
      })
    },
  }
}
