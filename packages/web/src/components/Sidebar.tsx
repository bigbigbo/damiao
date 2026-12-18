import { Dialog } from '@base-ui/react/dialog'
import { defaultAssistantName, maxThreadTitleLength, type Bootstrap, type LiveActivitySnapshot, type Thread, type ThreadId } from '@damiao/contracts'
import { AppWindow, CalendarClock, ChevronDown, ChevronRight, Library, ListTodo, MessageSquare, MessagesSquare, Monitor, Moon, PanelLeftClose, PanelLeftOpen, Pencil, Plus, Settings, Sun, X } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useInlineRename } from '../hooks/useInlineRename.js'
import { threadConversation } from '../services/conversationStorage.js'
import type { UnreadCounts } from '../services/conversationUnread.js'
import type { SettingsTab } from '../machines/workspaceMachine.js'
import type { WorkspaceLayoutState } from '../router.js'
import { nextThemeMode, THEME_MODE_LABELS, useTheme } from '../services/theme.js'
import { damiaoMoodLabel, type DamiaoMood } from '../services/assistantMood.js'
import { cn } from './ui/cn.js'
import { StatusDot, type StatusDotTone } from './ui/status-dot.js'
import { DamiaoLiveDesk } from './DamiaoLiveDesk.js'

const selectedEntry = 'bg-[var(--damiao-surface-active-pill)] text-[var(--damiao-text-primary)] shadow-[var(--damiao-shadow-pill)] ring-1 ring-[var(--damiao-border-hairline)]'
const idleEntry = 'text-[var(--damiao-text-secondary)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)]'
const themeIcons = { system: Monitor, light: Sun, dark: Moon }

function UnreadIndicator({ count, collapsed }: { count: number; collapsed: boolean }) {
  if (!count) return null
  return (
    <span
      aria-hidden="true"
      data-unread={collapsed ? 'dot' : 'count'}
      className={collapsed
        ? 'absolute left-1 top-0.5 size-2 rounded-full bg-amber-600 ring-2 ring-[var(--damiao-bg-sidebar)] dark:bg-amber-400'
        : 'shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold leading-3 text-amber-950 tabular-nums dark:bg-[var(--damiao-warning-surface)] dark:text-[var(--damiao-warning-text)]'}
    >
      {collapsed ? null : count > 99 ? '99+' : count}
    </span>
  )
}

const rowAction = 'flex size-5 cursor-pointer items-center justify-center rounded text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)] focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 disabled:cursor-default'

interface SideChatEntryProps {
  readonly thread: Thread
  readonly collapsed: boolean
  readonly mobile: boolean
  readonly selected: boolean
  readonly unread: number
  readonly closing: boolean
  readonly onSelect?: (threadId: ThreadId) => void
  readonly onClose?: (thread: Thread) => void
  readonly onRename?: (thread: Thread, title: string) => Promise<unknown>
}

