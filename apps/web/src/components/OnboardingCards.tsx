import type { ActionReceiptView, IcebreakerDisclosedPayload, InlineWidgetRef, OnboardingBootstrapSummary } from '@damiao/contracts'
import { Check, ChevronDown, Circle, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { receiptNavigation, type ReceiptNavigation } from '../tea/onboarding.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.js'

const timeLabels = { morning: '上午', afternoon: '下午', evening: '傍晚', late_night: '深夜' }
const receiptLabels = { todo_created: '已记待办', focus_set: '已设为正在办', schedule_created: '已创建时间约定' }
const cliLabels = { ready_verified: '已就绪', installed_unverified: '已安装，登录未验证', needs_login: '需登录' }
const herdrLabels = { ready: '就绪', stopped: '未运行', incompatible: '版本不兼容', absent: '未发现' }

export function IcebreakerDisclosure({ preview, draft }: {
  preview?: OnboardingBootstrapSummary['preview']
  draft?: IcebreakerDisclosedPayload | null | undefined
}) {
  const payload = draft ?? preview?.authorizedTarget?.disclosedPayload
  if (!payload) return null
  return <details className="damiao-onboarding-note">
    <summary className="cursor-pointer font-medium">查看外发摘要</summary>
    <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      <dt>时段</dt><dd>{timeLabels[payload.timeBucket]}</dd>
      <dt>助手称呼</dt><dd>{payload.assistantName}</dd>
      <dt>模型显示名</dt><dd>{payload.modelLabel}</dd>
      <dt>本机 CLI</dt><dd>{payload.installedClis.join('、') || '未发现'}</dd>
      <dt>启用技能数</dt><dd>{payload.enabledSkillsCount}</dd>
    </dl>
    <p className="mt-2">问候只使用以上五项，不包含个性正文、历史消息、文件或工具。正文输出目标不超过 220 Tokens；
      {draft ? '驱动上限以保存后实际连接为准。' : preview?.effectiveMaxTokens == null
        ? '驱动未提供可确认的请求上限。' : `驱动请求上限 ${preview.effectiveMaxTokens} Tokens。`}</p>
  </details>
}

export function ReadyToWakeCard({ preview, modelName, onStart, onSkip }: {
  preview: OnboardingBootstrapSummary['preview']
  modelName: string
  onStart: () => void
  onSkip: () => void
}) {
  return <Card className="damiao-wakeup-stage mx-auto w-full max-w-2xl" data-testid="ready-to-wake-card">
    <CardHeader>
      <CardTitle>大脑已连接，等你唤醒</CardTitle>
      <CardDescription>打开或刷新页面不会自动发送问候。你也可以直接提问。</CardDescription>
    </CardHeader>
    <CardContent className="space-y-3">
      <p className="text-sm">{modelName}</p>
      {preview?.authorizedTarget && <p className="break-all text-xs text-[var(--damiao-text-muted)]">
        {preview.authorizedTarget.targetOriginAndPath}
      </p>}
      <IcebreakerDisclosure preview={preview} />
      {!preview?.fetchBindable && <p className="damiao-onboarding-note">这个连接暂不支持安全的自动问候，请直接提问。</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onSkip}>直接开始提问</Button>
        {preview?.fetchBindable && <Button onClick={onStart}>唤醒大喵打个招呼</Button>}
      </div>
    </CardContent>
  </Card>
}

export function IcebreakerRecoveryCard({ summary, onRetry, onModel, onKey, onSkip }: {
  summary: OnboardingBootstrapSummary
  onRetry: () => void
  onModel: () => void
  onKey: () => void
  onSkip: () => void
}) {
  return <Card className="damiao-wakeup-stage mx-auto w-full max-w-2xl" data-testid="icebreaker-recovery-card">
    <CardHeader>
      <CardTitle>问候没有完成</CardTitle>
      <CardDescription>{summary.error?.message ?? '问候未保留，可以直接开始对话。'}</CardDescription>
    </CardHeader>
    <CardContent className="space-y-3">
      <IcebreakerDisclosure preview={summary.preview} />
      <div className="flex flex-wrap gap-2">
        <Button size="xs" disabled={!summary.preview?.fetchBindable} onClick={onRetry}>重试问候</Button>
        <Button size="xs" variant="outline" onClick={onModel}>换模型</Button>
        <Button size="xs" variant="outline" onClick={onKey}>改密钥</Button>
        <Button size="xs" variant="ghost" onClick={onSkip}>跳过，直接提问</Button>
      </div>
    </CardContent>
  </Card>
}

export function OnboardingRadar({ radar }: { radar: Extract<InlineWidgetRef, { kind: 'onboarding_radar' }> }) {
  return <details className="mt-2 text-xs text-[var(--damiao-text-muted)]" data-testid="onboarding-radar">
    <summary className="cursor-pointer">唤醒时快照 · {new Date(radar.snapshotAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</summary>
    <p className="mt-1">{radar.modelLabel} · Herdr {herdrLabels[radar.herdrState]} · {radar.skillsCount} 项技能</p>
    <p>本机 CLI：{radar.clis.map(({ id, state }) => `${id}（${cliLabels[state]}）`).join('、') || '未发现'}</p>
  </details>
}

export function OnboardingBranches({ branches, onChoose }: {
  branches: Extract<InlineWidgetRef, { kind: 'onboarding_branches' }>
  onChoose: (prompt: string) => void
}) {
  return <div className="flex flex-wrap gap-2 pb-2" aria-label="对话起步建议" data-testid="onboarding-branches">
    {branches.items.map(({ id, label, prompt }) => <Button key={id} size="xs" variant="outline" onClick={() => onChoose(prompt)}>{label}</Button>)}
  </div>
}

export function OnboardingRail({ steps, onDismiss, onStep }: {
  steps: OnboardingBootstrapSummary['railSteps']
  onDismiss: () => void
  onStep: (step: 'model' | 'persona' | 'orchestration') => void
}) {
  const nodes = [
    { done: steps.brainConnected, label: '连接大脑', key: 'model' },
    { done: steps.personaConfigured, label: '认识你', key: 'persona' },
    { done: steps.orchestrationConfigured, label: '武装手脚', key: 'orchestration' },
  ] as const
  return <div className="damiao-onboarding-note mb-2 flex items-start justify-between gap-2" data-testid="onboarding-rail">
    <details>
      <summary className="flex cursor-pointer list-none items-center gap-1">
        <ChevronDown size={13} aria-hidden="true" />上手轨道 · {nodes.filter(({ done }) => done).length}/3
      </summary>
      <ol className="mt-1 flex flex-wrap gap-2">
        {nodes.map(({ done, label, key }) => {
          const Icon = done ? Check : Circle
          return <li key={key}><Button variant="ghost" size="xs" onClick={() => onStep(key)}>
            <Icon size={12} aria-hidden="true" />{label}
          </Button></li>
        })}
      </ol>
    </details>
    <Button variant="ghost" size="icon" className="size-5" onClick={onDismiss} aria-label="关闭上手轨道"><X size={13} /></Button>
  </div>
}

export function ActionReceiptBar({ receipts, onView, children }: {
  receipts?: readonly ActionReceiptView[] | undefined
  onView?: ((destination: ReceiptNavigation) => void) | undefined
  children?: ReactNode
}) {
  if (!receipts?.length && !children) return null
  return <>
    {receipts?.length ? <ul aria-label="已执行动作回执" className="mt-2 flex flex-wrap gap-2 text-xs" data-testid="action-receipt-bar">
      {receipts.map((receipt) => <li key={receipt.id} className="damiao-onboarding-note flex flex-wrap items-center gap-1">
        <Check size={12} aria-hidden="true" />{receiptLabels[receipt.actionKind]}：{receipt.title}
        {receipt.nextFireAt && <time dateTime={receipt.nextFireAt}> · {new Date(receipt.nextFireAt).toLocaleString()}</time>}
        {onView && <button type="button" className="cursor-pointer underline"
          aria-label={`查看${receipt.title}`} onClick={() => onView(receiptNavigation(receipt.actionKind))}>查看 →</button>}
      </li>)}
    </ul> : null}
    {children}
  </>
}
