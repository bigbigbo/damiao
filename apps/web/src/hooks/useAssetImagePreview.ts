import { Effect } from 'effect'
import { useEffect, useState } from 'react'
import type { ApiClient } from '../services/api.js'
import { formatApiError, HttpError } from '../services/errors.js'

export function useAssetImagePreview(api: ApiClient | undefined, id: string, revision: string) {
  const [result, setResult] = useState<{ api: ApiClient; id: string; revision: string; url?: string; error?: string }>()
  useEffect(() => {
    if (!api) return
    const controller = new AbortController()
    let url: string | undefined
    void Effect.runPromise(api.fetchAssetBlob(id, controller.signal)).then((blob) => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setResult({ api, id, revision, url })
    }).catch((cause) => {
      if (controller.signal.aborted) return
      setResult({ api, id, revision, error: cause instanceof HttpError ? cause.message : formatApiError(cause) })
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [api, id, revision])
  return result?.api === api && result?.id === id && result.revision === revision ? result : undefined
}
