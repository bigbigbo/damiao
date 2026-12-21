import { Dialog } from '@base-ui/react/dialog'
import { maxThreadTitleLength } from '@damiao/contracts'
import { ArrowLeft, Columns2, Menu, MessageSquare, Pencil, RefreshCw, Search } from 'lucide-react'
import type { Ref } from 'react'
import { useInlineRename } from '../hooks/useInlineRename.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { cn } from './ui/cn.js'
import { StatusDot } from './ui/status-dot.js'

const pill = 'h-10 rounded-full px-2.5 shadow-2xs md:h-7 md:px-3'
const idlePill = 'border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-elevated)]/65 text-[var(--damiao-text-secondary)] hover:border-[var(--damiao-border-strong)] hover:bg-[var(--damiao-surface-elevated)] hover:text-[var(--damiao-text-primary)]'
const openPill = 'border-transparent bg-stone-800 text-[#faf8f5] hover:bg-stone-700 dark:bg-[var(--damiao-choice-bg)] dark:text-[var(--damiao-choice-text)] dark:hover:bg-[var(--damiao-choice-hover)]'

function searchShortcutLabel() {
  return typeof window !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(window.navigator.platform) ? '⌘K' : 'Ctrl+K'
}

export interface TopBarProps {
  readonly title: string
  readonly isSideChat?: boolean
  readonly sideChatBadge?: 'open' | 'archived'
  readonly hasUnread?: boolean
  readonly showMobileNavigation?: boolean
  readonly connectionState: 'needsToken' | 'bootstrapping' | 'streaming' | 'reconnecting' | 'resyncRequired'
  readonly connectionError: string | null
  readonly showMiniAppSplitToggle: boolean
  readonly isMiniAppSplit: boolean
  readonly appVersionSlot?: Ref<HTMLDivElement>
  readonly appActionsSlot?: Ref<HTMLDivElement>
  /** Stable identity of the renamable target so switching or closing threads resets inline edit state. */
  readonly renameTargetId?: string
  /** Raw stored title seeded into the inline editor; falls back to the displayed title. */
  readonly editableTitle?: string
  readonly onRenameTitle?: (title: string) => Promise<unknown>
  readonly onSearchConversations?: () => void
  readonly onReturnMain?: () => void
  readonly onToggleMiniAppSplit: () => void
  readonly onRetryConnection: () => void
}

interface TopBarTitleProps {
  readonly title: string
  readonly editableTitle?: string
  readonly onRenameTitle?: (title: string) => Promise<unknown>
}

function TopBarTitle({ title, editableTitle, onRenameTitle }: TopBarTitleProps) {
  const rename = useInlineRename(onRenameTitle ?? (() => Promise.resolve()))
  const startRename = onRenameTitle ? () => rename.start(editableTitle ?? title) : undefined

  if (rename.editing && startRename) {
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <input
          {...rename.inputProps}
          type="text"
          data-testid="topbar-title-input"
          aria-label="重命名旁聊"
          maxLength={maxThreadTitleLength}
          className="damiao-field h-7 w-[min(18rem,46vw)] min-w-24 rounded-md border px-2 text-sm font-semibold tracking-tight read-only:opacity-60"
        />
        {rename.error ? (
          <span
            role="alert"
            title={rename.error}
            className="min-w-0 truncate text-[11px] text-[var(--damiao-text-secondary)] dark:text-amber-200"
          >
            {rename.error}
          </span>
        ) : null}
      </div>
    )
  }

  return (
    <>
      <h1
        className="truncate text-sm font-semibold tracking-tight text-[var(--damiao-text-primary)]"
        title={title}
        onDoubleClick={startRename}
      >
        {title}
      </h1>
      {startRename ? (
        <button
          type="button"
          data-testid="topbar-rename-button"
          onClick={startRename}
          aria-label="重命名旁聊"
          title="重命名旁聊"
          className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)]"
        >
          <Pencil className="size-3.5" strokeWidth={1.5} />
        </button>
      ) : null}
    </>
  )
}

