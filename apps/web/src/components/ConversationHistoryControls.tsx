import { ArrowDown, ChevronDown } from 'lucide-react'
import type { useConversationHistory } from '../queries/hooks.js'
import { formatApiError, HttpError } from '../services/errors.js'
import { Button } from './ui/button.js'

export type ConversationHistory = ReturnType<typeof useConversationHistory>

export function ConversationHistoryControls({ history, onLatest }: {
  readonly history: ConversationHistory
  readonly onLatest: () => void
}) {
  const error = history.error instanceof HttpError && history.error.status === 404
    ? '找不到这条历史消息'
    : history.error ? formatApiError(history.error) : null

  return (
    <div className="damiao-chrome-glass flex flex-wrap items-center justify-center gap-2 rounded-2xl px-4 py-2.5 text-xs text-[var(--damiao-text-secondary)]">
      {error ? <span role="alert">{error}</span> : (
        <span role="status">{history.isLoading ? '正在定位历史消息…' : '正在查看历史消息'}</span>
      )}
      {error && !history.data ? (
        <Button variant="outline" size="xs" disabled={history.isFetching} onClick={() => void history.refetch()}>重试</Button>
      ) : null}
      {history.hasNextPage ? (
        <Button variant="outline" size="xs" disabled={history.isFetching} onClick={history.fetchNewer}>
          <ChevronDown className="size-3.5" aria-hidden="true" />
          {history.isFetchingNextPage ? '加载中…' : '加载更新消息'}
        </Button>
      ) : null}
      <Button variant="outline" size="xs" onClick={onLatest}>
        <ArrowDown className="size-3.5" aria-hidden="true" />
        回到最新
      </Button>
    </div>
  )
}
