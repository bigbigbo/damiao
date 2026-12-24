import type { ClientRequestId, Decision, HerdrStatusSnapshot, JsonValue, RetryDecisionExecutionInput } from '@damiao/contracts'
import { useRef, useState, type ReactNode } from 'react'
import { createClientRequestId } from '../services/api.js'
import { formatApiError } from '../services/errors.js'
import { parseOrchestrationSetupProposal, parseProfileUpdateProposal } from '../services/payloads.js'
import { freezeProposalRequest, proposalPhase, type FrozenProposalRequests, type ProposalAction } from '../tea/decision-execution.js'
import { Button } from './ui/button.js'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from './ui/card.js'

export interface ProposalCardActions {
  readonly onRetry?: (decision: Decision, input: RetryDecisionExecutionInput) => Promise<unknown>
  readonly onRefine?: (decision: Decision) => void
  readonly herdr?: {
    readonly status?: HerdrStatusSnapshot
    readonly busy: boolean
    readonly error: unknown
    readonly refresh: () => void
    readonly ensure: (installManaged: boolean) => void
  }
}

export interface ProposalCardProps extends ProposalCardActions {
  readonly decision: Decision
  readonly isSubmitting?: boolean
  readonly onAnswer: (params: {
    decision: Decision; status: 'approved' | 'rejected'; answer?: JsonValue; clientRequestId?: ClientRequestId
  }) => Promise<void>
}

