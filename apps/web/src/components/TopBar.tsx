import { Dialog } from '@base-ui/react/dialog'
import { maxThreadTitleLength } from '@damiao/contracts'
import { ArrowLeft, Columns2, Menu, MessageSquare, Pencil, RefreshCw, Search } from 'lucide-react'
import type { Ref } from 'react'
import { useInlineRename } from '../hooks/useInlineRename.js'
import { GlassButton } from './liquid-glass/glass-button.js'
import { StatusDot } from './ui/status-dot.js'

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
          className="damiao-field h-7 w-[min(18rem,46vw)] min-w-0 rounded-md border px-2 text-sm font-semibold tracking-tight read-only:opacity-60"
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
    <header className="damiao-topbar pointer-events-none z-20 flex items-center justify-between gap-2 md:gap-3">
      <div className="damiao-topbar-title damiao-chrome-glass pointer-events-auto flex min-w-0 items-center gap-1 rounded-full px-2.5 md:gap-2 md:px-3.5">
        {showMobileNavigation ? (
          <Dialog.Trigger aria-label={hasUnread ? '打开导航菜单，有未读消息' : '打开导航菜单'} className="relative -ml-2 grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-[var(--damiao-text-primary)] hover:bg-[var(--damiao-surface-hover)] md:hidden">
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
            <span
              data-testid="topbar-archived-badge"
              className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-black/[0.06] bg-black/[0.035] px-2 py-0.5 text-[10.5px] font-medium leading-3.5 text-[var(--damiao-text-muted)] dark:border-white/[0.08] dark:bg-white/[0.05]"
            >
              已归档
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-black/[0.07] bg-black/[0.045] px-2 py-0.5 text-[10.5px] font-medium leading-3.5 text-[var(--damiao-text-secondary)] dark:border-white/[0.10] dark:bg-white/[0.08]">
              独立旁聊
            </span>
          )
        ) : null}
        {appVersionSlot ? <div ref={appVersionSlot} className="flex min-w-0 max-w-[40%] items-center gap-2" /> : null}
        {connectionState === 'reconnecting' || connectionState === 'resyncRequired' ? (
          <div className="flex shrink-0 items-center gap-2 rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)] px-2 py-0.5 text-[11px] text-[var(--damiao-text-secondary)] dark:border-amber-400/25 dark:bg-amber-500/10 dark:text-amber-200">
            <StatusDot tone="warning" />
            <span className="sr-only lg:not-sr-only">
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

      <div className="pointer-events-auto flex min-w-0 shrink-0 items-center gap-2">
        {appActionsSlot ? <div ref={appActionsSlot} className="damiao-chrome-glass flex items-center gap-1 rounded-full empty:hidden" /> : null}
        {showMiniAppSplitToggle ? (
          <GlassButton asChild material="tinted" size="sm" pull={false} className="damiao-glass-toolbar hidden! md:inline-flex!">
            <button
              type="button"
              onClick={onToggleMiniAppSplit}
              data-state={isMiniAppSplit ? 'open' : 'closed'}
              aria-label={isMiniAppSplit ? '全宽查看' : '分屏对话'}
              title={isMiniAppSplit ? '全宽查看' : '分屏对话'}
            >
              <Columns2 className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span className="hidden lg:inline">
                <span data-split-label="closed" aria-hidden="true">分屏对话</span>
                <span data-split-label="open" aria-hidden="true">全宽查看</span>
              </span>
            </button>
          </GlassButton>
        ) : null}
        {onReturnMain ? (
          <GlassButton asChild material="tinted" size="sm" pull={false} className="damiao-glass-toolbar">
            <button type="button" onClick={onReturnMain} aria-label="返回主对话" title="返回主对话">
              {isSideChat ? <ArrowLeft className="size-3.5" strokeWidth={1.5} /> : <MessageSquare className="size-3.5" strokeWidth={1.5} />}
              <span className="hidden lg:inline">返回主对话</span>
            </button>
          </GlassButton>
        ) : null}
        {onSearchConversations ? (
          <GlassButton asChild material="tinted" size="sm" pull={false} className="damiao-glass-toolbar w-10 md:w-auto">
            <button
              type="button"
              onClick={onSearchConversations}
              aria-label="搜索会话"
              title={`搜索会话 (${searchShortcutLabel()})`}
              aria-keyshortcuts="Meta+K Control+K"
              data-testid="topbar-search-button"
            >
              <Search className="size-4 md:size-3.5" aria-hidden="true" strokeWidth={1.5} />
              <span className="hidden text-[12px] lg:inline">搜索</span>
              <kbd className="hidden font-sans text-[10.5px] text-[var(--damiao-text-secondary)] md:inline">{searchShortcutLabel()}</kbd>
            </button>
          </GlassButton>
        ) : null}
      </div>
    </header>
  )
}
