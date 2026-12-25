import type {
  AIConversationSearchResult, ConversationSearchHit, ConversationSearchInput, ThreadId,
} from '@damiao/contracts'
import { useQuery } from '@tanstack/react-query'
import { Effect } from 'effect'
import { Search, Sparkles } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { queryKeys } from '../queries/keys.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'
import { ModalDialog } from './ui/dialog.js'

interface SearchProps {
  readonly api: ApiClient
  readonly currentThreadId?: ThreadId | null
  readonly onSelect: (hit: ConversationSearchHit) => void
}

export function ConversationSearchDialog({ open, onOpenChange, ...props }: SearchProps & {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <ModalDialog title="搜索会话" open={open} onOpenChange={onOpenChange} initialFocus={inputRef}>
      {open ? <SearchContent {...props} inputRef={inputRef} /> : null}
    </ModalDialog>
  )
}

const roleLabel = { user: '你', assistant: '助手', system: '系统' }
const timestampFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

function SearchContent({ api, currentThreadId, onSelect, inputRef }: SearchProps & {
  readonly inputRef: RefObject<HTMLInputElement | null>
}) {
  const [raw, setRaw] = useState('')
  const [currentOnly, setCurrentOnly] = useState(false)
  const [debounced, setDebounced] = useState('')
  const [active, setActive] = useState(0)
  const [ai, setAI] = useState<{ result?: AIConversationSearchResult; error?: string; key: string }>()
  const aiRequest = useRef<AbortController | null>(null)
  const requestId = useRef(0)
  const listId = useId()
  const term = raw.trim()
  const threadId = currentOnly ? currentThreadId : undefined
  const currentScope = currentOnly && currentThreadId !== undefined
  const queryKey = [...queryKeys.conversationSearch, term, currentScope, threadId] as const
  const key = JSON.stringify(queryKey)
  const activeAI = ai?.key === key ? ai : undefined
  const input: ConversationSearchInput = { query: term, ...(currentScope ? { threadId } : {}) }
  const local = useQuery({
    queryKey,
    queryFn: ({ signal }) => Effect.runPromise(api.searchConversations(input, signal)),
    enabled: term.length > 0 && term === debounced,
    retry: false,
    gcTime: 0,
  })

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(term), 150)
    return () => clearTimeout(timer)
  }, [term])
  useLayoutEffect(() => {
    setAI(undefined)
    setActive(0)
    return () => {
      requestId.current += 1
      aiRequest.current?.abort()
      aiRequest.current = null
    }
  }, [key, currentThreadId])

  const localHits = term === debounced ? local.data?.hits ?? [] : []
  const hits = activeAI?.result?.hits.length ? activeAI.result.hits : localHits.map((hit) => ({ hit, explanation: null }))
  const activeIndex = Math.min(active, hits.length - 1)
  const loadingAI = Boolean(activeAI && !activeAI.result && !activeAI.error)
  const notice = activeAI?.error ?? activeAI?.result?.notice
    ?? (activeAI?.result && !activeAI.result.hits.length && localHits.length ? 'AI 未返回有效定位，已保留本地搜索结果。' : null)

  async function findWithAI() {
    if (!term || aiRequest.current) return
    const controller = new AbortController()
    const id = ++requestId.current
    aiRequest.current = controller
    inputRef.current?.focus()
    setAI({ key })
    try {
      const result = await Effect.runPromise(api.searchConversationsWithAI(input, controller.signal))
      if (requestId.current !== id) return
      setActive(0)
      setAI({ key, result })
    } catch (error) {
      if (requestId.current === id) setAI({ key, error: `AI 搜索失败，仍可使用本地搜索。 ${formatApiError(error)}` })
    } finally {
      if (requestId.current === id) aiRequest.current = null
    }
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || hits.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next = (activeIndex + delta + hits.length) % hits.length
      setActive(next)
      document.getElementById(`${listId}-${next}`)?.scrollIntoView?.({ block: 'nearest' })
    } else if (event.key === 'Enter') {
      event.preventDefault()
      onSelect(hits[activeIndex]!.hit)
    }
  }

  return (
    <div className="space-y-3 px-3 py-3 sm:px-5">
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-3 size-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="搜索关键词"
          aria-autocomplete="list"
          aria-expanded={hits.length > 0}
          aria-controls={listId}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
          maxLength={200}
          placeholder="搜索消息、旁聊标题或摘要"
          value={raw}
          onChange={(event) => setRaw(event.target.value)}
          onKeyDown={onInputKeyDown}
          className="damiao-field min-w-0 flex-1 py-2 pr-3 pl-9 text-sm"
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="搜索范围" className="flex gap-1">
          <Button size="xs" variant={currentScope ? 'ghost' : 'outline'} aria-pressed={!currentScope}
            onClick={() => setCurrentOnly(false)}>全部会话</Button>
          <Button size="xs" variant={currentScope ? 'outline' : 'ghost'} aria-pressed={currentScope}
            disabled={currentThreadId === undefined}
            onClick={() => setCurrentOnly(true)}>当前会话</Button>
        </div>
        <Button size="xs" variant="outline" disabled={!term || loadingAI}
          title="使用已配置的 AI 模型分析关键词和召回的历史片段"
          onClick={() => void findWithAI()}>
          <Sparkles className="size-3.5 shrink-0" strokeWidth={1.6} aria-hidden="true" />
          {loadingAI ? 'AI 查找中…' : 'AI 帮找'}
        </Button>
      </div>
      {notice ? (
        <p role="status" className="text-xs text-[var(--damiao-text-secondary)]">{notice}</p>
      ) : null}
      {term && hits.length === 0 && !activeAI?.result ? (
        <p role="status" className="px-2 py-3 text-xs text-[var(--damiao-text-secondary)]">
          {term !== debounced || local.isFetching ? '正在搜索…' : local.error ? formatApiError(local.error) : '没有匹配的会话记录'}
        </p>
      ) : null}
      {activeAI?.result && hits.length === 0 ? (
        <p role="status" className="px-2 py-3 text-xs text-[var(--damiao-text-secondary)]">没有找到相关会话记录</p>
      ) : null}
      <ul id={listId} role="listbox" aria-label="搜索结果" className={cn('space-y-1', hits.length > 0 && 'max-h-[50dvh] overflow-y-auto')}>
        {hits.map(({ hit, explanation }, index) => (
          <li
            key={hit.kind === 'message' ? hit.messageId : `thread:${hit.threadId}`}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
            onMouseMove={() => setActive(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelect(hit)}
            className={cn(
              'cursor-pointer rounded-xl border border-transparent px-3 py-2 text-sm',
              index === activeIndex && 'border-[var(--damiao-border-default)] bg-[var(--damiao-surface-hover)]',
            )}
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="font-medium">{hit.title || (hit.isMain ? '主对话' : '新旁聊')}</span>
              {!hit.isMain ? <span className="text-[var(--damiao-text-muted)]">旁聊</span> : null}
              {hit.status === 'closed' ? <span className="rounded bg-[var(--damiao-surface-recessed)] px-1.5 py-0.5">已归档</span> : null}
              <span className="text-[var(--damiao-text-muted)]">
                {hit.kind === 'message' ? roleLabel[hit.role] : hit.field === 'title' ? '标题' : '摘要'}
              </span>
              {Number.isFinite(Date.parse(hit.timestamp)) ? (
                <time className="ml-auto text-[var(--damiao-text-muted)]" dateTime={hit.timestamp}>
                  {timestampFormat.format(new Date(hit.timestamp))}
                </time>
              ) : null}
            </div>
            <p className="mt-1 whitespace-pre-wrap wrap-anywhere">
              {hit.snippet.map(({ text, match }, part) => match
                ? <mark key={part} className="rounded-sm bg-amber-300/45 text-inherit">{text}</mark>
                : <span key={part}>{text}</span>)}
            </p>
            {explanation ? <p className="mt-1 wrap-anywhere text-xs text-[var(--damiao-text-secondary)]">{explanation}</p> : null}
          </li>
        ))}
      </ul>
    </div>
  )
}
