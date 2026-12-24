import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  GenerateOrchestrationDraftInput,
  HerdrAvailabilityState,
  HerdrStatusSnapshot,
  LocalCliProbeItem,
  LocalCliProbeStatus,
  OrchestrationPreferencesPayload,
} from '@damiao/contracts'
import { Effect } from 'effect'
import { ArrowUpRight, ChevronDown, RefreshCw, SquareTerminal, TriangleExclamationPoint, WandSparkles } from 'lucide-react'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { queryKeys } from '../queries/keys.js'
import type { ApiClient } from '../services/api.js'
import { formatApiError, VersionConflictError } from '../services/errors.js'
import { ConnectionStatus } from './ConnectionStatus.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card.js'
import { cn } from './ui/cn.js'
import { Switch } from './ui/switch.js'

type Tone = 'success' | 'warning' | 'danger' | 'neutral'

const stateMeta = {
  ready: { label: '已就绪', tone: 'success' },
  stopped: { label: '未启动', tone: 'warning' },
  incompatible: { label: '版本不兼容', tone: 'warning' },
  absent: { label: '未安装', tone: 'neutral' },
} as const satisfies Record<HerdrAvailabilityState, { label: string; tone: Tone }>

const cliMeta = {
  ready: { label: '可用', tone: 'success' },
  missing: { label: '未安装', tone: 'neutral' },
  error: { label: '检测失败', tone: 'danger' },
  needs_login: { label: '需要登录', tone: 'warning' },
  stopped: { label: stateMeta.stopped.label, tone: 'warning' },
  incompatible: { label: stateMeta.incompatible.label, tone: 'warning' },
} as const satisfies Record<LocalCliProbeStatus, { label: string; tone: Tone }>

const runtimeSources = { system: '系统', managed: '托管', custom: '自定义' } as const
const hookStates = { current: '已就绪', outdated: '有更新', not_installed: '未安装' } as const

const secondaryText = 'text-xs leading-5 text-[var(--damiao-text-secondary)]'
const mutedText = 'text-[11px] leading-4 text-[var(--damiao-text-muted)]'
const fieldClass = 'damiao-field w-full rounded-lg border border-[var(--damiao-border-field)] px-3 py-2 text-xs'
const errorClass = 'wrap-anywhere text-xs leading-5 text-[var(--damiao-danger-text,var(--destructive))]'
const pathChip = 'wrap-anywhere rounded-md border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-chip)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--damiao-text-secondary)]'

function codingCliGroup({ status, authState }: LocalCliProbeItem) {
  if (status === 'needs_login' || authState === 'needs_login') return 'needs_login'
  return status === 'ready' ? 'ready' : 'unavailable'
}

