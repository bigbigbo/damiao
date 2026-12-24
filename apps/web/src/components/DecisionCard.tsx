import { DecisionKind, type ClientRequestId, type Decision, type JsonValue, type ThreadId } from '@damiao/contracts'
import { Schema } from 'effect'
import { AppWindow, ArrowUpRight, Eye, Send } from 'lucide-react'
import { useMemo, useState } from 'react'
import { formatApiError } from '../services/errors.js'
import {
  MINI_APP_SANDBOX_ATTR,
  buildSandboxedSrcDoc,
  createSandboxNonce,
} from '../services/mini-app-sandbox.js'
import {
  parseAppEnableProposal,
  parseExternalWriteProposal,
} from '../services/payloads.js'
import { Badge } from './ui/badge.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from './ui/card.js'
import { OrchestrationProposalCard, ProfileProposalCard, type ProposalCardActions } from './OnboardingProposalCards.js'

export interface DecisionCardProps {
  readonly decision: Decision
  readonly isSubmitting?: boolean
  readonly compact?: boolean
  readonly onAnswer: (params: {
    readonly decision: Decision
    readonly status: 'approved' | 'rejected'
    readonly answer?: JsonValue
    readonly clientRequestId?: ClientRequestId
  }) => Promise<void>
  readonly proposalActions?: ProposalCardActions
  readonly onOpenThread?: (threadId: ThreadId) => void
  readonly onOpenAnchorThread?: () => void
  readonly onLoadAppPreview?: (appId: string, version?: string) => Promise<string>
}

export function DecisionCard(props: DecisionCardProps) {
  const { decision, proposalActions } = props
  if (!Schema.is(DecisionKind)(decision.kind)) return (
    <div className="damiao-onboarding-note space-y-1 text-xs" data-testid="unknown-decision-card">
      <p className="font-semibold">此版本暂不支持处理这项决策</p>
      <p className="wrap-anywhere text-[var(--damiao-text-muted)]">{decision.kind} · 只读</p>
    </div>
  )
  if (decision.kind === 'profile_update') return <ProfileProposalCard {...props} {...proposalActions} />
  if (decision.kind === 'orchestration_setup') return <OrchestrationProposalCard {...props} {...proposalActions} />
  return <ExistingDecisionCard {...props} />
}

