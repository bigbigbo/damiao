import { threadListLimit, type Thread, type ThreadId } from '@damiao/contracts'
import { useArchivedThreads } from '../queries/hooks.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { ReopenSideChatButton } from './ReopenSideChatButton.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

const updatedAtFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export function DataPrivacySettingsPanel({ api, onOpenThread, onReopenThread }: {
  readonly api: ApiClient
  readonly onOpenThread: (id: ThreadId) => void
  readonly onReopenThread: (thread: Thread) => Promise<unknown>
}) {
  const archived = useArchivedThreads(api, true)
  return (
    <Card>
      <CardHeader>
        <CardTitle>已归档旁聊</CardTitle>
        <CardDescription>归档的旁聊可只读查看。取消归档后会回到侧栏，可继续聊天。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 pb-4 text-xs text-[var(--damiao-text-muted)]">
        {archived.isPending ? <p role="status">正在加载已归档旁聊…</p> : null}
        {archived.isError ? (
          <div className="space-y-2">
            <p role="alert" className="text-[var(--damiao-danger-text)]">{formatApiError(archived.error)}</p>
            <Button type="button" variant="outline" size="xs" disabled={archived.isFetching} onClick={() => void archived.refetch()}>
              重试
            </Button>
          </div>
        ) : null}
        {archived.isSuccess && archived.threads.length === 0 ? <p>暂无已归档旁聊。</p> : null}
        {archived.threads.length > 0 ? (
          <ul className="divide-y divide-[var(--damiao-border-hairline)]">
            {archived.threads.map((thread) => {
              const title = thread.title?.trim() || '新旁聊'
              const updatedAt = Date.parse(thread.updatedAt)
              return (
                <li key={thread.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 py-2.5">
                  <div className="min-w-0">
                    <Button type="button" variant="ghost" size="sm" title={title} className="max-w-full justify-start px-0"
                      onClick={() => onOpenThread(thread.id)}>
                      <span className="truncate">{title}</span>
                    </Button>
                    <div>更新于 <time dateTime={thread.updatedAt}>{Number.isNaN(updatedAt) ? '未知' : updatedAtFormat.format(updatedAt)}</time></div>
                  </div>
                  <ReopenSideChatButton thread={thread} onReopenThread={onReopenThread} />
                </li>
              )
            })}
          </ul>
        ) : null}
        {archived.threads.length >= threadListLimit ? (
          <p>仅显示最近 {threadListLimit} 条，更早的旁聊可通过搜索会话查找。</p>
        ) : null}
      </CardContent>
    </Card>
  )
}
