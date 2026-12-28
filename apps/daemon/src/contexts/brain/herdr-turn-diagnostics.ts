import { HerdrCommandFailure } from '../../platform/herdr-gateway.js'
import { redactHerdrText } from '../../platform/herdr-redaction.js'

export const herdrRetryLimit = 4
export const herdrFailureNoticePrefix = `后台协调连续 ${herdrRetryLimit} 次失败，暂时无法继续。当前工位：`
export const herdrToolLimit = 12

type TurnFailure = 'unsettled' | 'tool_rejected' | 'infer_error' | 'timeout' | 'coordinator_error'
type ErrorDetail = { errorKind: string; errorSummary: string }
type FailedTurn = { outcome: TurnFailure } & ErrorDetail
export type HerdrTurnResult =
  | { outcome: 'settled' | 'observing' | 'deferred' }
  | FailedTurn
  | ({ outcome: 'aborted' | 'fenced' } & ErrorDetail)

const attentionReasons = {
  unsettled: '协调没有调用成功的结算或推进动作（仅返回文字不会推进）。',
  tool_rejected: '协调工具调用被拒绝或未确认。',
  infer_error: '协调模型调用失败。',
  timeout: '后台协调单轮超时。',
  coordinator_error: '后台协调处理出错。',
} satisfies Record<TurnFailure, string>

export function herdrAttentionReason(failure: TurnFailure) {
  return attentionReasons[failure]
}

export function summarizeHerdrError(error: unknown): ErrorDetail {
  const kind = error instanceof HerdrCommandFailure ? error.code : error instanceof Error ? error.name : 'unknown'
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return {
    errorKind: redactHerdrText(kind).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'unknown',
    errorSummary: [...(redactHerdrText(message).trim().split('\n', 1)[0] ?? '')].slice(0, 240).join('') || '没有更多错误信息。',
  }
}

type ToolDiagnostic = { name: string; status: 'running' | 'ok' | 'rejected' | 'interrupted' } & Partial<ErrorDetail>
type ToolRejection = { name: string } & ErrorDetail

export class HerdrTurnTools {
  readonly entries: ToolDiagnostic[] = []
  readonly names = new Set<string>()
  lastBlockingRejection?: ToolRejection
  private lastRejection?: ToolRejection
  private calls = 0

  start(name: string) {
    const entry: ToolDiagnostic = { name, status: 'running' }
    if (this.entries.length < herdrToolLimit + 1) this.entries.push(entry)
    return { entry, overBudget: ++this.calls > herdrToolLimit }
  }

  reject(entry: ToolDiagnostic, detail: ErrorDetail) {
    Object.assign(entry, { status: 'rejected', ...detail })
    const rejection = { name: entry.name, ...detail }
    this.lastRejection = rejection
    if (entry.name !== 'read_file' && entry.name !== 'read_worker') this.lastBlockingRejection = rejection
  }

  // Pi validation and unknown-tool checks can reject a call before execute runs.
  rejectInRuntime(name: string) {
    const entry: ToolDiagnostic = { name: this.names.has(name) ? name : '(unknown tool)', status: 'running' }
    if (this.entries.length < herdrToolLimit + 1) this.entries.push(entry)
    this.reject(entry, { errorKind: 'tool_runtime_error', errorSummary: '推理运行时未能执行工具（参数无效、工具不可用或执行错误）。' })
  }

  unsettled(): FailedTurn {
    const last = this.lastBlockingRejection ?? this.lastRejection
    return last
      ? { outcome: 'tool_rejected', errorKind: last.errorKind, errorSummary: `${last.name}: ${last.errorSummary}` }
      : { outcome: 'unsettled', errorKind: 'no_progress', errorSummary: '本轮没有结算或推进；自由文本不会交付。' }
  }
}