export function TopBar({
  title,
  isSideChat = false,
  sideChatBadge,
  hasUnread = false,
  showMobileNavigation,
  connectionState,
  connectionError,
  showMiniAppSplitToggle,
  isMiniAppSplit,
  appVersionSlot,
  appActionsSlot,
  renameTargetId,
  editableTitle,
  onRenameTitle,
  onSearchConversations,
  onReturnMain,
  onToggleMiniAppSplit,
  onRetryConnection,
}: TopBarProps) {
  return (
    <header className="damiao-safe-header sticky top-0 z-10 flex shrink-0 items-center justify-between gap-2 border-b border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-glass)] px-3 backdrop-blur-md md:gap-3 md:px-5">
      <div className="flex min-w-0 items-center gap-1 md:gap-2">
        {showMobileNavigation ? (
          <Dialog.Trigger aria-label={hasUnread ? '打开导航菜单，有未读消息' : '打开导航菜单'} className="relative -ml-1 grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--damiao-text-primary)] hover:bg-[var(--damiao-surface-hover)] md:hidden">
            <Menu className="size-5" strokeWidth={1.5} />
            {hasUnread ? <span aria-hidden="true" data-unread="dot" className="absolute right-1.5 top-1.5 size-2 rounded-full bg-amber-600 ring-2 ring-[var(--damiao-bg-canvas)] dark:bg-amber-400" /> : null}
          </Dialog.Trigger>
        ) : null}
        <TopBarTitle
          key={renameTargetId ?? 'static'}
          title={title}
          editableTitle={editableTitle}
          onRenameTitle={onRenameTitle}
        />
        {sideChatBadge ? (
          sideChatBadge === 'archived' ? (
            <Badge variant="outline" data-testid="topbar-archived-badge" className="shrink-0 px-1.5 text-[10px] text-[var(--damiao-text-muted)]">
              已归档
            </Badge>
          ) : (
            <Badge variant="outline" className="shrink-0 px-1.5 text-[10px]">独立旁聊</Badge>
          )
        ) : null}
        {appVersionSlot ? <div ref={appVersionSlot} className="flex shrink-0 items-center gap-2" /> : null}
        {connectionState === 'reconnecting' || connectionState === 'resyncRequired' ? (
          <div className="flex shrink-0 items-center gap-2 rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)] px-2 py-0.5 text-[11px] text-[var(--damiao-text-secondary)] dark:border-amber-400/25 dark:bg-amber-500/10 dark:text-amber-200">
            <StatusDot tone="warning" />
            <span className="sr-only md:not-sr-only">
              {connectionState === 'resyncRequired' ? '正在重新同步快照' : '连接中断，自动重连中'}
            </span>
            {connectionState === 'reconnecting' ? (
              <button
                type="button"
                onClick={onRetryConnection}
                className="inline-flex items-center gap-1 font-medium text-[var(--damiao-text-primary)] hover:underline dark:text-amber-100 cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" strokeWidth={1.5} />
                重试
              </button>
            ) : null}
          </div>
        ) : null}
        {connectionError && connectionState === 'reconnecting' ? (
          <span className="hidden truncate text-[11px] text-[var(--damiao-text-muted)] xl:inline" title={connectionError}>
            {connectionError}
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 shrink-0 items-center gap-1.5">
        {appActionsSlot ? <div ref={appActionsSlot} className="flex items-center gap-1" /> : null}
        {showMiniAppSplitToggle ? (
          <Button
            variant={isMiniAppSplit ? 'subtle' : 'outline'}
            size="sm"
            onClick={onToggleMiniAppSplit}
            className={cn(pill, 'hidden md:inline-flex', isMiniAppSplit ? openPill : idlePill)}
            aria-label={isMiniAppSplit ? '全宽查看' : '分屏对话'}
            title={isMiniAppSplit ? '全宽查看' : '分屏对话'}
          >
            <Columns2 className="h-3.5 w-3.5" strokeWidth={1.5} />
            <span className="hidden lg:inline">{isMiniAppSplit ? '全宽查看' : '分屏对话'}</span>
          </Button>
        ) : null}
        {onReturnMain ? (
          <Button variant="ghost" size="sm" onClick={onReturnMain} aria-label="返回主对话" title="返回主对话"
            className="h-10 rounded-full px-2.5 text-[var(--damiao-text-secondary)] md:h-7">
            {isSideChat ? <ArrowLeft className="size-3.5" strokeWidth={1.5} /> : <MessageSquare className="size-3.5" strokeWidth={1.5} />}
            <span className="hidden lg:inline">返回主对话</span>
          </Button>
        ) : null}
        {onSearchConversations ? (
          <Button
            variant="outline"
            size="sm"
            onClick={onSearchConversations}
            aria-label="搜索会话"
            title={`搜索会话 (${searchShortcutLabel()})`}
            aria-keyshortcuts="Meta+K Control+K"
            data-testid="topbar-search-button"
            className={cn(pill, 'w-10 px-0 md:w-auto md:gap-1.5 md:px-2.5', idlePill)}
          >
            <Search className="size-4 md:size-3.5" aria-hidden="true" strokeWidth={1.5} />
            <span className="hidden text-[12px] lg:inline">搜索</span>
            <kbd className="hidden font-sans text-[10.5px] text-[var(--damiao-text-muted)] md:inline">{searchShortcutLabel()}</kbd>
          </Button>
        ) : null}
      </div>
    </header>
  )
}