function ProposalCardFrame({
  decision, title, children, controls, isSubmitting, onAnswer, onRetry,
}: ProposalCardProps & {
  title: string
  children: ReactNode
  controls: (disabled: boolean, submit: (action: ProposalAction) => void) => ReactNode
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const locked = useRef(false)
  const requests = useRef<FrozenProposalRequests>({})
  const phase = proposalPhase(decision)
  const disabled = busy || Boolean(isSubmitting)
  const steps = decision.execution?.steps ?? []
  const applied = steps.filter((step) => step.status === 'applied')
  const remaining = steps.filter((step) => step.status !== 'applied')

  async function submit(action: ProposalAction) {
    if (locked.current || isSubmitting) return
    const retry = action === 'resume_remaining' || action === 'accept_partial_and_close'
    if (retry ? phase !== 'partially_failed' || !onRetry || !decision.execution : phase !== 'pending') return
    const frozen = freezeProposalRequest(requests.current, decision, action, createClientRequestId)
    requests.current = frozen.requests
    locked.current = true
    setBusy(true)
    setError(undefined)
    try {
      if (retry && onRetry && decision.execution) {
        await onRetry(decision, {
          clientRequestId: frozen.clientRequestId, expectedExecutionVersion: decision.execution.executionVersion, resolution: action,
        })
      } else {
        const answer = action === 'rules' || action === 'rules_and_skill' ? { enableHerdr: action === 'rules_and_skill' } : undefined
        await onAnswer({ decision, status: action === 'reject' ? 'rejected' : 'approved', answer, clientRequestId: frozen.clientRequestId })
      }
    } catch (failure) {
      setError(formatApiError(failure))
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  const partial = phase === 'partially_failed' || phase === 'resolved_manual'
  return <Card data-testid={`decision-card-${decision.id}`} className="my-2">
    <CardHeader className="pb-2"><CardTitle>{title}</CardTitle></CardHeader>
    <CardContent className="space-y-3 text-sm">
      {children}
      {phase === 'applying' ? <p role="status">正在写入并核对配置…</p> : null}
      {phase === 'completed' || phase === 'approved' ? <p role="status">已写入并生效</p> : null}
      {phase === 'rejected' || phase === 'superseded' ? <p role="status">{phase === 'superseded' ? '已由新草稿替代' : '未保存'}</p> : null}
      {partial ? <div role="status" className="rounded-lg border border-[var(--damiao-warning-border)] bg-[var(--damiao-warning-surface)] p-3 text-[var(--damiao-warning-text)]">
        <p className="font-semibold">{phase === 'resolved_manual' ? '部分保留 · 人工结案' : '部分写入未完成'}</p>
        <p>已保留：{applied.map(({ label }) => label).join('、') || '无'}</p>
        <p>未写入：{remaining.map(({ label }) => label).join('、') || '无'}</p>
        {phase === 'partially_failed' && decision.execution?.lastError ? <p>{decision.execution.lastError}</p> : null}
        {remaining.length ? <details>
          <summary className="cursor-pointer">查看冲突</summary>
          <ul>{remaining.map(({ label, stepKey, error }) => <li key={stepKey}>{label}：{error ?? '尚未执行'}</li>)}</ul>
        </details> : null}
      </div> : null}
      {error ? <p role="alert">{error}</p> : null}
    </CardContent>
    <CardFooter className="flex flex-wrap justify-end gap-2">
      {phase === 'pending' ? controls(disabled, (action) => { void submit(action) }) : null}
      {phase === 'partially_failed' && onRetry ? <>
        <Button size="xs" variant="outline" disabled={disabled} onClick={() => { void submit('accept_partial_and_close') }}>保留已生效部分并人工结案</Button>
        <Button size="xs" disabled={disabled} onClick={() => { void submit('resume_remaining') }}>重试剩余写入</Button>
      </> : null}
    </CardFooter>
  </Card>
}

export function ProfileProposalCard(props: ProposalCardProps) {
  const draft = parseProfileUpdateProposal(props.decision.proposal)
  if (draft._tag === 'None') return <p>无法读取性格草稿 · 只读</p>
  const { draft: content, preview } = draft.value
  return <ProposalCardFrame {...props} title="性格与默契变更预览"
    controls={(disabled, submit) => <>
      <Button size="xs" variant="ghost" disabled={disabled} onClick={() => submit('reject')}>暂不保存</Button>
      {props.onRefine ? <Button size="xs" variant="outline" disabled={disabled} onClick={() => props.onRefine?.(props.decision)}>再聊两句微调</Button> : null}
      <Button size="xs" disabled={disabled} onClick={() => submit('profile')}>确认写入并生效</Button>
    </>}>
    <dl className="space-y-1">
      <dt className="font-medium">助手名称与语气 (SOUL.md)</dt>
      <dd className="whitespace-pre-wrap wrap-anywhere">{content.assistantName} · {content.personality}</dd>
      <dt className="font-medium">对你的称呼与协作偏好 (USER.md)</dt>
      <dd>{content.userPreferredName ?? '未指定称呼'}</dd>
      {content.userPreferenceBullets.length ? <dd><ul className="list-disc pl-5">
        {content.userPreferenceBullets.map((line, i) => <li key={i}>{line}</li>)}
      </ul></dd> : null}
    </dl>
    <p>服务端合并保障：完整保留既有其他段落字节不变。</p>
    <details>
      <summary className="cursor-pointer">查看差异</summary>
      <p>原性格 / 原受管区块</p>
      <pre className="whitespace-pre-wrap wrap-anywhere">{[preview.soulBefore, preview.userManagedBefore].filter(Boolean).join('\n\n')}</pre>
      <p>拟写入性格 / 拟写入受管区块</p>
      <pre className="whitespace-pre-wrap wrap-anywhere">{`${preview.soulAfter}\n${preview.userManagedAfter}`}</pre>
    </details>
  </ProposalCardFrame>
}

const runtimeLabels = { absent: '未安装', stopped: '未启动', ready: '已就绪', incompatible: '版本不兼容' }

export function OrchestrationProposalCard(props: ProposalCardProps) {
  const parsed = parseOrchestrationSetupProposal(props.decision.proposal)
  if (parsed._tag === 'None') return <p>无法读取编排草稿 · 只读</p>
  const { baseline, herdrState, codingClis, content, enableHerdr } = parsed.value
  const { herdr } = props
  const runtime = herdr?.status?.state ?? herdrState
  const clis = herdr?.status?.detectedCodingClis.map(({ id, name, path, authState }) => ({
    id, name, installed: path !== null,
    authStatus: authState === 'authenticated' ? 'ready' : authState === 'needs_login' ? 'needs_login' : 'unknown',
  })) ?? codingClis
  const skill = herdr?.status?.skillEnabled ?? baseline.skillEnabled
  const path = herdr?.status?.managedInstallPath
  return <ProposalCardFrame {...props} title="子代理与编排配置预览"
    controls={(disabled, submit) => <>
      <Button size="xs" variant="ghost" disabled={disabled} onClick={() => submit('reject')}>暂不保存</Button>
      <Button size="xs" variant="outline" disabled={disabled} onClick={() => submit('rules')}>仅保存编排规则</Button>
      <Button size="xs" disabled={disabled || baseline.skillEnabled === null || runtime !== 'ready'} onClick={() => submit('rules_and_skill')}>保存规则并启用技能</Button>
    </>}>
    <section className="space-y-1">
      <h3 className="font-medium">Herdr 运行时：{runtimeLabels[runtime]}</h3>
      {herdr && runtime === 'stopped' ? <Button size="xs" variant="outline" disabled={herdr.busy} onClick={() => herdr.ensure(false)}>启动 Herdr</Button> : null}
      {herdr && runtime === 'absent' && path ? <details>
        <summary className="cursor-pointer">查看并确认托管安装路径</summary>
        <p className="wrap-anywhere">将安装到 <code>{path}</code></p>
        <Button size="xs" variant="outline" disabled={herdr.busy} onClick={() => herdr.ensure(true)}>确认安装并启动托管 Herdr</Button>
      </details> : null}
      {proposalPhase(props.decision) === 'pending' ? <>
        {runtime !== 'ready' ? <p>Herdr 运行时未就绪时仅可保存编排规则；请先安装或启动 Herdr，再刷新状态。</p> : null}
        <p>暂不保存不会自动停止已启动的 Herdr 进程。</p>
      </> : null}
    </section>
    <section>
      <h3 className="font-medium">Herdr 派工技能：{skill === null ? '状态未知' : skill ? '已开启' : '未开启'}</h3>
      <p>启用技能受 skills.json 版本锁保护，仅保存规则不改动技能。草稿建议：{enableHerdr ? '同时启用' : '仅保存规则'}。</p>
    </section>
    <section className="space-y-1">
      <h3 className="font-medium">本机 Coding CLI</h3>
      <ul>{clis.map(({ id, name, installed, authStatus }) => <li key={id}>
        {name}：{!installed ? '未安装' : authStatus === 'ready' ? '已就绪' : authStatus === 'needs_login' ? '已安装 · 需要登录' : '已安装 · 登录未验证'}
      </li>)}</ul>
      {herdr ? <Button size="xs" variant="outline" disabled={herdr.busy} onClick={herdr.refresh}>刷新</Button> : null}
      {herdr?.error ? <p role="alert">{formatApiError(herdr.error)}</p> : null}
    </section>
    <section>
      <h3 className="font-medium">编排规则草稿 (ORCHESTRATION.md)</h3>
      <pre className="whitespace-pre-wrap wrap-anywhere">{content}</pre>
    </section>
  </ProposalCardFrame>
}
