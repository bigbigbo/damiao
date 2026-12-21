import { defaultAssistantName, type JsonValue, type SourceId } from '@damiao/contracts'
import { noScheduledReply, scheduledQueryInstructions } from '../schedules/query.js'
import { isPlainObject } from './store-utils.js'

export const AGENT_PATROL_NO_CHANGE_SENTINEL = 'NO_CHANGE'

export interface AgentPatrolExecutionInput {
  readonly sensorId: SourceId
  readonly prompt: string
  readonly connectorId: SourceId | null
  readonly readOnlyToolNames: readonly string[]
  readonly cursor?: Readonly<Record<string, JsonValue>>
  readonly previousSummary?: string | null
  readonly signal: AbortSignal
}

export interface AgentPatrolExecutionResult {
  readonly hasSignal: boolean
  readonly summary?: string
  readonly objectId?: string
  readonly observedAt?: string
  readonly title?: string | null
  readonly metadata?: JsonValue
  readonly nextCursor?: Record<string, JsonValue>
}

export type AgentPatrolExecutor = (
  input: AgentPatrolExecutionInput,
) => Promise<AgentPatrolExecutionResult>

const QUIET_SENTINEL_PATTERNS = new Set([
  'no_change',
  'no_user_reply',
])

function normalizeSentinelCandidate(text: string): string {
  let current = text.trim()
  let prev = ''
  while (current !== prev) {
    prev = current
    current = current
      .trim()
      .replace(/^[`*_"'[\]()【】]+/, '')
      .replace(/[`*_"'[\]()【】。.!！,，;；:：]+$/, '')
      .trim()
  }
  return current.toLowerCase()
}

function tryExtractJsonObject(raw: string): Record<string, unknown> | null {
  let candidate = raw.trim()
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(candidate)
  if (fenced?.[1]) {
    candidate = fenced[1].trim()
  }
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return null
  try {
    const parsed = JSON.parse(candidate) as unknown
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Builds strict read-only patrol instructions reusing the existing `schedules`
 * `readonly_query` instruction contract plus an explicit `NO_CHANGE` quiet sentinel.
 */
export function buildAgentPatrolInstructions(
  readOnlyToolNames: readonly string[],
  assistantName = defaultAssistantName,
): string {
  const base = scheduledQueryInstructions('on_change', assistantName)
  const toolClause =
    readOnlyToolNames.length > 0
      ? `允许使用的只读工具：${readOnlyToolNames.join(', ')}。`
      : '严禁调用任何写入、修改、创建或删除类工具。'
  return [
    base,
    [
      '当前任务为后台只读感知巡检（agent-patrol）：',
      '- 严禁执行任何写操作、修改本地文件（包括 memory/FOCUS.md）或触发外部副作用。',
      `- ${toolClause}`,
      `- 如果本次巡检未发现值得记录或关注的新变化，请精确输出 ${AGENT_PATROL_NO_CHANGE_SENTINEL}（或 ${noScheduledReply}），不要附加任何解释或多余字符。`,
      '- 如果发现新变化，请直接输出 1-3 句简明、客观的事实摘要。',
    ].join('\n'),
  ].join('\n\n')
}

/**
 * Parses raw read-only agent patrol output into a normalized `AgentPatrolExecutionResult`.
 * Recognizes `NO_CHANGE` / `[NO_USER_REPLY]` sentinels as quiet (`hasSignal: false`)
 * so unchanged patrols create zero noise in `ambient_fragments`.
 */
export function parseAgentPatrolOutput(
  rawText: string,
  defaults: {
    readonly sensorId: SourceId
    readonly nowIso: string
  },
): AgentPatrolExecutionResult {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { hasSignal: false }
  }

  if (QUIET_SENTINEL_PATTERNS.has(normalizeSentinelCandidate(trimmed))) {
    return { hasSignal: false }
  }

  const parsedJson = tryExtractJsonObject(trimmed)
  if (parsedJson && typeof parsedJson.hasSignal === 'boolean') {
    const nextCursor = isPlainObject(parsedJson.nextCursor)
      ? (parsedJson.nextCursor as Record<string, JsonValue>)
      : undefined
    if (!parsedJson.hasSignal) {
      return {
        hasSignal: false,
        ...(nextCursor ? { nextCursor } : {}),
      }
    }
    const jsonSummary = typeof parsedJson.summary === 'string' ? parsedJson.summary.trim() : ''
    if (!jsonSummary || QUIET_SENTINEL_PATTERNS.has(normalizeSentinelCandidate(jsonSummary))) {
      return {
        hasSignal: false,
        ...(nextCursor ? { nextCursor } : {}),
      }
    }
    const objectId =
      typeof parsedJson.objectId === 'string' && parsedJson.objectId.trim().length > 0
        ? parsedJson.objectId.trim()
        : `patrol:${defaults.sensorId}`
    const observedAt =
      typeof parsedJson.observedAt === 'string' && !Number.isNaN(Date.parse(parsedJson.observedAt))
        ? parsedJson.observedAt
        : defaults.nowIso
    const title =
      typeof parsedJson.title === 'string' || parsedJson.title === null
        ? parsedJson.title
        : undefined
    const metadata =
      parsedJson.metadata !== undefined ? (parsedJson.metadata as JsonValue) : undefined
    return {
      hasSignal: true,
      summary: jsonSummary,
      objectId,
      observedAt,
      ...(title !== undefined ? { title } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(nextCursor ? { nextCursor } : {}),
    }
  }

  return {
    hasSignal: true,
    summary: trimmed,
    objectId: `patrol:${defaults.sensorId}`,
    observedAt: defaults.nowIso,
  }
}