function CodingCliList({ label, items }: { readonly label: string; readonly items: readonly LocalCliProbeItem[] }) {
  return (
    <ul aria-label={label} className="space-y-1">
      {items.map((item) => {
        const group = codingCliGroup(item)
        const meta = group === 'ready' && item.authState === 'unknown'
          ? { label: '已安装 · 登录未验证', tone: 'neutral' } as const
          : cliMeta[group === 'needs_login' ? group : item.status]
        const hint = group === 'unavailable' ? item.detail : item.authHint
        return (
          <li key={item.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <Badge variant="outline" className="gap-1.5 text-[10px]">
              <code>{item.command}</code>
              <ConnectionStatus label={meta.label} tone={meta.tone} />
            </Badge>
            {hint && <span className={cn(mutedText, 'wrap-anywhere')}>{hint}</span>}
          </li>
        )
      })}
    </ul>
  )
}

function CodingCliGroups({ items }: { readonly items: readonly LocalCliProbeItem[] }) {
  const groups: Record<ReturnType<typeof codingCliGroup>, LocalCliProbeItem[]> = { ready: [], needs_login: [], unavailable: [] }
  for (const item of items) groups[codingCliGroup(item)].push(item)
  const { ready, needs_login: needsLogin, unavailable } = groups
  return (
    <>
      {ready.length > 0 ? (
        <div className="space-y-1">
          <h4 className={mutedText}>可用</h4>
          <CodingCliList label="可用" items={ready} />
        </div>
      ) : <p className={mutedText}>本机未检测到可用的 Coding CLI。</p>}
      {needsLogin.length > 0 && (
        <div className="space-y-1">
          <h4 className={mutedText}>需登录</h4>
          <CodingCliList label="需登录" items={needsLogin} />
        </div>
      )}
      {unavailable.length > 0 && (
        <details className="text-xs text-[var(--damiao-text-secondary)]">
          <summary className="cursor-pointer py-1">
            未安装 / 异常 ({unavailable.length})
          </summary>
          <CodingCliList label="未安装 / 异常" items={unavailable} />
        </details>
      )}
    </>
  )
}

/** One settings row: label plus hint on the left, control on the right, separated by hairlines only. */
function SettingRow({ title, hint, control, extra, htmlFor, hintId }: {
  readonly title: ReactNode
  readonly hint: string
  readonly control: ReactNode
  readonly extra?: ReactNode
  readonly htmlFor: string
  readonly hintId: string
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5 py-2.5 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 space-y-0.5">
        <label
          htmlFor={htmlFor}
          className="flex w-fit cursor-pointer flex-wrap items-center gap-2 text-xs font-medium text-[var(--damiao-text-primary)]"
        >
          {title}
        </label>
        <p id={hintId} className={mutedText}>{hint}</p>
        {extra}
      </div>
      {control}
    </div>
  )
}

export function HerdrSettingsPanel({ api, onOpenSkills }: { readonly api: ApiClient; readonly onOpenSkills: () => void }) {
  const client = useQueryClient()
  const editorId = useId()
  const requestId = useId()
  const skillId = useId()
  const skillHintId = useId()
  const codingCliId = useId()
  const status = useQuery({
    queryKey: queryKeys.herdrStatus,
    staleTime: 30_000,
    queryFn: ({ signal }) => Effect.runPromise(api.getHerdrStatus(false, signal)),
  })
  const preferences = useQuery({
    queryKey: queryKeys.orchestration,
    queryFn: ({ signal }) => Effect.runPromise(api.getOrchestrationPreferences(signal)),
  })
  const [draft, setDraft] = useState<{ content: string; expectedRevision: string; generated?: boolean } | null>(null)
  const [request, setRequest] = useState('')
  const document = preferences.data
  const current = status.data

  const refresh = useMutation({
    mutationFn: (_source: 'herdr' | 'codingClis') => Effect.runPromise(api.getHerdrStatus(true)),
    onMutate: () => client.cancelQueries({ queryKey: queryKeys.herdrStatus }),
    onSuccess(next) { client.setQueryData(queryKeys.herdrStatus, next) },
  })
  const runtimeAction = useMutation({
    mutationFn: (input: { installManaged: boolean } | { target: string }) => Effect.runPromise('target' in input
      ? api.installHerdrIntegration(input.target) : api.ensureHerdrRuntime(input.installManaged)),
    onMutate: () => client.cancelQueries({ queryKey: queryKeys.herdrStatus }),
    onSuccess(next) {
      client.setQueryData(queryKeys.herdrStatus, next)
    },
  })
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => Effect.runPromise(api.setHerdrEnabled(enabled)),
    onSuccess: async ({ skillEnabled }) => {
      await client.cancelQueries({ queryKey: queryKeys.herdrStatus })
      client.setQueryData<HerdrStatusSnapshot>(queryKeys.herdrStatus, (previous) => previous && { ...previous, skillEnabled })
      void client.invalidateQueries({ queryKey: queryKeys.capabilities })
    },
  })
  const save = useMutation({
    mutationFn: (input: { content: string; expectedRevision: string }) =>
      Effect.runPromise(api.saveOrchestrationPreferences(input)),
    onSuccess: async (next) => {
      await client.cancelQueries({ queryKey: queryKeys.orchestration })
      client.setQueryData<OrchestrationPreferencesPayload>(queryKeys.orchestration, next)
      setDraft(null)
    },
  })
  const generate = useMutation({
    mutationFn: ({ prompt, currentMarkdown }: GenerateOrchestrationDraftInput & { expectedRevision: string }) =>
      Effect.runPromise(api.generateOrchestrationDraft({ prompt, currentMarkdown })),
    onSuccess: ({ draft: content }, { expectedRevision }) => {
      setDraft({ content, expectedRevision, generated: true })
      save.reset()
    },
  })

  const editorBusy = save.isPending || generate.isPending
  const revisionConflict = save.error instanceof VersionConflictError
  const content = draft?.content ?? document?.content ?? ''
  const overLimit = document !== undefined && content.length > document.maxChars
  const busyStatus = refresh.isPending || toggle.isPending || runtimeAction.isPending
  const refreshingClis = refresh.isPending && refresh.variables === 'codingClis'
  const herdrStatusError = (refresh.variables === 'herdr' ? refresh.error : null) ?? status.error
  const state = current ? stateMeta[current.state] : null
  const visibleHooks = current?.runtime?.integrations.filter(({ available, state }) => available || state !== 'not_installed') ?? []

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft || !document || editorBusy || revisionConflict || overLimit) return
    save.mutate({ content: draft.content, expectedRevision: draft.expectedRevision })
  }

  async function reload() {
    const result = await preferences.refetch()
    if (result.isSuccess) {
      setDraft(null)
      save.reset()
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5">
              <SquareTerminal className="size-4 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
              <span>Herdr 状态</span>
            </CardTitle>
            <Button type="button" variant="outline" size="xs" disabled={busyStatus} onClick={() => refresh.mutate('herdr')}>
              <RefreshCw aria-hidden="true" className={cn('size-3.5', refresh.isPending && !refreshingClis && 'animate-spin')} />
              刷新状态
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 pb-3.5">
          {herdrStatusError && <p role="alert" className={errorClass}>{formatApiError(herdrStatusError)}</p>}
          {status.isPending && !current && <p className={secondaryText}>正在检查 Herdr…</p>}
          {current && state && (
            <>
              <div className="rounded-xl border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)]/70 px-3 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--damiao-text-primary)]">
                    <ConnectionStatus label={state.label} tone={state.tone} />
                    {current.version && <Badge variant="outline" className="font-mono text-[10px]">{current.version}</Badge>}
                  </span>
                  {current.binaryPath && <code className={pathChip}>{current.binaryPath}</code>}
                </div>
                <p className={cn(mutedText, 'mt-1 wrap-anywhere')}>{current.detail}</p>
                {current.runtime && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {current.runtime.source && <Badge variant="outline">{runtimeSources[current.runtime.source]}</Badge>}
                    <Badge variant="outline">{current.runtime.socketMode === 'shared' ? '共享连接' : '隔离连接'}</Badge>
                    {current.runtime.serverVersion && <span className={mutedText}>服务端 {current.runtime.serverVersion} · 协议 {current.runtime.protocol ?? '未知'}</span>}
                    {(current.state === 'absent' || current.state === 'stopped') && <Button type="button" size="xs" variant="outline" disabled={busyStatus}
                      onClick={() => runtimeAction.mutate({ installManaged: current.state === 'absent' })}>
                      {runtimeAction.isPending ? '正在准备 Herdr…' : current.state === 'absent' ? '安装并启动托管 Herdr' : '启动 Herdr'}
                    </Button>}
                  </div>
                )}
                {runtimeAction.error && <p role="alert" className={errorClass}>{formatApiError(runtimeAction.error)}</p>}
                {(current.state === 'stopped' || current.state === 'incompatible') && (
                  <p className={cn(mutedText, 'mt-0.5')}>已有协调任务会在 Herdr 恢复连接后继续。</p>
                )}
                {(current.state === 'absent' || current.state === 'stopped') && (
                  <a
                    className="mt-1.5 inline-flex items-center gap-1 text-[11px] leading-4 text-[var(--damiao-text-secondary)] underline underline-offset-2"
                    href={current.installUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    安装与启动指南
                    <ArrowUpRight aria-hidden="true" className="size-3" />
                  </a>
                )}
              </div>

              {current.integrationWarnings.length > 0 && (
                <ul
                  aria-label="集成提醒"
                  className="space-y-1 rounded-lg border border-[var(--damiao-warning-border)] bg-[var(--damiao-warning-surface)]/70 px-2.5 py-2 text-[11px] leading-4 text-[var(--damiao-warning-text)]"
                >
                  {current.integrationWarnings.map((warning) => (
                    <li key={warning} className="flex items-start gap-1.5 wrap-anywhere">
                      <TriangleExclamationPoint aria-hidden="true" className="mt-px size-3.5 shrink-0" strokeWidth={1.5} />
                      {warning}
                    </li>
                  ))}
                </ul>
              )}

              <div className="divide-y divide-[var(--damiao-border-hairline)]">
                <SettingRow
                  title="启用 Herdr 技能"
                  hint="关闭后助手不再派发子代理，已有协调任务保持不变。"
                  htmlFor={skillId}
                  hintId={skillHintId}
                  extra={toggle.error ? <p role="alert" className={errorClass}>{formatApiError(toggle.error)}</p> : undefined}
                  control={
                    <span className="flex items-center gap-2">
                      <Button type="button" variant="ghost" size="xs" onClick={onOpenSkills}>管理技能</Button>
                      <Switch
                        id={skillId}
                        aria-label="启用 Herdr 技能"
                        aria-describedby={skillHintId}
                        checked={current.skillEnabled}
                        disabled={toggle.isPending || refresh.isPending}
                        onChange={(event) => toggle.mutate(event.target.checked)}
                      />
                    </span>
                  }
                />
              </div>

              {visibleHooks.length > 0 && (
                <section aria-label="Agent Hook" className="space-y-1.5 border-t border-[var(--damiao-border-hairline)] pt-3">
                  <p className="text-xs font-medium">Agent Hook</p>
                  <ul className="space-y-1">
                    {visibleHooks.map((hook) => (
                      <li key={hook.target} className="flex items-center justify-between gap-2 text-xs">
                        <span>{hook.label} · {hookStates[hook.state]}</span>
                        {hook.available && hook.state !== 'current' && <Button type="button" size="xs" variant="outline" disabled={busyStatus}
                          aria-label={`${hook.state === 'outdated' ? '更新' : '安装'} ${hook.label} Hook`}
                          onClick={() => runtimeAction.mutate({ target: hook.target })}>{hook.state === 'outdated' ? '更新' : '安装'}</Button>}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
          <section aria-labelledby={codingCliId} className="space-y-2 border-t border-[var(--damiao-border-hairline)] pt-3">
            <div className="flex items-center justify-between gap-2">
              <h3 id={codingCliId} className="text-xs font-medium text-[var(--damiao-text-primary)]">本机 Coding CLI</h3>
              <Button type="button" variant="outline" size="xs" aria-label="刷新本机 Coding CLI" aria-busy={refreshingClis}
                disabled={busyStatus || status.isFetching} onClick={() => refresh.mutate('codingClis')}>
                <RefreshCw aria-hidden="true" className={cn('size-3.5', refreshingClis && 'animate-spin')} />
                {refreshingClis ? '刷新中…' : '刷新'}
              </Button>
            </div>
            {refresh.variables === 'codingClis' && refresh.error && <p role="alert" className={errorClass}>{formatApiError(refresh.error)}</p>}
            {current && <CodingCliGroups items={current.detectedCodingClis} />}
          </section>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2.5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <CardTitle>编排偏好</CardTitle>
            {document && <code className={pathChip}>{document.path}</code>}
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5 pb-3.5">
          {preferences.isPending && <p className={secondaryText}>正在读取编排偏好…</p>}
          {preferences.error && <p role="alert" className={errorClass}>{formatApiError(preferences.error)}</p>}
          {document && (
            <>
              {(!document.exists || document.fallbackSource === 'user_md') && (
                <p className={mutedText}>未单独配置时，USER.md 中的编排偏好会继续生效。</p>
              )}
              <form className="space-y-2" onSubmit={handleSave}>
                <label htmlFor={editorId} className="sr-only">Markdown 原文</label>
                <textarea
                  id={editorId}
                  className={cn(fieldClass, 'resize-y font-mono leading-5')}
                  rows={10}
                  readOnly={editorBusy}
                  value={content}
                  placeholder="用自然语言写下你的编排习惯，例如：复杂任务开 worktree，开发完成交给另一个 Agent 复审。"
                  onChange={(event) => setDraft({ content: event.target.value, expectedRevision: draft?.expectedRevision ?? document.revision, generated: draft?.generated })}
                />
                {draft?.generated && <p role="status" className={mutedText}>已生成草稿，请核对后点击「保存」生效</p>}
                {overLimit && <p role="alert" className={errorClass}>编排偏好超过长度上限，请精简后再保存或生成草稿。</p>}
                {save.error && <p role="alert" className={errorClass}>{formatApiError(save.error)}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" size="xs" variant="default" disabled={!draft || editorBusy || revisionConflict || overLimit}>{save.isPending ? '保存中…' : '保存'}</Button>
                  {revisionConflict && <Button type="button" size="xs" variant="outline" disabled={preferences.isFetching} onClick={() => void reload()}>加载最新版本</Button>}
                  {save.isSuccess && !draft && <span role="status" className={mutedText}>已保存</span>}
                  <span className={cn(mutedText, 'ml-auto font-mono tabular-nums', overLimit && 'text-[var(--damiao-danger-text)]')}>
                    {content.length} / {document.maxChars}
                  </span>
                </div>
              </form>
              <details className="group rounded-lg border border-[var(--damiao-border-hairline)] bg-[var(--damiao-surface-recessed)]/60 open:pb-2.5">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg [&::-webkit-details-marker]:hidden px-2.5 py-2 text-xs font-medium text-[var(--damiao-text-secondary)] hover:text-[var(--damiao-text-primary)] focus-visible:outline-2 focus-visible:outline-[var(--damiao-focus-color)]">
                  <WandSparkles aria-hidden="true" className="size-3.5" strokeWidth={1.5} />
                  AI 帮我生成
                  <ChevronDown aria-hidden="true" className="size-3.5 transition-transform group-open:rotate-180 motion-reduce:transition-none" />
                </summary>
                <div className="space-y-2 px-2.5">
                  <label htmlFor={requestId} className="sr-only">描述编排习惯</label>
                  <input
                    id={requestId}
                    className={fieldClass}
                    value={request}
                    maxLength={document.maxChars}
                    placeholder="描述你的习惯，例如：复杂任务开 worktree，开发完成后交给另一个 Agent 复审"
                    onChange={(event) => setRequest(event.target.value)}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={editorBusy || revisionConflict || overLimit}
                    onClick={() => generate.mutate({
                      prompt: request.trim(), currentMarkdown: content, expectedRevision: draft?.expectedRevision ?? document.revision,
                    })}
                  >
                    {generate.isPending ? '生成中…' : '生成草稿'}
                  </Button>
                  {generate.error && <p role="alert" className={errorClass}>{formatApiError(generate.error)}</p>}
                </div>
              </details>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