function SideChatEntry({
  thread, collapsed, mobile, selected, unread, closing, onSelect, onClose, onRename,
}: SideChatEntryProps) {
  const rename = useInlineRename((title) => onRename?.(thread, title) ?? Promise.resolve())
  const displayTitle = thread.title?.trim() || '新旁聊'
  const renamable = Boolean(onRename) && !collapsed

  if (rename.editing && renamable) {
    return (
      <div className="px-0.5 py-0.5">
        <input
          {...rename.inputProps}
          type="text"
          data-testid={`sidebar-thread-rename-input-${thread.id}`}
          aria-label="重命名旁聊"
          maxLength={maxThreadTitleLength}
          className="damiao-field w-full rounded-xl border px-2 py-1 text-[12px] read-only:opacity-60"
        />
        {rename.error ? (
          <p role="alert" className="px-1 pt-0.5 text-[10px] text-[var(--damiao-text-secondary)]">{rename.error}</p>
        ) : null}
      </div>
    )
  }

  return (
    <div className="group relative">
      <button
        type="button"
        data-testid={`sidebar-thread-${thread.id}`}
        onClick={() => onSelect?.(thread.id)}
        onDoubleClick={renamable ? () => rename.start(thread.title ?? '') : undefined}
        title={displayTitle}
        aria-label={unread ? `${displayTitle}，${unread} 条未读` : undefined}
        className={cn(
          'flex w-full items-center gap-2 rounded-xl py-1.5 pl-2.5 text-[12px] transition-colors cursor-pointer',
          onClose ? (renamable ? 'pr-12' : 'pr-8') : 'pr-2.5',
          mobile && onClose && (renamable ? 'pr-18' : 'pr-11'),
          collapsed && 'relative h-9 justify-center px-0',
          selected ? selectedEntry : idleEntry,
          unread > 0 && 'font-semibold text-[var(--damiao-text-primary)]',
        )}
      >
        <MessagesSquare className="h-3.5 w-3.5 shrink-0 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
        <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-left'}>{displayTitle}</span>
        <UnreadIndicator count={unread} collapsed={collapsed} />
      </button>
      <div className={cn('absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-0.5', collapsed && 'right-0 top-0 translate-y-0 gap-0')}>
        {renamable ? (
          <button
            type="button"
            data-testid={`sidebar-thread-rename-${thread.id}`}
            aria-label={`重命名旁聊：${displayTitle}`}
            title="重命名旁聊"
            onClick={() => rename.start(thread.title ?? '')}
            className={cn(rowAction, mobile ? 'h-9 w-8' : 'pointer-fine:opacity-0')}
          >
            <Pencil className="size-3" strokeWidth={1.5} />
          </button>
        ) : null}
        {onClose ? (
          <button
            type="button"
            aria-label={`关闭旁聊：${displayTitle}`}
            title="关闭旁聊"
            disabled={closing}
            onClick={() => onClose(thread)}
            className={cn(rowAction, mobile ? 'h-9 w-8' : 'pointer-fine:opacity-0', collapsed && 'size-4')}
          >
            <X className="size-3" strokeWidth={1.5} />
          </button>
        ) : null}
      </div>
    </div>
  )
}

export interface SidebarProps {
  readonly streamingStepLabel?: string | null
  readonly assistantName?: string
  readonly assistantMood?: DamiaoMood
  readonly liveActivity?: LiveActivitySnapshot | null
  readonly collapsed?: boolean
  readonly className?: string
  readonly mobile?: boolean
  readonly onToggleCollapsed?: () => void
  readonly layoutState: WorkspaceLayoutState
  readonly activeThreadId?: ThreadId | null
  readonly activeMiniAppId: string | null
  readonly unreadCounts?: UnreadCounts
  readonly openScheduleCount?: number
  readonly hasScheduleAttention?: boolean
  readonly threads?: ReadonlyArray<Thread>
  readonly archivedThreads?: ReadonlyArray<Thread>
  readonly miniApps: Bootstrap['enabledMiniApps']
  readonly connectionTone: StatusDotTone
  readonly connectionLabel: string
  readonly onSelectMain: () => void
  readonly onSelectFocus?: () => void
  readonly onSelectSchedules?: () => void
  readonly onSelectLibrary?: () => void
  readonly onSelectThread?: (threadId: ThreadId) => void
  readonly onCreateSideChat?: (title?: string) => Promise<void> | void
  readonly onCloseSideChat?: (thread: Thread) => void
  readonly onRenameSideChat?: (thread: Thread, title: string) => Promise<unknown>
  readonly closingThread?: boolean
  readonly onSelectMiniApp: (appId: string) => void
  readonly onOpenSettings: (tab?: SettingsTab) => void
}

