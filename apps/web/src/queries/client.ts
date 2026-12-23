import type { MessagePage } from '@damiao/contracts'
import { QueryCache, QueryClient, type InfiniteData } from '@tanstack/react-query'
import { clearDeliveredDrafts } from './sync.js'

export const reconcileStreamingDrafts = { reconcileStreamingDrafts: true } as const

export function createWorkspaceQueryClient() {
  const client = new QueryClient({
    queryCache: new QueryCache({
      onSuccess: (_result, query) => {
        if (!query.meta?.reconcileStreamingDrafts) return
        // Use the committed pages so the draft never disappears before its reply is visible.
        const data = query.state.data as InfiniteData<MessagePage>
        clearDeliveredDrafts(client, data.pages.flatMap((page) => page.messages))
      },
    }),
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  return client
}
