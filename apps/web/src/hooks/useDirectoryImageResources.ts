import type { AssetDirectoryEntry } from '@damiao/contracts'
import { Effect } from 'effect'
import { useEffect, useMemo, useState } from 'react'
import type { ApiClient } from '../services/api.js'
import { formatApiError, HttpError } from '../services/errors.js'

const EMPTY: Readonly<Record<string, string>> = {}

export function useDirectoryImageResources(api: ApiClient, id: string, entries: readonly AssetDirectoryEntry[]) {
  const source = useMemo(() => ({ api, id, entries }), [api, id, entries])
  const [images, setImages] = useState({ source, urls: EMPTY, errors: EMPTY })
  if (images.source !== source) setImages({ source, urls: EMPTY, errors: EMPTY })

  useEffect(() => {
    if (source.entries.length === 0) return
    const controller = new AbortController()
    const createdUrls: string[] = []
    let active = true
    for (const { name } of source.entries) {
      void Effect.runPromise(source.api.fetchAssetBlob(source.id, controller.signal, name))
        .then((blob) => {
          if (!active) return
          const url = URL.createObjectURL(blob)
          createdUrls.push(url)
          setImages((prev) => prev.source === source ? { ...prev, urls: { ...prev.urls, [name]: url } } : prev)
        })
        .catch((cause) => {
          if (!active) return
          const error = cause instanceof HttpError ? cause.message : formatApiError(cause)
          setImages((prev) => prev.source === source ? { ...prev, errors: { ...prev.errors, [name]: error } } : prev)
        })
    }
    return () => {
      active = false
      controller.abort()
      for (const url of createdUrls) URL.revokeObjectURL(url)
    }
  }, [source])

  return { source, imageUrls: images.urls, imageErrors: images.errors }
}