export function Sidebar({
  streamingStepLabel,
  assistantName = defaultAssistantName,
  assistantMood = 'idle',
  liveActivity = null,
  collapsed = false,
  className,
  mobile = false,
  onToggleCollapsed,
  layoutState,
  activeThreadId = null,
  activeMiniAppId,
  unreadCounts = {},
  openScheduleCount,
  hasScheduleAttention = false,
  threads = [],
  archivedThreads = [],
  miniApps,
  connectionTone,
  connectionLabel,
  onSelectMain,
  onSelectFocus,
  onSelectSchedules,
  onSelectLibrary,
  onSelectThread,
  onCreateSideChat,
  onCloseSideChat,
  onRenameSideChat,
  closingThread = false,
  onSelectMiniApp,
  onOpenSettings,
}: SidebarProps) {
  const [creatingSideChat, setCreatingSideChat] = useState(false)
  const [sideChatTitle, setSideChatTitle] = useState('')
  const [submittingSideChat, setSubmittingSideChat] = useState(false)
  const activeArchivedId = layoutState === 'focusedThread'
    && activeThreadId !== null
    && archivedThreads.some((thread) => thread.id === activeThreadId)
    ? activeThreadId
    : null
  const [archivedExpanded, setArchivedExpanded] = useState(() => activeArchivedId !== null)
  const archivedListId = mobile ? 'sidebar-archived-list-mobile' : 'sidebar-archived-list'
  useEffect(() => {
    if (activeArchivedId !== null) {
      setArchivedExpanded(true)
    }
  }, [activeArchivedId])
  const { mode, cycleMode } = useTheme()
  const ThemeIcon = themeIcons[mode]
  const themeLabel = THEME_MODE_LABELS[mode]
  const themeAction = `外观：${themeLabel}，切换到${THEME_MODE_LABELS[nextThemeMode(mode)]}`

  const mainUnread = unreadCounts.main ?? 0
  const isMainActive = layoutState === 'mainOnly'
  const isFocusActive = layoutState === 'focusView'
  const isSchedulesActive = layoutState === 'schedulesView'
  const isLibraryActive = layoutState === 'libraryView'
  const schedulesLabel = `定时任务${openScheduleCount === undefined ? '' : `，${openScheduleCount} 项未结束`}${hasScheduleAttention ? '，有异常' : ''}`
  const toggleLabel = collapsed ? '展开侧栏' : '收起侧栏'
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose
  const iconEntry = collapsed && 'relative h-9 justify-center px-0'

  async function handleSubmitSideChat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!onCreateSideChat || submittingSideChat) return
    setSubmittingSideChat(true)
    try {
      const trimmed = sideChatTitle.trim()
      await onCreateSideChat(trimmed.length > 0 ? trimmed : undefined)
      setSideChatTitle('')
      setCreatingSideChat(false)
    } finally {
      setSubmittingSideChat(false)
    }
  }

  return (
    <aside data-collapsed={collapsed} className={cn('damiao-sidebar flex h-full shrink-0 flex-col border-r border-[var(--damiao-border-hairline)] bg-[var(--damiao-bg-sidebar)] select-none', mobile ? 'damiao-safe-inline damiao-safe-top damiao-safe-bottom w-full shadow-xl [&_nav_button]:min-h-10' : collapsed ? 'w-[64px]' : 'w-[212px]', className)}>
      <div className={cn('flex h-[70px] shrink-0 gap-1 pt-4', collapsed ? 'flex-col-reverse items-center justify-end px-1 pb-1' : 'items-start justify-between px-4 pb-3')}>
        <div className="min-w-0">
          <div className={cn('truncate text-[15px] font-semibold tracking-tight text-[var(--damiao-text-primary)]', collapsed && 'sr-only')} title={assistantName}>
            {assistantName}
          </div>
          <span role="status" className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--damiao-text-secondary)]" title={connectionLabel}>
            <StatusDot tone={connectionTone} className={connectionTone === 'active' ? 'shadow-[0_0_0_3px_rgba(16,185,129,0.16)]' : undefined} />
            <span className={collapsed ? 'sr-only' : 'truncate'}>{assistantMood === 'resting' ? connectionLabel : damiaoMoodLabel[assistantMood]}</span>
          </span>
        </div>
        {mobile ? (
          <Dialog.Close aria-label="关闭导航菜单" className={cn('grid size-10 shrink-0 cursor-pointer place-items-center rounded-lg', idleEntry)}>
            <X className="size-5" strokeWidth={1.5} />
          </Dialog.Close>
        ) : onToggleCollapsed ? (
          <button type="button" title={toggleLabel} aria-label={toggleLabel} aria-expanded={!collapsed}
            onClick={onToggleCollapsed} className={cn('grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg', idleEntry)}>
            <ToggleIcon className="size-4" strokeWidth={1.5} />
          </button>
        ) : null}
      </div>

      <nav className={cn('flex flex-1 flex-col gap-5 overflow-y-auto px-2.5 py-3', collapsed && 'gap-3 px-2')}>
        <div className="flex flex-col gap-1">
          <button
            type="button"
            data-testid="sidebar-main-button"
            onClick={onSelectMain}
            title="主对话"
            aria-label={mainUnread ? `主对话，${mainUnread} 条未读` : undefined}
            className={cn(
              'flex w-full items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors cursor-pointer',
              iconEntry, isMainActive ? selectedEntry : idleEntry,
              mainUnread > 0 && 'font-semibold text-[var(--damiao-text-primary)]',
            )}
          >
            <MessageSquare className="h-4 w-4 shrink-0" strokeWidth={1.5} />
            <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-left'}>主对话</span>
            <UnreadIndicator count={mainUnread} collapsed={collapsed} />
          </button>

          {onSelectFocus ? (
            <button
              type="button"
              data-testid="sidebar-focus-button"
              onClick={onSelectFocus}
              title="在跟的事"
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors cursor-pointer',
                iconEntry, isFocusActive ? selectedEntry : idleEntry,
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <ListTodo className="h-4 w-4 shrink-0" strokeWidth={1.5} />
                <span className={collapsed ? 'sr-only' : 'truncate'}>在跟的事</span>
              </span>
            </button>
          ) : null}

          {onSelectSchedules ? (
            <button
              type="button"
              data-testid="sidebar-schedules-button"
              onClick={onSelectSchedules}
              title={schedulesLabel}
              aria-label={schedulesLabel}
              aria-current={isSchedulesActive ? 'page' : undefined}
              className={cn(
                'flex w-full items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors cursor-pointer',
                iconEntry, isSchedulesActive ? selectedEntry : idleEntry,
              )}
            >
              <CalendarClock className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-left'}>定时任务</span>
              {!collapsed && openScheduleCount !== undefined ? (
                <span aria-hidden="true" className="shrink-0 rounded-full bg-[var(--damiao-surface-chip)] px-1.5 py-0.5 text-[10px] leading-3 text-[var(--damiao-text-secondary)] tabular-nums">
                  {openScheduleCount}
                </span>
              ) : null}
              {hasScheduleAttention || (collapsed && Boolean(openScheduleCount)) ? (
                <span aria-hidden="true" data-schedule-indicator={hasScheduleAttention ? 'warning' : 'active'} className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  hasScheduleAttention ? 'bg-[var(--damiao-warning-text)]/75' : 'bg-[var(--damiao-success-text)]/70',
                  collapsed && 'absolute right-2 top-1.5 ring-2 ring-[var(--damiao-bg-sidebar)]',
                )} />
              ) : null}
            </button>
          ) : null}

          {onSelectLibrary ? (
            <button
              type="button"
              data-testid="sidebar-library-button"
              onClick={onSelectLibrary}
              title="资料库"
              className={cn(
                'flex w-full items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors cursor-pointer',
                iconEntry, isLibraryActive ? selectedEntry : idleEntry,
              )}
            >
              <Library className="h-4 w-4 shrink-0" strokeWidth={1.5} />
              <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-left'}>资料库</span>
            </button>
          ) : null}
        </div>

        <div data-testid="sidebar-sidechats-section" role="group" aria-label="旁聊" className={cn('flex flex-col gap-1', collapsed && 'border-t border-[var(--damiao-border-hairline)] pt-2')}>
          <div className={cn('flex items-center justify-between px-2.5 pb-1', collapsed && 'justify-center px-0 pb-0')}>
            <span className={cn('text-[11px] font-medium tracking-wider text-[var(--damiao-text-muted)]', collapsed && 'sr-only')}>
              旁聊
            </span>
            {onCreateSideChat ? (
              <button
                type="button"
                data-testid="sidebar-new-sidechat-button"
                onClick={() => {
                  if (collapsed) {
                    onToggleCollapsed?.()
                    setCreatingSideChat(true)
                  } else setCreatingSideChat((prev) => !prev)
                }}
                aria-label="新建独立旁聊"
                title="新建独立旁聊"
                className={cn('inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer', collapsed && 'size-9 justify-center rounded-xl', idleEntry)}
              >
                <Plus className={collapsed ? 'size-4' : 'size-3'} strokeWidth={1.75} />
                {!collapsed ? <span>新建</span> : null}
              </button>
            ) : null}
          </div>

          {creatingSideChat && !collapsed && onCreateSideChat ? (
            <form
              data-testid="sidebar-sidechat-form"
              onSubmit={(event) => void handleSubmitSideChat(event)}
              className="mb-1 flex flex-col gap-1.5 rounded-xl border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-card)]/90 p-2.5 shadow-[var(--damiao-shadow-card)]"
            >
              <input
                type="text"
                name="sideChatTitle"
                value={sideChatTitle}
                onChange={(event) => setSideChatTitle(event.target.value)}
                placeholder="旁聊主题（留空则随首句自动命名）"
                disabled={submittingSideChat}
                autoFocus
                className="damiao-field w-full rounded border px-2 py-1 text-xs bg-[var(--damiao-surface-recessed)]/50 focus:bg-[var(--damiao-surface-elevated)]"
              />
              <div className="flex items-center justify-end gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setCreatingSideChat(false)
                    setSideChatTitle('')
                  }}
                  aria-label="取消新建旁聊"
                  className="inline-flex h-6 w-6 items-center justify-center rounded text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-primary)] cursor-pointer"
                >
                  <X className="h-3 w-3" strokeWidth={1.5} />
                </button>
                <button
                  type="submit"
                  disabled={submittingSideChat}
                  data-testid="sidebar-create-sidechat-submit"
                  className="rounded bg-[var(--damiao-choice-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--damiao-choice-text)] hover:bg-[var(--damiao-choice-hover)] disabled:opacity-50 cursor-pointer"
                >
                  {submittingSideChat ? '创建中' : '开启旁聊'}
                </button>
              </div>
            </form>
          ) : null}

          {threads.length === 0 ? (!collapsed ? (
            <div className="px-2.5 py-1.5 text-[11px] text-[var(--damiao-text-muted)]">
              尚无独立旁聊 · 点击右上角新建
            </div>
          ) : null) : (
            <div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
              {threads.map((thread) => (
                <SideChatEntry
                  key={thread.id}
                  thread={thread}
                  collapsed={collapsed}
                  mobile={mobile}
                  selected={layoutState === 'focusedThread' && activeThreadId === thread.id}
                  unread={unreadCounts[threadConversation(thread.id)] ?? 0}
                  closing={closingThread}
                  onSelect={onSelectThread}
                  onClose={onCloseSideChat}
                  onRename={onRenameSideChat}
                />
              ))}
            </div>
          )}

          {!collapsed && archivedThreads.length > 0 ? (
            <div data-testid="sidebar-archived-section" className="mt-0.5 flex flex-col gap-0.5">
              <button
                type="button"
                data-testid="sidebar-archived-toggle"
                aria-expanded={archivedExpanded}
                aria-controls={archivedExpanded ? archivedListId : undefined}
                onClick={() => setArchivedExpanded((prev) => !prev)}
                className="flex w-full cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] text-[var(--damiao-text-muted)] transition-colors hover:text-[var(--damiao-text-secondary)]"
              >
                {archivedExpanded
                  ? <ChevronDown className="size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  : <ChevronRight className="size-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />}
                <span className="truncate">已归档 ({archivedThreads.length})</span>
              </button>
              {archivedExpanded ? (
                <div
                  id={archivedListId}
                  data-testid="sidebar-archived-list"
                  className="flex max-h-40 flex-col gap-0.5 overflow-y-auto"
                >
                  {archivedThreads.map((thread) => {
                    const displayTitle = thread.title?.trim() || '新旁聊'
                    const selected = layoutState === 'focusedThread' && activeThreadId === thread.id
                    return (
                      <button
                        key={thread.id}
                        type="button"
                        data-testid={`sidebar-archived-thread-${thread.id}`}
                        data-selected={selected ? 'true' : undefined}
                        onClick={() => onSelectThread?.(thread.id)}
                        title={displayTitle}
                        className={cn(
                          'flex w-full cursor-pointer items-center rounded-xl px-2.5 py-1 text-[11.5px] transition-colors',
                          selected
                            ? selectedEntry
                            : 'text-[var(--damiao-text-muted)] hover:bg-[var(--damiao-surface-hover)] hover:text-[var(--damiao-text-secondary)]',
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate text-left">{displayTitle}</span>
                      </button>
                    )
                  })}
                  {archivedThreads.length >= 100 ? (
                    <div
                      data-testid="sidebar-archived-cap-hint"
                      className="px-2.5 py-1 text-[10.5px] text-[var(--damiao-text-muted)]/80"
                    >
                      仅显示最近 100 条
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div role="group" aria-label="我的应用" className={cn('flex flex-col gap-1', collapsed && miniApps.length > 0 && 'border-t border-[var(--damiao-border-hairline)] pt-2')}>
          <div className={cn('px-2.5 pb-1 text-[11px] font-medium tracking-wider text-[var(--damiao-text-muted)]', collapsed && 'sr-only')}>
            我的应用
          </div>
          {miniApps.length === 0 ? (!collapsed ? (
            <div className="px-2.5 py-1.5 text-[11px] text-[var(--damiao-text-muted)]">
              尚无常驻小应用
            </div>
          ) : null) : (
            miniApps.map((app) => {
              const selected =
                (layoutState === 'miniAppFull' || layoutState === 'mainWithMiniApp')
                && activeMiniAppId === app.id
              return (
                <button
                  key={app.id}
                  type="button"
                  onClick={() => onSelectMiniApp(app.id)}
                  title={app.name}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-[13px] transition-colors cursor-pointer',
                    iconEntry, selected ? selectedEntry : idleEntry,
                  )}
                >
                  <AppWindow className="h-4 w-4 shrink-0" strokeWidth={1.5} />
                  <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate text-left'}>{app.name}</span>
                  {app.version && !collapsed ? (
                    <span className="shrink-0 font-mono text-[10px] text-[var(--damiao-text-muted)]">
                      {app.version}
                    </span>
                  ) : null}
                </button>
              )
            })
          )}
        </div>
      </nav>

      <DamiaoLiveDesk streamingStepLabel={streamingStepLabel} onOpenFocus={onSelectFocus} assistantName={assistantName} mood={assistantMood} liveActivity={liveActivity}
        unreadTotal={Object.values(unreadCounts).reduce<number>((total, count) => total + (count ?? 0), 0)}
        collapsed={collapsed} mobile={mobile} />
      <div className={cn('flex shrink-0 items-center gap-0.5 border-t border-[var(--damiao-border-hairline)] px-2.5 py-1', collapsed && 'flex-col px-2')}>
        <button
          type="button"
          data-testid="sidebar-settings-button"
          onClick={() => onOpenSettings()}
          title="设置"
          className={cn('flex items-center gap-2 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors cursor-pointer', collapsed ? 'w-full' : 'flex-1', mobile && 'min-h-10', iconEntry, idleEntry)}
        >
          <Settings className="h-4 w-4 shrink-0" strokeWidth={1.5} />
          <span className={collapsed ? 'sr-only' : undefined}>设置</span>
        </button>
        <button
          type="button"
          data-testid="sidebar-theme-button"
          aria-label={themeAction}
          title={themeAction}
          onClick={cycleMode}
          className={cn('flex h-9 items-center gap-1.5 rounded-xl px-2 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)] cursor-pointer', collapsed && 'w-full', mobile && 'min-h-10', iconEntry, idleEntry)}
        >
          <ThemeIcon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.5} />
          {!collapsed ? themeLabel : null}
        </button>
      </div>
    </aside>
  )
}
