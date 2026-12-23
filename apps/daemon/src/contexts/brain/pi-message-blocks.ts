import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { BrainBlockSignal, InferenceRequest } from './domain.js'

type UpdateEvent = Extract<AgentSessionEvent, { type: 'message_update' }>['assistantMessageEvent']
type Assistant = Extract<Extract<AgentSessionEvent, { type: 'message_end' }>['message'], { role: 'assistant' }>

export function trackPiMessageBlocks(request: Pick<InferenceRequest, 'onActivity' | 'onDelta'>) {
  let messageNumber = 0
  const endedParts = new Map<number, string>()
  const startMessage = () => { messageNumber += 1; endedParts.clear() }

  function signal(kind: BrainBlockSignal['kind'], index: number, action: BrainBlockSignal['action']): BrainBlockSignal {
    return { kind, id: `pi-${messageNumber}-${index}`, action }
  }

  function end(kind: BrainBlockSignal['kind'], index: number, content: string) {
    if (endedParts.get(index) === content) return
    endedParts.set(index, content)
    request.onActivity?.({ block: { ...signal(kind, index, 'end'), content } })
  }

  return {
    startMessage,
    update(event: UpdateEvent) {
      if (!request.onActivity) {
        if (event.type === 'text_delta') request.onDelta(event.delta)
        return
      }
      switch (event.type) {
        case 'thinking_start':
        case 'text_start': {
          const thinking = event.type === 'thinking_start'
          endedParts.delete(event.contentIndex)
          request.onActivity({
            ...(thinking ? { phase: 'thinking' } : {}),
            block: signal(thinking ? 'thinking' : 'text', event.contentIndex, 'start'),
          })
          break
        }
        case 'thinking_delta':
        case 'text_delta': {
          const thinking = event.type === 'thinking_delta'
          const block = signal(thinking ? 'thinking' : 'text', event.contentIndex, 'append')
          endedParts.delete(event.contentIndex)
          if (thinking) request.onActivity({ phase: 'thinking', thinkingDelta: event.delta, block })
          else request.onDelta(event.delta, block)
          break
        }
        case 'thinking_end':
        case 'text_end':
          end(event.type === 'thinking_end' ? 'thinking' : 'text', event.contentIndex, event.content)
      }
    },
    endMessage(message: Assistant) {
      // Some providers omit part end events; message_end carries the finalized content.
      if (!request.onActivity || message.stopReason === 'aborted' || message.stopReason === 'error') return
      message.content.forEach((part, index) => {
        if (part.type === 'text') end('text', index, part.text)
        else if (part.type === 'thinking') end('thinking', index, part.thinking)
      })
    },
  }
}