function ExistingDecisionCard({
  decision,
  isSubmitting = false,
  compact = false,
  onAnswer,
  onOpenThread,
  onOpenAnchorThread,
  onLoadAppPreview,
}: DecisionCardProps) {
  const [draftText, setDraftText] = useState(() =>
    decision.kind === 'external_write' ? parseExternalWriteProposal(decision).draft : '',
  )
  const [localError, setLocalError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewHtml, setPreviewHtml] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const previewNonce = useMemo(() => createSandboxNonce(), [decision.id])

  const disabled = busy || isSubmitting || decision.status !== 'pending'

  async function submit(status: 'approved' | 'rejected', answer?: JsonValue) {
    setLocalError(null)
    setBusy(true)
    try {
      await onAnswer({ decision, status, answer })
    } catch (error) {
      setLocalError(formatApiError(error))
    } finally {
      setBusy(false)
    }
  }

  const threadLink =
    decision.threadId && onOpenThread ? (
      <Button
        variant="ghost"
        size="xs"
        onClick={() => onOpenThread(decision.threadId!)}
      >
        <span>打开话题</span>
        <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.5} />
      </Button>
    ) : onOpenAnchorThread ? (
      <Button
        variant="ghost"
        size="xs"
        onClick={onOpenAnchorThread}
      >
        <span>打开话题</span>
        <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.5} />
      </Button>
    ) : null

  if (decision.kind === 'external_write') {
    const ext = parseExternalWriteProposal(decision)
    const isDraftEdited = draftText !== ext.draft
    return (
      <Card
        data-testid={`decision-card-${decision.id}`}
        className={compact ? undefined : 'my-2'}
      >
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Send className="h-3.5 w-3.5 shrink-0 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
              <CardTitle className="truncate">{ext.title}</CardTitle>
            </div>
            {threadLink}
          </div>
          <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-[var(--damiao-text-muted)]">
            {ext.target ? <Badge variant="outline">目标: {ext.target}</Badge> : null}
            {ext.identity ? <Badge variant="outline">身份: {ext.identity}</Badge> : null}
            {ext.action ? <Badge variant="outline">{ext.action}</Badge> : null}
          </div>
        </CardHeader>

        <CardContent className="space-y-2 pt-1">
          <div className="flex items-center justify-between text-[11px] text-[var(--damiao-text-muted)]">
            <span>外发草稿（可直接在框内改字后再发送）</span>
            <div className="flex items-center gap-1.5">
              {isDraftEdited ? (
                <>
                  <Badge variant="outline" className="text-[10px]">已修改</Badge>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => setDraftText(ext.draft)}
                    className="text-[11px] text-[var(--damiao-text-muted)] hover:text-[var(--damiao-text-primary)] hover:underline cursor-pointer"
                  >
                    还原原文
                  </button>
                </>
              ) : null}
            </div>
          </div>
          <textarea
            id={`decision-draft-${decision.id}`}
            name={`decision-draft-${decision.id}`}
            data-testid={`external-write-draft-${decision.id}`}
            value={draftText}
            disabled={disabled}
            onChange={(event) => setDraftText(event.target.value)}
            rows={4}
            placeholder="编辑将要发送的内容草稿..."
            className="damiao-field w-full resize-y rounded-md border p-2.5 text-xs leading-5 bg-[var(--damiao-surface-recessed)]/40 focus:bg-[var(--damiao-surface-elevated)]"
          />
          {localError ? (
            <p className="rounded-md border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 px-2.5 py-1.5 text-xs text-[var(--damiao-danger-text)]">
              {localError}
            </p>
          ) : null}
        </CardContent>

        {decision.status === 'pending' ? (
          <CardFooter className="justify-end">
            <Button
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => void submit('rejected', { reason: 'cancelled' })}
            >
              取消发送
            </Button>
            <Button
              variant="default"
              size="sm"
              disabled={disabled || draftText.trim().length === 0}
              onClick={() =>
                void submit('approved', {
                  content: draftText,
                  draft: draftText,
                  summary: draftText.trim().slice(0, 120),
                  edited: isDraftEdited,
                })
              }
            >
              确认发送
            </Button>
          </CardFooter>
        ) : null}
      </Card>
    )
  }

  const appEnable = parseAppEnableProposal(decision)
  const previewSrcDoc = useMemo(
    () => (previewHtml ? buildSandboxedSrcDoc(previewHtml, previewNonce, { previewOnly: true }) : ''),
    [previewHtml, previewNonce],
  )

  async function toggleAppPreview() {
    if (previewOpen) {
      setPreviewOpen(false)
      return
    }
    if (!appEnable.appId || !onLoadAppPreview) return
    setPreviewOpen(true)
    if (previewHtml !== null) return
    setPreviewLoading(true)
    setLocalError(null)
    try {
      const html = await onLoadAppPreview(appEnable.appId, appEnable.version)
      setPreviewHtml(html)
    } catch (error) {
      setLocalError(formatApiError(error))
      setPreviewOpen(false)
    } finally {
      setPreviewLoading(false)
    }
  }

  return (
    <Card
      data-testid={`decision-card-${decision.id}`}
      className={compact ? undefined : 'my-2'}
    >
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <AppWindow className="h-4 w-4 shrink-0 text-[var(--damiao-text-muted)]" strokeWidth={1.5} />
            <CardTitle className="truncate">{appEnable.title}</CardTitle>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {appEnable.version ? (
              <Badge variant="outline" className="font-mono">
                {appEnable.currentVersion
                  ? `${appEnable.currentVersion} -> ${appEnable.version}`
                  : appEnable.version}
              </Badge>
            ) : null}
            {threadLink}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-2.5 pt-1 text-xs text-[var(--damiao-text-secondary)]">
        <div className="flex items-center justify-between gap-2">
          <div className="font-medium text-[var(--damiao-text-primary)]">{appEnable.name}</div>
          {appEnable.appId && onLoadAppPreview ? (
            <Button
              variant="outline"
              size="xs"
              disabled={previewLoading}
              onClick={() => void toggleAppPreview()}
            >
              <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{previewOpen ? '收起预览' : '预览界面'}</span>
            </Button>
          ) : null}
        </div>
        {appEnable.description ? <p>{appEnable.description}</p> : null}
        {appEnable.permissions.length > 0 ? (
          <div className="space-y-1">
            <div className="text-[11px] text-[var(--damiao-text-muted)]">申请的宿主权限</div>
            <div className="flex flex-wrap gap-1">
              {appEnable.permissions.map((perm) => (
                <Badge key={perm} className="font-mono">
                  {perm}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}
        {appEnable.endpoints.length > 0 ? (
          <div className="space-y-1">
            <div className="text-[11px] text-[var(--damiao-text-muted)]">暴露的双向接口</div>
            <div className="flex flex-wrap gap-1">
              {appEnable.endpoints.map((ep) => (
                <Badge key={`${ep.method}-${ep.path}`} variant="outline" className="font-mono">
                  {ep.method} {ep.path}
                  {ep.writeExternal ? ' (外写需确认)' : ''}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}
        {previewOpen ? (
          <div className="overflow-hidden rounded-md border border-[var(--damiao-border-default)] bg-[var(--damiao-surface-recessed)]">
            <div className="flex items-center justify-between border-b border-[var(--damiao-border-default)] px-2.5 py-1 text-[11px] text-[var(--damiao-text-muted)]">
              <span>隔离预览（只读沙盒，未确认前不影响当前启用版本）</span>
              {appEnable.version ? <span className="font-mono">{appEnable.version}</span> : null}
            </div>
            {previewLoading ? (
              <div className="flex h-44 items-center justify-center text-xs text-[var(--damiao-text-muted)]">
                正在加载预览...
              </div>
            ) : (
              <iframe
                title={`预览 ${appEnable.name}`}
                sandbox={MINI_APP_SANDBOX_ATTR}
                referrerPolicy="no-referrer"
                srcDoc={previewSrcDoc}
                className="h-52 w-full border-0 bg-[var(--damiao-surface-card)]"
              />
            )}
          </div>
        ) : null}
        {localError ? (
          <p className="rounded-md border border-[var(--damiao-danger-border)] bg-[var(--damiao-danger-surface)]/70 px-2.5 py-1.5 text-xs text-[var(--damiao-danger-text)]">
            {localError}
          </p>
        ) : null}
      </CardContent>
      {decision.status === 'pending' ? (
        <CardFooter className="justify-end">
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => void submit('rejected', { enabled: false })}
          >
            暂不启用
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={disabled}
            onClick={() => void submit('approved', { enabled: true })}
          >
            确认启用
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  )
}
