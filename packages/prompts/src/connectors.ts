import { defaultAssistantName } from '@damiao/contracts'
import { Schema } from 'effect'
import { definePrompt } from './define.js'
import { noScheduledReply, scheduledQueryInstructions } from './schedules.js'

const domain = 'connectors'
const toolNames = Schema.Array(Schema.String)
export const AGENT_PATROL_NO_CHANGE_SENTINEL = 'NO_CHANGE'

export const agentPatrolSystemPrompt = definePrompt({
  id: 'connectors.agent-patrol.system', domain, description: 'Read-only patrol policy, allowed tools and quiet sentinel.',
  inputSchema: Schema.Struct({
    readOnlyToolNames: toolNames, assistantName: Schema.optional(Schema.String), standingMarkdown: Schema.optionalKey(Schema.String),
  }),
  render: ({ readOnlyToolNames, assistantName, standingMarkdown }) => {
    const toolClause = readOnlyToolNames.length > 0
      ? `允许使用的只读工具：${readOnlyToolNames.join(', ')}。`
      : '严禁调用任何写入、修改、创建或删除类工具。'
    return [
      scheduledQueryInstructions('on_change', assistantName),
      [
        '当前任务为后台只读感知巡检（agent-patrol）：',
        '- 严禁执行任何写操作、修改本地文件（包括 memory/FOCUS.md）或触发外部副作用。',
        `- ${toolClause}`,
        `- 如果本次巡检未发现值得记录或关注的新变化，请精确输出 ${AGENT_PATROL_NO_CHANGE_SENTINEL}（或 ${noScheduledReply}），不要附加任何解释或多余字符。`,
        '- 如果发现新变化，请直接输出 1-3 句简明、客观的事实摘要。',
      ].join('\n'),
      ...(standingMarkdown === undefined ? [] : [standingMarkdown]),
    ].join('\n\n')
  },
})

export function buildAgentPatrolInstructions(readOnlyToolNames: readonly string[], assistantName = defaultAssistantName) {
  return agentPatrolSystemPrompt.render({ readOnlyToolNames, assistantName })
}

export const agentPatrolUserPrompt = definePrompt({
  id: 'connectors.agent-patrol.user', domain, description: 'Wrap a plugin-provided task with the read-only patrol guardrail.',
  inputSchema: Schema.Struct({ rawPrompt: Schema.String, readOnlyToolNames: toolNames }),
  render: ({ rawPrompt, readOnlyToolNames }) => {
    const toolClause = readOnlyToolNames.length > 0
      ? `Allowed read-only tools: ${readOnlyToolNames.join(', ')}.`
      : 'Do not invoke any mutating or write tools.'
    return `${rawPrompt}\n\n[Read-Only Guardrail] Strictly read-only patrol: never perform write, create, update, or delete actions. ${toolClause}`
  },
})
