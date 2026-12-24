import { DeclinableCapability } from '@damiao/contracts'
import { Schema } from 'effect'
import { definePrompt } from './define.js'

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const CapabilityGapSnapshot = Schema.Struct({
  enabledConnectorsCount: count,
  disabledConnectorsCount: count,
  enabledSensorsCount: count,
  herdrState: Schema.Literals(['ready', 'stopped', 'incompatible', 'absent', 'disabled']),
  discoveredSkillsCount: count,
  declinedCapabilities: Schema.Array(DeclinableCapability),
})
export type CapabilityGapSnapshot = typeof CapabilityGapSnapshot.Type

export function isObviousCapabilityGap(snapshot: Omit<CapabilityGapSnapshot, 'declinedCapabilities'>, category: DeclinableCapability) {
  switch (category) {
    case 'connectors': return snapshot.enabledConnectorsCount === 0
    case 'sensors': return snapshot.enabledSensorsCount === 0
    case 'herdr': return snapshot.herdrState !== 'ready'
    case 'skills': return snapshot.discoveredSkillsCount === 0
  }
}

export function availableCapabilityGaps(snapshot: CapabilityGapSnapshot) {
  return DeclinableCapability.literals.filter((category) =>
    !snapshot.declinedCapabilities.includes(category) && (isObviousCapabilityGap(snapshot, category)
      || (category === 'connectors' && snapshot.disabledConnectorsCount > 0)))
}

export const capabilityGapHintPrompt = definePrompt({
  id: 'brain.capability-gap-hint',
  domain: 'brain',
  description: 'Optional setup guidance for a gap that blocks the current task.',
  inputSchema: CapabilityGapSnapshot,
  render(snapshot) {
    const gaps = availableCapabilityGaps(snapshot)
    if (!gaps.length) return ''
    const connectorRule = gaps.includes('connectors')
      ? '\n已有启用的连接器时，只能建议任务所缺的未启用连接器，并传入其 focusConnectorId。focusConnectorId 仅允许用于尚未启用的连接器。'
      : ''
    return `## 按需能力引导
可考虑的未就绪类别：${gaps.join('、')}。已拒绝类别：${snapshot.declinedCapabilities.join('、') || '无'}。
已拒绝的类别严禁在回复中提及或建议配置，也不要为其调用建议工具。
只有当前真实任务确实因可考虑类别中的一项缺失而受阻，并且已有能力无法完成时，才考虑调用 suggest_capability_setup。${connectorRule}
先帮用户推进能做的部分。不要在寒暄或无关任务中推销，不要重复本对话已给出的引导，每回合最多一次。
只传与任务相关的一句简短原因，targetTab 与 category 必须相同。工具没有配置副作用；不要在正文重复卡片或承诺已经完成设置。`
  },
})
