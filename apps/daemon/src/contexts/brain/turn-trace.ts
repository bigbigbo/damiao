import { closeTurnPart, projectTurnBlocks, type BrainDelta, type TurnBlock, type TurnTraceRef } from '@damiao/contracts'

const blockLimit = 80
const byteLimit = 64 * 1024
const textLimit = 16 * 1024
const labelLimit = 512
const omission = '\n…（内容已截断）'

function clip(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text
  let end = Math.min(text.length, limit - Buffer.byteLength(omission))
  while (Buffer.byteLength(text.slice(0, end)) > limit - Buffer.byteLength(omission)) end = Math.floor(end * 0.75)
  return `${text.slice(0, end).replace(/[\uD800-\uDBFF]$/u, '')}${omission}`
}

function compactTrace(blocks: readonly TurnBlock[], finalTextId: string | undefined): TurnTraceRef {
  const finalBlock = blocks.find((block) => block.kind === 'text' && block.id === finalTextId)
  const keepFinal = finalBlock !== undefined && Buffer.byteLength(finalBlock.id) <= labelLimit
  const ref = { kind: 'turn_trace' as const, ...(keepFinal ? { finalTextId: finalBlock.id } : {}) }
  const kept: TurnBlock[] = []
  let truncated = finalBlock !== undefined && !keepFinal
  let slots = blockLimit - (keepFinal ? 1 : 0)
  let remaining = byteLimit - Buffer.byteLength(JSON.stringify({ ...ref, blocks: [], truncated: true }))
    - (keepFinal ? Buffer.byteLength(JSON.stringify(finalBlock)) + 1 : 0)
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!
    if (block === finalBlock) {
      if (!keepFinal) break
      kept.push(block)
      continue
    }
    if (!slots || remaining <= 0) {
      truncated = true
      break
    }
    const compact = block.kind === 'tool'
      ? { ...block, label: clip(block.label, labelLimit), ...(block.toolName === undefined ? {} : { toolName: clip(block.toolName, labelLimit) }) }
      : { ...block, text: clip(block.text, textLimit) }
    const bytes = Buffer.byteLength(JSON.stringify(compact)) + 1
    if (bytes > remaining) {
      truncated = true
      break
    }
    remaining -= bytes
    slots -= 1
    kept.push(compact)
    if (block.kind === 'tool' && compact.kind === 'tool') truncated ||= block.label !== compact.label || block.toolName !== compact.toolName
    else if (block.kind !== 'tool' && compact.kind !== 'tool') truncated ||= block.text !== compact.text
  }
  // The final reply slot is metadata, not an older trace block pulled into the suffix.
  if (keepFinal && !kept.includes(finalBlock)) kept.push(finalBlock)
  return { ...ref, blocks: kept.reverse(), ...(truncated ? { truncated: true } : {}) }
}

type Activity = Pick<BrainDelta, 'text' | 'thinkingDelta' | 'phase' | 'step' | 'block'>

export function makeTurnTrace() {
  let blocks: readonly TurnBlock[] = []
  const toolStarts = new Map<string, number>()

  return {
    record(delta: Activity, at: number): Activity {
      if (delta.step) {
        const step = delta.step
        const key = `${step.kind}:${step.id}`
        if (step.status === 'running') {
          if (!toolStarts.has(key)) toolStarts.set(key, at)
        } else {
          const start = toolStarts.get(key)
          toolStarts.delete(key)
          if (step.durationMs === undefined && start !== undefined) {
            delta = { ...delta, step: { ...step, durationMs: Math.max(0, at - start) } }
          }
        }
      }
      blocks = projectTurnBlocks(blocks, delta, at)
      return delta
    },
    finish(at: number, fallback: string, mode: 'reply' | 'abort' | 'proposal', committedToolName?: string) {
      const partial = blocks.findLast((block): block is Extract<TurnBlock, { kind: 'text' }> =>
        block.kind === 'text' && block.text.trim().length > 0)
      const captured = partial?.text.trim() ?? ''
      const final = mode === 'proposal' ? undefined : partial
      const content = mode === 'abort' ? captured : final && !final.id.startsWith('legacy-') ? captured : fallback
      // Pi runs custom tools sequentially. The proposal commits inside execute, before tool_execution_end.
      const committedTool = mode === 'proposal' && committedToolName !== undefined
        ? blocks.findLast((block) => block.kind === 'tool' && block.stepKind === 'tool'
          && block.status === 'running' && block.toolName === committedToolName)
        : undefined
      const settled = blocks.flatMap((block): TurnBlock[] => {
        if (block.kind === 'tool') {
          const start = toolStarts.get(`${block.stepKind}:${block.id}`)
          return [block.status === 'running'
            ? {
              ...block, status: block === committedTool ? 'done' : 'error',
              ...(start === undefined ? {} : { durationMs: Math.max(0, at - start) }),
            }
            : block]
        }
        if (!block.text.trim()) return []
        return [closeTurnPart(block === final ? { ...block, text: '' } : block, at)]
      })
      const nontrivial = settled.some((block) => block.kind !== 'text' || block.id !== final?.id)
      return { content, finalTextId: final?.id, ref: nontrivial ? compactTrace(settled, final?.id) : undefined }
    },
  }
}
